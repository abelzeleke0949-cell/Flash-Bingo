/**
 * Robot players check. Read-only — makes NO changes.
 *
 * Usage (on the server, from the backend folder):
 *   node scripts/robot-check.js                 history check, last 100 rounds per room
 *   node scripts/robot-check.js 300             history check, last 300 rounds per room
 *   node scripts/robot-check.js --room 10       only the 10 birr room
 *   node scripts/robot-check.js --watch         also watch live rounds for 3 minutes
 *   node scripts/robot-check.js --watch 10      … for 10 minutes
 *   node scripts/robot-check.js --app NAME      pm2 app name (default Flash-Bingo-backend)
 *
 * History check:
 *   1. Settings & accounts — robots on/off, count, accounts, balances, names
 *   2. Joining              — robots per round vs the setting
 *   3. Cards per robot      — no robot above the room's card limit / card plan
 *   4. Marking              — robot cards with called numbers left unmarked
 *   5. Claiming             — robot cards that were complete but never won
 *   6. Results              — how often robots win vs their share of cards
 *   7. Server log           — robot warnings in the pm2 log files
 * Live watch (--watch): follows each room's rounds as they happen — robots
 * joining during the countdown, marking each called number, claiming a win.
 *
 * Every finding is marked ❌ problem, ⚠️ warning or ✅ ok. Exits with code 1
 * if any ❌ was found.
 */

require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const Game = require('../models/Game');
const User = require('../models/User');
const BotRoomConfig = require('../models/BotRoomConfig');
const { STAKES } = require('../game/rooms');
const { GameEngine, linesRequiredFor, maxCardsPerPlayer } = require('../game/engine');
const { multiCardPlan, MIN_BOTS_PER_ROUND, botCountRange, botPoolSize } = require('../services/botManager');

// Robots a round should have: { lo, hi, label } — a range, or lo = hi for a
// fixed count; null when robots are off
function expectedRobots(c) {
    if (!c || !c.enabled || !(c.botCount > 0)) return null;
    const r = botCountRange(c);
    const lo = Math.max(r ? r.min : Math.floor(c.botCount), MIN_BOTS_PER_ROUND);
    const hi = Math.max(r ? r.max : Math.floor(c.botCount), MIN_BOTS_PER_ROUND);
    return { lo, hi, label: lo === hi ? String(lo) : `${lo}–${hi}` };
}

// ---------------------------------------------------------------- options
// Flags: --room N, --watch [N], --app NAME; a bare number = rounds per room
const argv = process.argv.slice(2);
const flags = {};
let roundsArg = null;
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
        const next = argv[i + 1];
        flags[a] = next !== undefined && !next.startsWith('--') ? (i++, next) : true;
    } else if (/^\d+$/.test(a)) {
        roundsArg = Number(a);
    }
}
const ROUNDS = Math.max(1, roundsArg || 100);
const ROOM = flags['--room'] && flags['--room'] !== true ? Number(flags['--room']) : null;
const WATCH = flags['--watch'] === undefined ? 0 : (flags['--watch'] === true ? 3 : Math.max(1, Number(flags['--watch']) || 3));
const APP = flags['--app'] && flags['--app'] !== true ? flags['--app'] : 'Flash-Bingo-backend';
const ROOMS = ROOM ? STAKES.filter(s => s === ROOM) : STAKES;

// ---------------------------------------------------------------- output
let problems = 0;
let warnings = 0;
const ok = (m) => console.log(`  ✅ ${m}`);
const warn = (m) => { warnings++; console.log(`  ⚠️  ${m}`); };
const bad = (m) => { problems++; console.log(`  ❌ ${m}`); };
const info = (m) => console.log(`     ${m}`);
const section = (t) => console.log(`\n━━ ${t} ${'━'.repeat(Math.max(0, 62 - t.length))}`);
const examples = (list, max = 5) => { list.slice(0, max).forEach(l => info(l)); if (list.length > max) info(`… and ${list.length - max} more`); };

