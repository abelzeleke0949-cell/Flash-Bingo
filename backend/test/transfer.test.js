// Player-to-player transfer tests. Run with: npm test
//
// No database: User and Transfer are replaced with a small in-memory store
// that applies the same filters and $inc updates transferBalance sends.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const Transfer = require('../models/Transfer');
const { transferBalance, TRANSFER_MIN, TRANSFER_MAX } = require('../services/walletService');

let users, transfers, failCredit;

// The subset of the Mongo filter transferBalance uses
function matches(u, filter) {
    for (const [key, cond] of Object.entries(filter)) {
        const value = u[key];
        if (cond && typeof cond === 'object') {
            if ('$ne' in cond && value === cond.$ne) return false;
            if ('$gte' in cond && !((value || 0) >= cond.$gte)) return false;
        } else if (value !== cond) {
            return false;
        }
    }
    return true;
}

beforeEach(() => {
    users = new Map();
    transfers = [];
    failCredit = false;
    User.findOne = async (filter) => [...users.values()].find(u => matches(u, filter)) || null;
    User.findOneAndUpdate = async (filter, update) => {
        if (failCredit && filter.isBot) return null; // only the receiver credit filters on isBot
        const u = [...users.values()].find(x => matches(x, filter));
        if (!u) return null;
        for (const [k, v] of Object.entries(update.$inc)) u[k] = (u[k] || 0) + v;
        return { ...u };
    };
    Transfer.create = async (doc) => { const t = { _id: `t${transfers.length + 1}`, status: 'pending', ...doc }; transfers.push(t); return t; };
    Transfer.updateOne = async (filter, update) => { Object.assign(transfers.find(t => t._id === filter._id), update.$set); };
});

const addUser = (telegramId, fields) => users.set(telegramId, { telegramId, username: telegramId, balance: 0, bonusBalance: 0, bonusPlayRemaining: 0, ...fields });

test('a transfer moves the money from the sender to the receiver', async () => {
    addUser('a', { balance: 100 });
    addUser('b', { balance: 5 });
    const result = await transferBalance('a', 'b', 40);
    assert.equal(result.success, true);
    assert.equal(users.get('a').balance, 60);
    assert.equal(users.get('b').balance, 45);
    assert.equal(transfers[0].status, 'completed');
    assert.equal(transfers[0].bonusAmount, 0);
});

test('real money goes first, and the bonus part stays bonus for the receiver', async () => {
    addUser('a', { balance: 50, bonusBalance: 30 }); // 20 real, 30 bonus
    addUser('b', { balance: 0 });
    const result = await transferBalance('a', 'b', 35);
    assert.equal(result.success, true);
    assert.equal(users.get('a').bonusBalance, 15);
    assert.equal(users.get('b').balance, 35);
    assert.equal(users.get('b').bonusBalance, 15); // 35 sent = 20 real + 15 bonus
    assert.equal(transfers[0].bonusAmount, 15);
});

test("the sender's bonus play requirement moves with the money", async () => {
    addUser('a', { balance: 200, bonusPlayRemaining: 30 });
    addUser('b', {});
    await transferBalance('a', 'b', 100);
    assert.equal(users.get('a').bonusPlayRemaining, 0);
    assert.equal(users.get('b').bonusPlayRemaining, 30);

    addUser('c', { balance: 200, bonusPlayRemaining: 80 });
    await transferBalance('c', 'b', 50); // only as much as was sent moves
    assert.equal(users.get('c').bonusPlayRemaining, 30);
    assert.equal(users.get('b').bonusPlayRemaining, 80);
});

test('amounts outside the limits, to yourself, or above the balance are refused', async () => {
    addUser('a', { balance: 100 });
    addUser('b', {});
    for (const bad of [TRANSFER_MIN - 1, TRANSFER_MAX + 1, 10.5, 0]) {
        assert.equal((await transferBalance('a', 'b', bad)).error, 'INVALID_AMOUNT');
    }
    assert.equal((await transferBalance('a', 'a', 20)).error, 'SAME_USER');
    assert.equal((await transferBalance('a', 'b', 101)).error, 'INSUFFICIENT_BALANCE');
    assert.equal(users.get('a').balance, 100);
    assert.equal(transfers.length, 0);
});

test('robots can neither send nor receive', async () => {
    addUser('a', { balance: 100 });
    addUser('bot_x', { balance: 100, isBot: true });
    assert.equal((await transferBalance('a', 'bot_x', 20)).error, 'NOT_FOUND');
    assert.equal((await transferBalance('bot_x', 'a', 20)).error, 'NOT_FOUND');
    assert.equal(users.get('a').balance, 100);
});

test('a balance spent between the check and the debit fails the transfer cleanly', async () => {
    addUser('a', { balance: 100 });
    addUser('b', {});
    const realFindOne = User.findOne;
    // The read sees 100, but a card purchase has already spent it
    User.findOne = async (filter) => {
        const u = await realFindOne(filter);
        if (u && u.telegramId === 'a') { const snapshot = { ...u }; u.balance = 10; return snapshot; }
        return u;
    };
    const result = await transferBalance('a', 'b', 50);
    assert.equal(result.error, 'INSUFFICIENT_BALANCE');
    assert.equal(users.get('a').balance, 10);
    assert.equal(users.get('b').balance, 0);
    assert.equal(transfers[0].status, 'failed');
});

test('if the receiver cannot be credited, the sender gets everything back', async () => {
    addUser('a', { balance: 100, bonusBalance: 90, bonusPlayRemaining: 20 });
    addUser('b', {});
    failCredit = true;
    const result = await transferBalance('a', 'b', 50);
    assert.equal(result.error, 'CREDIT_FAILED');
    assert.deepEqual(
        { balance: users.get('a').balance, bonusBalance: users.get('a').bonusBalance, bonusPlayRemaining: users.get('a').bonusPlayRemaining },
        { balance: 100, bonusBalance: 90, bonusPlayRemaining: 20 }
    );
    assert.equal(transfers[0].status, 'refunded');
});
