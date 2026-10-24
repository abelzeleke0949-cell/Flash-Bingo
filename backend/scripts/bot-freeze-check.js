/**
 * Read-only check for robots that stop playing mid-round. Makes NO changes.
 *
 * Usage:
 *   node scripts/bot-freeze-check.js
 *
 * Over the last 500 finished rounds with robots, counts robot cards whose
 * called numbers completed a win before the round ended but never won,
 * robot cards that got the missed-claim penalty, and robot cards left with
 * called numbers unmarked. On a healthy server all three are near zero.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');
const { linesRequiredFor } = require('../game/engine');

const ROUNDS = 500;

// Completed lines, counted the same way as GameEngine.fullCheckWin
function countLines(numbers, marks) {
    const g = numbers.map(n => marks.has(n));
    let count = 0;
    for (let i = 0; i < 5; i++) {
        if ([0, 1, 2, 3, 4].every(j => g[i * 5 + j])) count++;
        if ([0, 1, 2, 3, 4].every(j => g[j * 5 + i])) count++;
    }
    if ([0, 6, 12, 18, 24].every(j => g[j])) count++;
    if ([4, 8, 12, 16, 20].every(j => g[j])) count++;
    if (g[0] && g[4] && g[20] && g[24]) count++;
    return count;
}

// How many numbers had been called when the card first had `need` lines
function firstWinAt(numbers, drawn, need) {
    const marks = new Set(['FREE']);
    for (let i = 0; i < drawn.length; i++) {
        marks.add(drawn[i]);
        if (countLines(numbers, marks) >= need) return i + 1;
    }
    return null;
}

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected — read-only, nothing will be changed\n');

    const games = await Game.find({ status: 'finished', 'cards.ownerId': /^bot_/ })
        .sort({ _id: -1 }).limit(ROUNDS).lean();
    console.log(`Rounds with robots checked: ${games.length}`);

    const s = {
        robotWins: 0, humanWins: 0, noWinner: 0, robotCards: 0, humanCards: 0,
        roundsWithMissedRobot: 0, robotCardsMissedWin: 0, robotCardsPenalized: 0,
        robotCardsUnmarked: 0, humanWonWhileRobotMissed: 0
    };
    const examples = [];

    for (const g of games) {
        const need = linesRequiredFor(g.stakePerCard);
        const drawn = g.drawnNumbers || [];
        const winners = g.winners || [];
        const winnerCards = new Set(winners.map(w => `${w.userId}:${w.cardId}`));
        const humanWon = winners.some(w => !w.userId.startsWith('bot_'));
        if (!winners.length) s.noWinner++;
        if (winners.some(w => w.userId.startsWith('bot_'))) s.robotWins++;
        if (humanWon) s.humanWins++;

        let missedHere = false;
        for (const c of g.cards) {
            if (!c.ownerId.startsWith('bot_')) { s.humanCards++; continue; }
            s.robotCards++;

            const unmarked = drawn.filter(d => c.numbers.includes(d) && !c.markedNumbers.includes(d)).length;
            if (unmarked) s.robotCardsUnmarked++;
            if (c.extraLinesRequired > 0) s.robotCardsPenalized++;

            // Completed before the last call yet didn't win -> the robot missed it
            const at = firstWinAt(c.numbers, drawn, need);
            if (at === null || at >= drawn.length || winnerCards.has(`${c.ownerId}:${c.cardId}`)) continue;
            s.robotCardsMissedWin++;
            missedHere = true;
            if (examples.length < 8) {
                examples.push({
                    game: String(g._id), stake: g.stakePerCard, start: g.startTime,
                    card: c.cardId, robot: c.ownerName, completedAtCall: at, roundEndedAtCall: drawn.length,
                    extraLinesRequired: c.extraLinesRequired, unmarkedCalled: unmarked,
                    winners: winners.map(w => `${w.name}${w.userId.startsWith('bot_') ? ' (robot)' : ''}`)
                });
            }
        }
        if (missedHere) {
            s.roundsWithMissedRobot++;
            if (humanWon) s.humanWonWhileRobotMissed++;
        }
    }

    console.log(s);
    console.log('Examples:', JSON.stringify(examples, null, 2));
    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Freeze check failed:', err);
    process.exit(1);
});
