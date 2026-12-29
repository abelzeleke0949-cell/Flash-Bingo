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
    // True from registration until the player's first deposit, which gets the
    // first-deposit bonus (see promotionService.applyDepositBonus). Players
    // who registered before the offer existed never have it.
    firstDepositBonusPending: { type: Boolean, default: false },
    // Birr of cards the player still has to play before any withdrawal: set
    // to the first-deposit bonus when it's paid, counted down by the cards
    // they play (promotionService.recordBonusPlay).
    bonusPlayRemaining: { type: Number, default: 0 },
    // Promotion.campaign of the last promotion whose deposit bonus this player
    // got — one bonus per promotion; the next one comes with the next campaign
    promoBonusCampaign: { type: Number },
    // Telegram ID of the inviter. Set only when the user is first created
    // (main bot /start payload), never overwritten afterwards.
    referredBy: { type: String },
    referralCount: { type: Number, default: 0 }, // invitees who completed registration
    // Agent revenue-share program (see services/agentService.js). Agents are
    // ordinary players who opted in via the agent bot. agentBalance is their
    // commission wallet, kept separate from the game balance above.
    isAgent: { type: Boolean, default: false },
    agentBalance: { type: Number, default: 0 },
    rewardsClaimedCount: { type: Number, default: 0 },
    // Set when the player blocks the bot (Telegram says so at once) or when a
    // broadcast can't reach them (they deleted their Telegram account). Later
    // broadcasts skip them. Cleared when they come back. See services/leftPlayers.js.
    botBlocked: { type: Boolean },
    // When that was noticed; missing for players marked before it was recorded
    botBlockedAt: { type: Date },
    registeredAt: { type: Date, default: Date.now },
    // Robot player flag. Bots are ordinary User docs (synthetic telegramId,
    // real balance flowing through the same walletService functions as
    // humans) so game/payout math treats them identically to real players.
    // Admin views and public player counts filter these out explicitly.
    isBot: { type: Boolean, default: false },
    // Which stake room this bot is dedicated to (undefined for real users).
    // Needed so the bot pool for a room survives server restarts instead of
    // spawning fresh duplicate bot accounts on every deploy.
    botStake: { type: Number }
});

// Index for referral queries
userSchema.index({ referredBy: 1 });
// Admin "new players today" list
userSchema.index({ registeredAt: -1 });

// Virtual for total balance (available + frozen)
userSchema.virtual('totalBalance').get(function() {
    return (this.balance || 0) + (this.frozenBalance || 0);
});

module.exports = mongoose.model('User', userSchema);
