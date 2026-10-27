/**
 * Deposit-bonus promotions
 *
 * While a promotion is active (switched on in the admin dashboard and inside
 * its optional start/end dates), every real deposit gets depositBonusPercent
 * added on top, capped at maxBonusPerDeposit. The bonus is real, withdrawable
 * money (walletService.addBalance), but not counted as a deposit, so deposit
 * totals stay true. The mini app shows the promotion's banner while it's
 * active.
 *
 * First-deposit bonus: a player's first deposit after registering gets
 * FIRST_DEPOSIT_BONUS_PERCENT on top, capped at FIRST_DEPOSIT_BONUS_MAX, as
 * locked bonus money — playable, never withdrawable. Only players who
 * registered after it launched get it (User.firstDepositBonusPending). If a
 * promotion is also running, the player gets whichever bonus is bigger.
 */

const Promotion = require('../models/Promotion');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const Game = require('../models/Game');
const walletService = require('./walletService');

const FIRST_DEPOSIT_BONUS_PERCENT = 30;
const FIRST_DEPOSIT_BONUS_MAX = 100;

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
        bannerStyle: cached.bannerStyle || 'gold',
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

function firstDepositBonusFor(amount) {
    return round2(Math.max(0, Math.min(amount * FIRST_DEPOSIT_BONUS_PERCENT / 100, FIRST_DEPOSIT_BONUS_MAX)));
}

/**
 * Pays the bonus for one claimed deposit: the first-deposit bonus if this is
 * the player's first deposit, the promotion bonus if a promotion was active
 * when the money arrived (txn.receivedAt — so a deposit an admin claims later
 * still gets the bonus it was sent under), or the bigger of the two if both
 * apply. The promotion bonus is paid once per player per promotion
 * (Promotion.campaign); the first-deposit bonus doesn't use that up. Safe to
 * call more than once: the bonus is recorded on the transaction first,
 * atomically, and only the call that records it pays it.
 * @param {object} txn - the claimed Transaction
 * @param {string} telegramId - who it was credited to
 * @returns {Promise<{bonus: number, percent: number, firstDeposit?: boolean, promoAlreadyUsed?: boolean, user?: object}>}
 */
async function applyDepositBonus(txn, telegramId) {
    telegramId = String(telegramId);
    const promo = await getPromotion();
    let promoBonus = isActive(promo, txn.receivedAt ? new Date(txn.receivedAt) : new Date())
        ? bonusFor(promo, txn.amount)
        : 0;

    // The first deposit uses up the first-deposit offer, whichever bonus it ends up paying
    const firstDeposit = await User.findOneAndUpdate(
        { telegramId, firstDepositBonusPending: true },
        { $set: { firstDepositBonusPending: false } }
    );
    const firstBonus = firstDeposit ? firstDepositBonusFor(txn.amount) : 0;
    let useFirst = firstBonus > 0 && firstBonus >= promoBonus;

    // Paying the promotion bonus takes this player's one bonus for this
    // campaign, in the same atomic write that checks it's still free
    const campaign = promo?.campaign || 0;
    let promoAlreadyUsed = false;
    if (!useFirst && promoBonus > 0) {
        const claimed = await User.findOneAndUpdate(
            { telegramId, promoBonusCampaign: { $ne: campaign } },
            { $set: { promoBonusCampaign: campaign } }
        );
        if (!claimed) {
            promoBonus = 0;
            promoAlreadyUsed = true;
            useFirst = firstBonus > 0;
        }
    }
    const usedPromo = !useFirst && promoBonus > 0;
    // Gives the campaign's bonus back if it ends up not being paid
    const releasePromo = () => usedPromo && User.updateOne(
        { telegramId, promoBonusCampaign: campaign },
        { $unset: { promoBonusCampaign: 1 } }
    ).catch(() => {});

    const bonus = useFirst ? firstBonus : promoBonus;
    if (bonus <= 0) return { bonus: 0, percent: 0, promoAlreadyUsed };

    const recorded = await Transaction.findOneAndUpdate(
        { _id: txn._id, $or: [{ bonusAmount: { $exists: false } }, { bonusAmount: { $lte: 0 } }] },
        { $set: { bonusAmount: bonus } }
    );
    if (!recorded) {
        await releasePromo();
        return { bonus: 0, percent: 0 };
    }

    // A first-deposit bonus must be played (cards worth the bonus) before the
    // player's next withdrawal — see recordBonusPlay and walletService.freezeBalance
    const result = useFirst
        ? await walletService.addBonusBalance(telegramId, bonus, bonus)
        : await walletService.addBalance(telegramId, bonus);
    if (!result.success) {
        console.error(`[Promotion] Bonus ${bonus} recorded on ${txn.txnId} but crediting ${telegramId} failed: ${result.error}`);
        await releasePromo();
        return { bonus: 0, percent: 0 };
    }
    const percent = useFirst ? FIRST_DEPOSIT_BONUS_PERCENT : promo.depositBonusPercent;
    console.log(`🎁 ${useFirst ? 'First-deposit' : 'Deposit'} bonus: +${bonus} ETB (${percent}%) on ${txn.txnId} for ${telegramId}`);
    return { bonus, percent, firstDeposit: useFirst, user: result.user };
}

