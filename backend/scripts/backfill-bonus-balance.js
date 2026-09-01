/**
 * One-time backfill for User.bonusBalance.
 *
 * bonusBalance tracks how much of a user's current balance is bonus money
 * (non-withdrawable until a real deposit is made). This is used by
 * deductBalance() to enforce real-money-first spending priority for card
 * purchases — ensuring cards bought with real money generate fully
 * withdrawable winnings.
 *
 * For existing users, we estimate bonusBalance as:
 *   bonusBalance = max(0, balance - totalDeposited - withdrawableWinnings)
 *
 * This works because:
 *   - totalDeposited = lifetime real money deposited (never decreases)
 *   - withdrawableWinnings = lifetime real money earned from wins (5% of payouts)
 *   - Everything else in balance is bonus (welcome bonus, referral rewards, 95% of winnings)
 *
 * Usage:
 *   node scripts/backfill-bonus-balance.js --dry-run   (preview only)
 *   node scripts/backfill-bonus-balance.js             (apply)
 *
 * Idempotent — recomputes from source data each run, safe to re-run.
 * Does not touch balance, totalDeposited, or withdrawableWinnings.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');

const isDryRun = process.argv.includes('--dry-run');
const round2 = (n) => Math.round(n * 100) / 100;

async function main() {
    // DEPRECATED — the bonus wallet system was removed (see
    // scripts/remove-bonus-balance.js). Running this script would recompute
    // and RESTORE a nonzero bonusBalance from totalDeposited/withdrawableWinnings
    // history for old users, undoing that removal. Left in place for historical
    // reference only — do not run.
    console.error('❌ DEPRECATED: the bonus wallet system has been removed. This script would re-introduce bonusBalance and undo that change — refusing to run.');
    process.exit(1);

    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log(`✅ Connected to MongoDB${isDryRun ? ' — DRY RUN, no writes will be made' : ''}`);

    const users = await User.find({});
    console.log(`Found ${users.length} user(s) to process.\n`);

    let updated = 0;
    let unchanged = 0;
    let skipped = 0;

    for (const user of users) {
        const balance = user.balance || 0;
        const totalDeposited = user.totalDeposited || 0;
        const withdrawableWinnings = user.withdrawableWinnings || 0;

        // Real money = deposits + withdrawable winnings (capped at balance)
        const realMoney = Math.min(balance, totalDeposited + withdrawableWinnings);
        const correctBonusBalance = round2(Math.max(0, balance - realMoney));

        if (round2(user.bonusBalance || 0) === correctBonusBalance) {
            unchanged++;
            continue;
        }

        console.log(
            `${isDryRun ? '[DRY RUN] Would set' : 'Setting'} bonusBalance for ${user.telegramId}` +
            ` (${user.username || 'no username'}): ${user.bonusBalance || 0} -> ${correctBonusBalance} ብር` +
            ` (balance: ${balance}, real: ${realMoney})`
        );

        if (!isDryRun) {
            user.bonusBalance = correctBonusBalance;
            await user.save();
        }
        updated++;
    }

    console.log(`\nDone. ${updated} user(s) ${isDryRun ? 'would be' : 'were'} updated, ${unchanged} already correct, ${skipped} skipped.`);

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Backfill failed:', err);
    process.exit(1);
});
