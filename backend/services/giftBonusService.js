/**
 * Gift bonus: one click in the admin dashboard (Players & Wallets) gives
 * every real depositor (deposited at least once, never a robot) the same
 * amount of bonus money, and the bot tells them on Telegram.
 *
 * Play once or lose it: a player who holds a card in a round that starts
 * within GIFT_DURATION_MS keeps the gift. Otherwise it's taken back when the
 * hour is up. A round only counts once it has started, so buying a card and
 * cancelling it in the countdown doesn't keep the gift. A player still
 * sitting in a countdown when the hour ends gets up to GRACE_MS for that
 * round to start.
 *
 * Like the other bonuses it's bonusBalance: playable, not withdrawable, and
 * winnings from it are withdrawable (walletService.creditWin).
 *
 * The check runs every CHECK_EVERY_MS from the database, so a restart only
 * delays it. Each gift is decided with one atomic write that only matches
 * while it is still 'pending', so it can't be taken back twice.
 */

const User = require('../models/User');
const Game = require('../models/Game');
const { GiftBatch, GiftBonus } = require('../models/GiftBonus');
const walletService = require('./walletService');

const GIFT_DURATION_MS = 60 * 60 * 1000;
const GRACE_MS = 10 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 1000;
const MIN_AMOUNT = 1;
const MAX_AMOUNT = 100;
const MAX_MESSAGE_LENGTH = 3500; // Telegram allows 4096 per message, with room for the greeting and gift line

const round2 = (n) => Math.round(n * 100) / 100;

// Real players who have deposited at least once — never robots
function depositorFilter() {
    return {
        totalDeposited: { $gt: 0 },
        isBot: { $ne: true },
        telegramId: { $exists: true, $ne: null, $not: /^bot_/ }
    };
}

async function countDepositors() {
    return User.countDocuments(depositorFilter());
}

// The line added under the admin's message
function giftLine(amount) {
    return `🎁 የ${amount} ብር ቦነስ ተሰጥቶዎታል! በ1 ሰዓት ውስጥ ቢያንስ አንድ ዙር ካልተጫወቱ ቦነሱ ይጠፋል። ⏰`;
}

function giftMessage(user, amount, message) {
    const name = user.username || user.phoneNumber || `Player-${String(user.telegramId).slice(-4)}`;
    const text = (message || '').trim();
    return `👋 ሰላም ${name}፣\n\n${text ? `${text}\n\n` : ''}${giftLine(amount)}`;
}

function validate(amount, message) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n < MIN_AMOUNT || n > MAX_AMOUNT) {
        return { error: `Amount must be between ${MIN_AMOUNT} and ${MAX_AMOUNT} birr` };
    }
    if (typeof message === 'string' && message.length > MAX_MESSAGE_LENGTH) {
        return { error: `The message can be at most ${MAX_MESSAGE_LENGTH} characters` };
    }
    return { amount: round2(n), message: typeof message === 'string' ? message.trim() : '' };
}

// Only one gift is handed out at a time, so a double click can't give twice
let giving = false;

// Credits every real depositor and records each gift. Returns
// { batch, credited: [users] } or { error }.
async function giveGiftToDepositors(rawAmount, rawMessage, now = new Date()) {
    const checked = validate(rawAmount, rawMessage);
    if (checked.error) return checked;
    if (giving) return { error: 'A gift is already being handed out — wait for it to finish' };
    giving = true;
    try {
        const { amount, message } = checked;
        const users = await User.find(depositorFilter(), 'telegramId username phoneNumber botBlocked').lean();
        const batch = await GiftBatch.create({ amount, message, recipients: 0, createdAt: now });
        const expiresAt = new Date(now.getTime() + GIFT_DURATION_MS);

        const credited = [];
        for (const user of users) {
            // Money first, record second: a record without the money behind it
            // would make the expiry check take the player's own bonus
            const result = await walletService.addBonusBalance(user.telegramId, amount, 0).catch(err => ({ success: false, error: err.message }));
            if (!result.success) {
                console.error(`[GiftBonus] Could not credit ${user.telegramId}: ${result.error}`);
                continue;
            }
            try {
                await GiftBonus.create({ batchId: batch._id, telegramId: user.telegramId, amount, grantedAt: now, expiresAt });
            } catch (err) {
                // Credited but not recorded: the player keeps it (never expires)
                console.error(`[GiftBonus] Credited ${user.telegramId} but could not record the gift (it won't expire):`, err.message);
            }
            credited.push(user);
        }
        await GiftBatch.updateOne({ _id: batch._id }, { $set: { recipients: credited.length } });
        console.log(`[GiftBonus] Gave ${amount} birr to ${credited.length}/${users.length} real depositors (batch ${batch._id})`);
        return { batch: { ...batch.toObject(), recipients: credited.length }, credited };
    } finally {
        giving = false;
    }
}

