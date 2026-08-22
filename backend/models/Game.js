const mongoose = require('mongoose');

const gameSchema = new mongoose.Schema({
    status: { type: String, enum: ['waiting', 'active', 'settling', 'finished'], default: 'waiting' },
    drawnNumbers: [{ type: String }],
    startTime: { type: Date },
    totalStake: { type: Number, default: 0 },
    playersCount: { type: Number, default: 0 },
    stakePerCard: { type: Number, default: 10 },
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
        isWinner: { type: Boolean, default: false }
    }]
});

// Compound index for active game queries
gameSchema.index({ status: 1, stakePerCard: 1 });

// Index for finished games history
gameSchema.index({ status: 1, startTime: -1 });

module.exports = mongoose.model('Game', gameSchema);
