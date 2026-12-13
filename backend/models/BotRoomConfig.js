const mongoose = require('mongoose');

// Per-stake robot-player settings, managed from the admin dashboard.
// Disabled and botCount 0 by default so nothing spends money until an
// admin explicitly opts a room in.
const botRoomConfigSchema = new mongoose.Schema({
    stake: { type: Number, required: true, unique: true },
    enabled: { type: Boolean, default: false },
    botCount: { type: Number, default: 0 },
    // Optional range: when both are set the round picks a random count
    // between botCountMin and botCountMax (inclusive) so the pot size
    // varies naturally game after game without manual changes.
    // botCount stays as the pool ceiling — it must be >= botCountMax.
    botCountMin: { type: Number, default: null },
    botCountMax: { type: Number, default: null },
    topUpAmount: { type: Number, default: 1000 },
    // Per-room bot reaction speed (ms). Lower = faster bots.
    // Defaults match the BOT_MARK_DELAY_MS / BOT_CLAIM_DELAY_MS constants.
    markDelayMin:  { type: Number, default: 0  },
    markDelayMax:  { type: Number, default: 20 },
    claimDelayMin: { type: Number, default: 0  },
    claimDelayMax: { type: Number, default: 10 },
});

module.exports = mongoose.model('BotRoomConfig', botRoomConfigSchema);
