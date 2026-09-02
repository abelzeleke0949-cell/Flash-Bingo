const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
    telegramId: { type: String, required: true, unique: true },
    username: { type: String },
    phoneNumber: { type: String },
    // CBE account the player deposits FROM, self-registered so the SMS
    // webhook can auto-match a CBE deposit notification (which only reveals
    // a masked sender account, not a phone number) the same way Telebirr
    // deposits are matched by phone number.
    cbeAccountNumber: { type: String },
    balance: { type: Number, default: 0 },
    bonusBalance: { type: Number, default: 0 }, // Portion of balance that is bonus (non-withdrawable until deposit)
    frozenBalance: { type: Number, default: 0 }, // Amount locked for pending withdrawals
    // Lifetime sum of real money deposited (SMS auto-claims + admin top-ups).
    // Never decreases — used only to cap how much of `balance` (which also
    // mixes in bonuses/winnings) is actually withdrawable. See walletService.creditDeposit().
    totalDeposited: { type: Number, default: 0 },
    // Lifetime sum of withdrawable winnings — each game win credits a fixed
    // percentage of the payout here (see WIN_WITHDRAWABLE_PERCENT), so players
    // can cash out a share of what they win without needing a real deposit.
    withdrawableWinnings: { type: Number, default: 0 },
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
