// Spin the wheel (services/wheelService.js).
// Run with: npm test
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const { RewardSettings, WheelSpin } = require('../models/Rewards');
const walletService = require('../services/walletService');
const wheel = require('../services/wheelService');

const q = (v) => ({ lean: async () => v });
let doc, spins, users, credits, sent, real;

beforeEach(() => {
    doc = { key: 'current', wheel: { enabled: false, budget: 2000, paid: 0 } };
    spins = [];
    users = new Map([
        ['dep', { telegramId: 'dep', totalDeposited: 100, balance: 50 }],
        ['dep2', { telegramId: 'dep2', totalDeposited: 10, balance: 0 }],
        ['never', { telegramId: 'never', totalDeposited: 0, balance: 5 }]
    ]);
    credits = [];
    sent = [];
    real = {
        rsFind: RewardSettings.findOne, rsUpdate: RewardSettings.updateOne,
        wsCreate: WheelSpin.create, wsFind: WheelSpin.findOne, wsDelete: WheelSpin.deleteOne, wsUpdate: WheelSpin.updateOne,
        uExists: User.exists, uFind: User.findOne, add: walletService.addBalance
    };
    RewardSettings.findOne = () => q(JSON.parse(JSON.stringify(doc)));
    RewardSettings.updateOne = async (filter, update) => {
        if (filter['wheel.enabled'] !== undefined && doc.wheel.enabled !== filter['wheel.enabled']) return { modifiedCount: 0 };
        if (filter['wheel.campaignId'] !== undefined && doc.wheel.campaignId !== filter['wheel.campaignId']) return { modifiedCount: 0 };
        if (filter.$expr) {
            const amount = update.$inc['wheel.paid'];
            if ((doc.wheel.paid || 0) + amount > doc.wheel.budget) return { modifiedCount: 0 };
        }
        for (const [k, v] of Object.entries(update.$set || {})) doc.wheel[k.replace('wheel.', '')] = v;
        for (const [k, v] of Object.entries(update.$inc || {})) doc.wheel[k.replace('wheel.', '')] = (doc.wheel[k.replace('wheel.', '')] || 0) + v;
        return { modifiedCount: 1 };
    };
    const find = (f) => spins.find(s => s.campaignId === f.campaignId && s.telegramId === f.telegramId);
    WheelSpin.create = async (d) => {
        if (find(d)) throw Object.assign(new Error('dup'), { code: 11000 });
        spins.push({ ...d, status: 'spinning', amount: 0 });
    };
    WheelSpin.findOne = (f) => q(find(f) ? { ...find(f) } : null);
    WheelSpin.deleteOne = async (f) => { spins = spins.filter(s => s !== find(f)); };
    WheelSpin.updateOne = async (f, u) => { Object.assign(find(f), u.$set); };
    User.exists = async (f) => {
        const u = users.get(f.telegramId);
        return !!(u && u.totalDeposited > 0);
    };
    User.findOne = (f) => q(users.get(f.telegramId) || null);
    walletService.addBalance = async (id, amount) => {
        users.get(id).balance += amount;
        credits.push([id, amount]);
        return { success: true, user: { balance: users.get(id).balance } };
    };
    wheel.setTelegramForTests({ sendMessage: async (id, text) => { sent.push([id, text]); } });
});
afterEach(() => {
    RewardSettings.findOne = real.rsFind; RewardSettings.updateOne = real.rsUpdate;
    WheelSpin.create = real.wsCreate; WheelSpin.findOne = real.wsFind; WheelSpin.deleteOne = real.wsDelete; WheelSpin.updateOne = real.wsUpdate;
    User.exists = real.uExists; User.findOne = real.uFind; walletService.addBalance = real.add;
    wheel.setTelegramForTests(null);
});

const turnOn = async (over = {}) => wheel.saveWheelSettings({ enabled: true, prizes: wheel.DEFAULT_PRIZES, budget: 2000, message: '', ...over });
const always = (x) => () => x;   // fixed "random" value in [0, 1)

test('the default wheel: 8 slices, every slice winnable, about 5.5 birr per spin', () => {
    assert.equal(wheel.DEFAULT_PRIZES.length, 8);
    assert.ok(wheel.DEFAULT_PRIZES.every(p => p.weight > 0));
    assert.equal(wheel.expectedPerSpin(wheel.DEFAULT_PRIZES), 5.5);
});

