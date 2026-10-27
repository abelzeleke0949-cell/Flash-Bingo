/**
 * Wallet Service
 * Handles all atomic balance operations to prevent race conditions
 */

const User = require('../models/User');
const Withdrawal = require('../models/Withdrawal');
const Transfer = require('../models/Transfer');
const mongoose = require('mongoose');

// Max a player can withdraw purely from bonus/referral winnings before
// making a real deposit — blocks the "10 birr welcome bonus farmed into
// 150+ birr via wins, then withdrawn" abuse case while still letting small
// genuine wins be cashed out.
const BONUS_WITHDRAWAL_ALLOWANCE = 30;

// Percentage of a win on a BONUS-bought card that becomes genuine,
// withdrawable money (tracked in user.withdrawableWinnings). The remaining %
// stays as bonus balance — playable but locked. At 100, every win is fully
// withdrawable whatever paid for the card; the bonus money itself still
// can't be withdrawn until it's played. (It was 5 until October 2026: out of
// every 100 birr won on a bonus card, 5 withdrawable and 95 locked.)
const WIN_WITHDRAWABLE_PERCENT = 100;

const round2 = (n) => Math.round(n * 100) / 100;

// Balances are sums of 2-decimal amounts stored as doubles, so balance minus
// bonusBalance can sit a hair under its displayed value. This tolerance lets a
// player withdraw exactly the withdrawable amount they're shown.
const BALANCE_EPSILON = 1e-6;

/**
 * Atomically deduct balance from user account.
 * Priority: real money first, bonus money only after real runs out.
 * This ensures cards purchased with real money generate fully withdrawable
 * winnings, while bonus-funded cards only kick in when the real balance is
 * exhausted.
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to deduct
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function deductBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    // Read current state to calculate real/bonus split
    const user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) {
        return { success: false, error: 'User not found' };
    }
    if ((user.balance || 0) < amount) {
        return { success: false, error: 'Insufficient balance' };
    }

    // Priority: real money first, then bonus
    const realMoney = Math.max(0, (user.balance || 0) - (user.bonusBalance || 0));
    const deductFromReal = Math.min(amount, realMoney);
    const deductFromBonus = amount - deductFromReal;

    // Atomic update: deduct total balance + bonus portion.
    // IMPORTANT: Only include the bonusBalance condition in the filter when we
    // are actually deducting from it (deductFromBonus > 0). If deductFromBonus
    // is 0, the filter `bonusBalance: { $gte: 0 }` would FAIL for any document
    // where the bonusBalance field is missing or null — MongoDB treats missing/
    // null as less than any number, so legitimate real-money users with no
    // bonusBalance field stored would be incorrectly rejected.
    const updateFilter = {
        telegramId: String(telegramId),
        balance: { $gte: amount },
    };
    if (deductFromBonus > 0) {
        updateFilter.bonusBalance = { $gte: deductFromBonus };
    }

    const updated = await User.findOneAndUpdate(
        updateFilter,
        { $inc: { balance: -amount, bonusBalance: -deductFromBonus } },
        { returnDocument: 'after' }
    );

    if (!updated) {
        // Re-check to give a more accurate error and log the mismatch for debugging
        const recheck = await User.findOne({ telegramId: String(telegramId) });
        if (!recheck) {
            return { success: false, error: 'User not found' };
        }
        console.error(`[deductBalance] atomic update failed for ${telegramId}: balance=${recheck.balance}, bonusBalance=${recheck.bonusBalance}, amount=${amount}, deductFromBonus=${deductFromBonus}`);
        return { success: false, error: 'Insufficient balance' };
    }

    return { success: true, user: updated, deductFromReal, deductFromBonus };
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
 * Atomically add locked bonus money: spendable on cards like any balance, but
 * it also raises bonusBalance, so it can't be withdrawn (see freezeBalance).
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to add
 * @param {number} [playRequired] - birr of cards the player must play before
 *   their next withdrawal (added to bonusPlayRemaining)
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function addBonusBalance(telegramId, amount, playRequired = 0) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { balance: amount, bonusBalance: amount, bonusPlayRemaining: Math.max(0, playRequired) } },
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
 * Credit a game win.
 *
 * The withdrawable share of the payout depends on how the winning card was
 * purchased:
 *   - Portion bought with REAL money  → 100 % of that portion is withdrawable
 *   - Portion bought with BONUS money → WIN_WITHDRAWABLE_PERCENT of that
 *     portion is withdrawable (currently 100 %); any remainder is added back
 *     to bonusBalance so it stays locked.
 *
 * realFraction (0.0 – 1.0) is stored on the card at purchase time and
 * reflects how much of the card cost came from the real wallet vs the bonus
 * wallet (real money is spent first by deductBalance).
 *
 * @param {string} telegramId  - User's Telegram ID
 * @param {number} amount      - Payout amount won
 * @param {number} realFraction - Fraction of card purchase paid with real money
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function creditWin(telegramId, amount, realFraction = 0) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    // Clamp realFraction to [0, 1] defensively
    const rf = Math.min(1, Math.max(0, realFraction || 0));

    // Real-money portion: 100 % goes to the real (withdrawable) wallet.
    // Bonus portion     :   WIN_WITHDRAWABLE_PERCENT becomes withdrawable, the rest stays locked.
    const bonusFraction     = round2(1 - rf);
    const bonusWinAmount    = round2(amount * bonusFraction);
    const newWithdrawable   = round2(bonusWinAmount * (WIN_WITHDRAWABLE_PERCENT / 100));
    // The rest of the bonus-funded win (none at 100 %) is added to bonusBalance to keep it locked
    const newBonusLocked    = round2(bonusWinAmount * (1 - WIN_WITHDRAWABLE_PERCENT / 100));

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId) },
        { $inc: { balance: amount, withdrawableWinnings: newWithdrawable, bonusBalance: newBonusLocked } },
        { returnDocument: 'after', upsert: false }
    );

    if (!user) {
        return { success: false, error: 'User not found' };
    }

    return { success: true, user };
}

/**
 * Top up a bot's balance so it can keep buying cards. Guarded to only ever
 * touch a doc with isBot: true, so this can never be used to accidentally
 * credit a real player. Deliberately does NOT bump totalDeposited (unlike
 * creditDeposit) — bot top-ups are not real revenue and must never inflate
 * deposit/withdrawal-cap reporting.
 * @param {string} telegramId - Bot's Telegram ID
 * @param {number} amount - Amount to add
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 */
async function topUpBotBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const user = await User.findOneAndUpdate(
        { telegramId: String(telegramId), isBot: true },
        { $inc: { balance: amount } },
        { returnDocument: 'after' }
    );

    if (!user) {
        return { success: false, error: 'Bot not found' };
    }

    return { success: true, user };
}

