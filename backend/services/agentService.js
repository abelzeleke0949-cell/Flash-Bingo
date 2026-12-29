// Agent revenue-share program.
//
// Agents are players who invite others with their personal link (main bot
// /start?<agentTelegramId>). For every round an invited player actually plays,
// the agent earns a fixed amount for each card that player bought (see
// COMMISSION_PER_CARD), paid out of the house's cut into a separate
// agentBalance wallet that the agent withdraws from with admin approval.
//
// Every balance change here is a single atomic findOneAndUpdate/updateOne
// with a conditional filter — never read-modify-save.
//
// CLAWBACK DECISION: commission is earned the moment a round starts and is
// never clawed back. Nothing in the engine refunds a round after it started
// (cancelAndRefund only works during the countdown, before payout), and
// recovering money an agent may already have withdrawn is not worth the
// complexity. If a started-round refund is ever added, the house absorbs the
// agent's share of it.

const User = require('../models/User');
const Game = require('../models/Game');
const Withdrawal = require('../models/Withdrawal');
const AgentEarnings = require('../models/AgentEarnings');

// Birr an agent earns per card an invited player buys, by card price.
// Change COMMISSION_TEXT with it, and the places that say it in their own
// words: services/chatAssistant.js, frontend/src/utils/helpFaq.js and the
// Agents tab in admin-dashboard/src/App.jsx.
const COMMISSION_PER_CARD = { 5: 0.5, 10: 1, 30: 1 };
// Any other card price (rooms that aren't open now) pays this share of it
const OTHER_ROOMS_RATE = 0.05;

// How the bots explain it to players
const COMMISSION_TEXT = {
    am: 'የጋበዙት ተጫዋች በየዙሩ በሚገዛው እያንዳንዱ ካርድ፦ በ10 እና በ30 ብር ክፍል 1 ብር፣ በ5 ብር ክፍል 50 ሳንቲም ኮሚሽን ያገኛሉ።',
    en: 'For every card your invited players buy, every round, you earn 1 birr in the 10 and 30 birr rooms and 0.50 birr in the 5 birr room.'
};

function agentCommissionPerCard(stakePerCard) {
    return COMMISSION_PER_CARD[stakePerCard] ?? stakePerCard * OTHER_ROOMS_RATE;
}
const AGENT_MIN_WITHDRAWAL = 10;
const AGENT_WITHDRAWAL_METHOD = 'Telebirr';
// Ethiopian mobile number: 09xxxxxxxx / 07xxxxxxxx, optionally +251 / 251
const TELEBIRR_PHONE_RE = /^(\+?251|0)?[79]\d{8}$/;

// Balances are sums of 2-decimal amounts stored as doubles, so they can sit a
// hair under their displayed value (25.3 stored as 25.299999999999997). This
// tolerance lets an agent withdraw exactly what they're shown; the worst case
// leaves a balance of about -1e-12, which displays as 0.
const BALANCE_EPSILON = 1e-6;

const round2 = (n) => Math.round(n * 100) / 100;

// Robots never earn an agent anything. Their accounts carry isBot, and their
// telegramIds always start with bot_ (botManager), so either one marks a robot
// even if the flag is ever missing from a record.
const isRobot = (telegramId, user) => !!(user && user.isBot) || String(telegramId).startsWith('bot_');

/**
 * Pure commission calculation for one round.
 * @param {Array<{ownerId: string, ownerName?: string}>} cards - the round's cards
 * @param {number} stakePerCard
 * @param {Map<string, {referredBy?: string, isBot?: boolean, username?: string}>} players - card owners by telegramId
 * @param {Set<string>} agentIds - telegramIds that are agents right now
 * @returns {Array<{agentId, playerId, playerName, ticketCost, commissionAmount}>}
 */
function computeRoundCommissions(cards, stakePerCard, players, agentIds) {
    const byOwner = new Map();
    for (const card of cards || []) {
        const entry = byOwner.get(card.ownerId) || { count: 0, name: card.ownerName };
        entry.count++;
        byOwner.set(card.ownerId, entry);
    }

    const payouts = [];
    for (const [playerId, { count, name }] of byOwner) {
        const player = players.get(playerId);
        if (!player || isRobot(playerId, player)) continue;
        const agentId = player.referredBy;
        if (!agentId || agentId === playerId || !agentIds.has(agentId)) continue;

        const ticketCost = round2(count * stakePerCard);
        const commissionAmount = round2(count * agentCommissionPerCard(stakePerCard));
        if (commissionAmount <= 0) continue;

        payouts.push({ agentId, playerId, playerName: name || player.username, ticketCost, commissionAmount });
    }
    return payouts;
}

