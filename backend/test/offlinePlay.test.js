// A real player's bought cards keep playing while their phone is offline
// (battery dead, data off, airplane mode): the server marks and claims for them.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const Game = require('../models/Game');
const { GameEngine } = require('../game/engine');
const { PlayerPresence, OfflinePlay, OFFLINE_AFTER_MS, SETTLING_OFFLINE_AFTER_MS, SETTLING_PASSES_MS } = require('../services/offlinePlay');

const real = { findById: Game.findById, bulkWrite: Game.bulkWrite, findOneAndUpdate: Game.findOneAndUpdate };
test.after(() => Object.assign(Game, real));

const quiet = { log: () => {}, error: () => {} };

// A 5x5 card whose numbers are its row/column, FREE in the middle
const CARD = Array.from({ length: 25 }, (_, i) => (i === 12 ? 'FREE' : `r${Math.floor(i / 5)}c${i % 5}`));
const row = (r) => CARD.slice(r * 5, r * 5 + 5).filter(n => n !== 'FREE');

function clock(start = 1_000_000) {
    const c = { t: start, now: () => c.t };
    return c;
}

function fakeEngine(stake = 10) {
    const engine = Object.create(GameEngine.prototype);
    EventEmitter.call(engine);
    Object.assign(engine, { stake, currentGameId: 'g1', claims: [] });
    engine.claimBingoCorrect = async (gameId, cardId, userId) => {
        engine.claims.push({ gameId, cardId, userId });
        return { success: true, message: 'BINGO!' };
    };
    return engine;
}

// A round in the database; bulkWrite applies the marks to it
function fakeRound(cards, drawnNumbers, status = 'active') {
    const game = { _id: 'g1', status, drawnNumbers, cards };
    Game.findById = async () => game;
    Game.bulkWrite = async (ops) => {
        for (const { updateOne } of ops) {
            const [{ 'c.cardId': cardId, 'c.ownerId': ownerId }] = updateOne.arrayFilters;
            const card = game.cards.find(c => c.cardId === cardId && c.ownerId === ownerId);
            for (const n of updateOne.update.$addToSet['cards.$[c].markedNumbers'].$each) {
                if (!card.markedNumbers.includes(n)) card.markedNumbers.push(n);
            }
        }
    };
    return game;
}
const card = (cardId, ownerId, marked = ['FREE']) => ({ cardId, ownerId, numbers: CARD, markedNumbers: [...marked] });

// ---------- who counts as offline ----------
test('a player is online while connected and sending the "I\'m here" signal', () => {
    const c = clock();
    const p = new PlayerPresence(c.now);
    assert.equal(p.isOnline('u1'), false, 'never connected');
    p.connected('u1', 's1');
    assert.equal(p.isOnline('u1'), true);
    c.t += OFFLINE_AFTER_MS - 1000;
    p.seen('u1');
    c.t += OFFLINE_AFTER_MS - 1000;
    assert.equal(p.isOnline('u1'), true, 'signals keep the player online');
});

test('battery dead / data off / airplane mode: the signal stops and the player is offline within 6 seconds, before the server even notices the dropped connection', () => {
    const c = clock();
    const p = new PlayerPresence(c.now);
    p.connected('u1', 's1');
    c.t += OFFLINE_AFTER_MS + 1;   // the connection still looks open
    assert.equal(p.isOnline('u1'), false);
});

test('a closed connection is offline at once; a second device keeps the player online', () => {
    const p = new PlayerPresence(clock().now);
    p.connected('u1', 's1');
    p.connected('u1', 's2');
    p.disconnected('u1', 's1');
    assert.equal(p.isOnline('u1'), true);
    p.disconnected('u1', 's2');
    assert.equal(p.isOnline('u1'), false);
});

// ---------- marking and claiming ----------
test('an offline player\'s cards get every called number marked, including numbers called before they went offline', async () => {
    const game = fakeRound([card('7', 'human')], ['r0c0', 'r0c1', 'x99']);
    const play = new OfflinePlay(new PlayerPresence(clock().now), quiet);
    const result = await play.playRound(fakeEngine(), 'g1');
    assert.equal(result.marked, 2);
    assert.deepEqual(game.cards[0].markedNumbers.sort(), ['FREE', 'r0c0', 'r0c1'].sort());
});

test('an offline player\'s complete card is claimed for them (in every room)', async () => {
    for (const stake of [5, 10, 30]) {
        const drawn = stake === 30 ? [...row(0), ...row(1)] : row(0);   // 30 birr: 2 lines
        const game = fakeRound([card('7', 'human'), card('8', 'human2')], drawn);
        game.cards[1].numbers = CARD.map(n => (n === 'FREE' ? n : `${n}x`));   // incomplete
        const engine = fakeEngine(stake);
        const result = await new OfflinePlay(new PlayerPresence(clock().now), quiet).playRound(engine, 'g1');
        assert.deepEqual(engine.claims, [{ gameId: 'g1', cardId: '7', userId: 'human' }], `${stake} birr`);
        assert.equal(result.claims[0].success, true);
        // The claim is judged on saved marks: they are saved before the claim
        for (const n of drawn) assert.ok(game.cards[0].markedNumbers.includes(n));
    }
});

test('30 birr: one line is not enough, no claim', async () => {
    fakeRound([card('7', 'human')], row(0));
    const engine = fakeEngine(30);
    await new OfflinePlay(new PlayerPresence(clock().now), quiet).playRound(engine, 'g1');
    assert.equal(engine.claims.length, 0);
});

