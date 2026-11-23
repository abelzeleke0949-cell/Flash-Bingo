// Round history trimming tests. Run with: npm test
// No database: the Mongoose calls are replaced with stubs that record what
// was asked.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const Game = require('../models/Game');
const { stripOldRoundCards, KEEP_ROUNDS_WITH_CARDS } = require('../services/roundHistory');
const { GameEngine } = require('../game/engine');

let s;
beforeEach(() => {
    s = { find: null, sort: null, limit: null, count: null, update: null };
    Game.find = (filter) => {
        s.find = filter;
        const q = {
            sort: (v) => { s.sort = v; return q; },
            limit: (n) => { s.limit = n; return q; },
            select: () => q,
            lean: async () => Array.from({ length: Math.min(s.limit, 3) }, (_, i) => ({ _id: `new${i}` }))
        };
        return q;
    };
    Game.countDocuments = async (filter) => { s.count = filter; return 7; };
    Game.updateMany = async (filter, update) => { s.update = { filter, update }; return { modifiedCount: 7 }; };
});

test('each room keeps its newest 100 rounds with cards', () => {
    assert.equal(KEEP_ROUNDS_WITH_CARDS, 100);
});

test('only finished rounds of that room, outside its newest ones, lose their cards', async () => {
    const result = await stripOldRoundCards(10);
    assert.deepEqual(result, { stake: 10, rounds: 7 });
    assert.deepEqual(s.find, { stakePerCard: 10, status: 'finished' });
    assert.deepEqual(s.sort, { startTime: -1, _id: -1 });
    assert.equal(s.limit, 100);
    assert.deepEqual(s.update.filter, {
        stakePerCard: 10,
        status: 'finished',
        _id: { $nin: ['new0', 'new1', 'new2'] },
        'cards.0': { $exists: true }
    });
    // only the card lists go — stake, winners and called numbers stay
    assert.deepEqual(s.update.update, { $set: { cards: [] } });
});

test('a preview only counts, it changes nothing', async () => {
    const result = await stripOldRoundCards(30, { keep: 50, dryRun: true });
    assert.deepEqual(result, { stake: 30, rounds: 7 });
    assert.equal(s.limit, 50);
    assert.equal(s.count.stakePerCard, 30);
    assert.equal(s.update, null);
});

test('a failed trim after a round never breaks the game', async () => {
    Game.find = () => { throw new Error('db down'); };
    const engine = Object.create(GameEngine.prototype);
    engine.stake = 10;
    const errors = [];
    const original = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try {
        assert.doesNotThrow(() => engine.trimRoundHistory());
        await new Promise(r => setTimeout(r, 5));
    } finally {
        console.error = original;
    }
    assert.match(errors[0], /trim failed: db down/);
});
