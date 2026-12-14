/**
 * Players whose frozenBalance is higher than their pending withdrawals
 * account for — money taken from their balance for a withdrawal that no
 * longer exists, so it can never be paid out or returned.
 *
 * Why this happened: until 2026-09-18 the withdrawal flow (bot/index.js)
 * froze the money first and then saved the Withdrawal record with no error
 * handling. If the save failed, the money stayed frozen with no request for
 * the admin to approve or reject and no cancel button. Fixed since (the
 * freeze is rolled back if the save fails); players hit before that stay
 * stuck until corrected here.
 *
 * Usage (from the backend folder):
 *   node scripts/find-stuck-frozen-balances.js                    REPORT only, changes nothing
 *   node scripts/find-stuck-frozen-balances.js --apply 123 456    return the stuck money of these players
 *   node scripts/find-stuck-frozen-balances.js --apply-all        return it for every player listed
 *
 * "Return" moves exactly the stuck amount from frozenBalance back to the
 * player's balance (one atomic update; frozen money is always real money, so
 * it goes back as real money). Money frozen for a still-pending withdrawal is
 * never touched. Running it twice changes nothing the second time.
 *
 * Read each player's withdrawal history in the report first: if you
 * already paid that money to the player by hand, do NOT return it.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Withdrawal = require('../models/Withdrawal');

const args = process.argv.slice(2);
const APPLY_ALL = args.includes('--apply-all');
const APPLY_IDS = args.includes('--apply') ? args.filter(a => !a.startsWith('--')) : [];
const APPLY = APPLY_ALL || APPLY_IDS.length > 0;
const round2 = (n) => Math.round((n || 0) * 100) / 100;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '?');

// Stuck amount right now: frozen minus pending player withdrawals
async function stuckAmount(telegramId) {
    const user = await User.findOne({ telegramId }).select('frozenBalance').lean();
    if (!user) return { user: null, stuck: 0 };
    const [agg] = await Withdrawal.aggregate([
        { $match: { telegramId, status: 'pending', source: { $ne: 'agent' } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    return { user, pending: agg ? agg.total : 0, stuck: round2((user.frozenBalance || 0) - (agg ? agg.total : 0)) };
}

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    if (args.includes('--apply') && APPLY_IDS.length === 0) {
        console.error('❌ --apply needs the Telegram IDs of the players to fix, e.g. --apply 123 456 (or use --apply-all)');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log(APPLY ? '⚠️  APPLY MODE — stuck money will be returned to balances\n' : '🔍 REPORT ONLY — nothing will be changed\n');

    const frozenUsers = await User.find({ frozenBalance: { $gt: 0 } })
        .select('telegramId username balance frozenBalance').lean();

    const flagged = [];
    for (const u of frozenUsers) {
        const { pending, stuck } = await stuckAmount(u.telegramId);
        if (stuck > 0) flagged.push({ ...u, pending, stuck });
    }
    flagged.sort((a, b) => b.stuck - a.stuck);

    let total = 0;
    for (const u of flagged) {
        total += u.stuck;
        console.log(`• ${u.telegramId} ${u.username || '(no username)'} — frozen ${u.frozenBalance}, pending withdrawals ${u.pending}, STUCK ${u.stuck} birr (balance now ${round2(u.balance)})`);
        const history = await Withdrawal.find({ telegramId: u.telegramId, source: { $ne: 'agent' } })
            .sort({ createdAt: -1 }).limit(6).select('amount status method createdAt processedAt').lean();
        if (history.length === 0) {
            console.log('    no withdrawal records at all — matches the old save-failure bug');
        } else {
            for (const w of history) {
                const same = Math.abs(w.amount - u.stuck) < 0.01 ? '   ← same amount as the stuck money' : '';
                console.log(`    ${day(w.createdAt)} ${w.amount} birr via ${w.method}: ${w.status}${w.processedAt ? ` (${day(w.processedAt)})` : ''}${same}`);
            }
        }
    }
    console.log(`\n${flagged.length} player(s), ${round2(total)} birr stuck in total.`);

    if (!APPLY) {
        if (flagged.length) {
            console.log('\nA withdrawal marked "← same amount" with status approved means that money may already have been paid out — check your payment records before returning it.');
            console.log('To return the money: --apply <telegramId> [<telegramId> …], or --apply-all');
        }
        await mongoose.connection.close();
        return;
    }

    const targets = APPLY_ALL ? flagged.map(u => u.telegramId) : APPLY_IDS;
    let fixed = 0;
    let returned = 0;
    for (const telegramId of targets) {
        // Recomputed right before the write, and the write only matches while
        // the frozen money is still there — a request made meanwhile is kept
        const { user, stuck } = await stuckAmount(String(telegramId));
        if (!user) { console.log(`  ${telegramId}: no such player — skipped`); continue; }
        if (stuck <= 0) { console.log(`  ${telegramId}: nothing stuck — skipped`); continue; }
        const res = await User.updateOne(
            { telegramId: String(telegramId), frozenBalance: { $gte: stuck } },
            { $inc: { balance: stuck, frozenBalance: -stuck } }
        );
        if (res.modifiedCount === 1) {
            fixed++;
            returned += stuck;
            console.log(`  ✅ ${telegramId}: ${stuck} birr moved from frozen back to balance`);
        } else {
            console.log(`  ⚠️  ${telegramId}: changed meanwhile — skipped, run again`);
        }
    }
    console.log(`\nDone: ${fixed} player(s), ${round2(returned)} birr returned.`);
    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Failed:', err);
    process.exit(1);
});
