/**
 * Daily streak reward and weekly cashback. Both are for real depositors only
 * (deposited at least once, never robots), run by themselves, and tell the
 * player on Telegram. Settings live in RewardSettings, edited from the admin
 * dashboard's Rewards tab. Days are Ethiopia time (UTC+3).
 *
 * Daily streak — when a round starts, every real depositor holding a card who
 * hasn't been rewarded yet today gets today's reward as BONUS money:
 * amounts[streak - 1]. Playing again the next day moves the streak on (day
 * 1..7, then day 1 again); missing a day starts again at day 1. Only a round
 * that starts counts, so a card bought and cancelled in the countdown doesn't.
 *
 * Weekly cashback — every week at the set weekday + hour it pays REAL
 * (withdrawable) money: percent of each player's real-money loss over the 7
 * days before (real money spent on cards in rounds that started, minus what
 * they won), if the loss is at least minLoss, capped at maxCashback. The
 * spending and winnings are recorded per player per day as rounds start and
 * wins are paid (PlayerDayStats), because finished rounds lose their card
 * lists after a while (roundHistory.js).
 *
 * Double payment is prevented in the database: a streak day is claimed with a
 * write that only matches the player's previous day, a cashback week has a
 * unique run record, and each player's cashback a unique payout record.
 */

const User = require('../models/User');
const { RewardSettings, PlayerStreak, PlayerDayStats, CashbackRun, CashbackPayout } = require('../models/Rewards');
const walletService = require('./walletService');
const broadcastService = require('./broadcastService');

const ETHIOPIA_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STREAK_DAYS = 7;
const DEFAULT_STREAK_AMOUNTS = [2, 3, 5, 5, 7, 10, 15];
const CASHBACK_CHECK_EVERY_MS = 5 * 60 * 1000;
const DEFAULT_CASHBACK_MESSAGE =
    '💸 ሳምንታዊ ካሽባክ!\n\nባለፈው ሳምንት ካጡት {loss} ብር {percent}% — {amount} ብር — ወደ ሂሳብዎ ተመልሷል። ይህ ገንዘብ ሊወጣ (withdraw) ይችላል።\n\nመልካም እድል! 🍀';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const round2 = (n) => Math.round(n * 100) / 100;

// ---------- days (Ethiopia time) ----------
function dayKey(date = new Date()) {
    return new Date(date.getTime() + ETHIOPIA_OFFSET_MS).toISOString().slice(0, 10);
}
function addDays(key, n) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d) + n * DAY_MS).toISOString().slice(0, 10);
}

// ---------- settings ----------
async function getSettings() {
    let doc = await RewardSettings.findOne({ key: 'current' }).lean();
    if (!doc) doc = (await RewardSettings.findOneAndUpdate(
        { key: 'current' }, { $setOnInsert: { key: 'current' } }, { upsert: true, returnDocument: 'after' }
    )).toObject();
    const amounts = Array.isArray(doc.streak?.amounts) && doc.streak.amounts.length === STREAK_DAYS
        ? doc.streak.amounts : DEFAULT_STREAK_AMOUNTS;
    return {
        streak: { enabled: !!doc.streak?.enabled, amounts },
        cashback: {
            enabled: !!doc.cashback?.enabled,
            percent: doc.cashback?.percent ?? 5,
            weekday: doc.cashback?.weekday ?? 1,
            hour: doc.cashback?.hour ?? 10,
            minLoss: doc.cashback?.minLoss ?? 50,
            maxCashback: doc.cashback?.maxCashback ?? 500,
            message: doc.cashback?.message || '',
            activeSince: doc.cashback?.activeSince || null
        }
    };
}

