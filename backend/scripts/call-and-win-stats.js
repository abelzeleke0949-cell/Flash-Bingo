/**
 * Read-only fairness check of called numbers and winning cards. Makes NO changes.
 *
 * Usage:
 *   node scripts/call-and-win-stats.js [games] [stake]
 *   e.g. node scripts/call-and-win-stats.js 500        (last 500 finished rounds, all rooms)
 *        node scripts/call-and-win-stats.js 300 10     (last 300 rounds of the 10 birr room)
 *
 * Prints:
 *   1. Which numbers were called early (in the first 20 calls) most and least
 *      often, against what pure chance gives.
 *   2. How many early numbers a round shares with the round before it in the
 *      same room, against pure chance.
 *   3. The card numbers that won most, with how often each was played and how
 *      many wins it would get if every card had the same chance.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');

const EARLY = 20;
const LETTERS = ['B', 'I', 'N', 'G', 'O'];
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

    const filter = { status: 'finished' };
    if (stake) filter.stakePerCard = stake;
    const games = await Game.find(filter)
        .sort({ startTime: -1 })
        .limit(limit)
        .select('stakePerCard startTime drawnNumbers winners cards.cardId')
        .lean();
    console.log(`Rounds checked: ${games.length}${stake ? ` (${stake} birr room)` : ' (all rooms)'}\n`);

    // ---------- 1. early calls ----------
    const long = games.filter(g => (g.drawnNumbers || []).length >= EARLY);
    // Every number starts at 0, so one that was never called early still shows up
    const early = new Map();
    LETTERS.forEach((letter, i) => { for (let n = i * 15 + 1; n <= i * 15 + 15; n++) early.set(`${letter}${n}`, 0); });
    for (const g of long) for (const n of g.drawnNumbers.slice(0, EARLY)) early.set(n, (early.get(n) || 0) + 1);
    const ranked = [...early.entries()].sort((a, b) => b[1] - a[1]);
    const chance = EARLY / 75;
    const luck = 2 * Math.sqrt(chance * (1 - chance) / Math.max(1, long.length));
    console.log(`1. Numbers in the first ${EARLY} calls (${long.length} rounds that lasted ${EARLY}+ calls)`);
    console.log(`   Pure chance: each number about ${pct(chance)} of rounds`);
    console.log('   Most often : ' + ranked.slice(0, 10).map(([n, c]) => `${n} ${pct(c / Math.max(1, long.length))}`).join(', '));
    console.log('   Least often: ' + ranked.slice(-10).map(([n, c]) => `${n} ${pct(c / Math.max(1, long.length))}`).join(', '));
    console.log(`   (With ${long.length} rounds, anything between about ${pct(Math.max(0, chance - luck))} and ${pct(Math.min(1, chance + luck))} is normal luck;`);
    console.log(`    a few numbers just outside that range is also normal with 75 numbers.)\n`);

    // ---------- 2. repeats between consecutive rounds ----------
    const byRoom = new Map();
    for (const g of [...long].reverse()) {
        if (!byRoom.has(g.stakePerCard)) byRoom.set(g.stakePerCard, []);
        byRoom.get(g.stakePerCard).push(new Set(g.drawnNumbers.slice(0, EARLY)));
    }
    let pairs = 0, shared = 0;
    for (const rounds of byRoom.values()) {
        for (let i = 1; i < rounds.length; i++) {
            pairs++;
            for (const n of rounds[i]) if (rounds[i - 1].has(n)) shared++;
        }
    }
    console.log(`2. Early numbers shared with the previous round in the same room`);
    console.log(`   Average: ${pairs ? (shared / pairs).toFixed(2) : '-'} of ${EARLY}   (pure chance: ${(EARLY * EARLY / 75).toFixed(2)})\n`);

    // ---------- 3. winning cards ----------
    const cards = new Map(); // cardId -> { played, wins, fair }
    for (const g of games) {
        const ids = [...new Set((g.cards || []).map(c => c.cardId))];
        if (ids.length === 0) continue;
        for (const id of ids) {
            const s = cards.get(id) || { played: 0, wins: 0, fair: 0 };
            s.played++;
            s.fair += 1 / ids.length; // one winner per round if every card had the same chance
            cards.set(id, s);
        }
        for (const id of new Set((g.winners || []).map(w => w.cardId))) {
            if (cards.has(id)) cards.get(id).wins++;
        }
    }
    const topWinners = [...cards.entries()].filter(([, s]) => s.wins > 0).sort((a, b) => b[1].wins - a[1].wins).slice(0, 15);
    const topPlayed = [...cards.entries()].sort((a, b) => b[1].played - a[1].played).slice(0, 10);
    console.log('3. Cards that won most');
    console.log('   card   played   won   fair share of wins');
    for (const [id, s] of topWinners) {
        console.log(`   #${String(id).padEnd(5)} ${String(s.played).padStart(6)}   ${String(s.wins).padStart(3)}   ${s.fair.toFixed(1)}`);
    }
    console.log('\n   Most picked cards: ' + topPlayed.map(([id, s]) => `#${id} (${s.played})`).join(', '));
    console.log('\n   If "won" is close to "fair share", the card wins because it is played a lot, not because of the calls.');

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Failed:', err.message);
    process.exit(1);
});
