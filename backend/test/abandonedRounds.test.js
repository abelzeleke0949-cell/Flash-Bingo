// Rounds a restart left 'active'/'settling' are never resumed: they are closed
// and their real players refunded once; robot cards and rounds with winners
// are left alone, and a round of the running server is never touched.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Game = require('../models/Game');
const walletService = require('../services/walletService');

const idAt = (date) => mongoose.Types.ObjectId.createFromTime(Math.floor(date.getTime() / 1000));
const HOUR = 3600 * 1000;

function setup(rounds, { failFor = [] } = {}) {
    const real = { find: Game.find, fou: Game.findOneAndUpdate, add: walletService.addBalance, bonus: walletService.addBonusBalance };
    const calls = { find: null, credits: [] };
    Game.find = (filter) => {
        calls.find = filter;
        const matches = rounds.filter(r =>
            filter.stakePerCard.$in.includes(r.stakePerCard) &&
            filter.status.$in.includes(r.status) &&
            r._id.toString() < filter._id.$lt.toString() &&
            (!filter._id.$gte || r._id.toString() >= filter._id.$gte.toString()));
        const q = { select: () => q, lean: async () => matches.map(r => ({ ...r, cards: [...r.cards] })) };
        return q;
    };
    Game.findOneAndUpdate = (filter, update) => ({
        lean: async () => {
            const r = rounds.find(x => x._id.equals(filter._id));
            if (!r || !filter.status.$in.includes(r.status) || r.winners.length) return null;
            const before = { ...r, cards: [...r.cards] };
            Object.assign(r, update.$set);
            return before;
        }
    });
    walletService.addBalance = async (id, amount) => {
        if (failFor.includes(id)) return { success: false, error: 'User not found' };
        calls.credits.push(['real', id, amount]); return { success: true };
    };
    walletService.addBonusBalance = async (id, amount) => { calls.credits.push(['bonus', id, amount]); return { success: true }; };
    delete require.cache[require.resolve('../services/roomRetirement')];
    const svc = require('../services/roomRetirement');
    const restore = () => {
        Game.find = real.find; Game.findOneAndUpdate = real.fou;
        walletService.addBalance = real.add; walletService.addBonusBalance = real.bonus;
    };
    return { svc, calls, restore };
}

const started = new Date();
const before = (h) => idAt(new Date(started.getTime() - h * HOUR));

test('abandoned rounds are refunded once — real players only, real and bonus apart', async () => {
    const rounds = [
        { _id: before(2), stakePerCard: 10, status: 'active', winners: [],
          cards: [{ ownerId: 'p1', realFraction: 1 }, { ownerId: 'p1', realFraction: 0.5 }, { ownerId: 'bot_a', realFraction: 0 }] },
        { _id: before(3), stakePerCard: 30, status: 'active', winners: [], cards: [{ ownerId: 'bot_b', realFraction: 0 }] },
        { _id: before(1), stakePerCard: 5, status: 'settling', winners: [{ userId: 'p9' }], cards: [{ ownerId: 'p9', realFraction: 1 }] }
    ];
    const { svc, calls, restore } = setup(rounds);
    try {
        const r = await svc.refundAbandonedRounds({ createdBefore: started, log: () => {} });
        assert.deepEqual(calls.credits.sort(), [['bonus', 'p1', 5], ['real', 'p1', 15]]);
        assert.equal(r.rounds, 2);                 // the 10 and the robots-only 30 birr round
        assert.equal(r.refunded, 20);
        assert.equal(r.players, 1);
        assert.equal(r.skippedWithWinners.length, 1);
        assert.equal(rounds[0].status, 'finished');
        assert.equal(rounds[0].totalStake, 0);
        assert.equal(rounds[2].status, 'settling'); // with a winner: left for a manual check

        // Running again refunds nothing
        calls.credits.length = 0;
        await svc.refundAbandonedRounds({ createdBefore: started, log: () => {} });
        assert.deepEqual(calls.credits, []);
    } finally { restore(); }
});

test('a round of the running server (created after it started) is never touched', async () => {
    const rounds = [{ _id: idAt(new Date(started.getTime() + 5000)), stakePerCard: 10, status: 'active', winners: [], cards: [{ ownerId: 'p1', realFraction: 1 }] }];
    const { svc, calls, restore } = setup(rounds);
    try {
        const r = await svc.refundAbandonedRounds({ createdBefore: started, log: () => {} });
        assert.equal(r.rounds, 0);
        assert.deepEqual(calls.credits, []);
        assert.equal(rounds[0].status, 'active');
    } finally { restore(); }
});

test('createdAfter limits startup to recent rounds; older ones wait for the script', async () => {
    const rounds = [
        { _id: before(2), stakePerCard: 10, status: 'active', winners: [], cards: [{ ownerId: 'p1', realFraction: 1 }] },
        { _id: before(24 * 30), stakePerCard: 10, status: 'active', winners: [], cards: [{ ownerId: 'p2', realFraction: 1 }] }
    ];
    const { svc, calls, restore } = setup(rounds);
    try {
        await svc.refundAbandonedRounds({ createdBefore: started, createdAfter: new Date(started.getTime() - 24 * HOUR), log: () => {} });
        assert.deepEqual(calls.credits, [['real', 'p1', 10]]);
        assert.equal(rounds[1].status, 'active');
    } finally { restore(); }
});

test('dry run changes nothing but reports per player', async () => {
    const rounds = [{ _id: before(2), stakePerCard: 10, status: 'active', winners: [],
        cards: [{ ownerId: 'p1', realFraction: 1 }, { ownerId: 'p1', realFraction: 1 }, { ownerId: 'p2', realFraction: 1 }] }];
    const { svc, calls, restore } = setup(rounds);
    try {
        const r = await svc.refundAbandonedRounds({ createdBefore: started, dryRun: true, log: () => {} });
        assert.deepEqual(calls.credits, []);
        assert.equal(rounds[0].status, 'active');
        assert.equal(r.refunded, 30);
        assert.deepEqual(r.details[0].byOwner, { p1: 20, p2: 10 });
    } finally { restore(); }
});

test('a refund to a missing account is not counted as paid', async () => {
    const rounds = [{ _id: before(2), stakePerCard: 10, status: 'active', winners: [],
        cards: [{ ownerId: 'gone', realFraction: 1 }, { ownerId: 'p1', realFraction: 1 }] }];
    const { svc, restore } = setup(rounds, { failFor: ['gone'] });
    const errors = [];
    const realError = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try {
        const r = await svc.refundAbandonedRounds({ createdBefore: started, log: () => {} });
        assert.equal(r.refunded, 10);
        assert.ok(errors.some(e => e.includes('gone') && e.includes('FAILED')));
    } finally { console.error = realError; restore(); }
});