test('slices with no chance, no money slice, or bad amounts are refused', () => {
    assert.ok(wheel.validatePrizes([{ label: '500 ብር', amount: 500, weight: 0 }, { label: '2', amount: 2, weight: 1 }]).error);
    assert.ok(wheel.validatePrizes([{ label: 'a', amount: 0, weight: 1 }, { label: 'b', amount: 0, weight: 1 }]).error);
    assert.ok(wheel.validatePrizes([{ label: 'a', amount: 5000, weight: 1 }, { label: 'b', amount: 1, weight: 1 }]).error);
    assert.ok(wheel.validatePrizes([{ label: 'a', amount: 1, weight: 1 }]).error);   // one slice
});

test('switching on starts a new round; saving again while on keeps it', async () => {
    const first = await turnOn();
    assert.equal(first.opened, true);
    const id = doc.wheel.campaignId;
    assert.ok(id);
    const again = await turnOn({ budget: 3000 });
    assert.equal(again.opened, false);
    assert.equal(doc.wheel.campaignId, id);
    await wheel.saveWheelSettings({ enabled: false, prizes: wheel.DEFAULT_PRIZES, budget: 3000 });
    await turnOn();
    assert.notEqual(doc.wheel.campaignId, id);   // a new round: everyone can spin again
});

test('a real depositor spins once and gets real money; a second spin returns the same result', async () => {
    await turnOn();
    // random 0.5 of total weight 100 -> 50 -> past 0(30)+2(25): lands on "2 ብር"... 30+25=55 > 50
    const r = await wheel.spin('dep', always(0.5));
    assert.equal(r.amount, 2);
    assert.equal(r.prizeIndex, 1);
    assert.equal(r.balance, 52);
    assert.deepEqual(credits, [['dep', 2]]);
    assert.equal(doc.wheel.paid, 2);
    assert.match(sent[0][1], /2 ብር/);

    const again = await wheel.spin('dep', always(0.99));
    assert.equal(again.alreadySpun, true);
    assert.equal(again.amount, 2);
    assert.deepEqual(credits, [['dep', 2]]);       // nothing more paid

    const status = await wheel.playerWheel('dep');
    assert.deepEqual(status.spun, { prizeIndex: 1, label: '2 ብር', amount: 2 });
});

test('players who never deposited cannot spin; a closed wheel cannot be spun', async () => {
    assert.equal((await wheel.spin('dep', always(0.5))).error, 'CLOSED');
    await turnOn();
    assert.equal((await wheel.spin('never', always(0.5))).error, 'NOT_ELIGIBLE');
    assert.equal((await wheel.playerWheel('never')).eligible, false);
    assert.deepEqual(credits, []);
});

test('the budget is never overspent, and the wheel switches itself off when it can\'t pay', async () => {
    await turnOn({ budget: 60 });
    // 0.995 -> the 100 birr slice, which doesn't fit 60: picked among what fits (up to 50)
    const r = await wheel.spin('dep', always(0.995));
    assert.equal(r.amount, 50);
    assert.equal(doc.wheel.paid, 50);
    // 10 left: the next spin can win at most 10
    const r2 = await wheel.spin('dep2', always(0.999));
    assert.ok(r2.amount <= 10);
    assert.ok(doc.wheel.paid <= 60);
    // Budget used up below the smallest money prize (2): the wheel closes
    doc.wheel.paid = 59;
    users.set('dep3', { telegramId: 'dep3', totalDeposited: 5, balance: 0 });
    assert.equal((await wheel.spin('dep3', always(0.5))).error, 'CLOSED');
    assert.equal(doc.wheel.enabled, false);
    assert.equal(spins.find(s => s.telegramId === 'dep3'), undefined);  // their spin wasn't used up
});

test('weighted pick follows the chances', () => {
    const prizes = [{ amount: 0, weight: 3 }, { amount: 1, weight: 1 }];
    assert.equal(wheel.pickIndex(prizes, [0, 1], always(0.74)), 0);
    assert.equal(wheel.pickIndex(prizes, [0, 1], always(0.76)), 1);
    let hits = 0;
    for (let i = 0; i < 4000; i++) if (wheel.pickIndex(prizes, [0, 1]) === 1) hits++;
    assert.ok(hits > 800 && hits < 1200, `about 25% (${hits}/4000)`);
});

test('the open message names the biggest prize', () => {
    assert.match(wheel.openMessage({ prizes: wheel.DEFAULT_PRIZES, message: '' }), /100 ብር/);
    assert.equal(wheel.openMessage({ prizes: wheel.DEFAULT_PRIZES, message: 'Up to {max}!' }), 'Up to 100!');
});
