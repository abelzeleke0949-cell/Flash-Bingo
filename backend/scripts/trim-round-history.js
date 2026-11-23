/**
 * Keeps the full history (with cards) of only each room's newest rounds.
 *
 * Every room's finished rounds older than its newest [keep] (default 100) have
 * their `cards` list removed. They keep stake, winners, amounts and called
 * numbers, so Profit Report totals stay correct and robots keep working.
 * See services/roundHistory.js. The server also does this after every round.
 *
 * Without --confirm it only SHOWS what it would change (nothing is changed).
 * Removing cards can't be undone — back up the database first.
 *
 * Usage:
 *   node scripts/trim-round-history.js                  (preview, keep 100)
 *   node scripts/trim-round-history.js 100 --confirm    (trim, keep 100)
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');
const { stripOldRoundCards, oldRoundsFilter, KEEP_ROUNDS_WITH_CARDS } = require('../services/roundHistory');

const mb = (bytes) => `${((bytes || 0) / 1024 / 1024).toFixed(1)} MB`;

// Uncompressed size of the card lists that would be removed (null if the
// database is too old for $bsonSize)
async function cardBytes(filter) {
    try {
        const [r] = await Game.aggregate([
            { $match: filter },
            { $group: { _id: null, bytes: { $sum: { $bsonSize: { c: '$cards' } } } } }
        ]).allowDiskUse(true);
        return r ? r.bytes : 0;
    } catch {
        return null;
    }
}

async function main() {
    const args = process.argv.slice(2);
    const confirm = args.includes('--confirm');
    const keep = Math.max(1, parseInt(args.find(a => /^\d+$/.test(a)), 10) || KEEP_ROUNDS_WITH_CARDS);
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log(confirm
        ? `⚠️  Connected — removing cards from rounds older than each room's newest ${keep}\n`
        : `✅ Connected — PREVIEW only, nothing will be changed (add --confirm to trim)\n`);

    const stakes = (await Game.distinct('stakePerCard', { status: 'finished' })).sort((a, b) => a - b);
    let totalRounds = 0;
    let totalBytes = 0;
    let sizeKnown = true;

    for (const stake of stakes) {
        const finished = await Game.countDocuments({ stakePerCard: stake, status: 'finished' });
        const filter = await oldRoundsFilter(stake, keep);
        const bytes = await cardBytes(filter);
        if (bytes == null) sizeKnown = false;

        const { rounds } = await stripOldRoundCards(stake, { keep, dryRun: !confirm });
        totalRounds += rounds;
        totalBytes += bytes || 0;

        const verb = confirm ? 'trimmed' : 'would trim';
        const size = bytes == null ? '' : ` (${mb(bytes)} of cards)`;
        console.log(`${String(stake).padStart(4)} birr: ${finished} finished rounds — ${verb} ${rounds}${size}`);
    }

    console.log('');
    console.log(`${confirm ? 'Trimmed' : 'Would trim'} ${totalRounds} round(s) in total${sizeKnown ? `, about ${mb(totalBytes)} of cards (uncompressed)` : ''}.`);
    if (confirm && totalRounds > 0) {
        console.log('MongoDB reuses the freed space for new rounds. The database file on disk only shrinks after running `compact` on the games collection.');
    }
    if (!confirm) console.log('Nothing was changed. Run again with --confirm to trim.');

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('❌ Failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
