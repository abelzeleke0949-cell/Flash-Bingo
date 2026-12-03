// Remembered deposit senders (services/depositLinks.js) and the agent wallet
// -> game wallet transfer (agentService.moveAgentToGameWallet).
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const DepositLink = require('../models/DepositLink');
const User = require('../models/User');
const depositLinks = require('../services/depositLinks');
const agentService = require('../services/agentService');

const TELEBIRR = 'Dear Customer, You have received ETB 150.00 from Abebe  Kebede (2519****5678) on 03/12/2026 10:15:22. Your transaction number is DCL4ABC123. Thank you for using telebirr';
const TELEBIRR_AM = 'ውድ ደንበኛ 150.00 ብር ከ አበበ ከበደ (09****5678) ተቀብለዋል። የሂሳብ እንቅስቃሴ ቁጥርዎ DCL4ABC999 ነው። ቴሌብር';
const CBE = 'Dear Light, your account 1**8588 has been credited. You have received ETB 20.00 from account 1**1038 (Mulu Tesfaye) to your account 1**8588. https://apps.cbe.com.et/FT26337ABCDE';

test('the sender is read from Telebirr (English and Amharic) and CBE messages', () => {
    assert.deepEqual(depositLinks.parseDepositSource(TELEBIRR), { provider: 'telebirr', last4: '5678', name: 'abebe kebede' });
    assert.deepEqual(depositLinks.parseDepositSource(TELEBIRR_AM), { provider: 'telebirr', last4: '5678', name: 'አበበ ከበደ' });
    assert.deepEqual(depositLinks.parseDepositSource(CBE), { provider: 'cbe', last4: '1038', name: 'mulu tesfaye' });
    // No name or digits: can't be remembered
    assert.equal(depositLinks.parseDepositSource('You have received ETB 10.00. telebirr'), null);
    assert.equal(depositLinks.parseDepositSource(''), null);
});

test('a claimed sender is remembered; the same name + digits finds it, a different name does not', async () => {
    const store = new Map();
    const real = { fou: DepositLink.findOneAndUpdate, findOne: DepositLink.findOne };
    DepositLink.findOneAndUpdate = (filter, update) => ({
        lean: async () => {
            const doc = { ...(store.get(filter.key) || {}), key: filter.key, ...update.$set };
            store.set(filter.key, doc);
            return doc;
        }
    });
    DepositLink.findOne = (filter) => ({ lean: async () => store.get(filter.key) || null });
    try {
        const link = await depositLinks.rememberLink(TELEBIRR, '777');
        assert.equal(link.telegramId, '777');
        assert.equal(link.senderName, 'abebe kebede');

        // Same sender, new deposit (extra spaces / capitals don't matter)
        const again = TELEBIRR.replace('Abebe  Kebede', 'ABEBE KEBEDE').replace('150.00', '300.00').replace('DCL4ABC123', 'DCL4XYZ789');
        assert.equal((await depositLinks.findLink(again)).telegramId, '777');

        // Same last 4 digits, different person: not linked
        assert.equal(await depositLinks.findLink(TELEBIRR.replace('Abebe  Kebede', 'Sara Haile')), null);
        // Same name, different number: not linked
        assert.equal(await depositLinks.findLink(TELEBIRR.replace('5678', '9999')), null);

        // Claiming the sender for someone else moves the link
        await depositLinks.rememberLink(TELEBIRR, '888');
        assert.equal((await depositLinks.findLink(TELEBIRR)).telegramId, '888');
        assert.equal(store.size, 1);
    } finally {
        DepositLink.findOneAndUpdate = real.fou;
        DepositLink.findOne = real.findOne;
    }
});

test('agent money moves to the game wallet in one step, as real money, never more than the agent has', async () => {
    const users = new Map([['ag', { telegramId: 'ag', isAgent: true, agentBalance: 120.5, balance: 10, bonusBalance: 4, totalDeposited: 0 }]]);
    const real = { fou: User.findOneAndUpdate, exists: User.exists };
    User.findOneAndUpdate = async (filter, update) => {
        const u = users.get(filter.telegramId);
        if (!u || !u.isAgent || u.agentBalance < filter.agentBalance.$gte) return null;
        for (const [k, v] of Object.entries(update.$inc)) u[k] += v;
        return { ...u };
    };
    User.exists = async (filter) => users.has(filter.telegramId) && users.get(filter.telegramId).isAgent;
    try {
        const r = await agentService.moveAgentToGameWallet('ag', 100);
        assert.deepEqual(r, { success: true, amount: 100, agentBalance: 20.5, balance: 110 });
        const u = users.get('ag');
        assert.equal(u.bonusBalance, 4);        // real money: bonus part unchanged, so it's withdrawable
        assert.equal(u.totalDeposited, 0);      // not counted as a deposit

        assert.equal((await agentService.moveAgentToGameWallet('ag', 50)).error, 'INSUFFICIENT');
        assert.equal(users.get('ag').balance, 110);  // nothing moved
        assert.equal((await agentService.moveAgentToGameWallet('ag', 0)).error, 'INVALID_AMOUNT');
        assert.equal((await agentService.moveAgentToGameWallet('ag', 'abc')).error, 'INVALID_AMOUNT');
        assert.equal((await agentService.moveAgentToGameWallet('nobody', 5)).error, 'NOT_AGENT');

        // The rest, to the cent
        assert.equal((await agentService.moveAgentToGameWallet('ag', 20.5)).agentBalance, 0);
    } finally {
        User.findOneAndUpdate = real.fou;
        User.exists = real.exists;
    }
});
