// Robot card selection: robots take random free cards, spread over the whole
// countdown. They must never go for past winners or rush in when it opens.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const Game = require('../models/Game');
const { STAKES } = require('../game/rooms');
const { BotManager, BUY_IN_MIN_MS, pickFreeCardIds } = require('../services/botManager');

// A waiting round; records the cards each robot goes for
function room(stake, { bought = [], held = [] } = {}) {
    const engine = {
        currentGameId: 'g1', state: 'COUNTDOWN', stake,
        softLocks: new Map(held.map(id => [id, { userId: 'player', timeout: null }]))
    };
    const manager = new BotManager({}, {});
    manager.scheduleStateEmit = () => {};
    const picks = [];
    manager.purchaseBotCards = async (_s, _e, _g, _b, _c, _set, _game, cardIds) => { picks.push(...cardIds); return true; };
    const game = { status: 'waiting', stakePerCard: stake, cardSalt: 0, cards: bought.map(cardId => ({ cardId, ownerId: 'u1' })) };
    const buy = () => manager.buyCardsForBot(stake, engine, 'g1', 'bot_a', {}, new Set(), 1);
    return { buy, picks, game };
}

async function withGame(game, fn) {
    const saved = { findById: Game.findById, find: Game.find };
    Game.findById = async () => game;
    Game.find = () => { throw new Error('robots must not read past rounds to choose a card'); };
    try { await fn(); } finally { Object.assign(Game, saved); }
}

test('every room: robots choose without reading past winners, and no card is favoured', async () => {
    for (const stake of STAKES) {
        const r = room(stake);
        await withGame(r.game, async () => { for (let i = 0; i < 5000; i++) await r.buy(); });
        assert.equal(r.picks.length, 5000);
        const counts = new Map();
        for (const id of r.picks) counts.set(id, (counts.get(id) || 0) + 1);
        // 500 cards, 10 picks each on average
        assert.ok(counts.size > 490, `${stake} birr: ${counts.size} different cards`);
        assert.ok(Math.max(...counts.values()) < 40, `${stake} birr: most picked ${Math.max(...counts.values())}x`);
    }
});

test('every room: a robot never takes a bought or held card, and any other card is open to it', async () => {
    const all = Array.from({ length: 500 }, (_, i) => String(i + 1));
    for (const stake of STAKES) {
        // Card 42 is the only one left. Robots don't know or care whether it won before.
        const others = all.filter(id => id !== '42');
        const r = room(stake, { bought: others.slice(0, 250), held: others.slice(250) });
        await withGame(r.game, async () => { await r.buy(); });
        assert.deepEqual(r.picks, ['42']);

        const full = room(stake, { bought: all });
        await withGame(full.game, async () => { assert.equal(await full.buy(), false); });
        assert.deepEqual(full.picks, []);
    }
});

test('robots do not rush in: nobody buys in the first 2 seconds, and buys spread over the countdown', () => {
    const manager = new BotManager({}, {});
    const bots = Array.from({ length: 5000 }, (_, i) => ({ telegramId: `bot_${i}` }));
    const delays = [...manager.buyInDelays(bots).values()];
    assert.equal(BUY_IN_MIN_MS, 2000);
    assert.equal(delays.length, 5000);
    assert.ok(delays.every(d => d >= 2000 && d < 38_000));
    // Evenly spread, 3 of 36 seconds hold about 8% of the robots (it was 50-75%)
    assert.ok(delays.filter(d => d < 5000).length < 5000 * 0.12);
});

test('a free-card pick is distinct, valid, and empty when the room is full', () => {
    const picked = pickFreeCardIds(500, 4, ['250']);
    assert.equal(new Set(picked).size, 4);
    assert.ok(picked.every(id => Number(id) >= 1 && Number(id) <= 500 && id !== '250'));
    assert.deepEqual(pickFreeCardIds(3, 2, ['1', '2', '3']), []);
});