function validNumber(v, min, max) {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

async function saveStreakSettings({ enabled, amounts }) {
    if (!Array.isArray(amounts) || amounts.length !== STREAK_DAYS) return { error: `Give an amount for each of the ${STREAK_DAYS} days` };
    const clean = amounts.map(a => validNumber(a, 0, 1000));
    if (clean.some(a => a === null)) return { error: 'Each day\'s amount must be between 0 and 1000 birr' };
    await RewardSettings.updateOne(
        { key: 'current' },
        { $set: { 'streak.enabled': !!enabled, 'streak.amounts': clean.map(round2) } },
        { upsert: true }
    );
    return { settings: await getSettings() };
}

async function saveCashbackSettings(body, now = new Date()) {
    const percent = validNumber(body.percent, 0, 50);
    const weekday = validNumber(body.weekday, 0, 6);
    const hour = validNumber(body.hour, 0, 23);
    const minLoss = validNumber(body.minLoss, 0, 100000);
    const maxCashback = validNumber(body.maxCashback, 0, 100000);
    if (percent === null) return { error: 'Percent must be between 0 and 50' };
    if (weekday === null || !Number.isInteger(weekday)) return { error: 'Pick a weekday' };
    if (hour === null || !Number.isInteger(hour)) return { error: 'Hour must be 0-23' };
    if (minLoss === null) return { error: 'Minimum loss must be 0 or more' };
    if (maxCashback === null) return { error: 'Maximum cashback must be 0 or more (0 = no maximum)' };
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 3000) : '';

    const before = await getSettings();
    const set = {
        'cashback.enabled': !!body.enabled,
        'cashback.percent': percent,
        'cashback.weekday': weekday,
        'cashback.hour': hour,
        'cashback.minLoss': minLoss,
        'cashback.maxCashback': maxCashback,
        'cashback.message': message
    };
    // Switched on (or the pay time moved): only payouts due from now on count
    const timeChanged = before.cashback.weekday !== weekday || before.cashback.hour !== hour;
    if (body.enabled && (!before.cashback.enabled || timeChanged)) set['cashback.activeSince'] = now;
    await RewardSettings.updateOne({ key: 'current' }, { $set: set }, { upsert: true });
    return { settings: await getSettings() };
}

// ---------- Telegram ----------
let telegramOverride = null; // tests
function telegram() {
    if (telegramOverride) return telegramOverride;
    return require('../bot/index').telegram; // lazy: the bot module is heavy and needs its token
}
function setTelegramForTests(t) { telegramOverride = t; }

async function sendText(telegramId, text, extra) {
    try {
        await telegram().sendMessage(telegramId, text, extra);
    } catch (err) {
        console.warn(`[Rewards] Message to ${telegramId} failed: ${err.message}`);
    }
}

// ---------- who qualifies ----------
async function realDepositors(ids) {
    if (ids.length === 0) return [];
    return User.find(
        { telegramId: { $in: ids }, totalDeposited: { $gt: 0 }, isBot: { $ne: true } },
        'telegramId username phoneNumber botBlocked'
    ).lean();
}
const isRobotId = (id) => String(id).startsWith('bot_');

// ---------- daily streak ----------
function streakMessage(day, amount, amounts) {
    if (day === STREAK_DAYS) {
        return `🏆 እንኳን ደስ አለዎት! ${STREAK_DAYS} ቀን ሳያቋርጡ ተጫውተዋል!\n\n` +
            `🎁 የ${STREAK_DAYS}ኛ ቀን ትልቁ ሽልማት ${amount} ብር ቦነስ ወደ ሂሳብዎ ገቢ ሆኗል።\n\n` +
            `ነገ አዲስ ዙር ይጀምራል — የቀን 1 ሽልማት ${amounts[0]} ብር ነው። 🔥`;
    }
    return `🔥 ቀን ${day} ተከታታይ ጨዋታ!\n\n` +
        `🎁 የዕለቱ ሽልማት ${amount} ብር ቦነስ ወደ ሂሳብዎ ገቢ ሆኗል።\n\n` +
        `ነገም ይጫወቱ — የቀን ${day + 1} ሽልማት ${amounts[day]} ብር ነው! ` +
        `(አንድ ቀን ካመለጠዎት ከቀን 1 ይጀምራል) ⏰`;
}

// Gives today's streak reward to one player if they haven't had it today.
// Returns { day, amount } or null.
async function awardStreak(telegramId, settings, now = new Date()) {
    const today = dayKey(now);
    const prev = await PlayerStreak.findOne({ telegramId }).lean();
    if (prev && prev.lastDay === today) return null;

    const day = prev && prev.lastDay === addDays(today, -1) ? (prev.streak % STREAK_DAYS) + 1 : 1;
    const amount = round2(settings.streak.amounts[day - 1] || 0);

    // Claim today: only one of two rounds starting together can do this
    if (prev) {
        const claimed = await PlayerStreak.updateOne(
            { telegramId, lastDay: prev.lastDay },
            { $set: { lastDay: today, streak: day }, $inc: { totalEarned: amount } }
        );
        if (!claimed.modifiedCount) return null;
    } else {
        try {
            await PlayerStreak.create({ telegramId, lastDay: today, streak: day, totalEarned: amount });
        } catch (err) {
            if (err.code === 11000) return null; // created by the other round just now
            throw err;
        }
    }

    if (amount > 0) {
        const credit = await walletService.addBonusBalance(telegramId, amount, 0);
        if (!credit.success) {
            console.error(`[Streak] Could not credit day ${day} reward ${amount} to ${telegramId}: ${credit.error}`);
            return null;
        }
        await sendText(telegramId, streakMessage(day, amount, settings.streak.amounts));
    }
    return { day, amount };
}

