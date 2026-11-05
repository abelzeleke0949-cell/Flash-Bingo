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
const { GameEngine, normalizeCardId, scatteredCallOrder, CARD_COOLDOWN_ROUNDS, REPEAT_WINS_TO_LOCK } = require('../game/engine');
const { BotManager } = require('../services/botManager');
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
        revealedLocks: new Set(),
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
    assert.ok(engine.revealedLocks.has('42')); // the locked card now shows as taken
    // "07" can't be used to grab the same card from someone else either
    assert.equal(await engine.reserveCard('07', 'u2'), false);
});

// ---------- cooldown ----------
let locks, roomRound;
beforeEach(() => {
    locks = [];
    roomRound = 0;
    const find = (filter) => locks.find(l => l.stake === filter.stake && l.cardId === filter.cardId);
    CardLock.findOne = (filter) => query(find(filter) ? { ...find(filter) } : null);
    CardLock.updateOne = async (filter, update) => {
        const existing = find(filter);
        if (existing) Object.assign(existing, update.$set);
        else locks.push({ ...filter, winRounds: [], unlockRound: 0, ...update.$set });
        return { matchedCount: existing ? 1 : 0 };
    };
    CardLock.find = (filter) => query(locks.filter(l => l.stake === filter.stake && l.unlockRound > filter.unlockRound.$gt));
    RoomState.findOne = () => query({ stake: 10, round: roomRound });
});

// Card wins in the given rounds, one round at a time
async function winIn(engine, cardId, rounds) {
    for (const r of rounds) {
        engine.round = r;
        await engine.recordCardWins([{ cardId }]);
    }
}
const lockOf = (cardId) => locks.find(l => l.cardId === cardId);

test('a single win locks the card right away', async () => {
    assert.equal(REPEAT_WINS_TO_LOCK, 1);
    const engine = bareEngine();
    await winIn(engine, '42', [10]);
    assert.ok(engine.lockedCards.has('42'));
    assert.equal(lockOf('42').unlockRound, 10 + CARD_COOLDOWN_ROUNDS);
});

test(`a winning card stays locked for ${CARD_COOLDOWN_ROUNDS} rounds, then it is free`, async () => {
    const engine = bareEngine();
    const lockedIn = 10;
    await winIn(engine, '42', [lockedIn]);

    // Countdowns for the next CARD_COOLDOWN_ROUNDS rounds: locked
    for (let counter = lockedIn; counter < lockedIn + CARD_COOLDOWN_ROUNDS; counter++) {
        roomRound = counter;
        await engine.loadCardLocks();
        assert.ok(engine.lockedCards.has('42'), `locked while counter is ${counter}`);
    }
    // The round after that: free again
    roomRound = lockedIn + CARD_COOLDOWN_ROUNDS;
    await engine.loadCardLocks();
    assert.equal(engine.lockedCards.has('42'), false);
});

test('after a lock ends, the next win locks the card again', async () => {
    const engine = bareEngine();
    await winIn(engine, '42', [10]);
    const free = 10 + CARD_COOLDOWN_ROUNDS + 1;          // first round it is free again
    engine.lockedCards.clear();
    await winIn(engine, '42', [free]);
    assert.ok(engine.lockedCards.has('42'));
    assert.equal(lockOf('42').unlockRound, free + CARD_COOLDOWN_ROUNDS);
});

test('wins by the robot holding a locked card do not extend the lock', async () => {
    const engine = bareEngine();
    await winIn(engine, '42', [10]);                   // locked through round 15
    engine.lockedCards.clear();
    await winIn(engine, '42', [12, 14]);               // robot wins while locked
    assert.deepEqual(lockOf('42').winRounds, []);
    assert.equal(lockOf('42').unlockRound, 10 + CARD_COOLDOWN_ROUNDS);
});

