const mongoose = require('mongoose');

// Daily streak and weekly cashback — see services/rewardsService.js.

// Settings, edited from the admin dashboard's Rewards tab. One document (key 'current').
const rewardSettingsSchema = new mongoose.Schema({
    key: { type: String, default: 'current', unique: true },
    streak: {
        enabled: { type: Boolean, default: false },
        // Bonus birr for day 1..7 of a streak; after day 7 it starts again at day 1
        amounts: { type: [Number], default: [2, 3, 5, 5, 7, 10, 15] }
    },
    cashback: {
        enabled: { type: Boolean, default: false },
        percent: { type: Number, default: 5 },
        // When it pays, in Ethiopia time (UTC+3): weekday 0 = Sunday .. 6 = Saturday
        weekday: { type: Number, default: 1 },
        hour: { type: Number, default: 10 },
        // A player's real-money loss for the week must be at least this to get any
        minLoss: { type: Number, default: 50 },
        // Most one player can get in one week; 0 = no maximum
        maxCashback: { type: Number, default: 500 },
        // Telegram text; {amount}, {percent} and {loss} are filled in
        message: { type: String, default: '' },
        // When it was last switched on: payouts due before this are skipped, so
        // switching it on mid-week doesn't pay last week straight away
        activeSince: { type: Date }
    },
    // Spin the wheel (services/wheelService.js): one spin per real depositor
    // each time it's switched on
    wheel: {
        enabled: { type: Boolean, default: false },
        // The slices, in order around the wheel; weight = relative chance
        prizes: {
            type: [new mongoose.Schema({ label: String, amount: Number, weight: Number }, { _id: false })],
            default: undefined
        },
        // Most this switch-on may pay in total; 0 = no limit
        budget: { type: Number, default: 2000 },
        // Telegram text sent to real depositors when it's switched on
        message: { type: String, default: '' },
        // A new id each time it's switched on — a player spins once per id
        campaignId: { type: String },
        startedAt: { type: Date },
        // Paid out so far in this switch-on
        paid: { type: Number, default: 0 }
    }
});

// One player's spin in one switch-on (unique: once per switch-on)
const wheelSpinSchema = new mongoose.Schema({
    campaignId: { type: String, required: true },
    telegramId: { type: String, required: true },
    prizeIndex: { type: Number },
    label: { type: String },
    amount: { type: Number, default: 0 },
    status: { type: String, enum: ['spinning', 'paid'], default: 'spinning' },
    createdAt: { type: Date, default: Date.now }
});
wheelSpinSchema.index({ campaignId: 1, telegramId: 1 }, { unique: true });

// A player's current streak
const playerStreakSchema = new mongoose.Schema({
    telegramId: { type: String, required: true, unique: true },
    lastDay: { type: String, required: true }, // 'YYYY-MM-DD', Ethiopia time
    streak: { type: Number, default: 1 },      // 1..7
    totalEarned: { type: Number, default: 0 }
});

// Per player per day (Ethiopia time): real money spent on cards in rounds
// that started that day, and what they won. Cashback is worked out from these.
const playerDayStatsSchema = new mongoose.Schema({
    telegramId: { type: String, required: true },
    day: { type: String, required: true },
    realSpent: { type: Number, default: 0 },
    won: { type: Number, default: 0 }
});
playerDayStatsSchema.index({ telegramId: 1, day: 1 }, { unique: true });
playerDayStatsSchema.index({ day: 1 });

// One weekly cashback run; `periodEnd` (last day of the week it covers) is
// unique, so a week can only be paid once
const cashbackRunSchema = new mongoose.Schema({
    periodStart: { type: String, required: true },
    periodEnd: { type: String, required: true, unique: true },
    percent: Number,
    startedAt: { type: Date, default: Date.now },
    finishedAt: Date,
    players: { type: Number, default: 0 },
    total: { type: Number, default: 0 }
});

// One player's cashback for one week (unique: paid at most once)
const cashbackPayoutSchema = new mongoose.Schema({
    telegramId: { type: String, required: true },
    periodEnd: { type: String, required: true },
    loss: Number,
    amount: Number,
    status: { type: String, enum: ['pending', 'paid', 'failed'], default: 'pending' },
    paidAt: Date
});
cashbackPayoutSchema.index({ telegramId: 1, periodEnd: 1 }, { unique: true });

module.exports = {
    RewardSettings: mongoose.model('RewardSettings', rewardSettingsSchema),
    PlayerStreak: mongoose.model('PlayerStreak', playerStreakSchema),
    PlayerDayStats: mongoose.model('PlayerDayStats', playerDayStatsSchema),
    CashbackRun: mongoose.model('CashbackRun', cashbackRunSchema),
    CashbackPayout: mongoose.model('CashbackPayout', cashbackPayoutSchema),
    WheelSpin: mongoose.model('WheelSpin', wheelSpinSchema)
};
