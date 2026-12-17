// Robot card selection: robots read the room's history and favour cards that
// carry its hot numbers / hot lines, and its winner cards, like sharp human
// players do.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { generateCard } = require('../game/engine');
const {
    BotManager,
    buildCardSelectionProfile,
    buildRecentNumberWeights,
    scoreCardNumbers,
    pickHumanLikeCardIds
} = require('../services/botManager');

const realNumbers = (cardId, salt) =>
    generateCard('preview', 'preview', String(cardId), salt).numbers.filter(n => n !== 'FREE');
const noJitter = () => 0.5;

test('recent rounds weigh more than older rounds', () => {
    // One-number rounds: no early-call spread, no winners — pure recency
    const heat = buildRecentNumberWeights([
        { drawnNumbers: ['B1'] },   // newest round
        { drawnNumbers: ['B1'] },
        { drawnNumbers: ['B3'] }    // oldest
    ]);
    assert.ok(heat.get('B1') > heat.get('B3'));
    assert.ok(Math.abs(heat.get('B3') / (heat.get('B1') / (1 + 0.85)) - 0.85 * 0.85) < 1e-9);
});

test('a number called early in a round weighs more than one called late', () => {
    const heat = buildRecentNumberWeights([{ drawnNumbers: ['B1', 'I16', 'N31', 'G46', 'O61'] }]);
    assert.ok(heat.get('B1') > heat.get('N31'));
    assert.ok(heat.get('N31') > heat.get('O61'));
    assert.equal(heat.get('O61'), 1);
    assert.equal(heat.get('B1'), 1.7);   // first call: 1 + EARLY_CALL_BONUS (0.7)
});

test('numbers on the winning card weigh more', () => {
    const salt = 99;
    const winnerNumbers = realNumbers(7, salt);
    const onCard = winnerNumbers[0];
    const offCard = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'].find(n => !winnerNumbers.includes(n));
    const profile = buildCardSelectionProfile([
        { drawnNumbers: [onCard, offCard], cardSalt: salt, winners: [{ cardId: '7' }] },
        { drawnNumbers: [offCard, onCard], cardSalt: salt, winners: [] }
    ]);
    // Both called once first and once last; only the winning-card one gets the bonus
    assert.ok(profile.heat.get(onCard) > profile.heat.get(offCard));
});

test('missing or empty history is ignored', () => {
    assert.equal(buildRecentNumberWeights(null).size, 0);
    assert.equal(buildRecentNumberWeights([]).size, 0);
    assert.equal(buildRecentNumberWeights([{}, { drawnNumbers: [] }]).size, 0);
});

test('winner cards are counted per deck shuffle, newest wins weigh most', () => {
    const profile = buildCardSelectionProfile([
        { drawnNumbers: ['B1'], cardSalt: 5, winners: [{ cardId: '10' }] },
        { drawnNumbers: ['B1'], cardSalt: 5, winners: [{ cardId: '20' }, { cardId: '10' }] },
        { drawnNumbers: ['B1'], cardSalt: 6, winners: [{ cardId: '30' }, { cardId: 'junk' }] }
    ]);
    const wins5 = profile.cardWinsBySalt.get(5);
    assert.ok(wins5.get('10') > wins5.get('20'));
    assert.equal(wins5.has('30'), false);
    assert.deepEqual([...profile.cardWinsBySalt.get(6).keys()], ['30']);
});

test('a card scores by the hot numbers it carries', () => {
    const heat = new Map([['B1', 2], ['I16', 1]]);
    const s = scoreCardNumbers(['B1', 'I16', 'N31', 'FREE'], heat);
    assert.equal(s.numbers, (1 + 0.5 + 0) / 3);
    assert.deepEqual(scoreCardNumbers(['B1', 'FREE'], new Map()), { numbers: 0, lines: 0 });
});

test('hot numbers packed into one line beat the same numbers scattered', () => {
    // 5 hot numbers: on card A they fill the top row, on card B one per row
    // and column (no shared line besides at most a diagonal)
    const hot = ['B1', 'I16', 'N31', 'G46', 'O61'];
    const heat = new Map(hot.map(n => [n, 1]));
    const filler = (i) => `X${i}`;
    const cardA = Array.from({ length: 25 }, (_, i) => (i < 5 ? hot[i] : i === 12 ? 'FREE' : filler(i)));
    const cardB = Array.from({ length: 25 }, (_, i) => (i === 12 ? 'FREE' : filler(i)));
    // positions (row, col): (0,1) (1,3) (2,0) (3,4) (4,2) — no two share a line
    [1, 8, 10, 19, 22].forEach((pos, k) => { cardB[pos] = hot[k]; });
    const a = scoreCardNumbers(cardA, heat);
    const b = scoreCardNumbers(cardB, heat);
    assert.equal(a.numbers, b.numbers);
    assert.ok(a.lines > b.lines);
});

