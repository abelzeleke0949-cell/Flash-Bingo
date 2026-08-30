const mongoose = require('mongoose');

const withdrawalSchema = new mongoose.Schema({
    telegramId: { type: String, required: true },
    username: { type: String },
    amount: { type: Number, default: 0 }, // Amount requested or user's balance at request time
    method: { type: String, enum: ['Telebirr', 'CBE Account', 'CBE Wallet'], required: true },
    accountDetail: { type: String, required: true }, // Phone number or Bank account number
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' },
    adminComment: { type: String },
    createdAt: { type: Date, default: Date.now },
    processedAt: { type: Date }
});

// Index for pending withdrawal queue
withdrawalSchema.index({ status: 1, createdAt: -1 });

// Index for user's withdrawals
withdrawalSchema.index({ telegramId: 1, createdAt: -1 });

module.exports = mongoose.model('Withdrawal', withdrawalSchema);
