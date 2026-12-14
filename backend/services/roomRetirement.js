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
            // The wallet functions report "User not found" as a result, not a
            // throw — check it, or a refund nobody received counts as paid
            if (realAmount > 0) {
                const r = await addBalance(ownerId, realAmount);
                if (!r.success) throw new Error(r.error || 'real-money refund failed');
                refunded += realAmount;
            }
            if (bonusAmount > 0) {
                const r = await addBonusBalance(ownerId, bonusAmount);
                if (!r.success) throw new Error(r.error || 'bonus refund failed');
                refunded += bonusAmount;
            }
        } catch (err) {
            console.error(`[RoundRefund] Refund of ${count} card(s) (${realAmount} real + ${bonusAmount} bonus birr) to ${ownerId} FAILED — refund by hand:`, err.message);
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

/**
 * Rounds abandoned by a restart
 *
 * An engine only ever resumes a round that is still 'waiting'. A round being
 * played ('active') or paid out ('settling') when the server stopped is never
 * picked up again: no more numbers, no winner, no refund — its players lost
 * their stake. Each deploy restarts the server, so every deploy during play
 * left up to one such round per room.
 *
 * This closes those rounds and refunds every real player's cards (robot cards
 * are house money and are not refunded). Only rounds created before
 * `createdBefore` are touched — at startup that is the moment the server
 * started, so a round this server is playing can never be refunded.
 * `createdAfter` limits it to recent rounds (startup passes the last 24 h; the
 * script scripts/refund-abandoned-rounds.js handles older ones on request).
 *
 * A round with winners recorded is left alone and logged: settlement may have
 * partly run, so it needs a manual check. With dryRun nothing is changed.
 * Returns { rounds, refunded, players, skippedWithWinners, details }.
 */
// Stake per player for a list of cards: { ownerId: birr }
function stakeByOwner(cards, stakePerCard) {
    const out = {};
    for (const c of cards) out[c.ownerId] = round2((out[c.ownerId] || 0) + stakePerCard);
    return out;
}

async function refundAbandonedRounds({ createdBefore = new Date(), createdAfter = null, dryRun = false, log = console.log } = {}) {
    const mongoose = require('mongoose');
    const idRange = { $lt: mongoose.Types.ObjectId.createFromTime(Math.floor(createdBefore.getTime() / 1000)) };
    if (createdAfter) idRange.$gte = mongoose.Types.ObjectId.createFromTime(Math.floor(createdAfter.getTime() / 1000));

    const rounds = await Game.find({ stakePerCard: { $in: STAKES }, status: { $in: ['active', 'settling'] }, _id: idRange })
        .select('_id stakePerCard status winners cards.ownerId cards.realFraction')
        .lean();

    const result = { rounds: 0, refunded: 0, players: new Set(), skippedWithWinners: [], details: [] };
    for (const round of rounds) {
        if ((round.winners || []).length > 0) {
            result.skippedWithWinners.push(round);
            log(`[AbandonedRounds] ${round.stakePerCard} birr round ${round._id} is ${round.status} with ${round.winners.length} winner(s) recorded — NOT refunded, check it by hand`);
            continue;
        }
        const playerCards = (round.cards || []).filter(c => !String(c.ownerId).startsWith('bot_'));
        const amount = round2(playerCards.reduce((s, c) => s + round.stakePerCard, 0));

        if (dryRun) {
            result.rounds++;
            result.refunded = round2(result.refunded + amount);
            playerCards.forEach(c => result.players.add(c.ownerId));
            result.details.push({ id: String(round._id), stake: round.stakePerCard, status: round.status, cards: playerCards.length, amount, byOwner: stakeByOwner(playerCards, round.stakePerCard) });
            continue;
        }

        // Close first, in one write that only matches while it is still
        // unfinished and has no winners; only the call that closes it refunds.
        // Stake goes to 0 and cards are emptied so reports don't count it as sales.
        const before = await Game.findOneAndUpdate(
            { _id: round._id, status: { $in: ['active', 'settling'] }, 'winners.0': { $exists: false } },
            { $set: { status: 'finished', totalStake: 0, cards: [] } },
            { returnDocument: 'before' }
        ).lean();
        if (!before) continue;

        const cards = (before.cards || []).filter(c => !String(c.ownerId).startsWith('bot_'));
        const { owners, refunded } = await refundCards(cards, before.stakePerCard);
        result.rounds++;
        result.refunded = round2(result.refunded + refunded);
        cards.forEach(c => result.players.add(c.ownerId));
        result.details.push({ id: String(before._id), stake: before.stakePerCard, status: before.status, cards: cards.length, amount: refunded, byOwner: stakeByOwner(cards, before.stakePerCard) });
        log(`[AbandonedRounds] Closed ${before.stakePerCard} birr round ${before._id} (${before.status}): refunded ${cards.length} player card(s) to ${owners} player(s), ${refunded} birr`);
    }
    result.players = result.players.size;
    return result;
}

module.exports = { refundClosedRoomRounds, refundAbandonedRounds, refundCards };
