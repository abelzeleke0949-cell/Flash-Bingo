/**
 * Refund rounds that a server restart left stuck in 'active' / 'settling'.
 *
 * The game never resumes a round that was being played when the server
 * stopped (every deploy restarts it), so its players lost their stake. Since
 * this fix the server refunds such rounds by itself at startup (last 24 h).
 * This script is for the older ones.
 *
 * Usage (from the backend folder):
 *   node scripts/refund-abandoned-rounds.js            DRY RUN — shows what would be refunded, changes nothing
 *   node scripts/refund-abandoned-rounds.js --apply    refunds them
 *
 * Only real players are refunded (robot cards are house money). Each card's
 * stake goes back the way it was paid: real money to the balance, bonus money
 * to the bonus balance. Each round is closed in one write that only matches
 * while it is still unfinished, so running it twice never refunds twice.
 * Rounds with winners recorded are listed but NOT refunded — check those by
 * hand. Agent commissions already paid on these rounds are not taken back.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const { refundAbandonedRounds } = require('../services/roomRetirement');

const APPLY = process.argv.includes('--apply');
const round2 = (n) => Math.round((n || 0) * 100) / 100;

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log(APPLY
        ? '⚠️  APPLY MODE — refunds will be paid\n'
        : '🔍 DRY RUN — nothing will be changed. Add --apply to refund.\n');

    // Rounds older than 10 minutes, so a round the running server is
    // playing right now is never touched
    const result = await refundAbandonedRounds({
        createdBefore: new Date(Date.now() - 10 * 60 * 1000),
        dryRun: !APPLY,
        log: () => {}
    });

    console.log(`Rounds stuck by a restart, with no winner: ${result.details.length}`);
    for (const d of result.details.slice(0, 30)) {
        const created = new mongoose.Types.ObjectId(d.id).getTimestamp().toISOString().slice(0, 16).replace('T', ' ');
        console.log(`  ${d.stake} birr round ${d.id} (${d.status}, ${created} UTC): ${d.cards} player card(s), ${Object.keys(d.byOwner).length} player(s), ${d.amount} birr`);
    }
    if (result.details.length > 30) console.log(`  … and ${result.details.length - 30} more`);

    const withPlayers = result.details.filter(d => d.cards > 0);
    console.log(`\n${withPlayers.length} of them had real players; ${result.details.length - withPlayers.length} had robots only (nothing to refund, just closed).`);

    // Per player totals across all rounds
    const byPlayer = new Map();
    for (const d of result.details) {
        for (const [owner, amt] of Object.entries(d.byOwner)) byPlayer.set(owner, round2((byPlayer.get(owner) || 0) + amt));
    }
    if (byPlayer.size > 0) {
        const users = await User.find({ telegramId: { $in: [...byPlayer.keys()] } }).select('telegramId username').lean();
        const names = new Map(users.map(u => [u.telegramId, u.username]));
        console.log(`\nPlayers ${APPLY ? 'refunded' : 'to refund'}: ${byPlayer.size}`);
        [...byPlayer.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).forEach(([id, amt]) =>
            console.log(`  ${id} ${names.get(id) || '(account not found — refund fails for this one)'}: ${amt} birr`));
        if (byPlayer.size > 40) console.log(`  … and ${byPlayer.size - 40} more`);
    }

    console.log(`\nTotal ${APPLY ? 'refunded' : 'to refund'}: ${result.refunded} birr`);

    if (result.skippedWithWinners.length) {
        console.log(`\n⚠️  ${result.skippedWithWinners.length} stuck round(s) have winners recorded — NOT refunded. Check each by hand:`);
        result.skippedWithWinners.slice(0, 20).forEach(r =>
            console.log(`  ${r.stakePerCard} birr round ${r._id} (${r.status}): winners ${r.winners.map(w => `${w.userId}${w.amount ? ` ${w.amount} birr` : ' (no amount set)'}`).join(', ')}`));
    }

    if (!APPLY && result.details.length) console.log('\nTo pay these refunds, run again with --apply');
    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Failed:', err);
    process.exit(1);
});
