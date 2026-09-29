/**
 * Read-only fraud check for one player. Makes NO changes.
 *
 * Usage:
 *   node scripts/audit-player.js <telegramId>
 *
 * Prints: account summary, every deposit (with the raw SMS so you can check it
 * against your real Telebirr statement), withdrawals, win rate vs. what luck
 * alone would give, and possible linked/fake accounts.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const Game = require('../models/Game');

const round2 = (n) => Math.round(n * 100) / 100;

async function main() {
    const telegramId = process.argv[2];
    if (!telegramId) {
        console.error('Usage: node scripts/audit-player.js <telegramId>');
        process.exit(1);
    }
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected — read-only, nothing will be changed\n');

    const user = await User.findOne({ telegramId }).lean();
    if (!user) {
        console.log(`No user found with telegramId ${telegramId}`);
        return mongoose.connection.close();
    }

    // ---------- ACCOUNT ----------
    console.log('=== ACCOUNT ===');
    console.log(`Username:            ${user.username}`);
    console.log(`Phone:               ${user.phoneNumber || '(none)'}`);
    console.log(`Registered:          ${user.registeredAt ? new Date(user.registeredAt).toISOString() : '?'}`);
    console.log(`Balance:             ${round2(user.balance || 0)} ብር`);
    console.log(`Bonus part:          ${round2(user.bonusBalance || 0)} ብር`);
    console.log(`Frozen (withdrawal): ${round2(user.frozenBalance || 0)} ብር`);
    console.log(`Total deposited:     ${round2(user.totalDeposited || 0)} ብር`);
    console.log(`Referred by:         ${user.referredBy || '(nobody)'}`);
    console.log(`Referrals made:      ${user.referralCount || 0}\n`);

    // ---------- DEPOSITS ----------
    const deposits = await Transaction.find({ claimedBy: telegramId }).sort({ receivedAt: 1 }).lean();
    const depositSum = deposits.reduce((s, t) => s + t.amount, 0);
    console.log(`=== DEPOSITS (${deposits.length}, total ${round2(depositSum)} ብር) ===`);
    console.log('Check each TXN ID below against your REAL Telebirr / CBE statement.');
    console.log('A TXN ID that is not on your statement = a fake SMS was sent to the webhook.\n');
    for (const t of deposits) {
        const sms = (t.rawSms || '').replace(/\s+/g, ' ').slice(0, 160);
        console.log(`  ${new Date(t.receivedAt).toISOString()}  +${t.amount} ብር  TXN ${t.txnId}`);
        console.log(`     SMS: ${sms || '(no raw SMS saved — claimed manually by admin?)'}`);
    }
    const gap = round2((user.totalDeposited || 0) - depositSum);
    if (Math.abs(gap) > 0.01) {
        console.log(`\n  ⚠️  totalDeposited differs from the deposit records by ${gap} ብር (admin top-ups or a manual edit).`);
    }
    console.log('');

    // ---------- WITHDRAWALS ----------
    const withdrawals = await Withdrawal.find({ telegramId }).sort({ createdAt: 1 }).lean();
    console.log(`=== WITHDRAWALS (${withdrawals.length}) ===`);
    const byStatus = {};
    for (const w of withdrawals) {
        byStatus[w.status] = (byStatus[w.status] || 0) + w.amount;
        console.log(`  ${new Date(w.createdAt).toISOString()}  ${w.amount} ብር  ${w.method} → ${w.accountDetail}  [${w.status}]`);
    }
    console.log(`  Totals by status: ${JSON.stringify(byStatus)}\n`);

    // ---------- GAMES ----------
    const games = await Game.find({ status: 'finished', 'cards.ownerId': telegramId }).sort({ startTime: 1 }).lean();
    let spent = 0, won = 0, wins = 0, expectedWins = 0;
    let winsVsHumans = 0, winsVsBotsOnly = 0;
    const fastWins = [];
    const perStake = {};

    for (const g of games) {
        const mine = g.cards.filter(c => c.ownerId === telegramId);
        const total = g.cards.length || 1;
        spent += mine.length * g.stakePerCard;
        // With random draws, a player's fair chance of winning a round is roughly
        // (their cards / all cards). Summing that gives "expected wins" from luck.
        expectedWins += mine.length / total;

        const s = (perStake[g.stakePerCard] ||= { rounds: 0, wins: 0, expected: 0 });
        s.rounds++;
        s.expected += mine.length / total;

        const myWin = (g.winners || []).find(w => w.userId === telegramId);
        if (myWin) {
            wins++;
            s.wins++;
            won += myWin.amount || 0;
            const otherHumans = new Set(g.cards.filter(c => c.ownerId !== telegramId && !c.ownerId.startsWith('bot_')).map(c => c.ownerId));
            if (otherHumans.size > 0) winsVsHumans++; else winsVsBotsOnly++;
            // Minimum possible numbers for 1 line is 4 (with FREE centre). Very
            // early wins every time is a red flag.
            if ((g.drawnNumbers || []).length <= 8) {
                fastWins.push({ id: String(g._id), drawn: g.drawnNumbers.length, stake: g.stakePerCard });
            }
        }
    }

    console.log(`=== GAMES ===`);
    console.log(`Rounds played:       ${games.length}`);
    console.log(`Rounds won:          ${wins}`);
    console.log(`Expected from luck:  ${round2(expectedWins)}`);
    const ratio = expectedWins > 0 ? round2(wins / expectedWins) : 0;
    console.log(`Actual ÷ expected:   ${ratio}x   (around 1x = normal luck; 3x+ over many rounds = suspicious)`);
    console.log(`Spent on cards:      ${round2(spent)} ብር`);
    console.log(`Won in prizes:       ${round2(won)} ብር`);
    console.log(`Net:                 ${round2(won - spent)} ብር`);
    console.log(`Wins vs real people: ${winsVsHumans}   Wins vs robots only: ${winsVsBotsOnly}`);
    for (const [stake, s] of Object.entries(perStake)) {
        console.log(`  ${stake} ብር room: ${s.rounds} rounds, ${s.wins} wins, ${round2(s.expected)} expected`);
    }
    if (fastWins.length) {
        console.log(`  Wins with 8 or fewer numbers called: ${fastWins.length}`);
        fastWins.slice(0, 10).forEach(f => console.log(`     game ${f.id}  ${f.drawn} numbers  ${f.stake} ብር`));
    }
    console.log('');

    // ---------- LINKED ACCOUNTS ----------
    console.log('=== POSSIBLY LINKED ACCOUNTS ===');
    const referred = await User.find({ referredBy: telegramId }).lean();
    if (referred.length) {
        const noPhone = referred.filter(r => !r.phoneNumber).length;
        const neverDeposited = referred.filter(r => !(r.totalDeposited > 0)).length;
        console.log(`Invited ${referred.length} account(s): ${noPhone} without a phone, ${neverDeposited} never deposited.`);
        console.log('(Many invites that never deposit or play = likely fake accounts for referral rewards.)');
    } else {
        console.log('Invited nobody.');
    }
    if (user.phoneNumber) {
        const last4 = user.phoneNumber.replace(/\D/g, '').slice(-4);
        const sameLast4 = await User.find({
            telegramId: { $ne: telegramId },
            isBot: { $ne: true },
            phoneNumber: new RegExp(`${last4}$`)
        }).select('telegramId username phoneNumber').lean();
        if (sameLast4.length) {
            console.log(`Other accounts whose phone ends in ${last4} (deposit auto-match uses only these 4 digits):`);
            sameLast4.forEach(u => console.log(`   ${u.telegramId}  ${u.username}  ${u.phoneNumber}`));
        }
    }
    const withdrawAccounts = [...new Set(withdrawals.map(w => w.accountDetail))];
    if (withdrawAccounts.length) {
        const shared = await Withdrawal.find({
            accountDetail: { $in: withdrawAccounts },
            telegramId: { $ne: telegramId }
        }).distinct('telegramId');
        if (shared.length) {
            console.log(`Other players withdrew to the SAME account/phone: ${shared.join(', ')}`);
        } else {
            console.log('No other player withdrew to the same account/phone.');
        }
    }

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Audit failed:', err);
    process.exit(1);
});
