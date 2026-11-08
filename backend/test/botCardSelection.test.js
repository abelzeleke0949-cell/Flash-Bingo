// Robot card selection: robots read the room's recent calls and favour cards
// that carry the numbers everyone remembers, like sharp human players do.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { generateCard } = require('../game/engine');
const {
    BotManager,
    buildRecentNumberWeights,
    scoreCardNumbers,
    pickHumanLikeCardIds
} = require('../services/botManager');

test('recent rounds weigh more than older rounds', () => {
    const weights = buildRecentNumberWeights([
        { drawnNumbers: ['B1', 'B2'] },   // newest round
        { drawnNumbers: ['B2', 'B3'] }    // one round older
    ]);
    assert.equal(weights.get('B1'), 1);
    assert.equal(weights.get('B2'), 1 + 0.85);
    assert.equal(weights.get('B3'), 0.85);
});

test('missing or empty history is ignored', () => {
    assert.equal(buildRecentNumberWeights(null).size, 0);
    assert.equal(buildRecentNumberWeights([]).size, 0);
    assert.equal(buildRecentNumberWeights([{}, { drawnNumbers: [] }]).size, 0);
});

test('a card scores by the hot numbers it carries', () => {
    const weights = new Map([['B1', 2], ['I16', 1]]);
    assert.equal(scoreCardNumbers(['B1', 'I16', 'N31', 'FREE'], weights), 3);
    assert.equal(scoreCardNumbers(['B1', 'FREE'], new Map()), 0);
});

test('robots choose the card with the most recently called numbers', () => {
    const salt = 424242;
    // Card 250's own numbers are the room's hot numbers, so it must score highest.
    const target = generateCard('preview', 'preview', '250', salt).numbers
        .filter(n => n !== 'FREE');
    const weights = new Map(target.map(n => [n, 1]));

    // rng 0.5 means no jitter — the strongest card wins outright.
    const picked = pickHumanLikeCardIds(500, 1, [], salt, weights, () => 0.5);
    assert.equal(picked.length, 1);
    assert.equal(picked[0], '250');
});

test('already taken cards are never chosen', () => {
    const salt = 7;
    const target = generateCard('preview', 'preview', '250', salt).numbers
        .filter(n => n !== 'FREE');
    const weights = new Map(target.map(n => [n, 1]));

    const picked = pickHumanLikeCardIds(500, 3, ['250'], salt, weights, () => 0.5);
    assert.equal(picked.length, 3);
    assert.ok(!picked.includes('250'));
    assert.equal(new Set(picked).size, 3);
});

test('without draw history the pick is still a valid random selection', () => {
    const picked = pickHumanLikeCardIds(500, 4, [], 0, new Map(), () => 0.5);
    assert.equal(picked.length, 4);
    assert.equal(new Set(picked).size, 4);
    for (const id of picked) assert.ok(Number(id) >= 1 && Number(id) <= 500);
});

test('a full room leaves no card to pick', () => {
    const all = Array.from({ length: 500 }, (_, i) => String(i + 1));
    assert.deepEqual(pickHumanLikeCardIds(500, 2, all, 0, new Map()), []);
});

test('recent draws are read from finished rounds of this room, once per round', async () => {
    const Game = require('../models/Game');
    const original = Game.find;
    let calls = 0;
    let query;
    Game.find = (filter) => {
        calls++;
        query = filter;
        const q = {
            sort: () => q,
            limit: () => q,
            select: () => q,
            lean: async () => [
                { drawnNumbers: ['B1', 'B2'] },
                { drawnNumbers: ['B3'] }
            ]
        };
        return q;
    };
    try {
        const manager = new BotManager({}, {});
        const first = await manager.recentNumberWeights(10, 'g1');
        const second = await manager.recentNumberWeights(10, 'g1');
        assert.equal(calls, 1); // one query shared by every robot in the round
        assert.equal(query.status, 'finished');
        assert.equal(query.stakePerCard, 10);
        assert.equal(first.get('B1'), 1);
        assert.equal(second.get('B1'), 1);
    } finally {
        Game.find = original;
    }
});
