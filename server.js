require('dotenv').config();
const express = require('express');
const zlib = require('zlib');
const http = require('http');
const path = require('path');
const mongoose = require('mongoose');
const socketIo = require('socket.io');
const jwt = require('jsonwebtoken');
const cloudinary = require('cloudinary').v2;
const crypto = require('crypto');
let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.warn('web-push not installed yet'); }

// Import models
const User = require('./models/User');
const Post = require('./models/Post');
const Counter = require('./models/Counter');
const Follow = require('./models/Follow');
const Chat = require('./models/Chat');
const Message = require('./models/Message');
const Group = require('./models/Group');
const Story = require('./models/Story');
const Contact = require('./models/Contact');
const Invite = require('./models/Invite');
const Notification = require('./models/Notification');
const CallLog = require('./models/CallLog');

const app = express();
const server = http.createServer(app);
const ALLOWED_ORIGINS = new Set([
  'https://swargsocial.hiamar.online',
  'https://social.swarg.space',
  'https://swarg.space',
  'https://swarg.online',
  'http://localhost:3000',
  'http://localhost:5000',
  'https://localhost',
  'capacitor://localhost'
]);
function isAllowedOrigin(origin) {
  if (!origin || origin === 'null') return true; // Native Android WebView / mobile clients
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.(hiamar\.online|swarg\.space|swarg\.online|onrender\.com)$/i.test(origin)) return true;
  return false;
}
const io = socketIo(server, {
  cors: {
    origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
    methods: ['GET', 'POST']
  },
  maxHttpBufferSize: 10 * 1024 * 1024
});

// ---- AES-256-GCM Chat Database Encryption (Backward-Compatible) ----
const CHAT_ENC_SECRET = crypto
  .createHash('sha256')
  .update(String(process.env.CHAT_ENC_KEY || process.env.JWT_SECRET || 'swarg-social-default-enc-key-2026'))
  .digest();
const ENC_PREFIX = 'enc:v1:';

function encryptMsgText(plain) {
  if (typeof plain !== 'string' || !plain) return plain || '';
  if (plain.startsWith(ENC_PREFIX)) return plain;
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', CHAT_ENC_SECRET, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
  } catch {
    return plain;
  }
}

function decryptMsgText(val) {
  if (typeof val !== 'string' || !val.startsWith(ENC_PREFIX)) return val || '';
  try {
    const parts = val.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3) return val;
    const iv = Buffer.from(parts[0], 'base64');
    const tag = Buffer.from(parts[1], 'base64');
    const data = Buffer.from(parts[2], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', CHAT_ENC_SECRET, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return val;
  }
}

function decryptMessageObj(m) {
  if (!m) return m;
  const copy = { ...m };
  if (typeof copy.content === 'string') copy.content = decryptMsgText(copy.content);
  if (copy.replyTo && typeof copy.replyTo.text === 'string') {
    copy.replyTo = { ...copy.replyTo, text: decryptMsgText(copy.replyTo.text) };
  }
  return copy;
}

// ---- Gentle Anti-Spam Rate Limiter (Generous for humans, blocks bots) ----
const rateLimitBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateLimitBuckets.entries()) {
    if (now > v.resetAt) rateLimitBuckets.delete(k);
  }
}, 5 * 60 * 1000).unref();

function createRateLimiter({ windowMs, max, keyPrefix, message }) {
  return (req, res, next) => {
    const ip = (req.headers['x-forwarded-for'] || req.ip || 'unknown').toString().split(',')[0].trim();
    const id = req.user?._id ? `u:${req.user._id}` : `ip:${ip}`;
    const key = `${keyPrefix}:${id}`;
    const now = Date.now();
    let entry = rateLimitBuckets.get(key);
    if (!entry || now > entry.resetAt) {
      entry = { count: 1, resetAt: now + windowMs };
      rateLimitBuckets.set(key, entry);
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({ error: message || 'Too many requests. Thoda ruk kar try karein.' });
    }
    return next();
  };
}

// Track online users (declared before Socket.io handlers)
const onlineUsers = new Map(); // userId -> socketId
const pendingCalls = new Map(); // calleeId -> { from, offer, callType, callerName, callerAvatar, createdAt, iceCandidates }
const callPushIntervals = new Map();
const callTimeoutTimers = new Map();
const activeCallRecords = new Map(); // key: sorted pair -> { logId, callerId, calleeId, callType, answeredAt, callerName } // calleeId -> intervalId

function stopCallRingingPush(userId) {
  if (!userId) return;
  const key = userId.toString();
  const iv = callPushIntervals.get(key);
  if (iv) {
    clearInterval(iv);
    callPushIntervals.delete(key);
  }
}

const DEFAULT_PRIVACY = { calls: 'everyone', dp: 'everyone', stories: 'everyone', messages: 'everyone' };
const VALID_PRIVACY_LEVELS = new Set(['everyone', 'contacts', 'nobody']);

function normalizePrivacy(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  return {
    calls: VALID_PRIVACY_LEVELS.has(p.calls) ? p.calls : 'everyone',
    dp: VALID_PRIVACY_LEVELS.has(p.dp) ? p.dp : 'everyone',
    stories: VALID_PRIVACY_LEVELS.has(p.stories) ? p.stories : 'everyone',
    messages: VALID_PRIVACY_LEVELS.has(p.messages) ? p.messages : 'everyone'
  };
}

async function getUserPrivacy(userId) {
  try {
    const oid = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;
    const doc = await User.collection.findOne({ _id: oid }, { projection: { privacySettings: 1 } });
    return normalizePrivacy(doc?.privacySettings);
  } catch {
    return { ...DEFAULT_PRIVACY };
  }
}

async function isContactOfOwner(ownerId, viewerId) {
  if (!ownerId || !viewerId) return false;
  if (ownerId.toString() === viewerId.toString()) return true;
  const [followsBack, inContacts] = await Promise.all([
    Follow.exists({ follower: ownerId, following: viewerId }),
    Contact.exists({ owner: ownerId, contact: viewerId })
  ]);
  return !!(followsBack || inContacts);
}

async function canViewPrivacy(viewerId, ownerId, level) {
  if (!level || level === 'everyone') return true;
  if (viewerId && ownerId && viewerId.toString() === ownerId.toString()) return true;
  if (level === 'nobody') return false;
  if (level === 'contacts') return isContactOfOwner(ownerId, viewerId);
  return true;
}

async function applyDpPrivacyBatch(viewerId, users) {
  if (!viewerId || !Array.isArray(users) || !users.length) return;
  const viewerStr = viewerId.toString();
  const uniqueIds = [...new Set(
    users
      .filter(u => u && u._id && u._id.toString() !== viewerStr)
      .map(u => u._id.toString())
  )];
  if (!uniqueIds.length) return;
  const oids = uniqueIds.map(id => new mongoose.Types.ObjectId(id));
  const rawDocs = await User.collection
    .find({ _id: { $in: oids } }, { projection: { privacySettings: 1 } })
    .toArray();
  const dpMap = new Map(rawDocs.map(d => [d._id.toString(), normalizePrivacy(d.privacySettings).dp]));

  const contactsNeeded = [];
  for (const [uid, level] of dpMap.entries()) {
    if (level === 'contacts') contactsNeeded.push(new mongoose.Types.ObjectId(uid));
  }
  const allowedSet = new Set();
  if (contactsNeeded.length) {
    const [follows, contacts] = await Promise.all([
      Follow.find({ follower: { $in: contactsNeeded }, following: viewerId }).select('follower').lean(),
      Contact.find({ owner: { $in: contactsNeeded }, contact: viewerId }).select('owner').lean()
    ]);
    follows.forEach(f => allowedSet.add(f.follower.toString()));
    contacts.forEach(c => allowedSet.add(c.owner.toString()));
  }

  for (const u of users) {
    if (!u || !u._id) continue;
    const uid = u._id.toString();
    if (uid === viewerStr) continue;
    const level = dpMap.get(uid) || 'everyone';
    if (level === 'nobody' || (level === 'contacts' && !allowedSet.has(uid))) {
      u.profilePic = '';
    }
  }
}


// ---- Fast Built-in Gzip Compression (75% smaller JS/CSS/JSON over mobile networks) ----
app.use((req, res, next) => {
  const ae = String(req.headers['accept-encoding'] || '');
  if (!ae.includes('gzip') || req.path.startsWith('/api/media/')) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    try {
      const str = JSON.stringify(body);
      if (str && str.length > 1024) {
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Vary', 'Accept-Encoding');
        return res.send(zlib.gzipSync(Buffer.from(str, 'utf8')));
      }
    } catch {}
    return origJson(body);
  };
  next();
});

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use('/api/auth/login', createRateLimiter({ windowMs: 10 * 60 * 1000, max: 30, keyPrefix: 'auth_login', message: 'Too many login attempts. Please wait a few minutes.' }));
app.use('/api/auth/register', createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15, keyPrefix: 'auth_reg', message: 'Too many signup attempts. Please wait a few minutes.' }));
app.use('/api/', createRateLimiter({ windowMs: 60 * 1000, max: 350, keyPrefix: 'api_gen', message: 'Too many requests. Please slow down for a moment.' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

async function uploadVoiceAudio(dataUrl) {
  const match = String(dataUrl || '').match(/^data:(audio\/[^;,]+)(?:;[^,]*)?;base64,(.+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const b64 = match[2];
  const cleanDataUrl = `data:${mime};base64,${b64}`;
  const buffer = Buffer.from(b64, 'base64');

  try {
    const upload = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'swarg_social/voice', resource_type: 'auto', timeout: 45000 },
        (err, result) => (err ? reject(err) : resolve(result))
      );
      stream.end(buffer);
    });
    if (upload && upload.secure_url) {
      return { url: upload.secure_url, publicId: upload.public_id || '', type: 'audio' };
    }
  } catch (err) {
    console.error('Voice Cloudinary upload_stream error:', err.message || err);
  }

  // Guaranteed fallback so voice notes never vanish into empty bubbles
  if (cleanDataUrl.length < 2500000) {
    return { url: cleanDataUrl, publicId: '', type: 'audio' };
  }
  return null;
}

async function uploadChatImage(dataUrl) {
  const match = String(dataUrl || '').match(/^data:(image\/[^;,]+)(?:;[^,]*)?;base64,(.+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const b64 = match[2];
  const cleanDataUrl = `data:${mime};base64,${b64}`;
  const buffer = Buffer.from(b64, 'base64');

  try {
    const upload = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: 'swarg_social/messages', resource_type: 'image', timeout: 45000 },
        (err, result) => (err ? reject(err) : resolve(result))
      );
      stream.end(buffer);
    });
    if (upload && upload.secure_url) {
      return { url: upload.secure_url, publicId: upload.public_id || '', type: 'image' };
    }
  } catch (err) {
    console.error('Chat image Cloudinary upload_stream error:', err.message || err);
  }

  // Guaranteed fallback so chat photos never vanish if Cloudinary fails/times out
  if (cleanDataUrl.length < 2500000) {
    return { url: cleanDataUrl, publicId: '', type: 'image' };
  }
  return null;
}

mongoose.connect(process.env.MONGO_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  connectTimeoutMS: 30000,
  socketTimeoutMS: 45000
}).then(async () => {
  console.log('✅ MongoDB connected');
  try {
    // 1. Clean ghost & duplicate Follow records so follower counts are 100% real
    const activeUsers = await User.find({}).select('_id username ssn').lean();
    const activeIds = activeUsers.map(u => u._id);
    if (activeIds.length > 0) {
      const delOrphan = await Follow.deleteMany({
        $or: [{ follower: { $nin: activeIds } }, { following: { $nin: activeIds } }]
      });
      if (delOrphan.deletedCount > 0) console.log(`🧹 Removed ${delOrphan.deletedCount} ghost follow records`);

      const allFollows = await Follow.find({}).select('_id follower following').lean();
      const seenPairs = new Set();
      const dupIds = [];
      for (const f of allFollows) {
        const key = `${String(f.follower)}:${String(f.following)}`;
        if (seenPairs.has(key)) dupIds.push(f._id);
        else seenPairs.add(key);
      }
      if (dupIds.length > 0) {
        await Follow.deleteMany({ _id: { $in: dupIds } });
        console.log(`🧹 Removed ${dupIds.length} duplicate follow records`);
      }
    }

    // 2. Migrate legacy +1(212)... SSNs to unique +999 XXX-XXXX Swarg SSNs (@amar gets +999 000-0000)
    const usedSsn = new Set(activeUsers.filter(u => u.ssn && u.ssn.startsWith('+999 ')).map(u => u.ssn));
    const amarUser = activeUsers.find(u => (u.username || '').toLowerCase() === 'amar');
    if (amarUser && !String(amarUser.ssn || '').startsWith('+999 ')) {
      const amarSsn = '+999 000-0000';
      if (!usedSsn.has(amarSsn)) {
        await User.updateOne({ _id: amarUser._id }, { $set: { ssn: amarSsn } });
        usedSsn.add(amarSsn);
        console.log('🔢 Upgraded @amar SSN to', amarSsn);
      }
    }
    let nextSeq = 1;
    for (const u of activeUsers) {
      if ((u.username || '').toLowerCase() === 'amar') continue;
      if (!u.ssn || !String(u.ssn).startsWith('+999 ')) {
        let candidate = '';
        while (!candidate || usedSsn.has(candidate)) {
          const p = String(nextSeq++).padStart(7, '0');
          candidate = `+999 ${p.slice(0, 3)}-${p.slice(3)}`;
        }
        await User.updateOne({ _id: u._id }, { $set: { ssn: candidate } });
        usedSsn.add(candidate);
      }
    }

    // 3. Ensure fast MongoDB indexes for instant page/tab loads
    await Promise.allSettled([
      Follow.collection.createIndex({ following: 1 }),
      Follow.collection.createIndex({ follower: 1 }),
      Post.collection.createIndex({ createdAt: -1 }),
      Post.collection.createIndex({ user: 1, createdAt: -1 }),
      Notification.collection.createIndex({ user: 1, read: 1, createdAt: -1 }),
      Message.collection.createIndex({ chat: 1, createdAt: -1 }),
      Notification.deleteMany({ type: 'message' })
    ]);
    // Auto-purge accounts whose 30-day deletion grace period has expired
    const purgeExpiredAccounts = async () => {
      try {
        const expired = await User.find({
          isDeactivated: true,
          deleteScheduledFor: { $ne: null, $lte: new Date() }
        }).select('_id').lean();
        for (const eu of expired) {
          await cascadeDeleteUser(eu._id);
        }
      } catch (e) { console.warn('Purge expired accounts note:', e.message); }
    };
    purgeExpiredAccounts();
    setInterval(purgeExpiredAccounts, 6 * 60 * 60 * 1000);
    await Promise.allSettled([
    ]);
  } catch (maintErr) {
    console.warn('Startup maintenance note:', maintErr.message);
  }
})
  .catch(err => console.error('❌ MongoDB connection error:', err));

const JWT_SECRET = process.env.JWT_SECRET;
const AI_TEST_KEY = process.env.AI_TEST_KEY || 'SWARG_QA_2026';
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@swargsocial.hiamar.online';
let pushEnabled = false;
if (webpush && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    pushEnabled = true;
    console.log('✅ Web Push (VAPID) enabled');
  } catch (err) {
    console.error('❌ Web Push VAPID config error:', err.message);
  }
}


// ========== Firebase Admin SDK (FCM Lock-Screen Call Ring + Google Sign-In) ==========
let firebaseAdmin = null;
let firebaseReady = false;
try {
  firebaseAdmin = require('firebase-admin');
  const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (rawSa.trim()) {
    let saObj = null;
    try {
      saObj = JSON.parse(rawSa);
    } catch {
      saObj = JSON.parse(Buffer.from(rawSa.trim(), 'base64').toString('utf8'));
    }
    if (saObj && saObj.project_id && saObj.private_key) {
      if (!firebaseAdmin.apps.length) {
        firebaseAdmin.initializeApp({
          credential: firebaseAdmin.credential.cert(saObj)
        });
      }
      firebaseReady = true;
      console.log('🔥 Firebase Admin SDK ready (project:', saObj.project_id + ')');
    }
  } else {
    console.log('ℹ️ FIREBASE_SERVICE_ACCOUNT env not set yet — FCM/Google Auth waiting for env var.');
  }
} catch (fbErr) {
  console.warn('⚠️ Firebase Admin init skipped:', fbErr.message);
}

async function sendFcmToUser(userId, dataPayload = {}) {
  if (!firebaseReady || !firebaseAdmin || !userId) return { sent: 0 };
  try {
    const uid = typeof userId === 'string' && mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId) : userId;
    const rawUser = await mongoose.connection.collection('users').findOne(
      { _id: uid },
      { projection: { fcmTokens: 1 } }
    );
    const tokens = Array.isArray(rawUser?.fcmTokens) ? rawUser.fcmTokens.filter(Boolean) : [];
    if (!tokens.length) return { sent: 0 };

    const stringData = {};
    for (const [k, v] of Object.entries(dataPayload)) {
      if (v !== undefined && v !== null) stringData[k] = String(v);
    }

    const res = await firebaseAdmin.messaging().sendEachForMulticast({
      tokens,
      data: stringData,
      android: {
        priority: 'high',
        ttl: dataPayload.type === 'incoming_call' ? 30000 : 86400000
      }
    });

    // Prune invalid tokens automatically
    const badTokens = [];
    res.responses.forEach((r, idx) => {
      if (!r.success && r.error && (
        r.error.code === 'messaging/registration-token-not-registered' ||
        r.error.code === 'messaging/invalid-registration-token'
      )) {
        badTokens.push(tokens[idx]);
      }
    });
    if (badTokens.length) {
      await mongoose.connection.collection('users').updateOne(
        { _id: uid },
        { $pull: { fcmTokens: { $in: badTokens } } }
      );
    }
    return { sent: res.successCount, failed: res.failureCount };
  } catch (err) {
    console.error('FCM send error:', err.message);
    return { sent: 0, error: err.message };
  }
}

