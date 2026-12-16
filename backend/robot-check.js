/**
 * robot-check.js
 *
 * Run from the backend folder:
 *   node robot-check.js
 *
 * Connects to MongoDB (reads MONGO_URI from .env) and reports:
 *
 *  For every configured room:
 *    - Admin setting   : enabled? botCount set?
 *    - Current game    : status, how many robots are in it
 *    - Robot accounts  : total accounts vs configured count
 *    - Per-robot detail: name, balance, card count, marks progress, win status
 *    - Problems        : missing robots, low balance, stuck marks, etc.
 */

'use strict';
require('dotenv').config();
// Also accept MONGO_URI as a CLI argument: node robot-check.js "mongodb://..."
if (process.argv[2]) process.env.MONGO_URI = process.argv[2];

// If MONGO_URI is still missing, try to extract it from the running process
if (!process.env.MONGO_URI) {
    const { execSync } = require('child_process');
    try {
        // Look for MONGO_URI in any node process environment (Linux/Mac only)
        const result = execSync(
            `cat /proc/$(pgrep -f "node.*index.js" | head -1)/environ 2>/dev/null | tr '\\0' '\\n' | grep MONGO_URI | head -1`,
            { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }
        ).trim();
        if (result.startsWith('MONGO_URI=')) {
            process.env.MONGO_URI = result.slice('MONGO_URI='.length);
            console.log('\x1b[33m⚠ MONGO_URI not in .env — read from running server process\x1b[0m');
        }
    } catch (_) { /* not Linux or process not found — skip */ }
}

if (!process.env.MONGO_URI) {
    console.error('\x1b[31m✘ MONGO_URI not found.\x1b[0m');
    console.error('  Options:');
    console.error('    1. Run from the backend folder (reads .env automatically)');
    console.error('    2. Pass URI directly:  node robot-check.js "mongodb://host/dbname"');
    console.error('    3. Set it inline:      MONGO_URI="mongodb://host/dbname" node robot-check.js');
    console.error('\n  To find the URI on this server:');
    console.error('    grep -r MONGO_URI /path/to/backend/.env');
    console.error('    cat /proc/$(pgrep -f "node index" | head -1)/environ | tr "\\0" "\\n" | grep MONGO');
    process.exit(1);
}

const mongoose = require('mongoose');

// ─── Minimal inline models (avoids pulling in the full app) ──────────────────

const BotRoomConfig = mongoose.model('BotRoomConfig', new mongoose.Schema({
    stake:         Number,
    enabled:       Boolean,
    botCount:      Number,
    topUpAmount:   Number,
    markDelayMin:  Number,
    markDelayMax:  Number,
    claimDelayMin: Number,
    claimDelayMax: Number,
}, { collection: 'botRoomConfigs', strict: false }));

const User = mongoose.model('User', new mongoose.Schema({
    telegramId: String,
    username:   String,
    isBot:      Boolean,
    botStake:   Number,
    balance:    Number,
}, { collection: 'users', strict: false }));

const Game = mongoose.model('Game', new mongoose.Schema({
    status:       String,
    stakePerCard: Number,
    totalStake:   Number,
    drawnNumbers: [String],
    startTime:    Date,
    winners: [{
        userId: String,
        name:   String,
        amount: Number,
    }],
    blockedPlayers: [{ userId: String, name: String }],
    cards: [{
        cardId:        String,
        ownerId:       String,
        ownerName:     String,
        numbers:       [String],
        markedNumbers: [String],
        isWinner:      Boolean,
    }],
}, { collection: 'games', strict: false }));

// ─── Helpers ─────────────────────────────────────────────────────────────────

const RESET  = '\x1b[0m';
const BOLD   = '\x1b[1m';
const RED    = '\x1b[31m';
const GREEN  = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN   = '\x1b[36m';
const DIM    = '\x1b[2m';

const ok   = (s) => `${GREEN}✔ ${s}${RESET}`;
const warn = (s) => `${YELLOW}⚠ ${s}${RESET}`;
const err  = (s) => `${RED}✘ ${s}${RESET}`;
const info = (s) => `${CYAN}ℹ ${s}${RESET}`;
const dim  = (s) => `${DIM}${s}${RESET}`;

