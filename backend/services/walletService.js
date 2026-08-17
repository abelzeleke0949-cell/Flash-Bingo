/**
 * Wallet Service
 * Handles all atomic balance operations to prevent race conditions
 */

const User = require('../models/User');
const mongoose = require('mongoose');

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
    freezeBalance,
    unfreezeBalance,
    deductFrozenBalance,
    adjustBalance
};