const isBot = (id) => String(id).startsWith('bot_');
const round2 = (n) => Math.round((n || 0) * 100) / 100;
const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 1000) / 10}%` : '—');
const when = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) : '?');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Called numbers it took to complete this card (null = never complete)
function completedAt(card, drawn, stake) {
    const checker = { linesRequired: linesRequiredFor(stake) };
    const marks = ['FREE'];
    for (let i = 0; i < drawn.length; i++) {
        if (card.numbers.includes(drawn[i])) {
            marks.push(drawn[i]);
            if (GameEngine.prototype.fullCheckWin.call(checker, card.numbers, marks)) return i + 1;
        }
    }
    return null;
}
const isComplete = (card, drawn, stake) =>
    GameEngine.prototype.fullCheckWin.call({ linesRequired: linesRequiredFor(stake) }, card.numbers, ['FREE', ...drawn]);

// Robots and their card counts in one round
function robotsIn(cards) {
    const perRobot = new Map();
    for (const c of cards) if (isBot(c.ownerId)) perRobot.set(c.ownerId, (perRobot.get(c.ownerId) || 0) + 1);
    return perRobot;
}

// ======================================================== 1. settings
async function checkSettings() {
    section('1. Settings and robot accounts');
    const configs = new Map((await BotRoomConfig.find().lean()).map(c => [c.stake, c]));
    const bots = await User.find({ isBot: true }).select('telegramId username botStake balance').lean();

    for (const stake of ROOMS) {
        const c = configs.get(stake);
        const mine = bots.filter(b => b.botStake === stake);
        const label = `${stake} birr`;
        if (!c || !c.enabled || !(c.botCount > 0)) {
            warn(`${label}: robots are OFF (${mine.length} account(s) kept) — no robots will join this room`);
            continue;
        }
        const target = botPoolSize(c);
        const exp = expectedRobots(c);
        const negative = mine.filter(b => (b.balance || 0) < 0);
        const low = mine.filter(b => (b.balance || 0) < stake);
        ok(`${label}: robots ON — ${exp.label} per round${exp.lo === exp.hi ? '' : ' (random each round)'}, ${mine.length} account(s), top-up ${c.topUpAmount ?? 1000} birr`);
        if (!Number.isInteger(Number(c.botCount))) bad(`${label}: robot count ${c.botCount} is not a whole number`);
        if (mine.length < target) warn(`${label}: only ${mine.length} account(s), up to ${target} robots needed — the rest are created at the next countdown`);
        if (mine.length > target) warn(`${label}: ${mine.length} accounts, at most ${target} needed — the extras are removed at the next settings save`);
        if (negative.length) { bad(`${label}: ${negative.length} robot(s) with a negative balance`); examples(negative.map(b => `${b.telegramId} ${b.username}: ${b.balance}`)); }
        if (low.length) info(`${low.length} robot(s) below one card's price — normal, they top up automatically when they buy`);
    }

    const names = new Map();
    for (const b of bots) { const k = String(b.username || '').trim().toLowerCase(); names.set(k, (names.get(k) || 0) + 1); }
    const dups = [...names.entries()].filter(([, n]) => n > 1);
    if (dups.length) { warn(`${dups.length} robot name(s) shared by more than one robot (renamed automatically at the next countdown)`); examples(dups.map(([n, k]) => `"${n || '(empty)'}" × ${k}`)); }
    else ok(`all ${bots.length} robot names are unique`);
    const stray = bots.filter(b => !STAKES.includes(b.botStake));
    if (stray.length) warn(`${stray.length} robot account(s) in no open room — safe to delete from the dashboard`);
    return configs;
}

