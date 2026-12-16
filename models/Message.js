const mongoose = require('mongoose');

const mediaItemSchema = new mongoose.Schema({
  url: { type: String },
  publicId: { type: String },
  type: { type: String },
  name: { type: String },
  size: { type: Number },
  mime: { type: String },
  duration: { type: Number }
}, { _id: false });

const messageSchema = new mongoose.Schema({
  chat: { type: mongoose.Schema.Types.ObjectId, ref: 'Chat' },
  group: { type: mongoose.Schema.Types.ObjectId, ref: 'Group' },
  sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  content: { type: String, trim: true },
  media: [mediaItemSchema],
  readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  deletedFor: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  deletedForEveryone: { type: Boolean, default: false },
  replyTo: {
    messageId: { type: String },
    senderName: { type: String },
    text: { type: String }
  },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Message', messageSchema);