test('online players and robots are left alone — they play their own cards', async () => {
    const c = clock();
    const presence = new PlayerPresence(c.now);
    presence.connected('online', 's1');
    const game = fakeRound([card('7', 'online'), card('8', 'bot_1')], row(0));
    const engine = fakeEngine();
    const result = await new OfflinePlay(presence, quiet).playRound(engine, 'g1');
    assert.equal(result.marked, 0);
    assert.equal(engine.claims.length, 0);
    assert.deepEqual(game.cards[0].markedNumbers, ['FREE']);
});

test('a player is claimed for once per round, even with several complete cards or later calls', async () => {
    const game = fakeRound([card('7', 'human'), card('9', 'human')], row(0));
    const engine = fakeEngine();
    const play = new OfflinePlay(new PlayerPresence(clock().now), quiet);
    await play.playRound(engine, 'g1');
    game.drawnNumbers = [...row(0), 'r4c4'];
    await play.playRound(engine, 'g1');
    assert.equal(engine.claims.length, 1);
});

test('nothing happens before the round is played or after it is finished', async () => {
    for (const status of ['waiting', 'finished']) {
        fakeRound([card('7', 'human')], row(0), status);
        const engine = fakeEngine();
        const result = await new OfflinePlay(new PlayerPresence(clock().now), quiet).playRound(engine, 'g1');
        assert.equal(result.marked, 0, status);
        assert.equal(engine.claims.length, 0, status);
    }
});

test('each called number and an opened claim window trigger a pass; the round ending forgets it', async () => {
    fakeRound([card('7', 'human')], row(0));
    const engine = fakeEngine();
    const play = new OfflinePlay(new PlayerPresence(clock().now), quiet);
    play.attach(engine);
    engine.emit('numberCalled', { gameId: 'g1' });
    engine.emit('claimOpened', { gameId: 'g1' });   // lands during the first pass
    for (let i = 0; i < 20 && play.busy.size; i++) await new Promise(r => setImmediate(r));
    assert.equal(engine.claims.length, 1);
    engine.emit('gameEnded', { gameId: 'g1' });
    assert.equal(play.claimed.has('g1'), false);
});

test('while a BINGO is being settled, a phone that went quiet 3 seconds ago already counts as offline, so the player still shares the win', async () => {
    const c = clock();
    const presence = new PlayerPresence(c.now);
    presence.connected('human', 's1');
    c.t += SETTLING_OFFLINE_AFTER_MS + 100;          // quiet for 3 s: not offline yet during play
    const play = new OfflinePlay(presence, quiet);

    fakeRound([card('7', 'human')], row(0), 'active');
    const playing = fakeEngine();
    await play.playRound(playing, 'g1');
    assert.equal(playing.claims.length, 0, 'during play the 6 s rule applies');

    fakeRound([card('7', 'human')], row(0), 'settling');
    const settling = fakeEngine();
    await play.playRound(settling, 'g1');
    assert.equal(settling.claims.length, 1, 'while settling: claimed for them');
});

test('an opened claim window gets extra passes inside the 4 s hold, and they stop when the round ends', async () => {
    assert.ok(SETTLING_PASSES_MS.every(ms => ms < 4000), 'all inside the engine\'s hold');
    fakeRound([card('7', 'human')], row(0), 'settling');
    const engine = fakeEngine();
    const play = new OfflinePlay(new PlayerPresence(clock().now), quiet);
    play.attach(engine);
    engine.emit('claimOpened', { gameId: 'g1' });
    assert.equal(play.followUps.get(engine).length, SETTLING_PASSES_MS.length);
    engine.emit('gameEnded', { gameId: 'g1' });
    assert.equal(play.followUps.has(engine), false);
});

test('a BINGO for an offline player that fails on a database error is tried again on the next pass', async () => {
    fakeRound([card('7', 'human')], row(0));
    const engine = fakeEngine();
    let fail = true;
    engine.claimBingoCorrect = async (gameId, cardId, userId) => {
        if (fail) { fail = false; throw new Error('connection reset'); }
        engine.claims.push({ gameId, cardId, userId });
        return { success: true };
    };
    const play = new OfflinePlay(new PlayerPresence(clock().now), quiet);
    await play.playRound(engine, 'g1');
    assert.equal(engine.claims.length, 0);
    await play.playRound(engine, 'g1');
    assert.equal(engine.claims.length, 1);
});

test('with the real engine: an offline player\'s claim wins on the marks the server saved', async () => {
    const game = fakeRound([card('7', 'human')], row(0));
    const { GameEngine: Engine } = require('../game/engine');
    const engine = Object.create(Engine.prototype);
    EventEmitter.call(engine);
    Object.assign(engine, { stake: 10, currentGameId: 'g1', state: 'PLAYING', io: { to: () => ({ emit: () => {} }) } });
    engine.getWinningPatternIndexes = () => [];
    let pushed = null;
    Game.findOneAndUpdate = async (_f, update) => {
        pushed = update.$push.winners;
        game.winners = [pushed];
        return { winners: game.winners, cards: [] };
    };
    const play = new OfflinePlay(new PlayerPresence(clock().now), quiet);
    const result = await play.playRound(engine, 'g1');
    clearTimeout(engine.settleTimer);
    assert.equal(result.claims[0].success, true, result.claims[0].message);
    assert.equal(pushed.userId, 'human');
    assert.equal(pushed.cardId, '7');
});
