require('dotenv').config();
const crypto = require('crypto');
if (typeof globalThis.crypto === 'undefined') {
  globalThis.crypto = crypto;
}

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const Razorpay = require('razorpay');
const admin = require('firebase-admin');
const { getMessaging } = require('firebase-admin/messaging');
const { initializeApp, cert } = require('firebase-admin/app');

// Initialize Razorpay instance from environment variables (.env)
const razorpayInstance = (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)
  ? new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    })
  : null;

const CLICKER_PLANS = {
  daily: {
    id: 'daily',
    name: 'Daily Plan',
    amountRupees: 9,
    amountPaise: 900,
    durationMs: 24 * 60 * 60 * 1000, // Exact 24 hours
  },
  weekly: {
    id: 'weekly',
    name: 'Weekly Plan',
    amountRupees: 49,
    amountPaise: 4900,
    durationMs: 7 * 24 * 60 * 60 * 1000, // Exact 7 days (168 hours)
  },
};

// Initialize Firebase Admin
try {
  const serviceAccount = require('./serviceAccountKey.json');
  initializeApp({
    credential: cert(serviceAccount)
  });
  console.log("✅ Firebase Admin initialized successfully!");
} catch (error) {
  console.error("❌ Firebase Admin initialization failed:", error.message);
}

const app = express();
const server = http.createServer(app);

// Enable CORS manual headers middleware
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
  if (req.method === 'OPTIONS') {
      res.header('Access-Control-Allow-Methods', 'PUT, POST, PATCH, DELETE, GET');
      return res.status(200).json({});
  }
  next();
});

app.use(express.json({
  verify: (req, res, buf) => {
    if (req.originalUrl && req.originalUrl.includes('/webhook')) {
      req.rawBody = buf.toString('utf8');
    }
  }
}));

const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir);
}
app.use('/uploads', express.static(uploadDir));

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, 'uploads/'),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage: storage });

app.use((req, res, next) => {
  console.log(`${req.method} request to: ${req.url}`);
  next();
});

const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

const mongoURI = 'mongodb+srv://msramchandran2_db_user:LXruemGHHozPvaaF@ramachandrancluster.0jq4kie.mongodb.net/azhai_db?retryWrites=true&w=majority';

mongoose.connect(mongoURI)
  .then(() => console.log("✅ Connected to MongoDB Atlas Successfully!"))
  .catch(err => console.error("❌ MongoDB Connection Error:", err));

const userSchema = new mongoose.Schema({
  uid: { type: String, required: true, unique: true },
  phone: { type: String, default: '' },
  email: { type: String, default: '' },
  fullName: String,
  dob: String,
  gender: String,
  selectedVehicle: String,
  vehicleNumber: String,
  dlNumber: String,
  idType: String,
  idNumber: String,
  profileImageUrl: String,
  dlFrontUrl: String,
  dlBackUrl: String,
  rcFrontUrl: String,
  rcBackUrl: String,
  idFrontUrl: String,
  idBackUrl: String,
  isRegistered: { type: Boolean, default: false },
  fcmToken: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'active', 'rejected', 'blocked'], default: 'pending' },
  forceUpdate: { type: Boolean, default: false },
  appVersion: { type: String, default: '1.0.0' },
  createdAt: { type: Date, default: Date.now },
  // 💰 Wallet & Referrals
  walletBalance: { type: Number, default: 0 },
  hasReceivedSignupBonus: { type: Boolean, default: false },
  referralCode: { type: String },
  driverReferralCount: { type: Number, default: 0 },
  customerReferralCount: { type: Number, default: 0 },
  promoTripsPoints: { type: Number, default: 0 },
  usedReferralCodes: [{ type: String }],
  walletTransactions: [
    {
      amount: Number,
      description: String,
      date: { type: Date, default: Date.now }
    }
  ],
  lastAutoPassDate: { type: String },
  // 🗑️ Account Deletion Tracking
  isDeleted: { type: Boolean, default: false },
  deleteReason: { type: String, default: '' },
  deletedAt: { type: Date },
  dutyHistory: [
    {
      startedAt: { type: Date },
      endedAt: { type: Date },
      durationSeconds: { type: Number },
    }
  ],
  // 💰 Driver Trip History for Earnings
  tripHistory: [
    {
      rideId:      { type: String },
      customerId:  { type: String },
      pickup:      { type: String },
      drop:        { type: String },
      fare:        { type: String },
      distance:    { type: String },
      vehicleType: { type: String },
      completedAt: { type: Date, default: Date.now },
    }
  ],
  // ⚡ Auto Clicker Tracking & Subscription
  autoClickerId: { type: String, default: '' },
  autoClickerTrips: { type: Number, default: 0 },
  isAutoClickerBlocked: { type: Boolean, default: false },
  hasPaidForClicker: { type: Boolean, default: false },
  isFreeByAdmin: { type: Boolean, default: false },
  subscriptionPlan: { type: String, enum: ['none', 'daily', 'weekly'], default: 'none' },
  subscriptionStartDate: { type: Date, default: null },
  expiryDate: { type: Date, default: null },
  clickerDeviceId: { type: String, default: null },
  clickerAppVersion: { type: String, default: '1.0.0' },
  clickerDailyTripCount: { type: Number, default: 0 },
  clickerDailyEarnings: { type: Number, default: 0 },

  // 🎬 Rewarded AD Tracking
  lastAdWatchedAt: { type: Date, default: null },
  adWatchCount: { type: Number, default: 0 },
});

// Enforce unique index for non-empty autoClickerId
userSchema.index(
  { autoClickerId: 1 },
  { unique: true, partialFilterExpression: { autoClickerId: { $type: 'string', $gt: '' } } }
);

// 🔒 Device Binding: Enforce unique index for non-null clickerDeviceId
// sparse:true + partialFilterExpression → null/empty values இருக்கும் பழைய users-க்கு duplicate error வராது
userSchema.index(
  { clickerDeviceId: 1 },
  {
    unique: true,
    sparse: true,
    partialFilterExpression: { clickerDeviceId: { $type: 'string', $gt: '' } }
  }
);

const User = mongoose.model('User', userSchema);

// ─── Auto Clicker Razorpay Payment Audit Schema & Model ───────────────────────
const clickerPaymentSchema = new mongoose.Schema({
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

const ClickerPayment = mongoose.model('ClickerPayment', clickerPaymentSchema);

function buildSubscriptionPayload(user) {
  const nowMs = Date.now();
  const isFreeByAdmin = Boolean(user.isFreeByAdmin);
  const expiryMs = user.expiryDate ? new Date(user.expiryDate).getTime() : 0;
  const isPaidActive = expiryMs > nowMs;
  const hasActiveAccess = isFreeByAdmin || isPaidActive;
  return {
    isFreeByAdmin,
    subscriptionPlan: user.subscriptionPlan || 'none',
    subscriptionStartDate: user.subscriptionStartDate ? new Date(user.subscriptionStartDate).toISOString() : null,
    expiryDate: user.expiryDate ? new Date(user.expiryDate).toISOString() : null,
    expiryTimestamp: expiryMs,
    isPaidActive,
    hasActiveAccess,
    serverTime: nowMs,
  };
}

// ─── Clicker ID Atomic Counter Schema & Model ────────────────────────────────
const clickerCounterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 10000 },
});
const ClickerCounter = mongoose.model('ClickerCounter', clickerCounterSchema);

/**
 * Generates a guaranteed 100% unique Auto Clicker ID using MongoDB atomic $inc.
 * Thread-safe and race-condition proof.
 */
async function generateUniqueClickerId() {
  let counter = await ClickerCounter.findOneAndUpdate(
    { _id: 'clicker_id_seq' },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );

  // Guarantee sequence starts at least at 10001 (never collides with legacy 4-digit IDs)
  if (counter.seq < 10000) {
    counter = await ClickerCounter.findOneAndUpdate(
      { _id: 'clicker_id_seq' },
      { $set: { seq: 10001 } },
      { new: true }
    );
  }

  let candidateId = `AZ-CLK-${counter.seq}`;

  // Double safety verification against User collection
  let exists = await User.findOne({ autoClickerId: candidateId });
  while (exists) {
    counter = await ClickerCounter.findOneAndUpdate(
      { _id: 'clicker_id_seq' },
      { $inc: { seq: 1 } },
      { new: true }
    );
    candidateId = `AZ-CLK-${counter.seq}`;
    exists = await User.findOne({ autoClickerId: candidateId });
  }

  return candidateId;
}




// 🆕 APK RELEASE SCHEMA — Persist upload version history
// =====================================================
const apkReleaseSchema = new mongoose.Schema({
  versionName: { type: String, required: true },
  fileName: { type: String, required: true },
  uploadedAt: { type: Date, default: Date.now },
  sizeBytes: { type: Number },
});

const ApkRelease = mongoose.model('ApkRelease', apkReleaseSchema);

// 🆕 AUTO CLICKER CONFIG SCHEMA — Holds target version and Vercel download URL
const clickerConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'clicker_config', unique: true },
  latestVersion: { type: String, default: '1.0.0' },
  apkUrl: { type: String, default: 'https://playstore-website-one.vercel.app/autoclicker.apk' },
  updatedAt: { type: Date, default: Date.now },
});

const ClickerConfig = mongoose.model('ClickerConfig', clickerConfigSchema);

async function getClickerConfig() {
  let config = await ClickerConfig.findOne({ key: 'clicker_config' });
  if (!config) {
    config = await ClickerConfig.create({
      key: 'clicker_config',
      latestVersion: '1.0.0',
      apkUrl: 'https://playstore-website-one.vercel.app/autoclicker.apk',
    });
  }
  return config;
}

