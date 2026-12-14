/**
 * Read-only health check of the database. Makes NO changes.
 *
 * Usage (on the server, from the backend folder):
 *   node scripts/health-check.js            (last 100 rounds per room)
 *   node scripts/health-check.js 50         (last 50 rounds per room)
 *
 * Looks for problems the logs don't always show:
 *   1. Rooms     — stuck or duplicate rounds, rounds left in closed rooms
 *   2. Rounds    — stake vs cards sold, payouts vs pot, duplicate cards or
 *                  called numbers, rounds that ended without a winner
 *   3. Robots    — settings that can't work, pool size vs settings,
 *                  duplicate names, robots in closed rooms, robots per round
 *   4. Wallets   — negative balances, bonus above balance, frozen money with
 *                  no withdrawal request behind it
 *   5. Money     — withdrawals waiting too long, transfers stuck half-way,
 *                  deposits no player was credited with
 *   6. Ludo      — tables stuck open, payouts that don't add up to the pot
 *
 * Every line is marked:
 *   ❌ problem — something is wrong and probably needs fixing
 *   ⚠️ warning — worth a look; may be fine
 *   ✅ ok
 * Exits with code 1 if any ❌ was found, so it can run from cron.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');
const User = require('../models/User');
const BotRoomConfig = require('../models/BotRoomConfig');
const Withdrawal = require('../models/Withdrawal');
const Transfer = require('../models/Transfer');
const Transaction = require('../models/Transaction');
const { LudoTable } = require('../models/Ludo');
const { STAKES } = require('../game/rooms');
const { computeCommission, commissionRateFor } = require('../game/engine');

const ROUNDS = Math.max(1, Number(process.argv[2]) || 100);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const round2 = (n) => Math.round((n || 0) * 100) / 100;
const isBot = (id) => String(id).startsWith('bot_');
const ago = (date) => {
    const ms = Date.now() - new Date(date).getTime();
    if (ms < HOUR) return `${Math.round(ms / MIN)} min ago`;
    if (ms < 48 * HOUR) return `${Math.round(ms / HOUR)} h ago`;
    return `${Math.round(ms / (24 * HOUR))} days ago`;
};
const createdAt = (doc) => doc._id.getTimestamp();

let problems = 0;
let warnings = 0;
const ok = (msg) => console.log(`  ✅ ${msg}`);
const warn = (msg) => { warnings++; console.log(`  ⚠️  ${msg}`); };
const bad = (msg) => { problems++; console.log(`  ❌ ${msg}`); };
const detail = (msg) => console.log(`       ${msg}`);
const section = (title) => console.log(`\n━━ ${title} ${'━'.repeat(Math.max(0, 60 - title.length))}`);
// Print up to `max` examples under a finding
const examples = (list, max = 5) => {
    list.slice(0, max).forEach(detail);
    if (list.length > max) detail(`… and ${list.length - max} more`);
};

// ---------------------------------------------------------------- 1. Rooms
async function checkRooms() {
    section('1. Rooms (rounds in progress)');
    const open = await Game.find({ status: { $in: ['waiting', 'active', 'settling'] } })
        .select('status stakePerCard startTime drawnNumbers cards.ownerId')
        .lean();

    // A round is played in a few minutes. One still 'active'/'settling' after
    // 20 minutes was abandoned by a server restart (a deploy): the game never
    // resumes it, so its players' stakes are stuck in it.
    const abandoned = (g) => g.status !== 'waiting' && Date.now() - (g.startTime ? new Date(g.startTime) : createdAt(g)) > 20 * MIN;
    let abandonedRounds = 0;
    let abandonedMoney = 0;
    const abandonedPlayers = new Set();

    for (const stake of STAKES) {
        const rounds = open.filter(g => g.stakePerCard === stake);
        const stuck = rounds.filter(abandoned);
        const live = rounds.filter(g => !abandoned(g));
        const label = `${stake} birr`;

        if (stuck.length > 0) {
            const playerCards = stuck.flatMap(g => (g.cards || []).filter(c => !isBot(c.ownerId)).map(c => ({ ...c, stake: g.stakePerCard })));
            const money = round2(playerCards.reduce((s, c) => s + c.stake, 0));
            playerCards.forEach(c => abandonedPlayers.add(c.ownerId));
            abandonedRounds += stuck.length;
            abandonedMoney += money;
            const oldest = stuck.reduce((a, g) => (createdAt(g) < createdAt(a) ? g : a));
            bad(`${label}: ${stuck.length} round(s) abandoned by a restart — ${playerCards.length} real-player card(s), ${money} birr never refunded (oldest ${ago(createdAt(oldest))})`);
        }

        const waiting = live.filter(g => g.status === 'waiting');
        if (live.length === 0) {
            warn(`${label}: no round open — fine while the server is stopped, otherwise the room is stalled`);
        } else if (waiting.length > 1) {
            bad(`${label}: ${waiting.length} rounds waiting at once (expected 1) — players and robots may be split across them`);
            examples(waiting.map(g => `${g._id}, created ${ago(createdAt(g))}, ${(g.cards || []).length} card(s)`));
        } else {
            const g = live[live.length - 1];
            const players = new Set((g.cards || []).filter(c => !isBot(c.ownerId)).map(c => c.ownerId)).size;
            ok(`${label}: current round ${g.status} — ${(g.cards || []).length} card(s), ${players} real player(s)`);
        }
    }
    if (abandonedRounds > 0) {
        detail(`In total: ${abandonedRounds} abandoned round(s), ${round2(abandonedMoney)} birr of ${abandonedPlayers.size} real player(s).`);
        detail('See and refund them: node scripts/refund-abandoned-rounds.js   (add --apply to pay)');
        detail('New ones are refunded automatically at startup since the abandoned-rounds fix.');
    }

    const closed = open.filter(g => !STAKES.includes(g.stakePerCard));
    if (closed.length > 0) {
        bad(`${closed.length} unfinished round(s) in closed rooms — players' money is still in them (refunded at startup by roomRetirement)`);
        examples(closed.map(g => `${g.stakePerCard} birr round ${g._id} ${g.status}, ${(g.cards || []).length} card(s)`));
    } else {
        ok('no unfinished rounds in closed rooms');
    }
}

// --------------------------------------------------------------- 2. Rounds
async function checkRounds() {
    section(`2. Finished rounds (last ${ROUNDS} per room)`);
    const robotsPerRound = new Map();

    for (const stake of STAKES) {
        const games = await Game.find({ stakePerCard: stake, status: 'finished' })
            .sort({ startTime: -1, _id: -1 })
            .limit(ROUNDS)
            .select('startTime totalStake stakePerCard drawnNumbers winners cards.cardId cards.ownerId')
            .lean();
        if (games.length === 0) {
            warn(`${stake} birr: no finished rounds yet`);
            continue;
        }

        const stakeMismatch = [];
        const payoutMismatch = [];
        const noWinner = [];
        const dupCards = [];
        const dupNumbers = [];
        const tooManyNumbers = [];
        let notPaid = 0;
        let withCards = 0;
        const robotCounts = [];

        for (const g of games) {
            const id = `${g._id} (${g.startTime ? ago(g.startTime) : 'no start time'})`;
            const cards = g.cards || [];
            const drawn = g.drawnNumbers || [];
            const winners = g.winners || [];

            // Rounds older than the newest 100 have their cards removed on
            // purpose (services/roundHistory.js) — card checks only on the rest
            if (cards.length > 0) {
                withCards++;
                const expected = round2(cards.length * g.stakePerCard);
                if (Math.abs(round2(g.totalStake) - expected) > 0.01) {
                    stakeMismatch.push(`${id}: stake ${round2(g.totalStake)} birr but ${cards.length} card(s) × ${g.stakePerCard} = ${expected}`);
                }
                const ids = cards.map(c => String(c.cardId));
                const dups = ids.filter((c, i) => ids.indexOf(c) !== i);
                if (dups.length > 0) dupCards.push(`${id}: card(s) ${[...new Set(dups)].join(', ')} sold more than once`);
                robotCounts.push(new Set(cards.filter(c => isBot(c.ownerId)).map(c => c.ownerId)).size);
            }

            if (new Set(drawn).size !== drawn.length) dupNumbers.push(`${id}: a number was called twice`);
            if (drawn.length > 75) tooManyNumbers.push(`${id}: ${drawn.length} numbers called`);

            if (round2(g.totalStake) > 0 && winners.length === 0) {
                noWinner.push(`${id}: stake ${round2(g.totalStake)} birr, ${drawn.length} numbers called`);
            }
            if (winners.length > 0 && round2(g.totalStake) > 0) {
                const { pool } = computeCommission(g.totalStake, commissionRateFor(stake));
                const paid = round2(winners.reduce((s, w) => s + (w.amount || 0), 0));
                if (Math.abs(paid - pool) > 0.05) {
                    payoutMismatch.push(`${id}: winners got ${paid} birr, pot after commission is ${pool}`);
                }
                notPaid += winners.filter(w => w.notPaid).length;
            }
        }

        const label = `${stake} birr`;
        if (stakeMismatch.length) { bad(`${label}: ${stakeMismatch.length} round(s) where the stake doesn't match the cards sold`); examples(stakeMismatch); }
        if (payoutMismatch.length) { bad(`${label}: ${payoutMismatch.length} round(s) where winnings don't add up to the pot`); examples(payoutMismatch); }
        if (dupCards.length) { bad(`${label}: ${dupCards.length} round(s) with a card sold twice`); examples(dupCards); }
        if (dupNumbers.length) { bad(`${label}: ${dupNumbers.length} round(s) with a number called twice`); examples(dupNumbers); }
        if (tooManyNumbers.length) { bad(`${label}: ${tooManyNumbers.length} round(s) with more than 75 numbers`); examples(tooManyNumbers); }
        if (noWinner.length) { warn(`${label}: ${noWinner.length} round(s) ended with money in the pot but no winner`); examples(noWinner); }
        if (notPaid > 0) warn(`${label}: ${notPaid} real-player share(s) not paid because a robot also won (by design — see the dashboard Winners tab)`);
        if (!stakeMismatch.length && !payoutMismatch.length && !dupCards.length && !dupNumbers.length && !tooManyNumbers.length) {
            ok(`${label}: ${games.length} round(s) checked (${withCards} with card lists) — stakes, payouts, cards and numbers all consistent`);
        }
        robotsPerRound.set(stake, robotCounts);
    }
    return robotsPerRound;
}

// --------------------------------------------------------------- 3. Robots
async function checkRobots(robotsPerRound) {
    section('3. Robots');
    const configs = await BotRoomConfig.find().lean();
    const byStake = new Map(configs.map(c => [c.stake, c]));
    const bots = await User.find({ isBot: true }).select('telegramId username botStake balance').lean();

    const whole = (v) => Number.isInteger(Number(v)) && Number(v) >= 0;
    for (const stake of STAKES) {
        const c = byStake.get(stake);
        const label = `${stake} birr`;
        const accounts = bots.filter(b => b.botStake === stake).length;
        if (!c || !c.enabled || !(c.botCount > 0)) {
            ok(`${label}: robots off — ${accounts} robot account(s) kept`);
            continue;
        }
        const hasMin = c.botCountMin !== null && c.botCountMin !== undefined;
        const hasMax = c.botCountMax !== null && c.botCountMax !== undefined;
        const range = hasMin && hasMax ? `${c.botCountMin}–${c.botCountMax}` : 'fixed';
        let fine = true;

        if (!whole(c.botCount)) { bad(`${label}: pool size ${c.botCount} is not a whole number`); fine = false; }
        if (hasMin !== hasMax) { bad(`${label}: only one end of the range is set (Min ${c.botCountMin}, Max ${c.botCountMax}) — the range is ignored`); fine = false; }
        if (hasMin && hasMax) {
            if (!whole(c.botCountMin) || !whole(c.botCountMax)) { bad(`${label}: range ${range} has a value that isn't a whole number`); fine = false; }
            if (Number(c.botCountMin) > Number(c.botCountMax)) { bad(`${label}: range Min ${c.botCountMin} is more than Max ${c.botCountMax}`); fine = false; }
            if (Number(c.botCountMax) > Number(c.botCount)) { warn(`${label}: range Max ${c.botCountMax} is above the pool ${c.botCount} — capped at ${c.botCount}`); fine = false; }
        }
        if (Number(c.markDelayMin) > Number(c.markDelayMax) || Number(c.claimDelayMin) > Number(c.claimDelayMax)) {
            warn(`${label}: a reaction-speed Min is above its Max (these settings aren't used by the robots at the moment)`);
        }
        if (accounts < c.botCount) {
            warn(`${label}: ${accounts} robot account(s), settings say ${c.botCount} — missing ones are created at the next countdown`);
            fine = false;
        } else if (accounts > c.botCount) {
            warn(`${label}: ${accounts} robot account(s), settings say ${c.botCount} — extras are removed after the round ends or at the next settings save`);
            fine = false;
        }

        const counts = robotsPerRound.get(stake) || [];
        if (counts.length > 0) {
            const min = Math.min(...counts);
            const max = Math.max(...counts);
            const avg = round2(counts.reduce((a, b) => a + b, 0) / counts.length);
            detail(`${label}: robots per round over the last ${counts.length} round(s): min ${min}, max ${max}, average ${avg} (settings: pool ${c.botCount}, range ${range})`);
            const expectedMin = hasMin && hasMax ? Math.min(Number(c.botCountMin), Number(c.botCount)) : Number(c.botCount);
            if (min < Math.max(2, expectedMin) && !(hasMin && hasMax && Number(c.botCountMin) < 2)) {
                warn(`${label}: at least one round had ${min} robot(s), below the configured ${expectedMin} — robots left out, or the settings changed since. Check the logs with scripts/log-health.sh`);
                fine = false;
            }
        }
        if (fine) ok(`${label}: on — pool ${c.botCount}, range ${range}, ${accounts} account(s)`);
    }

    const seen = new Map();
    for (const b of bots) {
        const key = String(b.username || '').trim().toLowerCase();
        seen.set(key, (seen.get(key) || 0) + 1);
    }
    const dupNames = [...seen.entries()].filter(([, n]) => n > 1);
    if (dupNames.length) {
        warn(`${dupNames.length} robot name(s) used by more than one robot — fixed automatically at the next countdown or restart`);
        examples(dupNames.map(([name, n]) => `"${name || '(empty)'}" × ${n}`));
    } else {
        ok(`all ${bots.length} robot names are unique`);
    }

    const stray = bots.filter(b => !STAKES.includes(b.botStake));
    if (stray.length) warn(`${stray.length} robot account(s) belong to no open room (closed room or none) — safe to delete from the dashboard`);
    else ok('every robot belongs to an open room');

    const negative = bots.filter(b => (b.balance || 0) < 0);
    if (negative.length) { bad(`${negative.length} robot(s) with a negative balance`); examples(negative.map(b => `${b.telegramId} ${b.username}: ${b.balance}`)); }
}

// -------------------------------------------------------------- 4. Wallets
async function checkWallets() {
    section('4. Player wallets');
    const problemsBefore = problems;
    const fields = ['balance', 'bonusBalance', 'frozenBalance', 'agentBalance'];
    for (const f of fields) {
        const n = await User.countDocuments({ isBot: { $ne: true }, [f]: { $lt: 0 } });
        if (n > 0) {
            bad(`${n} player(s) with a negative ${f}`);
            const list = await User.find({ isBot: { $ne: true }, [f]: { $lt: 0 } }).select(`telegramId username ${f}`).limit(5).lean();
            examples(list.map(u => `${u.telegramId} ${u.username || ''}: ${f} = ${u[f]}`));
        }
    }

    const bonusAbove = await User.find({ isBot: { $ne: true }, $expr: { $gt: ['$bonusBalance', { $add: ['$balance', 0.01] }] } })
        .select('telegramId username balance bonusBalance').limit(20).lean();
    if (bonusAbove.length) {
        bad(`${bonusAbove.length}${bonusAbove.length === 20 ? '+' : ''} player(s) whose bonus is more than their whole balance (bonus is part of the balance)`);
        examples(bonusAbove.map(u => `${u.telegramId} ${u.username || ''}: balance ${u.balance}, bonus ${u.bonusBalance}`));
    }

    const frozen = await User.find({ frozenBalance: { $gt: 0 } }).select('telegramId username frozenBalance').lean();
    const pending = await Withdrawal.aggregate([
        { $match: { status: 'pending', source: { $ne: 'agent' } } },
        { $group: { _id: '$telegramId', total: { $sum: '$amount' } } }
    ]);
    const pendingBy = new Map(pending.map(p => [p._id, p.total]));
    const stuck = frozen
        .map(u => ({ u, stuck: round2(u.frozenBalance - (pendingBy.get(u.telegramId) || 0)) }))
        .filter(x => x.stuck > 0);
    if (stuck.length) {
        bad(`${stuck.length} player(s) with frozen money that no pending withdrawal accounts for`);
        examples(stuck.map(x => `${x.u.telegramId} ${x.u.username || ''}: frozen ${x.u.frozenBalance}, stuck ${x.stuck} birr`));
        detail('History per player, and how to return it: node scripts/find-stuck-frozen-balances.js');
    }

    if (problems === problemsBefore) {
        ok(`balances checked — ${frozen.length} player(s) with money frozen for withdrawals`);
    }
}

// ---------------------------------------------------------------- 5. Money
async function checkMoneyQueues() {
    section('5. Withdrawals, transfers and deposits');
    const oldWithdrawals = await Withdrawal.find({ status: 'pending', createdAt: { $lt: new Date(Date.now() - 24 * HOUR) } })
        .select('telegramId amount method createdAt source').sort({ createdAt: 1 }).lean();
    const allPending = await Withdrawal.countDocuments({ status: 'pending' });
    if (oldWithdrawals.length) {
        warn(`${oldWithdrawals.length} withdrawal(s) pending for more than 24 hours (${allPending} pending in total)`);
        examples(oldWithdrawals.map(w => `${w.telegramId}: ${w.amount} birr via ${w.method}${w.source === 'agent' ? ' (agent)' : ''}, requested ${ago(w.createdAt)}`));
    } else {
        ok(`${allPending} withdrawal(s) pending, none older than 24 hours`);
    }

    const stuckTransfers = await Transfer.find({ status: 'pending', createdAt: { $lt: new Date(Date.now() - 10 * MIN) } })
        .select('fromId toId amount createdAt').lean();
    if (stuckTransfers.length) {
        bad(`${stuckTransfers.length} transfer(s) stuck half-way (pending for more than 10 minutes) — money may have left the sender without reaching the receiver`);
        examples(stuckTransfers.map(t => `${t._id}: ${t.fromId} -> ${t.toId}, ${t.amount} birr, ${ago(t.createdAt)}`));
    } else {
        ok('no transfers stuck half-way');
    }
    const failedTransfers = await Transfer.countDocuments({ status: 'failed', createdAt: { $gt: new Date(Date.now() - 7 * 24 * HOUR) } });
    if (failedTransfers > 0) warn(`${failedTransfers} transfer(s) failed in the last 7 days — check they were refunded`);

    // Deposits the SMS auto-claim couldn't match to exactly one player
    // ("Auto-claim failed … found 0/2 matching users" in the logs). The money
    // arrived but no player has it until an admin claims it.
    const unclaimed = await Transaction.find({ status: 'unclaimed', receivedAt: { $lt: new Date(Date.now() - 30 * MIN) } })
        .select('txnId amount senderInfo receivedAt').sort({ receivedAt: -1 }).limit(200).lean();
    if (unclaimed.length) {
        const total = round2(unclaimed.reduce((s, t) => s + (t.amount || 0), 0));
        const recent = unclaimed.filter(t => Date.now() - new Date(t.receivedAt) < 7 * 24 * HOUR);
        warn(`${unclaimed.length}${unclaimed.length === 200 ? '+' : ''} deposit(s) received but credited to no player (${total} birr) — ${recent.length} in the last 7 days`);
        examples(unclaimed.map(t => `${t.txnId}: ${t.amount} birr from ${t.senderInfo || 'unknown sender'}, received ${ago(t.receivedAt)}`), 8);
        detail('Claim each one in the dashboard\'s deposit log (enter the player\'s Telegram ID or phone). Not ours / duplicates can be deleted there.');
    } else {
        ok('every deposit older than 30 minutes is credited to a player');
    }
}

// ----------------------------------------------------------------- 6. Ludo
async function checkLudo() {
    section('6. Ludo');
    const stuck = await LudoTable.find({
        status: { $in: ['waiting', 'playing'] },
        createdAt: { $lt: new Date(Date.now() - HOUR) }
    }).select('stake size status players.telegramId createdAt').lean();
    if (stuck.length) {
        bad(`${stuck.length} Ludo table(s) open for more than an hour — players' stakes are held in them`);
        examples(stuck.map(t => `${t._id}: ${t.stake} birr × ${t.size}, ${t.status}, ${(t.players || []).length} player(s), opened ${ago(t.createdAt)}`));
    } else {
        ok('no Ludo tables stuck open');
    }

    const finished = await LudoTable.find({ status: 'finished' }).sort({ finishedAt: -1 }).limit(500)
        .select('pot commission prize winner commissionPercent finishedAt').lean();
    const wrong = finished.filter(t => Math.abs(round2((t.commission || 0) + (t.prize || 0)) - round2(t.pot)) > 0.01);
    const noWinner = finished.filter(t => !t.winner);
    if (wrong.length) { bad(`${wrong.length} finished Ludo table(s) where prize + commission ≠ pot`); examples(wrong.map(t => `${t._id}: pot ${t.pot}, prize ${t.prize}, commission ${t.commission}`)); }
    if (noWinner.length) { bad(`${noWinner.length} finished Ludo table(s) with no winner recorded`); examples(noWinner.map(t => String(t._id))); }
    if (!wrong.length && !noWinner.length) {
        const rates = [...new Set(finished.slice(0, 50).map(t => t.commissionPercent).filter(r => r !== undefined))];
        ok(`${finished.length} finished table(s) checked — payouts add up${rates.length ? `; commission on the newest tables: ${rates.join('%, ')}%` : ''}`);
    }
}

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log(`Flash Bingo health check — ${new Date().toLocaleString()} — read-only, nothing will be changed`);

    // Each section runs even if an earlier one crashes
    const run = async (name, fn, ...args) => {
        try { return await fn(...args); } catch (err) { bad(`${name} check crashed: ${err.message}`); return undefined; }
    };
    await run('Rooms', checkRooms);
    const robotsPerRound = (await run('Rounds', checkRounds)) || new Map();
    await run('Robots', checkRobots, robotsPerRound);
    await run('Wallets', checkWallets);
    await run('Money', checkMoneyQueues);
    await run('Ludo', checkLudo);

    console.log(`\n━━ Summary ${'━'.repeat(52)}`);
    console.log(problems === 0 && warnings === 0
        ? '  ✅ Everything looks healthy'
        : `  ${problems} problem(s) ❌, ${warnings} warning(s) ⚠️`);
    await mongoose.connection.close();
    process.exit(problems > 0 ? 1 : 0);
}

main().catch(err => {
    console.error('❌ Health check failed:', err);
    process.exit(2);
});
