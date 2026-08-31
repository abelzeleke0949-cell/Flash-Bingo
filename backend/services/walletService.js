/**
 * Wallet Service
 * Handles all atomic balance operations to prevent race conditions
 */

const User = require('../models/User');
const Withdrawal = require('../models/Withdrawal');
const mongoose = require('mongoose');

// Max a player can withdraw purely from bonus/referral winnings before
// making a real deposit — blocks the "10 birr welcome bonus farmed into
// 150+ birr via wins, then withdrawn" abuse case while still letting small
// genuine wins be cashed out.
const BONUS_WITHDRAWAL_ALLOWANCE = 30;

// Percentage of every game win payout that becomes genuine, withdrawable
// money (tracked in user.withdrawableWinnings). The remaining % stays as
// bonus balance — playable but locked, so pure win-farming can't be fully
// cashed out while genuine winners can still take a small share home.
// Rule: out of every 100 birr won, 5 birr goes to the real (withdrawable)
// wallet and 95 birr stays in the account as spendable-but-locked bonus.
const WIN_WITHDRAWABLE_PERCENT = 5;

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Atomically deduct balance from user account
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to deduct
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function deductBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    // Atomic update: only succeed if balance >= amount
    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId), balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { returnDocument: 'after' }
    );

    if (!user) {
        return { success: false, error: 'Insufficient balance or user not found' };
    }

    return { success: true, user };
}

/**
 * Atomically add balance to user account
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to add
 * @returns {Promise<{success: boolean, user?: object}>}
 */
async function addBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { balance: amount } },
        { returnDocument: 'after', upsert: false }
    );

    if (!user) {
        return { success: false, error: 'User not found' };
    }

    return { success: true, user };
}

/**
 * Atomically add balance from a REAL deposit (SMS auto-claim or an admin
 * top-up covering a verified deposit). Unlike addBalance(), this also bumps
 * totalDeposited, which raises how much the player can withdraw. Never use
 * this for game winnings, welcome bonuses, or referral rewards — those must
 * NOT count as deposits, or the withdrawal cap becomes meaningless.
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount deposited
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function creditDeposit(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { balance: amount, totalDeposited: amount } },
        { returnDocument: 'after', upsert: false }
    );

    if (!user) {
        return { success: false, error: 'User not found' };
    }

    return { success: true, user };
}

/**
 * Credit a game win. Unlike addBalance(), this also raises
 * user.withdrawableWinnings by a fixed percentage of the payout
 * (WIN_WITHDRAWABLE_PERCENT), so a share of every win becomes real,
 * cashable money on top of real deposits. The rest of the payout stays
 * as normal bonus balance — spendable in-game but still locked until the
 * player deposits real money or wins more.
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Payout amount won
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function creditWin(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const withdrawable = round2(amount * (WIN_WITHDRAWABLE_PERCENT / 100));

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { balance: amount, withdrawableWinnings: withdrawable } },
        { returnDocument: 'after', upsert: false }
    );

    if (!user) {
        return { success: false, error: 'User not found' };
    }

    return { success: true, user };
}

/**
 * Pure split of a user's balance into "real wallet" (withdrawable now) vs
 * "bonus balance" (locked until a deposit), given how much they already have
 * tied up in pending/approved withdrawals. Extracted so both the single-user
 * lookup (getWithdrawableAmount) and the admin Players list (which needs this
 * for many users at once, without N+1 queries) compute it identically.
 * @param {{balance?: number, totalDeposited?: number}} user
 * @param {number} alreadyWithdrawn
 * @returns {{balance: number, realWallet: number, bonusBalance: number}}
 */
function computeWithdrawSplit(user, alreadyWithdrawn) {
    const balance = user.balance || 0;
    const cap = Math.max(0, (user.totalDeposited || 0) + (user.withdrawableWinnings || 0) + BONUS_WITHDRAWAL_ALLOWANCE - (alreadyWithdrawn || 0));
    const realWallet = Math.min(balance, cap);
    const bonusBalance = Math.max(0, balance - realWallet);
    return { balance, realWallet, bonusBalance };
}

