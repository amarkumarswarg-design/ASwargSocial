require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const mongoose = require('mongoose');
const socketIo = require('socket.io');
const jwt = require('jsonwebtoken');
const cloudinary = require('cloudinary').v2;
const crypto = require('crypto');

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

const app = express();
const server = http.createServer(app);
const io = socketIo(server, { cors: { origin: '*' } });

// Track online users (declared before Socket.io handlers to avoid TDZ ReferenceError)
const onlineUsers = new Map(); // userId -> socketId

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// Serve service worker cleanly if present
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

mongoose.connect(process.env.MONGO_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
  connectTimeoutMS: 30000,
  socketTimeoutMS: 45000
}).then(() => console.log('✅ MongoDB connected'))
  .catch(err => console.error('❌ MongoDB connection error:', err));

const JWT_SECRET = process.env.JWT_SECRET;

// ========== Helpers ==========
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function generateSSN() {
  const counter = await Counter.findOneAndUpdate(
    { name: 'ssn' },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return `+1(212)908-${counter.seq.toString().padStart(4, '0')}`;
}

function generateToken(user) {
  return jwt.sign(
    { id: user._id, username: user.username, isBroadcast: user.isBroadcast },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

const authMiddleware = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token provided' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findById(decoded.id).select('-password');
    if (!user) return res.status(401).json({ error: 'Invalid token' });
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// ========== Health Check (Lightweight for uptime monitors / fast wake-up) ==========
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    dbState: mongoose.connection.readyState
  });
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

  // Track online status
  onlineUsers.set(socket.userId, socket.id);
  io.emit('user online', { userId: socket.userId });

  socket.on('join group', (groupId) => socket.join(`group_${groupId}`));
  socket.on('leave group', (groupId) => socket.leave(`group_${groupId}`));

  socket.on('private message', async (data) => {
    try {
      const { to, content, media } = data;
      if (!to || (!content && (!media || !media.length))) return;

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
              console.error('Chat media upload error:', uploadErr);
            }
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
      const message = new Message({
        chat: chat._id,
        sender: socket.userId,
        content: content || '',
        media: processedMedia,
        readBy: [socket.userId]
      });
      await message.save();
      chat.lastMessage = message._id;
      chat.updatedAt = Date.now();
      await chat.save();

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
        content: message.content,
        media: message.media,
        createdAt: message.createdAt,
        status: 'sent'
      };
      io.to(to).emit('private message', payload);
      socket.emit('message sent', { _id: message._id, chatId: chat._id, createdAt: message.createdAt });

      if (to.toString() !== socket.userId.toString()) {
        const notification = new Notification({
          user: to,
          type: 'message',
          from: socket.userId,
          message: `New message from ${message.sender.name}`
        });
        await notification.save();
        io.to(to).emit('new notification', { notification });
      }
    } catch (err) {
      console.error('Socket private message error:', err);
    }
  });

  socket.on('group message', async (data) => {
    try {
      const { groupId, content, media } = data;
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
          } else if (item.url) {
            processedMedia.push(item);
          }
        }
      }

      const message = new Message({
        group: groupId,
        sender: socket.userId,
        content: content || '',
        media: processedMedia,
        readBy: [socket.userId]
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
        content: message.content,
        media: message.media,
        createdAt: message.createdAt,
        groupId
      });
      socket.emit('message sent', { _id: message._id, groupId, createdAt: message.createdAt });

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
        inserted.forEach(n => io.to(n.user.toString()).emit('new notification', { notification: n }));
      }
    } catch (err) {
      console.error('Socket group message error:', err);
    }
  });

  socket.on('disconnect', () => {
    console.log('🔌 Socket disconnected:', socket.userId);
    onlineUsers.delete(socket.userId);
    io.emit('user offline', { userId: socket.userId });
  });
});

// ========== API Routes ==========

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

    // Send welcome notification from broadcast account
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
    res.json({ user: { ...user.toObject(), password: undefined }, token: generateToken(user) });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// One-Click Guest / AI Demo Mode login
