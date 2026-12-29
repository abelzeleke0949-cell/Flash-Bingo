const mongoose = require('mongoose');

// What a player's account held when an admin deleted it. Kept so that someone
// who registers again after being deleted doesn't get the new-player bonuses
// or count as a new invite a second time, and so a mistaken deletion can be
// put right by hand.
const deletedPlayerSchema = new mongoose.Schema({
    telegramId: { type: String, required: true, unique: true },
    username: { type: String },
    phoneNumber: { type: String },   // set = they had registered (and got the welcome bonus)
    balance: { type: Number, default: 0 },
    bonusBalance: { type: Number, default: 0 },
    agentBalance: { type: Number, default: 0 },
    totalDeposited: { type: Number, default: 0 },
    firstDepositBonusPending: { type: Boolean, default: false },
    referredBy: { type: String },
    registeredAt: { type: Date },
    deletedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('DeletedPlayer', deletedPlayerSchema);
