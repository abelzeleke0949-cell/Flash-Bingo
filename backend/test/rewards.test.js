// Daily streak and weekly cashback (services/rewardsService.js).
// Run with: npm test
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const { RewardSettings, PlayerStreak, PlayerDayStats, CashbackRun, CashbackPayout } = require('../models/Rewards');
const walletService = require('../services/walletService');
const broadcastService = require('../services/broadcastService');
const rewards = require('../services/rewardsService');

const q = (value) => ({ lean: async () => value, sort() { return this; }, limit() { return this; }, select() { return this; } });
const dup = () => Object.assign(new Error('duplicate key'), { code: 11000 });

let db, sent, credits, real;
function settings(over = {}) {
    db.settings = {
        key: 'current',
        streak: { enabled: true, amounts: [2, 3, 5, 5, 7, 10, 15], ...(over.streak || {}) },
        cashback: { enabled: true, percent: 10, weekday: 1, hour: 10, minLoss: 50, maxCashback: 500, message: '', ...(over.cashback || {}) }
    };
}

beforeEach(() => {
    db = { settings: null, users: new Map(), streaks: new Map(), stats: [], runs: [], payouts: [] };
    sent = [];
    credits = [];
    real = {
        rsFind: RewardSettings.findOne, rsFou: RewardSettings.findOneAndUpdate, rsUpdate: RewardSettings.updateOne,
        psFind: PlayerStreak.findOne, psUpdate: PlayerStreak.updateOne, psCreate: PlayerStreak.create, psCount: PlayerStreak.countDocuments,
        dsBulk: PlayerDayStats.bulkWrite, dsUpdate: PlayerDayStats.updateOne, dsAgg: PlayerDayStats.aggregate,
        runCreate: CashbackRun.create, runUpdate: CashbackRun.updateOne, runFind: CashbackRun.find,
        payCreate: CashbackPayout.create, payUpdate: CashbackPayout.updateOne,
        userFind: User.find, addBonus: walletService.addBonusBalance, add: walletService.addBalance, bcast: broadcastService.sendBroadcast
    };
    RewardSettings.findOne = () => q(db.settings);
    RewardSettings.updateOne = async () => ({});
    PlayerStreak.findOne = ({ telegramId }) => q(db.streaks.has(telegramId) ? { ...db.streaks.get(telegramId) } : null);
    PlayerStreak.updateOne = async (filter, update) => {
        const s = db.streaks.get(filter.telegramId);
        if (!s || s.lastDay !== filter.lastDay) return { modifiedCount: 0 };
        Object.assign(s, update.$set);
        s.totalEarned += update.$inc.totalEarned;
        return { modifiedCount: 1 };
    };
    PlayerStreak.create = async (doc) => {
        if (db.streaks.has(doc.telegramId)) throw dup();
        db.streaks.set(doc.telegramId, { ...doc });
        return doc;
    };
    const statOf = (telegramId, day) => {
        let s = db.stats.find(x => x.telegramId === telegramId && x.day === day);
        if (!s) db.stats.push(s = { telegramId, day, realSpent: 0, won: 0 });
        return s;
    };
    PlayerDayStats.bulkWrite = async (ops) => {
        for (const { updateOne: { filter, update } } of ops) statOf(filter.telegramId, filter.day).realSpent += update.$inc.realSpent;
    };
    PlayerDayStats.updateOne = async (filter, update) => { statOf(filter.telegramId, filter.day).won += update.$inc.won; };
    PlayerDayStats.aggregate = async ([{ $match: { day } }]) => {
        const totals = new Map();
        for (const s of db.stats.filter(x => x.day >= day.$gte && x.day <= day.$lte)) {
            const t = totals.get(s.telegramId) || { _id: s.telegramId, realSpent: 0, won: 0 };
            t.realSpent += s.realSpent; t.won += s.won;
            totals.set(s.telegramId, t);
        }
        return [...totals.values()];
    };
    CashbackRun.create = async (doc) => {
        if (db.runs.some(r => r.periodEnd === doc.periodEnd)) throw dup();
        const r = { ...doc, _id: `run${db.runs.length}` };
        db.runs.push(r);
        return r;
    };
    CashbackRun.updateOne = async (filter, update) => { Object.assign(db.runs.find(r => r._id === filter._id), update.$set); };
    CashbackPayout.create = async (doc) => {
        if (db.payouts.some(p => p.telegramId === doc.telegramId && p.periodEnd === doc.periodEnd)) throw dup();
        db.payouts.push({ ...doc, status: 'pending' });
    };
    CashbackPayout.updateOne = async (filter, update) => {
        Object.assign(db.payouts.find(p => p.telegramId === filter.telegramId && p.periodEnd === filter.periodEnd), update.$set);
    };
    User.find = (filter) => q([...db.users.values()].filter(u =>
        filter.telegramId.$in.includes(u.telegramId) && u.totalDeposited > 0 && !u.isBot));
    walletService.addBonusBalance = async (id, amount) => { credits.push(['bonus', id, amount]); return { success: true }; };
    walletService.addBalance = async (id, amount) => { credits.push(['real', id, amount]); return { success: true }; };
    broadcastService.sendBroadcast = async (_t, users, makeText) => { for (const u of users) sent.push([u.telegramId, makeText(u)]); return {}; };
    rewards.setTelegramForTests({ sendMessage: async (id, text) => { sent.push([id, text]); } });
    settings();
});
afterEach(() => {
    RewardSettings.findOne = real.rsFind; RewardSettings.findOneAndUpdate = real.rsFou; RewardSettings.updateOne = real.rsUpdate;
    PlayerStreak.findOne = real.psFind; PlayerStreak.updateOne = real.psUpdate; PlayerStreak.create = real.psCreate; PlayerStreak.countDocuments = real.psCount;
    PlayerDayStats.bulkWrite = real.dsBulk; PlayerDayStats.updateOne = real.dsUpdate; PlayerDayStats.aggregate = real.dsAgg;
    CashbackRun.create = real.runCreate; CashbackRun.updateOne = real.runUpdate; CashbackRun.find = real.runFind;
    CashbackPayout.create = real.payCreate; CashbackPayout.updateOne = real.payUpdate;
    User.find = real.userFind; walletService.addBonusBalance = real.addBonus; walletService.addBalance = real.add;
    broadcastService.sendBroadcast = real.bcast;
    rewards.setTelegramForTests(null);
});

