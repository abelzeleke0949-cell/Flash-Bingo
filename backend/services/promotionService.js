/**
 * Deposit-bonus promotions
 *
 * While a promotion is active (switched on in the admin dashboard and inside
 * its optional start/end dates), every real deposit gets depositBonusPercent
 * added on top, capped at maxBonusPerDeposit. The bonus is real, withdrawable
 * money (walletService.addBalance), but not counted as a deposit, so deposit
 * totals stay true. The mini app shows the promotion's banner while it's
 * active.
 */

const Promotion = require('../models/Promotion');
const Transaction = require('../models/Transaction');
const walletService = require('./walletService');

const round2 = (n) => Math.round(n * 100) / 100;

// The banner endpoint is hit by every player opening the app, so the active
// promotion is cached briefly. Deposits always read it fresh.
const CACHE_MS = 15000;
let cached = null;
let cachedAt = 0;

async function getPromotion() {
    return Promotion.findOne({ key: 'current' }).lean();
}

function isActive(promo, at = new Date()) {
    if (!promo || !promo.enabled) return false;
    if (promo.startsAt && at < new Date(promo.startsAt)) return false;
    if (promo.endsAt && at > new Date(promo.endsAt)) return false;
    return true;
}

// What the mini app needs for the banner, or null when nothing is running
async function getActivePromotion() {
    if (Date.now() - cachedAt > CACHE_MS) {
        cached = await getPromotion();
        cachedAt = Date.now();
    }
    if (!isActive(cached)) return null;
    return {
        bannerText: cached.bannerText,
        depositBonusPercent: cached.depositBonusPercent,
        maxBonusPerDeposit: cached.maxBonusPerDeposit,
        endsAt: cached.endsAt
    };
}

// Saving from the dashboard should show up straight away
function clearCache() {
    cachedAt = 0;
}

function bonusFor(promo, amount) {
    const raw = amount * (promo.depositBonusPercent || 0) / 100;
    const capped = promo.maxBonusPerDeposit > 0 ? Math.min(raw, promo.maxBonusPerDeposit) : raw;
    return round2(Math.max(0, capped));
}

/**
 * Pays the promotion bonus for one claimed deposit, if a promotion was
 * active when the money arrived (txn.receivedAt — so a deposit an admin
 * claims later still gets the bonus it was sent under). Safe to call more
 * than once: the bonus is recorded on the transaction first, atomically, and
 * only the call that records it pays it.
 * @param {object} txn - the claimed Transaction
 * @param {string} telegramId - who it was credited to
 * @returns {Promise<{bonus: number, percent: number, user?: object}>}
 */
async function applyDepositBonus(txn, telegramId) {
    const promo = await getPromotion();
    if (!isActive(promo, txn.receivedAt ? new Date(txn.receivedAt) : new Date())) {
        return { bonus: 0, percent: 0 };
    }
    const bonus = bonusFor(promo, txn.amount);
    if (bonus <= 0) return { bonus: 0, percent: 0 };

    const recorded = await Transaction.findOneAndUpdate(
        { _id: txn._id, $or: [{ bonusAmount: { $exists: false } }, { bonusAmount: { $lte: 0 } }] },
        { $set: { bonusAmount: bonus } }
    );
    if (!recorded) return { bonus: 0, percent: 0 };

    const result = await walletService.addBalance(telegramId, bonus);
    if (!result.success) {
        console.error(`[Promotion] Bonus ${bonus} recorded on ${txn.txnId} but crediting ${telegramId} failed: ${result.error}`);
        return { bonus: 0, percent: 0 };
    }
    console.log(`🎁 Deposit bonus: +${bonus} ETB (${promo.depositBonusPercent}%) on ${txn.txnId} for ${telegramId}`);
    return { bonus, percent: promo.depositBonusPercent, user: result.user };
}

// The bot message a player gets when their deposit lands
function depositNotice(amount, bonusInfo, balance) {
    const bonusLine = bonusInfo.bonus > 0
        ? `\n🎁 የ${bonusInfo.percent}% ቦነስ: +${bonusInfo.bonus} ብር ተጨምሮልዎታል!`
        : '';
    return `🎉 ሰበር ዜና! የ ${amount} ብር ክፍያዎ በተሳካ ሁኔታ ገቢ ሆኗል!${bonusLine}\n\nአዲሱ ቀሪ ሂሳብዎ: ${balance} ብር።`;
}

module.exports = { getPromotion, getActivePromotion, isActive, bonusFor, applyDepositBonus, depositNotice, clearCache };