/**
 * Pay agent commissions for a round that just started. Safe to call more
 * than once for the same round: the AgentEarnings unique index rejects the
 * repeat insert, and the balance is only credited after a successful insert.
 * Never throws — a payout problem must not touch the game loop.
 */
async function payRoundCommissions(gameId) {
    const summary = { paid: 0, skipped: 0, failed: 0, total: 0 };
    try {
        const game = await Game.findById(gameId).select('status stakePerCard cards.ownerId cards.ownerName').lean();
        if (!game || game.status === 'waiting') return summary;

        const ownerIds = [...new Set((game.cards || []).map(c => c.ownerId))];
        if (ownerIds.length === 0) return summary;

        const owners = await User.find({ telegramId: { $in: ownerIds } })
            .select('telegramId referredBy isBot username').lean();
        const players = new Map(owners.map(u => [u.telegramId, u]));

        const referrerIds = [...new Set(owners.filter(u => !isRobot(u.telegramId, u) && u.referredBy).map(u => u.referredBy))];
        if (referrerIds.length === 0) return summary;
        const agents = await User.find({ telegramId: { $in: referrerIds }, isAgent: true, isBot: { $ne: true } })
            .select('telegramId').lean();
        const agentIds = new Set(agents.map(a => a.telegramId));

        for (const p of computeRoundCommissions(game.cards, game.stakePerCard, players, agentIds)) {
            try {
                await AgentEarnings.create({ ...p, gameId });
            } catch (err) {
                if (err && err.code === 11000) { summary.skipped++; continue; } // already paid for this round
                summary.failed++;
                console.error(`[Agent] Earnings insert failed (agent ${p.agentId}, player ${p.playerId}, game ${gameId}):`, err.message);
                continue;
            }
            try {
                const res = await User.updateOne({ telegramId: p.agentId }, { $inc: { agentBalance: p.commissionAmount } });
                if (res.matchedCount === 0) throw new Error('agent user not found');
                summary.paid++;
                summary.total = round2(summary.total + p.commissionAmount);
            } catch (err) {
                // Row recorded but balance not credited — needs a manual
                // adjustment. Logged loudly with everything needed to fix it.
                summary.failed++;
                console.error(`[Agent] CREDIT FAILED after earnings insert — agent ${p.agentId} owed ${p.commissionAmount} for game ${gameId} (player ${p.playerId}):`, err.message);
            }
        }
        if (summary.paid > 0) console.log(`[Agent] Game ${gameId}: paid ${summary.paid} commission(s), ${summary.total} total`);
    } catch (err) {
        console.error(`[Agent] payRoundCommissions(${gameId}) failed:`, err.message);
    }
    return summary;
}

/**
 * Agent withdrawal request — the money leaves agentBalance immediately and
 * a pending Withdrawal {source: 'agent'} is queued for the admin.
 * @returns {Promise<{success: boolean, error?: string, withdrawal?, agentBalance?: number}>}
 *   error codes: INVALID_AMOUNT, BELOW_MINIMUM, INVALID_ACCOUNT, NOT_AGENT, INSUFFICIENT, FAILED
 */
async function requestAgentWithdrawal({ telegramId, amount, accountDetail, username }) {
    telegramId = String(telegramId);
    amount = Number(amount);
    if (!Number.isFinite(amount) || amount <= 0) return { success: false, error: 'INVALID_AMOUNT' };
    amount = round2(amount);
    if (amount < AGENT_MIN_WITHDRAWAL) return { success: false, error: 'BELOW_MINIMUM' };
    accountDetail = String(accountDetail || '').replace(/[\s-]/g, '');
    if (!TELEBIRR_PHONE_RE.test(accountDetail)) return { success: false, error: 'INVALID_ACCOUNT' };

    const user = await User.findOneAndUpdate(
        { telegramId, isAgent: true, agentBalance: { $gte: amount - BALANCE_EPSILON } },
        { $inc: { agentBalance: -amount } },
        { returnDocument: 'after' }
    );
    if (!user) {
        const exists = await User.exists({ telegramId, isAgent: true });
        return { success: false, error: exists ? 'INSUFFICIENT' : 'NOT_AGENT' };
    }

    try {
        const withdrawal = await Withdrawal.create({
            telegramId,
            username: username || user.username,
            amount,
            method: AGENT_WITHDRAWAL_METHOD,
            accountDetail,
            source: 'agent',
            status: 'pending'
        });
        return { success: true, withdrawal, agentBalance: round2(user.agentBalance) };
    } catch (err) {
        console.error(`[Agent] Withdrawal record failed for ${telegramId}, refunding ${amount}:`, err.message);
        await User.updateOne({ telegramId }, { $inc: { agentBalance: amount } }).catch(e =>
            console.error(`[Agent] REFUND FAILED — agent ${telegramId} is owed ${amount}:`, e.message)
        );
        return { success: false, error: 'FAILED' };
    }
}

