/**
 * Ludo tables: matching players, the money, turns and timers. The rules
 * themselves are in rules.js.
 *
 * Money:
 *  - Joining takes the stake from the player's balance (real money first, as
 *    in bingo); the part paid with real money is remembered (realFraction).
 *  - A table that doesn't fill within WAIT_MS of its last join is cancelled
 *    and everyone is refunded. Leaving a table before it starts refunds too.
 *  - When the game ends the pot (stake x players) is split: commissionPercent
 *    to the house, the rest to the winner straight away.
 *  - Leaving a game that has started, or missing MAX_MISSED_TURNS turns in a
 *    row, forfeits the stake. The last player left wins.
 *  - On a server restart, unfinished tables are cancelled and refunded
 *    (refundUnfinishedTables), except stakes already forfeited.
 *
 * The server rolls the dice (crypto) and checks every move; the app only asks
 * "roll" or "move token i". Every action on every table runs one at a time
 * (run()), so a timer and a player can't act on a table at the same moment.
 */

const crypto = require('crypto');
const User = require('../models/User');
const { LudoSettings, LudoTable } = require('../models/Ludo');
const walletService = require('../services/walletService');
const rules = require('./rules');

const TURN_MS = 15000;
const WAIT_MS = 3 * 60 * 1000;
const MAX_MISSED_TURNS = 3;
const FINISHED_KEEP_MS = 60 * 1000;   // a finished table stays visible this long

// Used when no commission has been saved from the dashboard: 10% of the pot
// to the house, the other 90% to the winner.
const DEFAULT_COMMISSION_PERCENT = 10;
// The commission last read or saved (see getSettings), so finish() can use
// the current rate without waiting on the database
let latestCommissionPercent = null;
const round2 = (n) => Math.round(n * 100) / 100;

let io = null;
let rollDie = () => crypto.randomInt(1, 7);
const tables = new Map();   // id -> table (in memory while waiting/playing, briefly after)

// ---------- one action at a time ----------
let queue = Promise.resolve();
function run(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
}

// ---------- settings ----------
async function getSettings() {
    const doc = await LudoSettings.findOne({ key: 'current' }).lean();
    const settings = {
        enabled: !!doc?.enabled,
        stakes: Array.isArray(doc?.stakes) && doc.stakes.length ? doc.stakes : [10, 20, 50, 100],
        commissionPercent: doc?.commissionPercent ?? DEFAULT_COMMISSION_PERCENT
    };
    latestCommissionPercent = settings.commissionPercent;
    return settings;
}

async function saveSettings({ enabled, stakes, commissionPercent }) {
    if (!Array.isArray(stakes) || stakes.length === 0 || stakes.length > 8) return { error: 'Give 1-8 stake options' };
    const clean = [...new Set(stakes.map(Number))].sort((a, b) => a - b);
    if (clean.some(s => !Number.isFinite(s) || s < 1 || s > 10000)) return { error: 'Each stake must be 1-10000 birr' };
    const pct = Number(commissionPercent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 50) return { error: 'Commission must be 0-50%' };
    await LudoSettings.updateOne(
        { key: 'current' },
        { $set: { enabled: !!enabled, stakes: clean, commissionPercent: pct } },
        { upsert: true }
    );
    return { settings: await getSettings() };
}

// ---------- helpers ----------
const displayName = (u) => u?.username || u?.phoneNumber || `Player-${String(u?.telegramId || '').slice(-4)}`;
const activePlayers = (t) => t.players.filter(p => !p.left);
const playerAt = (t, seat) => t.players.find(p => p.seat === seat);
const findPlayerTable = (telegramId) =>
    [...tables.values()].find(t => (t.status === 'waiting' || t.status === 'playing') &&
        t.players.some(p => p.telegramId === telegramId && !p.left));