// ======================================================== 2–6. history
async function checkHistory(configs) {
    const rooms = [];
    for (const stake of ROOMS) {
        const games = await Game.find({ stakePerCard: stake, status: 'finished', 'cards.0': { $exists: true } })
            .sort({ startTime: -1, _id: -1 })
            .limit(ROUNDS)
            .select('startTime totalStake drawnNumbers winners cards.cardId cards.ownerId cards.numbers cards.markedNumbers')
            .lean();
        rooms.push({ stake, games, config: configs.get(stake) });
    }

    // ---------------------------------------------------------- 2. joining
    section(`2. Robots joining each round (last ${ROUNDS} rounds per room)`);
    for (const { stake, games, config } of rooms) {
        const label = `${stake} birr`;
        if (games.length === 0) { warn(`${label}: no finished rounds with card lists yet`); continue; }
        const counts = games.map(g => robotsIn(g.cards).size);
        const none = counts.filter(n => n === 0).length;
        const exp = expectedRobots(config);
        const target = exp ? exp.label : 0;
        const exact = exp ? counts.filter(n => n >= exp.lo && n <= exp.hi).length : 0;
        const short = games.filter((g, i) => exp && counts[i] > 0 && counts[i] < exp.lo);
        const over = games.filter((g, i) => exp && counts[i] > exp.hi);
        const avg = round2(counts.reduce((a, b) => a + b, 0) / counts.length);
        info(`${label}: ${games.length} round(s) — robots per round min ${Math.min(...counts)}, max ${Math.max(...counts)}, average ${avg}; setting now ${target || 'off'}`);
        if (target && none > 0) warn(`${label}: ${none} round(s) had NO robots (robots off at the time, or they failed to join)`);
        if (target) {
            if (exact === counts.length) ok(`${label}: every round had ${target} robots, as set`);
            else info(`${label}: ${exact} of ${counts.length} round(s) had ${target} robots, as set (${pct(exact, counts.length)})`);
            if (short.length) {
                warn(`${label}: ${short.length} round(s) with fewer robots than the setting — newest:`);
                examples(short.map(g => `${when(g.startTime)}  ${robotsIn(g.cards).size}/${target} robots  round ${g._id}`), 4);
                info('(rounds from before the setting changed are expected here — compare the dates)');
            }
            if (over.length) {
                warn(`${label}: ${over.length} round(s) with MORE robots than the setting — newest:`);
                examples(over.map(g => `${when(g.startTime)}  ${robotsIn(g.cards).size}/${target} robots  round ${g._id}`), 4);
                info('(rounds from before the setting changed are expected here — compare the dates)');
            }
        }
    }

    // ---------------------------------------------------- 3. cards/robot
    section('3. Cards per robot');
    for (const { stake, games } of rooms) {
        const label = `${stake} birr`;
        if (games.length === 0) continue;
        const limit = maxCardsPerPlayer(stake);
        const overLimit = [];
        const offPlan = [];
        let multiRounds = 0;
        for (const g of games) {
            const per = robotsIn(g.cards);
            const plan = multiCardPlan(stake, per.size);         // card counts of the robots allowed more than 1
            const multi = [...per.values()].filter(n => n > 1);
            if (multi.length) multiRounds++;
            for (const [id, n] of per) if (n > limit) overLimit.push(`${when(g.startTime)} ${id}: ${n} cards (limit ${limit}) round ${g._id}`);
            // Rooms of up to 10 robots draw 2–4 cards at random per multi-card
            // robot (the 30 birr room has its own fixed plan), so allow the top
            const smallRoom = per.size <= 10 && stake !== 30;
            const planMax = smallRoom ? Math.min(limit, 4) : (plan.length ? Math.max(...plan) : 1);
            if (multi.length > plan.length || Math.max(1, ...multi) > planMax) {
                offPlan.push(`${when(g.startTime)} round ${g._id}: ${multi.length} robot(s) with 2+ cards (${multi.join(', ')}), plan allows ${plan.length}${plan.length ? ` (${plan.join(', ')})` : ''}`);
            }
        }
        if (overLimit.length) { bad(`${label}: ${overLimit.length} robot(s) above the ${limit}-card limit`); examples(overLimit); }
        if (offPlan.length) { warn(`${label}: ${offPlan.length} round(s) where robots bought more multi-card sets than the card plan`); examples(offPlan, 3); info('(possible after a settings change mid-round; frequent = a bug)'); }
        if (!overLimit.length && !offPlan.length) {
            ok(`${label}: card counts follow the room's plan${stake === 30 ? ' (30 birr: every robot exactly 1 card)' : ''} — ${multiRounds} round(s) had multi-card robots`);
        }
    }

    // --------------------------------------------------------- 4. marking
    section('4. Robot marking (called numbers marked on robot cards)');
    for (const { stake, games } of rooms) {
        const label = `${stake} birr`;
        if (games.length === 0) continue;
        let robotCards = 0;
        const unmarked = [];
        for (const g of games) {
            const drawn = g.drawnNumbers || [];
            const mustBeMarked = new Set(drawn.slice(0, -1)); // the last number may land just after the round closed
            for (const c of g.cards.filter(c => isBot(c.ownerId))) {
                robotCards++;
                const marked = new Set(c.markedNumbers || []);
                const missing = c.numbers.filter(n => mustBeMarked.has(n) && !marked.has(n));
                if (missing.length) unmarked.push(`${when(g.startTime)} round ${g._id} ${c.ownerId} card ${c.cardId}: ${missing.length} called number(s) not marked (${missing.slice(0, 5).join(', ')})`);
            }
        }
        if (unmarked.length === 0) ok(`${label}: all ${robotCards} robot card(s) had every called number marked`);
        else if (unmarked.length <= Math.max(2, robotCards * 0.01)) { warn(`${label}: ${unmarked.length} of ${robotCards} robot card(s) left a number unmarked (rare — a write failed under load)`); examples(unmarked, 3); }
        else { bad(`${label}: ${unmarked.length} of ${robotCards} robot card(s) left called numbers unmarked — robots are not marking reliably`); examples(unmarked); }
        info('(marks are only for display — a robot\'s claim is checked against the called numbers, so a missed mark alone does not lose a win)');
    }

    // -------------------------------------------------------- 5. claiming
    section('5. Robot claiming (robot card complete but no robot won)');
    for (const { stake, games } of rooms) {
        const label = `${stake} birr`;
        if (games.length === 0) continue;
        const lost = [];
        let checked = 0;
        for (const g of games) {
            const robotCards = g.cards.filter(c => isBot(c.ownerId));
            if (!robotCards.length || !(g.winners || []).length) continue;
            checked++;
            if (g.winners.some(w => isBot(w.userId))) continue;
            const drawn = g.drawnNumbers || [];
            const claimedAt = drawn.length;                     // the board freezes on the first claim
            let earliest = null;
            for (const c of robotCards) {
                const at = completedAt(c, drawn, stake);
                if (at !== null && at <= claimedAt && (!earliest || at < earliest.at)) earliest = { at, c };
            }
            if (!earliest) continue;
            const w = g.winners[0];
            const wCard = g.cards.find(c => c.cardId === w.cardId && c.ownerId === w.userId);
            const wAt = wCard ? completedAt(wCard, drawn, stake) : null;
            const gap = wAt === null ? '' : earliest.at < wAt ? `, ${wAt - earliest.at} number(s) BEFORE the player` : ' — same number as the player';
            lost.push(`${when(g.startTime)} round ${g._id}: robot card ${earliest.c.cardId} complete at call ${earliest.at}${gap}; player ${w.name || w.userId} won at call ${claimedAt}`);
        }
        if (lost.length === 0) ok(`${label}: ${checked} round(s) — no robot win was missed`);
        else if (lost.every(l => l.includes('same number'))) { warn(`${label}: ${lost.length} round(s) where a robot tied with the winning player but didn't get in (the room's tie rule, or the claim was a moment late)`); examples(lost, 3); }
        else { bad(`${label}: ${lost.length} round(s) where a robot card was complete EARLIER than the winner but no robot claimed — robot claims are failing or too slow`); examples(lost); info('More detail: node scripts/missed-robot-wins.js 300'); }
    }

    // --------------------------------------------------------- 6. results
    section('6. Results (robot wins vs robot share of cards)');
    for (const { stake, games } of rooms) {
        if (games.length === 0) continue;
        let robotCards = 0, allCards = 0, robotWins = 0, playerWins = 0, shared = 0, robotPaid = 0, robotStake = 0;
        for (const g of games) {
            const rc = g.cards.filter(c => isBot(c.ownerId)).length;
            robotCards += rc; allCards += g.cards.length; robotStake += rc * stake;
            const bw = (g.winners || []).filter(w => isBot(w.userId));
            const pw = (g.winners || []).filter(w => !isBot(w.userId));
            if (bw.length && pw.length) shared++;
            else if (bw.length) robotWins++;
            else if (pw.length) playerWins++;
            robotPaid += bw.reduce((s, w) => s + (w.amount || 0), 0);
        }
        info(`${stake} birr: robots hold ${pct(robotCards, allCards)} of cards and won ${pct(robotWins, games.length)} of rounds alone (players ${pct(playerWins, games.length)}, shared ${pct(shared, games.length)})`);
        info(`         robot stakes ${round2(robotStake)} birr, robot winnings ${round2(robotPaid)} birr`);
    }
    info('Robots claim before players see a number and pick the hottest cards, so they win more often than their card share — expected.');
}

