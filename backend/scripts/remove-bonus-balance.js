/**
 * One-time migration: remove the bonus wallet system.
 *
 * Deducts each user's current (unfrozen) bonusBalance from their balance and
 * zeroes bonusBalance out. Whatever was already withdrawable for a player
 * (balance - bonusBalance) is left exactly unchanged — only the locked
 * portion disappears. Does not touch totalDeposited, withdrawableWinnings,
 * or frozenBalance (pending withdrawals already moved their funds out of
 * balance/bonusBalance at request time via freezeBalance(), so they're
 * unaffected either way).
 *
 * IMPORTANT — run this only AFTER deploying the code changes that stop
 * granting bonusBalance (backend/bot/index.js). Otherwise a bonus granted
 * between the migration and the deploy would be left un-migrated.
 *
 * The write uses an atomic aggregation-pipeline updateMany rather than a
 * find()+save() loop. balance/bonusBalance are actively mutated by live
 * gameplay (deductBalance/creditWin/freezeBalance all use findOneAndUpdate
 * with $inc, which never bumps Mongoose's __v), so a read-then-save loop
 * could silently lose a concurrent $inc between the read and the save. The
 * pipeline update below is evaluated server-side per document, so a
 * concurrent $inc on the same document either fully happens-before or fully
 * happens-after it — no lost updates, no need for a maintenance window.
 *
 * Usage:
 *   node scripts/remove-bonus-balance.js --dry-run   (preview only)
 *   node scripts/remove-bonus-balance.js             (apply)
 *
 * Idempotent — re-running after a successful run matches 0 documents.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');

const isDryRun = process.argv.includes('--dry-run');
const round2 = (n) => Math.round(n * 100) / 100;

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log(`✅ Connected to MongoDB${isDryRun ? ' — DRY RUN, no writes will be made' : ''}`);

    const affected = await User.find({ bonusBalance: { $gt: 0 } })
        .select('telegramId username balance bonusBalance')
        .lean();

    console.log(`Found ${affected.length} user(s) with unfrozen bonusBalance > 0.\n`);

    let totalRemoved = 0;
    for (const u of affected) {
        const oldBalance = u.balance || 0;
        const oldBonus = u.bonusBalance || 0;
        const newBalance = round2(Math.max(0, oldBalance - oldBonus));
        totalRemoved += round2(oldBalance - newBalance);

        console.log(
            `${isDryRun ? '[DRY RUN] Would update' : 'Updating'} ${u.telegramId}` +
            ` (${u.username || 'no username'}): balance ${oldBalance} -> ${newBalance},` +
            ` bonusBalance ${oldBonus} -> 0`
        );
    }

    console.log(`\nTotal amount ${isDryRun ? 'that would be' : 'being'} removed: ${round2(totalRemoved)} ETB across ${affected.length} user(s).`);

    if (!isDryRun) {
        const result = await User.updateMany(
            { bonusBalance: { $gt: 0 } },
            [
                {
                    $set: {
                        balance: { $max: [{ $subtract: ['$balance', '$bonusBalance'] }, 0] },
                        bonusBalance: 0
                    }
                }
            ],
            { updatePipeline: true }
        );
        console.log(`\n✅ Matched ${result.matchedCount}, modified ${result.modifiedCount}.`);
    } else {
        console.log('\nDRY RUN complete — no writes made. Re-run without --dry-run to apply.');
    }

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Migration failed:', err);
    process.exit(1);
});
