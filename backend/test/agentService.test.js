// Agent revenue-share tests. Run with: npm test
//
// No database: the Mongoose model methods the services call are swapped for a
// small in-memory store that honours the same conditional filters ($gte, $ne,
// $in) and the AgentEarnings unique index. That checks the services' logic
// (insert-then-credit, conditional deducts, refund paths); it does not
// re-test MongoDB's own atomicity.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const Game = require('../models/Game');
const Withdrawal = require('../models/Withdrawal');
const AgentEarnings = require('../models/AgentEarnings');
const agentService = require('../services/agentService');
const walletService = require('../services/walletService');

// ---------- in-memory store ----------
let users, games, withdrawals, earnings, nextId;

const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

function matchValue(value, cond) {
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
        return Object.entries(cond).every(([op, arg]) => {
            switch (op) {
                case '$gte': return value >= arg;
                case '$gt': return value > arg;
                case '$ne': return String(value) !== String(arg);
                case '$in': return arg.map(String).includes(String(value));
                case '$exists': return (value !== undefined) === arg;
                default: throw new Error(`unsupported operator ${op}`);
            }
        });
    }
    return String(value) === String(cond);
}

function matches(doc, filter) {
    return Object.entries(filter).every(([key, cond]) => {
        if (key === '$or') return cond.some(f => matches(doc, f));
        return matchValue(doc[key], cond);
    });
}

function applyUpdate(doc, update) {
    for (const [k, v] of Object.entries(update.$inc || {})) doc[k] = (doc[k] || 0) + v;
    for (const [k, v] of Object.entries(update.$set || {})) doc[k] = v;
    for (const k of Object.keys(update.$unset || {})) delete doc[k];
}

// Query result that supports .select().sort().lean() chains and await
function query(result) {
    const q = {
        select: () => q,
        sort: () => q,
        lean: () => Promise.resolve(clone(result)),
        then: (res, rej) => Promise.resolve(clone(result)).then(res, rej)
    };
    return q;
}

function fakeModel(Model, getRows, { uniqueKey } = {}) {
    Model.find = (filter = {}) => query(getRows().filter(d => matches(d, filter)));
    Model.findOne = (filter = {}) => query(getRows().find(d => matches(d, filter)) || null);
    Model.findById = (id) => query(getRows().find(d => String(d._id) === String(id)) || null);
    Model.exists = async (filter) => (getRows().find(d => matches(d, filter)) ? { _id: 1 } : null);
    Model.countDocuments = async (filter = {}) => getRows().filter(d => matches(d, filter)).length;
    Model.findOneAndUpdate = async (filter, update) => {
        const doc = getRows().find(d => matches(d, filter));
        if (!doc) return null;
        applyUpdate(doc, update);
        return clone(doc);
    };
    Model.updateOne = async (filter, update) => {
        const doc = getRows().find(d => matches(d, filter));
        if (doc) applyUpdate(doc, update);
        return { matchedCount: doc ? 1 : 0 };
    };
    Model.create = async (data) => {
        if (Model.failNextCreate) {
            Model.failNextCreate = false;
            throw new Error('simulated write failure');
        }
        if (uniqueKey) {
            const key = uniqueKey.map(k => String(data[k])).join('|');
            if (getRows().some(d => uniqueKey.map(k => String(d[k])).join('|') === key)) {
                throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
            }
        }
        const doc = { _id: `id${nextId++}`, ...clone(data) };
        getRows().push(doc);
        return clone(doc);
    };
    Model.aggregate = async (pipeline) => {
        // Only the shape used by agentService: [$match, $group{_id, total|count}]
        const [{ $match }, { $group }] = pipeline;
        const groups = new Map();
        for (const d of getRows().filter(r => matches(r, $match))) {
            const id = $group._id === null ? null : d[$group._id.slice(1)];
            const g = groups.get(id) || { _id: id, total: 0, count: 0 };
            if ($group.total) g.total += d[$group.total.$sum.slice(1)];
            g.count++;
            groups.set(id, g);
        }
        return [...groups.values()];
    };
}

fakeModel(User, () => users);
fakeModel(Game, () => games);
fakeModel(Withdrawal, () => withdrawals);
fakeModel(AgentEarnings, () => earnings, { uniqueKey: ['agentId', 'playerId', 'gameId'] });

beforeEach(() => {
    nextId = 1;
    users = [
        { telegramId: 'agent1', isAgent: true, agentBalance: 0 },
        { telegramId: 'plainUser', isAgent: false, agentBalance: 0 },
        { telegramId: 'p1', referredBy: 'agent1', username: 'P1' },
        { telegramId: 'p2', referredBy: 'agent1', username: 'P2' },
        { telegramId: 'p3', referredBy: 'plainUser', username: 'P3' }, // inviter is not an agent
        { telegramId: 'p4', username: 'P4' },                          // not invited
        { telegramId: 'bot_x', referredBy: 'agent1', isBot: true }     // robot
    ];
    games = [];
    withdrawals = [];
    earnings = [];
});

const card = (ownerId) => ({ ownerId, ownerName: ownerId });
const agent = () => users.find(u => u.telegramId === 'agent1');