const RESOLVED_STATUS = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' };

/**
 * Admin (or agent) decision on a pending agent withdrawal. The status flips
 * from 'pending' atomically first, so two clicks can never both act.
 *   approve: no money moves (deducted at request time)
 *   reject / cancel: the amount goes back to agentBalance
 * @param {object} [opts] - { comment, telegramId } (telegramId restricts to that agent's own request)
 * @returns {Promise<{success: boolean, error?: string, withdrawal?, agentBalance?: number}>}
 */
async function resolveAgentWithdrawal(withdrawalId, action, opts = {}) {
    const status = RESOLVED_STATUS[action];
    if (!status) return { success: false, error: 'INVALID_ACTION' };

    const filter = { _id: withdrawalId, source: 'agent', status: 'pending' };
    if (opts.telegramId) filter.telegramId = String(opts.telegramId);

    const withdrawal = await Withdrawal.findOneAndUpdate(
        filter,
        { $set: { status, adminComment: opts.comment, processedAt: new Date() } },
        { returnDocument: 'after' }
    );
    if (!withdrawal) return { success: false, error: 'NOT_PENDING' };

    if (status === 'approved') {
        const user = await User.findOne({ telegramId: withdrawal.telegramId }).select('agentBalance').lean();
        return { success: true, withdrawal, agentBalance: round2(user?.agentBalance || 0) };
    }

    try {
        const user = await User.findOneAndUpdate(
            { telegramId: withdrawal.telegramId },
            { $inc: { agentBalance: withdrawal.amount } },
            { returnDocument: 'after' }
        );
        if (!user) throw new Error('agent user not found');
        return { success: true, withdrawal, agentBalance: round2(user.agentBalance) };
    } catch (err) {
        // Put the request back so it can be retried instead of losing the money
        await Withdrawal.updateOne(
            { _id: withdrawal._id, status },
            { $set: { status: 'pending' }, $unset: { adminComment: 1, processedAt: 1 } }
        ).catch(() => {});
        console.error(`[Agent] Refund for withdrawal ${withdrawal._id} failed, reverted to pending:`, err.message);
        return { success: false, error: 'REFUND_FAILED' };
    }
}

/**
 * Admin +/- adjustment of an agent wallet. A deduction only applies if it
 * leaves the balance at or above zero.
 * @returns {Promise<{success: boolean, error?: string, user?}>} error: INVALID_AMOUNT, NOT_FOUND, INSUFFICIENT
 */
async function adjustAgentBalance(telegramId, delta) {
    telegramId = String(telegramId);
    delta = Number(delta);
    if (!Number.isFinite(delta) || round2(delta) === 0) return { success: false, error: 'INVALID_AMOUNT' };
    delta = round2(delta);

    const filter = { telegramId, isBot: { $ne: true } };
    if (delta < 0) filter.agentBalance = { $gte: -delta - BALANCE_EPSILON };

    const user = await User.findOneAndUpdate(filter, { $inc: { agentBalance: delta } }, { returnDocument: 'after' });
    if (!user) {
        const exists = await User.exists({ telegramId, isBot: { $ne: true } });
        return { success: false, error: exists ? 'INSUFFICIENT' : 'NOT_FOUND' };
    }
    return { success: true, user };
}

// Smallest amount an agent can move into their game wallet
const AGENT_MIN_TO_GAME = 1;

/**
 * Agent moves commission into their own game wallet, as real (withdrawable)
 * money they can play with. One atomic update of the same User document
 * takes it from agentBalance and adds it to balance, so it can't half-happen
 * or be spent twice. Not a deposit: totalDeposited is unchanged.
 * @returns {Promise<{success: boolean, error?: string, agentBalance?: number, balance?: number}>}
 */
async function moveAgentToGameWallet(telegramId, amount) {
    telegramId = String(telegramId);
    amount = Number(amount);
    if (!Number.isFinite(amount) || amount <= 0) return { success: false, error: 'INVALID_AMOUNT' };
    amount = round2(amount);
    if (amount < AGENT_MIN_TO_GAME) return { success: false, error: 'BELOW_MINIMUM' };

    const user = await User.findOneAndUpdate(
        { telegramId, isAgent: true, isBot: { $ne: true }, agentBalance: { $gte: amount - BALANCE_EPSILON } },
        { $inc: { agentBalance: -amount, balance: amount } },
        { returnDocument: 'after' }
    );
    if (!user) {
        const exists = await User.exists({ telegramId, isAgent: true });
        return { success: false, error: exists ? 'INSUFFICIENT' : 'NOT_AGENT' };
    }
    console.log(`[Agent] ${telegramId} moved ${amount} birr from the agent wallet to the game wallet`);
    return { success: true, amount, agentBalance: round2(user.agentBalance), balance: round2(user.balance) };
}

