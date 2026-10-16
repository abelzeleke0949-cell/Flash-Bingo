// Card validation, card cooldown, atomic refund and robot play tests.
// Run with: npm test
//
// No database: the few Mongoose calls each test reaches are replaced with
// small stubs that record what was asked and return what MongoDB would. The
// per-player card limit in /api/buy-cards is enforced inside MongoDB ($expr)
// and is not covered here.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const Game = require('../models/Game');
const RoomState = require('../models/RoomState');
const CardLock = require('../models/CardLock');
const { GameEngine, normalizeCardId, scatteredCallOrder, CARD_COOLDOWN_ROUNDS } = require('../game/engine');
const { BotManager, pullRobotsFromWaitingRound } = require('../services/botManager');
const BotRoomConfig = require('../models/BotRoomConfig');

const query = (result) => {
    const q = { select: () => q, lean: () => Promise.resolve(result), then: (res, rej) => Promise.resolve(result).then(res, rej) };
    return q;
};

// An engine without its constructor's DB setup — just the fields the tested
// methods use.
function bareEngine(stake = 10) {
    const engine = Object.create(GameEngine.prototype);
    Object.assign(engine, {
        stake,
        state: 'COUNTDOWN',
        round: 0,
        lockedCards: new Set(),
        softLocks: new Map(),
        currentGameId: 'g1',
        io: { to: () => ({ emit: () => {} }) },
        getGameState: async () => ({})
    });
    return engine;
}

// ---------- card numbers ----------
test('only canonical card numbers 1-500 are accepted', () => {
    assert.equal(normalizeCardId(7), '7');
    assert.equal(normalizeCardId('7'), '7');
    assert.equal(normalizeCardId(500), '500');
    for (const bad of ['07', '7x', ' 7', '7.0', 7.5, 0, 501, '501', -1, null, undefined, '', {}, [7], '1e2']) {
        assert.equal(normalizeCardId(bad), null, `should reject ${JSON.stringify(bad)}`);
    }
});

test('reserving a card rejects bad numbers and locked cards', async () => {
    const engine = bareEngine();
    engine.lockedCards.add('42');
    assert.equal(await engine.reserveCard('07', 'u1'), false);
    assert.equal(await engine.reserveCard(undefined, 'u1'), false);
    assert.equal(await engine.reserveCard(42, 'u1'), false);
    assert.equal(await engine.reserveCard(7, 'u1'), true);
    assert.ok(engine.softLocks.has('7'));
    // "07" can't be used to grab the same card from someone else either
    assert.equal(await engine.reserveCard('07', 'u2'), false);
});

// ---------- cooldown ----------
let locks, roomRound;
beforeEach(() => {
    locks = [];
    roomRound = 0;
    CardLock.updateOne = async (filter, update) => {
        const existing = locks.find(l => l.stake === filter.stake && l.cardId === filter.cardId);
        if (existing) existing.unlockRound = update.$set.unlockRound;
        else locks.push({ ...filter, ...update.$set });
        return { matchedCount: existing ? 1 : 0 };
    };
    CardLock.find = (filter) => query(locks.filter(l => l.stake === filter.stake && l.unlockRound > filter.unlockRound.$gt));
    RoomState.findOne = () => query({ stake: 10, round: roomRound });
});

test(`a winning card is locked for the next ${CARD_COOLDOWN_ROUNDS} rounds, then unlocks`, async () => {
    const engine = bareEngine();
    engine.round = 10; // the card wins in round 10
    await engine.lockWinningCards([{ cardId: '42' }, { cardId: '42' }, { cardId: '7' }]);
    assert.equal(locks.length, 2);
    assert.ok(engine.lockedCards.has('42'));

    // Countdown for round 11 (counter still at 10) through round 10 + cooldown: locked
    for (let counter = 10; counter < 10 + CARD_COOLDOWN_ROUNDS; counter++) {
        roomRound = counter;
        await engine.loadCardLocks();
        assert.ok(engine.lockedCards.has('42'), `locked while counter is ${counter}`);
    }
    // Countdown for the round after that: free again
    roomRound = 10 + CARD_COOLDOWN_ROUNDS;
    await engine.loadCardLocks();
    assert.equal(engine.lockedCards.has('42'), false);
});

test('a card that wins again during its cooldown restarts the cooldown', async () => {
    const engine = bareEngine();
    engine.round = 10;
    await engine.lockWinningCards([{ cardId: '42' }]);
    engine.round = 30;
    await engine.lockWinningCards([{ cardId: '42' }]);
    assert.equal(locks[0].unlockRound, 30 + CARD_COOLDOWN_ROUNDS);
});

