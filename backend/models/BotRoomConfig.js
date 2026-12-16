const mongoose = require('mongoose');

// Per-stake robot-player settings, managed from the admin dashboard.
// Disabled and botCount 0 by default so nothing spends money until an
// admin explicitly opts a room in.
const botRoomConfigSchema = new mongoose.Schema({
    stake: { type: Number, required: true, unique: true },
    enabled: { type: Boolean, default: false },
    // Robots in every round of this room — the same count each round.
    // If botCountMin and botCountMax are both set and valid, the actual
    // count per round is picked randomly in that range instead.
    botCount: { type: Number, default: 0 },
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
