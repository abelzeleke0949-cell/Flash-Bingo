// Deposit-bonus promotion tests. Run with: npm test
//
// No database: the Mongoose calls are replaced with small stubs.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const Promotion = require('../models/Promotion');
const Transaction = require('../models/Transaction');
const walletService = require('../services/walletService');
const promotionService = require('../services/promotionService');

const DAY = 24 * 60 * 60 * 1000;
const lean = (result) => ({ lean: async () => result });

let promo, txns, credited;
beforeEach(() => {
    promo = { key: 'current', enabled: true, bannerText: '🎁 20% ቦነስ', depositBonusPercent: 20, maxBonusPerDeposit: 0, startsAt: null, endsAt: null };
    txns = new Map();
    credited = [];
    Promotion.findOne = () => lean(promo);
    // Atomic "record the bonus only if none is recorded yet"
    Transaction.findOneAndUpdate = async (filter, update) => {
        const t = txns.get(filter._id);
        if (!t || (t.bonusAmount || 0) > 0) return null;
        Object.assign(t, update.$set);
        return t;
    };
    walletService.addBalance = async (telegramId, amount) => {
        credited.push({ telegramId, amount });
        return { success: true, user: { telegramId, balance: 1000 + amount } };
    };
});

function deposit(id, amount, receivedAt = new Date()) {
    const t = { _id: id, txnId: `T${id}`, amount, receivedAt, bonusAmount: 0 };
    txns.set(id, t);
    return t;
}

test('the bonus is the percentage of the deposit, capped at the maximum', () => {
    assert.equal(promotionService.bonusFor({ depositBonusPercent: 20, maxBonusPerDeposit: 0 }, 100), 20);
    assert.equal(promotionService.bonusFor({ depositBonusPercent: 20, maxBonusPerDeposit: 50 }, 1000), 50);
    assert.equal(promotionService.bonusFor({ depositBonusPercent: 15, maxBonusPerDeposit: 0 }, 33), 4.95);
    assert.equal(promotionService.bonusFor({ depositBonusPercent: 0, maxBonusPerDeposit: 0 }, 500), 0);
});

test('a promotion is only active when switched on and inside its dates', () => {
    const now = new Date();
    assert.equal(promotionService.isActive({ ...promo, enabled: false }, now), false);
    assert.equal(promotionService.isActive(promo, now), true);
    assert.equal(promotionService.isActive({ ...promo, startsAt: new Date(now - DAY) }, now), true);
    assert.equal(promotionService.isActive({ ...promo, startsAt: new Date(+now + DAY) }, now), false); // not started
    assert.equal(promotionService.isActive({ ...promo, endsAt: new Date(now - DAY) }, now), false);    // over
    assert.equal(promotionService.isActive(null, now), false);
});

test('a deposit during a promotion gets the bonus as real money', async () => {
    const t = deposit('a', 200);
    const info = await promotionService.applyDepositBonus(t, 'p1');
    assert.equal(info.bonus, 40);
    assert.equal(info.percent, 20);
    assert.deepEqual(credited, [{ telegramId: 'p1', amount: 40 }]);
    assert.equal(txns.get('a').bonusAmount, 40);
});

test('a deposit never gets its bonus twice', async () => {
    const t = deposit('b', 100);
    await promotionService.applyDepositBonus(t, 'p1');
    const again = await promotionService.applyDepositBonus(t, 'p1');
    assert.equal(again.bonus, 0);
    assert.equal(credited.length, 1);
});

test('no bonus when the promotion is off, or the money arrived outside its dates', async () => {
    promo.enabled = false;
    await promotionService.applyDepositBonus(deposit('c', 100), 'p1');
    promo.enabled = true;
    promo.endsAt = new Date(Date.now() - DAY);
    await promotionService.applyDepositBonus(deposit('d', 100), 'p1');
    assert.equal(credited.length, 0);
});

test('a deposit made during the promotion keeps its bonus when claimed after it ends', async () => {
    promo.endsAt = new Date(Date.now() - DAY);
    const t = deposit('e', 100, new Date(Date.now() - 2 * DAY)); // money arrived while it ran
    const info = await promotionService.applyDepositBonus(t, 'p1');
    assert.equal(info.bonus, 20);
});

test('the deposit message shows the bonus only when there is one', () => {
    const withBonus = promotionService.depositNotice(100, { bonus: 20, percent: 20 }, 120);
    assert.match(withBonus, /20% ቦነስ: \+20 ብር/);
    assert.match(withBonus, /120 ብር/);
    assert.doesNotMatch(promotionService.depositNotice(100, { bonus: 0, percent: 0 }, 100), /ቦነስ/);
});