/**
 * Counts a round's cards toward each owner's bonusPlayRemaining. Called once
 * the round has started, when its cards are final (nothing refunds a started
 * round), so cards bought and then cancelled during the countdown don't count.
 * Not awaited by the engine and never throws.
 */
async function recordBonusPlay(gameId) {
    try {
        const game = await Game.findById(gameId).select('stakePerCard cards.ownerId').lean();
        if (!game) return;
        const spend = new Map();
        for (const c of game.cards || []) spend.set(c.ownerId, (spend.get(c.ownerId) || 0) + (game.stakePerCard || 0));

        const ownerIds = [...spend.keys()];
        if (ownerIds.length === 0) return;
        const owing = await User.find({ telegramId: { $in: ownerIds }, bonusPlayRemaining: { $gt: 0 } })
            .select('telegramId').lean();
        for (const { telegramId } of owing) {
            await User.updateOne(
                { telegramId, bonusPlayRemaining: { $gt: 0 } },
                { $inc: { bonusPlayRemaining: -spend.get(telegramId) } }
            );
        }
        if (owing.length > 0) {
            // Played more than was owed — settle at 0, not below
            await User.updateMany(
                { telegramId: { $in: owing.map(u => u.telegramId) }, bonusPlayRemaining: { $lt: 0 } },
                { $set: { bonusPlayRemaining: 0 } }
            );
        }
    } catch (err) {
        console.error(`[Promotion] recordBonusPlay(${gameId}) failed:`, err.message);
    }
}

// The bot message a player gets when their deposit lands
function depositNotice(amount, bonusInfo, balance) {
    const bonusLine = bonusInfo.bonus <= 0
        ? (bonusInfo.promoAlreadyUsed
            ? `\nℹ️ የዚህን ፕሮሞሽን ቦነስ አስቀድመው ወስደዋል። ቀጣዩን ቦነስ በሚቀጥለው ፕሮሞሽን ያገኛሉ። (You already got this promotion's bonus — the next one comes with the next promotion.)`
            : '')
        : bonusInfo.firstDeposit
            ? `\n🎁 የመጀመሪያ ክፍያ ${bonusInfo.percent}% ቦነስ: +${bonusInfo.bonus} ብር ተጨምሮልዎታል! (ለጨዋታ ብቻ የሚውል፣ ወጪ ማድረግ አይቻልም)`
            : `\n🎁 የ${bonusInfo.percent}% ቦነስ: +${bonusInfo.bonus} ብር ተጨምሮልዎታል!`;
    return `🎉 ሰበር ዜና! የ ${amount} ብር ክፍያዎ በተሳካ ሁኔታ ገቢ ሆኗል!${bonusLine}\n\nአዲሱ ቀሪ ሂሳብዎ: ${balance} ብር።`;
}

module.exports = { FIRST_DEPOSIT_BONUS_PERCENT, FIRST_DEPOSIT_BONUS_MAX, getPromotion, getActivePromotion, isActive, bonusFor, firstDepositBonusFor, applyDepositBonus, recordBonusPlay, depositNotice, clearCache };
