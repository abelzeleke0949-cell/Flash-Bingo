const mongoose = require('mongoose');

// Player-to-player balance transfer (bot "Transfer 🔄" button). Saved as
// 'pending' before any money moves, so a crash between the sender's debit and
// the receiver's credit leaves a record the admin can find and settle.
const transferSchema = new mongoose.Schema({
    fromId: { type: String, required: true },
    toId: { type: String, required: true },
    fromName: { type: String },
    toName: { type: String },
    amount: { type: Number, required: true },
    // How much of `amount` was locked bonus money; it stays bonus for the receiver
    bonusAmount: { type: Number, default: 0 },
    // Birr of the sender's bonus play requirement (bonusPlayRemaining) moved to the receiver
    playMoved: { type: Number, default: 0 },
    // pending -> completed; failed = sender's debit didn't go through;
    // refunded = receiver couldn't be credited, so the sender got it back
    status: { type: String, enum: ['pending', 'completed', 'failed', 'refunded'], default: 'pending' },
    createdAt: { type: Date, default: Date.now }
});

transferSchema.index({ fromId: 1, createdAt: -1 });
transferSchema.index({ toId: 1, createdAt: -1 });

module.exports = mongoose.model('Transfer', transferSchema);