async function sendPushToUser(userId, { title = 'Swarg Social', body = '', icon = '', url = '/', tag = 'swarg-push', requireInteraction = false, renotify = false, isCall = false, urgency = 'normal', ttl = 86400 } = {}) {
  if (!isCall && firebaseReady && userId) {
    sendFcmToUser(userId, { type: 'message', title, body, url }).catch(() => {});
  }
  if (!pushEnabled || !webpush || !userId) {
    return { totalSubs: 0, sent: 0, failed: 0, errors: ['Push not enabled on server'] };
  }
  try {
    const uid = typeof userId === 'string' && mongoose.Types.ObjectId.isValid(userId)
      ? new mongoose.Types.ObjectId(userId)
      : userId;
    const rawUser = await User.collection.findOne({ _id: uid }, { projection: { pushSubscriptions: 1 } });
    const subs = Array.isArray(rawUser?.pushSubscriptions) ? rawUser.pushSubscriptions : [];
    if (!subs.length) {
      return { totalSubs: 0, sent: 0, failed: 0, errors: ['No subscribed device found for this account'] };
    }

    const payload = JSON.stringify({ title, body, icon: icon || '/icons/icon-192.png', url, tag, requireInteraction, renotify, isCall });
    const deadEndpoints = [];
    let sent = 0;
    let failed = 0;
    const errors = [];
    await Promise.all(subs.map(async (sub) => {
      try {
        await webpush.sendNotification(sub, payload, { TTL: ttl, urgency });
        sent += 1;
      } catch (err) {
        failed += 1;
        errors.push((err && (err.statusCode ? `${err.statusCode}: ${err.body || err.message}` : err.message)) || 'Unknown push error');
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          if (sub.endpoint) deadEndpoints.push(sub.endpoint);
        }
      }
    }));
    if (deadEndpoints.length) {
      await User.collection.updateOne(
        { _id: uid },
        { $pull: { pushSubscriptions: { endpoint: { $in: deadEndpoints } } } }
      ).catch(() => {});
    }
    return { totalSubs: subs.length, sent, failed, errors };
  } catch (err) {
    console.error('Web Push send error:', err.message);
    return { totalSubs: 0, sent: 0, failed: 1, errors: [err.message] };
  }
}

// ========== Helpers ==========
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isOwnerUser(user) {
  return user && user.username && user.username.toLowerCase() === 'amar';
}

async function generateSSN() {
  // Unique fictional Swarg country code (+999) — never collides for active users; recycles slots if an account is deleted
  const existing = await User.find({ ssn: /^\+999 / }).select('ssn').lean();
  const used = new Set(existing.map(u => u.ssn));
  for (let n = 1; n <= 9999999; n++) {
    const padded = String(n).padStart(7, '0');
    const candidate = `+999 ${padded.slice(0, 3)}-${padded.slice(3)}`;
    if (!used.has(candidate)) return candidate;
  }
  const counter = await Counter.findOneAndUpdate(
    { name: 'ssn' },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  const p = String(counter.seq).padStart(7, '0');
  return `+999 ${p.slice(0, 3)}-${p.slice(3)}`;
}

function generateToken(user) {
  return jwt.sign(
    { id: user._id, username: user.username, isBroadcast: user.isBroadcast },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

async function getAiTestEnabled() {
  const doc = await Counter.collection.findOne({ name: 'ai_test_config' });
  if (!doc) return true; // Enabled by default until owner toggles OFF
  return doc.enabled !== false;
}

async function setAiTestEnabled(enabled) {
  await Counter.collection.updateOne(
    { name: 'ai_test_config' },
    { $set: { enabled: !!enabled, updatedAt: new Date() } },
    { upsert: true }
  );
  return !!enabled;
}

async function cascadeDeleteUser(targetUserId) {
  const userDoc = await User.findById(targetUserId);
  if (!userDoc) return false;
  if (userDoc.profilePicPublicId) {
    cloudinary.uploader.destroy(userDoc.profilePicPublicId).catch(() => {});
  }
  const posts = await Post.find({ user: userDoc._id }).lean();
  for (const post of posts) {
    for (const m of (post.media || [])) {
      if (m.publicId) cloudinary.uploader.destroy(m.publicId).catch(() => {});
    }
  }
  await Promise.all([
    Post.deleteMany({ user: userDoc._id }),
    Story.deleteMany({ user: userDoc._id }),
    Follow.deleteMany({ $or: [{ follower: userDoc._id }, { following: userDoc._id }] }),
    Message.deleteMany({ sender: userDoc._id }),
    Chat.deleteMany({ participants: userDoc._id }),
    Group.updateMany(
      { members: userDoc._id },
      { $pull: { members: userDoc._id, admins: userDoc._id } }
    ),
    Contact.deleteMany({ $or: [{ owner: userDoc._id }, { contact: userDoc._id }] }),
    Follow.deleteMany({ $or: [{ follower: userDoc._id }, { following: userDoc._id }] }),
    Notification.deleteMany({ $or: [{ user: userDoc._id }, { from: userDoc._id }] }),
    User.findByIdAndDelete(userDoc._id)
  ]);
  return true;
}

const authMiddleware = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token provided' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findById(decoded.id).select('-password');
    if (!user) return res.status(401).json({ error: 'Invalid token' });
    const suspDoc = await User.collection.findOne({ _id: user._id }, { projection: { suspended: 1 } });
    if (suspDoc?.suspended && !isOwnerUser(user)) {
      return res.status(403).json({ error: 'Your account has been suspended by Swarg Admin.' });
    }
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
};

const ownerMiddleware = (req, res, next) => {
  if (!isOwnerUser(req.user)) {
    return res.status(403).json({ error: 'Owner privileges required' });
  }
  next();
};

// ========== Health Check ==========

// ---- Swarg AI (Powered by Google Gemini Free Tier) ----
const aiDailyUsage = new Map(); // userId:YYYY-MM-DD -> count
const AI_DAILY_LIMIT = 30;
const aiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 8,
  keyPrefix: 'swarg_ai_rpm',
  message: 'Thoda ruk kar agla sawal poochhein (max 8/min).'
});

function checkAiDailyQuota(userId) {
  const dayKey = `${userId}:${new Date().toISOString().slice(0, 10)}`;
  const used = aiDailyUsage.get(dayKey) || 0;
  if (used >= AI_DAILY_LIMIT) return { allowed: false, remaining: 0 };
  aiDailyUsage.set(dayKey, used + 1);
  return { allowed: true, remaining: AI_DAILY_LIMIT - (used + 1) };
}

async function callSwargGemini(contents, systemText) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw Object.assign(new Error('Swarg AI is not configured yet. Please add GEMINI_API_KEY in Render.'), { status: 503 });
  }
  const models = [
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-3.5-flash-lite'
  ];
  let lastErr = null;
  for (const model of models) {
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(18000) : undefined,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents,
          generationConfig: { temperature: 0.7, maxOutputTokens: 600 }
        })
      });
      if (resp.ok) {
        const data = await resp.json();
        const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
        if (text) return { reply: text, model };
      } else {
        const errBody = await resp.text().catch(() => '');
        if (resp.status === 429) {
          lastErr = Object.assign(new Error('Swarg AI abhi thoda busy hai (free limit). Thodi der me try karein!'), { status: 429 });
          continue;
        }
        lastErr = Object.assign(new Error(`Gemini error (${resp.status})`), { status: resp.status, detail: errBody.slice(0, 200) });
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Swarg AI temporarily unavailable.');
}

app.post('/api/ai/chat', authMiddleware, aiRateLimiter, async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Message is required' });
    if (message.length > 2000) return res.status(400).json({ error: 'Message too long (max 2000 chars)' });

    const quota = checkAiDailyQuota(req.user._id.toString());
    if (!quota.allowed) {
      return res.status(429).json({ error: `Aaj ki ${AI_DAILY_LIMIT} Swarg AI messages limit poori ho gayi hai. Kal phir try karein!` });
    }

    const rawHist = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : [];
    const contents = rawHist
      .filter(h => h && typeof h.text === 'string' && h.text.trim())
      .map(h => ({
        role: h.role === 'model' ? 'model' : 'user',
        parts: [{ text: h.text.trim().slice(0, 1000) }]
      }));
    contents.push({ role: 'user', parts: [{ text: message }] });

    const sysPrompt = `You are Swarg AI (@ai), the official built-in AI assistant inside Swarg Social (https://swargsocial.hiamar.online), a social & messaging app created by Amar Kumar.
Key facts about Swarg Social you know accurately:
- Features: Public/Private Posts, Stories, Audio/Video Calls, Encrypted Private & Group Chats (AES-256), WhatsApp-style Reply & Reactions, AI Post Polish, and tagging @ai in posts, comments, or chats.
- Your daily limit: Every user gets up to ${AI_DAILY_LIMIT} free Swarg AI messages per day (and up to 8 messages/minute).
- Formatting: Reply concisely, warmly, and naturally in the same language the user writes in (Hinglish, Hindi, or English). Keep answers clean, mobile-friendly, and avoid excessive markdown.`;
    const out = await callSwargGemini(contents, sysPrompt);
    res.json({ reply: out.reply, remainingToday: quota.remaining });
  } catch (err) {
    console.error('Swarg AI chat error:', err.message, err.detail || '');
    res.status(err.status || 500).json({ error: err.message || 'Swarg AI could not reply right now.' });
  }
});

app.post('/api/ai/polish', authMiddleware, aiRateLimiter, async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    const style = String(req.body?.style || 'polish').trim();
    if (!text) return res.status(400).json({ error: 'Pehle thoda text likho, phir AI Polish dabao!' });
    if (text.length > 1500) return res.status(400).json({ error: 'Text too long' });

    const quota = checkAiDailyQuota(req.user._id.toString());
    if (!quota.allowed) {
      return res.status(429).json({ error: 'Aaj ki AI limit poori ho gayi hai. Kal phir try karein!' });
    }

    const styleNote = style === 'funny'
      ? 'Make it witty, fun, and engaging with 1-2 suitable emojis.'
      : style === 'shayari'
        ? 'Turn this feeling into a short, heartfelt 2-4 line Hinglish/Hindi shayari.'
        : 'Polish and improve this social media post so it reads crisp, engaging, and natural in the same language the user wrote in. Add 1-2 relevant hashtags if helpful.';

    const out = await callSwargGemini(
      [{ role: 'user', parts: [{ text: `Rewrite this post:

${text}` }] }],
      `You are Swarg AI Post Assistant. ${styleNote} Return ONLY the final ready-to-post text with no quotes or intro.`
    );
    res.json({ polished: out.reply, remainingToday: quota.remaining });
  } catch (err) {
    console.error('Swarg AI polish error:', err.message, err.detail || '');
    res.status(err.status || 500).json({ error: err.message || 'Could not polish post right now.' });
  }
});

// ========== v8.3.1: Official @ai Account & @AI Auto-Reply Everywhere ==========
const AI_MENTION_REGEX = /\B@(ai|swargai)\b/i;
let _cachedSwargAiUser = null;

async function ensureSwargAiAccount() {
  if (_cachedSwargAiUser) return _cachedSwargAiUser;
  let aiUser = await User.findOne({ username: 'ai' });
  if (!aiUser) {
    aiUser = new User({
      name: 'Swarg AI',
      username: 'ai',
      password: crypto.randomBytes(24).toString('hex'),
      ssn: '+1(212)908-0001',
      verified: true,
      ownerBadge: false,
      profilePic: '/icon-192.png',
      bio: 'Official AI Assistant of Swarg Social ✨ Tag @ai in any post, comment, or chat — ya mujhe seedha message karo!'
    });
    await aiUser.save();
  } else if (!aiUser.profilePic || !aiUser.verified) {
    aiUser.verified = true;
    if (!aiUser.profilePic) aiUser.profilePic = '/icon-192.png';
    if (!aiUser.bio) aiUser.bio = 'Official AI Assistant of Swarg Social ✨ Tag @ai in any post, comment, or chat — ya mujhe seedha message karo!';
    await aiUser.save().catch(() => {});
  }
  _cachedSwargAiUser = aiUser;
  return aiUser;
}

// Seed @ai once MongoDB is connected
mongoose.connection.once('open', () => {
  ensureSwargAiAccount().catch((e) => console.warn('Swarg AI account seed skipped:', e.message));
});

function buildSwargAiMentionSystemPrompt(contextLabel) {
  return `You are Swarg AI (@ai), the official AI assistant of Swarg Social (created by Amar Kumar). Someone tagged you in ${contextLabel}. Reply directly, helpfully, and concisely (2-5 short lines max) in the same language the user wrote in (Hinglish, Hindi, or English). Do NOT use markdown asterisks like **bold**; write clean plain text with occasional emojis.`;
}

async function triggerSwargAiPostReply(postId, userPrompt, triggeringUser, extraContext = '') {
  try {
    if (!AI_MENTION_REGEX.test(userPrompt || '')) return;
    const quota = checkAiDailyQuota(triggeringUser._id.toString());
    if (!quota.allowed) return;
    const aiUser = await ensureSwargAiAccount();
    if (!aiUser || String(triggeringUser._id) === String(aiUser._id)) return;

    const cleanPrompt = userPrompt.replace(/@(ai|swargai)\b/gi, '').trim() || userPrompt;
    const fullText = extraContext ? `Post context: "${extraContext.slice(0, 400)}"\nUser asked: ${cleanPrompt}` : cleanPrompt;
    const out = await callSwargGemini(
      [{ role: 'user', parts: [{ text: fullText }] }],
      buildSwargAiMentionSystemPrompt('a Swarg Social post/comment')
    );
    const replyText = (out?.reply || '').replace(/\*\*(.*?)\*\*/g, '$1').trim();
    if (!replyText) return;

    const post = await Post.findById(postId);
    if (!post) return;
    post.comments.push({ user: aiUser._id, text: replyText });
    await post.save();

    const notifyTargets = new Set([post.user.toString(), triggeringUser._id.toString()]);
    for (const targetId of notifyTargets) {
      if (targetId === aiUser._id.toString()) continue;
      const notif = new Notification({
        user: targetId,
        type: 'comment',
        from: aiUser._id,
        post: post._id,
        message: `Swarg AI replied: "${replyText.substring(0, 50)}${replyText.length > 50 ? '...' : ''}"`
      });
      await notif.save();
      io.to(targetId).emit('new notification', { notification: notif });
      sendPushToUser(targetId, {
        title: 'Swarg AI ✨',
        body: replyText.substring(0, 90),
        icon: aiUser.profilePic || '/icon-192.png',
        tag: `swarg-ai-post-${post._id}`
      });
    }
  } catch (err) {
    console.error('Swarg AI post/comment reply error:', err.message);
  }
}

async function triggerSwargAiPrivateChatReply({ chat, toUserId, senderId, senderName, userMessageId, plainContent }) {
  try {
    const aiUser = await ensureSwargAiAccount();
    if (!aiUser || String(senderId) === String(aiUser._id)) return;
    const isDirectToAi = String(toUserId) === String(aiUser._id);
    const isTagged = AI_MENTION_REGEX.test(plainContent || '');
    if (!isDirectToAi && !isTagged) return;

    const recipients = Array.from(new Set([String(senderId), String(toUserId)])).filter(id => id !== String(aiUser._id));
    // Emit live typing indicator to both participants
    recipients.forEach(uid => {
      io.to(uid).emit('typing', { from: aiUser._id, chatId: chat._id, name: 'Swarg AI' });
    });

    const quota = checkAiDailyQuota(String(senderId));
    let replyText = '';
    if (!quota.allowed) {
      replyText = `Aaj ki ${AI_DAILY_LIMIT} Swarg AI messages limit poori ho gayi hai. Kal phir try karein! ✨`;
    } else {
      const cleanPrompt = plainContent.replace(/@(ai|swargai)\b/gi, '').trim() || plainContent;
      const out = await callSwargGemini(
        [{ role: 'user', parts: [{ text: cleanPrompt }] }],
        buildSwargAiMentionSystemPrompt(isDirectToAi ? 'a direct chat with you' : 'a private chat')
      );
      replyText = (out?.reply || 'Main abhi reply nahi kar paya, thodi der me try karein.').replace(/\*\*(.*?)\*\*/g, '$1').trim();
    }

    const replyMeta = {
      messageId: String(userMessageId || ''),
      senderName: String(senderName || 'User').slice(0, 80),
      text: encryptMsgText(String(plainContent || '').slice(0, 300))
    };
    const aiMsg = new Message({
      chat: chat._id,
      sender: aiUser._id,
      content: encryptMsgText(replyText),
      media: [],
      readBy: [aiUser._id],
      replyTo: replyMeta
    });
    await aiMsg.save();
    chat.lastMessage = aiMsg._id;
    chat.updatedAt = Date.now();
    await chat.save();

    const aiPayload = {
      _id: aiMsg._id,
      chatId: chat._id,
      from: aiUser._id,
      fromName: aiUser.name,
      fromAvatar: aiUser.profilePic,
      fromVerified: true,
      fromOwner: false,
      fromBroadcast: false,
      isAiReply: true,
      content: replyText,
      media: [],
      replyTo: { ...replyMeta, text: String(plainContent || '').slice(0, 300) },
      createdAt: aiMsg.createdAt,
      status: 'sent',
      muted: false
    };

    recipients.forEach(uid => {
      io.to(uid).emit('stop typing', { from: aiUser._id, chatId: chat._id });
      io.to(uid).emit('private message', aiPayload);
    });
  } catch (err) {
    console.error('Swarg AI private chat reply error:', err.message);
  }
}

