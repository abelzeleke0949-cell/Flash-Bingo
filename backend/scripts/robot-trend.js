/**
 * Read-only: how robots have been doing, day by day. Makes NO changes.
 *
 * Every card has the same chance to win (the call order is fully random), so
 * robots win about the same share of rounds as their share of the cards,
 * plus a little because they win ties. If robots "got weaker", this shows
 * when, in which room, and why: fewer robots, fewer robot cards, or more
 * player cards.
 *
 * Usage (from the backend folder):
 *   node scripts/robot-trend.js            last 14 days, every room
 *   node scripts/robot-trend.js 30         last 30 days
 *   node scripts/robot-trend.js 14 10      last 14 days, 10 birr room only
 *
 * Columns:
 *   rounds        finished rounds that day
 *   robots won    rounds a robot won (in 5 birr a shared win counts for both)
 *   players won   rounds a real player won
 *   cards/round   all cards in a round, on average
 *   robots        robots per round        } only for rounds that still have
 *   robot cards   robot cards per round   } their card lists (the newest 100
 *   player cards  player cards per round  } rounds per room keep them)
 *   expected      robots' share of the cards = the share of rounds they
 *                 should win, about
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');

const TIME_ZONE = 'Africa/Addis_Ababa';
const isBot = (id) => String(id).startsWith('bot_');
const pct = (n) => (n == null ? '—' : `${(n * 100).toFixed(0)}%`);
const num = (n) => (n == null ? '—' : n.toFixed(1));

function dayOf(date) {
    return new Date(date).toLocaleDateString('en-CA', { timeZone: TIME_ZONE }); // YYYY-MM-DD
}

// games: { stakePerCard, startTime, totalStake, winners: [{ userId }], cards: [{ ownerId }] }
// -> Map(stake -> Map(day -> row))
function summarize(games) {
    const rooms = new Map();
    for (const g of games) {
        if (!g.startTime) continue;
        const stake = g.stakePerCard;
        if (!rooms.has(stake)) rooms.set(stake, new Map());
        const days = rooms.get(stake);
        const day = dayOf(g.startTime);
        if (!days.has(day)) {
            days.set(day, { rounds: 0, robotWon: 0, playerWon: 0, cardsSum: 0, withCards: 0, robotsSum: 0, robotCardsSum: 0, playerCardsSum: 0, expectedSum: 0 });
        }
        const d = days.get(day);
        d.rounds++;
        const winners = g.winners || [];
        if (winners.some(w => isBot(w.userId))) d.robotWon++;
        if (winners.some(w => !isBot(w.userId))) d.playerWon++;
        if (g.stakePerCard > 0 && g.totalStake > 0) d.cardsSum += g.totalStake / g.stakePerCard;

        const cards = g.cards || [];
        if (cards.length > 0) {
            const robotCards = cards.filter(c => isBot(c.ownerId));
            d.withCards++;
            d.robotsSum += new Set(robotCards.map(c => c.ownerId)).size;
            d.robotCardsSum += robotCards.length;
            d.playerCardsSum += cards.length - robotCards.length;
            d.expectedSum += robotCards.length / cards.length;
        }
    }
    return rooms;
}

function printRoom(stake, days) {
    console.log(`\n=== ${stake} birr room ===`);
    console.log('day         rounds  robots won  players won  cards/round  robots  robot cards  player cards  expected');
    const rows = [...days.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [day, d] of rows) {
        const w = d.withCards;
        const robotShare = d.robotWon / d.rounds;
        const expected = w ? d.expectedSum / w : null;
        // Flag a day where robots won clearly less than their cards say (2 standard errors)
        const luck = expected != null ? 2 * Math.sqrt(expected * (1 - expected) / d.rounds) : null;
        const flag = expected != null && d.rounds >= 20 && robotShare < expected - luck ? '  ⚠️ below expected' : '';
        console.log(
            `${day}  ${String(d.rounds).padStart(6)}  ${pct(robotShare).padStart(10)}  ${pct(d.playerWon / d.rounds).padStart(11)}  ` +
            `${num(d.cardsSum / d.rounds).padStart(11)}  ${num(w ? d.robotsSum / w : null).padStart(6)}  ` +
            `${num(w ? d.robotCardsSum / w : null).padStart(11)}  ${num(w ? d.playerCardsSum / w : null).padStart(12)}  ${pct(expected).padStart(8)}${flag}`
        );
    }
}

async function main() {
    const daysBack = Math.max(1, parseInt(process.argv[2], 10) || 14);
    const stake = process.argv[3] ? Number(process.argv[3]) : null;
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log(`Robot trend — last ${daysBack} day(s) — read-only, nothing will be changed`);

    const since = new Date(Date.now() - daysBack * 24 * 3600 * 1000);
    const filter = { status: 'finished', startTime: { $gte: since } };
    if (stake) filter.stakePerCard = stake;
    const games = await Game.find(filter)
        .select('stakePerCard startTime totalStake winners.userId cards.ownerId')
        .lean();

    const rooms = summarize(games);
    if (rooms.size === 0) console.log('\nNo finished rounds in that period.');
    for (const s of [...rooms.keys()].sort((a, b) => a - b)) printRoom(s, rooms.get(s));
    console.log('\nHow to read it: "robots won" should sit near "expected" (robots usually a few points above,');
    console.log('because they win ties). If both dropped, robots hold fewer cards: look at "robots" and');
    console.log('"robot cards" (fewer robots or fewer cards per robot) against "player cards".');
    console.log('"expected" is only shown for the newest rounds, which still have their card lists.');
    await mongoose.connection.close();
}

if (require.main === module) {
    main().catch(err => { console.error('❌ Robot trend failed:', err); process.exit(1); });
}

module.exports = { summarize, printRoom };
