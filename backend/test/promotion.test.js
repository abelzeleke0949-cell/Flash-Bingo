// Deposit-bonus promotion tests. Run with: npm test
//
// No database: the Mongoose calls are replaced with small stubs.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const Promotion = require('../models/Promotion');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const walletService = require('../services/walletService');
const promotionService = require('../services/promotionService');

const DAY = 24 * 60 * 60 * 1000;
const lean = (result) => ({ lean: async () => result });

let promo, txns, credited, users;
beforeEach(() => {
    promo = { key: 'current', enabled: true, bannerText: '🎁 20% ቦነስ', depositBonusPercent: 20, maxBonusPerDeposit: 0, startsAt: null, endsAt: null };
    txns = new Map();
    credited = [];
    users = new Map(); // telegramId -> { firstDepositBonusPending }
    Promotion.findOne = () => lean(promo);
    // Atomic "use up the first-deposit offer only if it's still pending" and
    // "take this campaign's bonus only if it isn't taken yet"
    User.findOneAndUpdate = async (filter, update) => {
        if (!users.has(filter.telegramId)) users.set(filter.telegramId, {});
        const u = users.get(filter.telegramId);
        if ('firstDepositBonusPending' in filter && u.firstDepositBonusPending !== filter.firstDepositBonusPending) return null;
        if (filter.promoBonusCampaign && u.promoBonusCampaign === filter.promoBonusCampaign.$ne) return null;
        Object.assign(u, update.$set);
        return u;
    };
    User.updateOne = async (filter, update) => {
        const u = users.get(filter.telegramId);
        if (u && u.promoBonusCampaign === filter.promoBonusCampaign && update.$unset) delete u.promoBonusCampaign;
    };
    walletService.addBonusBalance = async (telegramId, amount, playRequired) => {
        // The player must play cards worth the whole bonus before withdrawing
        assert.equal(playRequired, amount);
        credited.push({ telegramId, amount, locked: true });
        return { success: true, user: { telegramId, balance: 1000 + amount } };
    };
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

// ---------- one bonus per promotion ----------
test('a second deposit in the same promotion gets no bonus, and is told why', async () => {
    promo.campaign = 3;
    const first = await promotionService.applyDepositBonus(deposit('c1', 100), 'p1');
    assert.equal(first.bonus, 20);
    const second = await promotionService.applyDepositBonus(deposit('c2', 300), 'p1');
    assert.equal(second.bonus, 0);
    assert.equal(second.promoAlreadyUsed, true);
    assert.deepEqual(credited, [{ telegramId: 'p1', amount: 20 }]);
    assert.match(promotionService.depositNotice(300, second, 420), /አስቀድመው ወስደዋል/);
    // Other players still get theirs
    assert.equal((await promotionService.applyDepositBonus(deposit('c3', 100), 'p2')).bonus, 20);
});

test('the next promotion gives the bonus again', async () => {
    promo.campaign = 3;
    await promotionService.applyDepositBonus(deposit('n1', 100), 'p1');
    promo.campaign = 4; // switched off and on again
    assert.equal((await promotionService.applyDepositBonus(deposit('n2', 100), 'p1')).bonus, 20);
    assert.equal(credited.length, 2);
});

test('a bonus that could not be paid does not use up the promotion', async () => {
    walletService.addBalance = async () => ({ success: false, error: 'db down' });
    assert.equal((await promotionService.applyDepositBonus(deposit('r1', 100), 'p1')).bonus, 0);
    walletService.addBalance = async (telegramId, amount) => {
        credited.push({ telegramId, amount });
        return { success: true, user: { telegramId, balance: 1000 + amount } };
    };
    assert.equal((await promotionService.applyDepositBonus(deposit('r2', 100), 'p1')).bonus, 20);
});

test('a first-deposit bonus does not use up the promotion bonus', async () => {
    users.set('n9', { firstDepositBonusPending: true });
    const first = await promotionService.applyDepositBonus(deposit('w1', 100), 'n9');
    assert.equal(first.firstDeposit, true);   // 30 first-deposit beats the 20% promotion
    const later = await promotionService.applyDepositBonus(deposit('w2', 100), 'n9');
    assert.equal(later.bonus, 20);             // still gets the promotion bonus once
    const third = await promotionService.applyDepositBonus(deposit('w3', 100), 'n9');
    assert.equal(third.bonus, 0);
});

// ---------- first-deposit bonus ----------
const newPlayer = (id) => users.set(id, { firstDepositBonusPending: true });

test('the first-deposit bonus is 30% of the deposit, at most 100 birr', () => {
    assert.equal(promotionService.firstDepositBonusFor(20), 6);
    assert.equal(promotionService.firstDepositBonusFor(150), 45);
    assert.equal(promotionService.firstDepositBonusFor(1000), 100);
    assert.equal(promotionService.firstDepositBonusFor(5000), 100);
});

test('a new player\'s first deposit gets the locked first-deposit bonus, only once', async () => {
    promo.enabled = false;
    newPlayer('n1');
    const first = await promotionService.applyDepositBonus(deposit('f1', 100), 'n1');
    assert.equal(first.bonus, 30);
    assert.equal(first.firstDeposit, true);
    const second = await promotionService.applyDepositBonus(deposit('f2', 100), 'n1');
    assert.equal(second.bonus, 0);
    assert.deepEqual(credited, [{ telegramId: 'n1', amount: 30, locked: true }]);
});

test('players who registered before the offer get no first-deposit bonus', async () => {
    promo.enabled = false;
    users.set('old', { firstDepositBonusPending: false });
    await promotionService.applyDepositBonus(deposit('o1', 100), 'old');
    await promotionService.applyDepositBonus(deposit('o2', 100), 'unknown'); // no flag at all
    assert.equal(credited.length, 0);
});

test('with a promotion running, a first deposit gets only the bigger bonus', async () => {
    // 100 birr: first-deposit 30 beats the 20% promotion's 20
    newPlayer('n2');
    const small = await promotionService.applyDepositBonus(deposit('p1', 100), 'n2');
    assert.equal(small.bonus, 30);
    assert.equal(small.firstDeposit, true);

    // 1000 birr with a 30% promotion: the promotion's 300 beats the capped 100,
    // and the first-deposit offer is used up either way
    promo.depositBonusPercent = 30;
    newPlayer('n3');
    const big = await promotionService.applyDepositBonus(deposit('p2', 1000), 'n3');
    assert.equal(big.bonus, 300);
    assert.equal(big.firstDeposit, false);
    assert.equal(users.get('n3').firstDepositBonusPending, false);
    assert.deepEqual(credited, [{ telegramId: 'n2', amount: 30, locked: true }, { telegramId: 'n3', amount: 300 }]);
});

test('the deposit message says when the bonus is a play-only first-deposit bonus', () => {
    const msg = promotionService.depositNotice(100, { bonus: 50, percent: 50, firstDeposit: true }, 158);
    assert.match(msg, /የመጀመሪያ ክፍያ 50% ቦነስ: \+50 ብር/);
    assert.match(msg, /ወጪ ማድረግ አይቻልም/);
});

test('the deposit message shows the bonus only when there is one', () => {
    const withBonus = promotionService.depositNotice(100, { bonus: 20, percent: 20 }, 120);
    assert.match(withBonus, /20% ቦነስ: \+20 ብር/);
    assert.match(withBonus, /120 ብር/);
    assert.doesNotMatch(promotionService.depositNotice(100, { bonus: 0, percent: 0 }, 100), /ቦነስ/);
});
