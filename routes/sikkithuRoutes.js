const crypto = require('crypto');
const https = require('https');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const {
  SikkithuUser,
  SikkithuPayment,
  getSikkithuConfig,
  buildSikkithuSubscriptionPayload,
} = require('../models/sikkithuModels');

function isVersionOlder(current, target) {
  if (!current) return true;
  const c = current.toString().split('.').map(n => parseInt(n, 10) || 0);
  const t = target.toString().split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const cv = c[i] || 0;
    const tv = t[i] || 0;
    if (cv < tv) return true;
    if (cv > tv) return false;
  }
  return false;
}

function fetchBufferWithRedirects(targetUrl, maxRedirects = 4) {
  return new Promise((resolve, reject) => {
    const req = https.get(targetUrl, { timeout: 8000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        return resolve(fetchBufferWithRedirects(res.headers.location, maxRedirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} fetching QR image`));
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout fetching QR image'));
    });
  });
}

async function extractQrStringFromImageUrl(imageUrl) {
  if (!imageUrl) return '';
  try {
    const buf = await fetchBufferWithRedirects(imageUrl);
    const png = PNG.sync.read(buf);
    const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height, {
      inversionAttempts: 'attemptBoth',
    });
    return decoded?.data || '';
  } catch (err) {
    console.warn('[Sikkithu Razorpay:QR] Could not decode qr_string from image_url:', err.message);
    return '';
  }
}

module.exports = function registerSikkithuRoutes(app, io, { razorpayInstance, CLICKER_PLANS }) {
  // Dedicated Socket.IO namespace for Sikkithu (100% isolated from SUMMA default namespace)
  const sikkithuIo = io.of('/sikkithu');

  sikkithuIo.on('connection', (socket) => {
    console.log('[Sikkithu Socket] Client connected:', socket.id);

    socket.on('identifySikkithu', async (data) => {
      if (data && data.driverId) {
        socket.join('sikkithu_' + data.driverId);
        console.log(`[Sikkithu Socket] Joined room sikkithu_${data.driverId} (version: ${data.appVersion || 'not specified'})`);
        if (data.appVersion) {
          try {
            await SikkithuUser.updateOne(
              { $or: [{ autoClickerId: data.driverId }, { phone: data.driverId }, { uid: data.driverId }] },
              { $set: { clickerAppVersion: data.appVersion } }
            );
          } catch (e) {
            console.error('[Sikkithu Socket] Error updating clickerAppVersion:', e.message);
          }
        }
      }
    });

    socket.on('disconnect', () => {
      console.log('[Sikkithu Socket] Client disconnected:', socket.id);
    });
  });

  function emitToSikkithuUser(user, event, payload) {
    const targetRoomId = user.autoClickerId || user.phone || user.uid;
    if (targetRoomId) {
      sikkithuIo.to('sikkithu_' + targetRoomId).emit(event, payload);
    }
    if (user.phone && user.phone !== targetRoomId) {
      sikkithuIo.to('sikkithu_' + user.phone).emit(event, payload);
    }
  }

  async function activateSikkithuSubscription(user, planId, referenceId, paymentId, signature = '', paymentMethod = 'checkout') {
    const plan = CLICKER_PLANS[planId];
    if (!plan) {
      throw new Error('Invalid subscription plan');
    }

    const nowMs = Date.now();
    const existingPaid = await SikkithuPayment.findOne({
      $or: [{ razorpayOrderId: referenceId }, ...(paymentMethod === 'qr' ? [{ razorpayQrId: referenceId }] : [])],
      status: 'paid',
    });
    if (existingPaid) {
      return buildSikkithuSubscriptionPayload(user);
    }

    const updateFields = {
      driverId: user.phone || user.autoClickerId || user.uid,
      phone: user.phone || '',
      planId: plan.id,
      amountRupees: plan.amountRupees,
      paymentMethod,
      razorpayPaymentId: paymentId || '',
      razorpaySignature: signature || '',
      status: 'paid',
      paidAt: new Date(nowMs),
    };
    if (paymentMethod === 'qr') {
      updateFields.razorpayQrId = referenceId;
    }

    const claimed = await SikkithuPayment.findOneAndUpdate(
      { razorpayOrderId: referenceId, status: { $ne: 'paid' } },
      { $set: updateFields },
      { new: true, upsert: true }
    );

    if (!claimed) {
      return buildSikkithuSubscriptionPayload(user);
    }

    const currentExpiryMs = user.expiryDate ? new Date(user.expiryDate).getTime() : 0;
    const baseMs = (user.subscriptionPlan !== 'trial' && currentExpiryMs > nowMs) ? currentExpiryMs : nowMs;
    const newExpiryDate = new Date(baseMs + plan.durationMs);

    user.subscriptionPlan = plan.id;
    user.subscriptionStartDate = new Date(nowMs);
    user.expiryDate = newExpiryDate;
    user.hasPaidForClicker = true;
    await user.save();

    const sub = buildSikkithuSubscriptionPayload(user);
    emitToSikkithuUser(user, 'subscriptionUpdated', sub);

    console.log(`[Sikkithu Razorpay:${paymentMethod}] Activated plan=${plan.id} for ${user.phone || user.uid} (ref=${referenceId}, payment=${paymentId}), newExpiry=${newExpiryDate.toISOString()}`);
    return sub;
  }

  async function reconcilePendingSikkithuOrder(user, orderId, fallbackPlanId = null) {
    if (!razorpayInstance || !orderId) return null;

    const existingRecord = await SikkithuPayment.findOne({ razorpayOrderId: orderId });
    if (existingRecord && existingRecord.status === 'paid') {
      return buildSikkithuSubscriptionPayload(user);
    }

    const [orderInfo, paymentsRes] = await Promise.all([
      razorpayInstance.orders.fetch(orderId),
      razorpayInstance.orders.fetchPayments(orderId),
    ]);

    if (orderInfo?.notes?.app && orderInfo.notes.app !== 'sikkithu') {
      return null;
    }

    const items = Array.isArray(paymentsRes?.items) ? paymentsRes.items : [];
    let paidPayment = items.find(p => p.status === 'captured');

    if (!paidPayment) {
      const authPayment = items.find(p => p.status === 'authorized');
      if (authPayment) {
        try {
          const captured = await razorpayInstance.payments.capture(
            authPayment.id,
            authPayment.amount,
            authPayment.currency || 'INR'
          );
          if (captured && captured.status === 'captured') {
            paidPayment = captured;
          }
        } catch (capErr) {
          console.warn(`[Sikkithu Razorpay] Capture check for ${authPayment.id}:`, capErr.message);
        }
      }
    }

    if (!paidPayment && orderInfo?.status === 'paid') {
      paidPayment = items[0] || { id: `order_paid_${orderId}` };
    }

    if (!paidPayment) {
      return null;
    }

    const resolvedPlanId = existingRecord?.planId || orderInfo?.notes?.plan_id || fallbackPlanId;
    if (!resolvedPlanId || !CLICKER_PLANS[resolvedPlanId]) {
      return null;
    }

    return await activateSikkithuSubscription(user, resolvedPlanId, orderId, paidPayment.id, '', 'checkout');
  }

  async function reconcilePendingSikkithuQr(user, qrId, fallbackPlanId = null) {
    if (!razorpayInstance || !qrId) return { paid: false, status: 'unknown', subscription: null };

    const existingRecord = await SikkithuPayment.findOne({
      $or: [{ razorpayQrId: qrId }, { razorpayOrderId: qrId }]
    });
    if (existingRecord && existingRecord.status === 'paid') {
      return { paid: true, status: 'closed', subscription: buildSikkithuSubscriptionPayload(user) };
    }

    const qr = await razorpayInstance.qrCode.fetch(qrId);
    if (qr?.notes?.app && qr.notes.app !== 'sikkithu') {
      return { paid: false, status: 'ignored', subscription: null };
    }

    const resolvedPlanId = existingRecord?.planId || qr?.notes?.planId || qr?.notes?.plan_id || fallbackPlanId;
    const plan = CLICKER_PLANS[resolvedPlanId];
    if (!plan) {
      return { paid: false, status: qr?.status || 'unknown', subscription: null };
    }

    const amountReceived = Number(qr?.payments_amount_received || 0);
    if (amountReceived >= plan.amountPaise) {
      let paymentId = `qr_paid_${qrId}`;
      try {
        const qrPayments = await razorpayInstance.qrCode.fetchAllPayments(qrId, { count: 1 });
        if (Array.isArray(qrPayments?.items) && qrPayments.items.length > 0) {
          paymentId = qrPayments.items[0].id || paymentId;
        }
      } catch (fetchPayErr) {
        console.warn(`[Sikkithu Razorpay:QR] fetchAllPayments notice for ${qrId}:`, fetchPayErr.message);
      }

      const sub = await activateSikkithuSubscription(user, plan.id, qrId, paymentId, '', 'qr');
      return { paid: true, status: qr?.status || 'closed', subscription: sub };
    }

    return { paid: false, status: qr?.status || 'active', subscription: null };
  }

  // ===========================================================================
  // 1. Sikkithu Login API — Device Binding (Isolated to SikkithuUser)
  // ===========================================================================
  app.post('/api/sikkithu/login', async (req, res) => {
    try {
      const { driver_id, device_id, app_version, name, phone } = req.body;
      const inputId = (phone || driver_id || '').toString().trim();
      const inputName = (name || '').toString().trim();

      if (!inputId) {
        return res.status(400).json({ status: 'error', message: 'Mobile Number is required for login' });
      }
      if (!device_id) {
        return res.status(400).json({ status: 'error', message: 'Device ID is required for login' });
      }

      // Step 1: Device Conflict Check within SikkithuUser
      const existingDeviceOwner = await SikkithuUser.findOne({
        clickerDeviceId: device_id,
        $and: [
          { phone: { $ne: inputId } },
          { autoClickerId: { $ne: inputId } },
          { uid: { $ne: inputId } }
        ]
      });

      if (existingDeviceOwner) {
        console.log(`[Sikkithu DeviceBinding] CONFLICT: device ${device_id} belongs to ${existingDeviceOwner.phone}, attempted ${inputId}`);
        return res.status(403).json({
          status: 'device_conflict',
          error: 'ಈ ಫೋನ್ ಬೇರೆ ಮೊಬೈಲ್ ಸಂಖ್ಯೆಯಲ್ಲಿ ಈಗಾಗಲೇ ನೋಂದಾಯಿತವಾಗಿದೆ.',
          registeredPhone: existingDeviceOwner.phone || existingDeviceOwner.autoClickerId || '',
          registeredName: existingDeviceOwner.fullName || 'Driver'
        });
      }

      // Step 2: Find or Create SikkithuUser
      const is10DigitMobile = /^\d{10}$/.test(inputId);
      let user = null;

      if (is10DigitMobile) {
        user = await SikkithuUser.findOne({
          $or: [{ phone: inputId }, { autoClickerId: inputId }, { uid: inputId }]
        });

        if (!user) {
          const nowMs = Date.now();
          const trialStartDate = new Date(nowMs);
          const trialEndDate = new Date(nowMs + 5 * 24 * 60 * 60 * 1000);
          user = new SikkithuUser({
            uid: inputId,
            phone: inputId,
            fullName: inputName || 'Driver',
            autoClickerId: inputId,
            status: 'active',
            isRegistered: true,
            clickerDeviceId: device_id,
            clickerAppVersion: app_version || '1.0.20',
            hasPaidForClicker: false,
            subscriptionPlan: 'trial',
            subscriptionStartDate: trialStartDate,
            expiryDate: trialEndDate,
            trialStartDate,
            trialEndDate,
            isAutoClickerBlocked: false,
            autoClickerTrips: 0
          });
          console.log(`[Sikkithu DeviceBinding] NEW user created with 5-day free trial: phone=${inputId}, device=${device_id}, trialEnd=${trialEndDate.toISOString()}`);
        } else {
          const existingDevice = user.clickerDeviceId;
          if (existingDevice && existingDevice !== device_id) {
            console.log(`[Sikkithu DeviceBinding] PHONE CONFLICT: phone=${inputId} bound to ${existingDevice}, attempted ${device_id}`);
            return res.status(403).json({
              status: 'phone_conflict',
              error: 'ಈ ಮೊಬೈಲ್ ಸಂಖ್ಯೆ ಬೇರೆ ಸಾಧನದಲ್ಲಿ (Device) ಈಗಾಗಲೇ ನೋಂದಾಯಿತವಾಗಿದೆ. ನಿಮ್ಮ ಫೋನ್ ಬದಲಾಗಿದ್ದರೆ Admin ಅನ್ನು ಸಂಪರ್ಕಿಸಿ.'
            });
          }

          if (inputName) user.fullName = inputName;
          if (!user.autoClickerId) user.autoClickerId = inputId;
          if (user.status !== 'active') user.status = 'active';
        }
      } else {
        user = await SikkithuUser.findOne({ autoClickerId: inputId });
        if (!user) {
          return res.status(404).json({ status: 'error', message: 'Invalid Sikkithu Driver ID' });
        }
        if (user.status !== 'active') {
          return res.status(403).json({ status: 'error', message: 'Your driver profile is not active. Please contact Admin.' });
        }
      }

      if (user.isAutoClickerBlocked) {
        return res.status(403).json({
          status: 'blocked',
          message: 'Your access has been blocked by Admin. Please contact support.'
        });
      }

      // Strict version check against SikkithuConfig
      const config = await getSikkithuConfig();
      const requiredVersion = config.latestVersion || '1.0.20';
      if (!app_version || isVersionOlder(app_version, requiredVersion)) {
        return res.status(403).json({
          status: 'error',
          isUpdateRequired: true,
          latestVersion: requiredVersion,
          apkUrl: config.apkUrl || '',
          message: `Your Sikkithu app is outdated (${app_version ? 'v' + app_version : 'Old version'}). Please update to v${requiredVersion} to continue.`
        });
      }

      // Step 3: Save Device Binding & Login
      user.clickerDeviceId = device_id;
      if (app_version) user.clickerAppVersion = app_version;
      await user.save();

      console.log(`[Sikkithu DeviceBinding] LOGIN OK: phone=${inputId}, device=${device_id}`);
      const sub = buildSikkithuSubscriptionPayload(user);

      res.status(200).json({
        status: 'success',
        message: 'Login successful',
        profile: {
          name: user.fullName || inputName || 'Driver',
          phone: user.phone || inputId,
          clickerId: user.phone || user.autoClickerId || inputId,
          profilePic: user.profileImageUrl || '',
          vehicleNumber: user.vehicleNumber || 'N/A',
          acceptedTrips: user.autoClickerTrips || 0,
          hasPaidForClicker: sub.hasActiveAccess,
          ...sub,
          appVersion: user.clickerAppVersion || '1.0.20',
          isDailyLimitActive: false,
          dailyLimitEndTime: 0,
          dailyTripCount: user.clickerDailyTripCount || 0,
          dailyEarnings: user.clickerDailyEarnings || 0
        }
      });
    } catch (error) {
      console.error('[Sikkithu] Login Error:', error);
      res.status(500).json({ status: 'error', message: error.message });
    }
  });

  // ===========================================================================
  // 2. Sikkithu Silent Device Sync API
  // ===========================================================================
  app.post('/api/sikkithu/sync-device', async (req, res) => {
    try {
      const { phone, device_id } = req.body;
      if (!phone || !device_id) {
        return res.status(400).json({ action: 'FORCE_LOGOUT', message: 'Phone and Device ID are required.' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ phone: phone }, { autoClickerId: phone }, { uid: phone }]
      });

      if (!user) {
        return res.status(200).json({ action: 'FORCE_LOGOUT', message: 'ನಿಮ್ಮ ಖಾತೆ ಕಂಡುಬಂದಿಲ್ಲ. ದಯವಿಟ್ಟು ಮತ್ತೆ Login ಮಾಡಿ.' });
      }

      const existingDevice = user.clickerDeviceId;
      if (!existingDevice) {
        const deviceTakenByOther = await SikkithuUser.findOne({
          clickerDeviceId: device_id,
          $and: [
            { phone: { $ne: phone } },
            { autoClickerId: { $ne: phone } },
            { uid: { $ne: phone } }
          ]
        });

        if (deviceTakenByOther) {
          return res.status(200).json({
            action: 'FORCE_LOGOUT',
            message: 'ಈ ಸಾಧನ (Device) ಬೇರೆ ಖಾತೆಯಲ್ಲಿ ನೋಂದಾಯಿತವಾಗಿದೆ. ದಯವಿಟ್ಟು ಮತ್ತೆ Login ಮಾಡಿ.'
          });
        }

        user.clickerDeviceId = device_id;
        await user.save();
        return res.status(200).json({ action: 'OK' });
      }

      if (existingDevice === device_id) {
        return res.status(200).json({ action: 'OK' });
      }

      return res.status(403).json({
        action: 'FORCE_LOGOUT',
        message: 'ಈ ಆ್ಯಪ್ ಬೇರೆ ಸಾಧನದಲ್ಲಿ Login ಆಗಿದೆ. ಪ್ರಸ್ತುತ session logout ಆಗುತ್ತದೆ.'
      });
    } catch (error) {
      console.error('[Sikkithu SyncDevice] Error:', error);
      res.status(200).json({ action: 'OK' });
    }
  });

  // ===========================================================================
  // 3. Sikkithu Profile & Device Check API
  // ===========================================================================
  app.post('/api/sikkithu/profile', async (req, res) => {
    try {
      const { driver_id, device_id, app_version } = req.body;
      if (!driver_id || !device_id) {
        return res.status(400).json({ status: 'error', message: 'Driver ID and Device ID required' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Invalid Sikkithu Driver ID' });
      }

      if (user.clickerDeviceId && user.clickerDeviceId !== device_id) {
        return res.status(401).json({ status: 'logout', message: 'Logged in from another device. You have been logged out.' });
      }

      const config = await getSikkithuConfig();
      const requiredVersion = config.latestVersion || '1.0.20';
      const effectiveVersion = app_version || user.clickerAppVersion || '1.0.20';
      if (isVersionOlder(effectiveVersion, requiredVersion)) {
        return res.status(200).json({
          status: 'update_required',
          latestVersion: requiredVersion,
          apkUrl: config.apkUrl || '',
          message: `Your Sikkithu app is outdated (v${effectiveVersion}). Please update to v${requiredVersion} to continue.`
        });
      }

      if (app_version && user.clickerAppVersion !== app_version) {
        user.clickerAppVersion = app_version;
      }
      await user.save();

      let sub = buildSikkithuSubscriptionPayload(user);
      if (!sub.hasActiveAccess && razorpayInstance) {
        try {
          const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);
          const userIdentifiers = [user.phone, user.autoClickerId, user.uid, driver_id].filter(Boolean);
          const recentPending = await SikkithuPayment.findOne({
            driverId: { $in: userIdentifiers },
            status: 'created',
            createdAt: { $gte: thirtyMinsAgo },
          }).sort({ createdAt: -1 });

          if (recentPending) {
            const reconciled = (recentPending.paymentMethod === 'qr' || recentPending.razorpayQrId)
              ? await reconcilePendingSikkithuQr(user, recentPending.razorpayQrId || recentPending.razorpayOrderId, recentPending.planId)
              : await reconcilePendingSikkithuOrder(user, recentPending.razorpayOrderId, recentPending.planId);
            if (reconciled && reconciled.hasActiveAccess !== undefined) {
              sub = reconciled;
            } else if (reconciled && reconciled.subscription) {
              sub = reconciled.subscription;
            }
          }
        } catch (reconcileErr) {
          console.warn('[Sikkithu AutoReconcile] Non-fatal notice:', reconcileErr.message);
        }
      }

      res.status(200).json({
        status: 'success',
        profile: {
          name: user.fullName || 'Driver',
          phone: user.phone || driver_id,
          clickerId: user.phone || user.autoClickerId || driver_id,
          profilePic: user.profileImageUrl || '',
          vehicleNumber: user.vehicleNumber || 'N/A',
          acceptedTrips: user.autoClickerTrips || 0,
          hasPaidForClicker: sub.hasActiveAccess,
          ...sub,
          isBlocked: user.isAutoClickerBlocked || false,
          appVersion: user.clickerAppVersion || app_version || '1.0.20',
          isDailyLimitActive: false,
          dailyLimitEndTime: 0,
          dailyLimitRemainingMinutes: 0,
          dailyTripCount: user.clickerDailyTripCount || 0,
          dailyEarnings: user.clickerDailyEarnings || 0,
        }
      });
    } catch (error) {
      console.error('[Sikkithu] Profile Error:', error);
      res.status(500).json({ status: 'error', message: error.message });
    }
  });

  // ===========================================================================
  // 4. Sikkithu Track Trip API
  // ===========================================================================
  app.post('/api/sikkithu/update-trip', async (req, res) => {
    try {
      const { driver_id, fare, app_version } = req.body;
      if (!driver_id) {
        return res.status(400).json({ status: 'error', message: 'Driver ID is required' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Invalid Sikkithu Driver ID' });
      }

      const config = await getSikkithuConfig();
      const requiredVersion = config.latestVersion || '1.0.20';
      if (!app_version || isVersionOlder(app_version, requiredVersion)) {
        return res.status(403).json({
          status: 'error',
          isUpdateRequired: true,
          latestVersion: requiredVersion,
          apkUrl: config.apkUrl || '',
          message: `Outdated Sikkithu app (${app_version ? 'v' + app_version : 'Old version'}). Trip rejected. Please install v${requiredVersion}.`
        });
      }

      if (app_version && user.clickerAppVersion !== app_version) {
        user.clickerAppVersion = app_version;
      }

      const sub = buildSikkithuSubscriptionPayload(user);
      if (!sub.hasActiveAccess) {
        return res.status(403).json({
          status: 'error',
          subscription_expired: true,
          ...sub,
          message: 'Free trial or subscription expired. Please subscribe to continue.'
        });
      }

      const todayStr = new Date().toISOString().split('T')[0];
      if (user.clickerDailyLimitDate !== todayStr) {
        user.clickerDailyTripCount = 0;
        user.clickerDailyEarnings = 0;
        user.clickerDailyLimitDate = todayStr;
      }

      user.autoClickerTrips = (user.autoClickerTrips || 0) + 1;
      user.clickerDailyTripCount = (user.clickerDailyTripCount || 0) + 1;
      const fareNum = parseFloat(fare) || 0;
      user.clickerDailyEarnings = (user.clickerDailyEarnings || 0) + fareNum;

      await user.save();

      res.status(200).json({
        status: 'success',
        accepted_trips: user.autoClickerTrips,
        is_blocked: false,
        daily_limit_active: false,
        daily_limit_end_time: 0,
        daily_trip_count: user.clickerDailyTripCount || 0,
        daily_earnings: user.clickerDailyEarnings || 0,
        message: 'Trip count updated'
      });
    } catch (error) {
      console.error('[Sikkithu] Trip Update Error:', error);
      res.status(500).json({ status: 'error', message: error.message });
    }
  });

  // ===========================================================================
  // 5. Sikkithu Razorpay Subscription APIs (Isolated to SikkithuPayment)
  // ===========================================================================
  app.post('/api/sikkithu/subscription/create-order', async (req, res) => {
    try {
      if (!razorpayInstance) {
        return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server (.env missing)' });
      }

      const { driver_id, plan_id } = req.body;
      const plan = CLICKER_PLANS[plan_id];
      if (!driver_id || !plan) {
        return res.status(400).json({ status: 'error', message: 'Valid driver_id and plan_id (daily/weekly) are required' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Driver not found' });
      }

      const canonicalDriverId = user.phone || user.autoClickerId || driver_id;
      const receipt = `sk_${canonicalDriverId.slice(-6)}_${Date.now()}`;
      const order = await razorpayInstance.orders.create({
        amount: plan.amountPaise,
        currency: 'INR',
        receipt,
        notes: {
          app: 'sikkithu',
          driver_id: canonicalDriverId,
          plan_id: plan.id,
          plan_name: plan.name,
        },
      });

      await SikkithuPayment.create({
        driverId: canonicalDriverId,
        phone: user.phone || '',
        planId: plan.id,
        amountRupees: plan.amountRupees,
        razorpayOrderId: order.id,
        status: 'created',
      });

      console.log(`[Sikkithu Razorpay] Order created: ${order.id} for driver=${canonicalDriverId}, plan=${plan.id}`);
      res.status(200).json({
        status: 'success',
        key_id: process.env.RAZORPAY_KEY_ID,
        order_id: order.id,
        amount: order.amount,
        currency: order.currency,
        plan: {
          id: plan.id,
          name: plan.name,
          amountRupees: plan.amountRupees,
        },
      });
    } catch (error) {
      console.error('[Sikkithu Razorpay] Create Order Error:', error);
      res.status(500).json({ status: 'error', message: error.message || 'Failed to create Razorpay order' });
    }
  });

  app.post('/api/sikkithu/subscription/verify-payment', async (req, res) => {
    try {
      const keySecret = process.env.RAZORPAY_KEY_SECRET;
      if (!keySecret) {
        return res.status(500).json({ status: 'error', message: 'Razorpay secret not configured on server' });
      }

      const { driver_id, razorpay_order_id, razorpay_payment_id, razorpay_signature, plan_id } = req.body;
      if (!driver_id || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ status: 'error', message: 'Missing Razorpay payment verification fields' });
      }

      const expectedSignature = crypto
        .createHmac('sha256', keySecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

      if (expectedSignature !== razorpay_signature) {
        await SikkithuPayment.findOneAndUpdate(
          { razorpayOrderId: razorpay_order_id, status: { $ne: 'paid' } },
          { $set: { status: 'failed', razorpayPaymentId: razorpay_payment_id, razorpaySignature: razorpay_signature } }
        );
        return res.status(400).json({ status: 'error', message: 'Invalid payment signature verification failed' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Driver not found' });
      }

      const paymentRecord = await SikkithuPayment.findOne({ razorpayOrderId: razorpay_order_id });
      const resolvedPlanId = paymentRecord?.planId || plan_id;
      if (!CLICKER_PLANS[resolvedPlanId]) {
        return res.status(400).json({ status: 'error', message: 'Invalid subscription plan' });
      }

      const sub = await activateSikkithuSubscription(
        user,
        resolvedPlanId,
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        'checkout'
      );

      res.status(200).json({
        status: 'success',
        message: 'Subscription activated successfully',
        subscription: sub,
      });
    } catch (error) {
      console.error('[Sikkithu Razorpay] Verify Payment Error:', error);
      res.status(500).json({ status: 'error', message: error.message || 'Payment verification error' });
    }
  });

  app.post('/api/sikkithu/subscription/check-order-status', async (req, res) => {
    try {
      if (!razorpayInstance) {
        return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server' });
      }

      const { driver_id, order_id } = req.body;
      if (!driver_id) {
        return res.status(400).json({ status: 'error', message: 'driver_id is required' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Driver not found' });
      }

      let targetOrderId = order_id;
      let fallbackPlanId = null;

      if (!targetOrderId) {
        const userIdentifiers = [user.phone, user.autoClickerId, user.uid, driver_id].filter(Boolean);
        const latestOrder = await SikkithuPayment.findOne({
          driverId: { $in: userIdentifiers },
        }).sort({ createdAt: -1 });

        if (latestOrder) {
          targetOrderId = latestOrder.razorpayOrderId;
          fallbackPlanId = latestOrder.planId;
        }
      }

      if (!targetOrderId) {
        return res.status(200).json({
          status: 'pending',
          paid: false,
          subscription: buildSikkithuSubscriptionPayload(user),
        });
      }

      const sub = await reconcilePendingSikkithuOrder(user, targetOrderId, fallbackPlanId);
      if (sub) {
        return res.status(200).json({
          status: 'paid',
          paid: true,
          subscription: sub,
        });
      }

      return res.status(200).json({
        status: 'pending',
        paid: false,
        subscription: buildSikkithuSubscriptionPayload(user),
      });
    } catch (error) {
      console.error('[Sikkithu Razorpay] Check Order Status Error:', error);
      res.status(500).json({ status: 'error', message: error.message || 'Failed to check order status' });
    }
  });

  app.post('/api/sikkithu/subscription/create-qr', async (req, res) => {
    try {
      if (!razorpayInstance) {
        return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server (.env missing)' });
      }

      const { driver_id, plan_id } = req.body;
      const plan = CLICKER_PLANS[plan_id];
      if (!driver_id || !plan) {
        return res.status(400).json({ status: 'error', message: 'Valid driver_id and plan_id (daily/weekly) are required' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Driver not found' });
      }

      const canonicalDriverId = user.phone || user.autoClickerId || driver_id;
      const closeBy = Math.floor(Date.now() / 1000) + 900;

      const qr = await razorpayInstance.qrCode.create({
        type: 'upi_qr',
        name: `Sikkithu ${plan.name}`,
        usage: 'single_use',
        fixed_amount: true,
        payment_amount: plan.amountPaise,
        description: `Sikkithu ${plan.name} (Rs ${plan.amountRupees})`,
        close_by: closeBy,
        notes: {
          app: 'sikkithu',
          driverId: canonicalDriverId,
          planId: plan.id,
        },
      });

      await SikkithuPayment.create({
        driverId: canonicalDriverId,
        phone: user.phone || '',
        planId: plan.id,
        amountRupees: plan.amountRupees,
        paymentMethod: 'qr',
        razorpayOrderId: qr.id,
        razorpayQrId: qr.id,
        status: 'created',
      });

      const qrString = await extractQrStringFromImageUrl(qr.image_url);

      console.log(`[Sikkithu Razorpay:QR] Created QR ${qr.id} for driver=${canonicalDriverId}, plan=${plan.id}`);
      res.status(200).json({
        status: 'success',
        qr_id: qr.id,
        image_url: qr.image_url,
        qr_string: qrString,
        amount: plan.amountRupees,
        amount_paise: plan.amountPaise,
        close_by: qr.close_by || closeBy,
        plan: {
          id: plan.id,
          name: plan.name,
          amountRupees: plan.amountRupees,
        },
      });
    } catch (error) {
      console.error('[Sikkithu Razorpay] Create QR Error:', error);
      const errMsg = error?.error?.description || error.message || 'Failed to create Razorpay QR code';
      res.status(500).json({ status: 'error', message: errMsg });
    }
  });

  app.post('/api/sikkithu/subscription/check-qr-status', async (req, res) => {
    try {
      if (!razorpayInstance) {
        return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server' });
      }

      const { driver_id, qr_id, plan_id } = req.body;
      if (!driver_id || !qr_id) {
        return res.status(400).json({ status: 'error', message: 'driver_id and qr_id are required' });
      }

      const user = await SikkithuUser.findOne({
        $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
      });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Driver not found' });
      }

      const result = await reconcilePendingSikkithuQr(user, qr_id, plan_id);
      if (result.paid && result.subscription) {
        return res.status(200).json({
          paid: true,
          expiryTimestamp: result.subscription.expiryTimestamp,
          subscriptionPlan: result.subscription.subscriptionPlan,
          serverTime: result.subscription.serverTime,
          subscription: result.subscription,
        });
      }

      return res.status(200).json({
        paid: false,
        status: result.status,
      });
    } catch (error) {
      console.error('[Sikkithu Razorpay] Check QR Status Error:', error);
      const errMsg = error?.error?.description || error.message || 'Failed to check QR payment status';
      res.status(500).json({ status: 'error', message: errMsg });
    }
  });

  app.post('/api/sikkithu/subscription/webhook', async (req, res) => {
    try {
      const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (webhookSecret) {
        const receivedSig = req.headers['x-razorpay-signature'];
        const payloadStr = req.rawBody || JSON.stringify(req.body);
        const expectedSig = crypto
          .createHmac('sha256', webhookSecret)
          .update(payloadStr)
          .digest('hex');

        if (!receivedSig || receivedSig !== expectedSig) {
          return res.status(400).json({ status: 'error', message: 'Invalid webhook signature' });
        }
      }

      const event = req.body?.event;
      if (event === 'payment.captured' || event === 'order.paid') {
        const paymentEntity = req.body?.payload?.payment?.entity;
        const orderEntity = req.body?.payload?.order?.entity;
        const orderId = paymentEntity?.order_id || orderEntity?.id;
        const paymentId = paymentEntity?.id || '';
        const notes = paymentEntity?.notes || orderEntity?.notes || {};

        if (orderId) {
          const record = await SikkithuPayment.findOne({ razorpayOrderId: orderId });
          // Strictly process ONLY Sikkithu-tagged or SikkithuPayment-recorded orders
          if (notes.app === 'sikkithu' || record) {
            const driverId = notes.driver_id || record?.driverId;
            const planId = notes.plan_id || record?.planId;
            if (driverId && planId && CLICKER_PLANS[planId]) {
              const user = await SikkithuUser.findOne({
                $or: [{ autoClickerId: driverId }, { phone: driverId }, { uid: driverId }]
              });
              if (user) {
                await activateSikkithuSubscription(user, planId, orderId, paymentId, '', 'checkout');
              }
            }
          }
        }
      } else if (event === 'qr_code.credited') {
        const qrEntity = req.body?.payload?.qr_code?.entity;
        const paymentEntity = req.body?.payload?.payment?.entity;
        const qrId = qrEntity?.id;
        const paymentId = paymentEntity?.id || '';
        const notes = qrEntity?.notes || {};

        if (qrId) {
          const record = await SikkithuPayment.findOne({
            $or: [{ razorpayQrId: qrId }, { razorpayOrderId: qrId }]
          });
          if (notes.app === 'sikkithu' || record) {
            const driverId = notes.driverId || notes.driver_id || record?.driverId;
            const planId = notes.planId || notes.plan_id || record?.planId;
            const plan = CLICKER_PLANS[planId];
            if (driverId && plan && Number(qrEntity?.payments_amount_received || 0) >= plan.amountPaise) {
              const user = await SikkithuUser.findOne({
                $or: [{ autoClickerId: driverId }, { phone: driverId }, { uid: driverId }]
              });
              if (user) {
                await activateSikkithuSubscription(user, planId, qrId, paymentId, '', 'qr');
              }
            }
          }
        }
      }

      res.status(200).json({ status: 'ok' });
    } catch (error) {
      console.error('[Sikkithu Razorpay Webhook] Error:', error);
      res.status(500).json({ status: 'error', message: error.message });
    }
  });

  // ===========================================================================
  // 6. Sikkithu Public & Admin Version / APK APIs (Isolated to SikkithuConfig)
  // ===========================================================================
  app.get('/api/sikkithu/version', async (req, res) => {
    try {
      const config = await getSikkithuConfig();
      res.status(200).json({
        latestVersion: config.latestVersion || '1.0.20',
        apkUrl: config.apkUrl || '',
        updateMessage: 'A new version of Sikkithu is available! Please update to continue.'
      });
    } catch (error) {
      res.status(500).json({
        latestVersion: '1.0.20',
        apkUrl: '',
        error: error.message
      });
    }
  });

  app.post('/api/admin/sikkithu/version', async (req, res) => {
    try {
      const { versionName, apkUrl } = req.body;
      if (!versionName) {
        return res.status(400).json({ error: 'versionName is required' });
      }
      const config = await getSikkithuConfig();
      config.latestVersion = versionName.trim();
      if (typeof apkUrl === 'string') {
        config.apkUrl = apkUrl.trim();
      }
      config.updatedAt = new Date();
      await config.save();

      sikkithuIo.emit('forceAppUpdate', {
        version: config.latestVersion,
        apkUrl: config.apkUrl,
        message: `New Sikkithu update v${config.latestVersion} available! Please update now.`
      });

      console.log(`[Sikkithu Version] Target version set to ${config.latestVersion} with URL ${config.apkUrl}`);
      res.status(200).json({
        success: true,
        latestVersion: config.latestVersion,
        apkUrl: config.apkUrl,
        message: `Target version updated to v${config.latestVersion}`
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/sikkithu/force-update-all', async (req, res) => {
    try {
      const config = await getSikkithuConfig();
      sikkithuIo.emit('forceAppUpdate', {
        version: config.latestVersion,
        apkUrl: config.apkUrl,
        message: 'Critical Sikkithu update required! Please update immediately.'
      });
      res.status(200).json({ success: true, message: 'Force update broadcasted to all Sikkithu users' });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // ===========================================================================
  // 7. Sikkithu Admin User Management APIs (/api/admin/sikkithu/...)
  // ===========================================================================
  app.get('/api/admin/sikkithu/users', async (req, res) => {
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
      const status = (req.query.status || 'ALL').toUpperCase();
      const search = (req.query.search || '').trim();
      const skip = (page - 1) * limit;

      const config = await getSikkithuConfig();
      const targetVersion = config.latestVersion || '1.0.20';

      const baseFilter = {
        $or: [
          { autoClickerId: { $ne: '', $exists: true } },
          { phone: { $ne: '', $exists: true } }
        ]
      };

      const onlineDriverIds = new Set();
      if (sikkithuIo && sikkithuIo.adapter && sikkithuIo.adapter.rooms) {
        for (const [room, sids] of sikkithuIo.adapter.rooms.entries()) {
          if (room.startsWith('sikkithu_') && sids.size > 0) {
            onlineDriverIds.add(room.replace('sikkithu_', ''));
          }
        }
      }
      const onlineIdsList = Array.from(onlineDriverIds);
      const nowDate = new Date();

      const [allCount, updatedCount, outdatedCount, freeTrialCount, paidCount, freeAdminCount, expiredCount, blockedCount, onlineCount] = await Promise.all([
        SikkithuUser.countDocuments(baseFilter),
        SikkithuUser.countDocuments({ ...baseFilter, clickerAppVersion: targetVersion }),
        SikkithuUser.countDocuments({ ...baseFilter, clickerAppVersion: { $ne: targetVersion } }),
        SikkithuUser.countDocuments({ ...baseFilter, isFreeByAdmin: { $ne: true }, subscriptionPlan: 'trial', expiryDate: { $gt: nowDate } }),
        SikkithuUser.countDocuments({ ...baseFilter, isFreeByAdmin: { $ne: true }, subscriptionPlan: { $in: ['daily', 'weekly'] }, expiryDate: { $gt: nowDate } }),
        SikkithuUser.countDocuments({ ...baseFilter, isFreeByAdmin: true }),
        SikkithuUser.countDocuments({
          ...baseFilter,
          isFreeByAdmin: { $ne: true },
          $or: [{ expiryDate: null }, { expiryDate: { $lte: nowDate } }]
        }),
        SikkithuUser.countDocuments({ ...baseFilter, isAutoClickerBlocked: true }),
        onlineIdsList.length > 0
          ? SikkithuUser.countDocuments({
              ...baseFilter,
              $or: [
                { autoClickerId: { $in: onlineIdsList } },
                { phone: { $in: onlineIdsList } },
                { uid: { $in: onlineIdsList } }
              ]
            })
          : Promise.resolve(0)
      ]);
      const offlineCount = Math.max(0, allCount - onlineCount);

      const andConditions = [baseFilter];
      if (search) {
        andConditions.push({
          $or: [
            { fullName: { $regex: search, $options: 'i' } },
            { phone: { $regex: search, $options: 'i' } },
            { autoClickerId: { $regex: search, $options: 'i' } }
          ]
        });
      }

      if (status === 'UPDATED') {
        andConditions.push({ clickerAppVersion: targetVersion });
      } else if (status === 'OUTDATED') {
        andConditions.push({ clickerAppVersion: { $ne: targetVersion } });
      } else if (status === 'FREE_TRIAL') {
        andConditions.push({ isFreeByAdmin: { $ne: true }, subscriptionPlan: 'trial', expiryDate: { $gt: nowDate } });
      } else if (status === 'PAID') {
        andConditions.push({ isFreeByAdmin: { $ne: true }, subscriptionPlan: { $in: ['daily', 'weekly'] }, expiryDate: { $gt: nowDate } });
      } else if (status === 'FREE_ADMIN') {
        andConditions.push({ isFreeByAdmin: true });
      } else if (status === 'EXPIRED') {
        andConditions.push({
          isFreeByAdmin: { $ne: true },
          $or: [{ expiryDate: null }, { expiryDate: { $lte: nowDate } }]
        });
      } else if (status === 'BLOCKED') {
        andConditions.push({ isAutoClickerBlocked: true });
      } else if (status === 'ONLINE') {
        if (onlineIdsList.length > 0) {
          andConditions.push({
            $or: [
              { autoClickerId: { $in: onlineIdsList } },
              { phone: { $in: onlineIdsList } },
              { uid: { $in: onlineIdsList } }
            ]
          });
        } else {
          andConditions.push({ _id: null });
        }
      } else if (status === 'OFFLINE') {
        if (onlineIdsList.length > 0) {
          andConditions.push({
            autoClickerId: { $nin: onlineIdsList },
            phone: { $nin: onlineIdsList },
            uid: { $nin: onlineIdsList }
          });
        }
      }

      const queryFilter = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };

      const [totalCount, users] = await Promise.all([
        SikkithuUser.countDocuments(queryFilter),
        SikkithuUser.find(queryFilter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean()
      ]);

      const formatted = users.map(user => {
        const clickerId = user.phone || user.autoClickerId || user.uid;
        const room1 = 'sikkithu_' + (user.autoClickerId || '');
        const room2 = 'sikkithu_' + (user.phone || '');
        const isOnline = (
          (sikkithuIo.adapter.rooms.has(room1) && sikkithuIo.adapter.rooms.get(room1).size > 0) ||
          (sikkithuIo.adapter.rooms.has(room2) && sikkithuIo.adapter.rooms.get(room2).size > 0)
        );
        const sub = buildSikkithuSubscriptionPayload(user);
        return {
          id: user.uid || user.phone || user.autoClickerId,
          name: user.fullName || 'Unknown',
          phone: user.phone || 'N/A',
          clickerId,
          acceptedTrips: user.autoClickerTrips || 0,
          hasPaidForClicker: sub.hasActiveAccess,
          ...sub,
          isBlocked: user.isAutoClickerBlocked || false,
          isOnline,
          appVersion: user.clickerAppVersion || '1.0.20',
          dailyTrips: user.clickerDailyTripCount || 0,
          dailyEarnings: user.clickerDailyEarnings || 0,
          isDailyLimitActive: false,
          dailyLimitEndTime: 0,
          isExemptToday: false,
          deviceId: user.clickerDeviceId || null
        };
      });

      res.status(200).json({
        users: formatted,
        totalCount,
        totalPages: Math.ceil(totalCount / limit) || 1,
        currentPage: page,
        limit,
        statusCounts: {
          all: allCount,
          updated: updatedCount,
          outdated: outdatedCount,
          online: onlineCount,
          offline: offlineCount,
          freeTrial: freeTrialCount,
          paid: paidCount,
          freeAdmin: freeAdminCount,
          expired: expiredCount,
          blocked: blockedCount
        }
      });
    } catch (error) {
      console.error('[Sikkithu Admin] Get Users Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/sikkithu/users/:driverId/toggle-block', async (req, res) => {
    try {
      const { driverId } = req.params;
      const user = await SikkithuUser.findOne({ $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }] });
      if (!user) return res.status(404).json({ error: 'Driver not found' });

      user.isAutoClickerBlocked = !user.isAutoClickerBlocked;
      await user.save();

      emitToSikkithuUser(user, 'clickerBlockStatus', { isBlocked: user.isAutoClickerBlocked });
      res.status(200).json({ message: 'Sikkithu block status toggled', isBlocked: user.isAutoClickerBlocked });
    } catch (error) {
      console.error('[Sikkithu Admin] Toggle Block Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/sikkithu/users/:driverId/toggle-free-access', async (req, res) => {
    try {
      const { driverId } = req.params;
      const user = await SikkithuUser.findOne({ $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }] });
      if (!user) return res.status(404).json({ error: 'Driver not found' });

      if (typeof req.body?.isFreeByAdmin === 'boolean') {
        user.isFreeByAdmin = req.body.isFreeByAdmin;
      } else {
        user.isFreeByAdmin = !user.isFreeByAdmin;
      }

      const sub = buildSikkithuSubscriptionPayload(user);
      user.hasPaidForClicker = sub.hasActiveAccess;
      await user.save();

      emitToSikkithuUser(user, 'subscriptionUpdated', sub);
      res.status(200).json({
        success: true,
        isFreeByAdmin: user.isFreeByAdmin,
        subscription: sub
      });
    } catch (error) {
      console.error('[Sikkithu Admin] Toggle Free Access Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/sikkithu/users/:driverId/update-trips', async (req, res) => {
    try {
      const { driverId } = req.params;
      const user = await SikkithuUser.findOne({ $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }] });
      if (!user) return res.status(404).json({ error: 'User not found' });

      user.autoClickerTrips = Number(req.body.trips) || 0;
      await user.save();
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/sikkithu/users/:driverId/remove-daily-limit', async (req, res) => {
    try {
      const { driverId } = req.params;
      const user = await SikkithuUser.findOne({ $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }] });
      if (!user) return res.status(404).json({ error: 'Driver not found' });

      user.clickerDailyTripCount = 0;
      user.clickerDailyEarnings = 0;
      user.clickerDailyLimitDate = '';
      await user.save();

      emitToSikkithuUser(user, 'dailyLimitRemoved', { success: true });
      res.status(200).json({ success: true, message: 'Daily limit removed for Sikkithu driver' });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/admin/sikkithu/users/:driverId/reset-device-id', async (req, res) => {
    try {
      const { driverId } = req.params;
      const user = await SikkithuUser.findOne({
        $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }]
      });
      if (!user) return res.status(404).json({ error: 'Driver not found' });

      const oldDevice = user.clickerDeviceId;
      user.clickerDeviceId = null;
      await user.save();

      console.log(`[Sikkithu Admin] Device ID reset for phone=${user.phone}, old=${oldDevice}`);
      res.status(200).json({
        success: true,
        message: `Device ID reset successfully for ${user.fullName || user.phone}.`
      });
    } catch (error) {
      console.error('[Sikkithu Admin] Reset Device ID Error:', error);
      res.status(500).json({ error: error.message });
    }
  });
};