async function triggerSwargAiGroupChatReply({ group, senderId, senderName, userMessageId, plainContent }) {
  try {
    if (!AI_MENTION_REGEX.test(plainContent || '')) return;
    const aiUser = await ensureSwargAiAccount();
    if (!aiUser || String(senderId) === String(aiUser._id)) return;

    io.to(`group_${group._id}`).emit('typing', { from: aiUser._id, groupId: group._id, name: 'Swarg AI' });

    const quota = checkAiDailyQuota(String(senderId));
    let replyText = '';
    if (!quota.allowed) {
      replyText = `Aaj ki ${AI_DAILY_LIMIT} Swarg AI messages limit poori ho gayi hai. Kal phir try karein! ✨`;
    } else {
      const cleanPrompt = plainContent.replace(/@(ai|swargai)\b/gi, '').trim() || plainContent;
      const out = await callSwargGemini(
        [{ role: 'user', parts: [{ text: cleanPrompt }] }],
        buildSwargAiMentionSystemPrompt(`the group chat "${group.name}"`)
      );
      replyText = (out?.reply || 'Main abhi reply nahi kar paya, thodi der me try karein.').replace(/\*\*(.*?)\*\*/g, '$1').trim();
    }

    const replyMeta = {
      messageId: String(userMessageId || ''),
      senderName: String(senderName || 'User').slice(0, 80),
      text: encryptMsgText(String(plainContent || '').slice(0, 300))
    };
    const aiMsg = new Message({
      group: group._id,
      sender: aiUser._id,
      content: encryptMsgText(replyText),
      media: [],
      readBy: [aiUser._id],
      replyTo: replyMeta
    });
    await aiMsg.save();
    group.lastMessage = aiMsg._id;
    group.updatedAt = Date.now();
    await group.save();

    io.to(`group_${group._id}`).emit('stop typing', { from: aiUser._id, groupId: group._id });
    io.to(`group_${group._id}`).emit('group message', {
      _id: aiMsg._id,
      from: aiUser._id,
      fromName: aiUser.name,
      fromAvatar: aiUser.profilePic,
      fromVerified: true,
      fromOwner: false,
      isAiReply: true,
      content: replyText,
      media: [],
      replyTo: { ...replyMeta, text: String(plainContent || '').slice(0, 300) },
      createdAt: aiMsg.createdAt,
      groupId: group._id
    });
  } catch (err) {
    console.error('Swarg AI group chat reply error:', err.message);
  }
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: '6.1',
    pushEnabled,
    uptime: Math.floor(process.uptime()),
    dbState: mongoose.connection.readyState
  });
});

// ---- Web Push Notification Routes (100% Free W3C VAPID) ----
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY, enabled: pushEnabled });
});

app.post('/api/push/subscribe', authMiddleware, async (req, res) => {
  try {
    const sub = req.body?.subscription;
    if (!sub || !sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
      return res.status(400).json({ error: 'Invalid push subscription' });
    }
    const cleanSub = {
      endpoint: sub.endpoint,
      expirationTime: sub.expirationTime || null,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }
    };
    await User.collection.updateOne(
      { _id: req.user._id },
      { $pull: { pushSubscriptions: { endpoint: cleanSub.endpoint } } }
    );
    await User.collection.updateOne(
      { _id: req.user._id },
      { $push: { pushSubscriptions: cleanSub } }
    );
    res.json({ subscribed: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/push/status', authMiddleware, async (req, res) => {
  try {
    const rawUser = await User.collection.findOne({ _id: req.user._id }, { projection: { pushSubscriptions: 1 } });
    const count = Array.isArray(rawUser?.pushSubscriptions) ? rawUser.pushSubscriptions.length : 0;
    res.json({ pushEnabled, subscribedDevices: count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/push/test', authMiddleware, async (req, res) => {
  try {
    if (!pushEnabled) {
      return res.status(400).json({ error: 'VAPID keys not configured on server yet' });
    }
    const delaySec = Math.min(15, Math.max(0, parseInt(req.body?.delaySeconds || 0, 10) || 0));
    if (delaySec > 0) {
      const rawUser = await User.collection.findOne({ _id: req.user._id }, { projection: { pushSubscriptions: 1 } });
      const count = Array.isArray(rawUser?.pushSubscriptions) ? rawUser.pushSubscriptions.length : 0;
      if (!count) {
        return res.status(400).json({ error: 'Device not subscribed yet. Please tap Chrome Alerts again or refresh.' });
      }
      setTimeout(() => {
        sendPushToUser(req.user._id, {
          title: 'Swarg Social',
          body: `Background Push Test (${delaySec}s delay) — working even with Chrome closed!`,
          tag: 'swarg-test-delayed'
        }).catch(() => {});
      }, delaySec * 1000);
      return res.json({ scheduled: true, delaySeconds: delaySec, subscribedDevices: count });
    }
    const result = await sendPushToUser(req.user._id, {
      title: 'Swarg Social',
      body: 'Background Chrome push notifications are working!',
      tag: 'swarg-test'
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== Socket.io ==========
io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) return next(new Error('Authentication error'));
  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) return next(new Error('Authentication error'));
    socket.userId = decoded.id;
    next();
  });
});

io.on('connection', (socket) => {
  console.log('🔌 Socket connected:', socket.userId);
  socket.join(socket.userId);

  onlineUsers.set(socket.userId, socket.id);
  io.emit('user online', { userId: socket.userId });

  // Deliver pending incoming call if callee woke up from lock-screen notification
  const pending = pendingCalls.get(socket.userId.toString());
  if (pending && Date.now() - pending.createdAt < 60000) {
    socket.emit('call:offer', {
      from: pending.from,
      offer: pending.offer,
      callType: pending.callType,
      callerName: pending.callerName,
      callerAvatar: pending.callerAvatar
    });
    if (Array.isArray(pending.iceCandidates)) {
      pending.iceCandidates.forEach((candidate) => {
        socket.emit('call:ice', { from: pending.from, candidate });
      });
    }
  }

  socket.on('join group', (groupId) => socket.join(`group_${groupId}`));
  socket.on('leave group', (groupId) => socket.leave(`group_${groupId}`));

  socket.on('typing', (data) => {
    if (data?.to) {
      io.to(data.to.toString()).emit('typing', { from: socket.userId, name: data.name || '' });
    } else if (data?.groupId) {
      socket.to(`group_${data.groupId}`).emit('typing', { from: socket.userId, groupId: data.groupId, name: data.name || '' });
    }
  });

  socket.on('stop typing', (data) => {
    if (data?.to) {
      io.to(data.to.toString()).emit('stop typing', { from: socket.userId });
    } else if (data?.groupId) {
      socket.to(`group_${data.groupId}`).emit('stop typing', { from: socket.userId, groupId: data.groupId });
    }
  });

  socket.on('private message', async (data) => {
    try {
      const { to, content, media, replyTo } = data;
      if (!to || (!content && (!media || !media.length))) return;
      if (String(to) === 'deleted' || !mongoose.Types.ObjectId.isValid(to)) {
        socket.emit('message error', { error: "You can't message a Deleted Account." });
        return;
      }
      if (to.toString() !== socket.userId.toString()) {
        const recipientUser = await User.findById(to).select('isDeactivated').lean();
        if (!recipientUser || recipientUser.isDeactivated) {
          socket.emit('message error', { error: "You can't message a Deleted Account." });
          return;
        }
        const recPriv = await getUserPrivacy(to);
        const canMsg = await canViewPrivacy(socket.userId, to, recPriv.messages || 'everyone');
        if (!canMsg) {
          const msgTxt = recPriv.messages === 'nobody'
            ? 'This user does not accept messages.'
            : 'This user only allows messages from their contacts.';
          socket.emit('message error', { error: msgTxt });
          return;
        }
      }

      const processedMedia = [];
      if (media?.length) {
        for (const item of media) {
          if (item.url?.startsWith('data:image')) {
            const imgItem = await uploadChatImage(item.url);
            if (imgItem) processedMedia.push(imgItem);
          } else if (item.url?.startsWith('data:audio')) {
            const voiceItem = await uploadVoiceAudio(item.url);
            if (voiceItem) processedMedia.push(voiceItem);
          } else if (item.url) {
            processedMedia.push(item);
          }
        }
      }

      let chat = await Chat.findOne({ participants: { $all: [socket.userId, to] } });
      if (!chat) {
        chat = new Chat({ participants: [socket.userId, to] });
        await chat.save();
      }
      const cleanReply = replyTo && (replyTo.text || replyTo.senderName)
        ? {
            messageId: String(replyTo.messageId || '').slice(0, 64),
            senderName: String(replyTo.senderName || '').slice(0, 80),
            text: encryptMsgText(String(replyTo.text || '').slice(0, 300))
          }
        : undefined;
      const plainContent = content || '';
      const message = new Message({
        chat: chat._id,
        sender: socket.userId,
        content: encryptMsgText(plainContent),
        media: processedMedia,
        readBy: [socket.userId],
        ...(cleanReply ? { replyTo: cleanReply } : {})
      });
      await message.save();
      const chatExtra = await Chat.collection.findOne({ _id: chat._id }, { projection: { disappearing24h: 1 } });
      if (chatExtra?.disappearing24h) {
        await Message.collection.updateOne(
          { _id: message._id },
          { $set: { expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) } }
        );
      }
      chat.lastMessage = message._id;
      chat.updatedAt = Date.now();
      await chat.save();
      await Chat.collection.updateOne({ _id: chat._id }, { $pull: { deletedBy: { $in: [socket.userId, new mongoose.Types.ObjectId(to.toString())] } } });

      await message.populate('sender', 'name username profilePic verified ownerBadge isBroadcast');
      const payload = {
        _id: message._id,
        chatId: chat._id,
        from: socket.userId,
        fromName: message.sender.name,
        fromAvatar: message.sender.profilePic,
        fromVerified: message.sender.verified,
        fromOwner: message.sender.ownerBadge,
        fromBroadcast: message.sender.isBroadcast,
        content: plainContent,
        media: message.media,
        replyTo: cleanReply ? { ...cleanReply, text: decryptMsgText(cleanReply.text) } : undefined,
        createdAt: message.createdAt,
        status: 'sent'
      };
      let isMutedForRecipient = false;
      if (to.toString() !== socket.userId.toString()) {
        try {
          const recDoc = await User.collection.findOne(
            { _id: new mongoose.Types.ObjectId(to.toString()) },
            { projection: { mutedChatIds: 1 } }
          );
          isMutedForRecipient = Array.isArray(recDoc?.mutedChatIds) && recDoc.mutedChatIds.includes(chat._id.toString());
        } catch {}
      }
      payload.muted = isMutedForRecipient;
      io.to(to).emit('private message', payload);
      socket.emit('message sent', { _id: message._id, chatId: chat._id, createdAt: message.createdAt });

      if (to.toString() !== socket.userId.toString() && !isMutedForRecipient) {
        sendPushToUser(to, { title: message.sender.name, body: plainContent || (processedMedia[0]?.type === 'audio' ? '🎤 Voice message' : 'Sent a photo'), icon: message.sender.profilePic || '', tag: `swarg-pm-${socket.userId}` });
      }
      triggerSwargAiPrivateChatReply({
        chat,
        toUserId: to,
        senderId: socket.userId,
        senderName: message.sender.name,
        userMessageId: message._id,
        plainContent
      }).catch(() => {});
    } catch (err) {
      console.error('Socket private message error:', err);
    }
  });

  socket.on('group message', async (data) => {
    try {
      const { groupId, content, media, replyTo } = data;
      if (!groupId || (!content && (!media || !media.length))) return;
      const group = await Group.findById(groupId);
      if (!group || !group.members.some(m => m.toString() === socket.userId.toString())) return;

      const processedMedia = [];
      if (media?.length) {
        for (const item of media) {
          if (item.url?.startsWith('data:image')) {
            try {
              const upload = await cloudinary.uploader.upload(item.url, {
                folder: 'swarg_social/messages',
                timeout: 30000
              });
              processedMedia.push({ url: upload.secure_url, publicId: upload.public_id, type: 'image' });
            } catch (uploadErr) {
              console.error('Group media upload error:', uploadErr);
            }
          } else if (item.url?.startsWith('data:audio')) {
            const voiceItem = await uploadVoiceAudio(item.url);
            if (voiceItem) processedMedia.push(voiceItem);
          } else if (item.url) {
            processedMedia.push(item);
          }
        }
      }

      const cleanReply = replyTo && (replyTo.text || replyTo.senderName)
        ? {
            messageId: String(replyTo.messageId || '').slice(0, 64),
            senderName: String(replyTo.senderName || '').slice(0, 80),
            text: encryptMsgText(String(replyTo.text || '').slice(0, 300))
          }
        : undefined;
      const plainContent = content || '';
      const message = new Message({
        group: groupId,
        sender: socket.userId,
        content: encryptMsgText(plainContent),
        media: processedMedia,
        readBy: [socket.userId],
        ...(cleanReply ? { replyTo: cleanReply } : {})
      });
      await message.save();
      group.lastMessage = message._id;
      group.updatedAt = Date.now();
      await group.save();

      await message.populate('sender', 'name username profilePic verified ownerBadge');
      socket.to(`group_${groupId}`).emit('group message', {
        _id: message._id,
        from: socket.userId,
        fromName: message.sender.name,
        fromAvatar: message.sender.profilePic,
        fromVerified: message.sender.verified,
        fromOwner: message.sender.ownerBadge,
        content: plainContent,
        media: message.media,
        replyTo: cleanReply ? { ...cleanReply, text: decryptMsgText(cleanReply.text) } : undefined,
        createdAt: message.createdAt,
        groupId
      });
      socket.emit('message sent', { _id: message._id, groupId, createdAt: message.createdAt });
      triggerSwargAiGroupChatReply({
        group,
        senderId: socket.userId,
        senderName: message.sender.name,
        userMessageId: message._id,
        plainContent
      }).catch(() => {});

      const otherMembers = group.members.filter(m => m.toString() !== socket.userId.toString());
      if (otherMembers.length) {
        const notifs = otherMembers.map(memberId => ({
          user: memberId,
          type: 'group_message',
          from: socket.userId,
          group: groupId,
          message: `New message in ${group.name} from ${message.sender.name}`
        }));
        const inserted = await Notification.insertMany(notifs);
        inserted.forEach(n => {
          io.to(n.user.toString()).emit('new notification', { notification: n });
          sendPushToUser(n.user, { title: group.name, body: `${message.sender.name}: ${plainContent || '📷 Photo'}`, tag: `swarg-gm-${groupId}` });
        });
      }
    } catch (err) {
      console.error('Socket group message error:', err);
    }
  });

  // ---- WebRTC Audio/Video Call Signaling (with Privacy + Lock-Screen Pending Queue) ----
  function callPairKey(a, b) {
    return [String(a), String(b)].sort().join(':');
  }
  function clearCallTimeout(calleeId) {
    const t = callTimeoutTimers.get(String(calleeId));
    if (t) { clearTimeout(t); callTimeoutTimers.delete(String(calleeId)); }
  }
  async function finalizeCallLog(userA, userB, finalStatus, notifyMissedCallerName = null, missedCalleeId = null, callType = 'audio') {
    const key = callPairKey(userA, userB);
    const rec = activeCallRecords.get(key);
    activeCallRecords.delete(key);
    if (!rec || !rec.logId) return;
    try {
      const now = new Date();
      let status = finalStatus;
      let durationSec = 0;
      let seenByCallee = true;
      if (rec.answeredAt) {
        status = 'answered';
        durationSec = Math.max(1, Math.round((now.getTime() - rec.answeredAt) / 1000));
        seenByCallee = true;
      } else if (finalStatus === 'missed' || finalStatus === 'no_answer') {
        seenByCallee = false;
      }
      await CallLog.findByIdAndUpdate(rec.logId, {
        $set: { status, endedAt: now, durationSec, seenByCallee }
      });
      if (!rec.answeredAt && (finalStatus === 'missed' || finalStatus === 'no_answer') && missedCalleeId) {
        const label = (callType === 'video') ? 'video call' : 'voice call';
        sendPushToUser(String(missedCalleeId), {
          title: `Missed ${label}`,
          body: `${notifyMissedCallerName || rec.callerName || 'Someone'} tried calling you`,
          tag: `swarg-missed-${rec.logId}`,
          url: '/?open=calls'
        });
      }
    } catch (e) {
      console.warn('CallLog finalize note:', e.message);
    }
  }

  socket.on('call:offer', async (data) => {
    if (!data?.to || !data?.offer) return;
    const callerId = socket.userId.toString();
    const calleeId = data.to.toString();
    const callType = data.callType === 'video' ? 'video' : 'audio';
    const callerName = data.callerName || 'Swarg User';

    try {
      const calleePrivacy = await getUserPrivacy(calleeId);
      const allowed = await canViewPrivacy(callerId, calleeId, calleePrivacy.calls);
      if (!allowed) {
        socket.emit('call:end', { from: calleeId, reason: 'privacy_blocked' });
        return;
      }
    } catch {}

    const createdAt = Date.now();
    let logId = null;
    try {
      const logDoc = await CallLog.create({
        caller: callerId,
        callee: calleeId,
        callType,
        status: 'ringing',
        startedAt: new Date(createdAt),
        seenByCallee: false
      });
      logId = logDoc._id.toString();
    } catch {}

    const key = callPairKey(callerId, calleeId);
    activeCallRecords.set(key, { logId, callerId, calleeId, callType, answeredAt: null, callerName });

    const callRecord = {
      from: callerId,
      offer: data.offer,
      callType,
      callerName,
      callerAvatar: data.callerAvatar || '',
      createdAt,
      logId,
      iceCandidates: []
    };
    pendingCalls.set(calleeId, callRecord);
    clearCallTimeout(calleeId);

    // 35-second WhatsApp-style auto timeout -> No Answer / Missed Call
    const timeoutId = setTimeout(async () => {
      const cur = pendingCalls.get(calleeId);
      if (!cur || cur.createdAt !== createdAt) return;
      pendingCalls.delete(calleeId);
      stopCallRingingPush(calleeId);
      callTimeoutTimers.delete(calleeId);
      sendFcmToUser(calleeId, { type: 'call_ended' }).catch(() => {});
      await finalizeCallLog(callerId, calleeId, 'no_answer', callerName, calleeId, callType);
      io.to(callerId).emit('call:end', { from: calleeId, reason: 'no_answer' });
      io.to(calleeId).emit('call:end', { from: callerId, reason: 'missed' });
    }, 35000);
    callTimeoutTimers.set(calleeId, timeoutId);

    io.to(calleeId).emit('call:offer', {
      from: callerId,
      offer: data.offer,
      callType,
      callerName,
      callerAvatar: callRecord.callerAvatar
    });
    const callPushPayload = {
      title: callerName,
      body: callType === 'video' ? '📹 Incoming Video Call — Tap to Answer' : '📞 Incoming Voice Call — Tap to Answer',
      icon: callRecord.callerAvatar || '',
      tag: `swarg-call-${callerId}`,
      url: `/?incoming_call=${callerId}`,
      requireInteraction: true,
      renotify: true,
      isCall: true,
      urgency: 'high',
      ttl: 35
    };
    stopCallRingingPush(calleeId);
    sendPushToUser(calleeId, callPushPayload);
    sendFcmToUser(calleeId, {
      type: 'incoming_call',
      callerName,
      callType,
      callId: callerId
    }).catch(() => {});

    let pulseCount = 0;
    const iv = setInterval(() => {
      pulseCount += 1;
      const cur = pendingCalls.get(calleeId);
      if (!cur || cur.createdAt !== createdAt || pulseCount >= 7) {
        stopCallRingingPush(calleeId);
        return;
      }
      sendPushToUser(calleeId, callPushPayload);
    }, 4500);
    callPushIntervals.set(calleeId, iv);
  });

  socket.on('call:answer', async (data) => {
    if (!data?.to || !data?.answer) return;
    const me = socket.userId.toString();
    const callerId = data.to.toString();
    clearCallTimeout(me);
    stopCallRingingPush(me);
    pendingCalls.delete(me);
    sendFcmToUser(me, { type: 'call_ended' }).catch(() => {});
    const key = callPairKey(me, callerId);
    const rec = activeCallRecords.get(key);
    if (rec) {
      rec.answeredAt = Date.now();
      if (rec.logId) {
        CallLog.findByIdAndUpdate(rec.logId, {
          $set: { status: 'answered', answeredAt: new Date(rec.answeredAt), seenByCallee: true }
        }).catch(() => {});
      }
    }
    io.to(callerId).emit('call:answer', { from: me, answer: data.answer });
  });

  socket.on('call:ice', (data) => {
    if (!data?.to || !data?.candidate) return;
    const targetId = data.to.toString();
    const pend = pendingCalls.get(targetId);
    if (pend && pend.from === socket.userId.toString() && pend.iceCandidates.length < 30) {
      pend.iceCandidates.push(data.candidate);
    }
    io.to(targetId).emit('call:ice', { from: socket.userId, candidate: data.candidate });
  });

  socket.on('call:end', async (data) => {
    if (!data?.to) return;
    const me = socket.userId.toString();
    const targetId = data.to.toString();
    const reason = data.reason || 'ended';
    clearCallTimeout(targetId);
    clearCallTimeout(me);
    stopCallRingingPush(targetId);
    stopCallRingingPush(me);
    const wasPendingOnTarget = pendingCalls.get(targetId);
    const wasPendingOnMe = pendingCalls.get(me);
    pendingCalls.delete(targetId);
    pendingCalls.delete(me);
    sendFcmToUser(targetId, { type: 'call_ended' }).catch(() => {});
    sendFcmToUser(me, { type: 'call_ended' }).catch(() => {});

    let finalStatus = 'ended';
    let missedCallee = null;
    let callType = 'audio';
    if (reason === 'declined') {
      finalStatus = 'declined';
    } else if (reason === 'busy') {
      finalStatus = 'busy';
    } else if (reason === 'no_answer') {
      finalStatus = 'no_answer';
      missedCallee = targetId;
    } else if (wasPendingOnTarget && wasPendingOnTarget.from === me) {
      // Caller hung up before callee answered -> missed call for callee
      finalStatus = 'missed';
      missedCallee = targetId;
      callType = wasPendingOnTarget.callType || 'audio';
    } else if (wasPendingOnMe && wasPendingOnMe.from === targetId) {
      finalStatus = 'declined';
      callType = wasPendingOnMe.callType || 'audio';
    }
    await finalizeCallLog(me, targetId, finalStatus, wasPendingOnTarget?.callerName, missedCallee, callType);
    io.to(targetId).emit('call:end', { from: me, reason });
  });

  socket.on('disconnect', () => {
    console.log('🔌 Socket disconnected:', socket.userId);
    onlineUsers.delete(socket.userId);
    for (const [calleeId, pend] of pendingCalls.entries()) {
      if (pend.from === socket.userId.toString()) {
        pendingCalls.delete(calleeId);
        io.to(calleeId).emit('call:end', { from: socket.userId, reason: 'caller_disconnected' });
      }
    }
    io.emit('user offline', { userId: socket.userId });
  });
});

// ========== API Routes ==========


// ---- Official Android APK Download Info (Public, cached 10 min) ----
let cachedApkInfo = { ts: 0, url: 'https://github.com/amarkumarswarg-design/SwargSocial-Android/releases/latest', version: 'Latest' };
app.get('/api/app/download-info', async (req, res) => {
  try {
    if (Date.now() - cachedApkInfo.ts > 600000) {
      const ghRes = await fetch('https://api.github.com/repos/amarkumarswarg-design/SwargSocial-Android/releases/latest', {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'SwargSocial-Server' }
      });
      if (ghRes.ok) {
        const rel = await ghRes.json();
        const apkAsset = (rel.assets || []).find(a => (a.name || '').endsWith('.apk'));
        cachedApkInfo = {
          ts: Date.now(),
          url: apkAsset?.browser_download_url || rel.html_url || cachedApkInfo.url,
          version: rel.tag_name || 'Latest'
        };
      }
    }
  } catch {}
  res.json({ url: cachedApkInfo.url, version: cachedApkInfo.version });
});

// ---- Save Native Android FCM Token ----
app.post('/api/push/fcm-token', authMiddleware, async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token || token.length < 20) return res.status(400).json({ error: 'Invalid FCM token' });
    await mongoose.connection.collection('users').updateOne(
      { _id: req.user._id },
      { $addToSet: { fcmTokens: token } }
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save FCM token' });
  }
});


