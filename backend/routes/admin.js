const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { Markup } = require('telegraf');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const Game = require('../models/Game');
const bot = require('../bot/index');
const walletService = require('../services/walletService');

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
        const totalUsers = await User.countDocuments();
        
        const balanceAgg = await User.aggregate([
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
        const { search, page = 1, limit = 100 } = req.query;
        const skip = (parseInt(page) - 1) * parseInt(limit);
        
        let query = {};
        if (search) {
            const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query = {
                $or: [
                    { username: { $regex: safeSearch, $options: 'i' } },
                    { telegramId: { $regex: safeSearch, $options: 'i' } },
                    { phoneNumber: { $regex: safeSearch, $options: 'i' } }
                ]
            };
        }
        
        const users = await User.find(query)
            .sort({ balance: -1, registeredAt: -1 })
            .skip(skip)
            .limit(parseInt(limit))
            .lean();

        // Batch-compute each user's real wallet vs bonus balance split in one
        // query instead of N+1 — see walletService.computeWithdrawSplit for
        // the shared formula (same one the bot's own /balance command uses).
        const telegramIds = users.map(u => u.telegramId);
        const withdrawalSums = await Withdrawal.aggregate([
            { $match: { telegramId: { $in: telegramIds }, status: { $in: ['pending', 'approved'] } } },
            { $group: { _id: '$telegramId', total: { $sum: '$amount' } } }
        ]);
        const alreadyWithdrawnByUser = new Map(withdrawalSums.map(w => [w._id, w.total]));

        const usersWithSplit = users.map(u => ({
            ...u,
            ...walletService.computeWithdrawSplit(u, alreadyWithdrawnByUser.get(u.telegramId) || 0)
        }));

        const total = await User.countDocuments(query);

        res.json({ users: usersWithSplit, total, page: parseInt(page), limit: parseInt(limit) });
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

// Retroactively mark part of a user's EXISTING balance as a real deposit —
// does NOT change their balance, only raises totalDeposited (their
// withdrawal cap). For historical admin adjustments made before creditDeposit
// existed, where there's no Transaction record to backfill from.
router.post('/user/mark-deposited', async (req, res) => {
    try {
        const { telegramId, amount } = req.body;

        if (!telegramId || amount === undefined || isNaN(amount) || Number(amount) <= 0) {
            return res.status(400).json({ error: 'Invalid telegramId or amount' });
        }

        const result = await walletService.markAsDeposited(telegramId, Number(amount));

        if (!result.success) {
            return res.status(400).json({ error: result.error });
        }

        res.json({ success: true, user: result.user });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Delete a player's bonus wallet:
// Sets bonusBalance → 0 and deducts that same amount from balance,
// so the player loses the unspent bonus and only keeps their real money.
router.post('/user/clear-bonus', async (req, res) => {
    try {
        const { telegramId } = req.body;

        if (!telegramId) {
            return res.status(400).json({ error: 'telegramId is required' });
        }

        const user = await User.findOne({ telegramId: String(telegramId) });
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const bonus = user.bonusBalance || 0;
        if (bonus <= 0) {
            return res.json({ success: true, message: 'No bonus balance to clear', user });
        }

        // Deduct the bonus from total balance and zero out bonusBalance atomically
        const updated = await User.findOneAndUpdate(
            { telegramId: String(telegramId), bonusBalance: { $gte: bonus } },
            { $inc: { balance: -bonus }, $set: { bonusBalance: 0 } },
            { returnDocument: 'after' }
        );

        if (!updated) {
            return res.status(500).json({ error: 'Failed to clear bonus — balance may have changed, try again' });
        }

        // Notify the player
        try {
            await bot.telegram.sendMessage(
                telegramId,
                `ℹ️ የቦነስ ሂሳብዎ (${bonus} ብር) በአስተዳዳሪው ተሰርዟል።\nአዲሱ ቀሪ ሂሳብዎ: ${updated.balance} ብር።`
            );
        } catch (botErr) {
            console.warn(`Could not notify user ${telegramId} of bonus clear:`, botErr.message);
        }

        res.json({ success: true, clearedAmount: bonus, user: updated });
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

// Approve withdrawal - deduct from FROZEN balance (already locked)
router.post('/withdrawals/:id/approve', async (req, res) => {
    try {
        const withdrawal = await Withdrawal.findById(req.params.id);
        if (!withdrawal) {
            return res.status(404).json({ error: 'Withdrawal request not found' });
        }
        if (withdrawal.status !== 'pending') {
            return res.status(400).json({ error: 'Request is already processed' });
        }

        // Deduct from frozen balance (funds were already frozen on request)
        const result = await walletService.deductFrozenBalance(withdrawal.telegramId, withdrawal.amount);
        
        if (!result.success) {
            return res.status(400).json({ 
                error: `Frozen balance issue: ${result.error}. Funds may have already been used.` 
            });
        }

        withdrawal.status = 'approved';
        withdrawal.processedAt = new Date();
        await withdrawal.save();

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

// Reject withdrawal - unfreeze funds back to balance
router.post('/withdrawals/:id/reject', async (req, res) => {
    try {
        const { reason } = req.body;
        const withdrawal = await Withdrawal.findById(req.params.id);
        
        if (!withdrawal) {
            return res.status(404).json({ error: 'Withdrawal request not found' });
        }
        if (withdrawal.status !== 'pending') {
            return res.status(400).json({ error: 'Request is already processed' });
        }

        // Refund frozen balance back to available balance
        const result = await walletService.unfreezeBalance(withdrawal.telegramId, withdrawal.amount);

        withdrawal.status = 'rejected';
        withdrawal.adminComment = reason || 'Declined by Admin';
        withdrawal.processedAt = new Date();
        await withdrawal.save();

        // Send Telegram alert
        try {
            await bot.telegram.sendMessage(
                withdrawal.telegramId,
                `❌ የገንዘብ ማውጫ ጥያቄዎ (${withdrawal.amount} ብር) በአስተዳዳሪው ውድቅ ተደርጓል።\nምክንያት: ${withdrawal.adminComment}\n\nገንዘብዎ ወደ ሂሳብዎ ተመልሷል (${result.success ? result.user.balance : 'N/A'} ብር)።`
            );
        } catch (botErr) {
            console.warn(`Failed notifying user ${withdrawal.telegramId}:`, botErr.message);
        }

        // Confirm processing to admin's Telegram
        bot.notifyAdmin(`❌ #WD-${withdrawal._id} ውድቅ ተደርጓል (REJECTED) — ${withdrawal.amount} ብር ወደ ${withdrawal.telegramId} ተመልሷል`);

        res.json({ success: true, withdrawal, userBalance: result.user?.balance });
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
        
        const txns = await Transaction.find()
            .sort({ receivedAt: -1 })
            .skip(skip)
            .limit(parseInt(limit));
            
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

router.get('/games', async (req, res) => {
    try {
        const activeRooms = await Game.find({ status: { $in: ['waiting', 'active'] } })
            .sort({ stakePerCard: 1 });
        const recentFinished = await Game.find({ status: 'finished', winners: { $exists: true, $ne: [] } })
            .sort({ startTime: -1 })
            .limit(20);
        res.json({ activeRooms, recentFinished });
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
router.get('/profit-report', async (req, res) => {
    try {
        const { limit = 100 } = req.query;

        const round2 = (n) => Math.round(n * 100) / 100;

        // Per-game breakdown (newest first)
        const finishedGames = await Game.find({ status: 'finished' })
            .sort({ startTime: -1 })
            .limit(Math.min(parseInt(limit) || 100, 500))
            .select('startTime stakePerCard totalStake cards winners');

        const games = finishedGames.map(g => {
            const revenue = g.totalStake || 0;
            const payout = round2((g.winners || []).reduce((s, w) => s + (w.amount || 0), 0));
            return {
                _id: g._id,
                startTime: g.startTime,
                stakePerCard: g.stakePerCard,
                cardsSold: (g.cards || []).length,
                players: new Set((g.cards || []).map(c => c.ownerId)).size,
                revenue: round2(revenue),
                payout,
                profit: round2(revenue - payout),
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

        res.json({
            games,
            summary: {
                totalRevenue: round2(summary?.totalRevenue || 0),
                totalPayout: round2(summary?.totalPayout || 0),
                totalProfit: round2((summary?.totalRevenue || 0) - (summary?.totalPayout || 0)),
                commission: round2((summary?.decidedRevenue || 0) - (summary?.totalPayout || 0)),
                unclaimedPots: round2((summary?.totalRevenue || 0) - (summary?.decidedRevenue || 0)),
                gamesCount: summary?.gamesCount || 0,
                gamesWithWinner: summary?.gamesWithWinner || 0
            },
            today: {
                revenue: round2(today?.revenue || 0),
                payout: round2(today?.payout || 0),
                profit: round2((today?.revenue || 0) - (today?.payout || 0)),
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
// BROADCAST - Async batched processing
// ============================================
router.post('/broadcast', async (req, res) => {
    try {
        const { message } = req.body;
        if (!message || message.trim() === '') {
            return res.status(400).json({ error: 'Message text cannot be empty' });
        }

        const users = await User.find({ telegramId: { $exists: true, $ne: null } }, 'telegramId username phoneNumber');

        // Respond immediately - process in background
        res.json({
            success: true,
            message: `Broadcast started for ${users.length} users`,
            totalTargeted: users.length
        });

        // Same WebApp URL the bot's own /play command uses
        const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://')
            ? process.env.FRONTEND_URL
            : 'https://lightb.tech';
        const playKeyboard = Markup.inlineKeyboard([
            Markup.button.webApp('🎮 Light Bingo ይጫወቱ', webAppUrl)
        ]);

        // Process in background with rate limiting (25 messages/second)
        const BATCH_SIZE = 25;
        const BATCH_DELAY = 1000; // 1 second between batches

        let successCount = 0;
        let failCount = 0;

        for (let i = 0; i < users.length; i += BATCH_SIZE) {
            const batch = users.slice(i, i + BATCH_SIZE);

            await Promise.allSettled(batch.map(user => {
                const name = user.username || user.phoneNumber || `Player-${String(user.telegramId).slice(-4)}`;
                const personalized = `👋 ሰላም ${name}፣\n\n${message}`;
                return bot.telegram.sendMessage(user.telegramId, personalized, playKeyboard)
                    .then(() => { successCount++; })
                    .catch(() => { failCount++; });
            }));

            // Wait between batches to respect Telegram rate limits
            if (i + BATCH_SIZE < users.length) {
                await new Promise(resolve => setTimeout(resolve, BATCH_DELAY));
            }
        }

        console.log(`📢 Broadcast complete: ${successCount} sent, ${failCount} failed`);
        
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
