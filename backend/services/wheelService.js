/**
 * Spin the wheel. While the admin has it switched on (dashboard, Rewards tab),
 * every real depositor (deposited at least once, never a robot) can spin it
 * once. Switching it on again starts a new round of spins (a new campaignId).
 * Prizes are REAL, withdrawable money.
 *
 * The server picks the prize (crypto randomness, weighted by each slice's
 * chance) and pays it before answering; the mini app only animates the wheel
 * to the slice it was told. Every slice on the wheel must have a chance above
 * zero, so the wheel never shows a prize that can't be won.
 *
 * Money safety:
 *  - one spin per player per switch-on: a unique WheelSpin (campaignId +
 *    telegramId) is created before anything is paid;
 *  - the budget is reserved with one atomic write that only succeeds while
 *    paid + prize <= budget, so simultaneous spins can't overspend it; a spin
 *    only lands on prizes the remaining budget can still pay, and the wheel
 *    switches itself off once the budget can't pay any money prize.
 */

const crypto = require('crypto');
const User = require('../models/User');
const { RewardSettings, WheelSpin } = require('../models/Rewards');
const walletService = require('./walletService');

const DEFAULT_PRIZES = [
    { label: 'ባዶ 😅', amount: 0, weight: 30 },
    { label: '2 ብር', amount: 2, weight: 25 },
    { label: '3 ብር', amount: 3, weight: 15 },
    { label: '5 ብር', amount: 5, weight: 13 },
    { label: '10 ብር', amount: 10, weight: 9 },
    { label: '20 ብር', amount: 20, weight: 5 },
    { label: '50 ብር', amount: 50, weight: 2 },
    { label: '100 ብር', amount: 100, weight: 1 }
];
const DEFAULT_OPEN_MESSAGE = '🎡 የዕድል መንኮራኩር ተከፍቷል!\n\nአሁኑኑ Light Bingo ገብተው አንድ ጊዜ በነፃ ያሽከርክሩ — እስከ {max} ብር ጥሬ ገንዘብ ያሸንፉ! 🍀';
const MIN_SLICES = 2;
const MAX_SLICES = 12;
const MAX_PRIZE = 1000;

const round2 = (n) => Math.round(n * 100) / 100;

async function getWheel() {
    const doc = await RewardSettings.findOne({ key: 'current' }).lean();
    const w = doc?.wheel || {};
    return {
        enabled: !!w.enabled,
        prizes: Array.isArray(w.prizes) && w.prizes.length >= MIN_SLICES ? w.prizes : DEFAULT_PRIZES,
        budget: w.budget ?? 2000,
        message: w.message || '',
        campaignId: w.campaignId || null,
        startedAt: w.startedAt || null,
        paid: round2(w.paid || 0)
    };
}

// Average payout of one spin
function expectedPerSpin(prizes) {
    const total = prizes.reduce((s, p) => s + p.weight, 0);
    return total > 0 ? round2(prizes.reduce((s, p) => s + p.amount * p.weight, 0) / total) : 0;
}

function openMessage(wheel) {
    const max = Math.max(...wheel.prizes.map(p => p.amount));
    return (wheel.message || DEFAULT_OPEN_MESSAGE).replace(/\{max\}/g, String(max));
}

function winMessage(amount) {
    return `🎉 እንኳን ደስ አለዎት!\n\nየዕድል መንኮራኩሩ ${amount} ብር ሸለመዎት። ገንዘቡ ወደ ሂሳብዎ ገብቷል — መጫወትም ማውጣትም ይችላሉ። 🍀`;
}

function validatePrizes(prizes) {
    if (!Array.isArray(prizes) || prizes.length < MIN_SLICES || prizes.length > MAX_SLICES) {
        return { error: `The wheel needs ${MIN_SLICES}-${MAX_SLICES} slices` };
    }
    const clean = [];
    for (const [i, p] of prizes.entries()) {
        const label = String(p?.label || '').trim().slice(0, 20);
        const amount = Number(p?.amount);
        const weight = Number(p?.weight);
        if (!label) return { error: `Slice ${i + 1} needs a label` };
        if (!Number.isFinite(amount) || amount < 0 || amount > MAX_PRIZE) return { error: `Slice ${i + 1}: prize must be 0-${MAX_PRIZE} birr` };
        // A slice on the wheel must be winnable
        if (!Number.isFinite(weight) || weight <= 0) return { error: `Slice ${i + 1}: chance must be above 0 (every slice on the wheel must be winnable)` };
        clean.push({ label, amount: round2(amount), weight });
    }
    if (!clean.some(p => p.amount > 0)) return { error: 'At least one slice must pay money' };
    return { prizes: clean };
}

