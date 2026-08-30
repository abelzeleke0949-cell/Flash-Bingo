/**
 * One-time backfill for User.totalDeposited.
 *
 * totalDeposited is a brand-new field that defaults to 0 for every existing
 * user, but the bonus-withdrawal cap (see walletService.getWithdrawableAmount)
 * relies on it to know how much of a player's balance is backed by real
 * deposits. Without this backfill, every existing user — including
 * legitimate paying customers — would suddenly be capped at just the
 * BONUS_WITHDRAWAL_ALLOWANCE (30 birr), because their real deposit history
 * predates the field. This script recomputes totalDeposited from the
 * historical claimed Transaction records, which are the actual source of
 * truth for real money received.
 *
 * Usage:
 *   node scripts/backfill-total-deposited.js --dry-run   (preview only)
 *   node scripts/backfill-total-deposited.js             (apply)
 *
 * Idempotent — recomputes from source data each run, safe to re-run.
 * Does not touch balance.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Transaction = require('../models/Transaction');

const isDryRun = process.argv.includes('--dry-run');
const round2 = (n) => Math.round(n * 100) / 100;

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log(`✅ Connected to MongoDB${isDryRun ? ' — DRY RUN, no writes will be made' : ''}`);

    const deposits = await Transaction.aggregate([
        { $match: { status: 'claimed', claimedBy: { $exists: true, $ne: null } } },
        { $group: { _id: '$claimedBy', total: { $sum: '$amount' } } }
    ]);

    console.log(`Found ${deposits.length} user(s) with claimed deposit history.\n`);

    let updated = 0;
    let unchanged = 0;
    let missingUsers = 0;

    for (const d of deposits) {
        const user = await User.findOne({ telegramId: d._id });
        if (!user) {
            console.warn(`⚠️  No user found for telegramId ${d._id} (total deposits: ${d.total} ብር) — skipping`);
            missingUsers++;
            continue;
        }

        const correctTotal = round2(d.total);
        if (round2(user.totalDeposited || 0) === correctTotal) {
            unchanged++;
            continue;
        }

        console.log(
            `${isDryRun ? '[DRY RUN] Would set' : 'Setting'} totalDeposited for ${user.telegramId}` +
            ` (${user.username || 'no username'}): ${user.totalDeposited || 0} ብር -> ${correctTotal} ብር`
        );

        if (!isDryRun) {
            user.totalDeposited = correctTotal;
            await user.save();
        }
        updated++;
    }

    console.log(`\nDone. ${updated} user(s) ${isDryRun ? 'would be' : 'were'} updated, ${unchanged} already correct, ${missingUsers} skipped (no matching user).`);

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Backfill failed:', err);
    process.exit(1);
});
