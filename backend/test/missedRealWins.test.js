// The admin dashboard's "⚠️ Won with robot, not paid" tab: which real players
// get recorded when a robot wins a round, in every room.
const test = require('node:test');
const assert = require('node:assert');

const Game = require('../models/Game');
const { GameEngine } = require('../game/engine');

const realBulkWrite = Game.bulkWrite;
const realUpdateOne = Game.updateOne;
const realFindById = Game.findById;
test.after(() => {
    Game.bulkWrite = realBulkWrite;
    Game.updateOne = realUpdateOne;
    Game.findById = realFindById;
});

function engineFor(stake) {
    const engine = Object.create(GameEngine.prototype);
    Object.assign(engine, {
        stake,
        currentGameId: 'g1',
        state: 'SETTLING',
        io: { to: () => ({ emit: () => {} }) }
    });
    return engine;
}

// A 5x5 card whose numbers are its row/column ('r0c0' ... ), FREE in the middle
const CARD = Array.from({ length: 25 }, (_, i) => (i === 12 ? 'FREE' : `r${Math.floor(i / 5)}c${i % 5}`));
const row = (r) => CARD.slice(r * 5, r * 5 + 5).filter(n => n !== 'FREE');
const card = (cardId, ownerId) => ({ cardId, ownerId, ownerName: `Name ${ownerId}`, numbers: CARD });

function captureBulkWrite() {
    const writes = [];
    Game.bulkWrite = async (ops) => { writes.push(...ops); return {}; };
    return writes;
}

test('a robot win records every real player whose card was also complete, in every room', async () => {
    for (const stake of [5, 10, 30]) {
        const writes = captureBulkWrite();
        // 30 birr needs 2 lines; rows 0 and 1 are called
        const drawnNumbers = stake === 30 ? [...row(0), ...row(1)] : row(0);
        const game = {
            _id: 'g1',
            drawnNumbers,
            winners: [{ userId: 'bot_1', cardId: '1' }],
            cards: [card('1', 'bot_1'), card('2', 'human_a'), card('3', 'bot_2')]
        };
        const recorded = await engineFor(stake).recordMissedRealWins(game);
        assert.equal(recorded, 1, `${stake} birr`);
        assert.equal(writes.length, 1);
        const entry = writes[0].updateOne.update.$push.blockedPlayers;
        assert.equal(entry.userId, 'human_a');
        assert.equal(entry.cardId, '2');
        assert.equal(entry.name, 'Name human_a');
        assert.equal(entry.reason, 'late');
        // Never twice for the same card (e.g. already recorded by the win guard)
        assert.deepEqual(writes[0].updateOne.filter, { _id: 'g1', 'blockedPlayers.cardId': { $ne: '2' } });
    }
});

test('30 birr: a real card with only 1 line is not a missed win (2 lines needed)', async () => {
    const writes = captureBulkWrite();
    const game = {
        _id: 'g1', drawnNumbers: row(0),
        winners: [{ userId: 'bot_1', cardId: '1' }],
        cards: [card('2', 'human_a')]
    };
    assert.equal(await engineFor(30).recordMissedRealWins(game), 0);
    assert.equal(writes.length, 0);
});

test('incomplete real cards, robot cards and paid winners are not recorded', async () => {
    const writes = captureBulkWrite();
    const game = {
        _id: 'g1', drawnNumbers: row(0).slice(0, 3),   // nobody is complete...
        winners: [{ userId: 'bot_1', cardId: '1' }],
        cards: [card('2', 'human_a')]
    };
    assert.equal(await engineFor(10).recordMissedRealWins(game), 0);

    // ...a real winner (5 birr shared win) is paid, so not "not paid"
    const shared = {
        _id: 'g1', drawnNumbers: row(0),
        winners: [{ userId: 'bot_1', cardId: '1' }, { userId: 'human_a', cardId: '2' }],
        cards: [card('1', 'bot_1'), card('2', 'human_a'), card('4', 'human_a'), card('3', 'bot_2')]
    };
    assert.equal(await engineFor(5).recordMissedRealWins(shared), 0);
    assert.equal(writes.length, 0);
});

test('a round a real player won alone records nothing', async () => {
    const writes = captureBulkWrite();
    const game = {
        _id: 'g1', drawnNumbers: row(0),
        winners: [{ userId: 'human_a', cardId: '2' }],
        cards: [card('2', 'human_a'), card('5', 'human_b')]
    };
    assert.equal(await engineFor(10).recordMissedRealWins(game), 0);
    assert.equal(writes.length, 0);
});

test('a player blocked by the win guard is recorded once per card, marked as blocked (in a room outside SHARED_WIN_STAKES)', async () => {
    const updates = [];
    Game.updateOne = async (filter, update) => { updates.push({ filter, update }); return {}; };
    const game = {
        status: 'settling',
        drawnNumbers: row(0),
        winners: [{ userId: 'bot_1', cardId: '1' }],
        cards: [{ ...card('2', 'human_a'), markedNumbers: ['FREE', ...row(0)] }]
    };
    Game.findById = async () => game;
    const engine = engineFor(20);   // every real room shares wins today; 20 birr is outside the set
    engine.fullCheckWin = () => true;
    for (let tap = 0; tap < 2; tap++) {
        const result = await engine.claimBingoCorrect('g1', '2', 'human_a');
        assert.equal(result.success, false);
    }
    await new Promise(r => setImmediate(r));
    assert.equal(updates.length, 2);
    for (const { filter, update } of updates) {
        // Second tap matches nothing in the database: the card is already there
        assert.deepEqual(filter, { _id: 'g1', 'blockedPlayers.cardId': { $ne: '2' } });
        assert.equal(update.$push.blockedPlayers.reason, 'blocked');
        assert.equal(update.$push.blockedPlayers.userId, 'human_a');
    }
});
