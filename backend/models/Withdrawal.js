const mongoose = require('mongoose');

const withdrawalSchema = new mongoose.Schema({
    telegramId: { type: String, required: true },
    username: { type: String },
    amount: { type: Number, default: 0 }, // Amount requested or user's balance at request time
    // 'CBE Wallet' is kept in the enum only for backward compatibility with
    // already-existing withdrawal records — it's no longer offered as an
    // option in the bot (replaced by 'Other Bank'), but keeping it here lets
    // any old pending 'CBE Wallet' requests still be approved/rejected
    // without failing Mongoose's full-document validation on save().
    method: { type: String, enum: ['Telebirr', 'CBE Account', 'CBE Wallet', 'Other Bank'], required: true },
    accountDetail: { type: String, required: true }, // Phone number or Bank account number
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' },
    // Which wallet the money came from. 'player' requests froze game balance
    // (frozenBalance); 'agent' requests already deducted agentBalance. Older
    // records have no value and are player withdrawals, so always match
    // player rows with { source: { $ne: 'agent' } }.
    source: { type: String, enum: ['player', 'agent'], default: 'player' },
    adminComment: { type: String },
    createdAt: { type: Date, default: Date.now },
    processedAt: { type: Date }
});

// Index for pending withdrawal queue
withdrawalSchema.index({ status: 1, createdAt: -1 });

// Index for user's withdrawals
withdrawalSchema.index({ telegramId: 1, createdAt: -1 });

module.exports = mongoose.model('Withdrawal', withdrawalSchema);