// ---- Auto-detect Account Country, Sub-Region & VPN/Proxy (Instagram/X-style) ----
const _ipGeoCache = new Map();
const REGION_BY_CC = {
  IN:'South Asia', PK:'South Asia', BD:'South Asia', NP:'South Asia', LK:'South Asia', BT:'South Asia', MV:'South Asia', AF:'South Asia',
  CN:'East Asia', JP:'East Asia', KR:'East Asia', TW:'East Asia', HK:'East Asia', MO:'East Asia', MN:'East Asia',
  SG:'Southeast Asia', MY:'Southeast Asia', ID:'Southeast Asia', TH:'Southeast Asia', VN:'Southeast Asia', PH:'Southeast Asia', MM:'Southeast Asia', KH:'Southeast Asia', LA:'Southeast Asia', BN:'Southeast Asia',
  AE:'Middle East', SA:'Middle East', QA:'Middle East', KW:'Middle East', OM:'Middle East', BH:'Middle East', IL:'Middle East', JO:'Middle East', LB:'Middle East', IQ:'Middle East', IR:'Middle East', TR:'Middle East',
  US:'North America', CA:'North America', MX:'North America',
  BR:'South America', AR:'South America', CL:'South America', CO:'South America', PE:'South America', VE:'South America',
  AU:'Oceania', NZ:'Oceania',
  GB:'Europe', DE:'Europe', FR:'Europe', IT:'Europe', ES:'Europe', NL:'Europe', SE:'Europe', NO:'Europe', CH:'Europe', PL:'Europe', PT:'Europe', IE:'Europe', BE:'Europe', AT:'Europe', DK:'Europe', FI:'Europe', RU:'Europe', UA:'Europe',
  NG:'Africa', ZA:'Africa', EG:'Africa', KE:'Africa', GH:'Africa', MA:'Africa', ET:'Africa'
};

function countryCodeToName(code) {
  try {
    const c = String(code || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c) || c === 'XX' || c === 'T1') return '';
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    return dn.of(c) || '';
  } catch { return ''; }
}

function mapRegion(cc, fallbackContinent) {
  const c = String(cc || '').trim().toUpperCase();
  if (REGION_BY_CC[c]) return REGION_BY_CC[c];
  return String(fallbackContinent || '').trim();
}

async function detectRequestGeo(req) {
  const empty = { country: '', region: '', vpn: false };
  try {
    const fwd = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().replace(/^::ffff:/, '');
    const hdrCode = String(req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'] || '').trim().toUpperCase();

    if (fwd && fwd !== '127.0.0.1' && fwd !== '::1' && !fwd.startsWith('10.') && !fwd.startsWith('192.168.')) {
      if (_ipGeoCache.has(fwd)) return _ipGeoCache.get(fwd);

      // 1. Primary: ip-api.com (accurate country + continent + proxy/hosting VPN flags)
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 3000);
        const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(fwd)}?fields=status,country,countryCode,continent,proxy,hosting`, { signal: ctrl.signal });
        clearTimeout(t);
        if (r.ok) {
          const j = await r.json();
          if (j && j.status === 'success' && j.country) {
            const out = {
              country: String(j.country).trim(),
              region: mapRegion(j.countryCode, j.continent),
              vpn: Boolean(j.proxy || j.hosting)
            };
            if (_ipGeoCache.size > 500) _ipGeoCache.clear();
            _ipGeoCache.set(fwd, out);
            return out;
          }
        }
      } catch {}

      // 2. Fallback: ipwho.is
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 3000);
        const r = await fetch(`https://ipwho.is/${encodeURIComponent(fwd)}`, { signal: ctrl.signal });
        clearTimeout(t);
        if (r.ok) {
          const j = await r.json();
          if (j && j.success !== false && j.country) {
            const out = {
              country: String(j.country).trim(),
              region: mapRegion(j.country_code, j.continent),
              vpn: Boolean(j.security?.vpn || j.security?.proxy || j.security?.tor)
            };
            if (_ipGeoCache.size > 500) _ipGeoCache.clear();
            _ipGeoCache.set(fwd, out);
            return out;
          }
        }
      } catch {}
    }

    const fromHdr = countryCodeToName(hdrCode);
    if (fromHdr) return { country: fromHdr, region: mapRegion(hdrCode, ''), vpn: false };
  } catch {}
  return empty;
}

async function detectRequestCountry(req) {
  const g = await detectRequestGeo(req);
  return g.country;
}

async function verifyGoogleCredential(googleIdToken, fbIdToken) {
  if (googleIdToken) {
    const tRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(googleIdToken)}`);
    if (!tRes.ok) throw new Error('Invalid Google sign-in token. Please try again.');
    const info = await tRes.json();
    if (info.aud !== SWARG_GOOGLE_WEB_CLIENT_ID) throw new Error('Google token audience mismatch.');
    return {
      googleUid: String(info.sub || '').trim(),
      email: String(info.email || '').trim().toLowerCase(),
      displayName: String(info.name || '').trim(),
      photoUrl: String(info.picture || '').trim()
    };
  }
  if (!firebaseReady || !firebaseAdmin) {
    throw new Error('Google Sign-In is being configured on server.');
  }
  const decoded = await firebaseAdmin.auth().verifyIdToken(fbIdToken);
  return {
    googleUid: String(decoded.uid || '').trim(),
    email: String(decoded.email || '').trim().toLowerCase(),
    displayName: String(decoded.name || '').trim(),
    photoUrl: String(decoded.picture || '').trim()
  };
}

// ---- Continue with Google (Native Google ID Token + Firebase ID Token + Username Picker) ----
const SWARG_GOOGLE_WEB_CLIENT_ID = '435874105859-jv5hk1phl0s0d6qgoi78v4aviq1u58e6.apps.googleusercontent.com';
app.post('/api/auth/google', async (req, res) => {
  try {
    const googleIdToken = String(req.body?.googleIdToken || '').trim();
    const fbIdToken = String(req.body?.idToken || '').trim();
    if (!googleIdToken && !fbIdToken) {
      return res.status(400).json({ error: 'Missing Google ID token' });
    }

    let googleUid = '';
    let email = '';
    let displayName = '';
    let photoUrl = '';

    if (googleIdToken) {
      const tRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(googleIdToken)}`);
      if (!tRes.ok) {
        return res.status(401).json({ error: 'Invalid Google sign-in token. Please try again.' });
      }
      const info = await tRes.json();
      if (info.aud !== SWARG_GOOGLE_WEB_CLIENT_ID) {
        return res.status(401).json({ error: 'Google token audience mismatch.' });
      }
      googleUid = String(info.sub || '').trim();
      email = String(info.email || '').trim().toLowerCase();
      displayName = String(info.name || (email ? email.split('@')[0] : 'Swarg User')).trim();
      photoUrl = String(info.picture || '').trim();
    } else {
      if (!firebaseReady || !firebaseAdmin) {
        return res.status(503).json({ error: 'Google Sign-In is being configured on server (FIREBASE_SERVICE_ACCOUNT missing).' });
      }
      const decoded = await firebaseAdmin.auth().verifyIdToken(fbIdToken);
      googleUid = decoded.uid;
      email = (decoded.email || '').trim().toLowerCase();
      displayName = (decoded.name || (email ? email.split('@')[0] : 'Swarg User')).trim();
      photoUrl = decoded.picture || '';
    }
    if (!googleUid) return res.status(401).json({ error: 'Invalid Google account data.' });

    const detectedGeo = await detectRequestGeo(req);
    const detectedCountry = detectedGeo.country;
    let user = await User.findOne({ $or: [{ googleUid }, ...(email ? [{ email }] : [])] });

    if (!user) {
      const requestedUsername = String(req.body?.username || '').trim().toLowerCase().replace(/^@+/, '');
      const requestedName = String(req.body?.name || '').trim();

      // If user hasn't picked their @username yet, send a clean suggestion and ask them to pick one!
      if (!requestedUsername) {
        let baseUser = (email ? email.split('@')[0] : displayName).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16) || 'user';
        if (baseUser.length < 3) baseUser = `${baseUser}123`;
        let suggested = baseUser;
        let tries = 0;
        while (await User.findOne({ username: suggested }).lean()) {
          tries += 1;
          suggested = `${baseUser.slice(0, 14)}${Math.floor(100 + Math.random() * 900)}`;
          if (tries > 10) { suggested = `u${Date.now().toString(36)}`; break; }
        }
        return res.json({
          needsUsername: true,
          suggestedUsername: suggested,
          name: displayName,
          email,
          photoUrl
        });
      }

      if (!/^[a-z0-9_]{3,20}$/.test(requestedUsername)) {
        return res.status(400).json({ error: 'Username must be 3-20 characters (letters, numbers, underscore only).' });
      }
      const taken = await User.findOne({ username: requestedUsername }).lean();
      if (taken) {
        return res.status(400).json({ error: `@${requestedUsername} is already taken. Try another username.` });
      }

      const ssn = await generateSSN();
      user = new User({
        name: requestedName || displayName,
        username: requestedUsername,
        password: crypto.randomBytes(24).toString('hex'),
        ssn,
        email: email || undefined,
        googleUid,
        profilePic: photoUrl,
        accountCountry: detectedCountry || '',
        accountRegion: detectedGeo.region || '',
        accountVpn: Boolean(detectedGeo.vpn),
        verified: false,
        ownerBadge: false,
        bio: '', work: '', education: '', location: '', relationship: '',
        privacy: { bio: 'public', work: 'public', education: 'public', location: 'public', relationship: 'public' }
      });
      await user.save();
    } else {
      let dirty = false;
      if (!user.googleUid) { user.googleUid = googleUid; dirty = true; }
      if (email && !user.email) { user.email = email; dirty = true; }
      if (!user.profilePic && photoUrl) { user.profilePic = photoUrl; dirty = true; }
      if (!user.accountCountry && detectedCountry) { user.accountCountry = detectedCountry; dirty = true; }
      if (!user.accountRegion && detectedGeo.region) { user.accountRegion = detectedGeo.region; dirty = true; }
      if (!isOwnerUser(user) && detectedGeo.vpn && !user.accountVpn) { user.accountVpn = true; dirty = true; }
      if (dirty) await user.save();
    }

    const token = generateToken(user);
    const safeUser = user.toObject();
    delete safeUser.password;
    res.json({ token, user: safeUser });
  } catch (err) {
    console.error('Google auth error:', err.message);
    res.status(401).json({ error: 'Google sign-in failed. Please try again.' });
  }
});

// ---- Link Google Account for Existing Logged-in Users ----
app.post('/api/auth/google/link', authMiddleware, async (req, res) => {
  try {
    const googleIdToken = String(req.body?.googleIdToken || '').trim();
    const fbIdToken = String(req.body?.idToken || '').trim();
    if (!googleIdToken && !fbIdToken) {
      return res.status(400).json({ error: 'Missing Google token' });
    }
    const g = await verifyGoogleCredential(googleIdToken, fbIdToken);
    if (!g.googleUid) return res.status(401).json({ error: 'Invalid Google account data.' });

    const conflict = await User.findOne({
      _id: { $ne: req.user._id },
      $or: [{ googleUid: g.googleUid }, ...(g.email ? [{ email: g.email }] : [])]
    }).lean();
    if (conflict) {
      return res.status(400).json({ error: 'This Google account is already linked to another Swarg Social account.' });
    }

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    user.googleUid = g.googleUid;
    if (g.email) user.email = g.email;
    await user.save();

    const safeUser = user.toObject();
    delete safeUser.password;
    res.json({ success: true, user: safeUser });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not link Google account' });
  }
});

