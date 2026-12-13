const mongoose = require('mongoose');

// Ludo (ludo/ludoManager.js). Settings are edited from the admin dashboard's
// Ludo tab; one document (key 'current').
const ludoSettingsSchema = new mongoose.Schema({
    key: { type: String, default: 'current', unique: true },
    enabled: { type: Boolean, default: false },
    stakes: { type: [Number], default: [10, 20, 50, 100] },
    commissionPercent: { type: Number, default: 0 } // no commission for now; set it in the dashboard
});

// One table: its seats, the money, and (while playing) the board. Saved as
// the game goes, so the history and the money are always on record.
const ludoTableSchema = new mongoose.Schema({
    stake: { type: Number, required: true },
    size: { type: Number, enum: [2, 4], required: true },
    status: { type: String, enum: ['waiting', 'playing', 'finished', 'cancelled'], default: 'waiting' },
    players: [{
        _id: false,
        telegramId: String,
        name: String,
        seat: Number,
        realFraction: Number,     // part of the stake paid with real money
        left: { type: Boolean, default: false },
        missedTurns: { type: Number, default: 0 }
    }],
    tokens: { type: mongoose.Schema.Types.Mixed },
    turnSeat: Number,
    moves: { type: Number, default: 0 },
    pot: { type: Number, default: 0 },
    commissionPercent: Number,
    commission: { type: Number, default: 0 },
    prize: { type: Number, default: 0 },
    winner: { type: String },
    endReason: { type: String },  // 'tokens' | 'last-player' | 'cancelled' | 'server-restart'
    createdAt: { type: Date, default: Date.now },
    startedAt: Date,
    finishedAt: Date
});
ludoTableSchema.index({ status: 1, createdAt: -1 });
ludoTableSchema.index({ 'players.telegramId': 1, status: 1 });

module.exports = {
    LudoSettings: mongoose.model('LudoSettings', ludoSettingsSchema),
    LudoTable: mongoose.model('LudoTable', ludoTableSchema)
};