const addUser = (telegramId, fields = {}) => db.users.set(telegramId, { telegramId, totalDeposited: 100, ...fields });
// 12:00 Ethiopia time on the given date
const at = (day) => new Date(`${day}T09:00:00Z`);
const round = (owners, stakePerCard = 10, realFraction = 1) => ({ stakePerCard, cards: owners.map(ownerId => ({ ownerId, realFraction })) });

test('days are Ethiopia time (UTC+3)', () => {
    assert.equal(rewards.dayKey(new Date('2026-12-03T20:59:00Z')), '2026-12-03');
    assert.equal(rewards.dayKey(new Date('2026-12-03T21:00:00Z')), '2026-12-04');
    assert.equal(rewards.addDays('2026-12-31', 1), '2027-01-01');
});

test('streak: first round each day pays that day\'s bonus, with a message; same day pays once', async () => {
    addUser('p1');
    await rewards.onRoundStarted(round(['p1']), at('2026-12-01'));
    await rewards.onRoundStarted(round(['p1']), at('2026-12-01'));   // second round, same day
    assert.deepEqual(credits, [['bonus', 'p1', 2]]);
    assert.equal(sent.length, 1);
    assert.match(sent[0][1], /ቀን 1/);
    assert.match(sent[0][1], /2 ብር/);
    assert.match(sent[0][1], /ቀን 2 ሽልማት 3 ብር/); // tells them tomorrow's reward
});

test('streak: consecutive days climb to day 7 (special message), then start again; a missed day resets', async () => {
    addUser('p1');
    const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08'];
    for (const d of days) await rewards.onRoundStarted(round(['p1']), at(d));
    assert.deepEqual(credits.map(c => c[2]), [2, 3, 5, 5, 7, 10, 15, 2]);
    assert.match(sent[6][1], /🏆/);                    // day 7
    assert.match(sent[7][1], /ቀን 1/);                 // day 8 = day 1 again

    // Skips 12-09, plays 12-10: back to day 1
    credits.length = 0;
    await rewards.onRoundStarted(round(['p1']), at('2026-12-10'));
    assert.deepEqual(credits, [['bonus', 'p1', 2]]);
    assert.equal(db.streaks.get('p1').streak, 1);
});

test('streak: only real depositors, and nothing while it is switched off', async () => {
    addUser('dep');
    addUser('never', { totalDeposited: 0 });
    addUser('bot_1', { isBot: true });
    await rewards.onRoundStarted(round(['dep', 'never', 'bot_1']), at('2026-12-01'));
    assert.deepEqual(credits, [['bonus', 'dep', 2]]);

    settings({ streak: { enabled: false } });
    credits.length = 0;
    await rewards.onRoundStarted(round(['dep']), at('2026-12-02'));
    assert.deepEqual(credits, []);
});

test('streak: two rooms starting at the same moment pay the day only once', async () => {
    addUser('p1');
    await rewards.onRoundStarted(round(['p1']), at('2026-12-01'));
    credits.length = 0;
    await Promise.all([
        rewards.onRoundStarted(round(['p1']), at('2026-12-02')),
        rewards.onRoundStarted(round(['p1'], 30), at('2026-12-02'))
    ]);
    assert.deepEqual(credits, [['bonus', 'p1', 3]]);
});

