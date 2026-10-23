const mongoose = require('mongoose');

// The card deck's current shuffle, set from the admin dashboard's Live Rooms
// tab. There's only ever one document (key 'current'). Every new round copies
// `salt` onto its Game (Game.cardSalt), and generateCard mixes it into each
// card number's seed — so a new salt gives every card number a new grid from
// the next round on. 0 = the original, never-shuffled grids.
const cardShuffleSchema = new mongoose.Schema({
    key: { type: String, default: 'current', unique: true },
    salt: { type: Number, default: 0 },
    shuffledAt: { type: Date, default: null }
});

module.exports = mongoose.model('CardShuffle', cardShuffleSchema);