/**
 * Pure split of a user's balance into "real wallet" (withdrawable now) vs
 * "bonus balance" (locked until a deposit), given how much they already have
 * tied up in pending/approved withdrawals. Uses the stored bonusBalance field
 * for an accurate real-time split instead of computing from lifetime totals.
 * @param {{balance?: number, bonusBalance?: number}} user
 * @param {number} alreadyWithdrawn
 * @returns {{balance: number, realWallet: number, bonusBalance: number}}
 */
function computeWithdrawSplit(user, alreadyWithdrawn) {
    const balance = user.balance || 0;
    const bonusBalance = user.bonusBalance || 0;
    const realWallet = Math.max(0, balance - bonusBalance);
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
        // Agent-wallet withdrawals don't touch the game balance — leave them out
        { $match: { telegramId: String(telegramId), status: { $in: ['pending', 'approved'] }, source: { $ne: 'agent' } } },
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
 * Freeze balance for withdrawal (move from balance to frozenBalance).
 * Only real money can be frozen: locked bonus money (bonusBalance) never
 * leaves through a withdrawal, and nothing can be withdrawn while the player
 * still has a bonus to play (bonusPlayRemaining). Both are checked in the
 * same atomic update that freezes, so a concurrent request can't slip past.
 * @param {string} telegramId - User's Telegram ID
 * @param {number} amount - Amount to freeze
 * @returns {Promise<{success: boolean, user?: object, error?: string}>}
 *   error: 'Invalid amount', 'BONUS_NOT_PLAYED', or 'Insufficient balance or user not found'
 */
async function freezeBalance(telegramId, amount) {
    if (amount <= 0) {
        return { success: false, error: 'Invalid amount' };
    }

    const updated = await User.findOneAndUpdate(
        {
            telegramId: String(telegramId),
            bonusPlayRemaining: { $not: { $gt: 0 } },
            // balance - bonusBalance >= amount (BALANCE_EPSILON: 2-decimal sums stored as doubles)
            $expr: { $gte: [
                { $subtract: [{ $ifNull: ['$balance', 0] }, { $ifNull: ['$bonusBalance', 0] }] },
                amount - BALANCE_EPSILON
            ] }
        },
        { $inc: { balance: -amount, frozenBalance: amount } },
        { returnDocument: 'after' }
    );

    if (!updated) {
        const user = await User.findOne({ telegramId: String(telegramId) }).select('bonusPlayRemaining').lean();
        if (user && user.bonusPlayRemaining > 0) return { success: false, error: 'BONUS_NOT_PLAYED' };
        return { success: false, error: 'Insufficient balance or user not found' };
    }

    return { success: true, user: updated };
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
 * Adjust user balance (admin operation).
 * For deductions: prefers real money first, then bonus.
 * For additions: adds to real balance (admin top-ups are real money).
 * @param {string} telegramId - User's Telegram ID
 * @param {number} delta - Amount to add (positive) or subtract (negative)
 * @returns {Promise<{success: boolean, user?: object}>}
 */
async function adjustBalance(telegramId, delta) {
    if (delta < 0) {
        const absDelta = Math.abs(delta);

        // Read current state to calculate real/bonus split for deductions
        const user = await User.findOne({ telegramId: String(telegramId) });
        if (!user || (user.balance || 0) < absDelta) {
            return { success: false, error: 'Insufficient balance or user not found' };
        }

        const realMoney = Math.max(0, (user.balance || 0) - (user.bonusBalance || 0));
        const deductFromReal = Math.min(absDelta, realMoney);
        const deductFromBonus = absDelta - deductFromReal;

        // Only include bonusBalance in the filter when we're actually deducting
        // from it — see the matching comment in deductBalance() for the full explanation.
        const adjustFilter = {
            telegramId: String(telegramId),
            balance: { $gte: absDelta },
        };
        if (deductFromBonus > 0) {
            adjustFilter.bonusBalance = { $gte: deductFromBonus };
        }

        const updated = await User.findOneAndUpdate(
            adjustFilter,
            { $inc: { balance: delta, bonusBalance: -deductFromBonus } },
            { returnDocument: 'after' }
        );
        if (!updated) {
            return { success: false, error: 'Insufficient balance or user not found' };
        }
        return { success: true, user: updated };
    }

    // For additions, simple atomic increment (admin top-ups are real money)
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

// Per-transfer limits for player-to-player transfers, in birr
const TRANSFER_MIN = 10;
const TRANSFER_MAX = 5000;

/**
 * Send balance from one player to another. Real money goes first, then bonus
 * (like deductBalance); the bonus part stays locked bonus for the receiver.
 * Any bonus play requirement the sender still has moves with the money (up to
 * the amount sent), so a deposit can't be sent to a second account and
 * withdrawn there without playing the bonus. Robots can't send or receive.
 *
 * Steps: record 'pending' -> atomic sender debit -> receiver credit ->
 * 'completed'. If the credit fails the sender is refunded ('refunded').
 * @param {string} fromId - Sender's Telegram ID
 * @param {string} toId - Receiver's Telegram ID
 * @param {number} amount - Whole birr, TRANSFER_MIN..TRANSFER_MAX
 * @returns {Promise<{success: boolean, error?: string, transfer?, sender?, receiver?}>}
 *   error: INVALID_AMOUNT, SAME_USER, NOT_FOUND, INSUFFICIENT_BALANCE, CREDIT_FAILED
 */
async function transferBalance(fromId, toId, amount) {
    fromId = String(fromId);
    toId = String(toId);
    if (!Number.isInteger(amount) || amount < TRANSFER_MIN || amount > TRANSFER_MAX) {
        return { success: false, error: 'INVALID_AMOUNT' };
    }
    if (fromId === toId) return { success: false, error: 'SAME_USER' };

    const [sender, receiver] = await Promise.all([
        User.findOne({ telegramId: fromId, isBot: { $ne: true } }),
        User.findOne({ telegramId: toId, isBot: { $ne: true } })
    ]);
    if (!sender || !receiver) return { success: false, error: 'NOT_FOUND' };
    if ((sender.balance || 0) < amount - BALANCE_EPSILON) return { success: false, error: 'INSUFFICIENT_BALANCE' };

    const realMoney = Math.max(0, (sender.balance || 0) - (sender.bonusBalance || 0));
    const fromReal = round2(Math.min(amount, realMoney));
    const fromBonus = round2(amount - fromReal);
    const playMoved = round2(Math.min(sender.bonusPlayRemaining || 0, amount));

    const transfer = await Transfer.create({
        fromId, toId,
        fromName: sender.username, toName: receiver.username,
        amount, bonusAmount: fromBonus, playMoved
    });

    // Same guards as deductBalance; the play requirement must still be what
    // was read, or the amount moved to the receiver would be wrong
    const debitFilter = { telegramId: fromId, balance: { $gte: amount - BALANCE_EPSILON } };
    if (fromBonus > 0) debitFilter.bonusBalance = { $gte: fromBonus - BALANCE_EPSILON };
    if (playMoved > 0) debitFilter.bonusPlayRemaining = sender.bonusPlayRemaining;
    const debited = await User.findOneAndUpdate(
        debitFilter,
        { $inc: { balance: -amount, bonusBalance: -fromBonus, bonusPlayRemaining: -playMoved } },
        { returnDocument: 'after' }
    );
    if (!debited) {
        await Transfer.updateOne({ _id: transfer._id }, { $set: { status: 'failed' } }).catch(() => {});
        return { success: false, error: 'INSUFFICIENT_BALANCE' };
    }

    let credited = null;
    try {
        credited = await User.findOneAndUpdate(
            { telegramId: toId, isBot: { $ne: true } },
            { $inc: { balance: amount, bonusBalance: fromBonus, bonusPlayRemaining: playMoved } },
            { returnDocument: 'after' }
        );
    } catch (err) {
        console.error(`[Transfer] credit of ${transfer._id} to ${toId} failed: ${err.message}`);
    }
    if (!credited) {
        const refunded = await User.findOneAndUpdate(
            { telegramId: fromId },
            { $inc: { balance: amount, bonusBalance: fromBonus, bonusPlayRemaining: playMoved } },
            { returnDocument: 'after' }
        ).catch(err => {
            console.error(`[Transfer] REFUND of ${transfer._id} to ${fromId} failed — left pending: ${err.message}`);
            return null;
        });
        if (refunded) await Transfer.updateOne({ _id: transfer._id }, { $set: { status: 'refunded' } }).catch(() => {});
        return { success: false, error: 'CREDIT_FAILED' };
    }

    await Transfer.updateOne({ _id: transfer._id }, { $set: { status: 'completed' } }).catch(err =>
        console.error(`[Transfer] ${transfer._id} moved the money but its status update failed: ${err.message}`)
    );
    transfer.status = 'completed';
    return { success: true, transfer, sender: debited, receiver: credited };
}

const PLAYER_WITHDRAWAL_STATUS = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' };

/**
 * Approve / reject / cancel a pending PLAYER withdrawal. The status leaves
 * 'pending' in one atomic update before any money moves, so a double click
 * (or an admin approve racing a player cancel) can only act once. If the
 * money step then fails, the request goes back to 'pending' to be retried.
 *   approve: frozenBalance is paid out (deductFrozenBalance)
 *   reject / cancel: frozenBalance returns to balance (unfreezeBalance)
 * @param {object} [opts] - { comment, telegramId } (telegramId restricts to that player's own request)
 * @returns {Promise<{success: boolean, error?: string, withdrawal?, user?}>}
 *   error: INVALID_ACTION, NOT_PENDING, or the wallet error message
 */
async function resolvePlayerWithdrawal(withdrawalId, action, opts = {}) {
    const status = PLAYER_WITHDRAWAL_STATUS[action];
    if (!status) return { success: false, error: 'INVALID_ACTION' };

    const filter = { _id: withdrawalId, status: 'pending', source: { $ne: 'agent' } };
    if (opts.telegramId) filter.telegramId = String(opts.telegramId);

    const withdrawal = await Withdrawal.findOneAndUpdate(
        filter,
        { $set: { status, adminComment: opts.comment, processedAt: new Date() } },
        { returnDocument: 'after' }
    );
    if (!withdrawal) return { success: false, error: 'NOT_PENDING' };

    let result;
    try {
        result = status === 'approved'
            ? await deductFrozenBalance(withdrawal.telegramId, withdrawal.amount)
            : await unfreezeBalance(withdrawal.telegramId, withdrawal.amount);
    } catch (err) {
        result = { success: false, error: err.message };
    }
    if (!result.success) {
        await Withdrawal.updateOne(
            { _id: withdrawal._id, status },
            { $set: { status: 'pending' }, $unset: { adminComment: 1, processedAt: 1 } }
        ).catch(() => {});
        console.error(`[Withdrawal] ${action} of ${withdrawal._id} failed, reverted to pending: ${result.error}`);
        return { success: false, error: result.error };
    }
    return { success: true, withdrawal, user: result.user };
}

module.exports = {
    deductBalance,
    addBalance,
    addBonusBalance,
    creditDeposit,
    creditWin,
    topUpBotBalance,
    markAsDeposited,
    getWithdrawableAmount,
    computeWithdrawSplit,
    freezeBalance,
    unfreezeBalance,
    deductFrozenBalance,
    adjustBalance,
    resolvePlayerWithdrawal,
    transferBalance,
    TRANSFER_MIN,
    TRANSFER_MAX,
    BONUS_WITHDRAWAL_ALLOWANCE,
    WIN_WITHDRAWABLE_PERCENT
};
