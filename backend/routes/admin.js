const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { Markup } = require('telegraf');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const Game = require('../models/Game');
const BotRoomConfig = require('../models/BotRoomConfig');
const BotName = require('../models/BotName');
const CardShuffle = require('../models/CardShuffle');
const { syncBotPool } = require('../services/botManager');
const bot = require('../bot/index');
const walletService = require('../services/walletService');
const promotionService = require('../services/promotionService');
const broadcastService = require('../services/broadcastService');
const giftBonusService = require('../services/giftBonusService');
const rewardsService = require('../services/rewardsService');
const depositLinks = require('../services/depositLinks');
const wheelService = require('../services/wheelService');
const ludoManager = require('../ludo/ludoManager');
const DepositLink = require('../models/DepositLink');
const Promotion = require('../models/Promotion');
const agentService = require('../services/agentService');
const leftPlayers = require('../services/leftPlayers');
const { notifyAgent } = require('../bot/agentBot');

// The open rooms (game/rooms.js) — there's no DB-driven room config in this
// app, so bot settings are still keyed by this fixed stake list.
const { STAKES } = require('../game/rooms');
// Robot players' telegramIds always start with bot_ (services/botManager.js)
const ROBOT_ID = /^bot_/;

// ============================================
// ADMIN AUTHENTICATION MIDDLEWARE
// ============================================
router.use((req, res, next) => {
    if (req.method === 'OPTIONS') {
        return next();
    }
    const adminKey = req.headers['x-admin-key'];
    const expectedKey = process.env.ADMIN_KEY;
    
    if (!adminKey) {
        return res.status(401).json({ error: 'Admin key required in x-admin-key header' });
    }
    
    if (!expectedKey) {
        console.error('❌ ADMIN_KEY not set in environment!');
        return res.status(500).json({ error: 'Server configuration error' });
    }
    
    // Timing-safe comparison to prevent timing attacks
    try {
        if (!crypto.timingSafeEqual(
            Buffer.from(String(adminKey), 'utf8'),
            Buffer.from(expectedKey, 'utf8')
        )) {
            return res.status(403).json({ error: 'Invalid admin key' });
        }
    } catch (e) {
        return res.status(403).json({ error: 'Invalid admin key' });
    }
    
    next();
});