// ---------- round hooks ----------
// A round started: record each real player's real-money spend for the day,
// and give streak rewards. `cards`: [{ ownerId, realFraction }].
async function onRoundStarted({ stakePerCard, cards, startTime }, now = new Date()) {
    const day = dayKey(startTime || now);
    const spent = new Map();
    for (const c of cards || []) {
        if (isRobotId(c.ownerId)) continue;
        const rf = Math.min(1, Math.max(0, c.realFraction || 0));
        spent.set(c.ownerId, (spent.get(c.ownerId) || 0) + (stakePerCard || 0) * rf);
    }
    if (spent.size === 0) return;

    const ops = [...spent].filter(([, amount]) => amount > 0).map(([telegramId, amount]) => ({
        updateOne: { filter: { telegramId, day }, update: { $inc: { realSpent: round2(amount) } }, upsert: true }
    }));
    if (ops.length) await PlayerDayStats.bulkWrite(ops, { ordered: false });

    const settings = await getSettings();
    if (!settings.streak.enabled) return;
    const players = await realDepositors([...spent.keys()]);
    for (const p of players) {
        await awardStreak(p.telegramId, settings, now).catch(err =>
            console.error(`[Streak] Reward for ${p.telegramId} failed:`, err.message));
    }
}

// A win was paid to a player
async function onPlayerCredited({ userId, amount }, now = new Date()) {
    if (isRobotId(userId) || !(amount > 0)) return;
    await PlayerDayStats.updateOne(
        { telegramId: String(userId), day: dayKey(now) },
        { $inc: { won: round2(amount) } },
        { upsert: true }
    );
}

function attachToEngines(engines) {
    for (const engine of Object.values(engines)) {
        engine.on('roundStarted', (round) => {
            onRoundStarted(round).catch(err => console.error('[Rewards] Round start failed:', err.message));
        });
        engine.on('playerCredited', (win) => {
            onPlayerCredited(win).catch(err => console.error('[Rewards] Recording a win failed:', err.message));
        });
    }
}

// ---------- weekly cashback ----------
// The latest pay moment at or before `now`, and the 7 days it pays for
function cashbackPeriod(settings, now = new Date()) {
    const { weekday, hour } = settings.cashback;
    const local = new Date(now.getTime() + ETHIOPIA_OFFSET_MS);
    const back = (local.getUTCDay() - weekday + 7) % 7;
    let payLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - back, hour);
    if (payLocal > local.getTime()) payLocal -= 7 * DAY_MS;
    const payAt = new Date(payLocal - ETHIOPIA_OFFSET_MS);
    const periodEnd = addDays(dayKey(payAt), -1);
    return { payAt, nextPayAt: new Date(payAt.getTime() + 7 * DAY_MS), periodStart: addDays(periodEnd, 6 * -1), periodEnd };
}

// Each qualifying player's loss and cashback for the days start..end
async function cashbackFor(settings, periodStart, periodEnd) {
    const totals = await PlayerDayStats.aggregate([
        { $match: { day: { $gte: periodStart, $lte: periodEnd } } },
        { $group: { _id: '$telegramId', realSpent: { $sum: '$realSpent' }, won: { $sum: '$won' } } }
    ]);
    const { percent, minLoss, maxCashback } = settings.cashback;
    const losers = totals
        .map(t => ({ telegramId: String(t._id), loss: round2((t.realSpent || 0) - (t.won || 0)) }))
        .filter(t => t.loss > 0 && t.loss >= minLoss);
    const depositors = new Map((await realDepositors(losers.map(l => l.telegramId))).map(u => [u.telegramId, u]));
    return losers
        .filter(l => depositors.has(l.telegramId))
        .map(l => {
            let amount = round2(l.loss * percent / 100);
            if (maxCashback > 0) amount = Math.min(amount, maxCashback);
            return { ...l, amount, user: depositors.get(l.telegramId) };
        })
        .filter(l => l.amount >= 0.01);
}

function cashbackMessage(template, { amount, percent, loss }) {
    return (template || DEFAULT_CASHBACK_MESSAGE)
        .replace(/\{amount\}/g, String(amount))
        .replace(/\{percent\}/g, String(percent))
        .replace(/\{loss\}/g, String(loss));
}