// Players who held a card in a round that started at or after `since`
async function playersInRoundsStartedSince(since) {
    const ids = await Game.distinct('cards.ownerId', {
        status: { $in: ['active', 'settling', 'finished'] },
        startTime: { $gte: since }
    });
    return new Set(ids.map(String));
}

// Takes back up to `amount` of the player's bonus money (never real money)
async function takeBack(telegramId, amount) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const user = await User.findOne({ telegramId }, 'balance bonusBalance').lean();
        if (!user) return 0;
        const take = round2(Math.max(0, Math.min(amount, user.bonusBalance || 0, user.balance || 0)));
        if (take <= 0) return 0;
        const updated = await User.findOneAndUpdate(
            { telegramId, bonusBalance: { $gte: take }, balance: { $gte: take } },
            { $inc: { balance: -take, bonusBalance: -take } },
            { returnDocument: 'after' }
        );
        if (updated) return take;
        // The balance changed between the read and the write — read again
    }
    console.error(`[GiftBonus] Could not take back the gift from ${telegramId} after 3 tries`);
    return 0;
}

// Decides every gift whose hour is up. Returns { kept, expired, waiting }.
async function processExpiredGifts(now = new Date()) {
    const due = await GiftBonus.find({ status: 'pending', expiresAt: { $lte: now } })
        .sort({ expiresAt: 1 })
        .limit(2000)
        .lean();
    const stats = { kept: 0, expired: 0, waiting: 0 };
    if (due.length === 0) return stats;

    // One query per grant time (a batch shares one), not one per player
    const playedSince = new Map();
    const inCountdown = new Set((await Game.distinct('cards.ownerId', { status: 'waiting' })).map(String));

    for (const gift of due) {
        const key = gift.grantedAt.getTime();
        if (!playedSince.has(key)) playedSince.set(key, await playersInRoundsStartedSince(gift.grantedAt));

        if (playedSince.get(key).has(gift.telegramId)) {
            const kept = await GiftBonus.updateOne(
                { _id: gift._id, status: 'pending' },
                { $set: { status: 'kept', decidedAt: now } }
            );
            if (kept.modifiedCount) stats.kept++;
            continue;
        }

        // Bought into a round that hasn't started yet: give it a little time
        if (inCountdown.has(gift.telegramId) && now.getTime() < gift.expiresAt.getTime() + GRACE_MS) {
            stats.waiting++;
            continue;
        }

        const closed = await GiftBonus.findOneAndUpdate(
            { _id: gift._id, status: 'pending' },
            { $set: { status: 'expired', decidedAt: now } }
        );
        if (!closed) continue; // decided elsewhere meanwhile
        const reclaimed = await takeBack(gift.telegramId, gift.amount);
        await GiftBonus.updateOne({ _id: gift._id }, { $set: { reclaimed } });
        stats.expired++;
    }
    if (stats.kept || stats.expired) {
        console.log(`[GiftBonus] Hour up: ${stats.kept} kept (played), ${stats.expired} taken back, ${stats.waiting} waiting for their round to start`);
    }
    return stats;
}

let timer = null;
function startGiftExpiryChecks() {
    if (timer) return;
    const run = () => processExpiredGifts().catch(err => console.error('[GiftBonus] Expiry check failed:', err.message));
    // Mongoose queues the first run's queries until the database is connected
    run();
    timer = setInterval(run, CHECK_EVERY_MS);
    timer.unref?.();
}

// Recent batches with how each one went, newest first
async function recentGiftBatches(limit = 10) {
    const batches = await GiftBatch.find().sort({ createdAt: -1 }).limit(limit).lean();
    if (batches.length === 0) return [];
    const rows = await GiftBonus.aggregate([
        { $match: { batchId: { $in: batches.map(b => b._id) } } },
        { $group: { _id: { batchId: '$batchId', status: '$status' }, count: { $sum: 1 }, reclaimed: { $sum: '$reclaimed' } } }
    ]);
    return batches.map(b => {
        const mine = rows.filter(r => String(r._id.batchId) === String(b._id));
        const countOf = (status) => mine.find(r => r._id.status === status)?.count || 0;
        return {
            id: String(b._id),
            createdAt: b.createdAt,
            amount: b.amount,
            message: b.message,
            recipients: b.recipients,
            pending: countOf('pending'),
            kept: countOf('kept'),
            expired: countOf('expired'),
            reclaimed: round2(mine.reduce((s, r) => s + (r.reclaimed || 0), 0))
        };
    });
}

module.exports = {
    GIFT_DURATION_MS, GRACE_MS, MIN_AMOUNT, MAX_AMOUNT, MAX_MESSAGE_LENGTH,
    countDepositors, giveGiftToDepositors, processExpiredGifts, startGiftExpiryChecks,
    recentGiftBatches, giftMessage, giftLine, takeBack
};
