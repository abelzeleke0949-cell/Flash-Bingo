const mongoose = require('mongoose');

// Card cooldown: after a card wins in a room, players can't pick that card
// number there (a robot holds and plays it instead) until the room's round
// counter (RoomState.round) reaches unlockRound. See CARD_COOLDOWN_ROUNDS
// in game/engine.js.
const cardLockSchema = new mongoose.Schema({
    stake: { type: Number, required: true },
    cardId: { type: String, required: true },
    unlockRound: { type: Number, required: true }
});

cardLockSchema.index({ stake: 1, cardId: 1 }, { unique: true });

module.exports = mongoose.model('CardLock', cardLockSchema);
