/**
 * Read-only report: finds players whose frozenBalance is higher than what
 * their pending/approved Withdrawal records account for.
 *
 * Why this can happen: a bug in the withdrawal bot flow (bot/index.js) used
 * to call walletService.freezeBalance() and then save the Withdrawal record
 * with no error handling — if the save ever threw, the freeze had already
 * happened but no Withdrawal document (and no cancel button) ever existed
 * for it, leaving that money stuck in frozenBalance with nothing pointing
 * back to it. This has since been fixed (the freeze now auto-rolls-back if
 * the save fails), but any player affected BEFORE the fix stays stuck until
 * manually corrected.
 *
 * This script makes NO changes — it only reports. For every flagged player,
 * fix it manually via the admin dashboard's "Adjust Balance (+/-)" action:
 * add the stuck amount back to their real balance.
 *
 * Usage:
 *   node scripts/find-stuck-frozen-balances.js
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Withdrawal = require('../models/Withdrawal');

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected to MongoDB — read-only, no changes will be made\n');

    const frozenUsers = await User.find({ frozenBalance: { $gt: 0 } });
    console.log(`Found ${frozenUsers.length} user(s) with a nonzero frozenBalance.\n`);

    let flagged = 0;

    for (const user of frozenUsers) {
        // Only 'pending' withdrawals still hold money in frozenBalance —
        // 'approved' already had it deducted (paid out) and
        // 'rejected'/'cancelled' already had it unfrozen back to balance.
        const [agg] = await Withdrawal.aggregate([
            { $match: { telegramId: user.telegramId, status: 'pending', source: { $ne: 'agent' } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]);
        const accountedFor = agg ? agg.total : 0;
        const stuck = Math.round((user.frozenBalance - accountedFor) * 100) / 100;

        if (stuck > 0) {
            flagged++;
            console.log(
                `⚠️  ${user.telegramId} (${user.username || 'no username'}): ` +
                `frozenBalance=${user.frozenBalance} ብር, accounted for by pending withdrawals=${accountedFor} ብር, ` +
                `STUCK=${stuck} ብር`
            );
        }
    }

    console.log(`\nDone. ${flagged} user(s) have stuck frozen money with no matching withdrawal request.`);
    if (flagged > 0) {
        console.log('Fix each manually via the admin dashboard: Players & Wallets -> Adjust Balance (+) by the stuck amount shown above.');
    }

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Report failed:', err);
    process.exit(1);
});