function header(s) {
    const line = '─'.repeat(60);
    console.log(`\n${BOLD}${CYAN}${line}${RESET}`);
    console.log(`${BOLD}  ${s}${RESET}`);
    console.log(`${BOLD}${CYAN}${line}${RESET}`);
}

function pct(a, b) {
    if (b === 0) return '—';
    return `${Math.round((a / b) * 100)}%`;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function run() {
    await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 8000,
    });
    console.log(ok('Connected to MongoDB'));

    const configs = await BotRoomConfig.find({}).sort({ stake: 1 }).lean();
    if (configs.length === 0) {
        console.log(warn('No BotRoomConfig documents found. Have you configured any rooms in the admin dashboard?'));
        return;
    }

    const totalProblems = [];

    for (const cfg of configs) {
        const stake = cfg.stake;
        header(`${stake} Birr Room`);

        // ── 1. Admin settings ────────────────────────────────────────────────
        console.log(`\n${BOLD}Admin Settings${RESET}`);
        console.log(`  Enabled     : ${cfg.enabled ? ok('YES') : warn('NO (robots are OFF for this room)')}`);
        console.log(`  Bot count   : ${cfg.botCount ?? 0}`);
        console.log(`  Top-up amt  : ${cfg.topUpAmount ?? 0} birr`);
        console.log(`  Mark delay  : ${cfg.markDelayMin ?? 0}–${cfg.markDelayMax ?? 20} ms`);
        console.log(`  Claim delay : ${cfg.claimDelayMin ?? 0}–${cfg.claimDelayMax ?? 10} ms`);

        if (!cfg.enabled) {
            console.log(warn('  Skipping active-game and account checks — room is disabled.'));
            continue;
        }
        if (!cfg.botCount || cfg.botCount === 0) {
            console.log(warn('  botCount is 0 — no robots will join rounds.'));
            totalProblems.push(`${stake} birr: botCount is 0`);
            continue;
        }

        // ── 2. Robot accounts ────────────────────────────────────────────────
        console.log(`\n${BOLD}Robot Accounts (botStake = ${stake})${RESET}`);
        const bots = await User.find({ isBot: true, botStake: stake })
            .sort({ username: 1 }).lean();

        console.log(`  Configured  : ${cfg.botCount}`);
        console.log(`  Accounts    : ${bots.length}`);

        if (bots.length < cfg.botCount) {
            const missing = cfg.botCount - bots.length;
            console.log(err(`  ${missing} robot account(s) missing — will be created on next countdown`));
            totalProblems.push(`${stake} birr: ${missing} robot accounts missing`);
        } else if (bots.length > cfg.botCount) {
            console.log(warn(`  ${bots.length - cfg.botCount} extra account(s) exist (will be trimmed after current round ends)`));
        } else {
            console.log(ok(`  Account count matches configuration`));
        }

        // ── 3. Active / current game ─────────────────────────────────────────
        console.log(`\n${BOLD}Current Game${RESET}`);
        const activeGame = await Game.findOne(
            { stakePerCard: stake, status: { $in: ['waiting', 'active', 'settling'] } },
            null,
            { sort: { startTime: -1 } }
        ).lean();

        if (!activeGame) {
            console.log(dim('  No game in waiting/active/settling state right now.'));
        } else {
            const statusColor = { waiting: YELLOW, active: GREEN, settling: CYAN }[activeGame.status] || RESET;
            console.log(`  Game ID     : ${dim(String(activeGame._id))}`);
            console.log(`  Status      : ${statusColor}${activeGame.status.toUpperCase()}${RESET}`);
            console.log(`  Total stake : ${activeGame.totalStake ?? 0} birr`);
            console.log(`  Numbers called : ${activeGame.drawnNumbers?.length ?? 0}`);

            const allCards   = activeGame.cards || [];
            const botCards   = allCards.filter(c => String(c.ownerId).startsWith('bot_'));
            const humanCards = allCards.filter(c => !String(c.ownerId).startsWith('bot_'));

            console.log(`\n  ${BOLD}Cards in this game${RESET}`);
            console.log(`    Total cards : ${allCards.length}`);
            console.log(`    Robot cards : ${botCards.length}`);
            console.log(`    Human cards : ${humanCards.length}`);

            // Unique robot owners in this game
            const botOwners = [...new Set(botCards.map(c => c.ownerId))];
            console.log(`    Robots IN   : ${botOwners.length} / ${cfg.botCount}`);

            if (botOwners.length < cfg.botCount) {
                const missing = cfg.botCount - botOwners.length;
                if (activeGame.status === 'waiting') {
                    console.log(warn(`    ${missing} robot(s) haven't bought in yet — normal if countdown is early`));
                } else {
                    console.log(err(`    ${missing} robot(s) MISSING from an active/settling game!`));
                    totalProblems.push(`${stake} birr: ${missing} robots absent from active game ${activeGame._id}`);
                }
            } else {
                console.log(ok(`    All ${cfg.botCount} configured robots are in the game`));
            }

            // ── 4. Per-robot detail ──────────────────────────────────────────
            if (botCards.length > 0) {
                console.log(`\n  ${BOLD}Per-Robot Detail${RESET}`);
                const drawn = new Set(activeGame.drawnNumbers || []);
                const drawnCount = drawn.size;

                // Group cards by owner
                const byOwner = {};
                for (const card of botCards) {
                    if (!byOwner[card.ownerId]) byOwner[card.ownerId] = [];
                    byOwner[card.ownerId].push(card);
                }

                let robotsWithIssues = 0;
                for (const [ownerId, cards] of Object.entries(byOwner)) {
                    const bot = bots.find(b => b.telegramId === ownerId);
                    const name = bot?.username ?? ownerId;
                    const balance = bot?.balance ?? '?';

                    for (const card of cards) {
                        const shouldBeMarked = (card.numbers || []).filter(n => drawn.has(n));
                        const markedCount    = (card.markedNumbers || []).length;
                        const expectedMarked = shouldBeMarked.length;
                        const missedMarks    = shouldBeMarked.filter(n => !(card.markedNumbers || []).includes(n));
                        const isWinner       = card.isWinner;

                        const markStatus = missedMarks.length === 0
                            ? ok(`marks OK (${markedCount}/${drawnCount} drawn hit this card)`)
                            : err(`${missedMarks.length} MISSED mark(s): ${missedMarks.slice(0, 5).join(', ')}${missedMarks.length > 5 ? '…' : ''}`);

                        const winStatus = isWinner ? `${GREEN}★ WINNER${RESET}` : '';

                        console.log(`    ${BOLD}${name}${RESET} ${dim(`[card ${card.cardId}]`)}`);
                        console.log(`      Balance  : ${balance} birr`);
                        console.log(`      Marks    : ${markStatus}`);
                        if (winStatus) console.log(`      Status   : ${winStatus}`);

                        if (missedMarks.length > 0) {
                            robotsWithIssues++;
                            totalProblems.push(`${stake} birr: ${name} card ${card.cardId} has ${missedMarks.length} missed mark(s)`);
                        }

                        const lowBalance = typeof balance === 'number' && balance < stake;
                        if (lowBalance) {
                            console.log(`      Balance  : ${warn(`LOW — only ${balance} birr, stake is ${stake} birr`)}`);
                            totalProblems.push(`${stake} birr: ${name} has low balance (${balance} birr)`);
                        }
                    }
                }

                if (robotsWithIssues === 0) {
                    console.log(ok('    All robots are marking correctly'));
                }
            }

            // ── 5. Winners / blocked ─────────────────────────────────────────
            if ((activeGame.winners || []).length > 0 || (activeGame.blockedPlayers || []).length > 0) {
                console.log(`\n  ${BOLD}Win/Block Status${RESET}`);
                for (const w of activeGame.winners || []) {
                    const isBot = String(w.userId).startsWith('bot_');
                    console.log(`    ${isBot ? '🤖' : '👤'} Winner: ${w.name} (+${w.amount} birr)`);
                }
                for (const b of activeGame.blockedPlayers || []) {
                    console.log(warn(`    👤 Blocked: ${b.name} had valid bingo but robot claimed first`));
                }
            }
        }

        // ── 6. Last 5 finished games summary ────────────────────────────────
        console.log(`\n${BOLD}Last 5 Finished Games${RESET}`);
        const finished = await Game.find(
            { stakePerCard: stake, status: 'finished' },
            null,
            { sort: { startTime: -1 }, limit: 5 }
        ).lean();

        if (finished.length === 0) {
            console.log(dim('  No finished games yet.'));
        } else {
            let botWins = 0, humanWins = 0;
            for (const g of finished) {
                const winners    = g.winners || [];
                const botWon     = winners.some(w => String(w.userId).startsWith('bot_'));
                const humanWon   = winners.some(w => !String(w.userId).startsWith('bot_'));
                const allCards   = g.cards || [];
                const botCount   = [...new Set(allCards.filter(c => String(c.ownerId).startsWith('bot_')).map(c => c.ownerId))].length;
                const humanCount = [...new Set(allCards.filter(c => !String(c.ownerId).startsWith('bot_')).map(c => c.ownerId))].length;
                const calls      = g.drawnNumbers?.length ?? 0;
                const blocked    = (g.blockedPlayers || []).length;
                const winnerNames = winners.map(w => `${String(w.userId).startsWith('bot_') ? '🤖' : '👤'} ${w.name}`).join(', ');

                if (botWon)   botWins++;
                if (!botWon && humanWon) humanWins++;

                const time = g.startTime
                    ? new Date(g.startTime).toLocaleTimeString('en-ET', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                    : '?';

                console.log(
                    `  ${time} | ${calls.toString().padStart(2)} calls | ` +
                    `🤖×${botCount} 👤×${humanCount} | ` +
                    `Winner: ${winnerNames || dim('none')}` +
                    (blocked > 0 ? warn(` [${blocked} blocked]`) : '')
                );
            }

            const total = botWins + humanWins;
            console.log(`\n  Bot win rate  : ${botWins}/${total} games = ${pct(botWins, total)}`);
            console.log(`  Human win rate: ${humanWins}/${total} games = ${pct(humanWins, total)}`);
        }

        // ── 7. Robot accounts without a game (idle robots) ───────────────────
        if (bots.length > 0) {
            console.log(`\n${BOLD}Robot Account Balances${RESET}`);
            const sortedBots = [...bots].sort((a, b) => (a.balance ?? 0) - (b.balance ?? 0));
            const lowBal = sortedBots.filter(b => (b.balance ?? 0) < stake);
            if (lowBal.length > 0) {
                console.log(warn(`  ${lowBal.length} robot(s) have balance below the ${stake} birr stake:`));
                for (const b of lowBal.slice(0, 5)) {
                    console.log(`    ${b.username ?? b.telegramId} : ${b.balance ?? 0} birr`);
                }
                if (lowBal.length > 5) console.log(dim(`    … and ${lowBal.length - 5} more`));
            } else {
                console.log(ok(`  All ${bots.length} robots have enough balance for next round`));
            }
            const minBal = Math.min(...bots.map(b => b.balance ?? 0));
            const maxBal = Math.max(...bots.map(b => b.balance ?? 0));
            const avgBal = Math.round(bots.reduce((s, b) => s + (b.balance ?? 0), 0) / bots.length);
            console.log(`  Balance range : ${minBal} – ${maxBal} birr  (avg ${avgBal} birr)`);
        }
    }

    // ── Global problems summary ──────────────────────────────────────────────
    header('Summary');
    if (totalProblems.length === 0) {
        console.log(ok('No problems found — all robots are healthy!\n'));
    } else {
        console.log(err(`${totalProblems.length} problem(s) found:\n`));
        for (const p of totalProblems) {
            console.log(`  ${RED}•${RESET} ${p}`);
        }
        console.log('');
    }
}

run()
    .catch(e => {
        console.error(err(`Fatal error: ${e.message}`));
        process.exit(1);
    })
    .finally(() => mongoose.disconnect());
