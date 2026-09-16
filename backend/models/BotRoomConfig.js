const mongoose = require('mongoose');

// Per-stake robot-player settings, managed from the admin dashboard.
// Disabled and botCount 0 by default so nothing spends money until an
// admin explicitly opts a room in.
const botRoomConfigSchema = new mongoose.Schema({
    stake: { type: Number, required: true, unique: true },
    enabled: { type: Boolean, default: false },
    botCount: { type: Number, default: 0 },
    topUpAmount: { type: Number, default: 1000 }
});

module.exports = mongoose.model('BotRoomConfig', botRoomConfigSchema);