// ---------- refund ----------
test('cancel-refund removes only this player\'s cards, atomically', async () => {
    const engine = bareEngine();
    engine.releaseAllCards = async () => {};
    const gameDoc = {
        status: 'waiting',
        stakePerCard: 10,
        cards: [{ ownerId: 'me', cardId: '1' }, { ownerId: 'bot_a', cardId: '2' }]
    };
    let update;
    Game.findById = async () => gameDoc;
    Game.findOneAndUpdate = async (filter, upd) => {
        assert.equal(filter.status, 'waiting');
        update = upd;
        // Meanwhile this player bought a second card — the pull removes both
        return { ...gameDoc, cards: [...gameDoc.cards, { ownerId: 'me', cardId: '3' }] };
    };
    let extraInc = 0;
    Game.updateOne = async (_f, upd) => { extraInc = upd.$inc.totalStake; };
    // addBalance (walletService) credits through User.findOneAndUpdate
    const User = require('../models/User');
    User.countDocuments = async () => 0;
    let credited = 0;
    User.findOneAndUpdate = async (_f, upd) => { credited = upd.$inc.balance; return { balance: credited }; };

    const result = await engine.cancelAndRefund('g1', 'me', 10);
    assert.equal(result.success, true);
    assert.deepEqual(update.$pull, { cards: { ownerId: 'me' } });
    assert.equal(update.$inc.totalStake, -10);
    assert.equal(extraInc, -10);            // the second card taken out of the pot too
    assert.equal(result.refundAmount, 20);  // and refunded
    assert.equal(credited, 20);
});

test('cancel-refund does nothing once the round has started', async () => {
    const engine = bareEngine();
    Game.findById = async () => ({ status: 'active', stakePerCard: 10, cards: [{ ownerId: 'me', cardId: '1' }] });
    Game.findOneAndUpdate = async () => null; // status is no longer 'waiting'
    const User = require('../models/User');
    User.countDocuments = async () => 0;
    const result = await engine.cancelAndRefund('g1', 'me', 10);
    assert.equal(result.success, false);
});

// ---------- robots ----------
function robotSetup(status) {
    const card = {
        cardId: '5',
        ownerId: 'bot_1',
        numbers: ['B1', 'I16', 'N31', 'G46', 'O61', ...Array(20).fill('X')],
        markedNumbers: ['FREE'],
        extraLinesRequired: 0
    };
    const game = { status, drawnNumbers: ['B1', 'I16', 'N31'], cards: [card] };
    let update, arrayFilters;
    Game.findById = async () => game;
    Game.findOneAndUpdate = async (_f, upd, opts) => {
        update = upd;
        arrayFilters = opts.arrayFilters;
        return { cards: [{ ...card, markedNumbers: ['FREE', ...upd.$addToSet['cards.$[c].markedNumbers'].$each] }] };
    };
    const engine = { currentGameId: 'g1', fullCheckWin: () => false };
    return { engine, get update() { return update; }, get arrayFilters() { return arrayFilters; } };
}

test('a robot marks every called number on its card, catching up on missed ones', async () => {
    const s = robotSetup('active');
    await new BotManager({}, {}).markAndMaybeClaim(s.engine, 'g1', 'bot_1', '5');
    assert.deepEqual(s.update.$addToSet['cards.$[c].markedNumbers'].$each, ['B1', 'I16', 'N31']);
    assert.deepEqual(s.arrayFilters, [{ 'c.ownerId': 'bot_1', 'c.cardId': '5' }]);
});

test('a robot keeps marking while the round is settling, like humans can', async () => {
    const s = robotSetup('settling');
    await new BotManager({}, {}).markAndMaybeClaim(s.engine, 'g1', 'bot_1', '5');
    assert.ok(s.update, 'robot should still mark during settling');
});

test('a robot stops once the round is finished', async () => {
    const s = robotSetup('finished');
    await new BotManager({}, {}).markAndMaybeClaim(s.engine, 'g1', 'bot_1', '5');
    assert.equal(s.update, undefined);
});

// ---------- draw ----------
test('every round calls all 75 numbers once, never the same letter twice in a row', () => {
    for (let round = 0; round < 500; round++) {
        const order = scatteredCallOrder();
        assert.equal(order.length, 75);
        assert.equal(new Set(order).size, 75);
        for (let i = 1; i < order.length; i++) {
            assert.notEqual(order[i][0], order[i - 1][0]);
        }
    }
});

// ---------- cooldown cards are held by robots ----------
function holdSetup(lockedIds, inGame = []) {
    const engine = bareEngine();
    lockedIds.forEach(id => engine.lockedCards.add(id));
    let emitted = 0;
    engine.io = { to: () => ({ emit: () => { emitted++; } }) };
    Game.findById = () => query({ cards: inGame.map(cardId => ({ cardId })) });
    const manager = new BotManager({}, {});
    const bought = [];
    return { engine, manager, bought, emitted: () => emitted };
}