test('cards are tracked separately', async () => {
    const engine = bareEngine();
    engine.round = 10;
    await engine.recordCardWins([{ cardId: '42' }]);
    assert.ok(engine.lockedCards.has('42'));
    assert.equal(engine.lockedCards.has('7'), false);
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

// ---------- claim windows ----------
// Top row B1 I16 N31 G46 O61 — one line, enough in the 10 birr room
const ROW_CARD = ['B1', 'I16', 'N31', 'G46', 'O61', ...Array(7).fill('X'), 'FREE', ...Array(12).fill('Y')];

test('closing a missed claim window adds no extra line to the card', async () => {
    const engine = bareEngine();
    Game.findById = () => query({ drawnNumbers: ['B1'], cards: [{ cardId: '1', ownerId: 'me', winWindowStartDrawCount: 5 }] });
    let update;
    Game.findOneAndUpdate = async (_f, upd) => { update = upd; };
    await engine.closeOpenWinWindows();
    assert.deepEqual(update, { $set: { 'cards.$.winWindowStartDrawCount': null } });
});

test('a claim window opens only on the number that completes the card', async () => {
    const engine = bareEngine();
    const opened = [];
    Game.findOneAndUpdate = async (f) => { opened.push(f.cards.$elemMatch.cardId); };

    // Newest number B2: card 1 was already complete before it (its window
    // was missed), card 2's top row is completed by it
    Game.findById = () => query({
        drawnNumbers: ['B1', 'I16', 'N31', 'G46', 'O61', 'B2'],
        cards: [
            { cardId: '1', ownerId: 'a', numbers: ROW_CARD, winWindowStartDrawCount: null },
            { cardId: '2', ownerId: 'b', numbers: ['B2', ...ROW_CARD.slice(1)], winWindowStartDrawCount: null }
        ]
    });
    await engine.openWinWindowsFromDrawn();
    assert.deepEqual(opened, ['2']);
});

test('a card claimed after its window closed still wins with the normal line count', async () => {
    const engine = bareEngine();
    engine.state = 'PLAYING';
    const game = {
        status: 'active',
        drawnNumbers: ['B1', 'I16', 'N31', 'G46', 'O61', 'B2', 'B3'],
        winners: [],
        cards: [{ cardId: '1', ownerId: 'me', numbers: ROW_CARD, markedNumbers: ['FREE', 'B1', 'I16', 'N31', 'G46', 'O61'], winWindowStartDrawCount: null }]
    };
    Game.findById = async () => game;
    Game.findOneAndUpdate = async () => ({ ...game, winners: [{ userId: 'me' }] });
    const result = await engine.claimBingoCorrect('g1', '1', 'me');
    clearTimeout(engine.settleTimer);
    assert.equal(result.success, true);
});

// ---------- robots ----------
function robotSetup(status) {
    const card = {
        cardId: '5',
        ownerId: 'bot_1',
        numbers: ['B1', 'I16', 'N31', 'G46', 'O61', ...Array(20).fill('X')],
        markedNumbers: ['FREE']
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

// ---------- robot claimed first ----------
// A settling game whose first winner is `firstWinner`
function claimSetup(firstWinner) {
    const engine = bareEngine();
    engine.state = 'SETTLING';
    engine.fullCheckWin = () => true;
    engine.getWinningPatternIndexes = () => [];
    const game = {
        status: 'settling',
        drawnNumbers: ['B1'],
        winners: [{ userId: firstWinner }],
        cards: [{ cardId: '7', ownerId: 'human', numbers: ['B1'], markedNumbers: ['B1'] },
                { cardId: '8', ownerId: 'bot_b', numbers: ['B1'], markedNumbers: ['B1'] }]
    };
    Game.findById = async () => game;
    Game.findOneAndUpdate = async (_filter, update) => {
        game.winners.push(update.$push.winners);
        return game;
    };
    return { engine, game };
}

test('a human can share a win a robot claimed first', async () => {
    const { engine, game } = claimSetup('bot_a');
    const result = await engine.claimBingoCorrect('g1', '7', 'human');
    assert.equal(result.success, true);
    assert.equal(game.winners.length, 2);
    clearTimeout(engine.settleTimer);
});

test('a robot win stays open the full claim window for a human whose card completed on the same number', () => {
    const { engine, game } = claimSetup('bot_a');
    game.cards[0].winWindowStartDrawCount = 1; // the human's card completed on B1
    engine.lastCallAt = Date.now();
    assert.ok(engine.settlementDelayMs(game) > 4000);
});

test('another robot can still share a win a robot claimed first', async () => {
    const { engine, game } = claimSetup('bot_a');
    const result = await engine.claimBingoCorrect('g1', '8', 'bot_b');
    assert.equal(result.success, true);
    assert.equal(game.winners.length, 2);
    clearTimeout(engine.settleTimer);
});

test('when a human claimed first, other humans can still join the tie', async () => {
    const { engine, game } = claimSetup('human2');
    const result = await engine.claimBingoCorrect('g1', '7', 'human');
    assert.equal(result.success, true);
    assert.equal(game.winners.length, 2);
    clearTimeout(engine.settleTimer);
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

const tick = () => new Promise(r => setTimeout(r, 5));

test('each cooldown card gets one robot, which then skips the normal buy-in', async () => {
    const s = holdSetup(['42', '7']);
    s.manager.lockedCardDelayMs = () => 0;
    s.manager.buyCardsForBot = async (_stake, _e, _g, botId, _c, _s, _multi, forced) => {
        s.bought.push([botId, forced]);
        return true;
    };
    const left = await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(),
        [{ telegramId: 'bot_a' }, { telegramId: 'bot_b' }, { telegramId: 'bot_c' }]);
    assert.deepEqual(left.map(b => b.telegramId), ['bot_c']);
    await tick();
    assert.deepEqual(s.bought, [['bot_a', ['42']], ['bot_b', ['7']]]);
    assert.ok(s.engine.lockedCards.has('42') && s.engine.lockedCards.has('7'));
});

test('a cooldown card is not bought the instant the round opens', async () => {
    const s = holdSetup(['42']);
    s.manager.lockedCardDelayMs = () => 60_000;
    s.manager.buyCardsForBot = async (...args) => { s.bought.push(args[7]); return true; };
    await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    await tick();
    assert.deepEqual(s.bought, []);
    s.manager.clearLockHolders(10);
});

test('a player trying a cooldown card makes its robot buy it right away', async () => {
    const s = holdSetup(['42']);
    s.manager.lockedCardDelayMs = () => 60_000;
    s.manager.buyCardsForBot = async (...args) => { s.bought.push(args[7]); return true; };
    await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    await s.manager.buyLockedCardNow(10, 'g1', '42');
    assert.deepEqual(s.bought, [['42']]);
    await s.manager.buyLockedCardNow(10, 'g1', '42'); // only once
    assert.equal(s.bought.length, 1);
});

test('a cooldown card no robot could buy stays locked and shows as taken', async () => {
    const s = holdSetup(['42']);
    s.manager.lockedCardDelayMs = () => 0;
    s.manager.buyCardsForBot = async () => false;
    await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    await tick();
    assert.ok(s.engine.lockedCards.has('42'));
    assert.ok(s.engine.revealedLocks.has('42'));
});

test('with no robots available a cooldown card stays locked', async () => {
    const s = holdSetup(['42']);
    s.manager.buyCardsForBot = async () => { throw new Error('should not be called'); };
    await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), []);
    assert.ok(s.engine.lockedCards.has('42'));
});

test('a cooldown card already held this round is not bought twice', async () => {
    const s = holdSetup(['42'], ['42']);
    s.manager.buyCardsForBot = async () => { throw new Error('should not be called'); };
    const left = await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    assert.equal(left.length, 1);
    assert.ok(s.engine.lockedCards.has('42'));
});

test('a restarted countdown does not give a cooldown card a second robot', async () => {
    const s = holdSetup(['42']);
    s.manager.lockedCardDelayMs = () => 60_000;
    s.manager.buyCardsForBot = async () => true;
    await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_a' }]);
    const left = await s.manager.holdLockedCards(10, s.engine, 'g1', {}, new Set(), [{ telegramId: 'bot_b' }]);
    assert.equal(left.length, 1);
    s.manager.clearLockHolders(10);
});

async function stateOf(engine) {
    const origFindById = Game.findById;
    Game.findById = () => ({ lean: async () => ({ _id: 'g1', status: 'waiting', totalStake: 30, stakePerCard: 10, drawnNumbers: [], cards: [{ cardId: '3', ownerId: 'u2' }] }) });
    try {
        return await GameEngine.prototype.getGameState.call(engine);
    } finally {
        Game.findById = origFindById;
    }
}

test('cooldown cards show as ordinary taken cards from the start', async () => {
    const engine = bareEngine();
    delete engine.getGameState; // use the real one
    engine.lockedCards.add('42');
    engine.softLocks.set('9', { userId: 'u1' });
    const state = await stateOf(engine);
    assert.deepEqual(state.takenCards.sort((a, b) => a - b), [3, 9, 42]);
    assert.equal('lockedCards' in state, false);
});

// ---------- robot settings apply from the next round ----------
test('each countdown — including one restarted for lack of players — reads the current robot settings', async () => {
    let saved = { stake: 10, enabled: false, botCount: 0 };
    BotRoomConfig.findOne = () => query({ ...saved });
    const manager = new BotManager({}, {});

    // A quiet room waiting with robots off...
    assert.equal((await manager.countdownConfig(10)).enabled, false);
    // ...admin switches them on; the restarted countdown of the same round picks it up
    saved = { stake: 10, enabled: true, botCount: 4 };
    const restarted = await manager.countdownConfig(10);
    assert.equal(restarted.enabled, true);
    assert.equal(restarted.botCount, 4);
});

test('a room waiting with robots off gets robots once they are switched on', async () => {
    let saved = { stake: 30, enabled: false, botCount: 0 };
    BotRoomConfig.findOne = () => query({ ...saved });
    const engine = bareEngine(30);
    // The engine is attached like a real room, so the manager has its per-room state
    const manager = new BotManager({}, { 30: engine });
    let joined = 0;
    manager.holdLockedCards = async (_s, _e, _g, _c, _set, candidates) => { joined = candidates.length; return []; };

    await manager.handleCountdownStarted(30, engine, 'g1');     // robots off: nobody joins
    assert.equal(joined, 0);

    saved = { stake: 30, enabled: true, botCount: 3 };
    // The robot pool lookup needs the database — stop right after the settings check
    const User = require('../models/User');
    const realFind = User.find;
    User.find = () => { throw Object.assign(new Error('pool lookup reached'), { reached: true }); };
    try {
        await assert.rejects(manager.handleCountdownStarted(30, engine, 'g1'), e => e.reached === true);
    } finally {
        User.find = realFind;
    }
});

test('a queued robot purchase still goes through after the settings change mid-round', async () => {
    BotRoomConfig.findOne = () => { throw new Error('purchases must not re-read the live settings'); };
    let reachedGame = false;
    Game.findById = async () => { reachedGame = true; return null; };
    const bought = await new BotManager({}, {}).buyCardsForBot(10, bareEngine(), 'g1', 'bot_a', {}, new Set());
    assert.equal(bought, false);       // the stubbed game is gone, so nothing is bought...
    assert.equal(reachedGame, true);   // ...but the purchase was attempted, not dropped
});

test('a round with robots off keeps cooldown cards locked', async () => {
    BotRoomConfig.findOne = () => query({ stake: 10, enabled: false, botCount: 0 });
    const engine = bareEngine();
    engine.lockedCards.add('42');
    await new BotManager({}, {}).handleCountdownStarted(10, engine, 'g1');
    assert.ok(engine.lockedCards.has('42'));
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

// ---------- robot name rotation ----------
function stubRobotNames({ roomBots, otherBots, cardNames, roster }) {
    const User = require('../models/User');
    const BotName = require('../models/BotName');
    const bots = roomBots.map(username => ({ username, save: async () => {} }));
    User.find = (filter) => query(filter.botStake !== undefined
        ? bots
        : [...bots, ...otherBots.map(username => ({ username }))]);
    Game.find = () => query([{ cards: cardNames.map(ownerName => ({ ownerName })) }]);
    BotName.find = () => query(roster.map(([name, lastStake]) => ({ name, lastStake })));
    const freed = {};
    BotName.updateMany = async (filter, upd) => { freed.names = filter.name.$in; freed.lastStake = upd.$set.lastStake; };
    return { bots, freed };
}

test('a room rotating its robot names takes free names from the room before it', async () => {
    const { rotateBotNames } = require('../services/botManager');
    const engines = { 5: bareEngine(5), 10: bareEngine(10), 30: bareEngine(30) };
    const { bots, freed } = stubRobotNames({
        roomBots: ['Abel', 'Bini'],
        otherBots: ['Chala'],      // a 30 birr robot holds this one
        cardNames: ['Dawit'],      // on a card in a round that's still running
        roster: [['Abel', null], ['Bini', null], ['Chala', null], ['Dawit', 5],
                 ['Eden', 5], ['Fikir', 30], ['Gech', 10], ['Hana', 5]]
    });

    assert.equal(await rotateBotNames(10, engines), 2);
    // The 5 birr room's free names come first; Gech (the room's own old name) never does
    assert.deepEqual(bots.map(b => b.username).sort(), ['Eden', 'Hana']);
    // The old names are freed for the next room in line
    assert.deepEqual([...freed.names].sort(), ['Abel', 'Bini']);
    assert.equal(freed.lastStake, 10);
});

test('a robot with no free name to take keeps its own', async () => {
    const { rotateBotNames } = require('../services/botManager');
    const engines = { 5: bareEngine(5), 10: bareEngine(10) };
    const { bots, freed } = stubRobotNames({
        roomBots: ['Abel', 'Bini'],
        otherBots: ['Chala'],
        cardNames: [],
        roster: [['Abel', null], ['Bini', null], ['Chala', null], ['Eden', 5]]
    });

    assert.equal(await rotateBotNames(10, engines), 1);
    const names = bots.map(b => b.username);
    assert.ok(names.includes('Eden'));
    assert.ok(names.includes('Abel') || names.includes('Bini'));
    assert.equal(freed.names.length, 1);
});

test('robot names rotate after every 2 finished rounds that had robots', async () => {
    const User = require('../models/User');
    let rounds = 0;
    let rotations = 0;
    let hadBots = true;
    Game.exists = async () => hadBots;
    BotRoomConfig.findOneAndUpdate = async (_f, upd) => { rounds += upd.$inc.roundsSinceNameRotation; return { roundsSinceNameRotation: rounds }; };
    BotRoomConfig.updateOne = async (_f, upd) => { rounds = upd.$set.roundsSinceNameRotation; };
    // An empty room ends the rename straight away; the call itself shows it ran
    User.find = () => { rotations++; return query([]); };
    const manager = new BotManager({}, {});
    manager.countRealPlayers = async () => 5;

    await manager.handleRoundCompleted(10, 'g1');
    assert.equal(rotations, 0);
    hadBots = false;
    await manager.handleRoundCompleted(10, 'g2');   // no robots played: doesn't count
    assert.equal(rotations, 0);
    hadBots = true;
    await manager.handleRoundCompleted(10, 'g3');
    assert.equal(rotations, 1);
    assert.equal(rounds, 0);
    await manager.handleRoundCompleted(10, 'g4');
    assert.equal(rotations, 1);
});

test('with fewer than 5 real players in all rooms, robots keep their names until there are 5', async () => {
    const User = require('../models/User');
    let rounds = 0;
    let rotations = 0;
    Game.exists = async () => true;
    BotRoomConfig.findOneAndUpdate = async (_f, upd) => { rounds += upd.$inc.roundsSinceNameRotation; return { roundsSinceNameRotation: rounds }; };
    BotRoomConfig.updateOne = async (_f, upd) => { rounds = upd.$set.roundsSinceNameRotation; };
    User.find = () => { rotations++; return query([]); };
    const manager = new BotManager({}, {});
    let players = 4;
    manager.countRealPlayers = async () => players;

    await manager.handleRoundCompleted(10, 'g1');
    await manager.handleRoundCompleted(10, 'g2');   // rotation due, but only 4 real players
    await manager.handleRoundCompleted(10, 'g3');
    assert.equal(rotations, 0);
    players = 5;
    await manager.handleRoundCompleted(10, 'g4');   // still due — rotates as soon as there are 5
    assert.equal(rotations, 1);
    assert.equal(rounds, 0);
});

test('real players are counted once across all rooms, robots left out', async () => {
    const engines = { 5: bareEngine(5), 10: bareEngine(10), 30: bareEngine(30) };
    engines[5].currentGameId = 'g5';
    engines[10].currentGameId = 'g10';
    engines[30].currentGameId = null;   // between rounds
    let asked;
    // distinct() already returns each owner once, even when they play in two rooms
    Game.distinct = async (_field, filter) => { asked = filter._id.$in; return ['p1', 'p2', 'bot_a', 'p3', 'bot_b']; };
    const manager = Object.create(BotManager.prototype);
    manager.engines = engines;
    assert.equal(await manager.countRealPlayers(), 3);
    assert.deepEqual(asked, ['g5', 'g10']);
});

// ---------- house cut ----------
test('the 5 birr room keeps 40% for the house; every other room keeps 20%', () => {
    const { computeCommission, commissionRateFor } = require('../game/engine');
    // 2 players x 1 card x 5 birr: house 4, prize 6
    assert.deepEqual(computeCommission(10, commissionRateFor(5)), { commission: 4, pool: 6 });
    // 2 cards x 10 birr at the usual 20%
    assert.deepEqual(computeCommission(20, commissionRateFor(10)), { commission: 4, pool: 16 });
    for (const stake of [10, 30, 50, 100]) assert.equal(commissionRateFor(stake), 0.2);
});

test('robots react within 20ms in every room, even if a slower delay was saved', async () => {
    BotRoomConfig.findOne = () => query({ stake: 50, markDelayMin: 500, markDelayMax: 1000 });
    const origFind = Game.findById;
    Game.findById = async () => ({
        status: 'active',
        drawnNumbers: ['B1'],
        cards: [{ ownerId: 'bot_a', cardId: '5', numbers: ['B1'], markedNumbers: ['FREE'] }]
    });
    const delays = [];
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (_fn, ms) => { delays.push(ms); return 0; };
    try {
        await new BotManager({}, {}).handleNumberCalled(50, bareEngine(50), 'g1', 'B1');
    } finally {
        global.setTimeout = realSetTimeout;
        Game.findById = origFind;
    }
    assert.equal(delays.length, 1);
    assert.ok(delays[0] <= 20, `delay was ${delays[0]}ms`);
});