// ---- Location Privacy Preference (Country vs Region) + Owner / Granted Custom Location ----
app.put('/api/users/me/location-pref', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (req.body?.locationDisplayMode === 'country' || req.body?.locationDisplayMode === 'region') {
      user.locationDisplayMode = req.body.locationDisplayMode;
    }

    const canCustom = isOwnerUser(user) || Boolean(user.canCustomLocation);
    if (canCustom) {
      if (typeof req.body?.customLocationOverride === 'string') {
        user.customLocationOverride = req.body.customLocationOverride.trim().slice(0, 60);
        user.accountVpn = false;
      }
      if (typeof req.body?.customRegionOverride === 'string') {
        user.customRegionOverride = req.body.customRegionOverride.trim().slice(0, 60);
        user.accountVpn = false;
      }
    }

    await user.save();
    const safeUser = user.toObject();
    delete safeUser.password;
    res.json({ success: true, user: safeUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Owner-only: Grant or Revoke Custom Location Privilege for any user ----
app.put('/api/owner/users/:userId/custom-location', authMiddleware, async (req, res) => {
  try {
    if (!isOwnerUser(req.user)) return res.status(403).json({ error: 'Owner access required' });
    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    target.canCustomLocation = Boolean(req.body?.enabled);
    if (!target.canCustomLocation) {
      target.customLocationOverride = '';
      target.customRegionOverride = '';
    }
    await target.save();
    res.json({ success: true, canCustomLocation: target.canCustomLocation });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Auth ----
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, username, password, profilePic } = req.body;
    if (!name || !username || !password) {
      return res.status(400).json({ error: 'Name, username, and password are required' });
    }
    const cleanUsername = username.trim().toLowerCase();
    if (await User.findOne({ username: cleanUsername }).lean()) {
      return res.status(400).json({ error: 'Username already taken' });
    }

    const ssn = await generateSSN();
    const regGeo = await detectRequestGeo(req);
    const regCountry = regGeo.country;
    let profilePicUrl = '', profilePicPublicId = '';

    if (profilePic?.startsWith('data:image')) {
      try {
        const upload = await cloudinary.uploader.upload(profilePic, {
          folder: 'swarg_social/profiles',
          transformation: { width: 500, height: 500, crop: 'limit', quality: 'auto' }
        });
        profilePicUrl = upload.secure_url;
        profilePicPublicId = upload.public_id;
      } catch (uploadErr) {
        console.error('Cloudinary upload error:', uploadErr);
      }
    }

    const user = new User({
      name: name.trim(),
      username: cleanUsername,
      password,
      ssn,
      accountCountry: regCountry || '',
      accountRegion: regGeo.region || '',
      accountVpn: Boolean(regGeo.vpn),
      profilePic: profilePicUrl,
      profilePicPublicId,
      verified: false,
      ownerBadge: false,
      bio: '',
      work: '',
      education: '',
      location: '',
      relationship: '',
      privacy: {
        bio: 'public',
        work: 'public',
        education: 'public',
        location: 'public',
        relationship: 'public'
      }
    });
    await user.save();

    let broadcastAccount = await User.findOne({ username: 'swarg' });
    if (!broadcastAccount) {
      broadcastAccount = new User({
        name: 'Swarg Social',
        username: 'swarg',
        password: crypto.randomBytes(16).toString('hex'),
        ssn: '+1(212)908-9999',
        verified: true,
        isBroadcast: true,
        ownerBadge: false
      });
      await broadcastAccount.save();
    }
    const welcomeNotif = new Notification({
      user: user._id,
      type: 'system',
      from: broadcastAccount._id,
      message: 'Welcome to Swarg Social!'
    });
    await welcomeNotif.save();
    io.to(user._id.toString()).emit('new notification', { notification: welcomeNotif });

    res.status(201).json({ user: { ...user.toObject(), password: undefined }, token: generateToken(user) });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Please enter username/SSN and password' });
    }
    const cleanId = identifier.trim();
    const user = await User.findOne({
      $or: [{ username: cleanId.toLowerCase() }, { ssn: cleanId }]
    });
    if (!user || !(await user.comparePassword(password))) {
      return res.status(400).json({ error: 'Invalid username/SSN or password' });
    }
    const rawExtra = await User.collection.findOne(
      { _id: user._id },
      { projection: { coverBanner: 1, isPrivate: 1, suspended: 1 } }
    );
    if (rawExtra?.suspended && !isOwnerUser(user)) {
      return res.status(403).json({ error: 'Your account has been suspended by Swarg Admin.' });
    }
    let restoredFromDeletion = false;
    if (user.isDeactivated) {
      if (user.deleteScheduledFor && new Date(user.deleteScheduledFor) <= new Date()) {
        await cascadeDeleteUser(user._id);
        return res.status(410).json({ error: 'This account was permanently deleted after 30 days.' });
      }
      user.isDeactivated = false;
      user.pendingDeletionAt = null;
      user.deleteScheduledFor = null;
      await user.save();
      restoredFromDeletion = true;
    }
    res.json({
      user: {
        ...user.toObject(),
        password: undefined,
        coverBanner: rawExtra?.coverBanner || '',
        isPrivate: !!rawExtra?.isPrivate
      },
      token: generateToken(user)
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Secret AI Testing Sandbox Login (No public button; controlled by @amar Owner Panel)
app.post('/api/auth/ai-test', async (req, res) => {
  try {
    const enabled = await getAiTestEnabled();
    if (!enabled) {
      return res.status(403).json({ error: 'AI Testing mode is currently disabled by owner' });
    }
    const key = (req.body?.key || '').trim();
    if (!key || key !== AI_TEST_KEY) {
      return res.status(403).json({ error: 'Invalid AI test key' });
    }
    let tester = await User.findOne({ username: 'ai_tester' });
    if (!tester) {
      const ssn = await generateSSN();
      tester = new User({
        name: 'AI QA Tester',
        username: 'ai_tester',
        password: crypto.randomBytes(16).toString('hex'),
        ssn,
        bio: 'Official automated QA sandbox account for Swarg Social.',
        verified: false,
        ownerBadge: false
      });
      await tester.save();
    }
    res.json({
      user: { ...tester.toObject(), password: undefined, isAiTester: true },
      token: generateToken(tester)
    });
  } catch (err) {
    console.error('AI test auth error:', err);
    res.status(500).json({ error: 'AI test login failed' });
  }
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  if (!req.user.accountCountry || !req.user.accountRegion) {
    detectRequestGeo(req).then(g => {
      if (!g.country) return;
      const upd = {};
      if (!req.user.accountCountry) upd.accountCountry = g.country;
      if (!req.user.accountRegion && g.region) upd.accountRegion = g.region;
      if (!isOwnerUser(req.user) && g.vpn) upd.accountVpn = true;
      if (Object.keys(upd).length) User.updateOne({ _id: req.user._id }, { $set: upd }).catch(() => {});
    }).catch(() => {});
  }
  try {
    const rawExtra = await User.collection.findOne(
      { _id: req.user._id },
      { projection: { coverBanner: 1, isPrivate: 1, privacySettings: 1 } }
    );
    res.json({
      ...req.user.toObject(),
      coverBanner: rawExtra?.coverBanner || '',
      privacySettings: normalizePrivacy(rawExtra?.privacySettings),
      isPrivate: !!rawExtra?.isPrivate
    });
  } catch {
    res.json(req.user);
  }
});

// ---- Owner Pro Admin Routes (Strictly locked to @amar) ----
app.get('/api/admin/overview', authMiddleware, ownerMiddleware, async (req, res) => {
  try {
    const [totalUsers, totalPosts, totalMessages, totalStories, aiTestEnabled, users, rawUsersExtra, recentPosts] = await Promise.all([
      User.countDocuments(),
      Post.countDocuments(),
      Message.countDocuments(),
      Story.countDocuments({ expiresAt: { $gt: new Date() } }),
      getAiTestEnabled(),
      User.find()
        .select('name username profilePic ssn verified ownerBadge createdAt')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      User.collection.find({ suspended: true }, { projection: { _id: 1 } }).toArray(),
      Post.find().sort({ createdAt: -1 }).limit(40).populate('user', 'name username').lean()
    ]);

    const suspendedSet = new Set(rawUsersExtra.map(u => u._id.toString()));
    users.forEach(u => { u.suspended = suspendedSet.has(u._id.toString()); });

    await attachPostExtras(recentPosts);
    const topPosts = recentPosts
      .filter(p => p.user)
      .map(p => ({
        _id: p._id,
        author: p.user.name,
        username: p.user.username,
        preview: (p.content || 'Media post').slice(0, 60),
        engagement: (p.likes?.length || 0) + (p.comments?.length || 0) + (p.reactions?.length || 0)
      }))
      .sort((a, b) => b.engagement - a.engagement)
      .slice(0, 5);

    res.json({
      stats: {
        totalUsers,
        totalPosts,
        totalMessages,
        totalStories,
        onlineCount: onlineUsers.size
      },
      aiTestEnabled,
      aiTestUrl: `${req.protocol}://${req.get('host')}/?ai_test=${AI_TEST_KEY}`,
      users,
      topPosts
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:userId/suspend', authMiddleware, ownerMiddleware, async (req, res) => {
  try {
    if (req.params.userId === req.user._id.toString()) {
      return res.status(400).json({ error: 'Cannot suspend owner account' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }
    const uid = new mongoose.Types.ObjectId(req.params.userId);
    const suspended = !!req.body?.suspended;
    await User.collection.updateOne({ _id: uid }, { $set: { suspended } });
    res.json({ userId: req.params.userId, suspended });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/ai-test-toggle', authMiddleware, ownerMiddleware, async (req, res) => {
  try {
    const enabled = await setAiTestEnabled(!!req.body.enabled);
    res.json({ aiTestEnabled: enabled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:userId/verify', authMiddleware, ownerMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    user.verified = req.body.verified !== undefined ? !!req.body.verified : !user.verified;
    await user.save();
    res.json({ userId: user._id, verified: user.verified });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:userId/delete', authMiddleware, ownerMiddleware, async (req, res) => {
  try {
    if (req.params.userId === req.user._id.toString()) {
      return res.status(400).json({ error: 'Use Edit Profile to delete your own owner account' });
    }
    const deleted = await cascadeDeleteUser(req.params.userId);
    if (!deleted) return res.status(404).json({ error: 'User not found' });
    res.json({ message: 'User account permanently deleted by Owner' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Users (Specific static routes BEFORE :identifier!) ----
app.get('/api/users/online', authMiddleware, async (req, res) => {
  try {
    res.json({ onlineIds: Array.from(onlineUsers.keys()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/me/profile-views', authMiddleware, async (req, res) => {
  try {
    const rawUser = await User.collection.findOne({ _id: req.user._id }, { projection: { profileViews: 1 } });
    const views = rawUser?.profileViews || [];
    if (!views.length) return res.json([]);
    const viewerIds = views.map(v => v.viewer).filter(Boolean);
    const viewers = await User.find({ _id: { $in: viewerIds } })
      .select('name username profilePic verified ownerBadge')
      .lean();
    const viewerMap = new Map(viewers.map(v => [v._id.toString(), v]));
    const populated = views
      .map(v => ({ viewer: viewerMap.get(v.viewer?.toString()), viewedAt: v.viewedAt }))
      .filter(v => v.viewer)
      .sort((a, b) => new Date(b.viewedAt) - new Date(a.viewedAt));
    res.json(populated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/all', authMiddleware, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 20;
    const [users, following] = await Promise.all([
      User.find({ _id: { $ne: req.user._id } })
        .select('name username profilePic ssn verified ownerBadge')
        .skip((page - 1) * limit)
        .limit(limit)
        .sort({ createdAt: -1 })
        .lean(),
      Follow.find({ follower: req.user._id }).distinct('following')
    ]);
    const followingSet = new Set(following.map(id => id.toString()));
    res.json(users.map(u => ({ ...u, isFollowing: followingSet.has(u._id.toString()) })));
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/calls/history', authMiddleware, async (req, res) => {
  try {
    const me = req.user._id;
    const logs = await CallLog.find({ $or: [{ caller: me }, { callee: me }] })
      .sort({ startedAt: -1 })
      .limit(60)
      .populate('caller', 'name username profilePic verified ownerBadge ssn')
      .populate('callee', 'name username profilePic verified ownerBadge ssn')
      .lean();

    const items = logs
      .filter(l => l.caller && l.callee)
      .map(l => {
        const isOutgoing = String(l.caller._id) === String(me);
        const peer = isOutgoing ? l.callee : l.caller;
        return {
          _id: l._id,
          direction: isOutgoing ? 'outgoing' : 'incoming',
          callType: l.callType || 'audio',
          status: l.status || 'ended',
          startedAt: l.startedAt || l.createdAt,
          answeredAt: l.answeredAt || null,
          endedAt: l.endedAt || null,
          durationSec: l.durationSec || 0,
          seen: isOutgoing ? true : !!l.seenByCallee,
          peer
        };
      });

    const unseenMissedCount = items.filter(
      it => it.direction === 'incoming' && (it.status === 'missed' || it.status === 'no_answer') && !it.seen
    ).length;

    res.json({ calls: items, unseenMissedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/calls/history/mark-seen', authMiddleware, async (req, res) => {
  try {
    await CallLog.updateMany(
      { callee: req.user._id, seenByCallee: false },
      { $set: { seenByCallee: true } }
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/calls/history', authMiddleware, async (req, res) => {
  try {
    const me = req.user._id;
    await CallLog.deleteMany({ $or: [{ caller: me }, { callee: me }] });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/calls/pending', authMiddleware, (req, res) => {
  const pend = pendingCalls.get(req.user._id.toString());
  if (!pend || Date.now() - pend.createdAt >= 60000) {
    return res.json({ pending: null });
  }
  res.json({
    pending: {
      from: pend.from,
      offer: pend.offer,
      callType: pend.callType,
      callerName: pend.callerName,
      callerAvatar: pend.callerAvatar,
      iceCandidates: pend.iceCandidates || []
    }
  });
});

app.get('/api/users/privacy', authMiddleware, async (req, res) => {
  try {
    const privacySettings = await getUserPrivacy(req.user._id);
    res.json(privacySettings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/users/privacy', authMiddleware, async (req, res) => {
  try {
    const next = normalizePrivacy(req.body);
    await User.collection.updateOne(
      { _id: req.user._id },
      { $set: { privacySettings: next } }
    );
    res.json({ success: true, privacySettings: next });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/search', authMiddleware, async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json([]);
    const safeRegex = new RegExp(escapeRegex(q), 'i');
    const [users, following] = await Promise.all([
      User.find({
        _id: { $ne: req.user._id },
        $or: [
          { username: safeRegex },
          { name: safeRegex },
          { ssn: safeRegex }
        ]
      })
        .select('name username profilePic ssn verified ownerBadge')
        .limit(20)
        .lean(),
      Follow.find({ follower: req.user._id }).distinct('following')
    ]);
    const followingSet = new Set(following.map(id => id.toString()));
    res.json(users.map(u => ({ ...u, isFollowing: followingSet.has(u._id.toString()) })));
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/users/suggestions', authMiddleware, async (req, res) => {
  try {
    const following = await Follow.find({ follower: req.user._id }).distinct('following');
    const followingsSet = new Set(following.map(id => id.toString()));
    followingsSet.add(req.user._id.toString());

    const suggestions = await Follow.aggregate([
      { $match: { follower: { $in: following } } },
      { $group: { _id: '$following', count: { $sum: 1 } } },
      { $match: { _id: { $nin: Array.from(followingsSet).map(id => new mongoose.Types.ObjectId(id)) } } },
      { $sort: { count: -1 } },
      { $limit: 10 }
    ]);

    const suggestedIds = suggestions.map(s => s._id);
    const users = await User.find({ _id: { $in: suggestedIds } })
      .select('name username profilePic verified ownerBadge')
      .lean();
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/users/:identifier', authMiddleware, async (req, res) => {
  try {
    const identifier = req.params.identifier;
    let query;

    if (mongoose.Types.ObjectId.isValid(identifier)) {
      query = { _id: identifier };
    } else {
      query = {
        $or: [
          { username: identifier.toLowerCase() },
          { ssn: identifier }
        ]
      };
    }

    const user = await User.findOne(query).select('-password');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const [followerDocs, followingDocs, isFollowing, postsCount, rawExtra] = await Promise.all([
      Follow.find({ following: user._id }).populate('follower', '_id').lean(),
      Follow.find({ follower: user._id }).populate('following', '_id').lean(),
      Follow.exists({ follower: req.user._id, following: user._id }),
      Post.countDocuments({ user: user._id }),
      User.collection.findOne({ _id: user._id }, { projection: { coverBanner: 1, isPrivate: 1, privacySettings: 1 } })
    ]);
    const followersCount = new Set(followerDocs.filter(f => f.follower).map(f => String(f.follower._id))).size;
    const followingCount = new Set(followingDocs.filter(f => f.following).map(f => String(f.following._id))).size;
    const dpAllowed = await canViewPrivacy(req.user._id, user._id, normalizePrivacy(rawExtra?.privacySettings).dp);

    let needsSave = false;
    if (!user.verified && !user.ownerBadge && followersCount >= 100) {
      user.verified = true;
      needsSave = true;
    }
    if (user.username === 'amar' && !user.ownerBadge) {
      user.ownerBadge = true;
      user.verified = true;
      needsSave = true;
    }
    if (needsSave) await user.save();

    const userObj = user.toObject();
    const isSelfView = String(user._id) === String(req.user._id);
    const viewerCanSeeAbout = !Boolean(rawExtra?.isPrivate) || isSelfView || Boolean(isFollowing) || isOwnerUser(req.user);
    const privilegedTarget = isOwnerUser(user) || Boolean(userObj.canCustomLocation);
    let displayLocation = '';
    if (viewerCanSeeAbout) {
      if (userObj.locationDisplayMode === 'region') {
        displayLocation = (privilegedTarget && userObj.customRegionOverride)
          ? userObj.customRegionOverride
          : (userObj.accountRegion || userObj.accountCountry || '');
      } else {
        displayLocation = (privilegedTarget && userObj.customLocationOverride)
          ? userObj.customLocationOverride
          : (userObj.accountCountry || '');
      }
    }
    userObj.aboutAccount = {
      visible: viewerCanSeeAbout,
      joinedAt: userObj.createdAt || null,
      location: displayLocation,
      locationMode: userObj.locationDisplayMode || 'country',
      vpnWarning: viewerCanSeeAbout && !privilegedTarget && Boolean(userObj.accountVpn),
      googleVerified: Boolean(userObj.googleUid)
    };
    if (!isSelfView) {
      delete userObj.accountCountry;
      delete userObj.accountRegion;
      delete userObj.accountVpn;
      delete userObj.customLocationOverride;
      delete userObj.customRegionOverride;
      delete userObj.googleUid;
      delete userObj.email;
    }
    if (!dpAllowed) userObj.profilePic = '';
    if (!isSelfView && userObj.privacy && typeof userObj.privacy === 'object') {
      const pFields = ['bio', 'work', 'education', 'location', 'relationship'];
      for (const pf of pFields) {
        const lvl = userObj.privacy[pf];
        if (lvl === 'private' || lvl === 'nobody') {
          userObj[pf] = '';
        } else if ((lvl === 'friends' || lvl === 'contacts') && !isFollowing) {
          userObj[pf] = '';
        }
      }
    }
    res.json({
      ...userObj,
      followersCount,
      followingCount,
      isFollowing: !!isFollowing,
      postsCount,
      coverBanner: rawExtra?.coverBanner || '',
      isPrivate: !!rawExtra?.isPrivate
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/users/me', authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const { name, username, password, profilePic, coverBanner, isPrivate, bio, work, education, location, relationship, privacy } = req.body;

    if (username && username.trim().toLowerCase() !== user.username) {
      const cleanUsername = username.trim().toLowerCase();
      if (await User.findOne({ username: cleanUsername }).lean()) {
        return res.status(400).json({ error: 'Username taken' });
      }
      user.username = cleanUsername;
    }
    if (name) user.name = name.trim();
    if (password) user.password = password;
    if (bio !== undefined) user.bio = bio;
    if (work !== undefined) user.work = work;
    if (education !== undefined) user.education = education;
    if (location !== undefined) user.location = location;
    if (relationship !== undefined) user.relationship = relationship;
    if (privacy) user.privacy = { ...user.privacy, ...privacy };

    if (profilePic?.startsWith('data:image')) {
      if (user.profilePicPublicId) {
        cloudinary.uploader.destroy(user.profilePicPublicId).catch(() => {});
      }
      const upload = await cloudinary.uploader.upload(profilePic, {
        folder: 'swarg_social/profiles',
        transformation: { width: 500, height: 500, crop: 'limit', quality: 'auto' }
      });
      user.profilePic = upload.secure_url;
      user.profilePicPublicId = upload.public_id;
    }

    const extraUpdates = {};
    if (coverBanner !== undefined) {
      if (coverBanner && coverBanner.startsWith('data:image')) {
        const upload = await cloudinary.uploader.upload(coverBanner, {
          folder: 'swarg_social/covers',
          transformation: { width: 1200, crop: 'limit', quality: 'auto' }
        });
        extraUpdates.coverBanner = upload.secure_url;
      } else {
        extraUpdates.coverBanner = coverBanner;
      }
    }
    if (isPrivate !== undefined) {
      extraUpdates.isPrivate = !!isPrivate;
    }

    user.updatedAt = Date.now();
    await user.save();

    if (Object.keys(extraUpdates).length) {
      await User.collection.updateOne({ _id: user._id }, { $set: extraUpdates });
    }

    const rawExtra = await User.collection.findOne(
      { _id: user._id },
      { projection: { coverBanner: 1, isPrivate: 1 } }
    );
    res.json({
      ...user.toObject(),
      password: undefined,
      coverBanner: rawExtra?.coverBanner || '',
      isPrivate: !!rawExtra?.isPrivate
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

async function handleDeleteAccount(req, res) {
  try {
    const password = (req.body && req.body.password) || req.header('X-Confirm-Password') || '';
    if (!password) {
      return res.status(400).json({ error: 'Please enter your password to delete account' });
    }
    const userWithPass = await User.findById(req.user._id);
    if (!userWithPass) {
      return res.status(404).json({ error: 'Account not found' });
    }
    const isMatch = await userWithPass.comparePassword(password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Incorrect password' });
    }
    const now = new Date();
    const scheduled = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    await User.findByIdAndUpdate(req.user._id, {
      $set: { isDeactivated: true, pendingDeletionAt: now, deleteScheduledFor: scheduled }
    });
    res.json({
      message: 'Account scheduled for deletion in 30 days. Log back in anytime within 30 days to restore it.',
      deleteScheduledFor: scheduled
    });
  } catch (err) {
    console.error('Delete account error:', err);
    res.status(500).json({ error: 'Failed to delete account: ' + err.message });
  }
}

app.post('/api/users/me/delete', authMiddleware, handleDeleteAccount);
app.delete('/api/users/me', authMiddleware, handleDeleteAccount);

app.post('/api/users/:userId/view', authMiddleware, async (req, res) => {
  try {
    if (req.params.userId === req.user._id.toString()) return res.json({ ok: true });
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ error: 'Invalid user ID' });
    const targetId = new mongoose.Types.ObjectId(req.params.userId);
    const rawUser = await User.collection.findOne({ _id: targetId }, { projection: { profileViews: 1 } });
    if (!rawUser) return res.status(404).json({ error: 'User not found' });

    const views = rawUser.profileViews || [];
    const alreadyViewed = views.find(v => v.viewer && v.viewer.toString() === req.user._id.toString());
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    if (!alreadyViewed || new Date(alreadyViewed.viewedAt) < oneDayAgo) {
      const filtered = views.filter(v => v.viewer && v.viewer.toString() !== req.user._id.toString());
      filtered.push({ viewer: req.user._id, viewedAt: new Date() });
      await User.collection.updateOne({ _id: targetId }, { $set: { profileViews: filtered.slice(-50) } });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Broadcast account special route ----
app.post('/api/broadcast', authMiddleware, ownerMiddleware, async (req, res) => {
  try {
    const message = (req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Message required' });

    let broadcast = await User.findOne({ username: 'swarg' });
    if (!broadcast) {
      broadcast = new User({
        name: 'Swarg Social',
        username: 'swarg',
        password: crypto.randomBytes(16).toString('hex'),
        ssn: '+1(212)908-9999',
        verified: true,
        ownerBadge: false,
        isBroadcast: true
      });
      await broadcast.save();
    }

    // Also save persistent system notification for all users
    const allUsers = await User.find({ _id: { $ne: broadcast._id } }).select('_id').lean();
    if (allUsers.length) {
      const notifs = allUsers.map(u => ({
        user: u._id,
        type: 'system',
        from: broadcast._id,
        message: `📢 Swarg Social: ${message}`
      }));
      await Notification.insertMany(notifs).catch(() => {});
    }

    io.emit('system notification', { message, from: 'Swarg Social' });
    allUsers.forEach(u => sendPushToUser(u._id, { title: 'Swarg Social 📢', body: message, tag: 'swarg-broadcast' }));
    res.json({ success: true, message: 'Broadcast sent to all users' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Follow ----
app.post('/api/follow/:userId', authMiddleware, async (req, res) => {
  try {
    if (req.params.userId === req.user._id.toString()) {
      return res.status(400).json({ error: 'Cannot follow yourself' });
    }
    const exists = await Follow.findOne({ follower: req.user._id, following: req.params.userId }).lean();
    if (exists) return res.json({ message: 'Already following' });
    await Follow.create({ follower: req.user._id, following: req.params.userId });

    const [followedUser, followersCount] = await Promise.all([
      User.findById(req.params.userId),
      Follow.countDocuments({ following: req.params.userId })
    ]);
    if (followedUser && !followedUser.verified && !followedUser.ownerBadge && followersCount >= 100) {
      followedUser.verified = true;
      await followedUser.save();
    }

    const notification = new Notification({
      user: req.params.userId,
      type: 'follow',
      from: req.user._id,
      message: `${req.user.name} started following you`
    });
    await notification.save();
    io.to(req.params.userId).emit('new notification', { notification });
    sendPushToUser(req.params.userId, { title: req.user.name, body: 'Started following you', icon: req.user.profilePic || '', tag: 'swarg-follow' });

    res.json({ message: 'Followed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/follow/:userId', authMiddleware, async (req, res) => {
  try {
    await Follow.findOneAndDelete({ follower: req.user._id, following: req.params.userId });
    res.json({ message: 'Unfollowed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/:userId/followers', authMiddleware, async (req, res) => {
  try {
    const follows = await Follow.find({ following: req.params.userId })
      .populate('follower', 'name username profilePic ssn verified ownerBadge')
      .lean();
    res.json(follows.map(f => f.follower).filter(Boolean));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/:userId/following', authMiddleware, async (req, res) => {
  try {
    const follows = await Follow.find({ follower: req.params.userId })
      .populate('following', 'name username profilePic ssn verified ownerBadge')
      .lean();
    res.json(follows.map(f => f.following).filter(Boolean));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Notifications (Upgraded: unread count, clear all, single delete, orphan cleanup) ----
app.get('/api/notifications/unread-count', authMiddleware, async (req, res) => {
  try {
    const count = await Notification.countDocuments({ user: req.user._id, read: false });
    res.json({ count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    const notifications = await Notification.find({ user: req.user._id, type: { $ne: 'message' } })
      .populate('from', 'name username profilePic verified ownerBadge')
      .populate('post', 'content media')
      .populate('group', 'name dp')
      .sort({ createdAt: -1 })
      .limit(60)
      .lean();

    const orphanIds = [];
    const cleanNotifs = notifications.filter(n => {
      const isPostType = n.type === 'like' || n.type === 'comment' || n.type === 'post';
      if (isPostType && !n.post) {
        orphanIds.push(n._id);
        return false;
      }
      if (n.type !== 'system' && !n.from) {
        orphanIds.push(n._id);
        return false;
      }
      return true;
    });

    // Clean orphaned notifications asynchronously in DB
    if (orphanIds.length) {
      Notification.deleteMany({ _id: { $in: orphanIds } }).catch(() => {});
    }

    res.json(cleanNotifs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/read-all', authMiddleware, async (req, res) => {
  try {
    await Notification.updateMany({ user: req.user._id, read: false }, { read: true });
    res.json({ message: 'All marked as read' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/clear', authMiddleware, async (req, res) => {
  try {
    await Notification.deleteMany({ user: req.user._id });
    res.json({ message: 'Notifications cleared' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/:id/read', authMiddleware, async (req, res) => {
  try {
    await Notification.findOneAndUpdate({ _id: req.params.id, user: req.user._id }, { read: true });
    res.json({ message: 'Marked as read' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/notifications/:id', authMiddleware, async (req, res) => {
  try {
    await Notification.findOneAndDelete({ _id: req.params.id, user: req.user._id });
    res.json({ message: 'Notification removed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Contacts ----
app.get('/api/contacts', authMiddleware, async (req, res) => {
  try {
    const contacts = await Contact.find({ owner: req.user._id })
      .populate('contact', 'name username profilePic ssn verified ownerBadge')
      .lean();
    res.json(contacts.filter(c => c.contact));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/contacts', authMiddleware, async (req, res) => {
  try {
    const { identifier, nickname } = req.body;
    const cleanId = (identifier || '').trim();
    if (!cleanId) return res.status(400).json({ error: 'Identifier required' });
    let contactUser;
    if (cleanId.startsWith('+')) {
      contactUser = await User.findOne({ ssn: cleanId }).lean();
    } else {
      contactUser = await User.findOne({ username: cleanId.toLowerCase() }).lean();
    }
    if (!contactUser) return res.status(404).json({ error: 'User not found' });
    if (contactUser._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ error: 'Cannot add yourself' });
    }

    const existing = await Contact.findOne({ owner: req.user._id, contact: contactUser._id }).lean();
    if (existing) return res.status(400).json({ error: 'Contact already exists' });

    const contact = new Contact({
      owner: req.user._id,
      contact: contactUser._id,
      nickname: nickname || contactUser.name
    });
    await contact.save();
    res.json(contact);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/contacts/:contactId', authMiddleware, async (req, res) => {
  try {
    await Contact.findOneAndDelete({ _id: req.params.contactId, owner: req.user._id });
    res.json({ message: 'Contact removed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Groups ----
app.post('/api/groups', authMiddleware, async (req, res) => {
  try {
    const { name, dp, members } = req.body;
    let dpUrl = '', dpPublicId = '';
    if (dp && dp.startsWith('data:image')) {
      const upload = await cloudinary.uploader.upload(dp, { folder: 'swarg_social/groups' });
      dpUrl = upload.secure_url;
      dpPublicId = upload.public_id;
    }
    const allMembers = [req.user._id, ...(members || [])];
    const group = new Group({
      name,
      dp: dpUrl,
      dpPublicId,
      owner: req.user._id,
      admins: [req.user._id],
      members: allMembers
    });
    await group.save();

    const otherMembers = allMembers.filter(m => m.toString() !== req.user._id.toString());
    if (otherMembers.length) {
      const notifs = otherMembers.map(memberId => ({
        user: memberId,
        type: 'group_add',
        from: req.user._id,
        group: group._id,
        message: `You were added to group ${name}`
      }));
      const inserted = await Notification.insertMany(notifs);
      inserted.forEach(n => io.to(n.user.toString()).emit('new notification', { notification: n }));
    }

    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/groups', authMiddleware, async (req, res) => {
  try {
    const groups = await Group.find({ members: req.user._id })
      .populate('owner', 'name username profilePic verified ownerBadge')
      .populate('admins', 'name username profilePic verified ownerBadge')
      .populate('members', 'name username profilePic verified ownerBadge')
      .populate('lastMessage')
      .lean();
    res.json(groups.map(g => g.lastMessage ? { ...g, lastMessage: decryptMessageObj(g.lastMessage) } : g));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/groups/:groupId', authMiddleware, async (req, res) => {
  try {
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id })
      .populate('owner', 'name username profilePic verified ownerBadge')
      .populate('admins', 'name username profilePic verified ownerBadge')
      .populate('members', 'name username profilePic verified ownerBadge')
      .populate('lastMessage')
      .lean();
    if (!group) return res.status(404).json({ error: 'Group not found' });
    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/groups/:groupId', authMiddleware, async (req, res) => {
  try {
    const { name, dp } = req.body;
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (!group.admins.some(a => a.toString() === req.user._id.toString())) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    if (name) group.name = name;
    if (dp && dp.startsWith('data:image')) {
      if (group.dpPublicId) cloudinary.uploader.destroy(group.dpPublicId).catch(() => {});
      const upload = await cloudinary.uploader.upload(dp, { folder: 'swarg_social/groups' });
      group.dp = upload.secure_url;
      group.dpPublicId = upload.public_id;
    }
    await group.save();
    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/groups/:groupId/members', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.body;
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (!group.admins.some(a => a.toString() === req.user._id.toString())) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    if (!group.members.some(m => m.toString() === userId.toString())) {
      group.members.push(userId);
      await group.save();

      const notification = new Notification({
        user: userId,
        type: 'group_add',
        from: req.user._id,
        group: group._id,
        message: `You were added to group ${group.name}`
      });
      await notification.save();
      io.to(userId).emit('new notification', { notification });
    }
    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/groups/:groupId/members/:userId', authMiddleware, async (req, res) => {
  try {
    const { reason } = req.body || {};
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (!group.admins.some(a => a.toString() === req.user._id.toString()) && req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    group.members = group.members.filter(id => id.toString() !== req.params.userId);
    group.admins = group.admins.filter(id => id.toString() !== req.params.userId);
    await group.save();

    if (req.params.userId !== req.user._id.toString()) {
      const notification = new Notification({
        user: req.params.userId,
        type: 'system',
        from: null,
        message: `You were removed from group "${group.name}"${reason ? ` because: ${reason}` : ''}`
      });
      await notification.save();
      io.to(req.params.userId).emit('new notification', { notification });
    }

    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/groups/:groupId/admins', authMiddleware, async (req, res) => {
  try {
    const { userId } = req.body;
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (group.owner.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Only owner can promote to admin' });
    }
    if (!group.members.some(m => m.toString() === userId.toString())) {
      return res.status(400).json({ error: 'User not in group' });
    }
    if (!group.admins.some(a => a.toString() === userId.toString())) {
      group.admins.push(userId);
      await group.save();

      const notification = new Notification({
        user: userId,
        type: 'group_admin',
        from: req.user._id,
        group: group._id,
        message: `You were made admin in group ${group.name}`
      });
      await notification.save();
      io.to(userId).emit('new notification', { notification });
    }
    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/groups/:groupId/admins/:userId', authMiddleware, async (req, res) => {
  try {
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (group.owner.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Only owner can demote admin' });
    }
    group.admins = group.admins.filter(id => id.toString() !== req.params.userId);
    await group.save();

    const notification = new Notification({
      user: req.params.userId,
      type: 'group_admin',
      from: req.user._id,
      group: group._id,
      message: `You were removed as admin from group ${group.name}`
    });
    await notification.save();
    io.to(req.params.userId).emit('new notification', { notification });

    res.json(group);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/groups/:groupId/invite', authMiddleware, async (req, res) => {
  try {
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found' });
    if (!group.admins.some(a => a.toString() === req.user._id.toString())) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const code = crypto.randomBytes(8).toString('hex');
    const invite = new Invite({
      groupId: group._id,
      code,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    });
    await invite.save();
    res.json({ inviteLink: `${req.protocol}://${req.get('host')}/join/${code}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/join/:code', async (req, res) => {
  try {
    const invite = await Invite.findOne({ code: req.params.code, expiresAt: { $gt: new Date() } }).lean();
    if (!invite) return res.status(404).send('Invite expired or invalid');
    res.redirect(`/?joinGroup=${invite.groupId}`);
  } catch (err) {
    res.status(500).send('Server error');
  }
});

app.delete('/api/groups/:groupId', authMiddleware, async (req, res) => {
  try {
    const group = await Group.findOne({ _id: req.params.groupId, owner: req.user._id });
    if (!group) return res.status(404).json({ error: 'Group not found or not owner' });
    await Group.findByIdAndDelete(group._id);
    res.json({ message: 'Group deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Stories ----
app.post('/api/stories', authMiddleware, async (req, res) => {
  try {
    const { media } = req.body;
    if (!media?.startsWith('data:image')) return res.status(400).json({ error: 'Invalid image' });
    const upload = await cloudinary.uploader.upload(media, {
      folder: 'swarg_social/stories',
      transformation: { width: 1080, crop: 'limit', quality: 'auto' }
    });
    const story = new Story({
      user: req.user._id,
      media: { url: upload.secure_url, publicId: upload.public_id, type: 'image' },
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });
    await story.save();

    const followers = await Follow.find({ following: req.user._id }).distinct('follower');
    if (followers.length) {
      const notifs = followers.map(followerId => ({
        user: followerId,
        type: 'story',
        from: req.user._id,
        message: `${req.user.name} posted a story`
      }));
      const inserted = await Notification.insertMany(notifs);
      inserted.forEach(n => io.to(n.user.toString()).emit('new notification', { notification: n }));
    }

    res.json(story);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stories/feed', authMiddleware, async (req, res) => {
  try {
    const following = await Follow.find({ follower: req.user._id }).distinct('following');
    following.push(req.user._id);
    const stories = await Story.find({
      user: { $in: following },
      expiresAt: { $gt: new Date() }
    })
      .populate('user', 'name username profilePic verified ownerBadge')
      .sort({ createdAt: -1 })
      .lean();
    const validStories = stories.filter(st => st.user);
    const authorIds = [...new Set(validStories.map(st => st.user._id.toString()))].map(id => new mongoose.Types.ObjectId(id));
    const authorDocs = authorIds.length
      ? await User.collection.find({ _id: { $in: authorIds } }, { projection: { privacySettings: 1 } }).toArray()
      : [];
    const storyPrivMap = new Map(authorDocs.map(d => [d._id.toString(), normalizePrivacy(d.privacySettings).stories]));
    const visibleStories = [];
    for (const st of validStories) {
      const level = storyPrivMap.get(st.user._id.toString()) || 'everyone';
      if (await canViewPrivacy(req.user._id, st.user._id, level)) {
        visibleStories.push(st);
      }
    }
    await applyDpPrivacyBatch(req.user._id, visibleStories.map(st => st.user));
    res.json(visibleStories);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stories/:storyId/like', authMiddleware, async (req, res) => {
  try {
    const story = await Story.findById(req.params.storyId);
    if (!story) return res.status(404).json({ error: 'Story not found' });
    const userIdStr = req.user._id.toString();
    const index = story.viewers.findIndex(v => v.toString() === userIdStr);
    if (index === -1) {
      story.viewers.push(req.user._id);
    } else {
      story.viewers.splice(index, 1);
    }
    await story.save();

    if (index === -1 && story.user.toString() !== userIdStr) {
      const notification = new Notification({
        user: story.user,
        type: 'story_like',
        from: req.user._id,
        message: `${req.user.name} liked your story`
      });
      await notification.save();
      io.to(story.user.toString()).emit('new notification', { notification });
    }

    res.json({ viewers: story.viewers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stories/:storyId/reply', authMiddleware, async (req, res) => {
  try {
    const text = (req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Reply cannot be empty' });
    const story = await Story.findById(req.params.storyId).lean();
    if (!story) return res.status(404).json({ error: 'Story not found' });
    const targetId = story.user.toString();
    if (targetId === req.user._id.toString()) {
      return res.status(400).json({ error: 'Cannot reply to your own story' });
    }
    let chat = await Chat.findOne({ participants: { $all: [req.user._id, story.user] } });
    if (!chat) {
      chat = new Chat({ participants: [req.user._id, story.user] });
      await chat.save();
    }
    const message = new Message({
      chat: chat._id,
      sender: req.user._id,
      content: `Replied to your story: ${text}`,
      media: story.media?.url ? [{ url: story.media.url, type: 'image' }] : [],
      readBy: [req.user._id]
    });
    await message.save();
    chat.lastMessage = message._id;
    chat.updatedAt = Date.now();
    await chat.save();

    io.to(targetId).emit('private message', {
      _id: message._id,
      chatId: chat._id,
      from: req.user._id,
      fromName: req.user.name,
      fromAvatar: req.user.profilePic,
      fromVerified: req.user.verified,
      fromOwner: req.user.ownerBadge,
      content: message.content,
      media: message.media,
      createdAt: message.createdAt
    });
    sendPushToUser(targetId, {
      title: req.user.name,
      body: `Replied to your story: ${text}`,
      icon: req.user.profilePic || '',
      tag: `swarg-story-reply-${req.user._id}`
    });
    res.json({ sent: true, chatId: chat._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/stories/:storyId', authMiddleware, async (req, res) => {
  try {
    const story = await Story.findById(req.params.storyId);
    if (!story) return res.status(404).json({ error: 'Story not found' });
    if (story.user.toString() !== req.user._id.toString() && !isOwnerUser(req.user)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    if (story.media?.publicId) cloudinary.uploader.destroy(story.media.publicId).catch(() => {});
    await story.deleteOne();
    res.json({ message: 'Story deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper: attach raw extra fields (poll, reactions) to posts
async function attachPostExtras(posts) {
  if (!posts.length) return posts;
  const ids = posts.map(p => p._id);
  const rawDocs = await Post.collection
    .find({ _id: { $in: ids } }, { projection: { poll: 1, reactions: 1, visibility: 1 } })
    .toArray();
  const extraMap = new Map(rawDocs.map(d => [d._id.toString(), d]));
  posts.forEach(p => {
    const extra = extraMap.get(p._id.toString());
    p.poll = extra?.poll || null;
    p.reactions = extra?.reactions || [];
    p.visibility = extra?.visibility === 'private' ? 'private' : 'public';
  });
  return posts;
}

// Helper: notify @mentioned users in post/comment
async function notifyMentions(text, fromUser, postId) {
  if (!text) return;
  const matches = [...new Set((text.match(/@([a-zA-Z0-9_]+)/g) || []).map(m => m.slice(1).toLowerCase()))];
  if (!matches.length) return;
  const mentionedUsers = await User.find({ username: { $in: matches } }).select('_id').lean();
  const targets = mentionedUsers.filter(u => u._id.toString() !== fromUser._id.toString());
  if (!targets.length) return;
  const notifs = targets.map(u => ({
    user: u._id,
    type: 'post',
    from: fromUser._id,
    post: postId,
    message: `${fromUser.name} mentioned you in a post`
  }));
  const inserted = await Notification.insertMany(notifs).catch(() => []);
  inserted.forEach(n => {
    io.to(n.user.toString()).emit('new notification', { notification: n });
    sendPushToUser(n.user, { title: 'Swarg Social', body: n.message, tag: 'swarg-mention' });
  });
}

// ---- Posts (Static routes like /bookmarks BEFORE /:postId!) ----
app.post('/api/posts', authMiddleware, async (req, res) => {
  try {
    const { content, media, poll, visibility } = req.body;
    const postVisibility = visibility === 'private' ? 'private' : 'public';
    const cleanContent = (content || '').trim();
    const cleanPollOptions = Array.isArray(poll?.options)
      ? poll.options.map(o => String(o || '').trim()).filter(Boolean).slice(0, 4)
      : [];

    if (!cleanContent && (!media || !media.length) && cleanPollOptions.length < 2) {
      return res.status(400).json({ error: 'Post cannot be empty' });
    }
    const processedMedia = [];
    if (media?.length) {
      for (const item of media) {
        if (item.url?.startsWith('data:image')) {
          try {
            const upload = await cloudinary.uploader.upload(item.url, {
              folder: 'swarg_social/posts',
              transformation: { width: 1200, crop: 'limit', quality: 'auto' },
              timeout: 60000
            });
            processedMedia.push({ url: upload.secure_url, publicId: upload.public_id, type: 'image' });
          } catch (uploadErr) {
            console.error('Cloudinary upload error:', uploadErr);
            return res.status(500).json({ error: 'Image upload failed: ' + uploadErr.message });
          }
        } else {
          processedMedia.push(item);
        }
      }
    }
    const post = new Post({ user: req.user._id, content: cleanContent, media: processedMedia });
    await post.save();

    let pollDoc = null;
    if (cleanPollOptions.length >= 2) {
      pollDoc = {
        question: (poll?.question || '').trim(),
        options: cleanPollOptions.map(text => ({ text, votes: [] }))
      };
    }
    await Post.collection.updateOne(
      { _id: post._id },
      { $set: { poll: pollDoc, reactions: [], visibility: postVisibility } }
    );

    await post.populate('user', 'name username profilePic verified ownerBadge');
    if (AI_MENTION_REGEX.test(cleanContent)) {
      triggerSwargAiPostReply(post._id, cleanContent, req.user).catch(() => {});
    }

    // Only notify followers & @mentions if post is public
    if (postVisibility === 'public') {
      Follow.find({ following: req.user._id }).distinct('follower').then(async (followers) => {
        if (!followers.length) return;
        const notifs = followers.map(followerId => ({
          user: followerId,
          type: 'post',
          from: req.user._id,
          post: post._id,
          message: `${req.user.name} posted something new`
        }));
        const inserted = await Notification.insertMany(notifs);
        inserted.forEach(n => io.to(n.user.toString()).emit('new notification', { notification: n }));
      }).catch(() => {});

      notifyMentions(cleanContent, req.user, post._id).catch(() => {});
    }

    res.status(201).json({ ...post.toObject(), poll: pollDoc, reactions: [], visibility: postVisibility });
  } catch (err) {
    console.error('Post creation error:', err);
    res.status(500).json({ error: 'Failed to create post' });
  }
});

app.get('/api/posts/feed', authMiddleware, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(20, parseInt(req.query.limit) || 10);
    const tag = (req.query.tag || '').trim().replace(/^#/, '');

    // Respect Private Accounts (hide posts from private accounts the viewer doesn't follow, except @amar)
    const following = await Follow.find({ follower: req.user._id }).distinct('following');
    const followingSet = new Set(following.map(id => id.toString()));

    let hiddenPrivateIds = [];
    if (!isOwnerUser(req.user)) {
      const privateUsers = await User.collection
        .find({ isPrivate: true }, { projection: { _id: 1 } })
        .toArray();
      hiddenPrivateIds = privateUsers
        .map(u => u._id)
        .filter(id => id.toString() !== req.user._id.toString() && !followingSet.has(id.toString()));
    }

    const privateOtherDocs = await Post.collection
      .find({ visibility: 'private', user: { $ne: req.user._id } }, { projection: { _id: 1 } })
      .toArray();
    const privateOtherIds = privateOtherDocs.map(d => d._id);

    const filter = {};
    if (tag) filter.content = new RegExp('#' + escapeRegex(tag) + '(?:\\b|$)', 'i');
    if (hiddenPrivateIds.length) filter.user = { $nin: hiddenPrivateIds };
    if (privateOtherIds.length) filter._id = { $nin: privateOtherIds };

    const posts = await Post.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('user', 'name username profilePic verified ownerBadge')
      .populate('comments.user', 'name username profilePic verified ownerBadge')
      .lean();

    const validPosts = posts.filter(p => p.user);
    validPosts.forEach(p => {
      p.user.isFollowing = followingSet.has(p.user._id.toString());
    });
    await attachPostExtras(validPosts);

    res.json(validPosts);
  } catch (err) {
    console.error('Feed error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/posts/trending', authMiddleware, async (req, res) => {
  try {
    const privateDocs = await Post.collection.find({ visibility: 'private' }, { projection: { _id: 1 } }).toArray();
    const privateIds = privateDocs.map(d => d._id);
    const posts = await Post.find(privateIds.length ? { _id: { $nin: privateIds } } : {})
      .sort({ createdAt: -1 })
      .limit(60)
      .populate('user', 'name username profilePic verified ownerBadge')
      .lean();
    const valid = posts.filter(p => p.user);
    await attachPostExtras(valid);

    const tagCounts = {};
    valid.forEach(p => {
      const tags = (p.content || '').match(/#([a-zA-Z0-9_]+)/g) || [];
      tags.forEach(t => {
        const clean = t.slice(1).toLowerCase();
        tagCounts[clean] = (tagCounts[clean] || 0) + 1;
      });
    });
    const hashtags = Object.entries(tagCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([tag, count]) => ({ tag, count }));

    const topPosts = [...valid]
      .sort((a, b) => {
        const ea = (a.likes?.length || 0) + (a.comments?.length || 0) + (a.reactions?.length || 0);
        const eb = (b.likes?.length || 0) + (b.comments?.length || 0) + (b.reactions?.length || 0);
        return eb - ea;
      })
      .slice(0, 5);

    res.json({ hashtags, topPosts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/posts/bookmarks', authMiddleware, async (req, res) => {
  try {
    const rawUser = await User.collection.findOne({ _id: req.user._id }, { projection: { bookmarks: 1 } });
    const bookmarkIds = rawUser?.bookmarks || [];
    if (!bookmarkIds.length) return res.json([]);

    const [posts, following] = await Promise.all([
      Post.find({ _id: { $in: bookmarkIds } })
        .populate('user', 'name username profilePic verified ownerBadge')
        .sort({ createdAt: -1 })
        .lean(),
      Follow.find({ follower: req.user._id }).distinct('following')
    ]);
    const followingSet = new Set(following.map(id => id.toString()));
    const validPosts = posts
      .filter(p => p.user)
      .map(p => ({
        ...p,
        user: { ...p.user, isFollowing: followingSet.has(p.user._id.toString()) }
      }));
    await attachPostExtras(validPosts);
    res.json(validPosts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/posts/user/:userId', authMiddleware, async (req, res) => {
  try {
    const targetId = req.params.userId;
    const isSelf = targetId === req.user._id.toString();
    if (!isSelf && !isOwnerUser(req.user) && mongoose.Types.ObjectId.isValid(targetId)) {
      const targetRaw = await User.collection.findOne(
        { _id: new mongoose.Types.ObjectId(targetId) },
        { projection: { isPrivate: 1 } }
      );
      if (targetRaw?.isPrivate) {
        const isFollowing = await Follow.exists({ follower: req.user._id, following: targetId });
        if (!isFollowing) return res.json([]);
      }
    }

    const posts = await Post.find({ user: targetId })
      .sort({ createdAt: -1 })
      .populate('user', 'name username profilePic verified ownerBadge')
      .populate('comments.user', 'name username profilePic verified ownerBadge')
      .lean();
    let validPosts = posts.filter(p => p.user);
    await attachPostExtras(validPosts);
    if (!isSelf) {
      validPosts = validPosts.filter(p => p.visibility !== 'private');
    }
    res.json(validPosts);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/posts/:postId', authMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) {
      return res.status(400).json({ error: 'Invalid post ID' });
    }
    const post = await Post.findById(req.params.postId)
      .populate('user', 'name username profilePic verified ownerBadge')
      .populate('comments.user', 'name username profilePic verified ownerBadge')
      .lean();
    if (!post) return res.status(404).json({ error: 'Not found' });
    await attachPostExtras([post]);
    if (post.visibility === 'private' && post.user && post.user._id.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'This post is private' });
    }
    res.json(post);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Edit Post
app.put('/api/posts/:postId', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    if (post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const content = (req.body.content || '').trim();
    if (!content && (!post.media || !post.media.length)) {
      return res.status(400).json({ error: 'Post content cannot be empty' });
    }
    post.content = content;
    post.updatedAt = Date.now();
    await post.save();
    let updatedVisibility = undefined;
    if (req.body.visibility === 'public' || req.body.visibility === 'private') {
      updatedVisibility = req.body.visibility;
      await Post.collection.updateOne({ _id: post._id }, { $set: { visibility: updatedVisibility } });
    }
    await post.populate('user', 'name username profilePic verified ownerBadge');
    const obj = post.toObject();
    if (updatedVisibility) obj.visibility = updatedVisibility;
    res.json(obj);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update post' });
  }
});

// Toggle / Set Post Visibility (Public <-> Private) anytime after posting
async function handlePostVisibility(req, res) {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) {
      return res.status(400).json({ error: 'Invalid post ID' });
    }
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    if (post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Only the post author can change visibility' });
    }
    const nextVis = req.body?.visibility === 'private' ? 'private' : 'public';
    await Post.collection.updateOne({ _id: post._id }, { $set: { visibility: nextVis } });
    res.json({ postId: post._id, visibility: nextVis });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}
app.post('/api/posts/:postId/visibility', authMiddleware, handlePostVisibility);
app.patch('/api/posts/:postId/visibility', authMiddleware, handlePostVisibility);

// Poll Voting
app.post('/api/posts/:postId/vote', authMiddleware, async (req, res) => {
  try {
    const optionIndex = parseInt(req.body.optionIndex, 10);
    if (!mongoose.Types.ObjectId.isValid(req.params.postId) || isNaN(optionIndex)) {
      return res.status(400).json({ error: 'Invalid vote request' });
    }
    const postIdObj = new mongoose.Types.ObjectId(req.params.postId);
    const rawPost = await Post.collection.findOne({ _id: postIdObj }, { projection: { poll: 1 } });
    if (!rawPost?.poll?.options || optionIndex < 0 || optionIndex >= rawPost.poll.options.length) {
      return res.status(404).json({ error: 'Poll option not found' });
    }
    const myIdStr = req.user._id.toString();
    const options = rawPost.poll.options.map((opt, idx) => {
      const votes = (opt.votes || []).filter(v => v.toString() !== myIdStr);
      if (idx === optionIndex) votes.push(myIdStr);
      return { text: opt.text, votes };
    });
    const updatedPoll = { ...rawPost.poll, options };
    await Post.collection.updateOne({ _id: postIdObj }, { $set: { poll: updatedPoll } });
    res.json({ poll: updatedPoll });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Post Multi-Reactions (❤️ 😂 🔥 😮 😢)
app.post('/api/posts/:postId/react', authMiddleware, async (req, res) => {
  try {
    const emoji = (req.body.emoji || '').trim();
    const allowed = ['❤️', '😂', '🔥', '😮', '😢'];
    if (!allowed.includes(emoji) || !mongoose.Types.ObjectId.isValid(req.params.postId)) {
      return res.status(400).json({ error: 'Invalid reaction' });
    }
    const postIdObj = new mongoose.Types.ObjectId(req.params.postId);
    const rawPost = await Post.collection.findOne({ _id: postIdObj }, { projection: { reactions: 1, user: 1 } });
    if (!rawPost) return res.status(404).json({ error: 'Post not found' });

    const myIdStr = req.user._id.toString();
    let reactions = Array.isArray(rawPost.reactions) ? [...rawPost.reactions] : [];
    const idx = reactions.findIndex(r => r.user && r.user.toString() === myIdStr);
    let added = false;
    if (idx !== -1) {
      if (reactions[idx].emoji === emoji) {
        reactions.splice(idx, 1);
      } else {
        reactions[idx].emoji = emoji;
        added = true;
      }
    } else {
      reactions.push({ user: myIdStr, emoji });
      added = true;
    }
    await Post.collection.updateOne({ _id: postIdObj }, { $set: { reactions } });

    if (added && rawPost.user && rawPost.user.toString() !== myIdStr) {
      const notification = new Notification({
        user: rawPost.user,
        type: 'like',
        from: req.user._id,
        post: postIdObj,
        message: `${req.user.name} reacted ${emoji} to your post`
      });
      await notification.save();
      io.to(rawPost.user.toString()).emit('new notification', { notification });
      sendPushToUser(rawPost.user, { title: 'Swarg Social', body: `${req.user.name} reacted ${emoji} to your post`, tag: 'swarg-react' });
    }

    res.json({ reactions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/posts/:postId/like', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Not found' });
    const userIdStr = req.user._id.toString();
    const index = post.likes.findIndex(id => id.toString() === userIdStr);
    if (index === -1) {
      post.likes.push(req.user._id);
    } else {
      post.likes.splice(index, 1);
    }
    await post.save();

    if (index === -1 && post.user.toString() !== userIdStr) {
      const notification = new Notification({
        user: post.user,
        type: 'like',
        from: req.user._id,
        post: post._id,
        message: `${req.user.name} liked your post`
      });
      await notification.save();
      io.to(post.user.toString()).emit('new notification', { notification });
      sendPushToUser(post.user, { title: req.user.name, body: 'Liked your post', icon: req.user.profilePic || '', tag: 'swarg-like' });
    }

    res.json({ likes: post.likes, liked: index === -1 });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/posts/:postId/comment', authMiddleware, async (req, res) => {
  try {
    const text = (req.body.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Comment cannot be empty' });
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Not found' });
    post.comments.push({ user: req.user._id, text });
    await post.save();
    await post.populate('comments.user', 'name username profilePic verified ownerBadge');

    if (post.user.toString() !== req.user._id.toString()) {
      const notification = new Notification({
        user: post.user,
        type: 'comment',
        from: req.user._id,
        post: post._id,
        message: `${req.user.name} commented on your post: "${text.substring(0, 30)}${text.length > 30 ? '...' : ''}"`
      });
      await notification.save();
      io.to(post.user.toString()).emit('new notification', { notification });
      sendPushToUser(post.user, { title: req.user.name, body: `Commented: ${text.substring(0, 60)}`, icon: req.user.profilePic || '', tag: 'swarg-comment' });
    }
    notifyMentions(text, req.user, post._id).catch(() => {});
    if (AI_MENTION_REGEX.test(text)) {
      triggerSwargAiPostReply(post._id, text, req.user, post.content || '').catch(() => {});
    }

    res.json(post.comments);
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/posts/:postId/comment/:commentId', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Not found' });
    const comment = post.comments.id(req.params.commentId);
    if (!comment) return res.status(404).json({ error: 'Comment not found' });
    if (
      comment.user.toString() !== req.user._id.toString() &&
      post.user.toString() !== req.user._id.toString() &&
      !isOwnerUser(req.user)
    ) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    post.comments.pull(req.params.commentId);
    await post.save();
    res.json({ message: 'Deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/posts/:postId/view', authMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) {
      return res.status(400).json({ error: 'Invalid post ID' });
    }
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    const uid = req.user._id.toString();
    const alreadyViewed = (post.viewedBy || []).some(id => id.toString() === uid);
    if (!alreadyViewed) {
      post.viewedBy = post.viewedBy || [];
      post.viewedBy.push(req.user._id);
      post.views = Math.max((post.views || 0) + 1, post.viewedBy.length);
      await post.save();
    }
    res.json({ views: post.views || 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/posts/:postId/bookmark', authMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) {
      return res.status(400).json({ error: 'Invalid post ID' });
    }
    const postIdObj = new mongoose.Types.ObjectId(req.params.postId);
    const rawUser = await User.collection.findOne({ _id: req.user._id }, { projection: { bookmarks: 1 } });
    const bookmarks = (rawUser?.bookmarks || []).map(id => id.toString());
    const exists = bookmarks.includes(req.params.postId);

    if (!exists) {
      await User.collection.updateOne({ _id: req.user._id }, { $addToSet: { bookmarks: postIdObj } });
      res.json({ bookmarked: true });
    } else {
      await User.collection.updateOne({ _id: req.user._id }, { $pull: { bookmarks: postIdObj } });
      res.json({ bookmarked: false });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/posts/:postId', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findById(req.params.postId);
    if (!post) return res.status(404).json({ error: 'Post not found' });
    if (post.user.toString() !== req.user._id.toString() && !isOwnerUser(req.user)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    for (const m of (post.media || [])) {
      if (m.publicId) cloudinary.uploader.destroy(m.publicId).catch(() => {});
    }
    await Promise.all([
      post.deleteOne(),
      Notification.deleteMany({ post: post._id })
    ]);
    res.json({ message: 'Post deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Chat & Messages ----
app.get('/api/chats', authMiddleware, async (req, res) => {
  try {
    const chats = await Chat.find({ participants: req.user._id, deletedBy: { $ne: req.user._id } })
      .populate('participants', 'name username profilePic verified ownerBadge isDeactivated')
      .populate('lastMessage')
      .sort({ updatedAt: -1 })
      .lean();
    const chatIds = chats.map(c => c._id);
    const unreadCounts = await Message.aggregate([
      { $match: { chat: { $in: chatIds }, readBy: { $ne: req.user._id } } },
      { $group: { _id: '$chat', count: { $sum: 1 } } }
    ]);
    const unreadMap = {};
    unreadCounts.forEach(u => unreadMap[u._id.toString()] = u.count);

    const [rawChats, selfDoc] = await Promise.all([
      Chat.collection.find({ _id: { $in: chatIds } }, { projection: { disappearing24h: 1 } }).toArray(),
      User.collection.findOne({ _id: req.user._id }, { projection: { mutedChatIds: 1 } })
    ]);
    const disMap = new Map(rawChats.map(rc => [rc._id.toString(), !!rc.disappearing24h]));
    const mutedSet = new Set(Array.isArray(selfDoc?.mutedChatIds) ? selfDoc.mutedChatIds : []);

    const otherUsers = chats
      .map(c => (c.participants || []).find(p => p && p._id.toString() !== req.user._id.toString()))
      .filter(Boolean);
    await applyDpPrivacyBatch(req.user._id, otherUsers);

    res.json(chats.map(c => {
      const rawOther = (c.participants || []).find(p => p && p._id.toString() !== req.user._id.toString());
      const isDeleted = !rawOther || !!rawOther.isDeactivated;
      const other = isDeleted
        ? { _id: 'deleted', name: 'Deleted Account', username: 'deleted_account', profilePic: '', verified: false, ownerBadge: false, isDeletedAccount: true }
        : rawOther;
      return {
        _id: c._id,
        otherUser: other,
        lastMessage: c.lastMessage ? decryptMessageObj(c.lastMessage) : c.lastMessage,
        updatedAt: c.updatedAt,
        disappearing24h: disMap.get(c._id.toString()) || false,
        isMuted: mutedSet.has(c._id.toString()),
        unreadCount: isDeleted ? 0 : (unreadMap[c._id.toString()] || 0)
      };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function storeMediaInMongo(buffer, mime, filename, mediaType) {
  const col = mongoose.connection.db.collection('chat_media');
  const doc = {
    data: buffer,
    mime: mime || 'application/octet-stream',
    name: filename || '',
    type: mediaType || 'file',
    size: buffer.length,
    createdAt: new Date()
  };
  const ins = await col.insertOne(doc);
  return {
    url: `/api/media/${ins.insertedId.toString()}`,
    publicId: ins.insertedId.toString(),
    type: mediaType || 'file',
    name: filename || '',
    size: buffer.length,
    mime: doc.mime
  };
}

app.get('/api/media/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).send('Invalid media ID');
    }
    const col = mongoose.connection.db.collection('chat_media');
    const doc = await col.findOne({ _id: new mongoose.Types.ObjectId(req.params.id) });
    if (!doc || !doc.data) return res.status(404).send('Media not found');

    const buf = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer || doc.data);
    const total = buf.length;
    const mime = doc.mime || 'application/octet-stream';

    res.setHeader('Content-Type', mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    if (doc.name) {
      const safeName = String(doc.name).replace(/[^a-zA-Z0-9._ -]/g, '_');
      res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    }

    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d*)-(\d*)/);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
        if (start >= total || start > end) {
          return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', end - start + 1);
        return res.end(buf.subarray(start, end + 1));
      }
    }
    res.setHeader('Content-Length', total);
    res.end(buf);
  } catch (err) {
    console.error('Media serve error:', err.message || err);
    res.status(500).send('Error serving media');
  }
});

app.post('/api/chat/upload', authMiddleware, async (req, res) => {
  try {
    const { dataUrl, type, filename } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string') {
      return res.status(400).json({ error: 'Missing media payload' });
    }
    const match = dataUrl.match(/^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/i);
    if (!match) {
      return res.status(400).json({ error: 'Invalid file format' });
    }
    const mime = match[1].toLowerCase();
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'Empty file' });
    if (buffer.length > 10 * 1024 * 1024) {
      return res.status(413).json({ error: 'File too large (max 10 MB)' });
    }

    let mediaType = type;
    if (!mediaType) {
      if (mime.startsWith('image/')) mediaType = 'image';
      else if (mime.startsWith('audio/')) mediaType = 'audio';
      else mediaType = 'file';
    }

    // For images, try Cloudinary with a fast 6s timeout; otherwise store immediately in MongoDB
    if (mediaType === 'image' && process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
      try {
        const cld = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Cloudinary timeout')), 6000);
          const stream = cloudinary.uploader.upload_stream(
            { folder: 'swarg_social/messages', resource_type: 'image', timeout: 6000 },
            (err, result) => { clearTimeout(timer); err ? reject(err) : resolve(result); }
          );
          stream.end(buffer);
        });
        if (cld && cld.secure_url) {
          return res.json({
            ok: true,
            media: { url: cld.secure_url, publicId: cld.public_id || '', type: 'image', name: filename || '', size: buffer.length, mime }
          });
        }
      } catch (cldErr) {
        console.warn('Cloudinary skipped, using MongoDB media store:', cldErr.message || cldErr);
      }
    }

    // Fast, guaranteed MongoDB media store -> tiny /api/media/:id URL (works for Photos, Voice Notes, PDFs, Songs!)
    const media = await storeMediaInMongo(buffer, mime, filename || '', mediaType);
    res.json({ ok: true, media });
  } catch (err) {
    console.error('Chat HTTP upload error:', err.message || err);
    res.status(500).json({ error: err.message || 'Upload failed' });
  }
});

app.post('/api/chats/:chatId/mute', authMiddleware, async (req, res) => {
  try {
    const chat = await Chat.findOne({ _id: req.params.chatId, participants: req.user._id }).lean();
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    const cid = chat._id.toString();
    const selfDoc = await User.collection.findOne({ _id: req.user._id }, { projection: { mutedChatIds: 1 } });
    const alreadyMuted = Array.isArray(selfDoc?.mutedChatIds) && selfDoc.mutedChatIds.includes(cid);
    const nextMuted = typeof req.body?.muted === 'boolean' ? req.body.muted : !alreadyMuted;
    await User.collection.updateOne(
      { _id: req.user._id },
      nextMuted ? { $addToSet: { mutedChatIds: cid } } : { $pull: { mutedChatIds: cid } }
    );
    res.json({ chatId: cid, muted: nextMuted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/chats/:chatId/disappearing', authMiddleware, async (req, res) => {
  try {
    const chat = await Chat.findOne({ _id: req.params.chatId, participants: req.user._id }).lean();
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    const enabled = !!req.body?.enabled;
    await Chat.collection.updateOne({ _id: chat._id }, { $set: { disappearing24h: enabled } });
    res.json({ chatId: chat._id, disappearing24h: enabled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/chats/:chatId/messages', authMiddleware, async (req, res) => {
  try {
    const chat = await Chat.findOne({ _id: req.params.chatId, participants: req.user._id }).lean();
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    const now = new Date();
    Message.collection.deleteMany({ chat: chat._id, expiresAt: { $lte: now } }).catch(() => {});
    const messages = await Message.find({
      chat: chat._id,
      deletedFor: { $ne: req.user._id },
      $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }]
    })
      .populate('sender', 'name username profilePic verified ownerBadge isDeactivated')
      .sort({ createdAt: 1 })
      .lean();
    await Message.updateMany(
      { chat: chat._id, readBy: { $ne: req.user._id } },
      { $addToSet: { readBy: req.user._id } }
    );
    const myIdStr = req.user._id.toString();
    for (const msg of messages) {
      if (msg.sender && msg.sender._id.toString() !== myIdStr) {
        io.to(msg.sender._id.toString()).emit('message read', { messageId: msg._id });
      }
    }
    res.json(messages.map(m => {
      const dm = decryptMessageObj(m);
      return {
        ...dm,
        sender: (dm.sender && !dm.sender.isDeactivated)
          ? dm.sender
          : { _id: 'deleted', name: 'Deleted Account', username: 'deleted_account', profilePic: '', isDeletedAccount: true }
      };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/groups/:groupId/messages', authMiddleware, async (req, res) => {
  try {
    const group = await Group.findOne({ _id: req.params.groupId, members: req.user._id }).lean();
    if (!group) return res.status(404).json({ error: 'Group not found' });
    const messages = await Message.find({ group: group._id })
      .populate('sender', 'name username profilePic verified ownerBadge')
      .sort({ createdAt: 1 })
      .lean();
    await Message.updateMany(
      { group: group._id, readBy: { $ne: req.user._id } },
      { $addToSet: { readBy: req.user._id } }
    );
    res.json(messages.filter(m => m.sender).map(m => decryptMessageObj(m)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/messages/:messageId', authMiddleware, async (req, res) => {
  try {
    const mode = (req.query.mode || req.body?.mode || 'everyone').toLowerCase();
    const message = await Message.findById(req.params.messageId);
    if (!message) return res.status(404).json({ error: 'Message not found' });

    if (mode === 'me') {
      await Message.updateOne({ _id: message._id }, { $addToSet: { deletedFor: req.user._id } });
      return res.json({ message: 'Deleted for you', mode: 'me', messageId: message._id });
    }

    // Delete for everyone (sender, owner, or group admin)
    if (message.sender.toString() === req.user._id.toString() || isOwnerUser(req.user)) {
      // allowed
    } else if (message.group) {
      const group = await Group.findById(message.group);
      if (!group) return res.status(404).json({ error: 'Group not found' });
      if (!group.admins.some(a => a.toString() === req.user._id.toString()) && group.owner.toString() !== req.user._id.toString()) {
        return res.status(403).json({ error: 'Not authorized' });
      }
    } else {
      return res.status(403).json({ error: 'You can only delete your own messages for everyone' });
    }

    message.deletedForEveryone = true;
    message.content = '';
    message.media = [];
    await message.save();

    if (message.group) {
      io.to(`group_${message.group}`).emit('message deleted', { messageId: message._id, mode: 'everyone' });
    } else if (message.chat) {
      const chat = await Chat.findById(message.chat);
      if (chat) {
        chat.participants.forEach(p => io.to(p.toString()).emit('message deleted', { messageId: message._id, mode: 'everyone' }));
      }
    }
    res.json({ message: 'Deleted for everyone', mode: 'everyone', messageId: message._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/chats/:chatId', authMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.chatId)) {
      return res.status(400).json({ error: 'Invalid chat ID' });
    }
    const chat = await Chat.findOne({ _id: req.params.chatId, participants: req.user._id }).populate('participants', '_id isDeactivated');
    if (!chat) return res.status(404).json({ error: 'Chat not found' });

    const other = (chat.participants || []).find(p => p && p._id.toString() !== req.user._id.toString());
    const otherMissing = !other;
    // Mark all messages in this chat as deletedFor this user
    await Message.updateMany({ chat: chat._id }, { $addToSet: { deletedFor: req.user._id } });

    if (otherMissing) {
      // Permanently purge orphaned chat with already-deleted user
      await Message.deleteMany({ chat: chat._id });
      await Chat.deleteOne({ _id: chat._id });
    } else {
      await Chat.collection.updateOne({ _id: chat._id }, { $addToSet: { deletedBy: req.user._id } });
    }
    res.json({ ok: true, message: 'Chat deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages/:messageId/react', authMiddleware, async (req, res) => {
  try {
    const { emoji } = req.body;
    if (!mongoose.Types.ObjectId.isValid(req.params.messageId)) {
      return res.status(400).json({ error: 'Invalid message ID' });
    }
    const msgId = new mongoose.Types.ObjectId(req.params.messageId);
    const rawMsg = await Message.collection.findOne({ _id: msgId });
    if (!rawMsg) return res.status(404).json({ error: 'Message not found' });

    let reactions = Array.isArray(rawMsg.reactions) ? [...rawMsg.reactions] : [];
    const myIdStr = req.user._id.toString();
    const existingIdx = reactions.findIndex(r => r.user && r.user.toString() === myIdStr);

    if (existingIdx !== -1) {
      if (reactions[existingIdx].emoji === emoji) {
        reactions.splice(existingIdx, 1);
      } else {
        reactions[existingIdx].emoji = emoji;
      }
    } else {
      reactions.push({ user: req.user._id, emoji });
    }
    await Message.collection.updateOne({ _id: msgId }, { $set: { reactions } });

    if (rawMsg.chat) {
      const chat = await Chat.findById(rawMsg.chat).lean();
      if (chat) {
        chat.participants.forEach(p => {
          io.to(p.toString()).emit('message reaction', { messageId: rawMsg._id, reactions });
        });
      }
    } else if (rawMsg.group) {
      io.to(`group_${rawMsg.group}`).emit('message reaction', { messageId: rawMsg._id, reactions });
    }
    res.json({ reactions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Catch-all
// Public Single Post Preview API (No Login Required — Instagram Style)
app.get('/api/public/posts/:postId', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.postId)) {
      return res.status(404).json({ error: 'Post not found' });
    }
    const post = await Post.findById(req.params.postId)
      .populate('user', 'name username profilePic verified ownerBadge isDeactivated')
      .lean();
    if (!post || !post.user || post.user.isDeactivated || post.visibility === 'private') {
      return res.status(404).json({ error: 'This post is private or no longer available.' });
    }
    Post.updateOne({ _id: post._id }, { $inc: { views: 1 } }).catch(() => {});
    res.json({
      _id: post._id,
      content: post.content || '',
      media: post.media || [],
      likesCount: (post.likes || []).length,
      commentsCount: (post.comments || []).length,
      views: (post.views || 0) + 1,
      createdAt: post.createdAt,
      user: {
        name: post.user.name,
        username: post.user.username,
        profilePic: post.user.profilePic || '',
        verified: !!post.user.verified,
        ownerBadge: !!post.user.ownerBadge
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load post' });
  }
});

// Shareable Public Post Page with OpenGraph Preview for WhatsApp/Telegram
app.get('/p/:postId', async (req, res) => {
  try {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    let html = fs.readFileSync(htmlPath, 'utf8');
    if (mongoose.Types.ObjectId.isValid(req.params.postId)) {
      const post = await Post.findById(req.params.postId)
        .populate('user', 'name username isDeactivated')
        .lean();
      if (post && post.user && !post.user.isDeactivated && post.visibility !== 'private') {
        const title = `${post.user.name} (@${post.user.username}) on Swarg Social`;
        const desc = (post.content || 'View this post on Swarg Social').replace(/["<>]/g, '').slice(0, 150);
        const img = (post.media && post.media[0]?.url) || '';
        const ogTags = `
  <meta property="og:title" content="${title.replace(/"/g, '&quot;')}">
  <meta property="og:description" content="${desc}">
  ${img ? `<meta property="og:image" content="${img}">` : ''}
  <meta property="og:type" content="article">`;
        html = html.replace('</head>', ogTags + '\n</head>');
      }
    }
    res.send(html);
  } catch {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