// ---------- commission math ----------
test('commission is 5% of cards × stake, rounded to 2 decimals', () => {
    const players = new Map(users.map(u => [u.telegramId, u]));
    const agents = new Set(['agent1']);

    const [three] = agentService.computeRoundCommissions([card('p1'), card('p1'), card('p1')], 10, players, agents);
    assert.equal(three.ticketCost, 30);
    assert.equal(three.commissionAmount, 1.5);

    const [one] = agentService.computeRoundCommissions([card('p1')], 30, players, agents);
    assert.equal(one.commissionAmount, 1.5);

    // 1 card × 7 birr × 5% = 0.35
    const [odd] = agentService.computeRoundCommissions([card('p2')], 7, players, agents);
    assert.equal(odd.commissionAmount, 0.35);
});

test('the 5 birr room pays agents 3%, every other room 5%', () => {
    const players = new Map(users.map(u => [u.telegramId, u]));
    const agents = new Set(['agent1']);
    const [five] = agentService.computeRoundCommissions([card('p1'), card('p1')], 5, players, agents);
    assert.equal(five.ticketCost, 10);
    assert.equal(five.commissionAmount, 0.3);   // 2 cards × 5 birr × 3%
    const [one] = agentService.computeRoundCommissions([card('p1')], 5, players, agents);
    assert.equal(one.commissionAmount, 0.15);
    for (const stake of [10, 30, 50, 100]) {
        assert.equal(agentService.agentCommissionRateFor(stake), 0.05);
    }
});

test('no commission for robots, non-agent inviters, uninvited players or self-referral', () => {
    users.push({ telegramId: 'agent1self', referredBy: 'agent1self', isAgent: true });
    const players = new Map(users.map(u => [u.telegramId, u]));
    const agents = new Set(['agent1', 'agent1self']);
    const cards = ['bot_x', 'p3', 'p4', 'agent1self', 'unknown'].map(card);
    assert.deepEqual(agentService.computeRoundCommissions(cards, 10, players, agents), []);
});

test('a bot_ account earns its agent nothing even without the isBot flag', () => {
    users.push({ telegramId: 'bot_unflagged', referredBy: 'agent1' });
    const players = new Map(users.map(u => [u.telegramId, u]));
    assert.deepEqual(agentService.computeRoundCommissions([card('bot_unflagged')], 10, players, new Set(['agent1'])), []);
});

// ---------- payout ----------
test('round payout credits each agent once per invited player', async () => {
    games.push({ _id: 'g1', status: 'active', stakePerCard: 10, cards: [card('p1'), card('p1'), card('p2'), card('p3'), card('bot_x')] });
    const summary = await agentService.payRoundCommissions('g1');

    assert.equal(summary.paid, 2);              // p1 and p2 only
    assert.equal(agent().agentBalance, 1.5);    // (2 + 1) cards × 10 × 5%
    assert.equal(earnings.length, 2);
    assert.equal(users.find(u => u.telegramId === 'plainUser').agentBalance, 0);
});

test('retrying a payout for the same round never pays twice', async () => {
    games.push({ _id: 'g1', status: 'active', stakePerCard: 10, cards: [card('p1')] });
    await agentService.payRoundCommissions('g1');
    const retry = await agentService.payRoundCommissions('g1');
    await Promise.all([agentService.payRoundCommissions('g1'), agentService.payRoundCommissions('g1')]);

    assert.equal(retry.paid, 0);
    assert.equal(retry.skipped, 1);
    assert.equal(agent().agentBalance, 0.5);
    assert.equal(earnings.length, 1);
});

test('rounds that never started pay nothing', async () => {
    games.push({ _id: 'g1', status: 'waiting', stakePerCard: 10, cards: [card('p1')] });
    await agentService.payRoundCommissions('g1');
    assert.equal(agent().agentBalance, 0);
});

test('a revoked agent earns nothing', async () => {
    agent().isAgent = false;
    games.push({ _id: 'g1', status: 'active', stakePerCard: 10, cards: [card('p1')] });
    await agentService.payRoundCommissions('g1');
    assert.equal(agent().agentBalance, 0);
});

// ---------- withdrawals ----------
test('withdrawal deducts at request; reject refunds exactly once', async () => {
    agent().agentBalance = 50;
    const req = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 20, accountDetail: '0912345678' });
    assert.equal(req.success, true);
    assert.equal(agent().agentBalance, 30);
    assert.equal(req.withdrawal.source, 'agent');
    assert.equal(req.withdrawal.status, 'pending');

    const first = await agentService.resolveAgentWithdrawal(req.withdrawal._id, 'reject');
    const second = await agentService.resolveAgentWithdrawal(req.withdrawal._id, 'reject');
    assert.equal(first.success, true);
    assert.equal(second.error, 'NOT_PENDING');
    assert.equal(agent().agentBalance, 50);
});

