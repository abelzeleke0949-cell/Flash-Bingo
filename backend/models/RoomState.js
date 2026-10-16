const mongoose = require('mongoose');

// Per-room round counter. `round` goes up by one every time a round in that
// stake room actually starts — the card cooldown (CardLock) is measured in
// these rounds.
const roomStateSchema = new mongoose.Schema({
    stake: { type: Number, required: true, unique: true },
    round: { type: Number, default: 0 }
});

module.exports = mongoose.model('RoomState', roomStateSchema);