function view(t) {
    return {
        id: t.id,
        stake: t.stake,
        size: t.size,
        status: t.status,
        players: t.players.map(p => ({ name: p.name, seat: p.seat, color: rules.COLORS[p.seat], left: p.left, missedTurns: p.missedTurns })),
        seats: rules.seatsFor(t.size),
        tokens: t.tokens,
        turnSeat: t.turnSeat,
        phase: t.phase,
        dice: t.dice,
        lastRoll: t.lastRoll || null,
        legal: t.phase === 'move' ? t.legal : [],
        deadline: t.deadline,
        // Time left, measured on the server (phone clocks can be off)
        msLeft: t.deadline ? Math.max(0, t.deadline - Date.now()) : 0,
        waitMsLeft: t.status === 'waiting' && t.waitUntil ? Math.max(0, t.waitUntil - Date.now()) : 0,
        lastEvent: t.lastEvent,
        pot: t.stake * t.players.length,
        prize: t.prize,
        winnerSeat: t.winnerSeat ?? null,
        tokensToWin: rules.TOKENS_TO_WIN,
        waitUntil: t.status === 'waiting' ? t.waitUntil : null
    };
}

function broadcast(t) {
    if (io) io.to(`ludo-${t.id}`).emit('ludo:state', view(t));
}

async function save(t) {
    await LudoTable.updateOne({ _id: t.id }, {
        $set: {
            status: t.status,
            players: t.players.map(p => ({ telegramId: p.telegramId, name: p.name, seat: p.seat, realFraction: p.realFraction, left: p.left, missedTurns: p.missedTurns })),
            tokens: t.tokens,
            turnSeat: t.turnSeat,
            moves: t.moves,
            pot: t.stake * t.players.length,
            commissionPercent: t.commissionPercent ?? DEFAULT_COMMISSION_PERCENT,
            commission: t.commission || 0,
            prize: t.prize || 0,
            winner: t.winner || null,
            endReason: t.endReason || null,
            startedAt: t.startedAt || null,
            finishedAt: t.finishedAt || null
        }
    }).catch(err => console.error(`[Ludo] Saving table ${t.id} failed:`, err.message));
}

async function refund(player, stake) {
    const real = round2(stake * (player.realFraction || 0));
    const bonus = round2(stake - real);
    if (real > 0) await walletService.addBalance(player.telegramId, real);
    if (bonus > 0) await walletService.addBonusBalance(player.telegramId, bonus, 0);
}

function clearTimer(t) {
    clearTimeout(t.timer);
    t.timer = null;
}

function setTimer(t, ms, fn) {
    clearTimer(t);
    t.timer = setTimeout(() => run(fn).catch(err => console.error(`[Ludo] Timer on ${t.id} failed:`, err.message)), ms);
    t.timer.unref?.();
}

// ---------- joining ----------
// Returns { table } (a view) or { error }
function join(telegramId, stake, size) {
    return run(async () => {
        telegramId = String(telegramId);
        stake = Number(stake);
        size = Number(size);
        const settings = await getSettings();
        if (!settings.enabled) return { error: 'CLOSED' };
        if (!settings.stakes.includes(stake)) return { error: 'BAD_STAKE' };
        if (size !== 2 && size !== 4) return { error: 'BAD_SIZE' };
        if (telegramId.startsWith('bot_')) return { error: 'NOT_ALLOWED' };
        const existing = findPlayerTable(telegramId);
        if (existing) return { error: 'ALREADY_IN_TABLE', table: view(existing) };

        const paid = await walletService.deductBalance(telegramId, stake);
        if (!paid.success) return { error: paid.error === 'Insufficient balance' ? 'INSUFFICIENT' : 'FAILED' };
        const player = {
            telegramId,
            name: displayName(paid.user),
            realFraction: stake > 0 ? round2((paid.deductFromReal || 0) / stake) : 0,
            left: false,
            missedTurns: 0
        };

        try {
            let t = [...tables.values()].find(x => x.status === 'waiting' && x.stake === stake && x.size === size && x.players.length < size);
            const seats = rules.seatsFor(size);
            if (!t) {
                const doc = await LudoTable.create({ stake, size, commissionPercent: settings.commissionPercent, players: [] });
                t = { id: String(doc._id), stake, size, status: 'waiting', players: [], commissionPercent: settings.commissionPercent, moves: 0 };
                tables.set(t.id, t);
            }
            player.seat = seats.find(s => !t.players.some(p => p.seat === s));
            t.players.push(player);

            if (t.players.length === size) {
                start(t);
            } else {
                t.waitUntil = Date.now() + WAIT_MS;
                setTimer(t, WAIT_MS, () => cancelWaiting(t, 'timeout'));
            }
            await save(t);
            broadcast(t);
            return { table: view(t), seat: player.seat };
        } catch (err) {
            await refund(player, stake).catch(e => console.error(`[Ludo] REFUND FAILED — ${telegramId} is owed ${stake}:`, e.message));
            throw err;
        }
    });
}

