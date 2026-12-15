const mongoose = require('mongoose');

const callLogSchema = new mongoose.Schema({
  caller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  callee: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  callType: { type: String, enum: ['audio', 'video'], default: 'audio' },
  status: {
    type: String,
    enum: ['ringing', 'answered', 'missed', 'declined', 'no_answer', 'cancelled', 'busy'],
    default: 'ringing'
  },
  startedAt: { type: Date, default: Date.now, index: true },
  answeredAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  durationSec: { type: Number, default: 0 },
  seenByCallee: { type: Boolean, default: false }
}, { timestamps: true });

callLogSchema.index({ caller: 1, startedAt: -1 });
callLogSchema.index({ callee: 1, startedAt: -1 });

module.exports = mongoose.model('CallLog', callLogSchema);
