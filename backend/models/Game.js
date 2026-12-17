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
        name: String,
        // Set when a real player's share was not paid because a robot also
        // won the round (engine.creditWinners) — shown in the admin dashboard
        notPaid: Boolean
    }],
    // Real players who had a valid bingo when a robot won the round, but were
    // not paid. Recorded so the admin dashboard can show these rounds under
    // "⚠️ Won with robot, not paid". reason:
    //   'blocked' pressed BINGO, stopped by the WIN-GUARD (claimBingoCorrect)
    //   'late'    card complete, BINGO not pressed before the round closed
    //             (engine.recordMissedRealWins)
    // Older entries have no reason; they are 'blocked'.
    blockedPlayers: [{
        userId:  String,
        name:    String,
        cardId:  String,
        reason:  String,
        blockedAt: Date,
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
        // Claim window: when a called number first completes this card's
        // required lines, this snapshots game.drawnNumbers.length. It closes at
        // the next call (GameEngine.closeOpenWinWindows) and only sets the
        // pre-call pause and the human tie hold — a later claim still wins.
        winWindowStartDrawCount: { type: Number, default: null }
    }]
});

// Compound index for active game queries
gameSchema.index({ status: 1, stakePerCard: 1 });

// Index for finished games history
gameSchema.index({ status: 1, startTime: -1 });
// Recent finished rounds of one room (robot card selection reads the last N)
gameSchema.index({ stakePerCard: 1, status: 1, startTime: -1 });

module.exports = mongoose.model('Game', gameSchema);