async function cancelWaiting(t, why) {
    if (t.status !== 'waiting') return;
    clearTimer(t);
    t.status = 'cancelled';
    t.endReason = why === 'timeout' ? 'cancelled' : why;
    t.finishedAt = new Date();
    for (const p of t.players) await refund(p, t.stake);
    await save(t);
    broadcast(t);
    console.log(`[Ludo] ${t.stake} birr ${t.size}-player table ${t.id} cancelled (${why}): ${t.players.length} refunded`);
    setTimeout(() => tables.delete(t.id), FINISHED_KEEP_MS).unref?.();
}

// ---------- playing ----------
function start(t) {
    clearTimer(t);
    t.status = 'playing';
    t.startedAt = new Date();
    t.waitUntil = null;
    t.tokens = rules.newBoard(t.players.map(p => p.seat));
    // Who goes first is random
    t.turnSeat = t.players[crypto.randomInt(0, t.players.length)].seat;
    t.sixes = 0;
    t.lastEvent = { type: 'start' };
    beginTurn(t);
    console.log(`[Ludo] ${t.stake} birr ${t.size}-player table ${t.id} started`);
}

function beginTurn(t) {
    t.phase = 'roll';
    t.dice = null;
    t.legal = [];
    t.acted = false;
    t.sixes = 0;
    t.deadline = Date.now() + TURN_MS;
    setTimer(t, TURN_MS, () => onTimeout(t));
}

// Same player rolls again (after a 6, a capture or reaching home)
function rollAgain(t) {
    t.phase = 'roll';
    t.dice = null;
    t.legal = [];
    t.deadline = Date.now() + TURN_MS;
    setTimer(t, TURN_MS, () => onTimeout(t));
}

// The next seat clockwise whose player is still in the game
function nextSeat(t) {
    const order = rules.seatsFor(t.size).filter(s => t.players.some(p => p.seat === s));
    const i = order.indexOf(t.turnSeat);
    for (let k = 1; k <= order.length; k++) {
        const s = order[(i + k) % order.length];
        if (t.players.some(p => p.seat === s && !p.left)) return s;
    }
    return t.turnSeat;
}

async function endTurn(t) {
    const p = playerAt(t, t.turnSeat);
    if (p) p.missedTurns = t.acted ? 0 : p.missedTurns + 1;
    if (p && !p.left && p.missedTurns >= MAX_MISSED_TURNS) {
        await forfeit(t, p, 'missed-turns');
        return;
    }
    t.turnSeat = nextSeat(t);
    beginTurn(t);
}

async function doRoll(t, manual) {
    if (manual) t.acted = true;
    const dice = rollDie();
    t.dice = dice;
    // What was rolled, kept on show until the next roll — t.dice is cleared
    // as soon as the turn moves on, which hid most rolls from the players
    t.lastRoll = { seat: t.turnSeat, value: dice };
    t.sixes = dice === 6 ? (t.sixes || 0) + 1 : 0;
    const seat = t.turnSeat;

    if (t.sixes === 3) {
        t.lastEvent = { type: 'three-sixes', seat, dice };
        await endTurn(t);
        return;
    }
    const options = rules.distinctMoves(t.tokens, seat, dice);
    if (options.length === 0) {
        t.lastEvent = { type: 'no-move', seat, dice };
        await endTurn(t);
        return;
    }
    if (options.length === 1) {
        await doMove(t, options[0]);
        return;
    }
    t.phase = 'move';
    t.legal = rules.legalMoves(t.tokens, seat, dice);
    t.deadline = Date.now() + TURN_MS;
    setTimer(t, TURN_MS, () => onTimeout(t));
}

