/**
 * Players who left the bot (blocked it, or deleted their Telegram account):
 * recording it, listing them for the admin dashboard, and deleting accounts.
 *
 * Telegram tells the bot the moment a player blocks or unblocks it (see the
 * my_chat_member handler in bot/index.js). Deleted Telegram accounts are only
 * noticed when a broadcast can't reach them (services/broadcastService.js).
 */
const User = require('../models/User');
const Game = require('../models/Game');
const Withdrawal = require('../models/Withdrawal');
const DeletedPlayer = require('../models/DeletedPlayer');
const { LudoTable } = require('../models/Ludo');

const DAY_MS = 24 * 60 * 60 * 1000;
const ETHIOPIA_OFFSET_MS = 3 * 60 * 60 * 1000;
// "Delete all" leaves accounts holding more than this alone (birr). The
// welcome bonus is 5, so an untouched new account still counts as empty.
const EMPTY_ACCOUNT_MAX = 5;
const DELETE_CONCURRENCY = 20;
// Kept in DeletedPlayer when an account is deleted
const RECORDED_FIELDS = ['username', 'phoneNumber', 'balance', 'bonusBalance', 'agentBalance',
    'totalDeposited', 'firstDepositBonusPending', 'referredBy', 'registeredAt'];

// One player's block/unblock updates are saved in the order Telegram sent them
let lastSave = Promise.resolve();
function recordBotStatus(telegramId, left, at = new Date()) {
    const save = () => (left
        ? User.updateOne({ telegramId: String(telegramId) }, { $set: { botBlocked: true, botBlockedAt: at } })
        : User.updateOne({ telegramId: String(telegramId) }, { $unset: { botBlocked: 1, botBlockedAt: 1 } }));
    lastSave = lastSave.then(save).catch(err =>
        console.error(`[LeftPlayers] could not save status of ${telegramId}:`, err.message));
    return lastSave;
}

function leftFilter({ deposit, search } = {}) {
    const filter = { botBlocked: true, isBot: { $ne: true }, telegramId: { $not: /^bot_/ } };
    if (deposit === 'real') filter.totalDeposited = { $gt: 0 };
    if (deposit === 'none') filter.totalDeposited = { $not: { $gt: 0 } };
    if (search) {
        const safe = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
            { username: { $regex: safe, $options: 'i' } },
            { phoneNumber: { $regex: safe, $options: 'i' } }
        ];
    }
    return filter;
}

/** One page of players who left, newest first (unknown dates last), and totals. */
async function listLeftPlayers({ deposit, search, page = 1, limit = 100 } = {}) {
    const filter = leftFilter({ deposit, search });
    const now = Date.now();
    // Midnight, Ethiopia time
    const today = new Date(Math.floor((now + ETHIOPIA_OFFSET_MS) / DAY_MS) * DAY_MS - ETHIOPIA_OFFSET_MS);
    const [players, total, all, leftToday, leftWeek] = await Promise.all([
        User.find(filter)
            .select('telegramId username phoneNumber balance agentBalance frozenBalance totalDeposited isAgent botBlockedAt registeredAt')
            .sort({ botBlockedAt: -1, _id: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean(),
        User.countDocuments(filter),
        User.countDocuments(leftFilter()),
        User.countDocuments({ ...leftFilter(), botBlockedAt: { $gte: today } }),
        User.countDocuments({ ...leftFilter(), botBlockedAt: { $gte: new Date(now - 7 * DAY_MS) } })
    ]);
    return { players, total, page, limit, summary: { today: leftToday, week: leftWeek, all } };
}

/**
 * Delete player accounts. Never deletes a player with a pending withdrawal or
 * a seat in a round that isn't finished: their money would have nowhere to go.
 * Payment records (deposits, withdrawals, earnings) are always kept.
 * @param {string[]} ids
 * @param {object} [options]
 * @param {boolean} [options.onlyLeft] - skip anyone who has come back to the bot
 * @param {boolean} [options.onlyEmpty] - skip accounts that still hold money
 * @returns {Promise<{deleted: number, skipped: {withdrawal: number, playing: number, money: number, returned: number}}>}
 */
async function deletePlayers(ids, { onlyLeft = false, onlyEmpty = false } = {}) {
    const [withdrawing, inBingo, inLudo] = await Promise.all([
        Withdrawal.distinct('telegramId', { status: 'pending' }),
        Game.distinct('cards.ownerId', { status: { $in: ['waiting', 'active', 'settling'] } }),
        LudoTable.distinct('players.telegramId', { status: { $in: ['waiting', 'playing'] } })
    ]);
    const hasWithdrawal = new Set(withdrawing);
    const isPlaying = new Set([...inBingo, ...inLudo]);
    const result = { deleted: 0, skipped: { withdrawal: 0, playing: 0, money: 0, returned: 0 } };

    const deleteOne = async (telegramId) => {
        if (hasWithdrawal.has(telegramId)) { result.skipped.withdrawal++; return; }
        if (isPlaying.has(telegramId)) { result.skipped.playing++; return; }

        // The conditions are part of the delete itself, so money that arrives
        // or a player who returns in the meantime is never deleted
        const filter = { telegramId, isBot: { $ne: true } };
        if (onlyLeft) filter.botBlocked = true;
        if (onlyEmpty) {
            filter.balance = { $not: { $gt: EMPTY_ACCOUNT_MAX } };
            filter.agentBalance = { $not: { $gt: 0 } };
            filter.frozenBalance = { $not: { $gt: 0 } };
        }
        const user = await User.findOneAndDelete(filter).lean();
        if (!user) {
            const stillLeft = !onlyLeft || await User.exists({ telegramId, botBlocked: true });
            result.skipped[onlyEmpty && stillLeft ? 'money' : 'returned']++;
            return;
        }
        result.deleted++;
        // Only fields the account had: one deleted a second time before sharing
        // a phone number again keeps the number from its first record
        const record = { deletedAt: new Date() };
        for (const field of RECORDED_FIELDS) {
            if (user[field] !== undefined && user[field] !== null) record[field] = user[field];
        }
        await DeletedPlayer.updateOne({ telegramId }, { $set: record }, { upsert: true })
            .catch(err => console.error(`[LeftPlayers] deleted ${telegramId} but could not keep a record:`, JSON.stringify(record), err.message));
    };

    const queue = [...new Set(ids.map(String))];
    const workers = Array.from({ length: DELETE_CONCURRENCY }, async () => {
        while (queue.length > 0) await deleteOne(queue.shift());
    });
    await Promise.all(workers);
    console.log(`[LeftPlayers] deleted ${result.deleted} player(s), skipped`, JSON.stringify(result.skipped));
    return result;
}

/** Delete everyone in a dashboard list of left players, except accounts with money. */
async function deleteAllLeft({ deposit, search } = {}) {
    const ids = await User.distinct('telegramId', leftFilter({ deposit, search }));
    return deletePlayers(ids, { onlyLeft: true, onlyEmpty: true });
}

module.exports = { recordBotStatus, listLeftPlayers, deletePlayers, deleteAllLeft, EMPTY_ACCOUNT_MAX };
