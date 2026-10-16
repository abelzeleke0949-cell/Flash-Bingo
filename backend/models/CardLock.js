const mongoose = require('mongoose');

// Card cooldown, one record per card number per room. A card that wins
// REPEAT_WINS_TO_LOCK times within REPEAT_WIN_WINDOW_ROUNDS rounds is locked:
// players can't pick it there (a robot holds and plays it instead) until the
// room's round counter (RoomState.round) reaches unlockRound. See
// GameEngine.recordCardWins in game/engine.js.
const cardLockSchema = new mongoose.Schema({
    stake: { type: Number, required: true },
    cardId: { type: String, required: true },
    // Round numbers this card won in since its win history last started fresh
    winRounds: { type: [Number], default: [] },
    unlockRound: { type: Number, default: 0 }
});

cardLockSchema.index({ stake: 1, cardId: 1 }, { unique: true });

module.exports = mongoose.model('CardLock', cardLockSchema);