test('approve moves no money', async () => {
    agent().agentBalance = 50;
    const req = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 20, accountDetail: '0912345678' });
    const approved = await agentService.resolveAgentWithdrawal(req.withdrawal._id, 'approve');
    assert.equal(approved.success, true);
    assert.equal(agent().agentBalance, 30);
    assert.equal(withdrawals[0].status, 'approved');
    // approved requests can't be rejected afterwards
    assert.equal((await agentService.resolveAgentWithdrawal(req.withdrawal._id, 'reject')).error, 'NOT_PENDING');
    assert.equal(agent().agentBalance, 30);
});

test('an agent can only cancel their own request', async () => {
    agent().agentBalance = 50;
    const req = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 20, accountDetail: '0912345678' });
    const other = await agentService.resolveAgentWithdrawal(req.withdrawal._id, 'cancel', { telegramId: 'someoneElse' });
    assert.equal(other.error, 'NOT_PENDING');
    const own = await agentService.resolveAgentWithdrawal(req.withdrawal._id, 'cancel', { telegramId: 'agent1' });
    assert.equal(own.success, true);
    assert.equal(agent().agentBalance, 50);
});

test('withdrawal money goes back if the request record cannot be saved', async () => {
    agent().agentBalance = 50;
    Withdrawal.failNextCreate = true;
    const req = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 20, accountDetail: '0912345678' });
    assert.equal(req.success, false);
    assert.equal(agent().agentBalance, 50);
    assert.equal(withdrawals.length, 0);
});

test('withdrawal rules: minimum, phone number, agents only', async () => {
    agent().agentBalance = 50;
    const below = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 9.99, accountDetail: '0912345678' });
    assert.equal(below.error, 'BELOW_MINIMUM');
    const badPhone = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 10, accountDetail: '12345' });
    assert.equal(badPhone.error, 'INVALID_ACCOUNT');
    const notAgent = await agentService.requestAgentWithdrawal({ telegramId: 'plainUser', amount: 10, accountDetail: '0912345678' });
    assert.equal(notAgent.error, 'NOT_AGENT');
    assert.equal(agent().agentBalance, 50);
});

// ---------- never below zero ----------
test('agent balance can never go negative', async () => {
    agent().agentBalance = 15;
    const tooMuch = await agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 20, accountDetail: '0912345678' });
    assert.equal(tooMuch.error, 'INSUFFICIENT');

    // Two requests racing for the same 15 birr: only one can win
    const results = await Promise.all([
        agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 15, accountDetail: '0912345678' }),
        agentService.requestAgentWithdrawal({ telegramId: 'agent1', amount: 15, accountDetail: '0912345678' })
    ]);
    assert.equal(results.filter(r => r.success).length, 1);
    assert.equal(agent().agentBalance, 0);

    const deduct = await agentService.adjustAgentBalance('agent1', -1);
    assert.equal(deduct.error, 'INSUFFICIENT');
    assert.equal(agent().agentBalance, 0);
});

test('admin adjustment adds and subtracts', async () => {
    assert.equal((await agentService.adjustAgentBalance('agent1', 12.5)).success, true);
    assert.equal((await agentService.adjustAgentBalance('agent1', -2.5)).success, true);
    assert.equal(agent().agentBalance, 10);
    assert.equal((await agentService.adjustAgentBalance('agent1', 0)).error, 'INVALID_AMOUNT');
    assert.equal((await agentService.adjustAgentBalance('nobody', 5)).error, 'NOT_FOUND');
});

// ---------- stats ----------
test('stats count invitees and sum all earnings', async () => {
    agent().agentBalance = 3;
    for (let i = 0; i < 30; i++) {
        earnings.push({ agentId: 'agent1', playerId: 'p1', gameId: `g${i}`, commissionAmount: 0.5 });
    }
    const stats = await agentService.getAgentStats('agent1');
    assert.equal(stats.inviteeCount, 2); // p1 and p2 — the robot bot_x doesn't count
    assert.equal(stats.lifetimeCommission, 15);
    assert.equal(stats.agentBalance, 3);
});

// ---------- player withdrawals (existing flow, now atomic) ----------
test('player withdrawal: double reject or approve-after-cancel can only act once', async () => {
    users.push({ telegramId: 'player', balance: 0, frozenBalance: 100 });
    withdrawals.push({ _id: 'w1', telegramId: 'player', amount: 100, status: 'pending' });
    const player = () => users.find(u => u.telegramId === 'player');

    const [a, b] = await Promise.all([
        walletService.resolvePlayerWithdrawal('w1', 'reject'),
        walletService.resolvePlayerWithdrawal('w1', 'reject')
    ]);
    assert.equal([a, b].filter(r => r.success).length, 1);
    assert.equal(player().balance, 100);
    assert.equal(player().frozenBalance, 0);

    assert.equal((await walletService.resolvePlayerWithdrawal('w1', 'approve')).error, 'NOT_PENDING');
});

test('player withdrawal screens ignore agent requests', async () => {
    users.push({ telegramId: 'agent1', frozenBalance: 0 });
    withdrawals.push({ _id: 'w9', telegramId: 'agent1', amount: 20, status: 'pending', source: 'agent' });
    assert.equal((await walletService.resolvePlayerWithdrawal('w9', 'cancel', { telegramId: 'agent1' })).error, 'NOT_PENDING');
    assert.equal(withdrawals[0].status, 'pending');
});
