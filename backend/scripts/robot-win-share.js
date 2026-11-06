/**
 * Read-only check of how robots are doing. Makes NO changes.
 *
 * Every card in a round has the same chance of winning, so over many rounds
 * robots should win about the same share of rounds as their share of the
 * cards. This compares the two for each room.
 *
 * Usage:
 *   node scripts/robot-win-share.js [games] [stake]
 *   e.g. node scripts/robot-win-share.js 500        (last 500 finished rounds, all rooms)
 *        node scripts/robot-win-share.js 300 10     (last 300 rounds of the 10 birr room)
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');

const isBot = (id) => String(id).startsWith('bot_');
const pct = (n) => `${(n * 100).toFixed(1)}%`;

async function main() {
    const limit = Math.max(1, parseInt(process.argv[2], 10) || 500);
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
        .select('stakePerCard winners.userId cards.ownerId')
        .lean();

    const rooms = new Map();
    for (const g of games) {
        const r = rooms.get(g.stakePerCard) || {
            rounds: 0, botRounds: 0, expected: 0, robotWins: 0, humanWins: 0, shared: 0, robotCards: 0, humanCards: 0
        };
        const cards = g.cards || [];
        const botCards = cards.filter(c => isBot(c.ownerId)).length;
        const humanCards = cards.length - botCards;
        r.robotCards += botCards;
        r.humanCards += humanCards;
        r.rounds++;

        // Only rounds with both robots and players say anything about who wins
        if (botCards > 0 && humanCards > 0) {
            r.botRounds++;
            r.expected += botCards / cards.length;
            const winners = g.winners || [];
            const robot = winners.some(w => isBot(w.userId));
            const human = winners.some(w => !isBot(w.userId));
            if (robot && human) r.shared++;
            else if (robot) r.robotWins++;
            else if (human) r.humanWins++;
        }
        rooms.set(g.stakePerCard, r);
    }

    console.log(`Rounds checked: ${games.length}${stake ? ` (${stake} birr room)` : ' (all rooms)'}\n`);
    for (const [roomStake, r] of [...rooms.entries()].sort((a, b) => a[0] - b[0])) {
        const n = Math.max(1, r.botRounds);
        const expected = r.expected / n;
        const actual = (r.robotWins + r.shared / 2) / n;
        // About 2 standard deviations of normal luck around the expected share
        const luck = 2 * Math.sqrt(expected * (1 - expected) / n);
        console.log(`${roomStake} birr room — ${r.rounds} rounds, ${r.botRounds} with both robots and players`);
        console.log(`   Cards per round:   robots ${(r.robotCards / r.rounds).toFixed(1)}, players ${(r.humanCards / r.rounds).toFixed(1)}`);
        console.log(`   Robot card share:  ${pct(expected)}  (what robots should win if everything is fair)`);
        console.log(`   Robot win share:   ${pct(actual)}  (robot-only wins ${r.robotWins}, player-only ${r.humanWins}, shared ${r.shared} counted as half)`);
        if (r.botRounds < 30) {
            console.log('   Too few rounds to judge yet.\n');
        } else if (actual < expected - luck) {
            console.log(`   ⚠️ Robots win LESS than their card share (normal luck: ${pct(Math.max(0, expected - luck))}–${pct(Math.min(1, expected + luck))}) — worth a closer look.\n`);
        } else if (actual > expected + luck) {
            console.log(`   ⚠️ Robots win MORE than their card share (normal luck: ${pct(Math.max(0, expected - luck))}–${pct(Math.min(1, expected + luck))}).\n`);
        } else {
            console.log(`   ✅ Within normal luck (${pct(Math.max(0, expected - luck))}–${pct(Math.min(1, expected + luck))}). Robots win in line with how many cards they hold.\n`);
        }
    }

    await mongoose.disconnect();
}

main().catch(err => {
    console.error('❌', err.message);
    process.exit(1);
});