// Saves the dashboard form. Switching it on from off starts a new round of
// spins. Returns { wheel, opened } or { error }.
async function saveWheelSettings(body, now = new Date()) {
    const checked = validatePrizes(body.prizes);
    if (checked.error) return checked;
    const budget = Number(body.budget);
    if (!Number.isFinite(budget) || budget < 0) return { error: 'Budget must be 0 or more (0 = no limit)' };
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 3000) : '';

    const before = await getWheel();
    const opened = !!body.enabled && !before.enabled;
    const set = {
        'wheel.enabled': !!body.enabled,
        'wheel.prizes': checked.prizes,
        'wheel.budget': round2(budget),
        'wheel.message': message
    };
    if (opened) {
        set['wheel.campaignId'] = crypto.randomUUID();
        set['wheel.startedAt'] = now;
        set['wheel.paid'] = 0;
    }
    await RewardSettings.updateOne({ key: 'current' }, { $set: set }, { upsert: true });
    return { wheel: await getWheel(), opened };
}

async function isRealDepositor(telegramId) {
    if (String(telegramId).startsWith('bot_')) return false;
    return !!(await User.exists({ telegramId: String(telegramId), totalDeposited: { $gt: 0 }, isBot: { $ne: true } }));
}

// What the mini app needs to show the wheel to this player
async function playerWheel(telegramId) {
    const wheel = await getWheel();
    if (!wheel.enabled || !wheel.campaignId) return { enabled: false };
    const [eligible, spin] = await Promise.all([
        isRealDepositor(telegramId),
        WheelSpin.findOne({ campaignId: wheel.campaignId, telegramId: String(telegramId) }).lean()
    ]);
    return {
        enabled: true,
        eligible,
        spun: spin ? { prizeIndex: spin.prizeIndex, label: spin.label, amount: spin.amount } : null,
        prizes: wheel.prizes.map(p => ({ label: p.label, amount: p.amount }))
    };
}

// Weighted pick among `indexes` of `prizes`, with crypto randomness
function pickIndex(prizes, indexes, random = () => crypto.randomInt(0, 2 ** 32) / 2 ** 32) {
    const total = indexes.reduce((s, i) => s + prizes[i].weight, 0);
    let r = random() * total;
    for (const i of indexes) {
        r -= prizes[i].weight;
        if (r < 0) return i;
    }
    return indexes[indexes.length - 1];
}

// Reserves `amount` of this switch-on's budget. False if it doesn't fit (or
// the wheel was switched off / restarted meanwhile).
async function reserveBudget(wheel, amount) {
    const filter = { key: 'current', 'wheel.enabled': true, 'wheel.campaignId': wheel.campaignId };
    if (wheel.budget > 0) {
        filter.$expr = { $lte: [{ $add: [{ $ifNull: ['$wheel.paid', 0] }, amount] }, '$wheel.budget'] };
    }
    const r = await RewardSettings.updateOne(filter, { $inc: { 'wheel.paid': amount } });
    return r.modifiedCount === 1;
}

async function closeWheel(campaignId, why) {
    await RewardSettings.updateOne({ key: 'current', 'wheel.campaignId': campaignId }, { $set: { 'wheel.enabled': false } });
    console.log(`[Wheel] Switched off by itself: ${why}`);
}

let telegramOverride = null; // tests
function setTelegramForTests(t) { telegramOverride = t; }
async function notify(telegramId, text) {
    try {
        await (telegramOverride || require('../bot/index').telegram).sendMessage(telegramId, text);
    } catch (err) {
        console.warn(`[Wheel] Message to ${telegramId} failed: ${err.message}`);
    }
}

/**
 * One player's spin. Returns
 *   { prizeIndex, label, amount, balance }    a new spin (already paid)
 *   { alreadySpun: true, prizeIndex, label, amount }
 *   { error: 'CLOSED' | 'NOT_ELIGIBLE' | 'FAILED' }
 */
