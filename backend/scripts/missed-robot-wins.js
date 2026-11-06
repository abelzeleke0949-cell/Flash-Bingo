/**
 * Read-only check for robot wins that were lost. Makes NO changes.
 *
 * Robots mark every called number, so a robot card is complete the moment the
 * called numbers complete it. If a robot card was complete on or before the
 * number the round was claimed on, and still no robot won, the robot's claim
 * didn't land in time (the server was too slow) — that's a lost robot win.
 *
 * Also shows how many robot and player cards each room's rounds really had,
 * so you can see whether all the configured robots actually got in.
 *
 * Usage:
 *   node scripts/missed-robot-wins.js [games] [stake]
 *   e.g. node scripts/missed-robot-wins.js 300        (last 300 finished rounds, all rooms)
 *        node scripts/missed-robot-wins.js 300 10     (last 300 rounds of the 10 birr room)
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');
const { GameEngine, linesRequiredFor } = require('../game/engine');

const isBot = (id) => String(id).startsWith('bot_');

// How many called numbers it took to complete this card (null = never did)
function completedAt(card, drawn, checker) {
    const marks = ['FREE'];
    for (let i = 0; i < drawn.length; i++) {
        if (card.numbers.includes(drawn[i])) {
            marks.push(drawn[i]);
            if (GameEngine.prototype.fullCheckWin.call(checker, card.numbers, marks)) return i + 1;
        }
    }
    return null;
}

async function main() {
    const limit = Math.max(1, parseInt(process.argv[2], 10) || 300);
    const stake = process.argv[3] ? Number(process.argv[3]) : null;
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected — read-only, nothing will be changed\n');

    const filter = { status: 'finished', 'winners.0': { $exists: true } };
    if (stake) filter.stakePerCard = stake;
    const games = await Game.find(filter)
        .sort({ startTime: -1 })
        .limit(limit)
        .select('stakePerCard startTime drawnNumbers winners cards.cardId cards.ownerId cards.numbers')
        .lean();

    const rooms = new Map();
    for (const g of games) {
        const room = rooms.get(g.stakePerCard) || { rounds: 0, robotCards: 0, playerCards: 0, playerOnlyWins: 0, lost: [] };
        rooms.set(g.stakePerCard, room);
        room.rounds++;

        const cards = g.cards || [];
        const robotCards = cards.filter(c => isBot(c.ownerId));
        room.robotCards += robotCards.length;
        room.playerCards += cards.length - robotCards.length;

        const robotWon = (g.winners || []).some(w => isBot(w.userId));
        if (robotWon || robotCards.length === 0) continue;
        room.playerOnlyWins++;

        // The board freezes on the first claim, so the last called number is
        // the one the round was claimed on
        const drawn = g.drawnNumbers || [];
        const claimedAt = drawn.length;
        const checker = { linesRequired: linesRequiredFor(g.stakePerCard) };
        let earliest = null;
        for (const card of robotCards) {
            const at = completedAt(card, drawn, checker);
            if (at !== null && at <= claimedAt && (!earliest || at < earliest.at)) earliest = { at, card };
        }
        if (!earliest) continue;

        const winner = g.winners[0];
        const winnerCard = cards.find(c => c.cardId === winner.cardId && c.ownerId === winner.userId);
        room.lost.push({
            id: g._id,
            time: g.startTime,
            winner: `${winner.name || winner.userId} (card ${winner.cardId})`,
            winnerAt: winnerCard ? completedAt(winnerCard, drawn, checker) : null,
            robotAt: earliest.at,
            robotCard: earliest.card.cardId,
            claimedAt
        });
    }

    console.log(`Rounds checked: ${games.length}${stake ? ` (${stake} birr room)` : ' (all rooms)'}\n`);
    for (const [roomStake, r] of [...rooms.entries()].sort((a, b) => a[0] - b[0])) {
        console.log(`${roomStake} birr room — ${r.rounds} rounds`);
        console.log(`   Cards per round: robots ${(r.robotCards / r.rounds).toFixed(1)}, players ${(r.playerCards / r.rounds).toFixed(1)}`);
        console.log(`   Rounds won only by players (with robots in): ${r.playerOnlyWins}`);
        if (r.lost.length === 0) {
            console.log('   ✅ No lost robot wins — in every player-only win, no robot card was complete in time.\n');
            continue;
        }
        console.log(`   ⚠️ Lost robot wins: ${r.lost.length} — a robot card was complete but its claim didn't land:`);
        for (const l of r.lost.slice(0, 20)) {
            const when = l.time ? new Date(l.time).toISOString().replace('T', ' ').slice(0, 19) : '?';
            const same = l.robotAt === l.winnerAt ? 'same number as the player' : `${(l.winnerAt ?? l.claimedAt) - l.robotAt} number(s) before the player`;
            console.log(`     ${when}  game ${l.id}  winner ${l.winner}: robot card ${l.robotCard} complete at call ${l.robotAt} (${same}), round claimed at call ${l.claimedAt}`);
        }
        if (r.lost.length > 20) console.log(`     …and ${r.lost.length - 20} more`);
        console.log('');
    }

    await mongoose.disconnect();
}

main().catch(err => {
    console.error('❌', err.message);
    process.exit(1);
});
