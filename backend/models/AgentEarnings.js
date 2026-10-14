const mongoose = require('mongoose');

// One row per agent × invited player × round: the commission an agent earned
// on that player's card spend when the round started.
const agentEarningsSchema = new mongoose.Schema({
    agentId: { type: String, required: true },
    playerId: { type: String, required: true },
    playerName: { type: String },
    gameId: { type: mongoose.Schema.Types.ObjectId, required: true },
    ticketCost: { type: Number, required: true },
    commissionAmount: { type: Number, required: true },
    createdAt: { type: Date, default: Date.now }
});

agentEarningsSchema.index({ agentId: 1, createdAt: -1 });
// The payout guard: a retried payout for the same round fails this index
// and never reaches the balance credit.
agentEarningsSchema.index({ agentId: 1, playerId: 1, gameId: 1 }, { unique: true });
agentEarningsSchema.index({ gameId: 1 });

module.exports = mongoose.model('AgentEarnings', agentEarningsSchema);