async function spin(telegramId, random) {
    telegramId = String(telegramId);
    const wheel = await getWheel();
    if (!wheel.enabled || !wheel.campaignId) return { error: 'CLOSED' };
    if (!(await isRealDepositor(telegramId))) return { error: 'NOT_ELIGIBLE' };

    // Claim this player's one spin first
    try {
        await WheelSpin.create({ campaignId: wheel.campaignId, telegramId });
    } catch (err) {
        if (err.code !== 11000) throw err;
        const done = await WheelSpin.findOne({ campaignId: wheel.campaignId, telegramId }).lean();
        return { alreadySpun: true, prizeIndex: done?.prizeIndex ?? null, label: done?.label ?? null, amount: done?.amount ?? 0 };
    }
    const release = () => WheelSpin.deleteOne({ campaignId: wheel.campaignId, telegramId }).catch(() => {});

    try {
        const minMoney = Math.min(...wheel.prizes.filter(p => p.amount > 0).map(p => p.amount));
        let picked = null;
        for (let attempt = 0; attempt < 5 && picked === null; attempt++) {
            const fresh = attempt === 0 ? wheel : await getWheel();
            if (!fresh.enabled || fresh.campaignId !== wheel.campaignId) { await release(); return { error: 'CLOSED' }; }
            const remaining = fresh.budget > 0 ? round2(fresh.budget - fresh.paid) : Infinity;
            if (remaining < minMoney) {
                await closeWheel(wheel.campaignId, `budget ${fresh.budget} birr used up`);
                await release();
                return { error: 'CLOSED' };
            }
            // Only prizes the remaining budget can still pay
            const affordable = wheel.prizes.map((p, i) => i).filter(i => wheel.prizes[i].amount <= remaining);
            const index = pickIndex(wheel.prizes, affordable, random);
            const amount = wheel.prizes[index].amount;
            if (amount === 0 || await reserveBudget(wheel, amount)) picked = index;
            // else another spin took the budget in between: pick again
        }
        if (picked === null) { await release(); return { error: 'FAILED' }; }

        const prize = wheel.prizes[picked];
        let balance = null;
        if (prize.amount > 0) {
            const credit = await walletService.addBalance(telegramId, prize.amount); // real money
            if (!credit.success) {
                await RewardSettings.updateOne({ key: 'current', 'wheel.campaignId': wheel.campaignId }, { $inc: { 'wheel.paid': -prize.amount } });
                await release();
                return { error: 'FAILED' };
            }
            balance = credit.user.balance;
        } else {
            balance = (await User.findOne({ telegramId }, 'balance').lean())?.balance ?? null;
        }
        await WheelSpin.updateOne(
            { campaignId: wheel.campaignId, telegramId },
            { $set: { prizeIndex: picked, label: prize.label, amount: prize.amount, status: 'paid' } }
        );
        console.log(`[Wheel] ${telegramId} spun "${prize.label}" (${prize.amount} birr)`);
        if (prize.amount > 0) notify(telegramId, winMessage(prize.amount));
        return { prizeIndex: picked, label: prize.label, amount: prize.amount, balance };
    } catch (err) {
        await release();
        throw err;
    }
}

// Dashboard numbers for the current switch-on
async function wheelStats(depositors) {
    const wheel = await getWheel();
    const [spins, winners] = wheel.campaignId
        ? await Promise.all([
            WheelSpin.countDocuments({ campaignId: wheel.campaignId, status: 'paid' }),
            WheelSpin.countDocuments({ campaignId: wheel.campaignId, status: 'paid', amount: { $gt: 0 } })
        ])
        : [0, 0];
    const perSpin = expectedPerSpin(wheel.prizes);
    const estimate = round2(perSpin * depositors);
    return {
        settings: { ...wheel, message: wheel.message || DEFAULT_OPEN_MESSAGE },
        expectedPerSpin: perSpin,
        depositors,
        estimatedCost: wheel.budget > 0 ? Math.min(estimate, wheel.budget) : estimate,
        spins,
        winners,
        remaining: wheel.budget > 0 ? round2(Math.max(0, wheel.budget - wheel.paid)) : null
    };
}

module.exports = {
    DEFAULT_PRIZES, DEFAULT_OPEN_MESSAGE,
    getWheel, saveWheelSettings, playerWheel, spin, wheelStats,
    expectedPerSpin, openMessage, winMessage, validatePrizes, pickIndex, setTelegramForTests
};