function isVersionOlder(current, target) {
  if (!current) return true; // Missing version is always treated as old APK!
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

// =====================================================
// 🚖 RIDE SCHEMA — Persist every ride lifecycle
// =====================================================
const rideSchema = new mongoose.Schema({
  rideId:         { type: String, required: true, unique: true },
  customerId:     { type: String, default: '' },
  customerName:   { type: String, default: '' },
  customerPhone:  { type: String, default: '' },
  driverUid:      { type: String, default: '' },
  driverSocketId: { type: String, default: '' },
  driverName:     { type: String, default: '' },
  vehicleNumber:  { type: String, default: '' },
  pickup:         { type: String, default: '' },
  drop:           { type: String, default: '' },
  fare:           { type: String, default: '₹0' },
  promoApplied:   { type: Boolean, default: false },
  promoDiscount:  { type: Number, default: 0 },
  distance:       { type: String, default: '' },
  lat:            { type: Number, default: 0 },  // Customer pickup latitude
  lng:            { type: Number, default: 0 },  // Customer pickup longitude
  dropLat:        { type: Number, default: 0 },  // ✅ FIX: Customer drop latitude
  dropLng:        { type: Number, default: 0 },  // ✅ FIX: Customer drop longitude
  otp:            { type: String, default: '' },
  vehicleType:    { type: String, default: '' },
  status: {
    type: String,
    enum: ['requested', 'accepted', 'started', 'finished', 'canceled', 'timeout'],
    default: 'requested'
  },
  cancelReason:   { type: String, default: '' },
  createdAt:   { type: Date, default: Date.now },
  acceptedAt:  { type: Date },
  startedAt:   { type: Date },
  finishedAt:  { type: Date },
  canceledAt:  { type: Date },
  isCustomerRated: { type: Boolean, default: false },
  rating: { type: Number, default: 0 },
  ratingReason: { type: String, default: '' },
});

const Ride = mongoose.model('Ride', rideSchema);

// =====================================================
// 🎫 SUPPORT TICKET SCHEMA
// =====================================================
const supportTicketSchema = new mongoose.Schema({
  ticketId:      { type: String, required: true, unique: true },
  customerId:    { type: String, required: true },
  customerName:  { type: String, default: '' },
  customerPhone: { type: String, default: '' },
  category:      { type: String, required: true },   // e.g. "Driver Behavior"
  subReason:     { type: String, required: true },   // e.g. "Rude driver"
  description:   { type: String, default: '' },      // optional extra text by customer
  rideId:        { type: String, default: '' },      // optional linked ride
  rideDetails:   {
    pickup:         { type: String, default: '' },
    drop:           { type: String, default: '' },
    fare:           { type: String, default: '' },
    driverName:     { type: String, default: '' },
    vehicleNumber:  { type: String, default: '' },
    driverPhone:    { type: String, default: '' },
    date:           { type: String, default: '' },
  },
  status: {
    type: String,
    enum: ['open', 'in_progress', 'resolved', 'closed'],
    default: 'open'
  },
  adminReplies: [{
    message:   { type: String },
    sentAt:    { type: Date, default: Date.now },
    adminName: { type: String, default: 'Admin' },
  }],
  createdAt:  { type: Date, default: Date.now },
  updatedAt:  { type: Date, default: Date.now },
});
const SupportTicket = mongoose.model('SupportTicket', supportTicketSchema);

// =====================================================
// 🎬 TUTORIAL VIDEO SCHEMA — Admin-managed YouTube videos
// =====================================================
const tutorialVideoSchema = new mongoose.Schema({
  title:       { type: String, required: true },
  description: { type: String, default: '' },
  youtubeUrl:  { type: String, required: true }, // Full YouTube URL e.g. https://youtu.be/xxxxx
  order:       { type: Number, default: 0 },     // Display order in app
  isActive:    { type: Boolean, default: true }, // Show/hide toggle from admin
  createdAt:   { type: Date, default: Date.now },
  updatedAt:   { type: Date, default: Date.now },
});
const TutorialVideo = mongoose.model('TutorialVideo', tutorialVideoSchema);

const rides = {};
const activeDrivers = {};
const activePublicDrivers = {}; // 🆕 Memory store for dashboard public sharing drivers


app.get('/', (req, res) => {
  res.send('✅ Azhai Partner Backend is running!');
});

// ====================================================================
// 🔒 CHECK USER EXISTS API — Prevents Firebase SMS for new users
// POST /api/auth/check-user
// Body: { "phone": "9876543210" }
// Returns: { "exists": true/false }
// ====================================================================
app.post('/api/auth/check-user', async (req, res) => {
  try {
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, error: 'Phone number is required' });
    }

    // Normalize: strip all non-digits, take last 10 digits
    const cleanPhone = phone.replace(/\D/g, '');
    const last10 = cleanPhone.slice(-10);

    if (last10.length < 10) {
      return res.status(400).json({ success: false, error: 'Invalid phone number format' });
    }

    // Search MongoDB for this phone number in multiple formats
    const user = await User.findOne({
      isDeleted: { $ne: true }, // Exclude soft-deleted accounts
      $or: [
        { phone: last10 },
        { phone: `+91${last10}` },
        { phone: `91${last10}` },
        { phone: new RegExp(last10 + '$') }, // ends with last10
      ]
    });

    if (user) {
      console.log(`[CheckUser] ✅ Phone ${last10} FOUND → UID: ${user.uid}`);
      return res.status(200).json({
        exists: true,
        status: user.status || 'pending',
        isRegistered: user.isRegistered || false
      });
    } else {
      console.log(`[CheckUser] ❌ Phone ${last10} NOT FOUND in DB`);
      return res.status(200).json({ exists: false });
    }

  } catch (error) {
    console.error('❌ CheckUser API Error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ====================================================================
// 🔵 SYNC GOOGLE ACCOUNT API
// POST /api/user/sync-google-account
// Body: { "uid": "...", "email": "driver@gmail.com", "displayName": "..." }
// ====================================================================
app.post('/api/user/sync-google-account', async (req, res) => {
  try {
    const { uid, email, displayName } = req.body;
    if (!uid) {
      return res.status(400).json({ success: false, error: 'UID is required' });
    }

    const updateFields = {};
    if (email) updateFields.email = email;

    const user = await User.findOneAndUpdate(
      { uid },
      { $set: updateFields },
      { new: true, upsert: true }
    );

    console.log(`[SyncGoogle] ✅ Synced Google email "${email}" for UID ${uid}`);
    return res.status(200).json({ success: true, email: user.email });
  } catch (error) {
    console.error('❌ Sync Google Account Error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});
// ====================================================================

// ⚡ One-time Migration: Clicker IDs generation deprecated
app.get('/api/admin/generate-clicker-ids', async (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Clicker ID generation is disabled. Mobile number is used as the unique ID.'
  });
});

// 🔴 Updated Register API with Safety Checks and pending status reset
app.post('/register', upload.any(), async (req, res) => {
  console.log("Saving registration data...");
  try {
    let userData;
    if (req.body.userData) {
      userData = JSON.parse(req.body.userData);
    } else {
      userData = req.body;
    }

    if (!userData || !userData.uid) {
      console.log("Error: userData or uid is missing");
      return res.status(400).json({ error: "userData or uid is missing from request" });
    }

    const baseUrl = "http://43.205.135.3:3000"; 

    if (req.files && req.files.length > 0) {
        req.files.forEach(file => {
            if (file.fieldname === 'profileImage') userData.profileImageUrl = `${baseUrl}/uploads/${file.filename}`;
            if (file.fieldname === 'dlFront') userData.dlFrontUrl = `${baseUrl}/uploads/${file.filename}`;
            if (file.fieldname === 'dlBack') userData.dlBackUrl = `${baseUrl}/uploads/${file.filename}`;
            if (file.fieldname === 'rcFront') userData.rcFrontUrl = `${baseUrl}/uploads/${file.filename}`;
            if (file.fieldname === 'rcBack') userData.rcBackUrl = `${baseUrl}/uploads/${file.filename}`;
            if (file.fieldname === 'idFront') userData.idFrontUrl = `${baseUrl}/uploads/${file.filename}`;
            if (file.fieldname === 'idBack') userData.idBackUrl = `${baseUrl}/uploads/${file.filename}`;
        });
    }

    let user = await User.findOne({ uid: userData.uid });
    const isNewRegistration = !user || !user.hasReceivedSignupBonus;

    let updateData = { ...userData, isRegistered: true, status: 'pending' };

    if (isNewRegistration) {
      // Generate Referral Code: First 3 letters of name + last 3 of phone + 2 random digits to prevent collisions
      const namePart = (userData.fullName || 'DRI').substring(0, 3).toUpperCase();
      const phonePart = (userData.phone || '000').slice(-3);
      const referralCode = `${namePart}${phonePart}${Math.floor(10 + Math.random() * 90)}`;
      
      updateData.referralCode = referralCode;
      updateData.hasReceivedSignupBonus = true;
      updateData.walletBalance = 100;
      updateData.walletTransactions = [
        {
          amount: 100,
          description: "100 point credited your wallet",
          date: new Date()
        }
      ];
    }

    user = await User.findOneAndUpdate(
      { uid: userData.uid },
      updateData,
      { upsert: true, new: true }
    );
    console.log("✅ Registration Successful for UID:", userData.uid);
    res.status(200).json({ message: "Success!", user });
  } catch (error) {
    console.error("❌ Register Error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/user/:uid', async (req, res) => {
  try {
    const { phone, appVersion } = req.query;
    let user = await User.findOne({ uid: req.params.uid });
    
    // Fallback: If not found by UID, search by phone number (since UID can change on reinstall)
    if (!user && phone) {
      const cleanPhone = phone.replace(/\D/g, '');
      const last10Digits = cleanPhone.slice(-10);
      
      user = await User.findOne({
        $or: [
          { phone: phone },
          { phone: new RegExp(last10Digits + '$') }
        ]
      });
      
      if (user) {
        user.uid = req.params.uid;
        console.log(`[Self-Healing] Updated driver UID for phone ${phone} to ${req.params.uid}`);
      }
    }

    if (user) {
      // Update app version if sent
      if (appVersion) {
        user.appVersion = appVersion;
        // If driver was blocked by forceUpdate and has opened the updated app (version not 1.0.0), clear block
        if (user.forceUpdate && appVersion !== '1.0.0') {
          user.forceUpdate = false;
          console.log(`[Auto-Update] Driver ${user.uid} updated to version ${appVersion}. Force update cleared!`);
        }
      }
      // Self-healing: if phone is in query and empty/missing/N/A in DB, update it
      if (phone && (!user.phone || user.phone === 'N/A' || user.phone === '')) {
        user.phone = phone;
        console.log(`[Self-Healing] Restored phone number for driver ${user.uid} to ${phone}`);
      }



      await user.save();
      const completedRidesCount = await Ride.countDocuments({ driverUid: req.params.uid, status: 'finished' });
      const userObj = user.toObject();
      userObj.completedRidesCount = completedRidesCount;
      res.status(200).json(userObj);
    } else {
      res.status(200).json({ isRegistered: false });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Reset Driver Registration Status (on Rejection Re-upload)
app.post('/user/:uid/reset', async (req, res) => {
  try {
    const user = await User.findOneAndUpdate(
      { uid: req.params.uid },
      { isRegistered: false, status: 'pending' },
      { new: true }
    );
    if (user) {
      res.status(200).json({ message: "Reset successful", user });
    } else {
      res.status(404).json({ error: "User not found" });
    }
  } catch (error) {
    console.error("❌ Reset Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 💰 Driver Apply Referral API
app.post('/api/driver/:uid/apply-referral', async (req, res) => {
  try {
    const { uid } = req.params;
    const { referralCode } = req.body;

    if (!referralCode) {
      return res.status(400).json({ error: "Referral code is required" });
    }

    // Find current driver
    const currentDriver = await User.findOne({ uid });
    if (!currentDriver) {
      return res.status(404).json({ error: "Driver not found" });
    }

    // 1. Check if driver is trying to use their own referral code
    if (currentDriver.referralCode === referralCode) {
      return res.status(400).json({ error: "You cannot apply your own referral code" });
    }

    // 2. Check if driver already used this specific referral code
    if (currentDriver.usedReferralCodes && currentDriver.usedReferralCodes.includes(referralCode)) {
      return res.status(400).json({ error: "Referral ID already used" });
    }

    // 3. Find the owner of the referral code
    const referrer = await User.findOne({ referralCode });
    if (!referrer) {
      return res.status(404).json({ error: "Invalid Referral ID" });
    }

    // Success! Update current driver
    currentDriver.walletBalance = (currentDriver.walletBalance || 0) + 10;
    if (!currentDriver.usedReferralCodes) currentDriver.usedReferralCodes = [];
    currentDriver.usedReferralCodes.push(referralCode);
    if (!currentDriver.walletTransactions) currentDriver.walletTransactions = [];
    currentDriver.walletTransactions.push({
      amount: 10,
      description: `10 points earned using referral code ${referralCode}`,
      date: new Date()
    });
    await currentDriver.save();

    // Update referrer
    referrer.driverReferralCount = (referrer.driverReferralCount || 0) + 1;
    // Optional: give referrer 10 points too (not strictly requested but usually done)
    referrer.walletBalance = (referrer.walletBalance || 0) + 10;
    if (!referrer.walletTransactions) referrer.walletTransactions = [];
    referrer.walletTransactions.push({
      amount: 10,
      description: `10 points earned from driver signup (${currentDriver.fullName})`,
      date: new Date()
    });
    await referrer.save();

    res.status(200).json({ 
      message: "Referral applied successfully!", 
      walletBalance: currentDriver.walletBalance,
      transactions: currentDriver.walletTransactions
    });

  } catch (error) {
    console.error("❌ Apply Referral Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🎁 Driver apply customer's referral code
app.post('/api/driver/:uid/apply-customer-referral', async (req, res) => {
  try {
    const { uid } = req.params;
    const { customerReferralCode } = req.body;

    if (!customerReferralCode) {
      return res.status(400).json({ error: "Customer Referral code is required" });
    }

    const currentDriver = await User.findOne({ uid });
    if (!currentDriver) {
      return res.status(404).json({ error: "Driver not found" });
    }

    // Check if driver has already used this code
    if (currentDriver.usedReferralCodes && currentDriver.usedReferralCodes.includes(customerReferralCode)) {
      return res.status(400).json({ error: "You have already used this referral code!" });
    }

    // Find the customer with this code
    const customer = await Customer.findOne({ referralCode: customerReferralCode });
    if (!customer) {
      return res.status(404).json({ error: "Invalid customer referral code!" });
    }

    // Check if customer code is already used
    if (customer.isReferralUsed) {
      return res.status(400).json({ error: "This customer referral code has already been used." });
    }

    // Give the driver 10 points
    currentDriver.walletBalance = (currentDriver.walletBalance || 0) + 10;
    if (!currentDriver.usedReferralCodes) currentDriver.usedReferralCodes = [];
    currentDriver.usedReferralCodes.push(customerReferralCode);
    
    // Increment customer referral count for the driver
    currentDriver.customerReferralCount = (currentDriver.customerReferralCount || 0) + 1;
    
    if (!currentDriver.walletTransactions) currentDriver.walletTransactions = [];
    currentDriver.walletTransactions.push({
      amount: 10,
      description: `10 points earned using customer referral code ${customerReferralCode}`,
      date: new Date()
    });
    
    await currentDriver.save();

    // Mark customer's code as used and award them 100 promo points
    customer.isReferralUsed = true;
    customer.promoPoints = 100; // Customer gets 100 promo points (5 trips * 20 points)
    await customer.save();

    res.status(200).json({ 
      message: "Customer Referral applied successfully!", 
      walletBalance: currentDriver.walletBalance,
      transactions: currentDriver.walletTransactions
    });

  } catch (error) {
    console.error("❌ Apply Customer Referral Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🌟 Admin API - Get dashboard summary statistics
app.get('/api/admin/dashboard', async (req, res) => {
  try {
    const completedRides = await Ride.countDocuments({ status: 'finished' });
    const pendingApprovals = await User.countDocuments({ isRegistered: true, status: 'pending' });
    
    const finishedRides = await Ride.find({ status: 'finished' });
    const totalEarnings = finishedRides.reduce((acc, r) => {
      const fareNum = parseFloat(r.fare.toString().replace(/[^0-9.]/g, '')) || 0;
      return acc + fareNum;
    }, 0);

    res.status(200).json({
      totalEarnings,
      completedRides,
      pendingApprovals
    });
  } catch (error) {
    console.error("❌ Dashboard API Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Driver Dashboard Stats API
app.get('/api/driver-dashboard/stats', async (req, res) => {
  try {
    const totalJoined = await User.countDocuments({ isRegistered: true });
    const activeSharing = Object.keys(activePublicDrivers).length;
    res.status(200).json({
      totalJoined,
      activeSharing
    });
  } catch (err) {
    console.error('❌ Error fetching dashboard stats:', err.message);
    res.status(500).json({ error: err.message });
  }
});
// 🆕 Admin API - Get all registered customers
app.get('/api/admin/customers', async (req, res) => {
  try {
    const customers = await Customer.find({ isRegistered: true }).sort({ createdAt: -1 });
    
    const formatted = customers.map(c => {
      return {
        id: c.uid,
        name: c.fullName || 'Unknown Customer',
        phone: c.phone || 'N/A',
        email: c.email || '',
        authProvider: c.email ? 'Google' : 'Phone',
        profileImage: c.profileImageUrl || 'https://via.placeholder.com/150',
        referralCode: c.referralCode || 'N/A',
        isDeleted: c.isDeleted || false,
        tripCount: c.tripHistory ? c.tripHistory.length : 0,
        savedLocationsCount: c.savedLocations ? c.savedLocations.length : 0,
        createdAt: c.createdAt
      };
    });

    res.status(200).json(formatted);
  } catch (error) {
    console.error('❌ Error fetching customers:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Block Customer
app.post('/api/admin/customers/:customerId/block', async (req, res) => {
  try {
    const customer = await Customer.findOneAndUpdate(
      { uid: req.params.customerId },
      { isDeleted: true, deleteReason: 'Blocked by Admin', deletedAt: new Date() },
      { new: true }
    );
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.status(200).json({ message: 'Customer blocked successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Unblock Customer
app.post('/api/admin/customers/:customerId/unblock', async (req, res) => {
  try {
    const customer = await Customer.findOneAndUpdate(
      { uid: req.params.customerId },
      { isDeleted: false, deleteReason: '', $unset: { deletedAt: "" } },
      { new: true }
    );
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.status(200).json({ message: 'Customer unblocked successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Helper: Format a single user document for admin driver list ─────────────
async function formatDriverForAdmin(user) {
  // Run all 3 duplicate checks in parallel (3 queries → 1 round trip each)
  const [vcCount, dlCount, idCount] = await Promise.all([
    user.vehicleNumber && user.vehicleNumber !== 'N/A'
      ? User.countDocuments({ uid: { $ne: user.uid }, vehicleNumber: user.vehicleNumber, isRegistered: true })
      : Promise.resolve(0),
    user.dlNumber && user.dlNumber !== 'N/A'
      ? User.countDocuments({ uid: { $ne: user.uid }, dlNumber: user.dlNumber, isRegistered: true })
      : Promise.resolve(0),
    user.idNumber && user.idNumber !== 'N/A'
      ? User.countDocuments({ uid: { $ne: user.uid }, idNumber: user.idNumber, isRegistered: true })
      : Promise.resolve(0),
  ]);

  const duplicates = {
    vehicleNumber: vcCount > 0,
    dlNumber: dlCount > 0,
    idNumber: idCount > 0,
  };

  // Fetch driver ratings from Ride collection
  const driverRides = await Ride.find({ driverUid: user.uid, rating: { $gt: 0 } });
  const totalRatings = driverRides.length;
  let averageRating = 0;
  let goodReasons = [], badReasons = [];
  const goodReasonCounts = {}, badReasonCounts = {};

  if (totalRatings > 0) {
    let sum = 0;
    driverRides.forEach(r => {
      sum += r.rating;
      if (r.ratingReason) {
        const reasons = r.ratingReason.split(',').map(s => s.trim()).filter(s => s);
        reasons.forEach(reason => {
          if (r.rating < 3) {
            badReasonCounts[reason] = (badReasonCounts[reason] || 0) + 1;
          } else {
            goodReasonCounts[reason] = (goodReasonCounts[reason] || 0) + 1;
          }
        });
      }
    });
    averageRating = Number((sum / totalRatings).toFixed(1));
    goodReasons = Object.entries(goodReasonCounts).map(([reason, count]) => ({ reason, count }));
    badReasons  = Object.entries(badReasonCounts).map(([reason, count]) => ({ reason, count }));
  }

  return {
    id: user.uid,
    name: user.fullName || 'Unknown Driver',
    phone: user.phone || 'N/A',
    email: user.email || '',
    authProvider: user.email ? 'Google' : 'Phone',
    autoVariant: user.selectedVehicle || 'Auto',
    regNumber: user.vehicleNumber || 'N/A',
    status: user.status || 'pending',
    forceUpdate: user.forceUpdate || false,
    appVersion: user.appVersion || '1.0.0',
    profileImage: user.profileImageUrl || 'https://via.placeholder.com/150',
    licensePath: user.dlNumber || 'N/A',
    aadharNumber: user.idNumber || 'N/A',
    dlFront: user.dlFrontUrl || '',
    dlBack: user.dlBackUrl || '',
    rcFront: user.rcFrontUrl || '',
    rcBack: user.rcBackUrl || '',
    idFront: user.idFrontUrl || '',
    idBack: user.idBackUrl || '',
    duplicates,
    averageRating,
    totalRatings,
    goodReasons,
    badReasons,
    clickerId: user.autoClickerId || '',
    clickerTrips: user.autoClickerTrips || 0,
    isClickerBlocked: user.isAutoClickerBlocked || false,
  };
}

// 🆕 Admin API - Get registered drivers (paginated, filtered, searchable)
app.get('/api/admin/drivers', async (req, res) => {
  try {
    const page         = Math.max(1, parseInt(req.query.page)  || 1);
    const limit        = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const statusFilter = req.query.status || 'all';
    const search       = (req.query.search || '').trim();
    const skip         = (page - 1) * limit;

    // ─── Build base MongoDB filter ────────────────────────────────────────────
    const baseFilter = { isRegistered: true };
    if (search) {
      baseFilter.$or = [
        { fullName:      { $regex: search, $options: 'i' } },
        { phone:         { $regex: search, $options: 'i' } },
        { vehicleNumber: { $regex: search, $options: 'i' } },
        { email:         { $regex: search, $options: 'i' } },
      ];
    }

    // ─── Build paginated query filter ─────────────────────────────────────────
    const queryFilter = { ...baseFilter };
    const isRatingFilter = ['good_rating', 'bad_rating'].includes(statusFilter);

    if (!isRatingFilter) {
      if (['pending', 'active', 'blocked', 'rejected'].includes(statusFilter)) {
        queryFilter.status = statusFilter;
      } else if (statusFilter === 'update_pending') {
        queryFilter.forceUpdate = true;
      } else if (statusFilter === 'outdated') {
        queryFilter.appVersion = { $ne: '1.0.1' };
      } else if (statusFilter === 'updated') {
        queryFilter.appVersion = '1.0.1';
      }
    }

    // ─── Status counts + rating aggregation (all run in parallel) ─────────────
    const [
      allCount, pendingCount, activeCount, blockedCount, rejectedCount,
      updatePendingCount, outdatedCount, updatedCount, ratingAgg,
    ] = await Promise.all([
      User.countDocuments({ ...baseFilter }),
      User.countDocuments({ ...baseFilter, status: 'pending' }),
      User.countDocuments({ ...baseFilter, status: 'active' }),
      User.countDocuments({ ...baseFilter, status: 'blocked' }),
      User.countDocuments({ ...baseFilter, status: 'rejected' }),
      User.countDocuments({ ...baseFilter, forceUpdate: true }),
      User.countDocuments({ ...baseFilter, appVersion: { $ne: '1.0.1' } }),
      User.countDocuments({ ...baseFilter, appVersion: '1.0.1' }),
      // Single aggregation for rating counts (much cheaper than per-user queries)
      Ride.aggregate([
        { $match: { rating: { $gt: 0 } } },
        { $group: { _id: '$driverUid', avgRating: { $avg: '$rating' } } },
      ]),
    ]);

    // Build uid→avgRating lookup map (used for rating filter too)
    const ratingMap = {};
    ratingAgg.forEach(r => { ratingMap[r._id] = r.avgRating; });

    const goodRatingCount = ratingAgg.filter(r => r.avgRating >= 3.0).length;
    const badRatingCount  = ratingAgg.filter(r => r.avgRating > 0 && r.avgRating < 3.0).length;

    const statusCounts = {
      all: allCount, pending: pendingCount, active: activeCount,
      blocked: blockedCount, rejected: rejectedCount,
      update_pending: updatePendingCount, outdated: outdatedCount,
      updated: updatedCount, good_rating: goodRatingCount, bad_rating: badRatingCount,
    };

    // ─── Fetch & paginate users ───────────────────────────────────────────────
    let users;
    let totalCount;

    if (isRatingFilter) {
      // Rating filters require computed averageRating — fetch all, filter, then slice
      const allUsers = await User.find(baseFilter).lean();
      const filtered = allUsers.filter(u => {
        const avg = ratingMap[u.uid] || 0;
        return statusFilter === 'good_rating'
          ? avg >= 3.0
          : avg > 0 && avg < 3.0;
      });
      totalCount = filtered.length;
      users = filtered.slice(skip, skip + limit);
    } else {
      [totalCount, users] = await Promise.all([
        User.countDocuments(queryFilter),
        User.find(queryFilter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
      ]);
    }

    // ─── Format only current-page users (heavy work on 20 drivers, not 150+) ─
    const formatted = await Promise.all(users.map(user => formatDriverForAdmin(user)));

    res.status(200).json({
      drivers:     formatted,
      totalCount,
      totalPages:  Math.ceil(totalCount / limit),
      currentPage: page,
      limit,
      statusCounts,
    });
  } catch (error) {
    console.error('❌ Get Drivers API Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Update driver approval status
app.put('/api/admin/drivers/:driverId/status', async (req, res) => {
  try {
    const { driverId } = req.params;
    const { status } = req.body;
    if (!['active', 'rejected', 'pending', 'blocked'].includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    let updateFields = { status };

    const user = await User.findOneAndUpdate(
      { uid: driverId },
      updateFields,
      { new: true }
    );
    if (user) {
      // Emit socket event if status changed to block/unblock real-time
      const activeList = Object.entries(activeDrivers);
      const matches = activeList.filter(([socketId, active]) => active.driverUid === driverId);
      if (status === 'blocked') {
        matches.forEach(([socketId]) => {
          io.to(socketId).emit('driverBlocked', { message: "You are blocked" });
        });
      } else if (status === 'active') {
        matches.forEach(([socketId]) => {
          io.to(socketId).emit('driverUnblocked', { message: "You are unblocked" });
        });
      }
      res.status(200).json({ message: "Status updated successfully", user });
    } else {
      res.status(404).json({ error: "Driver not found" });
    }
  } catch (error) {
    console.error("❌ Update Driver Status API Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Block a driver
app.post('/api/admin/drivers/:driverId/block', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOneAndUpdate({ uid: driverId }, { status: 'blocked' }, { new: true });
    if (user) {
      const activeList = Object.entries(activeDrivers);
      const matches = activeList.filter(([socketId, active]) => active.driverUid === driverId);
      matches.forEach(([socketId]) => {
        io.to(socketId).emit('driverBlocked', { message: "You are blocked" });
      });
      res.status(200).json({ message: "Driver blocked successfully", user });
    } else {
      res.status(404).json({ error: "Driver not found" });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Unblock a driver
app.post('/api/admin/drivers/:driverId/unblock', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOneAndUpdate({ uid: driverId }, { status: 'active' }, { new: true });
    if (user) {
      const activeList = Object.entries(activeDrivers);
      const matches = activeList.filter(([socketId, active]) => active.driverUid === driverId);
      matches.forEach(([socketId]) => {
        io.to(socketId).emit('driverUnblocked', { message: "You are unblocked" });
      });
      res.status(200).json({ message: "Driver unblocked successfully", user });
    } else {
      res.status(404).json({ error: "Driver not found" });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Force app update on a driver
app.post('/api/admin/drivers/:driverId/force-update', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOneAndUpdate({ uid: driverId }, { forceUpdate: true }, { new: true });
    if (user) {
      const activeList = Object.entries(activeDrivers);
      const matches = activeList.filter(([socketId, active]) => active.driverUid === driverId);
      matches.forEach(([socketId]) => {
        io.to(socketId).emit('forceUpdate', { message: "Please update the app" });
      });
      res.status(200).json({ message: "Force update sent successfully", user });
    } else {
      res.status(404).json({ error: "Driver not found" });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Remove force app update on a driver
app.post('/api/admin/drivers/:driverId/remove-force-update', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOneAndUpdate({ uid: driverId }, { forceUpdate: false }, { new: true });
    if (user) {
      const activeList = Object.entries(activeDrivers);
      const matches = activeList.filter(([socketId, active]) => active.driverUid === driverId);
      matches.forEach(([socketId]) => {
        io.to(socketId).emit('forceUpdateRemoved', { message: "Force update removed" });
      });
      res.status(200).json({ message: "Force update removed successfully", user });
    } else {
      res.status(404).json({ error: "Driver not found" });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Force app update on ALL outdated drivers
app.post('/api/admin/drivers/force-update-all', async (req, res) => {
  try {
    // Find all registered users whose appVersion is not '1.0.1'
    const result = await User.updateMany(
      { isRegistered: true, appVersion: { $ne: '1.0.1' } },
      { forceUpdate: true }
    );
    
    // Emit 'forceUpdate' to all connected sockets of outdated drivers
    const outdatedDrivers = await User.find({ isRegistered: true, appVersion: { $ne: '1.0.1' } });
    const outdatedUids = new Set(outdatedDrivers.map(d => d.uid));
    
    const activeList = Object.entries(activeDrivers);
    activeList.forEach(([socketId, active]) => {
      if (outdatedUids.has(active.driverUid)) {
        io.to(socketId).emit('forceUpdate', { message: "Please update the app" });
      }
    });

    res.status(200).json({ 
      message: "Force update triggered for all outdated drivers", 
      modifiedCount: result.modifiedCount 
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Get all ride history logs
app.get('/api/admin/rides', async (req, res) => {
  try {
    const dbRides = await Ride.find().sort({ createdAt: -1 });
    
    const drivers = await User.find({}, 'uid phone');
    const driverPhoneMap = {};
    drivers.forEach(d => driverPhoneMap[d.uid] = d.phone || 'N/A');

    const formatted = dbRides.map(ride => {
      let dateStr = 'N/A';
      if (ride.createdAt) {
        const d = new Date(ride.createdAt);
        dateStr = d.toISOString().replace('T', ' ').substring(0, 16);
      }
      
      let statusStr = ride.status || 'requested';
      
      const fareNum = parseFloat(ride.fare.toString().replace(/[^0-9.]/g, '')) || 0;

      return {
        id: ride.rideId,
        date: dateStr,
        customerName: ride.customerName || 'Customer',
        customerPhone: ride.customerPhone || 'N/A',
        driverName: ride.driverName || 'N/A',
        driverPhone: driverPhoneMap[ride.driverUid] || 'N/A',
        autoVariant: ride.vehicleType || 'Auto',
        pickup: ride.pickup || 'N/A',
        drop: ride.drop || 'N/A',
        fare: fareNum,
        status: statusStr
      };
    });
    res.status(200).json(formatted);
  } catch (error) {
    console.error("❌ Get Rides API Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Update ride status manually
app.put('/api/admin/rides/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    
    if (!status || !['requested', 'accepted', 'started', 'finished', 'canceled', 'timeout'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const updatedRide = await Ride.findOneAndUpdate(
      { rideId: id },
      { status },
      { new: true }
    );

    if (!updatedRide) {
      return res.status(404).json({ error: 'Ride not found' });
    }

    // Update in-memory rides if it exists
    if (rides[id]) {
      rides[id].status = status;
    }

    // Broadcast Socket.IO events to sync customer and driver apps
    io.emit('rideStatusUpdated', { rideId: id, status }); // Generic event
    if (status === 'finished') {
      io.emit('rideFinished', { rideId: id, status: 'finished' });
      delete rides[id];
    } else if (status === 'canceled' || status === 'timeout') {
      io.emit('rideCanceled', { rideId: id, status, reason: 'Canceled by Admin' });
      delete rides[id];
    } else if (status === 'started') {
      io.emit('rideStartedNotification', { rideId: id });
    }

    res.status(200).json({ message: 'Status updated successfully', ride: updatedRide });
  } catch (error) {
    console.error("❌ Update Ride Status API Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Get all active/live rides in the system
app.get('/api/admin/live-rides', async (req, res) => {
  try {
    const activeRides = await Ride.find({
      status: { $in: ['requested', 'accepted', 'started'] }
    }).sort({ createdAt: -1 });

    const formatted = activeRides.map(ride => {
      let dateStr = 'N/A';
      if (ride.createdAt) {
        const d = new Date(ride.createdAt);
        dateStr = d.toISOString().replace('T', ' ').substring(0, 16);
      }
      return {
        id: ride.rideId,
        date: dateStr,
        customerId: ride.customerId || '',
        customerName: ride.customerName || 'Customer',
        customerPhone: ride.customerPhone || 'N/A',
        driverUid: ride.driverUid || 'N/A',
        driverName: ride.driverName || 'N/A',
        vehicleNumber: ride.vehicleNumber || 'N/A',
        pickup: ride.pickup || 'N/A',
        drop: ride.drop || 'N/A',
        fare: ride.fare || '₹0',
        distance: ride.distance || '0 Km',
        status: ride.status,
      };
    });
    res.status(200).json(formatted);
  } catch (error) {
    console.error("❌ Live Rides API Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Upload new Driver App APK file with Version Name
app.post('/api/admin/upload-apk', upload.single('apk'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const tempPath = req.file.path;
    const versionName = req.body.versionName ? req.body.versionName.trim() : '';

    if (!versionName) {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      return res.status(400).json({ error: "Version name is required" });
    }

    const versionedFileName = `app-release-${versionName}.apk`;
    const versionedPath = path.join(__dirname, 'uploads', versionedFileName);
    const latestPath = path.join(__dirname, 'uploads', 'app-release.apk');

    // Save the versioned file
    fs.renameSync(tempPath, versionedPath);

    // Copy to the active release (app-release.apk)
    fs.copyFileSync(versionedPath, latestPath);

    // Save to the upload history database collection
    const release = new ApkRelease({
      versionName,
      fileName: versionedFileName,
      sizeBytes: req.file.size,
      uploadedAt: new Date(),
    });
    await release.save();

    console.log(`✅ New APK v${versionName} uploaded. Copied to uploads/app-release.apk`);
    res.status(200).json({ 
      message: `APK version ${versionName} uploaded and published successfully!`, 
      release,
      url: `http://43.205.135.3:3000/uploads/${versionedFileName}` 
    });
  } catch (error) {
    console.error("❌ APK Upload Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Get APK upload history list
app.get('/api/admin/apk-releases', async (req, res) => {
  try {
    const releases = await ApkRelease.find().sort({ uploadedAt: -1 });
    res.status(200).json(releases);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🆕 Admin API - Get all live drivers for admin panel
app.get('/api/admin/live-drivers', async (req, res) => {
  try {
    const activeList = Object.values(activeDrivers);
    
    if (activeList.length === 0) {
      // FALLBACK: Return registered approved drivers with random coordinates
      const registeredDrivers = await User.find({ isRegistered: true, status: 'active' }).limit(10);
      const mockFormatted = registeredDrivers.map((driver) => ({
        id: driver.uid,
        name: driver.fullName || 'Unknown Driver',
        autoVariant: driver.selectedVehicle || 'Auto',
        lat: 12.9500 + (Math.random() - 0.5) * 0.1,
        lng: 80.1000 + (Math.random() - 0.5) * 0.1,
        profileImage: driver.profileImageUrl || 'https://via.placeholder.com/150'
      }));
      return res.status(200).json(mockFormatted);
    }

    const formattedDrivers = [];
    for (const active of activeList) {
      if (active.driverUid) {
        const driver = await User.findOne({ uid: active.driverUid });
        formattedDrivers.push({
          id: active.driverUid,
          name: driver?.fullName || 'Unknown Driver',
          autoVariant: driver?.selectedVehicle || 'Auto',
          lat: active.lat,
          lng: active.lng,
          profileImage: driver?.profileImageUrl || 'https://via.placeholder.com/150'
        });
      }
    }
    res.status(200).json(formattedDrivers);
  } catch (error) {
    console.error('Error fetching live drivers:', error);
    res.status(500).json({ error: error.message });
  }
});



function getDistance(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// =====================================================
// 🚗 VEHICLE HIERARCHY — Driver can accept which ride types?
// compact auto  → compact auto only
// maxima auto   → compact auto + maxima auto
// XL Auto       → compact auto + maxima auto + XL Auto (all)
// =====================================================
function canDriverAcceptRide(driverVehicleType, rideVehicleType) {
  const d = (driverVehicleType || 'compact auto').toLowerCase().trim();
  const r = (rideVehicleType  || 'compact auto').toLowerCase().trim();
  if (d === 'xl auto')     return true;                                   // XL accepts all
  if (d === 'maxima auto') return r === 'compact auto' || r === 'maxima auto'; // maxima accepts 2
  if (d === 'compact auto') return r === 'compact auto';                  // compact accepts only compact
  return d === r; // fallback: exact match
}

// =====================================================
// 📊 NEARBY VARIANTS API — Customer ride selection screen
// GET /api/nearby-variants?lat=X&lng=Y
// Returns per-variant: count of available drivers + nearest driver distance (km) + ETA (mins)
// =====================================================
app.get('/api/nearby-variants', (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);

  if (isNaN(lat) || isNaN(lng)) {
    return res.status(400).json({ error: 'Valid lat and lng required' });
  }

  // Variant buckets: count + nearest distance per variant
  const buckets = {
    'compact auto': { count: 0, nearestKm: null },
    'maxima auto':  { count: 0, nearestKm: null },
    'XL Auto':      { count: 0, nearestKm: null },
  };

  Object.values(activeDrivers).forEach(driver => {
    if (!driver.lat || !driver.lng) return;
    const dist = getDistance(lat, lng, driver.lat, driver.lng);
    if (dist > 2.0) return; // outside 2km radius

    const rawType = driver.vehicleType || 'compact auto';
    const typeLower = rawType.toLowerCase().trim();

    // Each driver is counted for ALL ride types they can accept (hierarchy)
    // compact auto driver → adds to compact auto bucket only
    // maxima auto driver  → adds to compact auto + maxima auto buckets
    // XL Auto driver      → adds to all 3 buckets
    const addToBucket = (bucketKey) => {
      buckets[bucketKey].count++;
      if (buckets[bucketKey].nearestKm === null || dist < buckets[bucketKey].nearestKm) {
        buckets[bucketKey].nearestKm = dist;
      }
    };

    if (typeLower === 'compact auto') {
      addToBucket('compact auto');
    } else if (typeLower === 'maxima auto') {
      addToBucket('compact auto');
      addToBucket('maxima auto');
    } else if (typeLower === 'xl auto') {
      addToBucket('compact auto');
      addToBucket('maxima auto');
      addToBucket('XL Auto');
    }
  });

  // Calculate ETA: avg auto city speed ≈ 20 km/h → 1km = 3 mins
  // etaMins = ceil(nearestKm / 20 * 60) = ceil(nearestKm * 3)
  const result = {};
  for (const [key, val] of Object.entries(buckets)) {
    const etaMins = val.nearestKm !== null
      ? Math.max(1, Math.ceil(val.nearestKm * 3))
      : null;
    result[key] = {
      count:      val.count,
      nearestKm:  val.nearestKm !== null ? parseFloat(val.nearestKm.toFixed(2)) : null,
      etaMins:    etaMins,   // null if no driver available
    };
  }

  console.log(`📊 /api/nearby-variants at (${lat.toFixed(4)}, ${lng.toFixed(4)}):`, JSON.stringify(result));
  res.status(200).json({ variants: result });
});

io.on('connection', (socket) => {
  console.log('New client connected:', socket.id);

  // Identify auto-clicker flutter app
  socket.on('identifyClicker', async (data) => {
    if (data && data.driverId) {
      socket.join('clicker_' + data.driverId);
      console.log(`AutoClicker joined room clicker_${data.driverId} (version: ${data.appVersion || 'not specified'})`);
      if (data.appVersion) {
        try {
          await User.updateOne(
            { autoClickerId: data.driverId },
            { $set: { clickerAppVersion: data.appVersion } }
          );
        } catch (e) {
          console.error('Error updating clickerAppVersion on socket identify:', e.message);
        }
      }
    }
  });

  // Identify driver — preserve existing lat/lng if already tracked
  socket.on('identifyDriver', (data) => {
    const driverUid = data?.driverUid || data?.driverId || '';
    const isOffDuty = data?.isOffDuty ?? false;
    
    // Attach driverUid to the socket directly so we can find them even if they are off-duty (e.g. during an active ride)
    if (driverUid) {
      socket.driverUid = driverUid;
    }

    if (isOffDuty) {
      delete activeDrivers[socket.id];
      console.log(`✅ Driver identified (OFF DUTY, skipped active list): ${socket.id} uid=${driverUid}`);
      return;
    }

    const existing = activeDrivers[socket.id];
    // Preserve existing location if already tracked, otherwise use coordinates from data, falling back to 0
    activeDrivers[socket.id] = {
      lat:         (existing?.lat !== undefined && existing?.lat !== 0) ? existing.lat : (data?.lat || 0),
      lng:         (existing?.lng !== undefined && existing?.lng !== 0) ? existing.lng : (data?.lng || 0),
      driverUid,
      vehicleType: data?.vehicleType || existing?.vehicleType || 'compact auto', // 🆕 Store vehicle type
      startedAt:   (existing?.startedAt) ? existing.startedAt : new Date(),
    };
    console.log(`✅ Driver identified (ON DUTY): ${socket.id} uid=${driverUid} type=${activeDrivers[socket.id].vehicleType} lat=${activeDrivers[socket.id].lat} lng=${activeDrivers[socket.id].lng}`);
  });

  socket.on('goOffDuty', async () => {
    const active = activeDrivers[socket.id];
    if (active && active.startedAt && active.driverUid) {
      const endedAt = new Date();
      const durationSeconds = Math.round((endedAt - active.startedAt) / 1000);
      try {
        await User.findOneAndUpdate(
          { uid: active.driverUid },
          {
            $push: {
              dutyHistory: {
                startedAt: active.startedAt,
                endedAt: endedAt,
                durationSeconds: durationSeconds
              }
            }
          }
        );
        console.log(`Saved duty session for driver ${active.driverUid}: ${durationSeconds} seconds`);
      } catch (err) {
        console.error("Error saving duty history:", err.message);
      }
    }
    delete activeDrivers[socket.id];
    console.log(`🔴 Driver OFF DUTY: ${socket.id}`);
  });

  // ── Public Driver Dashboard Socket Events ──
  socket.on('joinPublicDashboard', () => {
    const drivers = Object.values(activePublicDrivers);
    socket.emit('publicDriversList', drivers);
    console.log(`Socket ${socket.id} joined public dashboard. Sent ${drivers.length} drivers.`);
  });

  socket.on('updatePublicDriverLocation', (locationData) => {
    const driverUid = locationData.driverUid || '';
    const lat = locationData.lat;
    const lng = locationData.lng;
    if (!driverUid) return;

    activePublicDrivers[driverUid] = {
      driverUid,
      lat,
      lng,
      socketId: socket.id,
      updatedAt: Date.now()
    };

    io.emit('publicDriverLocationUpdate', { driverUid, lat, lng });
    io.emit('publicDriversCount', Object.keys(activePublicDrivers).length);
    console.log(`📍 Public Driver location: ${driverUid} → ${lat}, ${lng}`);
  });

  socket.on('goPublicOffline', (data) => {
    const driverUid = data?.driverUid;
    if (driverUid && activePublicDrivers[driverUid]) {
      delete activePublicDrivers[driverUid];
      io.emit('publicDriverOffline', { driverUid });
      io.emit('publicDriversCount', Object.keys(activePublicDrivers).length);
      console.log(`🔴 Public Driver OFFLINE: ${driverUid}`);
    }
  });

  socket.on('updateDriverLocation', (locationData) => {
    const lat = locationData.lat;
    const lng = locationData.lng;
    // Always update — create entry if missing (handles reconnect case)
    if (activeDrivers[socket.id]) {
      activeDrivers[socket.id].lat = lat;
      activeDrivers[socket.id].lng = lng;
      if (locationData.vehicleType) {
        activeDrivers[socket.id].vehicleType = locationData.vehicleType; // 🆕 Keep type fresh
      }
    } else {
      // Driver sent location but identifyDriver wasn't called yet — register them
      activeDrivers[socket.id] = {
        lat, lng,
        driverUid:   locationData.driverUid || '',
        vehicleType: locationData.vehicleType || 'compact auto', // 🆕
      };
    }
    console.log(`📍 Driver location: ${socket.id} → ${lat}, ${lng} type=${activeDrivers[socket.id]?.vehicleType}`);
    locationData.socketId    = socket.id;
    locationData.vehicleType = activeDrivers[socket.id]?.vehicleType || 'compact auto'; // 🆕 Broadcast type
    socket.broadcast.emit('driverLocationUpdate', locationData);
  });

  // =====================================================
  // GET NEARBY DRIVERS (For initial map load / camera move)
  // =====================================================
  socket.on('getNearbyDrivers', (data) => {
    const lat = parseFloat(data.lat);
    const lng = parseFloat(data.lng);
    if (isNaN(lat) || isNaN(lng)) return;

    Object.keys(activeDrivers).forEach(id => {
      const driver = activeDrivers[id];
      if (driver.lat && driver.lng) {
        const dist = getDistance(lat, lng, driver.lat, driver.lng);
        if (dist <= 3.0) { // 3km radius
          socket.emit('driverLocationUpdate', {
            socketId: id,
            lat: driver.lat,
            lng: driver.lng,
            vehicleType: driver.vehicleType || 'compact auto',
            driverUid: driver.driverUid || ''
          });
        }
      }
    });
  });

  // ── requestRide ──────────────────────────────────────────────────────────────
  socket.on('requestRide', async (rideData) => {
    const rideId = rideData.rideId || rideData.id;
    if (!rideId) return;

    // Fetch customer details from MongoDB
    let customerName = 'Customer';
    let customerPhone = '';
    try {
      const custId = rideData.userId || rideData.customerId || '';
      if (custId) {
        const customer = await Customer.findOne({ uid: custId });
        if (customer) {
          customerName = customer.fullName || 'Customer';
          customerPhone = customer.phone || '';
        }
      }
    } catch (err) {
      console.error('❌ Error fetching customer details in requestRide:', err.message);
    }

    // Attach details to rideData
    rideData.customerName = customerName;
    rideData.customerPhone = customerPhone;

    // ── 🔴 CRITICAL FIX: Reject duplicate requestRide for already-accepted/started rides ──
    // If the client re-emits 'requestRide' for a rideId that has already been accepted
    // (or started/finished), do NOT override the in-memory status back to 'requested'.
    // This prevents a stale client-side retry timer from resurrecting a completed ride
    // search loop and causing an accepted ride to eventually time out on the server.
    if (rides[rideId] && rides[rideId].status !== 'requested') {
      console.log(`[Ride ${rideId}] ⚠️ Ignoring duplicate requestRide — current status is '${rides[rideId].status}'. Not overriding.`);
      return;
    }

    // Track search sessions to prevent overlapping retry loops
    const isRetry = !!rides[rideId];
    if (!rides[rideId]) {
      rides[rideId] = { status: 'requested', searchId: 0, ...rideData };
    } else {
      rides[rideId] = { ...rides[rideId], ...rideData, status: 'requested' };
      rides[rideId].searchId = (rides[rideId].searchId || 0) + 1;
    }
    const currentSearchId = rides[rideId].searchId;

    // Persist to MongoDB
    try {
      await Ride.findOneAndUpdate(
        { rideId },
        {
          rideId,
          customerId:   rideData.userId || rideData.customerId || '',
          customerName: customerName,
          customerPhone: customerPhone,
          pickup:       rideData.pickup || '',
          drop:         rideData.drop || '',
          fare:         rideData.fare || '₹0',
          distance:     rideData.distance || '',
          lat:          rideData.lat     || 0,
          lng:          rideData.lng     || 0,
          dropLat:      rideData.dropLat || 0,
          dropLng:      rideData.dropLng || 0,
          otp:          rideData.otp || '',
          vehicleType:  rideData.vehicleType || '',
          promoApplied: rideData.promoApplied || false,
          promoDiscount: rideData.promoDiscount || 0,
          status:       'requested',
          createdAt:    new Date(),
        },
        { upsert: true, new: true }
      );
      
      console.log(`✅ Ride ${rideId} saved to DB (requested, searchId: ${currentSearchId}) dropLat=${rideData.dropLat} dropLng=${rideData.dropLng}`);
    } catch (err) {
      console.error('❌ DB save requestRide error:', err.message);
    }

    const pLat = rideData.lat;
    const pLng = rideData.lng;
    const requestedVehicleType = rideData.vehicleType || 'compact auto';

    // 🆕 Filter by: distance ≤ 2km AND driver can accept this ride type (hierarchy logic)
    let nearby = Object.keys(activeDrivers)
      .map(id => ({
        id:          id,
        dist:        getDistance(pLat, pLng, activeDrivers[id].lat, activeDrivers[id].lng),
        vehicleType: activeDrivers[id].vehicleType || 'compact auto',
      }))
      .filter(d =>
        d.dist <= 2.0 &&
        canDriverAcceptRide(d.vehicleType, requestedVehicleType)
      )
      .sort((a, b) => a.dist - b.dist);

    console.log(`[Ride ${rideId}] vehicleType="${requestedVehicleType}" | eligible drivers within 2km: ${nearby.length}`);

    // ── 🏍️ RADIUS-BATCHING (Rapido/Ola style) ───────────────────────────────
    //
    // Strategy: split nearby drivers into 3 distance bands and broadcast each
    // band simultaneously after a delay — giving closest drivers priority while
    // NOT wasting precious seconds sending one-by-one.
    //
    //  Wave 1 →  0 – 0.7 km  →  sent immediately  (@ 0 sec)
    //  Wave 2 →  0.7 – 1.5 km → sent after 15 sec  (if still unaccepted)
    //  Wave 3 →  1.5 – 2.0 km → sent after 35 sec  (if still unaccepted)
    //  Timeout →                 fires  after 60 sec
    //
    // Why NOT one-by-one with 2-sec gaps?
    //   → With 10 drivers, gap-based sends the LAST driver at 20 sec.
    //   → That last driver only has 40 sec to respond before timeout.
    //   → Batching gives every driver in each wave the FULL remaining window.
    // ─────────────────────────────────────────────────────────────────────────

    const wave1 = nearby.filter(d => d.dist <= 0.7);
    const wave2 = nearby.filter(d => d.dist > 0.7 && d.dist <= 1.5);
    const wave3 = nearby.filter(d => d.dist > 1.5 && d.dist <= 2.0);

    function broadcastWave(wave, waveNum) {
      // Stop if ride was already accepted / canceled / timed-out
      if (!rides[rideId] || rides[rideId].status !== 'requested') {
        console.log(`[Ride ${rideId}] Wave ${waveNum} skipped — status is '${rides[rideId]?.status || 'gone'}'`);
        return;
      }
      if (wave.length === 0) {
        console.log(`[Ride ${rideId}] Wave ${waveNum} skipped — no drivers in this band`);
        return;
      }
      console.log(`[Ride ${rideId}] 🚀 Wave ${waveNum}: broadcasting to ${wave.length} driver(s) [${wave.map(d => `${d.dist.toFixed(2)}km`).join(', ')}]`);
      wave.forEach(d => io.to(d.id).emit('newRideRequest', rideData));
    }

    if (nearby.length === 0) {
      // No eligible drivers at all — tell customer right away
      console.log(`[Ride ${rideId}] ⚠️ No eligible drivers within 2km — notifying customer immediately`);
      io.emit('noDriversFound', { rideId });
    } else {
      // Wave 1 — immediate (nearest drivers: 0–0.7 km)
      broadcastWave(wave1, 1);

      // Wave 2 — after 15 seconds (mid-range: 0.7–1.5 km)
      setTimeout(() => broadcastWave(wave2, 2), 15000);

      // Wave 3 — after 35 seconds (farthest: 1.5–2.0 km)
      setTimeout(() => broadcastWave(wave3, 3), 35000);
    }

    // Automatic 1-minute server-side timeout from the start (only on first request)
    if (!isRetry) {
      setTimeout(async () => {
        if (rides[rideId] && rides[rideId].status === 'requested') {
          rides[rideId].status = 'timeout';
          io.emit('rideTimedOut', { rideId, status: 'timeout' });
          io.emit('rideCanceled', { rideId, status: 'timeout' }); // notify driver apps to clear
          delete rides[rideId];
          try {
            await Ride.findOneAndUpdate(
              { rideId },
              { status: 'timeout', canceledAt: new Date() }
            );
            console.log(`⏱️ Ride ${rideId} status → timeout (server-side automatic after 60s)`);
          } catch (err) {
            console.error('❌ DB update auto-timeout error:', err.message);
          }
        }
      }, 60000);
    }
    
    // Log for debugging
    console.log(`🔍 requestRide: ${nearby.length} drivers found within 2km for ride ${rideId}`);
    console.log(`📋 All active drivers:`, JSON.stringify(Object.keys(activeDrivers).map(id => ({
      id, lat: activeDrivers[id].lat, lng: activeDrivers[id].lng, uid: activeDrivers[id].driverUid
    }))));
  });

  // ── acceptRide ───────────────────────────────────────────────────────────────
  socket.on('acceptRide', async (data) => {
    const rideId = data.rideId || data.id;
    
    // Check local memory first to fail fast
    if (!rides[rideId] || rides[rideId].status !== 'requested') {
      socket.emit('rideAcceptedByOther', { rideId });
      return;
    }

    try {
      // Atomic database update using query constraints to prevent race conditions
      const updatedRide = await Ride.findOneAndUpdate(
        { rideId, status: 'requested' },
        {
          status:         'accepted',
          driverUid:      data.driverUid || '',
          driverSocketId: socket.id,
          driverName:     data.driverName || '',
          vehicleNumber:  data.vehicleNumber || '',
          customerName:   (rides[rideId] && rides[rideId].customerName) || 'Customer',
          customerPhone:  (rides[rideId] && rides[rideId].customerPhone) || '',
          acceptedAt:     new Date(),
        },
        { new: true }
      );

      // If updatedRide is null, it means another driver's request completed the update first
      if (!updatedRide) {
        console.log(`⚠️ Race condition: Driver ${data.driverName} tried to accept ride ${rideId} but it was already taken.`);
        if (rides[rideId]) rides[rideId].status = 'accepted';
        socket.emit('rideAcceptedByOther', { rideId });
        return;
      }

      // STRICT DB CHECK: Query the database and verify the write was successful
      if (updatedRide.status === 'accepted' && updatedRide.driverUid === data.driverUid) {
        console.log(`🔍 Database Verified: Ride ${rideId} successfully assigned to driver ${data.driverName} in DB.`);
        
        // ✅ FIX: Include ALL ride data (coordinates + drop info) in confirmationData
        // This ensures TripDetailsScreen and DropLocationScreen get the correct locations
        const rideCache = rides[rideId];
        const driverData = await User.findOne({ uid: updatedRide.driverUid });
        
        const confirmationData = {
          // Identity
          id:            rideId,
          rideId:        rideId,
          driverUid:     updatedRide.driverUid,
          driverName:    updatedRide.driverName,
          vehicleNumber: updatedRide.vehicleNumber,
          profileImageUrl: driverData ? driverData.profileImageUrl : '',
          phone:         driverData ? driverData.phone : '',
          // Customer info
          customerId:    rideCache.userId || rideCache.customerId || '',
          userId:        rideCache.userId || rideCache.customerId || '',
          customerName:  rideCache.customerName  || 'Customer',
          customerPhone: rideCache.customerPhone || '',
          // Pickup info (for TripDetailsScreen map & navigation)
          pickup:        rideCache.pickup  || '',
          lat:           rideCache.lat     || updatedRide.lat     || 0,
          lng:           rideCache.lng     || updatedRide.lng     || 0,
          // Drop info (for DropLocationScreen map & navigation) ✅
          drop:          rideCache.drop    || '',
          dropLat:       rideCache.dropLat || updatedRide.dropLat || 0,
          dropLng:       rideCache.dropLng || updatedRide.dropLng || 0,
          // Trip details
          fare:          rideCache.fare     || updatedRide.fare     || '₹0',
          distance:      rideCache.distance || updatedRide.distance || '',
          otp:           rideCache.otp      || updatedRide.otp      || '',
          vehicleType:   rideCache.vehicleType || updatedRide.vehicleType || (driverData ? driverData.selectedVehicle : ''),
          promoApplied:  rideCache.promoApplied || false,
          promoDiscount: rideCache.promoDiscount || 0,
        };

        rides[rideId].status = 'accepted';
        io.emit('rideAccepted', confirmationData);
        sendCustomerFCM(confirmationData.customerId, 'Ride Accepted', `Driver ${data.driverName} has accepted your ride`, { event: 'rideAccepted', rideId });
        socket.broadcast.emit('rideAcceptedByOther', { rideId });
        console.log(`✅ Ride ${rideId} → accepted by ${data.driverName} | pickup=(${confirmationData.lat},${confirmationData.lng}) drop=(${confirmationData.dropLat},${confirmationData.dropLng})`);
      } else {
        console.log(`❌ Database Verification Failed for ride ${rideId}. Mismatch detected.`);
        socket.emit('rideAcceptedByOther', { rideId });
      }
    } catch (err) {
      console.error('❌ DB update acceptRide error:', err.message);
    }
  });

  // ── rideStarted ──────────────────────────────────────────────────────────────
  socket.on('rideStarted', async (data) => {
    const rideId = data.rideId;
    if (rides[rideId]) rides[rideId].status = 'started';
    socket.broadcast.emit('rideStartedNotification', data);

    try {
      const rideDoc = await Ride.findOne({ rideId });
      if (rideDoc && rideDoc.customerId) {
        sendCustomerFCM(rideDoc.customerId, 'Ride Started', 'Your ride has started.', { event: 'rideStarted', rideId });
      }
      
      await Ride.findOneAndUpdate(
        { rideId },
        { status: 'started', startedAt: new Date() }
      );
      console.log(`✅ Ride ${rideId} status → started`);
    } catch (err) {
      console.error('❌ DB update rideStarted error:', err.message);
    }
  });

  // ── rideFinished ─────────────────────────────────────────────────────────────
  socket.on('rideFinished', async (data) => {
    const rideId = data.rideId;
    if (rides[rideId]) rides[rideId].status = 'finished';
    io.emit('rideFinished', { rideId, status: 'finished' });
    delete rides[rideId];

    try {
      const rideDoc = await Ride.findOne({ rideId });
      if (rideDoc && rideDoc.customerId) {
        sendCustomerFCM(rideDoc.customerId, 'Ride Finished', 'Your ride has been completed.', { event: 'rideFinished', rideId });
      }
      
      const ride = await Ride.findOneAndUpdate(
        { rideId },
        { status: 'finished', finishedAt: new Date() },
        { new: true }
      );
      console.log(`✅ Ride ${rideId} status → finished`);

      // Save earnings to driver's trip history in User collection
      if (ride && ride.driverUid) {
        let driver = await User.findOneAndUpdate(
          { uid: ride.driverUid },
          {
            $push: {
              tripHistory: {
                $each: [{
                  rideId:        rideId,
                  customerId:    ride.customerId,
                  pickup:        ride.pickup,
                  drop:          ride.drop,
                  fare:          ride.fare,
                  distance:      ride.distance,
                  vehicleType:   ride.vehicleType,
                  completedAt:   new Date(),
                }],
                $slice: -100,  // keep last 100 trips
              }
            }
          },
          { new: true }
        );
        console.log(`✅ Earnings saved for driver ${ride.driverUid}`);

        // --- Azhai Auto Pass Logic ---
        if (driver) {
          const startOfToday = new Date();
          startOfToday.setHours(0, 0, 0, 0);
          
          const todaysTrips = await Ride.countDocuments({
             driverUid: driver.uid,
             status: 'finished',
             finishedAt: { $gte: startOfToday }
          });

          const todayDateString = startOfToday.toISOString().split('T')[0];

          if (todaysTrips > 3 && driver.lastAutoPassDate !== todayDateString) {
             driver.walletBalance = (driver.walletBalance || 0) - 10;
             driver.lastAutoPassDate = todayDateString;
             if (!driver.walletTransactions) driver.walletTransactions = [];
             driver.walletTransactions.push({
               amount: -10,
               description: "Azhai Auto Pass: 10 points deducted for >3 trips today",
               date: new Date()
             });
             await driver.save();
             console.log(`📉 Azhai Auto Pass applied for driver ${driver.uid} (Trip #${todaysTrips} today)`);
          }
        }
        
        // --- Promo Earn Logic ---
        if (driver && ride.promoApplied) {
           const pointsToAdd = parseInt(ride.promoDiscount, 10) || 20;
           driver.promoTripsPoints = (driver.promoTripsPoints || 0) + pointsToAdd;
           driver.walletBalance = (driver.walletBalance || 0) + pointsToAdd;
           if (!driver.walletTransactions) driver.walletTransactions = [];
           driver.walletTransactions.push({
             amount: ride.promoDiscount || 20,
             description: `Earned ${ride.promoDiscount || 20} points from Customer Promo on Ride ${ride.rideId}`,
             date: new Date()
           });
           await driver.save();
           console.log(`💰 Driver ${driver.uid} earned ${ride.promoDiscount || 20} points from customer promo.`);
        }
      }

      // --- Customer Promo Deduction Logic ---
      if (ride && ride.promoApplied) {
        const custId = ride.customerId || ride.userId;
        if (custId) {
          const cust = await Customer.findOne({ uid: custId });
          const discountToApply = ride.promoDiscount || 20;
          if (cust && cust.promoPoints >= discountToApply) {
            cust.promoPoints -= discountToApply;
            cust.promoTripsUsed = (cust.promoTripsUsed || 0) + 1;
            await cust.save();
            console.log(`⭐ Customer ${custId} deducted ${discountToApply} promo points for completed Ride ${rideId}. Remaining: ${cust.promoPoints}`);
          }
        }
      }
    } catch (err) {
      console.error('❌ DB update rideFinished error:', err.message);
    }
  });

  // ── cancelRide ───────────────────────────────────────────────────────────────
  socket.on('cancelRide', async (data) => {
    const rideId = data.rideId;
    const reason = data.reason || '';
    const source = data.source || 'admin';
    if (rides[rideId]) {
      rides[rideId].status = 'canceled';
      rides[rideId].cancelReason = reason;
    }
    io.emit('rideCanceled', { rideId, status: 'canceled', reason, source });
    delete rides[rideId];

    try {
      const rideDoc = await Ride.findOne({ rideId });
      if (rideDoc && rideDoc.customerId) {
        sendCustomerFCM(rideDoc.customerId, 'Ride Canceled', `Your ride was canceled: ${reason}`, { event: 'rideCanceled', rideId });
      }
      
      await Ride.findOneAndUpdate(
        { rideId },
        { 
          status: 'canceled', 
          canceledAt: new Date(),
          cancelReason: reason
        }
      );
      console.log(`✅ Ride ${rideId} status → canceled (Reason: ${reason})`);
    } catch (err) {
      console.error('❌ DB update cancelRide error:', err.message);
    }
  });

  // ── timeoutRide ──────────────────────────────────────────────────────────────
  socket.on('timeoutRide', async (data) => {
    const rideId = data.rideId;
    if (rides[rideId]) {
      if (rides[rideId].status !== 'requested') {
        console.log(`⏳ Ride ${rideId} is already ${rides[rideId].status}. Ignoring client timeout.`);
        return;
      }
      rides[rideId].status = 'timeout';
      delete rides[rideId];
    } else {
      // Check DB if not in memory (to prevent race conditions)
      try {
        const existingRide = await Ride.findOne({ rideId });
        if (existingRide && existingRide.status !== 'requested') {
           console.log(`⏳ Ride ${rideId} is already ${existingRide.status} in DB. Ignoring client timeout.`);
           return;
        }
      } catch (err) {
        console.error('❌ DB check timeoutRide error:', err.message);
      }
    }
    io.emit('rideTimedOut', { rideId, status: 'timeout' });
    io.emit('rideCanceled', { rideId, status: 'timeout' }); // notify driver app
    try {
      await Ride.findOneAndUpdate(
        { rideId, status: 'requested' }, // only update if currently requested
        { status: 'timeout', canceledAt: new Date() }
      );
      console.log(`✅ Ride ${rideId} status → timeout (client-initiated)`);
    } catch (err) {
      console.error('❌ DB update timeoutRide error:', err.message);
    }
  });

  socket.on('driverArrived', (data) => {
    socket.broadcast.emit('driverArrivedAtPickup', data);
  });

  // =====================================================
  // CHAT EVENTS (In-memory for active rides)
  // =====================================================
  socket.on('sendMessage', async (data) => {
    const { rideId, sender, text, timestamp } = data;
    if (rides[rideId]) {
      if (!rides[rideId].chat) rides[rideId].chat = [];
      const msgId = Date.now().toString();
      const message = { id: msgId, sender, text, timestamp: timestamp || new Date(), status: 'sent' };
      rides[rideId].chat.push(message);

      // 🛡️ DB Fallback: If driverUid or customerId missing in memory (e.g. after server restart), load from DB
      if (!rides[rideId].driverUid || !rides[rideId].customerId) {
        try {
          const rideDoc = await Ride.findOne({ rideId });
          if (rideDoc) {
            if (!rides[rideId].driverUid)    rides[rideId].driverUid    = rideDoc.driverUid;
            if (!rides[rideId].customerId)   rides[rideId].customerId   = rideDoc.customerId;
            if (!rides[rideId].customerName) rides[rideId].customerName = rideDoc.customerName;
            if (!rides[rideId].driverName)   rides[rideId].driverName   = rideDoc.driverName;
            console.log(`[CHAT] Repopulated cache from DB: driverUid=${rides[rideId].driverUid}, customerId=${rides[rideId].customerId}`);
          }
        } catch (err) {
          console.error('[CHAT] DB fallback error:', err.message);
        }
      }

      // Emit to the other party (customer or driver app)
      if (sender === 'customer') {
        const driverUid = rides[rideId].driverUid;
        let currentDriverSocketId = rides[rideId].driverSocketId;
        
        // Find latest socket ID in case the driver reconnected
        if (driverUid) {
          for (const [socketId, driverData] of Object.entries(activeDrivers)) {
            if (driverData.driverUid === driverUid) {
              currentDriverSocketId = socketId;
              break;
            }
          }
        }
        
        if (currentDriverSocketId) {
          io.to(currentDriverSocketId).emit('receiveMessage', { rideId, message });
        }
        
        // 🚀 Send FCM Push Notification to Driver
        if (driverUid) {
          const customerName = rides[rideId].customerName || 'Customer';
          sendDriverFCM(
            driverUid,
            `Message from ${customerName}`,
            text,
            { type: 'chat', rideId: rideId, messageId: msgId }
          );
        }
      } else {
        // Driver → Customer: emit via socket
        io.emit('receiveMessage', { rideId, message });
        
        // 🚀 Send FCM Push Notification to Customer
        const customerId = rides[rideId].customerId;
        if (customerId) {
          const driverName = activeDrivers[socket.id]?.name || rides[rideId].driverName || 'Driver';
          sendCustomerFCM(
            customerId,
            `Message from ${driverName}`,
            text,
            { type: 'chat', rideId: rideId, messageId: msgId }
          );
        }
      }
    }
  });


  socket.on('getChatHistory', (data) => {
    const { rideId } = data;
    if (rides[rideId] && rides[rideId].chat) {
      socket.emit('chatHistory', { rideId, chat: rides[rideId].chat });
    }
  });

  socket.on('messageRead', (data) => {
    const { rideId, messageId } = data;
    if (rides[rideId] && rides[rideId].chat) {
      const msg = rides[rideId].chat.find(m => m.id === messageId);
      if (msg) {
        msg.status = 'read';
        io.emit('messageStatusUpdated', { rideId, messageId, status: 'read' });
      }
    }
  });

  socket.on('disconnect', async () => {
    const active = activeDrivers[socket.id];
    if (active && active.startedAt && active.driverUid) {
      const endedAt = new Date();
      const durationSeconds = Math.round((endedAt - active.startedAt) / 1000);
      try {
        await User.findOneAndUpdate(
          { uid: active.driverUid },
          {
            $push: {
              dutyHistory: {
                startedAt: active.startedAt,
                endedAt: endedAt,
                durationSeconds: durationSeconds
              }
            }
          }
        );
        console.log(`Saved duty session on disconnect for driver ${active.driverUid}: ${durationSeconds} seconds`);
      } catch (err) {
        console.error("Error saving duty history on disconnect:", err.message);
      }
    }
    delete activeDrivers[socket.id];
    
    // Clean up from activePublicDrivers
    for (const [driverUid, driverData] of Object.entries(activePublicDrivers)) {
      if (driverData.socketId === socket.id) {
        delete activePublicDrivers[driverUid];
        io.emit('publicDriverOffline', { driverUid });
        io.emit('publicDriversCount', Object.keys(activePublicDrivers).length);
        console.log(`Cleaned up public driver on disconnect: ${driverUid}`);
      }
    }
    
    io.emit('driverOffline', { socketId: socket.id });
    console.log('Client disconnected:', socket.id);
  });
});

// =====================================================
// 🚖 ACTIVE RIDE QUERY — App restart recovery
// =====================================================

// Customer: get their active ride
app.get('/ride/active-customer/:uid', async (req, res) => {
  try {
    const ride = await Ride.findOne({
      customerId: req.params.uid,
      $or: [
        { status: { $in: ['requested', 'accepted', 'started'] } },
        { status: 'finished', isCustomerRated: { $ne: true } }
      ]
    }).sort({ createdAt: -1 });
    res.status(200).json({ ride: ride || null });
  } catch (err) {
    console.error('❌ active-customer error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Customer: rate a finished ride
app.post('/ride/:rideId/rate', async (req, res) => {
  try {
    const { rating, ratingReason } = req.body;
    const ride = await Ride.findOneAndUpdate(
      { rideId: req.params.rideId },
      { 
        isCustomerRated: true,
        rating: rating || 0,
        ratingReason: ratingReason || ''
      },
      { new: true }
    );
    if (!ride) return res.status(404).json({ error: 'Ride not found' });
    res.status(200).json({ message: 'Rating saved successfully', ride });
  } catch (err) {
    console.error('❌ rate-ride error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Driver: get their active ride
app.get('/ride/active-driver/:uid', async (req, res) => {
  try {
    const ride = await Ride.findOne({
      driverUid: req.params.uid,
      status: { $in: ['accepted', 'started'] }
    }).sort({ acceptedAt: -1 });
    
    if (ride) {
      let customerName = ride.customerName || 'Customer';
      let customerPhone = ride.customerPhone || '';
      if ((!customerPhone || customerName === 'Customer') && ride.customerId) {
        const customer = await Customer.findOne({ uid: ride.customerId });
        if (customer) {
          customerName = customer.fullName || 'Customer';
          customerPhone = customer.phone || '';
        }
      }
      
      const rideObj = ride.toObject();
      rideObj.customerName = customerName;
      rideObj.customerPhone = customerPhone;
      return res.status(200).json({ ride: rideObj });
    }
    
    res.status(200).json({ ride: null });
  } catch (err) {
    console.error('❌ active-driver error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// =====================================================
// 💰 DRIVER EARNINGS API
// =====================================================
app.get('/driver/:uid/earnings', async (req, res) => {
  try {
    const { uid } = req.params;

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart  = new Date(todayStart);
    weekStart.setDate(todayStart.getDate() - todayStart.getDay());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const parseFare = (fare) => {
      if (!fare) return 0;
      return parseFloat(fare.toString().replace(/[^0-9.]/g, '')) || 0;
    };

    // Fetch finished rides for this driver
    const allRides = await Ride.find({
      driverUid: uid,
      status: 'finished',
    }).sort({ finishedAt: -1 });

    const todayRides   = allRides.filter(r => r.finishedAt >= todayStart);
    const weekRides    = allRides.filter(r => r.finishedAt >= weekStart);
    const monthRides   = allRides.filter(r => r.finishedAt >= monthStart);

    const sum = (arr) => arr.reduce((acc, r) => acc + parseFare(r.fare), 0);

    // Sum up online hours
    const user = await User.findOne({ uid });
    let totalOnlineSeconds = 0;
    let todayOnlineSeconds = 0;
    if (user && user.dutyHistory) {
      totalOnlineSeconds = user.dutyHistory.reduce((acc, s) => acc + (s.durationSeconds || 0), 0);
      todayOnlineSeconds = user.dutyHistory
        .filter(s => s.startedAt >= todayStart)
        .reduce((acc, s) => acc + (s.durationSeconds || 0), 0);
    }

    res.status(200).json({
      totalTrips: allRides.length,
      today:  { trips: todayRides.length,  earnings: sum(todayRides)  },
      week:   { trips: weekRides.length,   earnings: sum(weekRides)   },
      month:  { trips: monthRides.length,  earnings: sum(monthRides)  },
      totalOnlineSeconds,
      todayOnlineSeconds,
      recent: allRides.slice(0, 20).map(r => ({
        rideId:      r.rideId,
        pickup:      r.pickup,
        drop:        r.drop,
        fare:        r.fare,
        distance:    r.distance,
        completedAt: r.finishedAt,
      })),
    });
  } catch (err) {
    console.error('❌ earnings error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// =====================================================
// 🟢 CUSTOMER ROUTES - Driver code-ஐ தொடவில்லை!
// =====================================================

// Customer Schema - 'customers' என்ற தனி collection-ல் save ஆகும்
const customerSchema = new mongoose.Schema({
  uid: { type: String, required: true, unique: true },
  fullName: { type: String, default: '' },
  phone: { type: String, default: '' },
  email: { type: String, default: '' },
  profileImageUrl: { type: String, default: '' },
  isRegistered: { type: Boolean, default: false },
  fcmToken: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  referralCode: { type: String, unique: true, sparse: true },
  isReferralUsed: { type: Boolean, default: false },
  promoPoints: { type: Number, default: 0 },
  promoTripsUsed: { type: Number, default: 0 },
  // 🚖 Trip History - max 10, oldest auto-deleted
  tripHistory: [
    {
      rideId:        { type: String, default: '' },   // ✅ FIX: rideId for support ticket linking
      driverUid:    { type: String },
      driverName:   { type: String },
      vehicleNumber:{ type: String },
      autoType:     { type: String },
      driverPhone:  { type: String },
      pickup:       { type: String },
      drop:         { type: String },
      fare:         { type: String },
      distance:     { type: String },
      completedAt:  { type: Date, default: Date.now }
    }
  ],
  // 📍 Pickup Location History - max 10, oldest auto-deleted
  pickupHistory: [
    {
      address:  { type: String },
      lat:      { type: Number },
      lng:      { type: Number },
      savedAt:  { type: Date, default: Date.now }
    }
  ],
  // 🏠 Saved Locations (Home, Work, Gym, custom)
  savedLocations: [
    {
      label:     { type: String },   // 'Home', 'Work', 'Gym', or custom
      icon:      { type: String },   // icon name string for Flutter
      address:   { type: String },
      lat:       { type: Number },
      lng:       { type: Number },
      updatedAt: { type: Date, default: Date.now }
    }
  ],
  // 🗑️ Account Deletion Tracking (soft-delete, like Rapido)
  isDeleted:    { type: Boolean, default: false },
  deleteReason: { type: String, default: '' },
  deletedAt:    { type: Date },
});

const Customer = mongoose.model('Customer', customerSchema);

// 🟢 Helper Function to Send FCM
async function sendCustomerFCM(customerId, title, body, data = {}) {
  try {
    const customer = await Customer.findOne({ uid: customerId });
    if (customer && customer.fcmToken) {
      const message = {
        token: customer.fcmToken,
        notification: {
          title: title,
          body: body
        },
        data: {
          title: title,
          body: body,
          ...data,
          click_action: "FLUTTER_NOTIFICATION_CLICK"
        },
        android: {
          priority: "high"
        }
      };
      // Send message. The 'notification' block ensures Android automatically displays it when locked/backgrounded.
      await getMessaging().send(message);
      console.log(`✅ FCM Sent to customer ${customerId}: ${title}`);
    } else {
      console.log(`⚠️ No FCM token found for customer ${customerId}`);
    }
  } catch (error) {
    console.error(`❌ FCM Send Error to ${customerId}:`, error);
  }
}

// 🟢 Helper Function to Send FCM to Driver
async function sendDriverFCM(driverUid, title, body, data = {}) {
  try {
    const driver = await User.findOne({ uid: driverUid });
    if (driver && driver.fcmToken) {
      const message = {
        token: driver.fcmToken,
        notification: {
          title: title,
          body: body
        },
        data: {
          title: title,
          body: body,
          ...data,
          click_action: "FLUTTER_NOTIFICATION_CLICK"
        },
        android: {
          priority: "high"
        }
      };
      await getMessaging().send(message);
      console.log(`✅ FCM Sent to driver ${driverUid}: ${title}`);
    } else {
      console.log(`⚠️ No FCM token found for driver ${driverUid}`);
    }
  } catch (error) {
    console.error(`❌ FCM Send Error to driver ${driverUid}:`, error);
  }
}

// 🟢 Update FCM Token API (Customer)
app.post('/customer/update-fcm-token', async (req, res) => {
  try {
    const { uid, fcmToken } = req.body;
    if (!uid || !fcmToken) return res.status(400).json({ error: "Missing uid or fcmToken" });

    await Customer.findOneAndUpdate(
      { uid },
      { fcmToken },
      { new: true, upsert: true }
    );
    res.status(200).json({ message: "FCM Token updated successfully" });
  } catch (error) {
    console.error("❌ FCM Token Update Error:", error);
    res.status(500).json({ error: "Server Error" });
  }
});

// 🟢 Customer Register / Update API
// Flutter app இருந்து POST /customer/register என்று call செய்யும்
app.post('/customer/register', async (req, res) => {
  console.log("📥 Customer registration data received...");
  try {
    const { uid, fullName, phone, email, profileImageUrl } = req.body;

    if (!uid) {
      return res.status(400).json({ error: "uid is required" });
    }

    let existingCustomer = await Customer.findOne({ uid: uid });
    let referralCode = existingCustomer?.referralCode;

    if (!referralCode) {
      const namePart = (fullName || 'CUS').substring(0, 3).toUpperCase();
      const phoneDigits = (phone ? phone.replace(/\D/g, '') : '') || (email ? email.replace(/\D/g, '') : '');
      const phonePart = phoneDigits ? phoneDigits.slice(-3) : `${Math.floor(100 + Math.random() * 900)}`;
      referralCode = `${namePart}${phonePart}${Math.floor(10 + Math.random() * 90)}`;
    }

    const updateFields = {
      uid,
      fullName: fullName || existingCustomer?.fullName || 'Customer',
      isRegistered: true,
      isDeleted: false,
      referralCode: referralCode
    };

    if (email) updateFields.email = email;
    if (phone) updateFields.phone = phone;
    if (profileImageUrl) updateFields.profileImageUrl = profileImageUrl;

    const customer = await Customer.findOneAndUpdate(
      { uid: uid },
      { $set: updateFields },
      { upsert: true, new: true }
    );

    console.log("✅ Customer registered successfully! UID:", uid);
    res.status(200).json({ message: "Customer registered successfully!", customer });
  } catch (error) {
    console.error("❌ Customer Register Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🟢 Customer Profile Fetch API
// Flutter app இருந்து GET /customer/:uid என்று call செய்யும்
app.get('/customer/:uid', async (req, res) => {
  try {
    const customer = await Customer.findOne({ uid: req.params.uid });
    if (customer) {
      res.status(200).json(customer);
    } else {
      res.status(200).json({ isRegistered: false });
    }
  } catch (error) {
    console.error("❌ Customer Fetch Error:", error);
    res.status(500).json({ error: error.message }); 
  }
});

// 🟢 Customer Profile Update API (பெயர், email மாற்ற)
// Flutter app இருந்து PUT /customer/:uid என்று call செய்யும்
app.put('/customer/:uid', async (req, res) => {
  try {
    const { fullName, email } = req.body;
    const customer = await Customer.findOneAndUpdate(
      { uid: req.params.uid },
      { fullName, email },
      { new: true }
    );

    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }

    console.log("✅ Customer updated! UID:", req.params.uid);
    res.status(200).json({ message: "Customer updated successfully!", customer });
  } catch (error) {
    console.error("❌ Customer Update Error:", error);
    res.status(500).json({ error: error.message });
  }
});

// 🟢 Update FCM Token API (Driver)
app.post('/driver/update-fcm-token', async (req, res) => {
  try {
    const { uid, fcmToken } = req.body;
    if (!uid || !fcmToken) return res.status(400).json({ error: "Missing uid or fcmToken" });

    await User.findOneAndUpdate(
      { uid },
      { fcmToken },
      { new: true }
    );
    res.status(200).json({ message: "Driver FCM Token updated successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 🚖 DRIVER DETAILS API — Customer app fetches driver info
// =====================================================
// GET /driver-details/:uid — Driver UID கொண்டு driver details fetch செய்யும்
app.get('/driver-details/:uid', async (req, res) => {
  try {
    const driver = await User.findOne({ uid: req.params.uid })
      .select('uid fullName phone selectedVehicle vehicleNumber profileImageUrl');
    if (driver) {
      res.status(200).json(driver);
    } else {
      res.status(404).json({ error: 'Driver not found' });
    }
  } catch (error) {
    console.error('❌ Driver Details Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 📦 SAVE TRIP HISTORY — Trip finish ஆனால் call ஆகும்
// =====================================================
// POST /customer/:uid/save-trip
app.post('/customer/:uid/save-trip', async (req, res) => {
  try {
    const { uid } = req.params;
    const { tripData, pickupData } = req.body;

    const customer = await Customer.findOne({ uid });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // --- Trip History: add new, keep max 10 ---
    if (tripData) {
      customer.tripHistory.push({ ...tripData, completedAt: new Date() });
      if (customer.tripHistory.length > 10) {
        // Oldest first — remove from beginning
        customer.tripHistory = customer.tripHistory.slice(-10);
      }
    }

    // --- Pickup History: add new if not duplicate, keep max 10 ---
    if (pickupData && pickupData.address) {
      // Duplicate check — same address already in last 10?
      const isDuplicate = customer.pickupHistory.some(
        h => h.address === pickupData.address
      );
      if (!isDuplicate) {
        customer.pickupHistory.push({ ...pickupData, savedAt: new Date() });
        if (customer.pickupHistory.length > 10) {
          customer.pickupHistory = customer.pickupHistory.slice(-10);
        }
      }
    }

    await customer.save();
    console.log(`✅ Trip & Pickup history saved for UID: ${uid}`);
    res.status(200).json({
      message: 'History saved!',
      tripCount: customer.tripHistory.length,
      pickupCount: customer.pickupHistory.length
    });
  } catch (error) {
    console.error('❌ Save Trip Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 📋 GET HISTORY — Profile & Booking page-க்கு
// =====================================================
// GET /customer/:uid/history
app.get('/customer/:uid/history', async (req, res) => {
  try {
    const customer = await Customer.findOne(
      { uid: req.params.uid },
      { tripHistory: 1, pickupHistory: 1 }
    );
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Latest first
    const trips   = [...(customer.tripHistory   || [])].reverse();
    const pickups = [...(customer.pickupHistory || [])].reverse();

    res.status(200).json({ tripHistory: trips, pickupHistory: pickups });
  } catch (error) {
    console.error('❌ Get History Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 🏠 SAVE LOCATION — Home / Work / Gym / Custom
// =====================================================
// POST /customer/:uid/save-location
app.post('/customer/:uid/save-location', async (req, res) => {
  try {
    const { uid } = req.params;
    const { label, icon, address, lat, lng } = req.body;

    if (!label || !address) {
      return res.status(400).json({ error: 'label and address are required' });
    }

    let customer = await Customer.findOne({ uid });
    if (!customer) {
      // Auto-create customer if they don't exist yet
      customer = new Customer({ uid, isRegistered: true, savedLocations: [] });
    }

    // Fallback: if savedLocations is undefined, initialize it
    if (!customer.savedLocations) {
      customer.savedLocations = [];
    }

    // Upsert by label — same label already exists? update it
    const existingIndex = customer.savedLocations.findIndex(
      l => l.label && l.label.toLowerCase() === label.toLowerCase()
    );

    const locationData = { label, icon: icon || 'place', address, lat, lng, updatedAt: new Date() };

    if (existingIndex >= 0) {
      customer.savedLocations[existingIndex] = locationData;
    } else {
      customer.savedLocations.push(locationData);
    }

    await customer.save();
    console.log(`✅ Saved location "${label}" for UID: ${uid}`);
    res.status(200).json({ message: 'Location saved!', savedLocations: customer.savedLocations });
  } catch (error) {
    console.error('❌ Save Location Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /customer/:uid/saved-locations
app.get('/customer/:uid/saved-locations', async (req, res) => {
  try {
    const customer = await Customer.findOne(
      { uid: req.params.uid },
      { savedLocations: 1 }
    );
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.status(200).json({ savedLocations: customer.savedLocations || [] });
  } catch (error) {
    console.error('❌ Get Saved Locations Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// DELETE /customer/:uid/delete-location/:label
app.delete('/customer/:uid/delete-location/:label', async (req, res) => {
  try {
    const { uid, label } = req.params;
    
    // We update the document by pulling the location with the exact case-insensitive label
    // or we can just fetch, filter and save to ensure exact match logic
    const customer = await Customer.findOne({ uid });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    
    if (customer.savedLocations) {
      customer.savedLocations = customer.savedLocations.filter(
        loc => loc.label.toLowerCase() !== label.toLowerCase()
      );
      await customer.save();
    }
    
    console.log(`✅ Deleted location "${label}" for UID: ${uid}`);
    res.status(200).json({ message: 'Location deleted', savedLocations: customer.savedLocations });
  } catch (error) {
    console.error('❌ Delete Location Error:', error);
    res.status(500).json({ error: error.message });
  }
});


// =====================================================
// 🗑️ DELETE ACCOUNT API — Driver account soft-delete
// =====================================================
// DELETE /driver/:uid/delete-account
app.delete('/driver/:uid/delete-account', async (req, res) => {
  const { uid } = req.params;
  const { reason } = req.body;

  console.log(`🗑️ Delete Account request (Driver): UID=${uid}, Reason="${reason}"`);

  if (!uid) {
    return res.status(400).json({ error: 'uid is required' });
  }

  try {
    // 1️⃣ Soft-delete Driver document
    const driver = await User.findOneAndUpdate(
      { uid },
      {
        isDeleted:    true,
        deleteReason: reason || 'Not specified',
        deletedAt:    new Date(),
      },
      { new: true }
    );

    if (!driver) {
      return res.status(404).json({ error: 'Driver not found' });
    }

    // 2️⃣ Cancel driver's active rides (if any)
    const activeRide = await Ride.findOne({
      driverUid: uid,
      status: { $in: ['accepted', 'arrived', 'started'] }
    });

    if (activeRide) {
      activeRide.status = 'canceled';
      activeRide.cancelReason = 'Driver deleted account';
      await activeRide.save();
      
      // Notify customer socket if possible
      io.to(activeRide.rideId).emit('ride_canceled', {
        rideId: activeRide.rideId,
        reason: 'Driver deleted account',
        by: 'driver'
      });
      
      if (rides[activeRide.rideId]) delete rides[activeRide.rideId];
      console.log(`🚗 Active ride ${activeRide.rideId} canceled - driver account deleted`);
    }

    // 3️⃣ Remove from active sockets
    // Find socket.id for this driverUid
    for (const [socketId, activeUid] of Object.entries(activeDrivers)) {
      if (activeUid === uid) {
        delete activeDrivers[socketId];
      }
    }
    if (activePublicDrivers[uid]) {
      delete activePublicDrivers[uid];
    }

    console.log(`✅ Driver Account soft-deleted: UID=${uid}, Reason="${reason}"`);
    
    res.status(200).json({
      message: 'Account deleted successfully',
      deletedAt: driver.deletedAt,
      reason: driver.deleteReason,
    });
  } catch (error) {
    console.error('❌ Delete Account Error (Driver):', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 🗑️ DELETE ACCOUNT API — Customer account soft-delete
// =====================================================
// DELETE /customer/:uid/delete-account
// Body: { reason: "..." }
// Actions:
//   1. Customer document-ல் isDeleted: true, deleteReason, deletedAt set
//   2. Customer-ன் active rides cancel பண்ணும்
app.delete('/customer/:uid/delete-account', async (req, res) => {
  const { uid } = req.params;
  const { reason } = req.body;

  console.log(`🗑️ Delete Account request: UID=${uid}, Reason="${reason}"`);

  if (!uid) {
    return res.status(400).json({ error: 'uid is required' });
  }

  try {
    // 1️⃣ Soft-delete Customer document
    const customer = await Customer.findOneAndUpdate(
      { uid },
      {
        isDeleted:    true,
        deleteReason: reason || 'Not specified',
        deletedAt:    new Date(),
      },
      { new: true }
    );

    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    // 2️⃣ Cancel any active rides belonging to this customer
    const activeRides = await Ride.find({
      customerId: uid,
      status: { $in: ['requested', 'accepted', 'started'] },
    });

    for (const ride of activeRides) {
      await Ride.findOneAndUpdate(
        { rideId: ride.rideId },
        { status: 'canceled', canceledAt: new Date(), cancelReason: 'Customer deleted account' }
      );
      // Notify driver via socket
      io.emit('rideCanceled', {
        rideId: ride.rideId,
        status: 'canceled',
        reason: 'Customer deleted account',
        source: 'customer',
      });
      // Remove from in-memory store
      if (rides[ride.rideId]) delete rides[ride.rideId];
      console.log(`🚫 Active ride ${ride.rideId} canceled — customer account deleted`);
    }

    console.log(`✅ Account soft-deleted: UID=${uid}, Reason="${reason}"`);
    res.status(200).json({
      success: true,
      message: 'Account deleted successfully',
      deletedAt: customer.deletedAt,
      reason: customer.deleteReason,
    });
  } catch (error) {
    console.error('❌ Delete Account Error:', error);
    res.status(500).json({ error: error.message });
  }
});


// =====================================================
// 🎫 SUPPORT TICKET APIs
// =====================================================

// 1️⃣ Customer: Raise a new support ticket
// POST /customer/:uid/raise-ticket
app.post('/customer/:uid/raise-ticket', async (req, res) => {
  try {
    const { uid } = req.params;
    const { category, subReason, description, rideId, rideDetails } = req.body;

    if (!category || !subReason) {
      return res.status(400).json({ error: 'category and subReason are required' });
    }

    // Get customer info
    const customer = await Customer.findOne({ uid });
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const ticketId = `TKT-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    // 🚗 Auto-fetch driver details from Ride + User if rideId is provided
    let enrichedRideDetails = rideDetails || {};
    if (rideId) {
      try {
        const rideDoc = await Ride.findOne({ rideId });
        if (rideDoc) {
          // Fill in vehicleNumber from Ride if not already in rideDetails
          if (!enrichedRideDetails.vehicleNumber && rideDoc.vehicleNumber) {
            enrichedRideDetails.vehicleNumber = rideDoc.vehicleNumber;
          }
          // Fetch driver phone from User collection
          if (rideDoc.driverUid) {
            const driverUser = await User.findOne({ uid: rideDoc.driverUid }, 'phone fullName');
            if (driverUser) {
              enrichedRideDetails.driverPhone = driverUser.phone || '';
              if (!enrichedRideDetails.driverName && driverUser.fullName) {
                enrichedRideDetails.driverName = driverUser.fullName;
              }
            }
          }
        }
      } catch (err) {
        console.error('⚠️ Could not enrich ride details:', err.message);
      }
    }

    const ticket = new SupportTicket({
      ticketId,
      customerId:    uid,
      customerName:  customer.fullName || 'Customer',
      customerPhone: customer.phone    || '',
      category,
      subReason,
      description:   description || '',
      rideId:        rideId      || '',
      rideDetails:   enrichedRideDetails,
      status: 'open',
    });

    await ticket.save();
    console.log(`🎫 New support ticket created: ${ticketId} by ${customer.fullName}`);
    res.status(200).json({ success: true, ticketId, ticket });
  } catch (error) {
    console.error('❌ Raise Ticket Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 2️⃣ Customer: Get own tickets + admin replies
// GET /customer/:uid/my-tickets
app.get('/customer/:uid/my-tickets', async (req, res) => {
  try {
    const { uid } = req.params;
    const tickets = await SupportTicket.find({ customerId: uid }).sort({ createdAt: -1 });
    res.status(200).json({ tickets });
  } catch (error) {
    console.error('❌ Get My Tickets Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 3️⃣ Admin: Get all support tickets
// GET /api/admin/support-tickets
app.get('/api/admin/support-tickets', async (req, res) => {
  try {
    const { status } = req.query;
    const filter = status ? { status } : {};
    const tickets = await SupportTicket.find(filter).sort({ createdAt: -1 });
    res.status(200).json({ tickets });
  } catch (error) {
    console.error('❌ Admin Get Tickets Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 4️⃣ Admin: Get ticket stats (open/in_progress/resolved/closed counts)
// GET /api/admin/support-tickets/stats
app.get('/api/admin/support-tickets/stats', async (req, res) => {
  try {
    const open       = await SupportTicket.countDocuments({ status: 'open' });
    const in_progress = await SupportTicket.countDocuments({ status: 'in_progress' });
    const resolved   = await SupportTicket.countDocuments({ status: 'resolved' });
    const closed     = await SupportTicket.countDocuments({ status: 'closed' });
    const total      = await SupportTicket.countDocuments();
    res.status(200).json({ total, open, in_progress, resolved, closed });
  } catch (error) {
    console.error('❌ Ticket Stats Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5️⃣ Admin: Update ticket status
// PATCH /api/admin/support-tickets/:id/status
app.patch('/api/admin/support-tickets/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const validStatuses = ['open', 'in_progress', 'resolved', 'closed'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const ticket = await SupportTicket.findOneAndUpdate(
      { ticketId: id },
      { status, updatedAt: new Date() },
      { new: true }
    );
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    // Notify customer via Socket.IO
    io.emit('ticketStatusUpdate', {
      customerId: ticket.customerId,
      ticketId:   ticket.ticketId,
      status:     ticket.status,
    });

    console.log(`🎫 Ticket ${id} status → ${status}`);
    res.status(200).json({ success: true, ticket });
  } catch (error) {
    console.error('❌ Update Ticket Status Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 6️⃣ Admin: Send reply message to customer (with Socket.IO real-time notification)
// POST /api/admin/support-tickets/:id/reply
app.post('/api/admin/support-tickets/:id/reply', async (req, res) => {
  try {
    const { id } = req.params;
    const { message, adminName, status } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Message is required' });
    }

    const reply = {
      message:   message.trim(),
      sentAt:    new Date(),
      adminName: adminName || 'Admin',
    };

    const updateData = {
      $push:    { adminReplies: reply },
      updatedAt: new Date(),
    };
    // Optionally update status when replying
    if (status) updateData.status = status;

    const ticket = await SupportTicket.findOneAndUpdate(
      { ticketId: id },
      updateData,
      { new: true }
    );
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    // 🔔 Real-time notification to customer app via Socket.IO
    io.emit('ticketReply', {
      customerId: ticket.customerId,
      ticketId:   ticket.ticketId,
      message:    reply.message,
      adminName:  reply.adminName,
      status:     ticket.status,
      sentAt:     reply.sentAt,
    });

    console.log(`💬 Admin reply sent for ticket ${id}: "${reply.message}"`);
    res.status(200).json({ success: true, ticket, reply });
  } catch (error) {
    console.error('❌ Admin Reply Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 🎬 TUTORIAL VIDEOS API ROUTES
// =====================================================

// PUBLIC: Flutter app fetches active videos (sorted by order)
app.get('/api/tutorial-videos', async (req, res) => {
  try {
    const videos = await TutorialVideo.find({ isActive: true }).sort({ order: 1, createdAt: 1 });
    res.status(200).json(videos);
  } catch (error) {
    console.error('❌ Tutorial Videos Fetch Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ADMIN: Get all videos (including inactive)
app.get('/api/admin/tutorial-videos', async (req, res) => {
  try {
    const videos = await TutorialVideo.find().sort({ order: 1, createdAt: 1 });
    res.status(200).json(videos);
  } catch (error) {
    console.error('❌ Admin Tutorial Videos Fetch Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ADMIN: Add new video
app.post('/api/admin/tutorial-videos', async (req, res) => {
  try {
    const { title, description, youtubeUrl, order } = req.body;
    if (!title || !youtubeUrl) {
      return res.status(400).json({ error: 'title and youtubeUrl are required' });
    }
    const video = new TutorialVideo({
      title: title.trim(),
      description: (description || '').trim(),
      youtubeUrl: youtubeUrl.trim(),
      order: order || 0,
      isActive: true,
    });
    await video.save();
    console.log('✅ Tutorial Video Added:', title);
    res.status(201).json({ message: 'Video added successfully', video });
  } catch (error) {
    console.error('❌ Add Tutorial Video Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ADMIN: Edit video
app.put('/api/admin/tutorial-videos/:id', async (req, res) => {
  try {
    const { title, description, youtubeUrl, order } = req.body;
    const video = await TutorialVideo.findByIdAndUpdate(
      req.params.id,
      {
        ...(title && { title: title.trim() }),
        ...(description !== undefined && { description: description.trim() }),
        ...(youtubeUrl && { youtubeUrl: youtubeUrl.trim() }),
        ...(order !== undefined && { order }),
        updatedAt: new Date(),
      },
      { new: true }
    );
    if (!video) return res.status(404).json({ error: 'Video not found' });
    console.log('✅ Tutorial Video Updated:', video.title);
    res.status(200).json({ message: 'Video updated successfully', video });
  } catch (error) {
    console.error('❌ Update Tutorial Video Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ADMIN: Delete video
app.delete('/api/admin/tutorial-videos/:id', async (req, res) => {
  try {
    const video = await TutorialVideo.findByIdAndDelete(req.params.id);
    if (!video) return res.status(404).json({ error: 'Video not found' });
    console.log('✅ Tutorial Video Deleted:', video.title);
    res.status(200).json({ message: 'Video deleted successfully' });
  } catch (error) {
    console.error('❌ Delete Tutorial Video Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ADMIN: Toggle video active/inactive
app.put('/api/admin/tutorial-videos/:id/toggle', async (req, res) => {
  try {
    const video = await TutorialVideo.findById(req.params.id);
    if (!video) return res.status(404).json({ error: 'Video not found' });
    video.isActive = !video.isActive;
    video.updatedAt = new Date();
    await video.save();
    console.log(`✅ Tutorial Video ${video.isActive ? 'Activated' : 'Deactivated'}:`, video.title);
    res.status(200).json({ message: `Video ${video.isActive ? 'activated' : 'deactivated'}`, video });
  } catch (error) {
    console.error('❌ Toggle Tutorial Video Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// ⚡ AUTO CLICKER APIs
// =====================================================

// 1. Auto Clicker Login API — Device Binding (Device ID Locking)
app.post('/api/clicker-login', async (req, res) => {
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

    // ─── STEP 1: Device Conflict Check ───────────────────────────────────────
    // இந்த device_id வேற phone-கிட்ட bind ஆகியிருக்கிறதா என check செய்
    const existingDeviceOwner = await User.findOne({
      clickerDeviceId: device_id,
      $and: [
        { phone: { $ne: inputId } },
        { autoClickerId: { $ne: inputId } },
        { uid: { $ne: inputId } }
      ]
    });

    if (existingDeviceOwner) {
      console.log(`[DeviceBinding] CONFLICT: device ${device_id} belongs to phone ${existingDeviceOwner.phone}, attempted login with ${inputId}`);
      return res.status(403).json({
        status: 'device_conflict',
        error: 'இந்த போன் வேற மொபைல் நம்பரில் ஏற்கனவே பதிவாகியுள்ளது.',
        registeredPhone: existingDeviceOwner.phone || existingDeviceOwner.autoClickerId || '',
        registeredName: existingDeviceOwner.fullName || 'Driver'
      });
    }

    // ─── STEP 2: Find User by Phone ───────────────────────────────────────────
    const is10DigitMobile = /^\d{10}$/.test(inputId);
    let user = null;

    if (is10DigitMobile) {
      // 10-Digit Mobile Login flow (New App flow)
      user = await User.findOne({
        $or: [{ phone: inputId }, { autoClickerId: inputId }, { uid: inputId }]
      });

      if (!user) {
        // ─── New User: device already confirmed not taken in STEP 1 ───────────
        user = new User({
          uid: inputId,
          phone: inputId,
          fullName: inputName || 'Driver',
          autoClickerId: inputId,
          status: 'active',
          isRegistered: true,
          clickerDeviceId: device_id,
          clickerAppVersion: app_version || '1.0.0',
          hasPaidForClicker: false,
          isAutoClickerBlocked: false,
          autoClickerTrips: 0
        });
        console.log(`[DeviceBinding] NEW user created: phone=${inputId}, device=${device_id}`);
      } else {
        // ─── Existing User: Device Binding checks ─────────────────────────────
        const existingDevice = user.clickerDeviceId;

        if (existingDevice && existingDevice !== device_id) {
          // இந்த phone வேற device-ல் bind ஆகியிருக்கிறது — BLOCK LOGIN
          console.log(`[DeviceBinding] PHONE CONFLICT: phone=${inputId} bound to device=${existingDevice}, attempted from device=${device_id}`);
          return res.status(403).json({
            status: 'phone_conflict',
            error: 'இந்த மொபைல் நம்பர் வேற கருவியில் (Device) ஏற்கனவே பதிவாகியுள்ளது. உங்கள் போன் மாறியிருந்தால் Admin-ஐ தொடர்பு கொள்ளவும்.'
          });
        }

        // device null/empty அல்லது match → Update name, bind device
        if (inputName) user.fullName = inputName;
        if (!user.autoClickerId) user.autoClickerId = inputId;
        if (user.status !== 'active') user.status = 'active';

        if (!existingDevice) {
          console.log(`[DeviceBinding] SILENT BIND: phone=${inputId} now bound to device=${device_id}`);
        }
      }
    } else {
      // Backward Compatibility: Old Driver ID flow
      user = await User.findOne({ autoClickerId: inputId });
      if (!user) {
        return res.status(404).json({ status: 'error', message: 'Invalid Auto Clicker ID' });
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

    // Strict version check
    const config = await getClickerConfig();
    const requiredVersion = config.latestVersion || '1.0.3';
    if (!app_version || isVersionOlder(app_version, requiredVersion)) {
      return res.status(403).json({
        status: 'error',
        isUpdateRequired: true,
        latestVersion: requiredVersion,
        apkUrl: config.apkUrl || 'https://playstore-website-one.vercel.app/autoclicker.apk',
        message: `Your AutoClicker app is outdated (${app_version ? 'v' + app_version : 'Old version'}). Please update to v${requiredVersion} to continue.`
      });
    }

    // ─── STEP 3: Save Device Binding & Login ──────────────────────────────────
    user.clickerDeviceId = device_id;
    if (app_version) user.clickerAppVersion = app_version;
    await user.save();

    console.log(`[DeviceBinding] LOGIN OK: phone=${inputId}, device=${device_id}`);

    const sub = buildSubscriptionPayload(user);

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
        appVersion: user.clickerAppVersion || '1.0.0',
        isDailyLimitActive: false,
        dailyLimitEndTime: 0,
        dailyTripCount: user.clickerDailyTripCount || 0,
        dailyEarnings: user.clickerDailyEarnings || 0
      }
    });
  } catch (error) {
    console.error('Auto Clicker Login Error:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔄 Silent Device Sync API — Home Screen-ல் உள்ள பழைய users-க்கு
// POST /api/sync-device
// Body: { phone: "9876543210", device_id: "android_id_here" }
// Response: { action: 'OK' } அல்லது { action: 'FORCE_LOGOUT', message: '...' }
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/sync-device', async (req, res) => {
  try {
    const { phone, device_id } = req.body;

    if (!phone || !device_id) {
      return res.status(400).json({ action: 'FORCE_LOGOUT', message: 'Phone and Device ID are required.' });
    }

    // User-ஐ phone கொண்டு தேடு
    const user = await User.findOne({
      $or: [{ phone: phone }, { autoClickerId: phone }, { uid: phone }]
    });

    if (!user) {
      console.log(`[SyncDevice] User not found for phone=${phone} → FORCE_LOGOUT`);
      return res.status(200).json({ action: 'FORCE_LOGOUT', message: 'உங்கள் account கிடைக்கவில்லை. மீண்டும் Login செய்யவும்.' });
    }

    const existingDevice = user.clickerDeviceId;

    if (!existingDevice || existingDevice === '' || existingDevice === null) {
      // Device ID இல்லை — இந்த device_id வேற user கிட்ட இருக்கிறதா?
      const deviceTakenByOther = await User.findOne({
        clickerDeviceId: device_id,
        $and: [
          { phone: { $ne: phone } },
          { autoClickerId: { $ne: phone } },
          { uid: { $ne: phone } }
        ]
      });

      if (deviceTakenByOther) {
        console.log(`[SyncDevice] Device ${device_id} already taken by ${deviceTakenByOther.phone} → FORCE_LOGOUT for ${phone}`);
        return res.status(200).json({
          action: 'FORCE_LOGOUT',
          message: 'இந்த கருவி (Device) வேற account-ல் பதிவாகியுள்ளது. மீண்டும் Login செய்யவும்.'
        });
      }

      // இல்லை என்றால் — silent binding
      user.clickerDeviceId = device_id;
      await user.save();
      console.log(`[SyncDevice] Silent bind: phone=${phone} → device=${device_id}`);
      return res.status(200).json({ action: 'OK' });
    }

    if (existingDevice === device_id) {
      // Perfect match — எல்லாம் சரி
      return res.status(200).json({ action: 'OK' });
    }

    // Device mismatch — FORCE_LOGOUT
    console.log(`[SyncDevice] Device mismatch: phone=${phone}, stored=${existingDevice}, current=${device_id} → FORCE_LOGOUT`);
    return res.status(403).json({
      action: 'FORCE_LOGOUT',
      message: 'இந்த app வேற கருவியில் Login ஆகியுள்ளது. தற்போதைய session logout ஆகும்.'
    });

  } catch (error) {
    console.error('❌ Sync Device Error:', error);
    // Server error-ல் user-ஐ logout செய்ய வேண்டாம் — safe fail
    res.status(200).json({ action: 'OK' });
  }
});

// 1.5 Auto Clicker Profile & Device Check API
app.post('/api/clicker-profile', async (req, res) => {
  try {
    const { driver_id, device_id, app_version } = req.body;
    if (!driver_id || !device_id) {
      return res.status(400).json({ status: 'error', message: 'Driver ID and Device ID required' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Invalid Auto Clicker ID' });
    }

    if (user.clickerDeviceId && user.clickerDeviceId !== device_id) {
      return res.status(401).json({ status: 'logout', message: 'Logged in from another device. You have been logged out.' });
    }

    // Strict version check - Outdated APKs require update (NOT logout)
    const config = await getClickerConfig();
    const requiredVersion = config.latestVersion || '1.0.3';
    const effectiveVersion = app_version || user.clickerAppVersion || '1.0.0';
    if (isVersionOlder(effectiveVersion, requiredVersion)) {
      return res.status(200).json({
        status: 'update_required',
        latestVersion: requiredVersion,
        apkUrl: config.apkUrl || 'https://playstore-website-one.vercel.app/autoclicker.apk',
        message: `Your AutoClicker app is outdated (v${effectiveVersion}). Please update to v${requiredVersion} to continue.`
      });
    }

    if (app_version && user.clickerAppVersion !== app_version) {
      user.clickerAppVersion = app_version;
    }

    await user.save();

    // Auto-reconcile any recent pending Razorpay order if user doesn't have active access yet
    let sub = buildSubscriptionPayload(user);
    if (!sub.hasActiveAccess && razorpayInstance) {
      try {
        const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);
        const userIdentifiers = [user.phone, user.autoClickerId, user.uid, driver_id].filter(Boolean);
        const recentPending = await ClickerPayment.findOne({
          driverId: { $in: userIdentifiers },
          status: 'created',
          createdAt: { $gte: thirtyMinsAgo },
        }).sort({ createdAt: -1 });

        if (recentPending) {
          const reconciled = (recentPending.paymentMethod === 'qr' || recentPending.razorpayQrId)
            ? await reconcilePendingQrCode(user, recentPending.razorpayQrId || recentPending.razorpayOrderId, recentPending.planId)
            : await reconcilePendingRazorpayOrder(user, recentPending.razorpayOrderId, recentPending.planId);
          if (reconciled) {
            sub = reconciled;
          }
        }
      } catch (reconcileErr) {
        console.warn('[AutoReconcile] Non-fatal check error:', reconcileErr.message);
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
        appVersion: user.clickerAppVersion || app_version || '1.0.3',
        // 12-Hour Block Info (removed)
        isDailyLimitActive: false,
        dailyLimitEndTime: 0,
        dailyLimitRemainingMinutes: 0,
        dailyTripCount: user.clickerDailyTripCount || 0,
        dailyEarnings: user.clickerDailyEarnings || 0,
        // 6-Hour AD Pass permanently active (no ad watch required)
        isAdPassActive: true,
        adPassHoursRemaining: 9999,
        lastAdWatchedAt: user.lastAdWatchedAt || null,
        adWatchCount: user.adWatchCount || 0
      }
    });
  } catch (error) {
    console.error('Auto Clicker Profile Error:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});


// 2. Auto Clicker Track Trip API (With Daily Limit: 6 trips OR 1000 earnings)
app.post('/api/update-clicker-trip', async (req, res) => {
  try {
    const { driver_id, fare, app_version } = req.body;
    if (!driver_id) {
      return res.status(400).json({ status: 'error', message: 'Driver Auto Clicker ID is required' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Invalid Auto Clicker ID' });
    }

    // Strict version check - Reject trip accept requests from old APKs!
    const config = await getClickerConfig();
    const requiredVersion = config.latestVersion || '1.0.3';
    if (!app_version || isVersionOlder(app_version, requiredVersion)) {
      return res.status(403).json({
        status: 'error',
        isUpdateRequired: true,
        latestVersion: requiredVersion,
        apkUrl: config.apkUrl || 'https://playstore-website-one.vercel.app/autoclicker.apk',
        message: `Outdated AutoClicker app (${app_version ? 'v' + app_version : 'Old version'}). Trip rejected. Please install the latest update (v${requiredVersion}).`
      });
    }

    if (app_version && user.clickerAppVersion !== app_version) {
      user.clickerAppVersion = app_version;
    }

    const todayStr = new Date().toISOString().split('T')[0];

    // Reset daily counts on new calendar day
    if (user.clickerDailyLimitDate !== todayStr) {
      user.clickerDailyTripCount = 0;
      user.clickerDailyEarnings = 0;
      user.clickerDailyLimitDate = todayStr;
    }

    // Increment overall accepted trips
    user.autoClickerTrips = (user.autoClickerTrips || 0) + 1;
    // Increment daily accepted trips
    user.clickerDailyTripCount = (user.clickerDailyTripCount || 0) + 1;

    // Add fare to daily earnings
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
    console.error('❌ Auto Clicker Trip Update Error:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// 3. Admin API: Get Auto Clicker Users (Paginated: 20/page, Filtered, Searchable)
app.get('/api/admin/clicker-users', async (req, res) => {
  try {
    const page   = Math.max(1, parseInt(req.query.page)  || 1);
    const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const status = (req.query.status || 'ALL').toUpperCase();
    const search = (req.query.search || '').trim();
    const skip   = (page - 1) * limit;

    const config = await getClickerConfig();
    const targetVersion = config.latestVersion || '1.0.0';

    const baseFilter = {
      $or: [
        { autoClickerId: { $ne: '', $exists: true } },
        { phone: { $ne: '', $exists: true } }
      ]
    };

    // Extract all online clicker IDs from active socket rooms
    const onlineDriverIds = new Set();
    if (io && io.sockets && io.sockets.adapter && io.sockets.adapter.rooms) {
      for (const [room, sids] of io.sockets.adapter.rooms.entries()) {
        if (room.startsWith('clicker_') && sids.size > 0) {
          onlineDriverIds.add(room.replace('clicker_', ''));
        }
      }
    }
    const onlineIdsList = Array.from(onlineDriverIds);

    const nowDate = new Date();

    // Compute status counts in parallel
    const [allCount, updatedCount, outdatedCount, paidCount, freeAdminCount, expiredCount, blockedCount, onlineCount] = await Promise.all([
      User.countDocuments(baseFilter),
      User.countDocuments({ ...baseFilter, clickerAppVersion: targetVersion }),
      User.countDocuments({ ...baseFilter, clickerAppVersion: { $ne: targetVersion } }),
      User.countDocuments({ ...baseFilter, isFreeByAdmin: { $ne: true }, expiryDate: { $gt: nowDate } }),
      User.countDocuments({ ...baseFilter, isFreeByAdmin: true }),
      User.countDocuments({
        ...baseFilter,
        isFreeByAdmin: { $ne: true },
        $or: [{ expiryDate: null }, { expiryDate: { $lte: nowDate } }]
      }),
      User.countDocuments({ ...baseFilter, isAutoClickerBlocked: true }),
      onlineIdsList.length > 0
        ? User.countDocuments({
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

    // Build filter query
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
    } else if (status === 'PAID') {
      andConditions.push({ isFreeByAdmin: { $ne: true }, expiryDate: { $gt: nowDate } });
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
        andConditions.push({ _id: null }); // No online drivers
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
      User.countDocuments(queryFilter),
      User.find(queryFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const formatted = users.map(user => {
      const clickerId = user.phone || user.autoClickerId || user.uid;
      const room1 = 'clicker_' + (user.autoClickerId || '');
      const room2 = 'clicker_' + (user.phone || '');
      const isOnline = (
        (io.sockets.adapter.rooms.has(room1) && io.sockets.adapter.rooms.get(room1).size > 0) ||
        (io.sockets.adapter.rooms.has(room2) && io.sockets.adapter.rooms.get(room2).size > 0)
      );
      const sub = buildSubscriptionPayload(user);
      return {
        id: user.uid || user.phone || user.autoClickerId,
        name: user.fullName || 'Unknown',
        phone: user.phone || 'N/A',
        clickerId: clickerId,
        acceptedTrips: user.autoClickerTrips || 0,
        hasPaidForClicker: sub.hasActiveAccess,
        ...sub,
        isBlocked: user.isAutoClickerBlocked || false,
        isOnline: isOnline,
        appVersion: user.clickerAppVersion || '1.0.0',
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
        paid: paidCount,
        freeAdmin: freeAdminCount,
        expired: expiredCount,
        blocked: blockedCount
      }
    });
  } catch (error) {
    console.error('❌ Get Clicker Users Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 4. Admin API: Toggle Auto Clicker Block Status manually
app.post('/api/admin/clicker-users/:driverId/toggle-block', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOne({ $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }] });
    if (!user) return res.status(404).json({ error: 'Driver not found' });

    user.isAutoClickerBlocked = !user.isAutoClickerBlocked;
    await user.save();
    
    // Notify flutter app socket
    io.to('clicker_' + (user.autoClickerId || user.phone)).emit('clickerBlockStatus', { isBlocked: user.isAutoClickerBlocked });
    
    res.status(200).json({ message: 'Auto Clicker block status toggled', isBlocked: user.isAutoClickerBlocked });
  } catch (error) {
    console.error('❌ Toggle Clicker Block Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5. Admin API: Toggle Admin Free Access (isFreeByAdmin: true/false)
app.post('/api/admin/clicker-users/:driverId/toggle-free-access', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOne({ $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }] });
    if (!user) return res.status(404).json({ error: 'Driver not found' });

    if (typeof req.body?.isFreeByAdmin === 'boolean') {
      user.isFreeByAdmin = req.body.isFreeByAdmin;
    } else {
      user.isFreeByAdmin = !user.isFreeByAdmin;
    }
    const sub = buildSubscriptionPayload(user);
    user.hasPaidForClicker = sub.hasActiveAccess;
    await user.save();

    const targetRoomId = user.autoClickerId || user.phone || user.uid;
    io.to('clicker_' + targetRoomId).emit('subscriptionUpdated', sub);
    if (user.phone && user.phone !== targetRoomId) {
      io.to('clicker_' + user.phone).emit('subscriptionUpdated', sub);
    }

    console.log(`[AdminFreeAccess] ${targetRoomId} (${user.fullName}) -> isFreeByAdmin=${user.isFreeByAdmin}`);
    res.status(200).json({
      success: true,
      isFreeByAdmin: user.isFreeByAdmin,
      subscription: sub
    });
  } catch (error) {
    console.error('❌ Toggle Admin Free Access Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5.1 Razorpay: Create Subscription Order (₹9 Daily / ₹49 Weekly)
app.post('/api/clicker-subscription/create-order', async (req, res) => {
  try {
    if (!razorpayInstance) {
      return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server (.env missing)' });
    }

    const { driver_id, plan_id } = req.body;
    const plan = CLICKER_PLANS[plan_id];
    if (!driver_id || !plan) {
      return res.status(400).json({ status: 'error', message: 'Valid driver_id and plan_id (daily/weekly) are required' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Driver not found' });
    }

    const receipt = `clk_${(user.phone || driver_id).slice(-6)}_${Date.now()}`;
    const order = await razorpayInstance.orders.create({
      amount: plan.amountPaise,
      currency: 'INR',
      receipt,
      notes: {
        driver_id: user.phone || user.autoClickerId || driver_id,
        plan_id: plan.id,
        plan_name: plan.name,
      },
    });

    await ClickerPayment.create({
      driverId: user.phone || user.autoClickerId || driver_id,
      phone: user.phone || '',
      planId: plan.id,
      amountRupees: plan.amountRupees,
      razorpayOrderId: order.id,
      status: 'created',
    });

    console.log(`[Razorpay] Order created: ${order.id} for driver=${driver_id}, plan=${plan.id} (₹${plan.amountRupees})`);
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
    console.error('❌ Razorpay Create Order Error:', error);
    res.status(500).json({ status: 'error', message: error.message || 'Failed to create Razorpay order' });
  }
});

// Shared atomic idempotent activation helper for checkout verify, order check, QR check, and webhook
async function activateClickerSubscription(user, planId, referenceId, paymentId, signature = '', paymentMethod = 'checkout') {
  const plan = CLICKER_PLANS[planId];
  if (!plan) {
    throw new Error('Invalid subscription plan');
  }

  const nowMs = Date.now();
  // Atomic claim so concurrent verify/poll/webhook calls never double-extend expiryDate
  const existingPaid = await ClickerPayment.findOne({
    $or: [{ razorpayOrderId: referenceId }, ...(paymentMethod === 'qr' ? [{ razorpayQrId: referenceId }] : [])],
    status: 'paid',
  });
  if (existingPaid) {
    return buildSubscriptionPayload(user);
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

  const claimed = await ClickerPayment.findOneAndUpdate(
    { razorpayOrderId: referenceId, status: { $ne: 'paid' } },
    { $set: updateFields },
    { new: true, upsert: true }
  );

  if (!claimed) {
    return buildSubscriptionPayload(user);
  }

  const currentExpiryMs = user.expiryDate ? new Date(user.expiryDate).getTime() : 0;
  const baseMs = currentExpiryMs > nowMs ? currentExpiryMs : nowMs;
  const newExpiryDate = new Date(baseMs + plan.durationMs);

  user.subscriptionPlan = plan.id;
  user.subscriptionStartDate = new Date(nowMs);
  user.expiryDate = newExpiryDate;
  user.hasPaidForClicker = true;
  await user.save();

  const sub = buildSubscriptionPayload(user);
  const targetRoomId = user.autoClickerId || user.phone || user.uid;
  io.to('clicker_' + targetRoomId).emit('subscriptionUpdated', sub);
  if (user.phone && user.phone !== targetRoomId) {
    io.to('clicker_' + user.phone).emit('subscriptionUpdated', sub);
  }

  console.log(`[Razorpay:${paymentMethod}] Activated plan=${plan.id} for ${targetRoomId} (ref=${referenceId}, payment=${paymentId}), newExpiry=${newExpiryDate.toISOString()}`);
  return sub;
}

// Query Razorpay API directly for an order's payment status (handles lost UPI intent callbacks)
async function reconcilePendingRazorpayOrder(user, orderId, fallbackPlanId = null) {
  if (!razorpayInstance || !orderId) return null;

  const existingRecord = await ClickerPayment.findOne({ razorpayOrderId: orderId });
  if (existingRecord && existingRecord.status === 'paid') {
    return buildSubscriptionPayload(user);
  }

  const [orderInfo, paymentsRes] = await Promise.all([
    razorpayInstance.orders.fetch(orderId),
    razorpayInstance.orders.fetchPayments(orderId),
  ]);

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
        console.warn(`[Razorpay] Capture check for ${authPayment.id}:`, capErr.message);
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

  return await activateClickerSubscription(user, resolvedPlanId, orderId, paidPayment.id, '', 'checkout');
}

// Query Razorpay API directly for a Dynamic QR Code's payment status
async function reconcilePendingQrCode(user, qrId, fallbackPlanId = null) {
  if (!razorpayInstance || !qrId) return { paid: false, status: 'unknown', subscription: null };

  const existingRecord = await ClickerPayment.findOne({
    $or: [{ razorpayQrId: qrId }, { razorpayOrderId: qrId }]
  });
  if (existingRecord && existingRecord.status === 'paid') {
    return { paid: true, status: 'closed', subscription: buildSubscriptionPayload(user) };
  }

  const qr = await razorpayInstance.qrCode.fetch(qrId);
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
      console.warn(`[Razorpay:QR] fetchAllPayments non-fatal notice for ${qrId}:`, fetchPayErr.message);
    }

    const sub = await activateClickerSubscription(user, plan.id, qrId, paymentId, '', 'qr');
    return { paid: true, status: qr?.status || 'closed', subscription: sub };
  }

  return { paid: false, status: qr?.status || 'active', subscription: null };
}

// 5.2 Razorpay: Verify Payment Signature & Update expiryDate (Early Renewal Extends Remaining Time)
app.post('/api/clicker-subscription/verify-payment', async (req, res) => {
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
      await ClickerPayment.findOneAndUpdate(
        { razorpayOrderId: razorpay_order_id, status: { $ne: 'paid' } },
        { $set: { status: 'failed', razorpayPaymentId: razorpay_payment_id, razorpaySignature: razorpay_signature } }
      );
      return res.status(400).json({ status: 'error', message: 'Invalid payment signature verification failed' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Driver not found' });
    }

    const paymentRecord = await ClickerPayment.findOne({ razorpayOrderId: razorpay_order_id });
    const resolvedPlanId = paymentRecord?.planId || plan_id;
    if (!CLICKER_PLANS[resolvedPlanId]) {
      return res.status(400).json({ status: 'error', message: 'Invalid subscription plan' });
    }

    const sub = await activateClickerSubscription(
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
    console.error('❌ Razorpay Verify Payment Error:', error);
    res.status(500).json({ status: 'error', message: error.message || 'Payment verification error' });
  }
});

// 5.3 Razorpay: Fallback Order Status Check (Recovers payments when UPI app return callback is lost/stuck)
app.post('/api/clicker-subscription/check-order-status', async (req, res) => {
  try {
    if (!razorpayInstance) {
      return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server' });
    }

    const { driver_id, order_id } = req.body;
    if (!driver_id) {
      return res.status(400).json({ status: 'error', message: 'driver_id is required' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Driver not found' });
    }

    let targetOrderId = order_id;
    let fallbackPlanId = null;

    if (!targetOrderId) {
      const userIdentifiers = [user.phone, user.autoClickerId, user.uid, driver_id].filter(Boolean);
      const latestOrder = await ClickerPayment.findOne({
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
        subscription: buildSubscriptionPayload(user),
      });
    }

    const sub = await reconcilePendingRazorpayOrder(user, targetOrderId, fallbackPlanId);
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
      subscription: buildSubscriptionPayload(user),
    });
  } catch (error) {
    console.error('❌ Razorpay Check Order Status Error:', error);
    res.status(500).json({ status: 'error', message: error.message || 'Failed to check order status' });
  }
});

// 5.4 Razorpay: Server-to-Server Webhook (Optional safety net if RAZORPAY_WEBHOOK_SECRET is set in .env)
app.post('/api/clicker-subscription/webhook', async (req, res) => {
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
        const record = await ClickerPayment.findOne({ razorpayOrderId: orderId });
        const driverId = notes.driver_id || record?.driverId;
        const planId = notes.plan_id || record?.planId;
        if (driverId && planId && CLICKER_PLANS[planId]) {
          const user = await User.findOne({
            $or: [{ autoClickerId: driverId }, { phone: driverId }, { uid: driverId }]
          });
          if (user) {
            await activateClickerSubscription(user, planId, orderId, paymentId, '', 'checkout');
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
        const record = await ClickerPayment.findOne({
          $or: [{ razorpayQrId: qrId }, { razorpayOrderId: qrId }]
        });
        const driverId = notes.driverId || notes.driver_id || record?.driverId;
        const planId = notes.planId || notes.plan_id || record?.planId;
        const plan = CLICKER_PLANS[planId];
        if (driverId && plan && Number(qrEntity?.payments_amount_received || 0) >= plan.amountPaise) {
          const user = await User.findOne({
            $or: [{ autoClickerId: driverId }, { phone: driverId }, { uid: driverId }]
          });
          if (user) {
            await activateClickerSubscription(user, planId, qrId, paymentId, '', 'qr');
          }
        }
      }
    }

    res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('❌ Razorpay Webhook Error:', error);
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// Helper: Fetch Razorpay QR poster PNG and decode raw UPI QR payload (upi://pay?...)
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
    console.warn('[Razorpay:QR] Could not decode qr_string from image_url (fallback to image_url):', err.message);
    return '';
  }
}

// 5.5 Razorpay Dynamic QR: Create Single-Use UPI QR (Pay via Another Phone)
app.post('/api/clicker-subscription/create-qr', async (req, res) => {
  try {
    if (!razorpayInstance) {
      return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server (.env missing)' });
    }

    const { driver_id, plan_id } = req.body;
    const plan = CLICKER_PLANS[plan_id];
    if (!driver_id || !plan) {
      return res.status(400).json({ status: 'error', message: 'Valid driver_id and plan_id (daily/weekly) are required' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Driver not found' });
    }

    const canonicalDriverId = user.phone || user.autoClickerId || driver_id;
    const closeBy = Math.floor(Date.now() / 1000) + 900; // 15 minutes from now

    const qr = await razorpayInstance.qrCode.create({
      type: 'upi_qr',
      name: `SUMMA ${plan.name}`,
      usage: 'single_use',
      fixed_amount: true,
      payment_amount: plan.amountPaise,
      description: `${plan.name} (Rs ${plan.amountRupees})`,
      close_by: closeBy,
      notes: {
        driverId: canonicalDriverId,
        planId: plan.id,
      },
    });

    await ClickerPayment.create({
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

    console.log(`[Razorpay:QR] Created QR ${qr.id} for driver=${canonicalDriverId}, plan=${plan.id} (₹${plan.amountRupees}), decodedQrString=${Boolean(qrString)}`);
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
    console.error('❌ Razorpay Create QR Error:', error);
    const errMsg = error?.error?.description || error.message || 'Failed to create Razorpay QR code';
    res.status(500).json({ status: 'error', message: errMsg });
  }
});

// 5.6 Razorpay Dynamic QR: Poll / Check QR Payment Status
app.post('/api/clicker-subscription/check-qr-status', async (req, res) => {
  try {
    if (!razorpayInstance) {
      return res.status(500).json({ status: 'error', message: 'Razorpay is not configured on server' });
    }

    const { driver_id, qr_id, plan_id } = req.body;
    if (!driver_id || !qr_id) {
      return res.status(400).json({ status: 'error', message: 'driver_id and qr_id are required' });
    }

    const user = await User.findOne({
      $or: [{ autoClickerId: driver_id }, { phone: driver_id }, { uid: driver_id }]
    });
    if (!user) {
      return res.status(404).json({ status: 'error', message: 'Driver not found' });
    }

    const result = await reconcilePendingQrCode(user, qr_id, plan_id);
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
    console.error('❌ Razorpay Check QR Status Error:', error);
    const errMsg = error?.error?.description || error.message || 'Failed to check QR payment status';
    res.status(500).json({ status: 'error', message: errMsg });
  }
});

// 6. Public API: Check Latest Auto Clicker APK Version & Direct Download Link
app.get('/api/clicker-version', async (req, res) => {
  try {
    const config = await getClickerConfig();
    res.status(200).json({
      latestVersion: config.latestVersion || '1.0.0',
      apkUrl: config.apkUrl || 'https://playstore-website-one.vercel.app/autoclicker.apk',
      updateMessage: 'A new version of AutoClicker is available! Please update to continue.'
    });
  } catch (error) {
    res.status(500).json({ 
      latestVersion: '1.0.0', 
      apkUrl: 'https://playstore-website-one.vercel.app/autoclicker.apk', 
      error: error.message 
    });
  }
});

// 6.5 Admin API: Set/Update Target Version for Auto Clicker
app.post('/api/admin/clicker-version', async (req, res) => {
  try {
    const { versionName, apkUrl } = req.body;
    if (!versionName) {
      return res.status(400).json({ error: 'versionName is required' });
    }
    const config = await getClickerConfig();
    config.latestVersion = versionName.trim();
    if (apkUrl && apkUrl.trim()) {
      config.apkUrl = apkUrl.trim();
    }
    config.updatedAt = new Date();
    await config.save();

    // Broadcast real-time force update to all active clicker users!
    io.emit('forceAppUpdate', {
      version: config.latestVersion,
      apkUrl: config.apkUrl,
      message: `New update v${config.latestVersion} available! Please update now.`
    });

    console.log(`[ClickerVersion] Target version set to ${config.latestVersion} with URL ${config.apkUrl}`);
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

// 7. Admin API: Force Update All Connected Clickers
app.post('/api/admin/force-update-all-clickers', async (req, res) => {
  try {
    const config = await getClickerConfig();

    io.emit('forceAppUpdate', {
      version: config.latestVersion,
      apkUrl: config.apkUrl,
      message: 'Critical app update required! Please update immediately.'
    });

    res.status(200).json({ success: true, message: 'Force update broadcasted to all clicker users' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// 🟣 SIKKITHU (KANNADA) ISOLATED ROUTES & SOCKET NAMESPACE
// =====================================================
require('./routes/sikkithuRoutes')(app, io, { razorpayInstance, CLICKER_PLANS });

// =====================================================
// 🟠 SPARSHGATI (MUMBAI HINDI) ISOLATED ROUTES & SOCKET NAMESPACE
// =====================================================
require('./routes/sparshgatiRoutes')(app, io, { razorpayInstance, CLICKER_PLANS });

// =====================================================
// 🔚 SERVER START
// =====================================================
const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
});



// --- AUTO CLICKER ADMIN APIS ---
app.post('/api/admin/clicker-users/:driverId/update-trips', async (req, res) => {
  try {
    const user = await User.findOne({ $or: [{ uid: req.params.driverId }, { autoClickerId: req.params.driverId }, { phone: req.params.driverId }] });
    if (!user) return res.status(404).json({ error: 'User not found' });
    user.autoClickerTrips = req.body.trips;
    await user.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔓 Admin API: Reset Device ID — Driver போன் மாற்றினால் Admin reset செய்யலாம்
// POST /api/admin/clicker-users/:driverId/reset-device-id
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/admin/clicker-users/:driverId/reset-device-id', async (req, res) => {
  try {
    const { driverId } = req.params;
    const user = await User.findOne({
      $or: [{ uid: driverId }, { autoClickerId: driverId }, { phone: driverId }]
    });

    if (!user) return res.status(404).json({ error: 'Driver not found' });

    const oldDevice = user.clickerDeviceId;
    user.clickerDeviceId = null;
    await user.save();

    console.log(`[AdminResetDevice] Device ID reset for phone=${user.phone}, old device=${oldDevice}`);
    res.status(200).json({
      success: true,
      message: `Device ID reset successfully for ${user.fullName || user.phone}. They can now login from a new device.`
    });
  } catch (error) {
    console.error('❌ Reset Device ID Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/fix-wallet', async (req, res) => {
  try {
    const drivers = await User.find({ promoTripsPoints: { $gt: 0 } });
    let fixed = 0;
    for (let d of drivers) {
      const expected = (d.hasReceivedSignupBonus ? 100 : 0) + (d.driverReferralCount || 0) * 10 + (d.customerReferralCount || 0) * 10 + d.promoTripsPoints;
      if (d.walletBalance < expected) {
        d.walletBalance = expected;
        await d.save();
        fixed++;
      }
    }
    res.json({ message: "Fixed " + fixed + " drivers' wallet balances!" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ====================================================================
// 🎬 AD STATUS CHECK — AutoClicker checks if user needs to watch AD
// GET /api/ad/status?driverId=AZ-CLK-1234
// ====================================================================
app.get('/api/ad/status', async (req, res) => {
  try {
    const { driverId } = req.query;
    if (!driverId) return res.status(400).json({ error: 'driverId is required' });

    const user = await User.findOne({
      $or: [{ autoClickerId: driverId }, { uid: driverId }]
    });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    const now = Date.now();
    let canUse = false;
    let needsAd = true;
    let hoursRemaining = 0;

    if (user.lastAdWatchedAt) {
      const elapsed = now - new Date(user.lastAdWatchedAt).getTime();
      if (elapsed < SIX_HOURS_MS) {
        canUse = true;
        needsAd = false;
        hoursRemaining = parseFloat(((SIX_HOURS_MS - elapsed) / (60 * 60 * 1000)).toFixed(1));
      } else {
        canUse = false;
        needsAd = true;
        hoursRemaining = 0;
      }
    }

    console.log(`[AD Status] driverId=${driverId}, needsAd=${needsAd}, canUse=${canUse}, hoursRemaining=${hoursRemaining}`);
    res.status(200).json({
      needsAd,
      canUse,
      hoursRemaining,
      lastAdWatchedAt: user.lastAdWatchedAt
    });
  } catch (err) {
    console.error('[AD Status] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ====================================================================
// 🎬 AD WATCH COMPLETE — Azhai Partner calls this after full AD watch
// POST /api/ad/watch-complete
// Body: { "driverId": "AZ-CLK-1234" }
// ====================================================================
app.post('/api/ad/watch-complete', async (req, res) => {
  try {
    const { driverId } = req.body;
    if (!driverId) return res.status(400).json({ error: 'driverId is required' });

    const user = await User.findOneAndUpdate(
      { $or: [{ autoClickerId: driverId }, { uid: driverId }] },
      {
        $set: { lastAdWatchedAt: new Date() },
        $inc: { adWatchCount: 1 }
      },
      { new: true }
    );

    if (!user) return res.status(404).json({ error: 'User not found' });

    const nextAdTime = new Date(new Date().getTime() + 6 * 60 * 60 * 1000);
    console.log(`[AD Watch Complete] ✅ driverId=${driverId}, totalWatched=${user.adWatchCount}`);
    
    // Also notify connected socket if active
    if (user.autoClickerId) {
      io.to('clicker_' + user.autoClickerId).emit('adWatchCompleted', {
        driverId: user.autoClickerId,
        nextAdTime: nextAdTime.toISOString()
      });
    }

    res.status(200).json({
      success: true,
      adWatchCount: user.adWatchCount,
      nextAdTime: nextAdTime.toISOString()
    });
  } catch (err) {
    console.error('[AD Watch Complete] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ====================================================================
// 🎬 ADMIN — AD Watch Log for all drivers
// GET /api/admin/ad-watch-log
// ====================================================================
app.get('/api/admin/ad-watch-log', async (req, res) => {
  try {
    const users = await User.find({
      isRegistered: true,
      status: 'active',
      autoClickerId: { $exists: true, $ne: '' }
    }).select('uid fullName phone autoClickerId lastAdWatchedAt adWatchCount');

    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    const now = Date.now();

    const formatted = users.map(u => {
      let canUse = false;
      let hoursRemaining = 0;
      let minutesAgo = null;

      if (u.lastAdWatchedAt) {
        const elapsed = now - new Date(u.lastAdWatchedAt).getTime();
        canUse = elapsed < SIX_HOURS_MS;
        if (canUse) {
          hoursRemaining = parseFloat(((SIX_HOURS_MS - elapsed) / (60 * 60 * 1000)).toFixed(1));
        }
        minutesAgo = Math.floor(elapsed / 60000);
      }

      return {
        id: u.uid,
        name: u.fullName || 'Unknown',
        phone: u.phone || 'N/A',
        clickerId: u.autoClickerId || 'N/A',
        lastAdWatchedAt: u.lastAdWatchedAt || null,
        minutesAgo,
        adWatchCount: u.adWatchCount || 0,
        canUse,
        hoursRemaining
      };
    });

    res.status(200).json(formatted);
  } catch (err) {
    console.error('[Admin AD Log] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});