test('spending counts real money only (realFraction); wins are recorded per day; robots ignored', async () => {
    settings({ streak: { enabled: false } });
    await rewards.onRoundStarted({ stakePerCard: 10, cards: [
        { ownerId: 'p1', realFraction: 1 }, { ownerId: 'p1', realFraction: 0.5 }, { ownerId: 'bot_x', realFraction: 0 }
    ] }, at('2026-12-01'));
    await rewards.onPlayerCredited({ userId: 'p1', amount: 8 }, at('2026-12-01'));
    await rewards.onPlayerCredited({ userId: 'bot_x', amount: 50 }, at('2026-12-01'));
    assert.deepEqual(db.stats, [{ telegramId: 'p1', day: '2026-12-01', realSpent: 15, won: 8 }]);
});

test('the cashback week: the 7 days before the pay day, in Ethiopia time', () => {
    settings({ cashback: { weekday: 1, hour: 10 } });  // Monday 10:00
    // Wednesday 2026-12-09: last pay time was Monday 2026-12-07 10:00 (07:00 UTC)
    const p = rewards.cashbackPeriod(db.settings, new Date('2026-12-09T12:00:00Z'));
    assert.equal(p.payAt.toISOString(), '2026-12-07T07:00:00.000Z');
    assert.equal(p.periodStart, '2026-11-30');
    assert.equal(p.periodEnd, '2026-12-06');
    assert.equal(p.nextPayAt.toISOString(), '2026-12-14T07:00:00.000Z');
    // Monday 09:59 Ethiopia time: still the week before
    assert.equal(rewards.cashbackPeriod(db.settings, new Date('2026-12-07T06:59:00Z')).periodEnd, '2026-11-29');
});

test('cashback pays percent of the real-money loss as real money, once per week, with min and max', async () => {
    settings({ cashback: { percent: 10, minLoss: 50, maxCashback: 30, activeSince: new Date('2026-11-01') } });
    addUser('loser');      // spent 200, won 40 -> loss 160 -> 16
    addUser('big');        // loss 1000 -> 100, capped at 30
    addUser('small');      // loss 40 < 50: nothing
    addUser('winner');     // won more than spent: nothing
    addUser('never', { totalDeposited: 0 }); // not a depositor
    db.stats.push(
        { telegramId: 'loser', day: '2026-12-01', realSpent: 150, won: 40 },
        { telegramId: 'loser', day: '2026-12-05', realSpent: 50, won: 0 },
        { telegramId: 'big', day: '2026-12-02', realSpent: 1000, won: 0 },
        { telegramId: 'small', day: '2026-12-02', realSpent: 40, won: 0 },
        { telegramId: 'winner', day: '2026-12-02', realSpent: 100, won: 300 },
        { telegramId: 'never', day: '2026-12-02', realSpent: 500, won: 0 },
        { telegramId: 'loser', day: '2026-12-07', realSpent: 999, won: 0 }  // next week: not counted
    );
    const now = new Date('2026-12-07T07:05:00Z'); // Monday 10:05
    const run = await rewards.runDueCashback(now);
    assert.equal(run.periodEnd, '2026-12-06');
    assert.deepEqual(credits.sort(), [['real', 'big', 30], ['real', 'loser', 16]]);
    assert.equal(run.total, 46);
    await new Promise(r => setImmediate(r));
    const msg = sent.find(s => s[0] === 'loser')[1];
    assert.match(msg, /16 ብር/);
    assert.match(msg, /160 ብር/);
    assert.match(msg, /10%/);

    // Checked again later the same week: nothing more
    credits.length = 0;
    assert.equal(await rewards.runDueCashback(new Date('2026-12-08T07:00:00Z')), null);
    assert.deepEqual(credits, []);
});

test('cashback: switched on mid-week, it waits for the next pay time; off pays nothing', async () => {
    addUser('loser');
    db.stats.push({ telegramId: 'loser', day: '2026-12-02', realSpent: 200, won: 0 });
    settings({ cashback: { activeSince: new Date('2026-12-08T00:00:00Z') } });  // switched on Tuesday
    assert.equal(await rewards.runDueCashback(new Date('2026-12-09T12:00:00Z')), null);
    settings({ cashback: { enabled: false, activeSince: new Date('2026-11-01') } });
    assert.equal(await rewards.runDueCashback(new Date('2026-12-09T12:00:00Z')), null);
    assert.deepEqual(credits, []);
});

test('the admin\'s cashback message fills in amount, percent and loss', () => {
    assert.equal(rewards.cashbackMessage('Got {amount} ({percent}% of {loss})', { amount: 16, percent: 10, loss: 160 }), 'Got 16 (10% of 160)');
    assert.match(rewards.cashbackMessage('', { amount: 16, percent: 10, loss: 160 }), /16 ብር/);
});