// ======================================================== 7. server log
function readTail(file, bytes) {
    try {
        const size = fs.statSync(file).size;
        const fd = fs.openSync(file, 'r');
        const len = Math.min(size, bytes);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        fs.closeSync(fd);
        return buf.toString('utf8');
    } catch { return null; }
}

function checkLogs() {
    section('7. Robot lines in the server log');
    const dir = process.env.PM2_LOG_DIR || path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'logs');
    const files = [`${APP}-out.log`, `${APP}-error.log`].map(f => path.join(dir, f));
    const text = files.map(f => readTail(f, 15 * 1024 * 1024)).filter(Boolean).join('\n');
    if (!text) { warn(`no pm2 log files found in ${dir} for '${APP}' — run on the server, or pass --app NAME`); return; }
    const lines = text.split('\n');
    info(`read ${lines.length} line(s) from ${dir}`);

    const rounds = new Map();
    for (const l of lines) {
        const m = l.match(/(\d+) birr: robots in round (\d+)\/(\d+)/);
        if (!m) continue;
        const r = rounds.get(m[1]) || { total: 0, short: 0, over: 0, last: '' };
        r.total++;
        if (+m[2] < +m[3]) { r.short++; r.last = l.trim(); }
        rounds.set(m[1], r);
    }
    if (rounds.size === 0) info('no "robots in round" lines yet (they appear 5 s before each round starts)');
    for (const [s, r] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
        if (ROOM && Number(s) !== ROOM) continue;
        if (r.short) { warn(`${s} birr: ${r.short} of ${r.total} round(s) started with robots missing`); info(r.last.slice(0, 160)); }
        else ok(`${s} birr: all ${r.total} round(s) started with every robot in`);
    }

    const groups = [
        ['problem', 'claim errors (robot win may be lost)', /\[BotManager\] claim error for|claim for bot_.* refused/],
        ['problem', 'robot top-up failed / could not afford', /top-up failed for bot|could not afford .* even after top-up/],
        ['problem', 'round setup error', /countdownStarted error|claimOpened error|force-fill error/],
        ['warning', 'robot purchase errors', /buy-in error|force-fill buy failed|cooldown card .* (buy failed|buy error)/],
        ['warning', 'robot deleted before buying (settings saved mid-countdown)', /skipped — account no longer exists/],
        ['warning', 'robot too late (countdown over)', /skipped — countdown already over/],
        ['warning', 'robot lost its card 3 times', /lost the race for its cards/],
        ['warning', 'room out of free cards', /room is full \(/],
        ['warning', 'robot marks failed / caught up later', /robot marks failed|fallback marks failed|robot cards unavailable|catching up on missed marks/],
        ['warning', 'database write retried for robots', /\[BotManager\] .* failed \(attempt \d+\/\d+\)/],
        ['info', 'real player blocked — robot won first (tie rule)', /WIN-GUARD\] Real player/],
        ['info', 'robot blocked — real player won first (tie rule)', /WIN-GUARD\] Robot/]
    ];
    for (const [level, label, re] of groups) {
        const hits = lines.filter(l => re.test(l));
        if (hits.length === 0) { if (level !== 'info') ok(`${label}: none`); continue; }
        if (level === 'problem') bad(`${label}: ${hits.length}`);
        else if (level === 'warning') warn(`${label}: ${hits.length}`);
        else info(`ℹ️  ${label}: ${hits.length}`);
        if (level !== 'info') hits.slice(-2).forEach(h => info(h.trim().slice(0, 170)));
    }
}

