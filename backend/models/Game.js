const mongoose = require('mongoose');

const gameSchema = new mongoose.Schema({
    status: { type: String, enum: ['waiting', 'active', 'settling', 'finished'], default: 'waiting' },
    drawnNumbers: [{ type: String }],
    startTime: { type: Date },
    totalStake: { type: Number, default: 0 },
    playersCount: { type: Number, default: 0 },
    stakePerCard: { type: Number, default: 10 },
    // The deck shuffle this round deals from (CardShuffle.salt when the round
    // was created). 0 = the original grids.
    cardSalt: { type: Number, default: 0 },
    winners: [{
        userId: String, 
        cardId: String, 
        amount: Number, 
        name: String 
    }],
    cards: [{
        cardId: { type: String },
        ownerId: { type: String, required: true },
        ownerName: { type: String },
        numbers: [{ type: String }],
        markedNumbers: [{ type: String }],
        isWinner: { type: Boolean, default: false },
        // Fraction of the card purchase funded by REAL (deposited) money (0.0–1.0).
        // Real money is spent first by deductBalance; this is stamped at buy time
        // and used by creditWin() to decide how much of the payout is withdrawable.
        realFraction: { type: Number, default: 0 },
        // Anti-stalling rule: once this card's marks first satisfy the room's
        // required line count, this snapshots game.drawnNumbers.length at that
        // moment. If 2 more numbers get called before the player claims, the
        // window lapses — see GameEngine.lapseOpenWinWindows().
        winWindowStartDrawCount: { type: Number, default: null },
        // How many EXTRA completed lines beyond the room's normal requirement
        // this card now needs to win, as a penalty for each lapsed claim window.
        extraLinesRequired: { type: Number, default: 0 }
    }]
});

// Compound index for active game queries
gameSchema.index({ status: 1, stakePerCard: 1 });

// Index for finished games history
gameSchema.index({ status: 1, startTime: -1 });

module.exports = mongoose.model('Game', gameSchema);