async function doMove(t, token) {
    const seat = t.turnSeat;
    const dice = t.dice;
    const r = rules.applyMove(t.tokens, seat, token, dice);
    t.tokens = r.tokens;
    t.moves++;
    t.lastEvent = { type: 'move', seat, token, from: r.from, to: r.to, dice, captured: r.captured, reachedHome: r.reachedHome };
    if (r.won) {
        await finish(t, seat, 'tokens');
        return;
    }
    if (r.extraTurn) rollAgain(t);
    else await endTurn(t);
}

async function onTimeout(t) {
    if (t.status !== 'playing') return;
    if (t.phase === 'roll') {
        await doRoll(t, false);
    } else if (t.phase === 'move') {
        await doMove(t, rules.autoMove(t.tokens, t.turnSeat, t.dice));
    }
    await save(t);
    broadcast(t);
}

async function forfeit(t, p, why) {
    p.left = true;
    t.tokens[p.seat] = t.tokens[p.seat].map(() => rules.BASE);
    t.lastEvent = { type: 'left', seat: p.seat, why };
    console.log(`[Ludo] ${p.telegramId} forfeited table ${t.id} (${why})`);
    const remaining = activePlayers(t);
    if (remaining.length === 1) {
        await finish(t, remaining[0].seat, 'last-player');
        return;
    }
    if (t.turnSeat === p.seat) {
        t.turnSeat = nextSeat(t);
        beginTurn(t);
    }
}

async function finish(t, winnerSeat, reason) {
    clearTimer(t);
    const winner = playerAt(t, winnerSeat);
    const pot = t.stake * t.players.length;
    // A table keeps the rate it opened with, but a commission lowered since
    // (e.g. 20% to 10%) applies straight away — the lobby already shows players the
    // current rate. A raised commission never applies to a table already open.
    // Read from memory, not the database: an await here would let another
    // event act on the table before it is marked finished below.
    let rate = t.commissionPercent ?? DEFAULT_COMMISSION_PERCENT;
    if (latestCommissionPercent !== null) rate = Math.min(rate, latestCommissionPercent);
    t.commissionPercent = rate;
    t.commission = round2(pot * rate / 100);
    t.prize = round2(pot - t.commission);
    t.status = 'finished';
    t.phase = null;
    t.winnerSeat = winnerSeat;
    t.winner = winner.telegramId;
    t.endReason = reason;
    t.finishedAt = new Date();
    t.deadline = null;
    const paid = await walletService.creditWin(winner.telegramId, t.prize, winner.realFraction || 0);
    if (!paid.success) console.error(`[Ludo] PAYOUT FAILED — ${winner.telegramId} is owed ${t.prize} for table ${t.id}`);
    console.log(`[Ludo] Table ${t.id}: ${winner.telegramId} won ${t.prize} birr (pot ${pot}, commission ${t.commission})`);
    if (io && paid.success) io.to(`ludo-${t.id}`).emit('ludo:balance', { seat: winnerSeat, balance: paid.user.balance });
    setTimeout(() => tables.delete(t.id), FINISHED_KEEP_MS).unref?.();
}

// ---------- player actions ----------
function act(telegramId, fn) {
    return run(async () => {
        const t = findPlayerTable(String(telegramId));
        if (!t) return { error: 'NO_TABLE' };
        const p = t.players.find(x => x.telegramId === String(telegramId));
        const result = await fn(t, p);
        if (result?.error) return result;
        await save(t);
        broadcast(t);
        return { table: view(t), seat: p.seat };
    });
}

function roll(telegramId) {
    return act(telegramId, async (t, p) => {
        if (t.status !== 'playing' || t.turnSeat !== p.seat || t.phase !== 'roll') return { error: 'NOT_YOUR_TURN' };
        await doRoll(t, true);
    });
}

function move(telegramId, token) {
    return act(telegramId, async (t, p) => {
        if (t.status !== 'playing' || t.turnSeat !== p.seat || t.phase !== 'move') return { error: 'NOT_YOUR_TURN' };
        token = Number(token);
        if (!t.legal.includes(token)) return { error: 'ILLEGAL_MOVE' };
        t.acted = true;
        await doMove(t, token);
    });
}