// ======================================================== live watch
async function watch(minutes, configs) {
    section(`Live watch — ${minutes} minute(s), rooms ${ROOMS.join(', ')} birr (Ctrl+C to stop)`);
    info('Shows each round as it happens: robots joining during the countdown, marking, claiming.');
    const t0 = Date.now();
    const end = t0 + minutes * 60 * 1000;
    const rounds = new Map(); // gameId -> state
    const secs = (t) => `${Math.round((t - t0) / 1000)}s`.padStart(5);
    const say = (msg) => console.log(`  [${secs(Date.now())}] ${msg}`);
    const summary = { rounds: 0, full: 0, short: 0, markLag: 0, lostClaims: 0 };

    while (Date.now() < end) {
        const since = mongoose.Types.ObjectId.createFromTime(Math.floor((Date.now() - 15 * 60 * 1000) / 1000));
        let open = [];
        try {
            open = await Game.find({ stakePerCard: { $in: ROOMS }, status: { $in: ['waiting', 'active', 'settling'] }, _id: { $gte: since } })
                .select('status stakePerCard drawnNumbers winners.userId cards.cardId cards.ownerId cards.numbers cards.markedNumbers')
                .lean();
        } catch (err) { say(`⚠️  read failed: ${err.message}`); await sleep(3000); continue; }
        const seen = new Set();

        for (const g of open) {
            const id = String(g._id);
            seen.add(id);
            const stake = g.stakePerCard;
            const config = configs.get(stake);
            const exp = expectedRobots(config);
            const target = exp ? exp.lo : 0;               // fewest robots a round may start with
            const targetLabel = exp ? exp.label : '';
            let st = rounds.get(id);
            if (!st) {
                st = { stake, target, targetLabel, status: g.status, firstSeen: Date.now(), samples: [], lastRobots: -1, maxLag: 0, completeSince: null, reportedComplete: false };
                rounds.set(id, st);
                say(`🆕 ${stake} birr: round ${id.slice(-6)} seen (${g.status})${g.status === 'waiting' ? '' : ' — already playing, watching from here'}`);
            }
            const robots = robotsIn(g.cards || []);
            const players = new Set((g.cards || []).filter(c => !isBot(c.ownerId)).map(c => c.ownerId)).size;

            if (g.status === 'waiting') {
                if (robots.size !== st.lastRobots) {
                    st.samples.push(`${Math.round((Date.now() - st.firstSeen) / 1000)}s:${robots.size}`);
                    st.lastRobots = robots.size;
                }
            } else if (st.status === 'waiting') {
                // Countdown over — did every robot get in?
                summary.rounds++;
                const n = robots.size;
                const mark = !st.target ? 'ℹ️ ' : n >= st.target ? '✅' : '⚠️ ';
                if (st.target && n >= st.target) summary.full++; else if (st.target) summary.short++;
                say(`${mark} ${stake} birr: round ${id.slice(-6)} STARTED — ${n} robot(s)${st.target ? ` (setting ${st.targetLabel})` : ''}, ${[...robots.values()].reduce((a, b) => a + b, 0)} robot card(s), ${players} real player(s)`);
                info(`        robots in over the countdown (seconds since first seen:robots): ${st.samples.join(' → ') || 'n/a'}`);
                if (st.target && n < st.target) { warnings++; info('        ⚠️ robots missing — check: node scripts/robot-check.js (section 7) for the reason'); }
            }

            if (g.status === 'active' || g.status === 'settling') {
                const drawn = g.drawnNumbers || [];
                const older = new Set(drawn.slice(0, -1)); // allow the newest number a moment to be marked
                let lagCards = 0;
                for (const c of (g.cards || []).filter(c => isBot(c.ownerId))) {
                    const marked = new Set(c.markedNumbers || []);
                    if (c.numbers.some(n => older.has(n) && !marked.has(n))) lagCards++;
                }
                if (lagCards > st.maxLag) {
                    st.maxLag = lagCards;
                    say(`⚠️  ${stake} birr: round ${id.slice(-6)} — ${lagCards} robot card(s) behind on marking after ${drawn.length} numbers`);
                }
                // A robot card complete for more than ~5 s with no robot winner = claim not landing
                const robotWon = (g.winners || []).some(w => isBot(w.userId));
                const complete = (g.cards || []).filter(c => isBot(c.ownerId) && isComplete(c, drawn, stake));
                if (complete.length && !robotWon) {
                    st.completeSince = st.completeSince || Date.now();
                    if (!st.reportedComplete && Date.now() - st.completeSince > 5000) {
                        st.reportedComplete = true;
                        say(`❌ ${stake} birr: round ${id.slice(-6)} — robot card ${complete[0].cardId} is complete but no robot has won for 5+ s`);
                    }
                } else st.completeSince = null;
            }
            st.status = g.status;
        }

        // Rounds that left the open list just finished
        for (const [id, st] of rounds) {
            if (seen.has(id) || st.done) continue;
            st.done = true;
            const g = await Game.findById(id).select('status drawnNumbers winners cards.cardId cards.ownerId cards.numbers').lean().catch(() => null);
            if (!g || g.status !== 'finished') continue;
            const drawn = g.drawnNumbers || [];
            const winners = g.winners || [];
            if (!winners.length) { say(`ℹ️  ${st.stake} birr: round ${id.slice(-6)} closed with no winner (refunded or cancelled)`); continue; }
            const robotWon = winners.some(w => isBot(w.userId));
            const who = winners.map(w => `${isBot(w.userId) ? '🤖' : '👤'} ${w.name || w.userId}${w.amount ? ` ${w.amount} birr` : ''}`).join(', ');
            let note = '';
            if (!robotWon) {
                let earliest = null;
                for (const c of (g.cards || []).filter(c => isBot(c.ownerId))) {
                    const at = completedAt(c, drawn, st.stake);
                    if (at !== null && at <= drawn.length && (earliest === null || at < earliest)) earliest = at;
                }
                if (earliest !== null && earliest < drawn.length) { note = ` — ❌ a robot card was complete at call ${earliest}, before the winner`; summary.lostClaims++; problems++; }
                else if (earliest !== null) note = ' — a robot tied on the same number (tie rule)';
            }
            if (st.maxLag) summary.markLag++;
            say(`🏁 ${st.stake} birr: round ${id.slice(-6)} FINISHED after ${drawn.length} numbers — winner(s): ${who}${note}`);
        }
        await sleep(2000);
    }

    console.log('');
    info(`Watched ${summary.rounds} round start(s): ${summary.full} with every robot in, ${summary.short} short.`);
    info(`Rounds with robots behind on marking: ${summary.markLag}. Rounds where a robot missed an earlier win: ${summary.lostClaims}.`);
    if (summary.rounds === 0) warn('no round started while watching — is the server running? Try a longer --watch');
}

// ======================================================== main
async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log(`Robot check — ${new Date().toLocaleString()} — rooms ${ROOMS.join(', ')} birr — read-only`);

    const run = async (name, fn, ...a) => { try { return await fn(...a); } catch (err) { bad(`${name} crashed: ${err.message}`); return undefined; } };
    const configs = (await run('Settings', checkSettings)) || new Map();
    await run('History', checkHistory, configs);
    await run('Logs', checkLogs);
    if (WATCH) await run('Live watch', watch, WATCH, configs);

    console.log(`\n━━ Summary ${'━'.repeat(54)}`);
    console.log(problems === 0 && warnings === 0 ? '  ✅ Robots look healthy' : `  ${problems} problem(s) ❌, ${warnings} warning(s) ⚠️`);
    if (!WATCH) console.log('  To see robots working live: node scripts/robot-check.js --watch');
    await mongoose.connection.close();
    process.exit(problems > 0 ? 1 : 0);
}

main().catch(err => {
    console.error('❌ Robot check failed:', err);
    process.exit(2);
});
