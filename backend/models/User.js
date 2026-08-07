const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
    telegramId: { type: String, required: true, unique: true },
    username: { type: String },
    phoneNumber: { type: String },
    balance: { type: Number, default: 0 },
    frozenBalance: { type: Number, default: 0 }, // Amount locked for pending withdrawals
    referredBy: { type: String }, // Telegram ID of referrer
    referralCount: { type: Number, default: 0 },
    rewardsClaimedCount: { type: Number, default: 0 },
    registeredAt: { type: Date, default: Date.now }
});

// Index for referral queries
userSchema.index({ referredBy: 1 });

// Virtual for total balance (available + frozen)
userSchema.virtual('totalBalance').get(function() {
    return (this.balance || 0) + (this.frozenBalance || 0);
});

module.exports = mongoose.model('User', userSchema);