// ============================================
// STATS ENDPOINT
// ============================================
router.get('/stats', async (req, res) => {
    try {
        const totalUsers = await User.countDocuments({ isBot: { $ne: true } });

        const balanceAgg = await User.aggregate([
            { $match: { isBot: { $ne: true } } },
            { $group: { _id: null, totalBalance: { $sum: "$balance" }, totalFrozen: { $sum: "$frozenBalance" } } }
        ]);
        const totalUserBalance = balanceAgg.length > 0 ? balanceAgg[0].totalBalance : 0;
        const totalFrozenBalance = balanceAgg.length > 0 ? balanceAgg[0].totalFrozen : 0;

        const depositAgg = await Transaction.aggregate([
            { $match: { status: 'claimed' } },
            { $group: { _id: null, totalAmount: { $sum: "$amount" }, count: { $sum: 1 } } }
        ]);
        const totalDeposits = depositAgg.length > 0 ? depositAgg[0].totalAmount : 0;
        const depositCount = depositAgg.length > 0 ? depositAgg[0].count : 0;

        const pendingWithdrawalsCount = await Withdrawal.countDocuments({ status: 'pending' });
        
        const withdrawalsAgg = await Withdrawal.aggregate([
            { $match: { status: 'approved' } },
            { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } }
        ]);
        const totalWithdrawals = withdrawalsAgg.length > 0 ? withdrawalsAgg[0].total : 0;

        const activeGamesCount = await Game.countDocuments({ status: { $in: ['active', 'waiting'] } });
        const finishedGamesCount = await Game.countDocuments({ status: 'finished' });

        res.json({
            totalUsers,
            totalUserBalance,
            totalFrozenBalance,
            totalDeposits,
            depositCount,
            pendingWithdrawalsCount,
            totalWithdrawals,
            activeGamesCount,
            finishedGamesCount
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// USER MANAGEMENT
// ============================================

// Get users with pagination
router.get('/users', async (req, res) => {
    try {
        const { search, deposit, page = 1, limit = 100 } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);

        let query = { isBot: { $ne: true } };
        // deposit=real → players who have put in real money; deposit=none → never deposited
        if (deposit === 'real') query.totalDeposited = { $gt: 0 };
        if (deposit === 'none') query.totalDeposited = { $not: { $gt: 0 } };
        if (search) {
            const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // Name and phone only — a phone number search must not also match
            // players whose Telegram ID happens to contain the same digits
            query.$or = [
                { username: { $regex: safeSearch, $options: 'i' } },
                { phoneNumber: { $regex: safeSearch, $options: 'i' } }
            ];
        }
        
        // Depositors are listed biggest depositor first
        const sort = deposit === 'real'
            ? { totalDeposited: -1, registeredAt: -1 }
            : { balance: -1, registeredAt: -1 };

        const users = await User.find(query)
            .sort(sort)
            .skip(skip)
            .limit(parseInt(limit))
            .lean();

        const total = await User.countDocuments(query);

        res.json({ users, total, page: parseInt(page), limit: parseInt(limit) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Adjust user balance (atomic operation)
router.post('/user/balance', async (req, res) => {
    try {
        const { telegramId, adjustmentAmount, reason } = req.body;
        
        if (!telegramId || adjustmentAmount === undefined || isNaN(adjustmentAmount)) {
            return res.status(400).json({ error: 'Invalid telegramId or adjustment amount' });
        }

        const delta = Number(adjustmentAmount);

        // A positive adjustment is treated as a verified real deposit (e.g. the
        // SMS auto-claim missed it and you confirmed it manually), so it raises
        // the user's withdrawal cap the same way an auto-claimed deposit does.
        // Negative adjustments (corrections/penalties) just go through adjustBalance.
        const result = delta > 0
            ? await walletService.creditDeposit(telegramId, delta)
            : await walletService.adjustBalance(telegramId, delta);
        
        if (!result.success) {
            return res.status(400).json({ error: result.error });
        }
        
        const user = result.user;

        // Send Telegram notification
        try {
            const sign = delta >= 0 ? '+' : '';
            const reasonText = reason ? `\nምክንያት (Reason): ${reason}` : '';
            await bot.telegram.sendMessage(
                user.telegramId,
                `🔔 የአስተዳዳሪ (Admin) የሂሳብ ማስተካከያ:\nየሂሳብ ለውጥ: ${sign}${delta} ብር${reasonText}\nአዲሱ ቀሪ ሂሳብዎ: ${user.balance} ብር።`
            );
        } catch (botErr) {
            console.warn(`Could not send Telegram message to ${user.telegramId}:`, botErr.message);
        }

        res.json({ success: true, user });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Permanently delete a player's account. Blocked if they have a pending
// withdrawal — deleting the User document would strand that frozen money
// with no account left for approve/reject to resolve it against — or are in
// a round that hasn't finished. Historical
// Transaction/Withdrawal records are left in place (financial audit trail),
// only the User document itself is removed.
router.delete('/user/:telegramId', async (req, res) => {
    try {
        const { telegramId } = req.params;

        const user = await User.findOne({ telegramId: String(telegramId) });
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const { deleted, skipped } = await leftPlayers.deletePlayers([telegramId]);
        if (skipped.withdrawal) {
            return res.status(400).json({ error: 'Cannot delete: player has a pending withdrawal request. Approve, reject, or cancel it first.' });
        }
        if (skipped.playing) {
            return res.status(400).json({ error: 'Cannot delete: player is in a round that has not finished. Try again after it ends.' });
        }
        if (!deleted) return res.status(404).json({ error: 'User not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Players who left the bot (blocked it or deleted their Telegram account)
router.get('/left-players', async (req, res) => {
    try {
        const { deposit, search } = req.query;
        res.json(await leftPlayers.listLeftPlayers({
            deposit,
            search,
            page: Math.max(1, parseInt(req.query.page) || 1)
        }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Delete players who left: { telegramIds: [...] } for the ones ticked in the
// dashboard, or { all: true, deposit, search } for the whole list, which
// leaves accounts that still hold money alone
router.post('/left-players/delete', async (req, res) => {
    try {
        const { telegramIds, all, deposit, search } = req.body || {};
        if (all === true) return res.json(await leftPlayers.deleteAllLeft({ deposit, search }));
        if (!Array.isArray(telegramIds) || telegramIds.length === 0) {
            return res.status(400).json({ error: 'No players selected' });
        }
        res.json(await leftPlayers.deletePlayers(telegramIds, { onlyLeft: true }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// WITHDRAWAL MANAGEMENT
// ============================================

// Get withdrawals with pagination
router.get('/withdrawals', async (req, res) => {
    try {
        const { status, page = 1, limit = 100 } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);
        
        let query = {};
        if (status && status !== 'all') {
            query.status = status;
        }
        
        const withdrawals = await Withdrawal.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(parseInt(limit));
            
        const total = await Withdrawal.countDocuments(query);
        
        res.json({ withdrawals, total, page: parseInt(page), limit: parseInt(limit) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Approve / reject a withdrawal. Player requests had their amount frozen
// (approve pays out frozenBalance, reject unfreezes it); agent requests
// already left agentBalance (approve moves nothing, reject refunds it).
// Both services flip the status out of 'pending' atomically first, so a
// double click can only act once.
const WITHDRAWAL_NOT_PENDING = 'Request not found or already processed';

router.post('/withdrawals/:id/approve', async (req, res) => {
    try {
        const existing = await Withdrawal.findById(req.params.id).select('source').lean();
        if (!existing) return res.status(404).json({ error: 'Withdrawal request not found' });

        if (existing.source === 'agent') {
            const result = await agentService.resolveAgentWithdrawal(req.params.id, 'approve');
            if (!result.success) return res.status(400).json({ error: WITHDRAWAL_NOT_PENDING });
            const w = result.withdrawal;
            notifyAgent(w.telegramId, `✅ የኤጀንት ማውጫ ጥያቄዎ ፀድቋል! (Your agent withdrawal was approved.)\n💰 ${w.amount} ብር → ${w.accountDetail}\n👛 የኤጀንት ሂሳብ (Agent balance): ${result.agentBalance} ብር`);
            bot.notifyAdmin(`✅ #WD-${w._id} ተፅድቋል (APPROVED, AGENT) — ${w.amount} ብር → ${w.accountDetail}`);
            return res.json({ success: true, withdrawal: w, agentBalance: result.agentBalance });
        }

        const result = await walletService.resolvePlayerWithdrawal(req.params.id, 'approve');
        if (!result.success) {
            return res.status(400).json({
                error: result.error === 'NOT_PENDING'
                    ? WITHDRAWAL_NOT_PENDING
                    : `Frozen balance issue: ${result.error}. Funds may have already been used.`
            });
        }
        const withdrawal = result.withdrawal;

        // Send Telegram alert
        try {
            await bot.telegram.sendMessage(
                withdrawal.telegramId,
                `✅ የገንዘብ ማውጫ ጥያቄዎ ፀድቋል! አድራሻዎ ላይ ገቢ መደረጉን ያረጋግጡ።\nየተላከው መጠን: ${withdrawal.amount} ብር (${withdrawal.method} -> ${withdrawal.accountDetail})\nአዲሱ ቀሪ ሂሳብዎ: ${result.user.balance} ብር ነው።`
            );
        } catch (botErr) {
            console.warn(`Failed notifying user ${withdrawal.telegramId}:`, botErr.message);
        }

        // Confirm processing to admin's Telegram
        bot.notifyAdmin(`✅ #WD-${withdrawal._id} ተፅድቋል (APPROVED) — ${withdrawal.amount} ብር → ${withdrawal.accountDetail}`);

        res.json({ success: true, withdrawal, userBalance: result.user.balance });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/withdrawals/:id/reject', async (req, res) => {
    try {
        const comment = req.body?.reason || 'Declined by Admin';
        const existing = await Withdrawal.findById(req.params.id).select('source').lean();
        if (!existing) return res.status(404).json({ error: 'Withdrawal request not found' });

        if (existing.source === 'agent') {
            const result = await agentService.resolveAgentWithdrawal(req.params.id, 'reject', { comment });
            if (!result.success) {
                return res.status(400).json({
                    error: result.error === 'NOT_PENDING'
                        ? WITHDRAWAL_NOT_PENDING
                        : 'Refund to the agent wallet failed. Request left pending, try again.'
                });
            }
            const w = result.withdrawal;
            notifyAgent(w.telegramId, `❌ የኤጀንት ማውጫ ጥያቄዎ (${w.amount} ብር) ውድቅ ተደርጓል። (Your agent withdrawal was rejected.)\nምክንያት (Reason): ${comment}\n\n👛 ገንዘቡ ወደ ኤጀንት ሂሳብዎ ተመልሷል (Returned to your agent balance): ${result.agentBalance} ብር`);
            bot.notifyAdmin(`❌ #WD-${w._id} ውድቅ ተደርጓል (REJECTED, AGENT) — ${w.amount} ብር ወደ ${w.telegramId} የኤጀንት ሂሳብ ተመልሷል`);
            return res.json({ success: true, withdrawal: w, agentBalance: result.agentBalance });
        }

        const result = await walletService.resolvePlayerWithdrawal(req.params.id, 'reject', { comment });
        if (!result.success) {
            return res.status(400).json({
                error: result.error === 'NOT_PENDING'
                    ? WITHDRAWAL_NOT_PENDING
                    : `Could not return the frozen funds: ${result.error}. Request left pending.`
            });
        }
        const withdrawal = result.withdrawal;

        // Send Telegram alert
        try {
            await bot.telegram.sendMessage(
                withdrawal.telegramId,
                `❌ የገንዘብ ማውጫ ጥያቄዎ (${withdrawal.amount} ብር) በአስተዳዳሪው ውድቅ ተደርጓል።\nምክንያት: ${withdrawal.adminComment}\n\nገንዘብዎ ወደ ሂሳብዎ ተመልሷል (${result.user.balance} ብር)።`
            );
        } catch (botErr) {
            console.warn(`Failed notifying user ${withdrawal.telegramId}:`, botErr.message);
        }

        // Confirm processing to admin's Telegram
        bot.notifyAdmin(`❌ #WD-${withdrawal._id} ውድቅ ተደርጓል (REJECTED) — ${withdrawal.amount} ብር ወደ ${withdrawal.telegramId} ተመልሷል`);

        res.json({ success: true, withdrawal, userBalance: result.user.balance });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// AGENTS & AFFILIATES
// ============================================
router.get('/agents', async (req, res) => {
    try {
        res.json({ agents: await agentService.listAgents() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Adjust an agent wallet by +/- delta, with a reason. Never below zero.
router.post('/agents/:telegramId/adjust', async (req, res) => {
    try {
        const { delta, reason } = req.body || {};
        if (!reason || !String(reason).trim()) return res.status(400).json({ error: 'A reason is required' });
        const result = await agentService.adjustAgentBalance(req.params.telegramId, delta);
        if (!result.success) {
            const error = {
                INVALID_AMOUNT: 'Enter a non-zero amount',
                NOT_FOUND: 'User not found',
                INSUFFICIENT: 'Deduction would take the agent balance below zero'
            }[result.error] || result.error;
            return res.status(400).json({ error });
        }
        const amount = Math.round(Number(delta) * 100) / 100;
        const balance = Math.round(result.user.agentBalance * 100) / 100;
        console.log(`[Admin] Agent ${req.params.telegramId} balance adjusted by ${amount}. Reason: ${reason}`);
        notifyAgent(
            req.params.telegramId,
            `${amount > 0 ? '➕' : '➖'} የኤጀንት ሂሳብዎ በአስተዳዳሪ ተስተካክሏል። (Your agent balance was adjusted by the admin.)\n💰 ${amount > 0 ? '+' : ''}${amount} ብር\nምክንያት (Reason): ${reason}\n👛 የኤጀንት ሂሳብ (Agent balance): ${balance} ብር`
        );
        res.json({ success: true, agentBalance: balance });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Revoke agent status. The agent balance is kept.
router.post('/agents/:telegramId/revoke', async (req, res) => {
    try {
        const user = await agentService.revokeAgent(req.params.telegramId);
        if (!user) return res.status(404).json({ error: 'Agent not found' });
        notifyAgent(
            user.telegramId,
            `⚠️ የኤጀንትነት ሁኔታዎ በአስተዳዳሪ ተሰርዟል። (Your agent status was revoked by the admin.)\nከእንግዲህ አዲስ ኮሚሽን አያገኙም። (You will not earn new commission.)\n👛 ያለዎት የኤጀንት ሂሳብ (${Math.round((user.agentBalance || 0) * 100) / 100} ብር) አልተነካም። (Your existing agent balance is kept.)`
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// TRANSACTIONS & GAMES
// ============================================

router.get('/transactions', async (req, res) => {
    try {
        const { page = 1, limit = 100 } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);
        
        const rawTxns = await Transaction.find()
            .sort({ receivedAt: -1 })
            .skip(skip)
            .limit(parseInt(limit))
            .lean();

        // Telebirr SMS only exposes a masked sender number, e.g. "(2519****1234)".
        // For deposits already matched to a player, also attach that player's
        // full registered phone number.
        const claimedIds = [...new Set(rawTxns.map(t => t.claimedBy).filter(Boolean))];
        const claimers = claimedIds.length
            ? await User.find({ telegramId: { $in: claimedIds } }).select('telegramId phoneNumber').lean()
            : [];
        const phoneById = new Map(claimers.map(u => [u.telegramId, u.phoneNumber]));

        const txns = rawTxns.map(t => {
            const sms = t.rawSms || '';
            const isTelebirr = /telebirr|ቴሌብር/i.test(sms);
            const masked = isTelebirr ? sms.match(/\(\s*(\+?[\d*]{6,})\s*\)/) : null;
            return {
                ...t,
                senderPhone: masked ? masked[1] : null,
                claimedByPhone: t.claimedBy ? (phoneById.get(t.claimedBy) || null) : null
            };
        });

        const total = await Transaction.countDocuments();

        res.json({ txns, total, page: parseInt(page), limit: parseInt(limit) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Delete a deposit record. Claimed transactions are protected because the
// money was already credited to a player — deleting them would erase the
// audit trail while the balance stays.
router.delete('/transactions/:id', async (req, res) => {
    try {
        const txn = await Transaction.findById(req.params.id);
        if (!txn) {
            return res.status(404).json({ error: 'Transaction not found' });
        }
        if (txn.status === 'claimed') {
            return res.status(400).json({ error: 'Cannot delete a claimed deposit (money already credited). Adjust the user balance instead.' });
        }
        await Transaction.deleteOne({ _id: txn._id });
        res.json({ success: true, deletedId: String(txn._id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Manually claim a deposit the sms-webhook couldn't auto-match (e.g. a CBE
// deposit, or a Telebirr one where the masked phone matched 0 or 2+ users).
// Looked up by exact Telegram ID first, then by the trailing digits of a
// phone number — matching the same suffix convention the webhook's own
// auto-claim uses, since a stored phoneNumber may or may not include a
// country code prefix.
router.post('/transactions/:id/claim', async (req, res) => {
    try {
        const { identifier } = req.body;
        if (!identifier || !identifier.trim()) {
            return res.status(400).json({ error: 'Player Telegram ID or phone number is required' });
        }

        const txn = await Transaction.findById(req.params.id);
        if (!txn) {
            return res.status(404).json({ error: 'Transaction not found' });
        }
        if (txn.status === 'claimed') {
            return res.status(400).json({ error: 'This deposit is already claimed' });
        }

        const trimmed = identifier.trim();
        let user = await User.findOne({ telegramId: trimmed });

        if (!user) {
            const digits = trimmed.replace(/\D/g, '');
            if (digits.length < 4) {
                return res.status(404).json({ error: 'No player found with that Telegram ID, and the phone number is too short to match by' });
            }
            const last4 = digits.slice(-4);
            const matches = await User.find({ phoneNumber: new RegExp(`${last4}$`) });
            if (matches.length === 0) {
                return res.status(404).json({ error: 'No player found with that Telegram ID or phone number' });
            }
            if (matches.length > 1) {
                return res.status(400).json({ error: `${matches.length} players' phone numbers end in those digits — use their exact Telegram ID instead` });
            }
            user = matches[0];
        }

        txn.status = 'claimed';
        txn.claimedBy = user.telegramId;
        txn.claimedAt = new Date();
        await txn.save();

        // Real money received — must count as a deposit, not just a balance
        // bump, so it raises how much this user can later withdraw.
        const result = await walletService.creditDeposit(user.telegramId, txn.amount);

        // Deposit-bonus promotion: judged by when the money arrived, so a
        // deposit sent during a promotion keeps its bonus when claimed later
        const bonusInfo = await promotionService.applyDepositBonus(txn, user.telegramId)
            .catch(err => {
                console.error(`[Promotion] Bonus failed for ${txn.txnId}:`, err.message);
                return { bonus: 0, percent: 0 };
            });
        const balance = (bonusInfo.user || result.user).balance;

        try {
            await bot.telegram.sendMessage(
                user.telegramId,
                promotionService.depositNotice(txn.amount, bonusInfo, balance)
            );
        } catch (botErr) {
            console.warn(`Could not notify user ${user.telegramId} of manual claim:`, botErr.message);
        }

        // Remember this sender: their later deposits go to this player by
        // themselves (services/depositLinks.js)
        const link = await depositLinks.rememberLink(txn.rawSms, user.telegramId).catch(err => {
            console.error(`[DepositLink] Could not remember the sender of ${txn.txnId}:`, err.message);
            return null;
        });

        res.json({
            success: true,
            transaction: txn,
            user: bonusInfo.user || result.user,
            bonus: bonusInfo.bonus,
            linked: link ? { provider: link.provider, last4: link.last4, senderName: link.senderName } : null
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Remembered deposit senders (made by claiming a deposit by hand)
router.get('/deposit-links', async (req, res) => {
    try {
        const links = await DepositLink.find().sort({ createdAt: -1 }).limit(500).lean();
        const users = await User.find({ telegramId: { $in: [...new Set(links.map(l => l.telegramId))] } })
            .select('telegramId username phoneNumber').lean();
        const byId = new Map(users.map(u => [u.telegramId, u]));
        res.json({
            links: links.map(l => ({
                id: String(l._id),
                provider: l.provider,
                last4: l.last4,
                senderName: l.senderName,
                telegramId: l.telegramId,
                player: byId.get(l.telegramId)?.username || byId.get(l.telegramId)?.phoneNumber || null,
                uses: l.uses || 0,
                createdAt: l.createdAt,
                lastUsedAt: l.lastUsedAt || null
            }))
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete('/deposit-links/:id', async (req, res) => {
    try {
        const removed = await DepositLink.findByIdAndDelete(req.params.id);
        if (!removed) return res.status(404).json({ error: 'Link not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// PROMOTION — deposit bonus + mini app banner
// ============================================
router.get('/promotion', async (req, res) => {
    try {
        const promo = await promotionService.getPromotion();
        res.json({ promotion: promo, active: promotionService.isActive(promo) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/promotion', async (req, res) => {
    try {
        const { enabled, bannerText, bannerStyle, depositBonusPercent, maxBonusPerDeposit, startsAt, endsAt } = req.body;
        const style = bannerStyle || 'gold';
        if (!Promotion.BANNER_STYLES.includes(style)) {
            return res.status(400).json({ error: 'Unknown banner style' });
        }

        const percent = Number(depositBonusPercent) || 0;
        if (percent < 0 || percent > 100) {
            return res.status(400).json({ error: 'Bonus percent must be between 0 and 100' });
        }
        const maxBonus = Number(maxBonusPerDeposit) || 0;
        if (maxBonus < 0) {
            return res.status(400).json({ error: 'Maximum bonus can\'t be negative' });
        }
        const text = String(bannerText || '').trim();
        if (text.length > 200) {
            return res.status(400).json({ error: 'Banner text is too long (200 characters max)' });
        }
        if (enabled && !text) {
            return res.status(400).json({ error: 'Write the banner text before switching the promotion on' });
        }
        const start = startsAt ? new Date(startsAt) : null;
        const end = endsAt ? new Date(endsAt) : null;
        if ((start && isNaN(start)) || (end && isNaN(end))) {
            return res.status(400).json({ error: 'Invalid start or end date' });
        }
        if (start && end && end <= start) {
            return res.status(400).json({ error: 'The end date must be after the start date' });
        }

        // Switching it on when it isn't running (off, or past its end date)
        // starts a new promotion, so every player can get its bonus once.
        // Editing a running promotion keeps the same one.
        const update = { $set: { enabled: !!enabled, bannerText: text, bannerStyle: style, depositBonusPercent: percent, maxBonusPerDeposit: maxBonus, startsAt: start, endsAt: end } };
        const startsNew = !!enabled && !promotionService.isActive(await promotionService.getPromotion());
        if (startsNew) update.$inc = { campaign: 1 };

        const promo = await Promotion.findOneAndUpdate(
            { key: 'current' },
            update,
            { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
        ).lean();
        promotionService.clearCache();

        res.json({ success: true, promotion: promo, active: promotionService.isActive(promo) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/games', async (req, res) => {
    try {
        // Each room's live round comes straight from its game engine — the
        // same state the players and the dashboard socket receive. Picking
        // "the latest unfinished game" from the database instead could land
        // on a round left stuck as 'active' by a restart mid-game, which
        // never changes (the dashboard showed it as frozen).
        const engines = req.app.locals.engines || {};
        const activeRooms = (await Promise.all(
            STAKES.filter(s => engines[s]).map(s => engines[s].getGameState().catch(() => null))
        )).filter(Boolean).map(({ drawnNumbers, takenCards, ...room }) => ({
            ...room,
            drawnCount: (drawnNumbers || []).length
        }));

        // Paginated winners history — 10 rounds per page.
        // ?winners=real / robot filters by winner type.
        // ?page=1 controls the page.
        const winnerQuery = { status: 'finished', winners: { $exists: true, $ne: [] } };
        if (req.query.winners === 'real') winnerQuery.winners = { $elemMatch: { userId: { $not: ROBOT_ID } } };
        if (req.query.winners === 'robot') winnerQuery['winners.userId'] = ROBOT_ID;
        // Rounds where a real player had a valid bingo but wasn't paid because a
        // robot won: blocked/late cards, or a share held back when a robot and a
        // player both got into the winners list (winners.notPaid)
        if (req.query.winners === 'notpaid') {
            winnerQuery.$or = [{ 'blockedPlayers.0': { $exists: true } }, { 'winners.notPaid': true }];
        }
        // Only the newest HISTORY_MAX rounds are listed; older rounds stay in
        // the database (robot card selection and the audit scripts read them).
        const HISTORY_MAX = 50;
        const histPage  = Math.max(1, parseInt(req.query.page) || 1);
        const histLimit = 10;
        const histSkip  = (histPage - 1) * histLimit;
        const histTake  = Math.max(0, Math.min(histLimit, HISTORY_MAX - histSkip));
        const [rawGames, histCount] = await Promise.all([
            histTake > 0
                ? Game.find(winnerQuery)
                    .sort({ startTime: -1 })
                    .skip(histSkip)
                    .limit(histTake)
                    .select('stakePerCard startTime winners blockedPlayers')
                    .lean()
                : [],
            Game.countDocuments(winnerQuery),
        ]);
        const histTotal = Math.min(histCount, HISTORY_MAX);
        const recentFinished = rawGames.map(g => ({
            ...g,
            winners: (g.winners || []).map(w => ({ ...w, isRobot: ROBOT_ID.test(w.userId || '') })),
        }));
        const shuffle = await CardShuffle.findOne({ key: 'current' }).lean();
        res.json({
            activeRooms,
            recentFinished,
            histTotal,
            histPage,
            histPages: Math.ceil(histTotal / histLimit),
            cardsShuffledAt: shuffle?.shuffledAt || null,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Who is in each room's current round, real players apart from robots. Admin
// only: the live 'gameState' push goes to players' sockets too, so it must
// never say which players are robots.
router.get('/room-players', async (req, res) => {
    try {
        const engines = req.app.locals.engines || {};
        const rooms = await Promise.all(STAKES.filter(s => engines[s]?.currentGameId).map(async (stake) => {
            const game = await Game.findById(engines[stake].currentGameId)
                .select('status cards.ownerId cards.ownerName cards.cardId').lean();
            const owners = new Map();
            for (const c of game?.cards || []) {
                const o = owners.get(c.ownerId) || { telegramId: c.ownerId, name: c.ownerName, cards: [] };
                o.cards.push(c.cardId);
                owners.set(c.ownerId, o);
            }
            const users = await User.find({ telegramId: { $in: [...owners.keys()] } })
                .select('telegramId username phoneNumber isBot').lean();
            const userById = new Map(users.map(u => [u.telegramId, u]));

            const real = [];
            const robots = [];
            for (const o of owners.values()) {
                const u = userById.get(o.telegramId);
                o.cards.sort((a, b) => Number(a) - Number(b));
                if (u?.isBot || ROBOT_ID.test(o.telegramId)) {
                    robots.push({ name: u?.username || o.name || o.telegramId, cards: o.cards });
                } else {
                    real.push({
                        telegramId: o.telegramId,
                        name: u?.username ? `@${u.username}` : (o.name || o.telegramId),
                        phoneNumber: u?.phoneNumber || null,
                        cards: o.cards
                    });
                }
            }
            const byName = (a, b) => String(a.name).localeCompare(String(b.name));
            return {
                stake,
                status: game?.status || null,
                real: real.sort(byName),
                robots: robots.sort(byName),
                realCards: real.reduce((n, p) => n + p.cards.length, 0),
                robotCards: robots.reduce((n, p) => n + p.cards.length, 0)
            };
        }));
        res.json({ rooms });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// CARD SHUFFLE — a new grid for every card number, in every room, from each
// room's next round (rounds already counting down keep their grids). See
// models/CardShuffle.js.
// ============================================
router.post('/cards/shuffle', async (req, res) => {
    try {
        const shuffle = await CardShuffle.findOneAndUpdate(
            { key: 'current' },
            { $set: { salt: crypto.randomInt(1, 2 ** 31), shuffledAt: new Date() } },
            { upsert: true, returnDocument: 'after' }
        );
        console.log(`[CardShuffle] Card grids shuffled by admin — applies from each room's next round`);
        res.json({ success: true, cardsShuffledAt: shuffle.shuffledAt });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// CALL ORDER RESHUFFLE — re-shuffles the numbers not yet called in every room
// playing right now, from the next call on. Takes no input and returns only
// counts: nobody (admin included) chooses or sees the order.
// ============================================
router.post('/numbers/reshuffle', (req, res) => {
    try {
        const engines = req.app.locals.engines || {};
        const rooms = STAKES.filter(s => engines[s]).map(s => engines[s].reshuffleRemainingNumbers());
        res.json({ success: true, rooms });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// PROFIT REPORT — house earnings per game
// Revenue = totalStake collected from card sales
// Payout  = sum of winner prize amounts
// Profit  = Revenue - Payout (commission + no-winner rounds)
// ============================================
// ============================================
// NEW PLAYERS TODAY — real players who started the bot today. "Today" starts
// at the server's midnight, the same as the Profit Report's today totals, so
// the list empties itself every day.
// ============================================
router.get('/new-players-today', async (req, res) => {
    try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const players = await User.find({ isBot: { $ne: true }, registeredAt: { $gte: startOfDay } })
            .sort({ registeredAt: -1 })
            .limit(5000)
            .select('telegramId username phoneNumber registeredAt')
            .lean();
        res.json({
            since: startOfDay,
            count: players.length,
            withPhone: players.filter(p => p.phoneNumber).length,
            players
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/profit-report', async (req, res) => {
    try {
        const { limit = 100 } = req.query;

        const round2 = (n) => Math.round(n * 100) / 100;

        // Per-game breakdown (newest first)
        const finishedGames = await Game.find({ status: 'finished' })
            .sort({ startTime: -1 })
            .limit(Math.min(parseInt(limit) || 100, 500))
            .select('startTime stakePerCard totalStake cards winners');

        // Agent commission comes out of the house cut, so profit is net of it
        const agentByGame = await agentService.commissionByGame(finishedGames.map(g => g._id));

        const games = finishedGames.map(g => {
            const revenue = g.totalStake || 0;
            const payout = round2((g.winners || []).reduce((s, w) => s + (w.amount || 0), 0));
            const agentCommission = agentByGame.get(String(g._id)) || 0;
            return {
                _id: g._id,
                startTime: g.startTime,
                stakePerCard: g.stakePerCard,
                cardsSold: (g.cards || []).length,
                players: new Set((g.cards || []).map(c => c.ownerId)).size,
                revenue: round2(revenue),
                payout,
                agentCommission,
                profit: round2(revenue - payout - agentCommission),
                hasWinner: (g.winners || []).length > 0,
                winners: (g.winners || []).map(w => ({ name: w.name || 'Unknown', amount: w.amount }))
            };
        });

        // All-time totals across every finished game
        // commission = house cut (20%) from decided games
        // unclaimedPots = full stakes of games that ended with no winner
        const [summary] = await Game.aggregate([
            { $match: { status: 'finished' } },
            { $project: {
                totalStake: 1,
                payout: { $sum: { $ifNull: ['$winners.amount', []] } },
                hasWinner: { $gt: [ { $size: { $ifNull: ['$winners', []] } }, 0 ] },
                startTime: 1
            }},
            { $group: {
                _id: null,
                totalRevenue: { $sum: '$totalStake' },
                totalPayout: { $sum: '$payout' },
                gamesCount: { $sum: 1 },
                gamesWithWinner: { $sum: { $cond: ['$hasWinner', 1, 0] } },
                decidedRevenue: { $sum: { $cond: ['$hasWinner', '$totalStake', 0] } }
            }}
        ]);

        // Today's totals
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const [today] = await Game.aggregate([
            { $match: { status: 'finished', startTime: { $gte: startOfDay } } },
            { $project: {
                totalStake: 1,
                payout: { $sum: { $ifNull: ['$winners.amount', []] } },
                hasWinner: { $gt: [ { $size: { $ifNull: ['$winners', []] } }, 0 ] }
            }},
            { $group: {
                _id: null,
                revenue: { $sum: '$totalStake' },
                payout: { $sum: '$payout' },
                gamesCount: { $sum: 1 },
                decidedRevenue: { $sum: { $cond: ['$hasWinner', '$totalStake', 0] } }
            }}
        ]);

        // Agent commission is paid when a round starts, so these totals also
        // include rounds still in play (a few birr at most) — close enough
        // for a report, and exact once those rounds finish.
        const [agentTotal, agentToday] = await Promise.all([
            agentService.totalCommission(),
            agentService.totalCommission(startOfDay)
        ]);

        res.json({
            games,
            summary: {
                totalRevenue: round2(summary?.totalRevenue || 0),
                totalPayout: round2(summary?.totalPayout || 0),
                agentCommission: agentTotal,
                totalProfit: round2((summary?.totalRevenue || 0) - (summary?.totalPayout || 0) - agentTotal),
                commission: round2((summary?.decidedRevenue || 0) - (summary?.totalPayout || 0)),
                unclaimedPots: round2((summary?.totalRevenue || 0) - (summary?.decidedRevenue || 0)),
                gamesCount: summary?.gamesCount || 0,
                gamesWithWinner: summary?.gamesWithWinner || 0
            },
            today: {
                revenue: round2(today?.revenue || 0),
                payout: round2(today?.payout || 0),
                agentCommission: agentToday,
                profit: round2((today?.revenue || 0) - (today?.payout || 0) - agentToday),
                commission: round2((today?.decidedRevenue || 0) - (today?.payout || 0)),
                unclaimedPots: round2((today?.revenue || 0) - (today?.decidedRevenue || 0)),
                gamesCount: today?.gamesCount || 0
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// BROADCAST - sent in the background, see services/broadcastService.js
// ============================================
router.post('/broadcast', async (req, res) => {
    try {
        const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
        // Optional image (data URL from the dashboard): sent as a photo with
        // the text as its caption
        let photo = null;
        if (req.body.image) {
            const parsed = broadcastService.parseImageDataUrl(req.body.image);
            if (parsed.error) return res.status(400).json({ error: parsed.error });
            photo = parsed.buffer;
            if (message.length > broadcastService.MAX_CAPTION_TEXT) {
                return res.status(400).json({ error: `With an image the text can be at most ${broadcastService.MAX_CAPTION_TEXT} characters (Telegram's caption limit)` });
            }
        }
        if (!message && !photo) {
            return res.status(400).json({ error: 'Add a message or an image' });
        }

        const users = await broadcastService.broadcastRecipients();
        const minutes = Math.ceil(users.length * broadcastService.SEND_INTERVAL_MS / 60000);

        // Respond immediately - process in background
        res.json({
            success: true,
            message: `Broadcast started for ${users.length} users — recent players first, about ${minutes} min for everyone`,
            totalTargeted: users.length
        });

        // Same WebApp URL the bot's own /play command uses
        const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://')
            ? process.env.FRONTEND_URL
            : 'https://lightb.tech';
        const playKeyboard = Markup.inlineKeyboard([
            Markup.button.webApp('🎮 Light Bingo ይጫወቱ', webAppUrl)
        ]);

        const startedAt = Date.now();
        const stats = await broadcastService.sendBroadcast(bot.telegram, users, (user) => {
            const name = user.username || user.phoneNumber || `Player-${String(user.telegramId).slice(-4)}`;
            return message ? `👋 ሰላም ${name}፣\n\n${message}` : `👋 ሰላም ${name}፣`;
        }, playKeyboard, photo);

        console.log(`📢 Broadcast complete in ${Math.round((Date.now() - startedAt) / 1000)}s: ${stats.sent} sent, ${stats.blocked} unreachable (bot blocked — skipped from now on), ${stats.failed} failed`);
    } catch (err) {
        // The response has usually gone out already; only answer if it hasn't
        console.error('[Broadcast] error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    }
});

// ============================================
// GIFT BONUS (Players & Wallets)
// ============================================
// One click gives every real depositor the same bonus; it's taken back after
// an hour from anyone who didn't play a round (services/giftBonusService.js).

router.get('/gift-bonus', async (req, res) => {
    try {
        const [depositors, batches] = await Promise.all([
            giftBonusService.countDepositors(),
            giftBonusService.recentGiftBatches(10)
        ]);
        res.json({
            depositors,
            batches,
            minAmount: giftBonusService.MIN_AMOUNT,
            maxAmount: giftBonusService.MAX_AMOUNT,
            maxMessageLength: giftBonusService.MAX_MESSAGE_LENGTH
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/gift-bonus', async (req, res) => {
    try {
        const result = await giftBonusService.giveGiftToDepositors(req.body?.amount, req.body?.message);
        if (result.error) return res.status(400).json({ error: result.error });

        const { batch, credited } = result;
        // Players who blocked the bot still get the bonus, but can't be messaged
        const reachable = credited.filter(u => !u.botBlocked);
        const minutes = Math.ceil(reachable.length * broadcastService.SEND_INTERVAL_MS / 60000);
        res.json({
            success: true,
            credited: credited.length,
            messaging: reachable.length,
            message: `${batch.amount} birr given to ${credited.length} real depositors. Messages are going out to ${reachable.length} of them (about ${minutes} min).`
        });

        // Same WebApp button as the broadcast
        const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://')
            ? process.env.FRONTEND_URL
            : 'https://lightb.tech';
        const playKeyboard = Markup.inlineKeyboard([
            Markup.button.webApp('🎮 Light Bingo ይጫወቱ', webAppUrl)
        ]);
        const stats = await broadcastService.sendBroadcast(
            bot.telegram,
            reachable,
            (user) => giftBonusService.giftMessage(user, batch.amount, batch.message),
            playKeyboard
        );
        console.log(`🎁 Gift messages: ${stats.sent} sent, ${stats.blocked} unreachable, ${stats.failed} failed`);
    } catch (err) {
        console.error('[GiftBonus] error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    }
});

// ============================================
// REWARDS: daily streak + weekly cashback (services/rewardsService.js)
// ============================================

router.get('/rewards', async (req, res) => {
    try {
        res.json(await rewardsService.dashboardData());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/rewards/streak', async (req, res) => {
    try {
        const result = await rewardsService.saveStreakSettings(req.body || {});
        if (result.error) return res.status(400).json({ error: result.error });
        res.json(await rewardsService.dashboardData());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/rewards/cashback', async (req, res) => {
    try {
        const result = await rewardsService.saveCashbackSettings(req.body || {});
        if (result.error) return res.status(400).json({ error: result.error });
        res.json(await rewardsService.dashboardData());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Ludo (ludo/ludoManager.js): settings, live tables, earnings
router.get('/ludo', async (req, res) => {
    try {
        res.json(await ludoManager.adminData());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/ludo', async (req, res) => {
    try {
        const result = await ludoManager.saveSettings(req.body || {});
        if (result.error) return res.status(400).json({ error: result.error });
        res.json(await ludoManager.adminData());
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Spin the wheel (services/wheelService.js)
router.get('/wheel', async (req, res) => {
    try {
        res.json(await wheelService.wheelStats(await giftBonusService.countDepositors()));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/wheel', async (req, res) => {
    try {
        const result = await wheelService.saveWheelSettings(req.body || {});
        if (result.error) return res.status(400).json({ error: result.error });

        let messaging = 0;
        let recipients = [];
        if (result.opened) {
            // Tell real depositors it's open (players who blocked the bot can't be messaged)
            recipients = await User.find(
                { totalDeposited: { $gt: 0 }, isBot: { $ne: true }, botBlocked: { $ne: true }, telegramId: { $exists: true, $ne: null, $not: /^bot_/ } },
                'telegramId username phoneNumber'
            ).lean();
            messaging = recipients.length;
        }
        const stats = await wheelService.wheelStats(await giftBonusService.countDepositors());
        res.json({ ...stats, opened: result.opened, messaging });

        if (result.opened && recipients.length) {
            const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://')
                ? process.env.FRONTEND_URL
                : 'https://lightb.tech';
            // ?open=wheel makes the mini app open the wheel right away
            // (components/SpinWheel.jsx), instead of just the stake list
            const wheelUrl = new URL(webAppUrl);
            wheelUrl.searchParams.set('open', 'wheel');
            const playKeyboard = Markup.inlineKeyboard([Markup.button.webApp('🎡 አሁኑኑ ያሽከርክሩ', wheelUrl.toString())]);
            const text = wheelService.openMessage(result.wheel);
            const sent = await broadcastService.sendBroadcast(bot.telegram, recipients, (user) => {
                const name = user.username || user.phoneNumber || `Player-${String(user.telegramId).slice(-4)}`;
                return `👋 ሰላም ${name}፣\n\n${text}`;
            }, playKeyboard);
            console.log(`🎡 Wheel opened — messages: ${sent.sent} sent, ${sent.blocked} unreachable, ${sent.failed} failed`);
        }
    } catch (err) {
        console.error('[Wheel] Save failed:', err.message);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    }
});

// ============================================
// ROBOT PLAYERS
// ============================================

router.get('/bot-config', async (req, res) => {
    try {
        const saved = await BotRoomConfig.find({ stake: { $in: STAKES } });
        const byStake = new Map(saved.map(c => [c.stake, c]));
        const configs = STAKES.map(stake => {
            const c = byStake.get(stake);
            return {
                stake,
                enabled:       c ? c.enabled       : false,
                botCount:      c ? c.botCount       : 0,
                botCountMin:   c?.botCountMin  ?? null,
                botCountMax:   c?.botCountMax  ?? null,
                topUpAmount:   c ? c.topUpAmount    : 1000,
                markDelayMin:  c?.markDelayMin  ?? 0,
                markDelayMax:  c?.markDelayMax  ?? 20,
                claimDelayMin: c?.claimDelayMin ?? 0,
                claimDelayMax: c?.claimDelayMax ?? 10,
            };
        });
        res.json({ configs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/bot-config/:stake', async (req, res) => {
    try {
        const stake = Number(req.params.stake);
        if (!STAKES.includes(stake)) {
            return res.status(400).json({ error: 'Invalid stake room' });
        }

        const { enabled, botCount, botCountMin, botCountMax, topUpAmount, markDelayMin, markDelayMax, claimDelayMin, claimDelayMax } = req.body;
        // The robot count must be a whole number >= 0. isNaN() alone let through
        // '' / true / [] (all coerce to a number) and decimals like 12.5,
        // which would have produced a fractional robot count.
        const isWholeCount = v =>
            (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) &&
            Number.isInteger(Number(v)) && Number(v) >= 0;
        if (botCount !== undefined && !isWholeCount(botCount)) {
            return res.status(400).json({ error: 'Robot count must be a whole number, 0 or more' });
        }
        // botCountMin/botCountMax are optional — null clears the range (falls back to botCount)
        const isNullableCount = v => v === null || v === '' || isWholeCount(v);
        if (botCountMin !== undefined && !isNullableCount(botCountMin)) {
            return res.status(400).json({ error: 'Bot count min must be a whole number or empty' });
        }
        if (botCountMax !== undefined && !isNullableCount(botCountMax)) {
            return res.status(400).json({ error: 'Bot count max must be a whole number or empty' });
        }
        const minVal = (botCountMin === null || botCountMin === '') ? null : Number(botCountMin);
        const maxVal = (botCountMax === null || botCountMax === '') ? null : Number(botCountMax);
        // Check the range as it will be stored after this save (a field not
        // sent keeps its stored value): both ends or neither, Min <= Max,
        // Max at least 1. A half-set range is ignored by the robots, so the
        // admin would think a range is running when it isn't.
        if (botCountMin !== undefined || botCountMax !== undefined) {
            const stored = await BotRoomConfig.findOne({ stake }).select('botCountMin botCountMax').lean();
            const finalMin = botCountMin !== undefined ? minVal : (stored?.botCountMin ?? null);
            const finalMax = botCountMax !== undefined ? maxVal : (stored?.botCountMax ?? null);
            if ((finalMin === null) !== (finalMax === null)) {
                return res.status(400).json({ error: 'Fill in both range Min and Max, or leave both empty for a fixed count' });
            }
            if (finalMin !== null && finalMax < finalMin) {
                return res.status(400).json({ error: 'Bot count max must be >= bot count min' });
            }
            if (finalMax !== null && finalMax < 1) {
                return res.status(400).json({ error: 'Bot count max must be at least 1' });
            }
        }
        if (topUpAmount !== undefined && (isNaN(topUpAmount) || topUpAmount <= 0)) {
            return res.status(400).json({ error: 'Invalid top-up amount' });
        }
        // Validate delay fields: non-negative integers, min <= max (0 and 0 = instant)
        const delayFields = { markDelayMin, markDelayMax, claimDelayMin, claimDelayMax };
        for (const [key, val] of Object.entries(delayFields)) {
            if (val !== undefined && (isNaN(val) || Number(val) < 0)) {
                return res.status(400).json({ error: `Invalid ${key}: must be a non-negative number` });
            }
        }
        if (markDelayMin !== undefined && markDelayMax !== undefined && Number(markDelayMin) > Number(markDelayMax)) {
            return res.status(400).json({ error: 'markDelayMin cannot be more than markDelayMax' });
        }
        if (claimDelayMin !== undefined && claimDelayMax !== undefined && Number(claimDelayMin) > Number(claimDelayMax)) {
            return res.status(400).json({ error: 'claimDelayMin cannot be more than claimDelayMax' });
        }

        // Only write the fields actually sent. A full overwrite made a partial
        // save destructive: a payload carrying just botCount set `enabled` to
        // !!undefined === false, switching the room's robots off, and reset
        // topUpAmount to 1000 — so changing the robot count silently stopped
        // robots joining from the next countdown. The validation above already
        // treats every field as optional; this keeps the write consistent with
        // that. Omitted fields keep their stored value, or take the schema
        // default on insert via setDefaultsOnInsert.
        const update = {};
        if (enabled !== undefined) update.enabled = !!enabled;
        if (botCount !== undefined) update.botCount = Number(botCount);
        if (botCountMin !== undefined) update.botCountMin = minVal;
        if (botCountMax !== undefined) update.botCountMax = maxVal;
        if (topUpAmount !== undefined) update.topUpAmount = Number(topUpAmount);
        if (markDelayMin  !== undefined) update.markDelayMin  = Number(markDelayMin);
        if (markDelayMax  !== undefined) update.markDelayMax  = Number(markDelayMax);
        if (claimDelayMin !== undefined) update.claimDelayMin = Number(claimDelayMin);
        if (claimDelayMax !== undefined) update.claimDelayMax = Number(claimDelayMax);

        if (Object.keys(update).length === 0) {
            return res.status(400).json({ error: 'No settings provided' });
        }

        const config = await BotRoomConfig.findOneAndUpdate(
            { stake },
            { $set: update },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        // Make the robot accounts match the saved count right now (unique names)
        const engines = req.app.locals.engines || {};
        const sync = await syncBotPool(stake, engines[stake]);

        res.json({ success: true, config, sync });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/bot-names', async (req, res) => {
    try {
        const names = await BotName.find().sort({ name: 1 });
        res.json({ names });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/bot-names', async (req, res) => {
    try {
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Name is required' });
        }
        const created = await BotName.create({ name: name.trim() });
        res.json({ success: true, name: created });
    } catch (err) {
        if (err.code === 11000) {
            return res.status(400).json({ error: 'That name is already in the roster' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.patch('/bot-names/:id', async (req, res) => {
    try {
        const { active } = req.body;
        const updated = await BotName.findByIdAndUpdate(
            req.params.id,
            { $set: { active: !!active } },
            { new: true }
        );
        if (!updated) {
            return res.status(404).json({ error: 'Name not found' });
        }
        res.json({ success: true, name: updated });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete('/bot-names/:id', async (req, res) => {
    try {
        const deleted = await BotName.findByIdAndDelete(req.params.id);
        if (!deleted) {
            return res.status(404).json({ error: 'Name not found' });
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// BOT PLAYER ACCOUNTS
// The name roster above only controls what NEW bots get named — it doesn't
// touch bots that already exist. These routes manage the actual bot User
// accounts, and immediately pull a deleted bot's card out of whatever round
// it's currently sitting in (via engine.removeBotCard) so removal takes
// effect right away instead of just applying to the next round.
// Note: if the room is still enabled, the pool will top itself back up to
// the configured bot count on the next round — disable the room to stop
// bots from reappearing there at all.
// ============================================

router.get('/bot-players', async (req, res) => {
    try {
        const { stake } = req.query;
        const query = { isBot: true };
        if (stake) query.botStake = Number(stake);

        const bots = await User.find(query)
            .select('telegramId username botStake balance')
            .sort({ botStake: 1, username: 1 });

        res.json({ bots });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete('/bot-players/:telegramId', async (req, res) => {
    try {
        const bot = await User.findOne({ telegramId: req.params.telegramId, isBot: true });
        if (!bot) {
            return res.status(404).json({ error: 'Bot not found' });
        }

        const engines = req.app.locals.engines || {};
        const engine = engines[bot.botStake];
        if (engine) {
            await engine.removeBotCard(bot.telegramId);
        }

        await User.deleteOne({ telegramId: bot.telegramId });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete('/bot-players', async (req, res) => {
    try {
        const { stake } = req.query;
        if (!stake) {
            return res.status(400).json({ error: 'stake is required' });
        }
        const stakeNum = Number(stake);

        const bots = await User.find({ isBot: true, botStake: stakeNum });
        const engines = req.app.locals.engines || {};
        const engine = engines[stakeNum];
        if (engine) {
            for (const b of bots) {
                await engine.removeBotCard(b.telegramId);
            }
        }

        await User.deleteMany({ isBot: true, botStake: stakeNum });
        res.json({ success: true, removed: bots.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// BOT-ONLY ROOM PROFIT REPORT
// Finished rounds where every card belonged to a bot (bot_ prefix) — no
// real player ever joined. This money still flows through the normal 20%
// commission math, but since the admin funded both sides via bot top-ups,
// it's tracked separately so it's never mistaken for real player revenue.
// ============================================
router.get('/bot-profit-report', async (req, res) => {
    try {
        const { limit = 100 } = req.query;
        const round2 = (n) => Math.round(n * 100) / 100;

        const botOnlyMatchStages = [
            { $match: { status: 'finished' } },
            { $addFields: {
                totalCards: { $size: { $ifNull: ['$cards', []] } },
                nonBotCards: {
                    $size: {
                        $filter: {
                            input: { $ifNull: ['$cards', []] },
                            as: 'c',
                            cond: { $not: [{ $regexMatch: { input: '$$c.ownerId', regex: /^bot_/ } }] }
                        }
                    }
                }
            }},
            { $match: { totalCards: { $gt: 0 }, nonBotCards: 0 } }
        ];

        const games = await Game.aggregate([
            ...botOnlyMatchStages,
            { $sort: { startTime: -1 } },
            { $limit: Math.min(parseInt(limit) || 100, 500) },
            { $project: {
                startTime: 1,
                stakePerCard: 1,
                totalStake: 1,
                cardsSold: '$totalCards',
                winners: 1
            }}
        ]);

        const gamesOut = games.map(g => {
            const revenue = g.totalStake || 0;
            const payout = round2((g.winners || []).reduce((s, w) => s + (w.amount || 0), 0));
            return {
                _id: g._id,
                startTime: g.startTime,
                stakePerCard: g.stakePerCard,
                cardsSold: g.cardsSold,
                revenue: round2(revenue),
                payout,
                profit: round2(revenue - payout),
                winners: (g.winners || []).map(w => ({ name: w.name || 'Unknown', amount: w.amount }))
            };
        });

        const [summary] = await Game.aggregate([
            ...botOnlyMatchStages,
            { $project: {
                totalStake: 1,
                payout: { $sum: { $ifNull: ['$winners.amount', []] } }
            }},
            { $group: {
                _id: null,
                totalRevenue: { $sum: '$totalStake' },
                totalPayout: { $sum: '$payout' },
                gamesCount: { $sum: 1 }
            }}
        ]);

        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const [today] = await Game.aggregate([
            ...botOnlyMatchStages,
            { $match: { startTime: { $gte: startOfDay } } },
            { $project: {
                totalStake: 1,
                payout: { $sum: { $ifNull: ['$winners.amount', []] } }
            }},
            { $group: {
                _id: null,
                revenue: { $sum: '$totalStake' },
                payout: { $sum: '$payout' },
                gamesCount: { $sum: 1 }
            }}
        ]);

        res.json({
            games: gamesOut,
            summary: {
                totalRevenue: round2(summary?.totalRevenue || 0),
                totalPayout: round2(summary?.totalPayout || 0),
                totalProfit: round2((summary?.totalRevenue || 0) - (summary?.totalPayout || 0)),
                gamesCount: summary?.gamesCount || 0
            },
            today: {
                revenue: round2(today?.revenue || 0),
                payout: round2(today?.payout || 0),
                profit: round2((today?.revenue || 0) - (today?.payout || 0)),
                gamesCount: today?.gamesCount || 0
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ============================================
// RIG SETTINGS (call-count ranges per room)
// ============================================
const RigSettings = require('../models/RigSettings');

// Default settings per stake — used when no DB document exists yet
const RIG_DEFAULTS = {
    5:  { commonMin: 10, commonMax: 15, rareValues: [{ calls: 5, weight: 3 }, { calls: 8, weight: 4 }], commonWeight: 93 },
    10: { commonMin: 10, commonMax: 15, rareValues: [{ calls: 5, weight: 3 }, { calls: 8, weight: 4 }], commonWeight: 93 },
    30: { commonMin: 28, commonMax: 38, rareValues: [], commonWeight: 100 },
};

router.get('/rig-settings', async (req, res) => {
    try {
        const docs = await RigSettings.find({}).lean();
        const byStake = {};
        for (const doc of docs) byStake[doc.stake] = doc;
        // Return one entry per known stake, falling back to defaults
        const result = Object.entries(RIG_DEFAULTS).map(([stake, def]) => ({
            stake: Number(stake),
            ...(byStake[stake] || def),
        }));
        res.json({ settings: result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/rig-settings/:stake', async (req, res) => {
    try {
        const stake = Number(req.params.stake);
        if (![5, 10, 30].includes(stake)) {
            return res.status(400).json({ error: 'Invalid stake. Must be 5, 10, or 30.' });
        }
        const { commonMin, commonMax, rareValues } = req.body;
        if (typeof commonMin !== 'number' || typeof commonMax !== 'number' || commonMin < 1 || commonMax < commonMin) {
            return res.status(400).json({ error: 'commonMin and commonMax must be positive numbers with min ≤ max.' });
        }
        if (!Array.isArray(rareValues)) {
            return res.status(400).json({ error: 'rareValues must be an array.' });
        }
        for (const rv of rareValues) {
            if (typeof rv.calls !== 'number' || typeof rv.weight !== 'number' || rv.calls < 1 || rv.weight < 0) {
                return res.status(400).json({ error: 'Each rareValue must have calls >= 1 and weight >= 0.' });
            }
        }
        const totalRareWeight = rareValues.reduce((s, rv) => s + rv.weight, 0);
        if (totalRareWeight >= 100) {
            return res.status(400).json({ error: 'Total rare weight must be less than 100.' });
        }
        const commonWeight = 100 - totalRareWeight;

        const doc = await RigSettings.findOneAndUpdate(
            { stake },
            { stake, commonMin, commonMax, rareValues, commonWeight },
            { upsert: true, new: true }
        );
        res.json({ success: true, settings: doc });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