/** Opt a registered (non-robot) player into the program. */
async function becomeAgent(telegramId) {
    return User.findOneAndUpdate(
        { telegramId: String(telegramId), isBot: { $ne: true } },
        { $set: { isAgent: true } },
        { returnDocument: 'after' }
    );
}

/** Remove agent status. The balance is kept and stays withdrawable by admin adjustment. */
async function revokeAgent(telegramId) {
    return User.findOneAndUpdate(
        { telegramId: String(telegramId), isAgent: true },
        { $set: { isAgent: false } },
        { returnDocument: 'after' }
    );
}

async function lifetimeCommission(agentId) {
    const [agg] = await AgentEarnings.aggregate([
        { $match: { agentId: String(agentId) } },
        { $group: { _id: null, total: { $sum: '$commissionAmount' } } }
    ]);
    return round2(agg ? agg.total : 0);
}

/** @returns {Promise<null | {telegramId, isAgent, agentBalance, inviteeCount, lifetimeCommission}>} */
async function getAgentStats(telegramId) {
    telegramId = String(telegramId);
    const user = await User.findOne({ telegramId }).select('telegramId isAgent agentBalance').lean();
    if (!user) return null;
    const [inviteeCount, lifetime] = await Promise.all([
        User.countDocuments({ referredBy: telegramId, isBot: { $ne: true } }),
        lifetimeCommission(telegramId)
    ]);
    return {
        telegramId,
        isAgent: !!user.isAgent,
        agentBalance: round2(user.agentBalance || 0),
        inviteeCount,
        lifetimeCommission: lifetime
    };
}

/** Admin list: current agents, plus revoked ones still holding a balance. */
async function listAgents() {
    const agents = await User.find({ $or: [{ isAgent: true }, { agentBalance: { $gt: 0 } }] })
        .select('telegramId username phoneNumber isAgent agentBalance')
        .sort({ agentBalance: -1 })
        .lean();
    const ids = agents.map(a => a.telegramId);
    const [invitees, earnings] = await Promise.all([
        User.aggregate([
            { $match: { referredBy: { $in: ids }, isBot: { $ne: true } } },
            { $group: { _id: '$referredBy', count: { $sum: 1 } } }
        ]),
        AgentEarnings.aggregate([
            { $match: { agentId: { $in: ids } } },
            { $group: { _id: '$agentId', total: { $sum: '$commissionAmount' } } }
        ])
    ]);
    const inviteeMap = new Map(invitees.map(r => [r._id, r.count]));
    const earningsMap = new Map(earnings.map(r => [r._id, r.total]));
    return agents.map(a => ({
        telegramId: a.telegramId,
        username: a.username,
        phoneNumber: a.phoneNumber,
        isAgent: !!a.isAgent,
        agentBalance: round2(a.agentBalance || 0),
        inviteeCount: inviteeMap.get(a.telegramId) || 0,
        lifetimeCommission: round2(earningsMap.get(a.telegramId) || 0)
    }));
}

/** Sum of agent commission per game, for the profit report. */
async function commissionByGame(gameIds) {
    const rows = await AgentEarnings.aggregate([
        { $match: { gameId: { $in: gameIds } } },
        { $group: { _id: '$gameId', total: { $sum: '$commissionAmount' } } }
    ]);
    return new Map(rows.map(r => [String(r._id), round2(r.total)]));
}

/** Total agent commission, optionally only rows created since `since`. */
async function totalCommission(since) {
    const match = since ? { createdAt: { $gte: since } } : {};
    const [agg] = await AgentEarnings.aggregate([
        { $match: match },
        { $group: { _id: null, total: { $sum: '$commissionAmount' } } }
    ]);
    return round2(agg ? agg.total : 0);
}

module.exports = {
    COMMISSION_TEXT,
    agentCommissionPerCard,
    AGENT_MIN_WITHDRAWAL,
    AGENT_WITHDRAWAL_METHOD,
    TELEBIRR_PHONE_RE,
    computeRoundCommissions,
    payRoundCommissions,
    requestAgentWithdrawal,
    resolveAgentWithdrawal,
    adjustAgentBalance,
    moveAgentToGameWallet,
    AGENT_MIN_TO_GAME,
    becomeAgent,
    revokeAgent,
    getAgentStats,
    listAgents,
    commissionByGame,
    totalCommission
};