app.post('/api/auth/guest', async (req, res) => {
  try {
    let guest = await User.findOne({ username: 'guest_demo' });
    if (!guest) {
      const ssn = await generateSSN();
      guest = new User({
        name: 'Guest Explorer',
        username: 'guest_demo',
        password: crypto.randomBytes(16).toString('hex'),
        ssn,
        bio: 'Exploring Swarg Social in Guest / AI Demo Mode.',
        verified: false,
        ownerBadge: false
      });
      await guest.save();
    }
    res.json({
      user: { ...guest.toObject(), password: undefined, isGuest: true },
      token: generateToken(guest)
    });
  } catch (err) {
    console.error('Guest login error:', err);
    res.status(500).json({ error: 'Unable to start guest session' });
  }
});

app.get('/api/auth/me', authMiddleware, (req, res) => res.json(req.user));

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

    const [followersCount, followingCount, isFollowing, postsCount] = await Promise.all([
      Follow.countDocuments({ following: user._id }),
      Follow.countDocuments({ follower: user._id }),
      Follow.exists({ follower: req.user._id, following: user._id }),
      Post.countDocuments({ user: user._id })
    ]);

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

    res.json({
      ...user.toObject(),
      followersCount,
      followingCount,
      isFollowing: !!isFollowing,
      postsCount
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/users/me', authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    const { name, username, password, profilePic, bio, work, education, location, relationship, privacy } = req.body;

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

    user.updatedAt = Date.now();
    await user.save();
    res.json({ ...user.toObject(), password: undefined });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/users/me', authMiddleware, async (req, res) => {
  try {
    if (req.user.username === 'guest_demo') {
      return res.status(403).json({ error: 'Guest demo account cannot be deleted' });
    }
    const { password } = req.body;
    const userWithPass = await User.findById(req.user._id);
    if (!userWithPass || !(await userWithPass.comparePassword(password))) {
      return res.status(400).json({ error: 'Invalid password' });
    }
    if (userWithPass.profilePicPublicId) {
      cloudinary.uploader.destroy(userWithPass.profilePicPublicId).catch(() => {});
    }
    const posts = await Post.find({ user: req.user._id }).lean();
    for (const post of posts) {
      for (const m of (post.media || [])) {
        if (m.publicId) cloudinary.uploader.destroy(m.publicId).catch(() => {});
      }
    }
    await Promise.all([
      Post.deleteMany({ user: req.user._id }),
      Story.deleteMany({ user: req.user._id }),
      Follow.deleteMany({ $or: [{ follower: req.user._id }, { following: req.user._id }] }),
      Message.deleteMany({ sender: req.user._id }),
      Chat.deleteMany({ participants: req.user._id }),
      Group.updateMany(
        { members: req.user._id },
        { $pull: { members: req.user._id, admins: req.user._id } }
      ),
      Contact.deleteMany({ $or: [{ owner: req.user._id }, { contact: req.user._id }] }),
      Notification.deleteMany({ $or: [{ user: req.user._id }, { from: req.user._id }] }),
      User.findByIdAndDelete(req.user._id)
    ]);
    res.json({ message: 'Account deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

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
app.post('/api/broadcast', authMiddleware, async (req, res) => {
  try {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    if (req.user.username !== 'amar') {
      return res.status(403).json({ error: 'Only Amar can broadcast' });
    }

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

    io.emit('system notification', { message, from: 'Swarg Social' });
    res.json({ success: true, message: 'Broadcast sent' });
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

// ---- Notifications ----
app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    const notifications = await Notification.find({ user: req.user._id })
      .populate('from', 'name username profilePic verified ownerBadge')
      .populate('post', 'content media')
      .populate('group', 'name dp')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    // Filter out any orphaned post notifications whose post was deleted
    const cleanNotifs = notifications.filter(n => {
      if ((n.type === 'like' || n.type === 'comment' || n.type === 'post') && n.post === null) {
        return false;
      }
      return true;
    });
    res.json(cleanNotifs);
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

app.post('/api/notifications/read-all', authMiddleware, async (req, res) => {
  try {
    await Notification.updateMany({ user: req.user._id, read: false }, { read: true });
    res.json({ message: 'All marked as read' });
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
    res.json(groups);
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
    res.json(stories.filter(s => s.user));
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

app.delete('/api/stories/:storyId', authMiddleware, async (req, res) => {
  try {
    const story = await Story.findById(req.params.storyId);
    if (!story) return res.status(404).json({ error: 'Story not found' });
    if (story.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    if (story.media?.publicId) cloudinary.uploader.destroy(story.media.publicId).catch(() => {});
    await story.deleteOne();
    res.json({ message: 'Story deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Posts (Static routes like /bookmarks BEFORE /:postId!) ----
app.post('/api/posts', authMiddleware, async (req, res) => {
  try {
    const { content, media } = req.body;
    if (!content?.trim() && (!media || !media.length)) {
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
    const post = new Post({ user: req.user._id, content: (content || '').trim(), media: processedMedia });
    await post.save();
    await post.populate('user', 'name username profilePic verified ownerBadge');

    // Notify followers asynchronously so response returns fast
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

    res.status(201).json(post);
  } catch (err) {
    console.error('Post creation error:', err);
    res.status(500).json({ error: 'Failed to create post' });
  }
});

app.get('/api/posts/feed', authMiddleware, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(20, parseInt(req.query.limit) || 10);
    const posts = await Post.find()
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('user', 'name username profilePic verified ownerBadge')
      .populate('comments.user', 'name username profilePic verified ownerBadge')
      .lean();

    const validPosts = posts.filter(p => p.user);
    const userIds = validPosts.map(p => p.user._id);
    const follows = await Follow.find({ follower: req.user._id, following: { $in: userIds } }).lean();
    const followingSet = new Set(follows.map(f => f.following.toString()));

    validPosts.forEach(p => {
      p.user.isFollowing = followingSet.has(p.user._id.toString());
    });

    res.json(validPosts);
  } catch (err) {
    console.error('Feed error:', err);
    res.status(500).json({ error: 'Server error' });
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
    res.json(
      posts
        .filter(p => p.user)
        .map(p => ({
          ...p,
          user: { ...p.user, isFollowing: followingSet.has(p.user._id.toString()) }
        }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/posts/user/:userId', authMiddleware, async (req, res) => {
  try {
    const posts = await Post.find({ user: req.params.userId })
      .sort({ createdAt: -1 })
      .populate('user', 'name username profilePic verified ownerBadge')
      .populate('comments.user', 'name username profilePic verified ownerBadge')
      .lean();
    res.json(posts.filter(p => p.user));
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
    await post.populate('user', 'name username profilePic verified ownerBadge');
    res.json(post);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update post' });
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
    if (comment.user.toString() !== req.user._id.toString() && post.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    post.comments.pull(req.params.commentId);
    await post.save();
    res.json({ message: 'Deleted' });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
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
    if (post.user.toString() !== req.user._id.toString()) {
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
    const chats = await Chat.find({ participants: req.user._id })
      .populate('participants', 'name username profilePic verified ownerBadge')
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

    res.json(chats.map(c => {
      const other = (c.participants || []).find(p => p && p._id.toString() !== req.user._id.toString());
      return {
        _id: c._id,
        otherUser: other,
        lastMessage: c.lastMessage,
        updatedAt: c.updatedAt,
        unreadCount: unreadMap[c._id.toString()] || 0
      };
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/chats/:chatId/messages', authMiddleware, async (req, res) => {
  try {
    const chat = await Chat.findOne({ _id: req.params.chatId, participants: req.user._id }).lean();
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    const messages = await Message.find({ chat: chat._id })
      .populate('sender', 'name username profilePic verified ownerBadge')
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
    res.json(messages.filter(m => m.sender));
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
    res.json(messages.filter(m => m.sender));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/messages/:messageId', authMiddleware, async (req, res) => {
  try {
    const message = await Message.findById(req.params.messageId);
    if (!message) return res.status(404).json({ error: 'Message not found' });
    if (message.sender.toString() === req.user._id.toString()) {
      // sender can delete
    } else if (message.group) {
      const group = await Group.findById(message.group);
      if (!group) return res.status(404).json({ error: 'Group not found' });
      if (!group.admins.some(a => a.toString() === req.user._id.toString()) && group.owner.toString() !== req.user._id.toString()) {
        return res.status(403).json({ error: 'Not authorized' });
      }
    } else {
      return res.status(403).json({ error: 'Not authorized' });
    }
    await message.deleteOne();
    if (message.group) {
      io.to(`group_${message.group}`).emit('message deleted', { messageId: message._id });
    } else if (message.chat) {
      const chat = await Chat.findById(message.chat).lean();
      if (chat) {
        chat.participants.forEach(p => {
          io.to(p.toString()).emit('message deleted', { messageId: message._id });
        });
      }
    }
    res.json({ message: 'Message deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== Message Reactions ==========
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
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