test('robots choose the card with the most recently called numbers', () => {
    const salt = 424242;
    // Card 250's own numbers are the room's hot numbers, so it must score highest.
    const heat = new Map(realNumbers(250, salt).map(n => [n, 1]));
    const picked = pickHumanLikeCardIds(500, 1, [], salt, heat, noJitter);
    assert.deepEqual(picked, ['250']);
});

test('robots go for the room\'s top winner cards', () => {
    const salt = 31337;
    // Card 77 keeps winning, card 140 won once
    const games = (drawnNumbers) => Array.from({ length: 6 }, (_, i) => ({
        drawnNumbers,
        cardSalt: salt,
        winners: [{ cardId: i === 3 ? '140' : '77' }]
    }));
    // Winner history alone ranks the cards by how often they won
    const winnersOnly = buildCardSelectionProfile(games([]));
    assert.deepEqual(pickHumanLikeCardIds(500, 2, [], salt, winnersOnly, noJitter), ['77', '140']);

    // With hot numbers in play too, the repeat winner still comes first
    const profile = buildCardSelectionProfile(games(['B1', 'I16', 'N31', 'G46', 'O61', 'B7', 'O70']));
    assert.equal(pickHumanLikeCardIds(500, 1, [], salt, profile, noJitter)[0], '77');

    // Wins on another deck shuffle say nothing about this one's grids
    const other = pickHumanLikeCardIds(500, 1, [], salt + 1, winnersOnly, noJitter);
    assert.notEqual(other[0], '77');
});

test('already taken cards are never chosen', () => {
    const salt = 7;
    const heat = new Map(realNumbers(250, salt).map(n => [n, 1]));
    const picked = pickHumanLikeCardIds(500, 3, ['250'], salt, heat, noJitter);
    assert.equal(picked.length, 3);
    assert.ok(!picked.includes('250'));
    assert.equal(new Set(picked).size, 3);
});

test('without history the pick is still a valid random selection', () => {
    const picked = pickHumanLikeCardIds(500, 4, [], 0, buildCardSelectionProfile([]), noJitter);
    assert.equal(picked.length, 4);
    assert.equal(new Set(picked).size, 4);
    for (const id of picked) assert.ok(Number(id) >= 1 && Number(id) <= 500);
});

test('a full room leaves no card to pick', () => {
    const all = Array.from({ length: 500 }, (_, i) => String(i + 1));
    assert.deepEqual(pickHumanLikeCardIds(500, 2, all, 0, new Map()), []);
});

test('round history is read from finished rounds of this room, once per round', async () => {
    const Game = require('../models/Game');
    const original = Game.find;
    let calls = 0;
    let query;
    let selected;
    Game.find = (filter) => {
        calls++;
        query = filter;
        const q = {
            sort: () => q,
            limit: () => q,
            select: (fields) => { selected = fields; return q; },
            lean: async () => [
                { drawnNumbers: ['B1', 'B2'], cardSalt: 0, winners: [{ cardId: '12' }] },
                { drawnNumbers: ['B3'], cardSalt: 0, winners: [] }
            ]
        };
        return q;
    };
    try {
        const manager = new BotManager({}, {});
        const first = await manager.cardSelectionProfile(10, 'g1');
        const second = await manager.cardSelectionProfile(10, 'g1');
        assert.equal(calls, 1); // one query shared by every robot in the round
        assert.equal(first, second);
        assert.equal(query.status, 'finished');
        assert.equal(query.stakePerCard, 10);
        assert.match(selected, /winners\.cardId/);
        assert.ok(first.heat.get('B1') > 0);
        assert.ok(first.cardWinsBySalt.get(0).get('12') > 0);
        assert.equal((await manager.recentNumberWeights(10, 'g1')).get('B1'), first.heat.get('B1'));
    } finally {
        Game.find = original;
    }
});
