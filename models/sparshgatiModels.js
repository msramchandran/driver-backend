const mongoose = require('mongoose');

// ─── Sparshgati (Mumbai Hindi) Isolated User Schema & Model ───────────────────
// Stored in dedicated 'sparshgatiusers' collection (100% isolated from SUMMA & Sikkithu)
const sparshgatiUserSchema = new mongoose.Schema({
  uid: { type: String, required: true, unique: true },
  phone: { type: String, default: '', index: true },
  fullName: { type: String, default: 'Driver' },
  autoClickerId: { type: String, default: '' },
  profileImageUrl: { type: String, default: '' },
  vehicleNumber: { type: String, default: 'N/A' },
  status: { type: String, enum: ['pending', 'active', 'rejected', 'blocked'], default: 'active' },
  isRegistered: { type: Boolean, default: true },

  // Auto Clicker Tracking & Subscription
  autoClickerTrips: { type: Number, default: 0 },
  isAutoClickerBlocked: { type: Boolean, default: false },
  hasPaidForClicker: { type: Boolean, default: false },
  isFreeByAdmin: { type: Boolean, default: false },
  subscriptionPlan: { type: String, enum: ['none', 'trial', 'daily', 'weekly'], default: 'none' },
  subscriptionStartDate: { type: Date, default: null },
  expiryDate: { type: Date, default: null },
  trialStartDate: { type: Date, default: null },
  trialEndDate: { type: Date, default: null },
  clickerDeviceId: { type: String, default: null },
  clickerAppVersion: { type: String, default: '1.0.0' },
  clickerDailyTripCount: { type: Number, default: 0 },
  clickerDailyEarnings: { type: Number, default: 0 },
  clickerDailyLimitDate: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
});

// Enforce unique index for non-empty autoClickerId
sparshgatiUserSchema.index(
  { autoClickerId: 1 },
  { unique: true, partialFilterExpression: { autoClickerId: { $type: 'string', $gt: '' } } }
);

// Enforce unique index for non-null clickerDeviceId
sparshgatiUserSchema.index(
  { clickerDeviceId: 1 },
  {
    unique: true,
    sparse: true,
    partialFilterExpression: { clickerDeviceId: { $type: 'string', $gt: '' } }
  }
);

const SparshgatiUser = mongoose.model('SparshgatiUser', sparshgatiUserSchema, 'sparshgatiusers');

// ─── Sparshgati Razorpay Payment Audit Schema & Model ────────────────────────
const sparshgatiPaymentSchema = new mongoose.Schema({
  driverId: { type: String, required: true, index: true },
  phone: { type: String, default: '' },
  planId: { type: String, enum: ['daily', 'weekly'], required: true },
  amountRupees: { type: Number, required: true },
  paymentMethod: { type: String, enum: ['checkout', 'qr'], default: 'checkout' },
  razorpayOrderId: { type: String, required: true, unique: true },
  razorpayQrId: { type: String, default: '', index: true },
  razorpayPaymentId: { type: String, default: '' },
  razorpaySignature: { type: String, default: '' },
  status: { type: String, enum: ['created', 'paid', 'failed'], default: 'created' },
  createdAt: { type: Date, default: Date.now },
  paidAt: { type: Date, default: null },
});

const SparshgatiPayment = mongoose.model('SparshgatiPayment', sparshgatiPaymentSchema, 'sparshgatipayments');

// ─── Sparshgati App Version & APK Config Schema & Model ──────────────────────
const sparshgatiConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'sparshgati_config', unique: true },
  latestVersion: { type: String, default: '1.0.0' },
  apkUrl: { type: String, default: '' },
  updatedAt: { type: Date, default: Date.now },
});

const SparshgatiConfig = mongoose.model('SparshgatiConfig', sparshgatiConfigSchema, 'sparshgaticonfigs');

// ─── Sparshgati Atomic Counter Schema & Model ────────────────────────────────
const sparshgatiCounterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 10000 },
});

const SparshgatiCounter = mongoose.model('SparshgatiCounter', sparshgatiCounterSchema, 'sparshgaticounters');

async function generateUniqueSparshgatiId() {
  let counter = await SparshgatiCounter.findOneAndUpdate(
    { _id: 'sparshgati_id_seq' },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );

  if (counter.seq < 10000) {
    counter = await SparshgatiCounter.findOneAndUpdate(
      { _id: 'sparshgati_id_seq' },
      { $set: { seq: 10001 } },
      { new: true }
    );
  }

  let candidateId = `SG-CLK-${counter.seq}`;
  let exists = await SparshgatiUser.findOne({ autoClickerId: candidateId });
  while (exists) {
    counter = await SparshgatiCounter.findOneAndUpdate(
      { _id: 'sparshgati_id_seq' },
      { $inc: { seq: 1 } },
      { new: true }
    );
    candidateId = `SG-CLK-${counter.seq}`;
    exists = await SparshgatiUser.findOne({ autoClickerId: candidateId });
  }

  return candidateId;
}

async function getSparshgatiConfig() {
  let config = await SparshgatiConfig.findOne({ key: 'sparshgati_config' });
  if (!config) {
    config = await SparshgatiConfig.create({
      key: 'sparshgati_config',
      latestVersion: '1.0.0',
      apkUrl: '',
    });
  }
  return config;
}

function buildSparshgatiSubscriptionPayload(user) {
  const nowMs = Date.now();
  const isFreeByAdmin = Boolean(user.isFreeByAdmin);
  const plan = user.subscriptionPlan || 'none';
  const expiryMs = user.expiryDate ? new Date(user.expiryDate).getTime() : 0;
  const trialEndMs = user.trialEndDate ? new Date(user.trialEndDate).getTime() : 0;
  const isInFreeTrial = !isFreeByAdmin && plan === 'trial' && expiryMs > nowMs;
  const isPaidActive = !isFreeByAdmin && plan !== 'trial' && expiryMs > nowMs;
  const hasActiveAccess = isFreeByAdmin || isInFreeTrial || isPaidActive;
  const effectiveTrialEndMs = trialEndMs > 0 ? trialEndMs : (plan === 'trial' ? expiryMs : 0);
  const trialRemainingMs = isInFreeTrial ? Math.max(0, expiryMs - nowMs) : 0;
  const trialHoursRemaining = isInFreeTrial ? Math.ceil(trialRemainingMs / (60 * 60 * 1000)) : 0;
  const trialDaysRemaining = isInFreeTrial ? Math.ceil(trialRemainingMs / (24 * 60 * 60 * 1000)) : 0;
  const hasTrialEnded = Boolean(effectiveTrialEndMs > 0 && nowMs >= effectiveTrialEndMs);

  return {
    isFreeByAdmin,
    subscriptionPlan: plan,
    subscriptionStartDate: user.subscriptionStartDate ? new Date(user.subscriptionStartDate).toISOString() : null,
    expiryDate: user.expiryDate ? new Date(user.expiryDate).toISOString() : null,
    expiryTimestamp: expiryMs,
    trialStartDate: user.trialStartDate ? new Date(user.trialStartDate).toISOString() : null,
    trialEndDate: user.trialEndDate ? new Date(user.trialEndDate).toISOString() : null,
    isInFreeTrial,
    trialDaysRemaining,
    trialHoursRemaining,
    hasTrialEnded,
    isPaidActive,
    hasActiveAccess,
    serverTime: nowMs,
  };
}

module.exports = {
  SparshgatiUser,
  SparshgatiPayment,
  SparshgatiConfig,
  SparshgatiCounter,
  generateUniqueSparshgatiId,
  getSparshgatiConfig,
  buildSparshgatiSubscriptionPayload,
};