// Pays the cashback that's due, if any. Returns the run, or null.
async function runDueCashback(now = new Date()) {
    const settings = await getSettings();
    const cb = settings.cashback;
    if (!cb.enabled || !(cb.percent > 0)) return null;
    const { payAt, periodStart, periodEnd } = cashbackPeriod(settings, now);
    if (now < payAt) return null;
    if (cb.activeSince && payAt < new Date(cb.activeSince)) return null; // due before it was switched on

    // Claim the week: the unique periodEnd lets only one run pay it
    let run;
    try {
        run = await CashbackRun.create({ periodStart, periodEnd, percent: cb.percent, startedAt: now });
    } catch (err) {
        if (err.code === 11000) return null; // already paid (or being paid)
        throw err;
    }

    const due = await cashbackFor(settings, periodStart, periodEnd);
    const paid = [];
    for (const p of due) {
        try {
            await CashbackPayout.create({ telegramId: p.telegramId, periodEnd, loss: p.loss, amount: p.amount });
        } catch (err) {
            if (err.code === 11000) continue; // this player is already paid for this week
            throw err;
        }
        const credit = await walletService.addBalance(p.telegramId, p.amount); // real, withdrawable money
        if (!credit.success) {
            console.error(`[Cashback] Could not pay ${p.amount} to ${p.telegramId}: ${credit.error}`);
            await CashbackPayout.updateOne({ telegramId: p.telegramId, periodEnd }, { $set: { status: 'failed' } });
            continue;
        }
        await CashbackPayout.updateOne({ telegramId: p.telegramId, periodEnd }, { $set: { status: 'paid', paidAt: new Date() } });
        paid.push(p);
    }
    const total = round2(paid.reduce((s, p) => s + p.amount, 0));
    await CashbackRun.updateOne({ _id: run._id }, { $set: { finishedAt: new Date(), players: paid.length, total } });
    console.log(`[Cashback] Week ${periodStart}..${periodEnd}: paid ${total} birr to ${paid.length} player(s) at ${cb.percent}%`);

    // Messages go out at Telegram's pace, after the money
    const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://') ? process.env.FRONTEND_URL : 'https://lightb.tech';
    const extra = { reply_markup: { inline_keyboard: [[{ text: '🎮 Light Bingo ይጫወቱ', web_app: { url: webAppUrl } }]] } };
    const byId = new Map(paid.map(p => [p.telegramId, p]));
    broadcastService.sendBroadcast(telegram(), paid.map(p => p.user).filter(u => !u.botBlocked), (user) => {
        const p = byId.get(user.telegramId);
        const name = user.username || user.phoneNumber || `Player-${String(user.telegramId).slice(-4)}`;
        return `👋 ሰላም ${name}፣\n\n${cashbackMessage(cb.message, { amount: p.amount, percent: cb.percent, loss: p.loss })}`;
    }, extra).catch(err => console.error('[Cashback] Messages failed:', err.message));

    return { periodStart, periodEnd, players: paid.length, total };
}

let cashbackTimer = null;
function startRewardSchedulers() {
    if (cashbackTimer) return;
    const run = () => runDueCashback().catch(err => console.error('[Cashback] Check failed:', err.message));
    run();
    cashbackTimer = setInterval(run, CASHBACK_CHECK_EVERY_MS);
    cashbackTimer.unref?.();
}

// ---------- dashboard ----------
async function dashboardData(now = new Date()) {
    const settings = await getSettings();
    const today = dayKey(now);
    const period = cashbackPeriod(settings, now);
    // This week so far (from the day after the last paid week up to today)
    const weekSoFar = await cashbackFor(settings, addDays(period.periodEnd, 1), today);
    const [rewardedToday, onStreak, runs] = await Promise.all([
        PlayerStreak.countDocuments({ lastDay: today }),
        PlayerStreak.countDocuments({ lastDay: { $in: [today, addDays(today, -1)] } }),
        CashbackRun.find().sort({ periodEnd: -1 }).limit(8).lean()
    ]);
    return {
        settings: { ...settings, cashback: { ...settings.cashback, message: settings.cashback.message || DEFAULT_CASHBACK_MESSAGE } },
        weekdays: WEEKDAYS,
        streak: { rewardedToday, onStreak },
        cashback: {
            nextPayAt: settings.cashback.enabled ? (now < period.payAt ? period.payAt : period.nextPayAt) : null,
            nextPeriod: { start: addDays(period.periodEnd, 1), end: addDays(period.periodEnd, 7) },
            soFar: { players: weekSoFar.length, total: round2(weekSoFar.reduce((s, p) => s + p.amount, 0)) },
            runs: runs.map(r => ({ periodStart: r.periodStart, periodEnd: r.periodEnd, percent: r.percent, players: r.players, total: r.total, finishedAt: r.finishedAt }))
        }
    };
}

module.exports = {
    STREAK_DAYS, DEFAULT_STREAK_AMOUNTS, DEFAULT_CASHBACK_MESSAGE,
    dayKey, addDays, getSettings, saveStreakSettings, saveCashbackSettings,
    awardStreak, streakMessage, onRoundStarted, onPlayerCredited, attachToEngines,
    cashbackPeriod, cashbackFor, cashbackMessage, runDueCashback, startRewardSchedulers,
    dashboardData, setTelegramForTests
};