function leave(telegramId) {
    return act(telegramId, async (t, p) => {
        if (t.status === 'waiting') {
            t.players = t.players.filter(x => x !== p);
            await refund(p, t.stake);
            if (t.players.length === 0) {
                clearTimer(t);
                t.status = 'cancelled';
                t.endReason = 'cancelled';
                t.finishedAt = new Date();
                setTimeout(() => tables.delete(t.id), FINISHED_KEEP_MS).unref?.();
            }
            return null;
        }
        await forfeit(t, p, 'left');
    });
}

// The player's table (waiting or playing), for reloads
function current(telegramId) {
    const t = findPlayerTable(String(telegramId));
    if (!t) return null;
    const p = t.players.find(x => x.telegramId === String(telegramId));
    return { table: view(t), seat: p.seat };
}

// A socket may watch a table it plays at
function canWatch(telegramId, tableId) {
    const t = tables.get(String(tableId));
    return !!t && t.players.some(p => p.telegramId === String(telegramId));
}

// ---------- startup ----------
async function refundUnfinishedTables() {
    const open = await LudoTable.find({ status: { $in: ['waiting', 'playing'] } }).lean();
    for (const t of open) {
        const closed = await LudoTable.findOneAndUpdate(
            { _id: t._id, status: { $in: ['waiting', 'playing'] } },
            { $set: { status: 'cancelled', endReason: 'server-restart', finishedAt: new Date() } }
        );
        if (!closed) continue;
        const owed = (t.players || []).filter(p => !p.left);
        for (const p of owed) {
            await refund(p, t.stake).catch(err => console.error(`[Ludo] REFUND FAILED — ${p.telegramId} is owed ${t.stake}:`, err.message));
        }
        console.log(`[Ludo] Table ${t._id} (${t.status}) closed by a restart: ${owed.length} player(s) refunded ${t.stake} birr each`);
    }
}

function init(socketServer) {
    io = socketServer;
}

// ---------- admin ----------
async function adminData() {
    const settings = await getSettings();
    const startOfDay = new Date(Date.now() + 3 * 3600 * 1000);
    startOfDay.setUTCHours(0, 0, 0, 0);
    startOfDay.setTime(startOfDay.getTime() - 3 * 3600 * 1000);   // midnight Ethiopia time
    const [today, total, recent] = await Promise.all([
        LudoTable.aggregate([{ $match: { status: 'finished', finishedAt: { $gte: startOfDay } } }, { $group: { _id: null, games: { $sum: 1 }, commission: { $sum: '$commission' } } }]),
        LudoTable.aggregate([{ $match: { status: 'finished' } }, { $group: { _id: null, games: { $sum: 1 }, commission: { $sum: '$commission' } } }]),
        LudoTable.find({ status: 'finished' }).sort({ finishedAt: -1 }).limit(20).lean()
    ]);
    const live = [...tables.values()].filter(t => t.status === 'waiting' || t.status === 'playing');
    return {
        settings,
        live: live.map(t => ({ id: t.id, stake: t.stake, size: t.size, status: t.status, players: t.players.filter(p => !p.left).map(p => p.name), moves: t.moves || 0 })),
        today: { games: today[0]?.games || 0, commission: round2(today[0]?.commission || 0) },
        total: { games: total[0]?.games || 0, commission: round2(total[0]?.commission || 0) },
        recent: recent.map(t => ({
            id: String(t._id), stake: t.stake, size: t.size, pot: t.pot, commission: t.commission, prize: t.prize,
            winner: (t.players || []).find(p => p.telegramId === t.winner)?.name || t.winner,
            endReason: t.endReason, finishedAt: t.finishedAt
        }))
    };
}

// Tests only
function _reset({ dice } = {}) {
    for (const t of tables.values()) clearTimer(t);
    tables.clear();
    latestCommissionPercent = null;
    rollDie = dice || (() => crypto.randomInt(1, 7));
}
function _table(id) { return tables.get(String(id)); }

module.exports = {
    TURN_MS, WAIT_MS, MAX_MISSED_TURNS,
    getSettings, saveSettings, join, roll, move, leave, current, canWatch,
    refundUnfinishedTables, init, adminData, onTimeout: (t) => run(() => onTimeout(t)),
    _reset, _table
};