/**
 * How much of a user's current balance is actually withdrawable right now:
 * capped at their lifetime real deposits plus a small bonus allowance, minus
 * whatever they already have pending/approved in the withdrawal queue.
 * The rest of their balance is "bonus balance" — real spendable game money,
 * just not cashable out until they deposit more.
 * @param {string} telegramId - User's Telegram ID
 * @returns {Promise<{balance: number, realWallet: number, bonusBalance: number}>}
 */
async function getWithdrawableAmount(telegramId) {
    const user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) return { balance: 0, realWallet: 0, bonusBalance: 0 };

    const [activeWithdrawals] = await Withdrawal.aggregate([
        { $match: { telegramId: String(telegramId), status: { $in: ['pending', 'approved'] } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const alreadyWithdrawn = activeWithdrawals ? activeWithdrawals.total : 0;

    return computeWithdrawSplit(user, alreadyWithdrawn);
}

/**
 * Retroactively mark part of a user's EXISTING balance as a real deposit,
 * without changing balance itself. For historical admin balance adjustments
 * made before creditDeposit() existed — there's no Transaction record to
 * backfill those from, so this lets an admin manually correct a specific
 * customer's withdrawal cap after the fact.
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to retroactively count as deposited
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function markAsDeposited(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { totalDeposited: amount } },
        { returnDocument: 'after', upsert: false }
    );

    if (!user) {
        return { success: false, error: 'User not found' };
    }

    return { success: true, user };
}

/**
 * Freeze balance for withdrawal (move from balance to frozenBalance)
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to freeze
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function freezeBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId), balance: { $gte: amount } },
        { 
            $inc: { 
                balance: -amount, 
                frozenBalance: amount 
            } 
        },
        { returnDocument: 'after' }
    );

    if (!user) {
        return { success: false, error: 'Insufficient balance or user not found' };
    }

    return { success: true, user };
}

/**
 * Unfreeze balance (move from frozenBalance back to balance) - used when withdrawal is rejected
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to unfreeze
 * @returns {Promise<{success: boolean, user?: object}>}
 */
async function unfreezeBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId), frozenBalance: { $gte: amount } },
        { 
            $inc: { 
                balance: amount, 
                frozenBalance: -amount 
            } 
        },
        { returnDocument: 'after' }
    );

    if (!user) {
        return { success: false, error: 'Insufficient frozen balance or user not found' };
    }

    return { success: true, user };
}

/**
 * Deduct from frozen balance (used when withdrawal is approved)
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to deduct from frozen
 * @returns {Promise<{success: boolean, user?: object}>}
 */
async function deductFrozenBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId), frozenBalance: { $gte: amount } },
        { $inc: { frozenBalance: -amount } },
        { returnDocument: 'after' }
    );

    if (!user) {
        return { success: false, error: 'Insufficient frozen balance or user not found' };
    }

    return { success: true, user };
}

/**
 * Adjust user balance (admin operation)
 * @param {string} telegramId - User's Telegram ID
 * @param {number} delta - Amount to add (positive) or subtract (negative)
 * @returns {Promise<{success: boolean, user?: object}>}
 */
async function adjustBalance(telegramId, delta) {
    if (delta < 0) {
        // For deductions, use atomic conditional update to prevent negative balance
        const user = await User.findOneAndUpdate(
            { telegramId: String(telegramId), balance: { $gte: Math.abs(delta) } },
            { $inc: { balance: delta } },
            { returnDocument: 'after' }
        );
        if (!user) {
            return { success: false, error: 'Insufficient balance or user not found' };
        }
        return { success: true, user };
    }

    // For additions, simple atomic increment
    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { balance: delta } },
        { returnDocument: 'after' }
    );

    if (!user) {
        return { success: false, error: 'User not found' };
    }

    return { success: true, user };
}

module.exports = {
    deductBalance,
    addBalance,
    creditDeposit,
    creditWin,
    markAsDeposited,
    getWithdrawableAmount,
    computeWithdrawSplit,
    freezeBalance,
    unfreezeBalance,
    deductFrozenBalance,
    adjustBalance,
    BONUS_WITHDRAWAL_ALLOWANCE,
    WIN_WITHDRAWABLE_PERCENT
};