test('each cooldown card is bought by one robot, which then skips the normal buy-in', async () => {
    const s = holdSetup(['42', '7']);
    s.manager.buyCardsForBot = async (_stake, _e, _g, botId, _c, _s, _multi, forced) => {
        s.bought.push([botId, forced]);
        return true;
    };
    const left = await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(),
        [{ telegramId: 'bot_a' }, { telegramId: 'bot_b' }, { telegramId: 'bot_c' }]);
    assert.deepEqual(s.bought, [['bot_a', ['42']], ['bot_b', ['7']]]);
    assert.deepEqual(left.map(b => b.telegramId), ['bot_c']);
    assert.ok(s.engine.lockedCards.has('42') && s.engine.lockedCards.has('7'));
});

test('a cooldown card no robot could buy is unlocked for the round', async () => {
    const s = holdSetup(['42']);
    s.manager.buyCardsForBot = async () => false;
    const left = await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    assert.equal(s.engine.lockedCards.has('42'), false);
    assert.equal(left.length, 1);       // that robot still joins normally
    assert.ok(s.emitted() > 0);         // players see the card as free again
});

test('with no robots available a cooldown card is unlocked, not shown as taken', async () => {
    const s = holdSetup(['42']);
    s.manager.buyCardsForBot = async () => { throw new Error('should not be called'); };
    await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), []);
    assert.equal(s.engine.lockedCards.has('42'), false);
});

test('a cooldown card already held this round is not bought twice', async () => {
    const s = holdSetup(['42'], ['42']);
    s.manager.buyCardsForBot = async () => { throw new Error('should not be called'); };
    const left = await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    assert.equal(left.length, 1);
    assert.ok(s.engine.lockedCards.has('42'));
});

test('cooldown cards are reported as ordinary taken cards', async () => {
    const engine = bareEngine();
    delete engine.getGameState; // use the real one
    engine.lockedCards.add('42');
    engine.softLocks.set('9', { userId: 'u1' });
    const origFindById = Game.findById;
    Game.findById = () => ({ lean: async () => ({ _id: 'g1', status: 'waiting', totalStake: 30, stakePerCard: 10, drawnNumbers: [], cards: [{ cardId: '3', ownerId: 'u2' }] }) });
    const state = await GameEngine.prototype.getGameState.call(engine);
    Game.findById = origFindById;
    assert.deepEqual(state.takenCards.sort((a, b) => a - b), [3, 9, 42]);
    assert.equal('lockedCards' in state, false);
});

// ---------- robots switched off ----------
test('a queued robot purchase is dropped once robots are switched off or set to 0', async () => {
    for (const config of [null, { enabled: false, botCount: 5 }, { enabled: true, botCount: 0 }]) {
        BotRoomConfig.findOne = () => query(config);
        let touchedGame = false;
        Game.findById = async () => { touchedGame = true; return null; };
        const engine = bareEngine();
        const bought = await new BotManager({}, {}).buyCardsForBot(10, engine, 'g1', 'bot_a', {}, new Set());
        assert.equal(bought, false);
        assert.equal(touchedGame, false, `no purchase attempt for config ${JSON.stringify(config)}`);
    }
});

test('switching robots off takes every robot out of the waiting round', async () => {
    const engine = bareEngine();
    const removed = [];
    engine.removeBotCard = async (id) => { removed.push(id); };
    Game.findById = () => query({ status: 'waiting', cards: [
        { ownerId: 'bot_a' }, { ownerId: 'bot_a' }, { ownerId: 'human1' }, { ownerId: 'bot_b' }
    ] });
    assert.equal(await pullRobotsFromWaitingRound(engine), 2);
    assert.deepEqual(removed, ['bot_a', 'bot_b']);
});

test('a round already being played keeps its robots', async () => {
    const engine = bareEngine();
    engine.state = 'PLAYING';
    engine.removeBotCard = async () => { throw new Error('should not remove'); };
    assert.equal(await pullRobotsFromWaitingRound(engine), 0);
});

test('a robot taken out of a round gets its stake back', async () => {
    const engine = bareEngine();
    Game.findById = async () => ({ stakePerCard: 10, cards: [{ ownerId: 'bot_a' }, { ownerId: 'bot_a' }, { ownerId: 'h' }] });
    let pulled;
    Game.findOneAndUpdate = async (_f, upd) => { pulled = upd; return { cards: [{ ownerId: 'bot_a' }, { ownerId: 'bot_a' }, { ownerId: 'h' }] }; };
    const User = require('../models/User');
    let refunded = 0;
    User.findOneAndUpdate = async (_f, upd) => { refunded = upd.$inc.balance; return { balance: refunded }; };
    await engine.removeBotCard('bot_a');
    assert.equal(pulled.$inc.totalStake, -20);
    assert.equal(refunded, 20);
});
