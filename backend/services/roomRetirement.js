/**
 * Closed rooms
 *
 * When a room is taken out of game/rooms.js STAKES, its engine no longer
 * runs, so a round that was open there (cards bought, countdown or play under
 * way) would never finish and its players would lose their stake. At startup
 * every such round is closed and each card is refunded to its owner the way
 * it was paid: the real-money part back to the balance, the bonus part back
 * as bonus (Game.cards[].realFraction).
 *
 * Each round is closed with one atomic write that only matches while it is
 * still unfinished, so running this twice (or on two servers) can't refund a
 * card twice. A round that already has winners recorded is left alone and
 * logged — part of it may have been paid, so it needs a manual check.
 */

const Game = require('../models/Game');
const { addBalance, addBonusBalance } = require('./walletService');
const { STAKES } = require('../game/rooms');

const UNFINISHED = ['waiting', 'active', 'settling'];
const round2 = (n) => Math.round(n * 100) / 100;

// Refund one card's owners, split into real and bonus money by realFraction
async function refundCards(cards, stakePerCard) {
    const perOwner = new Map(); // ownerId -> { real, bonus, cards }
    for (const card of cards || []) {
        const rf = Math.min(1, Math.max(0, card.realFraction || 0));
        const entry = perOwner.get(card.ownerId) || { real: 0, bonus: 0, cards: 0 };
        entry.real += stakePerCard * rf;
        entry.bonus += stakePerCard * (1 - rf);
        entry.cards++;
        perOwner.set(card.ownerId, entry);
    }

    let refunded = 0;
    for (const [ownerId, { real, bonus, cards: count }] of perOwner) {
        const realAmount = round2(real);
        const bonusAmount = round2(bonus);
        try {
            if (realAmount > 0) await addBalance(ownerId, realAmount);
            if (bonusAmount > 0) await addBonusBalance(ownerId, bonusAmount);
            refunded += realAmount + bonusAmount;
        } catch (err) {
            console.error(`[ClosedRooms] Refund of ${count} card(s) (${realAmount} real + ${bonusAmount} bonus birr) to ${ownerId} FAILED — refund by hand:`, err.message);
        }
    }
    return { owners: perOwner.size, refunded: round2(refunded) };
}

async function refundClosedRoomRounds() {
    const rounds = await Game.find({ stakePerCard: { $nin: STAKES }, status: { $in: UNFINISHED } })
        .select('_id stakePerCard status winners')
        .lean();

    for (const round of rounds) {
        if ((round.winners || []).length > 0) {
            console.warn(`[ClosedRooms] ${round.stakePerCard} birr round ${round._id} is ${round.status} with winners recorded — NOT refunded, check it by hand`);
            continue;
        }

        // Close it first, in one write that only matches while it is still
        // unfinished and has no winners; only the call that closes it refunds.
        // totalStake goes to 0 and the cards are emptied: the money went back,
        // so the round must not count as sales in the admin reports.
        const before = await Game.findOneAndUpdate(
            { _id: round._id, status: { $in: UNFINISHED }, 'winners.0': { $exists: false } },
            { $set: { status: 'finished', totalStake: 0, cards: [] } },
            { returnDocument: 'before' }
        ).lean();
        if (!before) continue;

        const { owners, refunded } = await refundCards(before.cards, before.stakePerCard);
        console.log(`[ClosedRooms] Closed ${before.stakePerCard} birr round ${before._id} (${before.status}): refunded ${(before.cards || []).length} card(s) to ${owners} owner(s), ${refunded} birr`);
    }
}

module.exports = { refundClosedRoomRounds, refundCards };
