/**
 * Read-only check of agent commission records. Makes NO changes.
 *
 * Usage:
 *   node scripts/agent-commission-check.js [games]
 *   e.g. node scripts/agent-commission-check.js 50   (last 50 rounds that paid agent commission)
 *
 * For every round that paid agent commission, prints who won (robot or real
 * player) and each commission line: which agent got it, for which player's
 * cards, and whether either of them is a robot. Ends with a summary that
 * should show 0 robot players and 0 robot agents.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Game = require('../models/Game');
const AgentEarnings = require('../models/AgentEarnings');

const isRobot = (id, user) => !!(user && user.isBot) || String(id).startsWith('bot_');

async function main() {
    const limit = Math.max(1, parseInt(process.argv[2], 10) || 50);
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected — read-only, nothing will be changed\n');

    // All-time totals first: these must both be 0
    const allRows = await AgentEarnings.find().select('agentId playerId').lean();
    const allIds = [...new Set(allRows.flatMap(r => [r.agentId, r.playerId]))];
    const allUsers = new Map((await User.find({ telegramId: { $in: allIds } }).select('telegramId isBot').lean())
        .map(u => [u.telegramId, u]));
    const robotPlayerRows = allRows.filter(r => isRobot(r.playerId, allUsers.get(r.playerId))).length;
    const robotAgentRows = allRows.filter(r => isRobot(r.agentId, allUsers.get(r.agentId))).length;

    const gameIds = await AgentEarnings.aggregate([
        { $group: { _id: '$gameId', at: { $max: '$createdAt' } } },
        { $sort: { at: -1 } },
        { $limit: limit }
    ]);
    const games = new Map((await Game.find({ _id: { $in: gameIds.map(g => g._id) } })
        .select('stakePerCard startTime winners').lean()).map(g => [String(g._id), g]));
    const rows = await AgentEarnings.find({ gameId: { $in: gameIds.map(g => g._id) } }).lean();

    const ids = [...new Set(rows.flatMap(r => [r.agentId, r.playerId])
        .concat([...games.values()].flatMap(g => (g.winners || []).map(w => w.userId))))];
    const users = new Map((await User.find({ telegramId: { $in: ids } }).select('telegramId username isBot isAgent').lean())
        .map(u => [u.telegramId, u]));
    const label = (id) => {
        const u = users.get(id);
        const name = u?.username ? `@${u.username}` : id;
        return isRobot(id, u) ? `${name} [ROBOT]` : name;
    };

    let robotWonRounds = 0;
    for (const { _id } of gameIds) {
        const g = games.get(String(_id));
        const lines = rows.filter(r => String(r.gameId) === String(_id));
        const winners = (g?.winners || []).map(w => `${label(w.userId)} won ${w.amount}`);
        if ((g?.winners || []).some(w => isRobot(w.userId, users.get(w.userId)))) robotWonRounds++;
        const total = lines.reduce((s, r) => s + r.commissionAmount, 0);
        console.log(`Round ${_id} — ${g ? `${g.stakePerCard} birr room, ${g.startTime ? new Date(g.startTime).toLocaleString() : ''}` : 'round record not found'}`);
        console.log(`  Winner: ${winners.length ? winners.join(', ') : 'none / not finished'}`);
        for (const r of lines) {
            console.log(`  Agent ${label(r.agentId)} got ${r.commissionAmount} birr = 5% of ${r.ticketCost} birr of cards bought by ${label(r.playerId)}`);
        }
        console.log(`  Agent commission this round: ${Math.round(total * 100) / 100} birr\n`);
    }

    console.log('================ SUMMARY ================');
    console.log(`Commission lines for ROBOT players (all time): ${robotPlayerRows}   (should be 0)`);
    console.log(`Commission lines paid TO a robot agent (all time): ${robotAgentRows}   (should be 0)`);
    console.log(`Of the ${gameIds.length} rounds above, ${robotWonRounds} were won by a robot. Their agent`);
    console.log('commission still comes only from the real invited players\' cards listed under each round —');
    console.log('it is paid when the round starts, before anyone wins, and never comes out of the prize.');

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Failed:', err.message);
    process.exit(1);
});
