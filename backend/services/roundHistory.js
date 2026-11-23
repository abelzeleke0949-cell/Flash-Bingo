/**
 * Round history trimming
 *
 * Each finished round stores every card bought in it (`cards`), which is
 * almost all of a round's size. Only each room's newest KEEP_ROUNDS_WITH_CARDS
 * rounds keep their cards; older rounds have their `cards` list emptied.
 *
 * Older rounds still keep stake, winners (names, card ids, amounts), called
 * numbers and deck shuffle, so:
 *  - the admin Profit Report totals stay correct (totalStake + winners)
 *  - robot card selection still works (drawnNumbers, cardSalt, winners.cardId)
 *  - the admin winner history (newest 50) still shows the winners' cards
 * Lost for trimmed rounds: cards sold / players per round, and the robot-only
 * rounds report (it needs the card owners).
 *
 * Used by GameEngine after every round, and by scripts/trim-round-history.js.
 */

const Game = require('../models/Game');

const KEEP_ROUNDS_WITH_CARDS = 100;

// Finished rounds of `stake` older than its newest `keep`, that still have cards
async function oldRoundsFilter(stake, keep) {
    const newest = await Game.find({ stakePerCard: stake, status: 'finished' })
        .sort({ startTime: -1, _id: -1 })
        .limit(keep)
        .select('_id')
        .lean();
    return {
        stakePerCard: stake,
        status: 'finished',
        _id: { $nin: newest.map(g => g._id) },
        'cards.0': { $exists: true }
    };
}

// Empties the `cards` list of every finished round in room `stake` except its
// newest `keep`. With dryRun, only counts them. Returns { stake, rounds }:
// how many rounds were (or would be) trimmed.
async function stripOldRoundCards(stake, { keep = KEEP_ROUNDS_WITH_CARDS, dryRun = false } = {}) {
    const filter = await oldRoundsFilter(stake, keep);
    if (dryRun) {
        return { stake, rounds: await Game.countDocuments(filter) };
    }
    const result = await Game.updateMany(filter, { $set: { cards: [] } });
    return { stake, rounds: result.modifiedCount || 0 };
}

module.exports = { stripOldRoundCards, oldRoundsFilter, KEEP_ROUNDS_WITH_CARDS };
