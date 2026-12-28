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
const { BotManager, multiCardPlan, LOST_RACE, HOT_WAVE_SHARE, HOT_WAVE_MAX_MS, hotWaveFor } = require('../services/botManager');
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

test('5, 30 and 50 birr rooms have no card cooldown', async () => {
    for (const stake of [5, 30, 50]) {
        locks = [];
        const engine = bareEngine(stake);
        engine.round = 10;
        await engine.recordCardWins([{ cardId: '42' }]);
        assert.equal(engine.lockedCards.has('42'), false, `${stake} birr: not locked after a win`);
        assert.equal(lockOf('42'), undefined, `${stake} birr: no lock saved`);

        // A lock saved before the change is ignored
        locks.push({ stake, cardId: '7', winRounds: [], unlockRound: 99 });
        await engine.loadCardLocks();
        assert.equal(engine.lockedCards.size, 0, `${stake} birr: old locks ignored`);
    }
});

test('10 and 100 birr rooms keep the card cooldown', async () => {
    for (const stake of [10, 100]) {
        locks = [];
        const engine = bareEngine(stake);
        engine.round = 10;
        await engine.recordCardWins([{ cardId: '42' }]);
        assert.ok(engine.lockedCards.has('42'), `${stake} birr: locked after a win`);
    }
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

test('closing claim windows is one write that only clears the window, with no read', async () => {
    const engine = bareEngine();
    let reads = 0;
    const writes = [];
    Game.findById = () => { reads++; return query(null); };
    Game.updateOne = async (_f, update, options) => { writes.push({ update, options }); };
    await engine.closeOpenWinWindows();
    assert.equal(reads, 0);
    assert.deepEqual(writes, [{
        update: { $set: { 'cards.$[c].winWindowStartDrawCount': null } },
        options: { arrayFilters: [{ 'c.winWindowStartDrawCount': { $ne: null } }] }
    }]);
});

test('a claim window opens only on the number that completes the card, in one write', async () => {
    const engine = bareEngine();
    const writes = [];
    Game.updateOne = async (_f, update, options) => { writes.push({ update, options }); };

    // Newest number B2: card 1 was already complete before it (its window
    // was missed), cards 2 and 3 are both completed by it
    const game = {
        drawnNumbers: ['B1', 'I16', 'N31', 'G46', 'O61', 'B2'],
        cards: [
            { cardId: '1', ownerId: 'a', numbers: ROW_CARD, winWindowStartDrawCount: null },
            { cardId: '2', ownerId: 'b', numbers: ['B2', ...ROW_CARD.slice(1)], winWindowStartDrawCount: null },
            { cardId: '3', ownerId: 'c', numbers: ['B2', ...ROW_CARD.slice(1)], winWindowStartDrawCount: null }
        ]
    };
    await engine.openWinWindowsFromDrawn(game);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].update, { $set: { 'cards.$[c].winWindowStartDrawCount': 6 } });
    assert.deepEqual(writes[0].options.arrayFilters, [{ 'c.cardId': { $in: ['2', '3'] }, 'c.winWindowStartDrawCount': null }]);
});

test('no claim window write when the number completes no card', async () => {
    const engine = bareEngine();
    let writes = 0;
    Game.updateOne = async () => { writes++; };
    Game.findById = () => query({
        drawnNumbers: ['B1', 'I16'],
        cards: [{ cardId: '1', ownerId: 'a', numbers: ROW_CARD, winWindowStartDrawCount: null }]
    });
    await engine.openWinWindowsFromDrawn();
    assert.equal(writes, 0);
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

// ---------- only robots claim before their marks are saved ----------
// The whole top row is called, but the last mark (O61) hasn't been saved yet
function pendingMarkSetup(ownerId) {
    const engine = bareEngine();
    engine.state = 'PLAYING';
    const game = {
        status: 'active',
        drawnNumbers: ['B1', 'I16', 'N31', 'G46', 'O61'],
        winners: [],
        cards: [{ cardId: '1', ownerId, numbers: ROW_CARD, markedNumbers: ['FREE', 'B1', 'I16', 'N31', 'G46'] }]
    };
    const s = { engine, claimed: false };
    Game.findById = async () => game;
    Game.findOneAndUpdate = async () => {
        s.claimed = true;
        return { ...game, winners: [{ userId: ownerId }] };
    };
    return s;
}

test('a player must have the mark saved before the claim wins', async () => {
    const s = pendingMarkSetup('me');
    const result = await s.engine.claimBingoCorrect('g1', '1', 'me');
    assert.equal(result.success, false);
    assert.equal(s.claimed, false);
});

test('a robot wins on the called numbers before its mark is saved', async () => {
    const s = pendingMarkSetup('bot_1');
    const result = await s.engine.claimBingoCorrect('g1', '1', 'bot_1');
    clearTimeout(s.engine.settleTimer);
    assert.equal(result.success, true);
    assert.equal(s.claimed, true);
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
function claimSetup(firstWinner, stake = 10) {
    const engine = bareEngine(stake);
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

test('every room: a player whose card completed shares a win a robot claimed first, and the other way round', async () => {
    for (const stake of [5, 10, 30]) {
        const first = claimSetup('bot_a', stake);
        const r1 = await first.engine.claimBingoCorrect('g1', '7', 'human');
        assert.equal(r1.success, true, `${stake} birr: player joins the robot's win`);
        assert.equal(first.game.winners.length, 2); // robot and player split the pot
        clearTimeout(first.engine.settleTimer);

        const second = claimSetup('human2', stake);
        const r2 = await second.engine.claimBingoCorrect('g1', '8', 'bot_b');
        assert.equal(r2.success, true, `${stake} birr: robot joins the player's win`);
        assert.equal(second.game.winners.length, 2);
        clearTimeout(second.engine.settleTimer);
    }
});

test('a room outside SHARED_WIN_STAKES (none today) keeps the robot/player win guard', async () => {
    const { engine, game } = claimSetup('bot_a', 20);   // 20 birr: not a room, not in the set
    const realUpdateOne = Game.updateOne;
    Game.updateOne = async () => ({});
    try {
        const result = await engine.claimBingoCorrect('g1', '7', 'human');
        assert.equal(result.success, false);
        assert.equal(game.winners.length, 1);
    } finally {
        Game.updateOne = realUpdateOne;
        clearTimeout(engine.settleTimer);
    }
});

test('every room: a real player who shares the win with a robot is paid their share', async () => {
    const walletService = require('../services/walletService');
    const realCreditWin = walletService.creditWin;
    try {
        for (const [stake, paidHuman] of [[5, true], [10, true], [30, true], [20, false]]) {   // 20: a room outside the set
            const paid = [];
            walletService.creditWin = async (id, amount) => { paid.push([id, amount]); return { success: true, user: { balance: 0 } }; };
            delete require.cache[require.resolve('../game/engine')];
            const { GameEngine: FreshEngine } = require('../game/engine');
            const engine = Object.create(FreshEngine.prototype);
            Object.assign(engine, { stake, currentGameId: 'g1', creditedUsers: new Set(), io: { to: () => ({ emit: () => {} }) } });
            Game.findById = async () => ({
                _id: 'g1', status: 'finished',
                winners: [{ userId: 'bot_a', cardId: '8', amount: 50 }, { userId: 'human', cardId: '7', amount: 50 }],
                cards: [{ cardId: '7', ownerId: 'human', realFraction: 1 }, { cardId: '8', ownerId: 'bot_a', realFraction: 0 }]
            });
            await engine.creditWinners();
            assert.equal(paid.some(([id]) => id === 'human'), paidHuman, `${stake} birr: real player paid = ${paidHuman}`);
            assert.ok(paid.some(([id]) => id === 'bot_a'), `${stake} birr: robot paid`);
        }
    } finally {
        walletService.creditWin = realCreditWin;
        delete require.cache[require.resolve('../game/engine')];
    }
});

// A full 5x5 card whose top row is B1 I16 N31 G46 O61 (one line, as 5/10 birr need)
const HOLD_CARD = ['B1','I16','N31','G46','O61', 'B2','I17','N32','G47','O62', 'B3','I18','FREE','G48','O63',
                  'B4','I19','N34','G49','O64', 'B5','I20','N35','G50','O65'];
const HOLD_ROW = ['B1','I16','N31','G46','O61'];

// A whole round from the first BINGO to the payout, on a small in-memory game.
// Every card has the same numbers unless `numbers` is given.
async function playToEnd({ stake = 10, cards, drawnNumbers = HOLD_ROW, claims, totalStake = 100 }) {
    const walletService = require('../services/walletService');
    const User = require('../models/User');
    const saved = { creditWin: walletService.creditWin, findOne: User.findOne };
    const names = ['findById', 'findOneAndUpdate', 'updateOne', 'bulkWrite'];
    const savedGame = names.map(n => Game[n]);
    const paid = {}, sent = [], results = [], missed = [];
    walletService.creditWin = async (id, amount) => {
        paid[id] = Math.round(((paid[id] || 0) + amount) * 100) / 100;
        return { success: true, user: { balance: amount } };
    };
    User.findOne = async () => null;
    delete require.cache[require.resolve('../game/engine')];
    const { GameEngine: FreshEngine } = require('../game/engine');
    try {
        const game = {
            _id: 'g1', status: 'active', stakePerCard: stake, totalStake, drawnNumbers: drawnNumbers.slice(), winners: [],
            cards: cards.map(c => ({ numbers: HOLD_CARD, ownerName: c.ownerId, markedNumbers: ['FREE', ...drawnNumbers], ...c }))
        };
        const copy = () => ({ ...game, winners: game.winners.map(w => ({ ...w })) });
        Game.findById = async () => copy();
        Game.findOneAndUpdate = async (filter, update) => {
            if (!filter.status.$in.includes(game.status)) return null;
            const blocked = filter['winners.userId']?.$ne;
            if (blocked && game.winners.some(w => w.userId === blocked)) return null;
            if (update.$push) game.winners.push(update.$push.winners);
            Object.assign(game, update.$set);
            return copy();
        };
        Game.updateOne = async (_f, update) => { Object.assign(game, update.$set); };
        Game.bulkWrite = async (ops) => { missed.push(...ops); };

        const engine = Object.assign(bareEngine(stake), {
            state: 'PLAYING', creditedUsers: new Set(), setup() {}, trimRoundHistory() {}, recordCardWins: async () => {},
            io: { to: () => ({ emit: (name, data) => sent.push({ name, data }) }) }
        });
        Object.setPrototypeOf(engine, FreshEngine.prototype);
        const startedAt = Date.now();
        const ended = new Promise(resolve => engine.on('gameEnded', resolve));
        for (const [cardId, userId] of claims) results.push(await engine.claimBingoCorrect('g1', cardId, userId));
        await ended;
        const tookMs = Date.now() - startedAt;
        const late = (cardId, userId) => engine.claimBingoCorrect('g1', cardId, userId);
        const lateResults = [];
        for (const c of game.cards) lateResults.push([c.ownerId, (await late(c.cardId, c.ownerId)).success]);
        await new Promise(r => setImmediate(r));
        return { game, paid, sent, results, missed, tookMs, lateResults: Object.fromEntries(lateResults) };
    } finally {
        walletService.creditWin = saved.creditWin;
        User.findOne = saved.findOne;
        names.forEach((n, i) => { Game[n] = savedGame[i]; });
        delete require.cache[require.resolve('../game/engine')];
    }
}

const INCOMPLETE = ['B15', ...HOLD_CARD.slice(1)];

test('every room: one BINGO ends the round at once and everyone who tied shares the prize', async () => {
    for (const stake of [5, 10, 30, 50, 100]) {
        for (const first of [['1', 'bot_a'], ['2', 'human_a']]) {
            const r = await playToEnd({
                stake,
                drawnNumbers: HOLD_CARD.filter(n => n !== 'FREE' && !['O65', 'B15'].includes(n)),
                cards: [
                    { cardId: '1', ownerId: 'bot_a' },
                    { cardId: '2', ownerId: 'human_a' },
                    { cardId: '3', ownerId: 'human_b', markedNumbers: ['FREE'] },   // hasn't tapped or pressed anything
                    { cardId: '4', ownerId: 'human_c', numbers: Array(25).fill('X') } // not complete
                ],
                claims: [first]
            });
            const pool = stake === 5 ? 60 : 80;
            assert.deepEqual(Object.keys(r.paid).sort(), ['bot_a', 'human_a', 'human_b'], `${stake} birr`);
            assert.equal(Math.round(Object.values(r.paid).reduce((a, b) => a + b, 0) * 100) / 100, pool);
            assert.ok(Math.max(...Object.values(r.paid)) - Math.min(...Object.values(r.paid)) <= 0.011, 'equal shares');
            assert.ok(r.tookMs < 500, `ended in ${r.tookMs} ms`);
            assert.equal(r.missed.length, 0, 'nobody is recorded as won but not paid');
        }
    }
});

test('a lone winner gets the whole prize, at once', async () => {
    const r = await playToEnd({
        cards: [{ cardId: '1', ownerId: 'human_a' }, { cardId: '2', ownerId: 'human_b', numbers: INCOMPLETE }],
        claims: [['1', 'human_a']]
    });
    assert.deepEqual(r.paid, { human_a: 80 });
    assert.ok(r.tookMs < 500, `ended in ${r.tookMs} ms`);
});

test('a player is paid once, however many cards tied and however many claims landed together', async () => {
    const r = await playToEnd({
        cards: [
            { cardId: '1', ownerId: 'human_a' }, { cardId: '2', ownerId: 'human_a' },
            { cardId: '3', ownerId: 'human_b' }, { cardId: '4', ownerId: 'human_b' }
        ],
        claims: [['1', 'human_a'], ['3', 'human_b'], ['2', 'human_a']]
    });
    assert.deepEqual(r.paid, { human_a: 40, human_b: 40 });
    assert.ok(r.results.every(x => x.success));
});

test('pressing BINGO just after the end: no error for a player who tied, refused for anyone else', async () => {
    const r = await playToEnd({
        cards: [{ cardId: '1', ownerId: 'bot_a' }, { cardId: '2', ownerId: 'human_a' }, { cardId: '3', ownerId: 'human_b', numbers: INCOMPLETE }],
        claims: [['1', 'bot_a']]
    });
    assert.deepEqual(r.lateResults, { bot_a: true, human_a: true, human_b: false });
    assert.deepEqual(r.paid, { bot_a: 40, human_a: 40 });   // the late press pays nothing extra
});

test('the winning line is shown for a tied player who had not marked the last number', async () => {
    const r = await playToEnd({
        cards: [{ cardId: '1', ownerId: 'bot_a' }, { cardId: '2', ownerId: 'human_a', markedNumbers: ['FREE', 'B1'] }],
        claims: [['1', 'bot_a']]
    });
    const { winners } = r.sent.find(e => e.name === 'gameEnded').data;
    assert.deepEqual(winners.find(w => w.userId === 'human_a').winningPattern, [0, 1, 2, 3, 4]);
});

test('a number saved while someone wins is not announced', async () => {
    const engine = bareEngine();
    const sent = [];
    Object.assign(engine, {
        state: 'PLAYING', riggedSequence: null, availableNumbers: ['B1'],
        io: { to: () => ({ emit: name => sent.push(name) }) },
        closeOpenWinWindows: async () => {},
        openWinWindowsFromDrawn: async () => { engine.state = 'SETTLING'; }   // the BINGO lands here
    });
    const realExists = Game.exists;
    Game.exists = async () => null;
    Game.findById = async () => ({ status: 'active' });
    Game.findOneAndUpdate = async () => ({ drawnNumbers: ['B1'], cards: [] });
    try {
        await engine.callNextNumber();
        assert.deepEqual(sent, []);
    } finally {
        Game.exists = realExists;
    }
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

// ---------- admin reshuffle of the numbers not yet called ----------
const REMAINING = ['B1', 'B2', 'B3', 'I16', 'I17', 'I18', 'N31', 'N32', 'G46', 'G47', 'G48', 'O61', 'O62'];

test('reshuffling the rest of a round keeps the same numbers and never repeats a letter', () => {
    for (let round = 0; round < 500; round++) {
        const order = scatteredCallOrder(REMAINING, 'B');
        assert.deepEqual([...order].sort(), [...REMAINING].sort());
        assert.notEqual(order[0][0], 'B'); // B was called last
        for (let i = 1; i < order.length; i++) {
            assert.notEqual(order[i][0], order[i - 1][0]);
        }
    }
});

test('the admin reshuffle only changes a round being played, and keeps its numbers', () => {
    const engine = bareEngine();
    engine.availableNumbers = [...REMAINING];
    for (const state of ['COUNTDOWN', 'SETTLING', 'IDLE']) {
        engine.state = state;
        assert.equal(engine.reshuffleRemainingNumbers().reshuffled, false);
        assert.deepEqual(engine.availableNumbers, REMAINING);
    }
    engine.state = 'PLAYING';
    engine.lastCalledNumber = 'O70';
    const result = engine.reshuffleRemainingNumbers();
    assert.deepEqual(result, { stake: 10, reshuffled: true, remaining: REMAINING.length });
    assert.deepEqual([...engine.availableNumbers].sort(), [...REMAINING].sort());
    // availableNumbers is called from the end: the next call isn't another O
    assert.notEqual(engine.availableNumbers[engine.availableNumbers.length - 1][0], 'O');
});

test('a reshuffle during a call removes the number that was called, not another one', async () => {
    const saved = { exists: Game.exists, findById: Game.findById, updateOne: Game.updateOne, findOneAndUpdate: Game.findOneAndUpdate };
    try {
        const engine = bareEngine();
        engine.state = 'PLAYING';
        engine.availableNumbers = [...REMAINING];
        const next = REMAINING[REMAINING.length - 1];
        Game.exists = async () => null;
        Game.findById = async () => ({ status: 'active' });
        Game.updateOne = async () => ({});
        Game.findOneAndUpdate = async (_f, update) => {
            engine.state = 'PLAYING';
            engine.reshuffleRemainingNumbers(); // lands while the call's write is in flight
            return { drawnNumbers: [update.$push.drawnNumbers], cards: [] };
        };
        await engine.callNextNumber();
        assert.equal(engine.availableNumbers.length, REMAINING.length - 1);
        assert.ok(!engine.availableNumbers.includes(next));
        assert.equal(engine.lastCalledNumber, next);
    } finally {
        Object.assign(Game, saved);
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

// ---------- house cut ----------
test('the 5 birr room keeps 40% for the house; every other room keeps 20%', () => {
    const { computeCommission, commissionRateFor } = require('../game/engine');
    // 2 players x 1 card x 5 birr: house 4, prize 6
    assert.deepEqual(computeCommission(10, commissionRateFor(5)), { commission: 4, pool: 6 });
    // 2 cards x 10 birr at the usual 20%
    assert.deepEqual(computeCommission(20, commissionRateFor(10)), { commission: 4, pool: 16 });
    for (const stake of [10, 30, 50, 100]) assert.equal(commissionRateFor(stake), 0.2);
});

// ---------- robots mark and claim in one write per number ----------
const ROW = ['B1', 'I16', 'N31', 'G46', 'O61'];
const nextTick = () => new Promise(r => setTimeout(r, 5));

// A playing 10 birr room (1 line wins) whose robot cards are `robotCards`
function batchSetup(robotCards, { attach = false } = {}) {
    const engine = bareEngine(10);
    engine.state = 'PLAYING';
    const manager = new BotManager({}, attach ? { 10: engine } : {});
    const s = { engine, manager, reads: 0, writes: [], claims: [], claimResult: () => ({ success: true }), bulkWrite: null };
    Game.findById = () => {
        s.reads++;
        return query({ cards: [...robotCards, { cardId: '99', ownerId: 'human', numbers: HOLD_CARD }] });
    };
    Game.bulkWrite = async (ops) => {
        if (s.bulkWrite) return s.bulkWrite(ops);
        s.writes.push(ops);
        return {};
    };
    engine.claimBingoCorrect = async (_g, cardId, botId) => {
        s.claims.push([botId, cardId]);
        return s.claimResult();
    };
    return s;
}
const fillerCard = (i) => ({ cardId: String(100 + i), ownerId: `bot_f${i}`, numbers: ['B1', ...Array(11).fill(`X${i}`), 'FREE', ...Array(12).fill(`Y${i}`)] });

test('robots mark with one database write per number, however many robot cards there are', async () => {
    const s = batchSetup(Array.from({ length: 150 }, (_, i) => fillerCard(i)));
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'B1', ['B1']);
    assert.equal(s.writes.length, 1);
    assert.equal(s.writes[0].length, 1);
    assert.deepEqual(s.writes[0][0].updateOne.arrayFilters, [{ 'c.ownerId': { $regex: '^bot_' }, 'c.numbers': 'B1' }]);
    assert.deepEqual(s.claims, []);
});

test('a robot whose card a number completes claims straight away; robot cards are read only once', async () => {
    const s = batchSetup([{ cardId: '5', ownerId: 'bot_1', numbers: HOLD_CARD }]);
    for (let i = 1; i <= 4; i++) await s.manager.handleNumberCalled(10, s.engine, 'g1', ROW[i - 1], ROW.slice(0, i));
    assert.deepEqual(s.claims, []);
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'O61', ROW);
    assert.deepEqual(s.claims, [['bot_1', '5']]);
    assert.equal(s.reads, 1);
    // The completing write also catches up every called number on that card
    const catchUp = s.writes[4][1].updateOne;
    assert.deepEqual(catchUp.update.$addToSet['cards.$[c].markedNumbers'].$each, ROW);
    assert.deepEqual(catchUp.arrayFilters, [{ 'c.ownerId': 'bot_1', 'c.cardId': '5' }]);
});

test('a robot claim that was refused is tried again on the next number; a won robot is not claimed again', async () => {
    const s = batchSetup([{ cardId: '5', ownerId: 'bot_1', numbers: HOLD_CARD }]);
    let first = true;
    s.claimResult = () => { const r = first ? { success: false, message: 'busy' } : { success: true }; first = false; return r; };
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'O61', ROW);
    await nextTick();
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'B2', [...ROW, 'B2']);
    await nextTick();
    assert.equal(s.claims.length, 2);
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'B3', [...ROW, 'B2', 'B3']);
    await nextTick();
    assert.equal(s.claims.length, 2);
});

test('a robot with several complete cards claims once', async () => {
    const s = batchSetup([
        { cardId: '5', ownerId: 'bot_1', numbers: HOLD_CARD },
        { cardId: '6', ownerId: 'bot_1', numbers: HOLD_CARD }
    ]);
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'O61', ROW);
    assert.equal(s.claims.length, 1);
});

test('claims fire even when the mark write fails (fire-and-forget marks)', async () => {
    const s = batchSetup([{ cardId: '5', ownerId: 'bot_1', numbers: HOLD_CARD }]);
    s.bulkWrite = async () => { throw new Error('not primary'); };
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'O61', ROW);
    // Claims are decoupled from marks: the claim fires before the (failing) bulkWrite
    assert.deepEqual(s.claims, [['bot_1', '5']]);
});

test('robots with a complete card join as soon as someone else claims', async () => {
    const s = batchSetup([{ cardId: '5', ownerId: 'bot_1', numbers: HOLD_CARD }], { attach: true });
    s.engine.emit('claimOpened', { gameId: 'g1', drawnNumbers: ROW });
    await nextTick();
    assert.deepEqual(s.claims, [['bot_1', '5']]);
    assert.equal(s.writes[0].length, 1); // just that card's catch-up marks
});

test('robots do nothing for a round that is no longer the current one', async () => {
    const s = batchSetup([{ cardId: '5', ownerId: 'bot_1', numbers: HOLD_CARD }]);
    s.engine.currentGameId = 'g2';
    await s.manager.handleNumberCalled(10, s.engine, 'g1', 'O61', ROW);
    assert.deepEqual(s.writes, []);
    assert.deepEqual(s.claims, []);
});

test('a claim reads only the claimed card, not the whole round', async () => {
    const engine = bareEngine();
    let projection;
    Game.findById = async (_id, proj) => { projection = proj; return null; };
    await engine.claimBingoCorrect('g1', '7', 'u1');
    assert.deepEqual(projection.cards, { $elemMatch: { cardId: '7', ownerId: 'u1' } });
});

test('the first claim tells the robots a settlement window opened; later claims do not', async () => {
    const engine = bareEngine();
    engine.state = 'PLAYING';
    const game = {
        status: 'active', drawnNumbers: ROW, winners: [],
        cards: [{ cardId: '1', ownerId: 'me', numbers: HOLD_CARD, markedNumbers: ['FREE', ...ROW] }]
    };
    Game.findById = async () => game;
    let winners = [{ userId: 'me' }];
    Game.findOneAndUpdate = async () => ({ winners, cards: [] });
    const opened = [];
    engine.on('claimOpened', e => opened.push(e));
    await engine.claimBingoCorrect('g1', '1', 'me');
    winners = [{ userId: 'other' }, { userId: 'me' }];
    await engine.claimBingoCorrect('g1', '1', 'me');
    clearTimeout(engine.settleTimer);
    assert.equal(opened.length, 1);
    assert.deepEqual(opened[0].drawnNumbers, ROW);
});

// ---------- robots get into big rooms ----------
test('missing robots are bought 20 at a time at the force-fill, not one by one', async () => {
    const engine = bareEngine(10);
    const manager = new BotManager({}, {});
    const pool = Array.from({ length: 30 }, (_, i) => ({ telegramId: `bot_${i}`, username: `Robot ${i}` }));
    const User = require('../models/User');
    const realFind = User.find;
    User.find = () => ({ sort: async () => pool });
    let inFlight = 0, maxInFlight = 0;
    manager.buyCardsForBot = async (_s, _e, _g, botId, _c, seededSet) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await nextTick();
        inFlight--;
        seededSet.add(botId);
        return true;
    };
    const seeded = new Set();
    try {
        await manager.forceFill(10, engine, 'g1', 25, {}, seeded, new Map());
    } finally {
        User.find = realFind;
    }
    assert.equal(seeded.size, 25);
    assert.equal(maxInFlight, 20);   // FORCE_FILL_CONCURRENCY
});

test('robot purchases share one room broadcast', async () => {
    const engine = bareEngine(10);
    let broadcasts = 0;
    engine.io = { to: () => ({ emit: () => { broadcasts++; } }) };
    const manager = new BotManager({}, {});
    for (let i = 0; i < 20; i++) manager.scheduleStateEmit(10, engine);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(broadcasts, 1);
});

test('robot cards start the round with FREE (the middle square) marked, and FREE counts toward a win', async () => {
    const User = require('../models/User');
    const walletService = require('../services/walletService');
    const real = { findOne: User.findOne, deduct: walletService.deductBalance, update: Game.updateOne };
    User.findOne = async () => ({ balance: 100, username: 'Robot' });
    walletService.deductBalance = async () => ({ success: true, user: { username: 'Robot' } });
    let pushed;
    Game.updateOne = async (_filter, update) => { pushed = update.$push.cards.$each; return { modifiedCount: 1 }; };
    try {
        const engine = bareEngine(10);
        engine.io = { to: () => ({ emit: () => {} }) };
        const ok = await new BotManager({}, {}).purchaseBotCards(10, engine, 'g1', 'bot_a', {}, new Set(),
            { stakePerCard: 10, cardSalt: 0 }, ['7', '8']);
        assert.equal(ok, true);
        assert.equal(pushed.length, 2);
        for (const card of pushed) {
            assert.equal(card.numbers[12], 'FREE');          // the middle square
            assert.deepEqual(card.markedNumbers, ['FREE']);  // marked from the start
            assert.equal(card.ownerId, 'bot_a');
        }

        // The middle row needs only its 4 real numbers called: FREE completes it
        const card = pushed[0];
        const middleRow = card.numbers.slice(10, 15).filter(n => n !== 'FREE');
        assert.equal(middleRow.length, 4);
        assert.equal(engine.fullCheckWin(card.numbers, card.markedNumbers), false);
        assert.equal(engine.fullCheckWin(card.numbers, [...card.markedNumbers, ...middleRow]), true);
        // The claim check for robots (marks rebuilt from the called numbers) keeps FREE too
        assert.ok(engine.effectiveMarks('bot_a', card, middleRow).includes('FREE'));
        assert.equal(engine.fullCheckWin(card.numbers, engine.effectiveMarks('bot_a', card, middleRow)), true);
    } finally {
        User.findOne = real.findOne;
        walletService.deductBalance = real.deduct;
        Game.updateOne = real.update;
    }
});

test('a robot that loses the race for its card gets its stake back', async () => {
    const User = require('../models/User');
    const walletService = require('../services/walletService');
    const real = { findOne: User.findOne, deduct: walletService.deductBalance, add: walletService.addBalance };
    User.findOne = async () => ({ balance: 100, username: 'Robot' });
    walletService.deductBalance = async () => ({ success: true, user: { username: 'Robot' } });
    let refunded = 0;
    walletService.addBalance = async (_id, amount) => { refunded += amount; };
    Game.updateOne = async () => ({ matchedCount: 0, modifiedCount: 0 });
    const seeded = new Set();
    try {
        const ok = await new BotManager({}, {}).purchaseBotCards(10, bareEngine(10), 'g1', 'bot_a', {}, seeded,
            { stakePerCard: 10, cardSalt: 0 }, ['7']);
        assert.equal(ok, LOST_RACE);
    } finally {
        User.findOne = real.findOne;
        walletService.deductBalance = real.deduct;
        walletService.addBalance = real.add;
    }
    assert.equal(refunded, 10);
    assert.equal(seeded.has('bot_a'), false);
});

// ---------- nobody takes a card someone else has selected ----------
test('cards selected by someone else are reported as held, your own are not', () => {
    const engine = bareEngine(10);
    engine.softLocks.set('7', { userId: 'me', timeout: null });
    engine.softLocks.set('8', { userId: 'other', timeout: null });
    engine.softLocks.set('9', { userId: 'bot_x', timeout: null });
    assert.deepEqual(engine.cardsHeldByOthers(['7', '8', '9', '10'], 'me'), ['8', '9']);
    assert.deepEqual(engine.cardsHeldByOthers(['7'], 'me'), []);
});

// A waiting 10 birr round with no cards bought yet; the robot picks at random
function robotBuySetup() {
    const engine = bareEngine(10);
    engine.state = 'COUNTDOWN';
    const manager = new BotManager({}, {});
    manager.cardSelectionProfile = async () => null;
    const s = { engine, manager, purchased: null, broadcasts: 0 };
    manager.purchaseBotCards = async (_stake, _engine, _g, botId, _c, _seeded, _game, cardIds) => {
        s.purchased = { botId, cardIds, heldDuringPurchase: cardIds.every(id => engine.softLocks.get(id)?.userId === botId) };
        return true;
    };
    engine.io = { to: () => ({ emit: () => { s.broadcasts++; } }) };
    Game.findById = async () => ({ status: 'waiting', stakePerCard: 10, cardSalt: 0, cards: [] });
    return s;
}

test("a robot never takes over a card another robot (or player) is holding", async () => {
    const s = robotBuySetup();
    // Every card is held by someone else, and the holds only become visible
    // after the robot's pick — the last check before buying must catch them
    class LateMap extends Map { keys() { return [][Symbol.iterator](); } }
    s.engine.softLocks = new LateMap();
    for (let n = 1; n <= 500; n++) s.engine.softLocks.set(String(n), { userId: n % 2 ? 'bot_other' : 'player', timeout: null });
    const ok = await s.manager.buyCardsForBot(10, s.engine, 'g1', 'bot_a', {}, new Set());
    assert.equal(ok, false);
    assert.equal(s.purchased, null);
    for (const [, lock] of s.engine.softLocks) assert.notEqual(lock.userId, 'bot_a');
});

test("a robot holds its card while paying, and players see the hold right away", async () => {
    const s = robotBuySetup();
    const ok = await s.manager.buyCardsForBot(10, s.engine, 'g1', 'bot_a', {}, new Set());
    assert.equal(ok, true);
    assert.equal(s.purchased.botId, 'bot_a');
    assert.equal(s.purchased.heldDuringPurchase, true);
    assert.equal(s.engine.softLocks.size, 0); // released once bought
    await new Promise(r => setTimeout(r, 300));
    assert.equal(s.broadcasts, 1);
});

test('5 and 10 birr robots average 1.4 cards: per 10 robots 1 takes 3 cards, 2 take 2, 7 take 1', () => {
    const count = (plan, n) => plan.filter(c => c === n).length;
    for (const stake of [5, 10]) {
        // [robots, three-card robots, two-card robots]
        for (const [robots, threes, twos] of [[10, 1, 2], [20, 2, 4], [30, 3, 6], [40, 4, 8], [50, 5, 10], [100, 10, 20]]) {
            const plan = multiCardPlan(stake, robots);
            assert.equal(count(plan, 3), threes, `${stake} birr, ${robots} robots: 3-card robots`);
            assert.equal(count(plan, 2), twos, `${stake} birr, ${robots} robots: 2-card robots`);
            assert.equal(plan.length, threes + twos, `${stake} birr, ${robots} robots: nobody else takes more than 1`);
        }
        // Every room size stays close to the 1.4 average, and some robots
        // always take 1 card
        for (let robots = 1; robots <= 150; robots++) {
            const plan = multiCardPlan(stake, robots);
            const cards = plan.reduce((a, b) => a + b, 0) + (robots - plan.length);
            assert.ok(plan.length < robots || robots === 1, `${robots} robots: some robots take 1 card`);
            assert.ok(Math.abs(cards - robots * 1.4) <= 1, `${stake} birr, ${robots} robots: ${cards} cards, about 1.4 each`);
            assert.ok(plan.every(c => c === 2 || c === 3), `${robots} robots: extra robots take 2 or 3 cards`);
        }
    }
});

test('5 and 10 birr: small rooms scale the same 1.4 average down', () => {
    for (const stake of [5, 10]) {
        assert.deepEqual(multiCardPlan(stake, 1), []);          // 1 robot: 1 card
        assert.deepEqual(multiCardPlan(stake, 2), [2]);         // 0.8 extra -> one 2-card robot
        assert.deepEqual(multiCardPlan(stake, 3), [2]);
        assert.deepEqual(multiCardPlan(stake, 5), [2, 2]);      // 7 cards for 5 robots
        assert.deepEqual(multiCardPlan(stake, 9), [3, 2, 2]);   // 13 cards for 9 robots
    }
});

test('30 birr room: every robot takes exactly 1 card, never 2 or more, at any robot count', async () => {
    // No robot is planned more than 1 card, however many robots the room has
    for (const robots of [1, 2, 5, 9, 10, 14, 15, 20, 29, 30, 45, 100, 150]) {
        assert.deepEqual(multiCardPlan(30, robots), [], `${robots} robots`);
    }
    // The other rooms still have multi-card robots
    assert.equal(multiCardPlan(5, 5).length, 2);
    assert.equal(multiCardPlan(10, 15).length, 5);
    // A robot with no extra-card plan buys exactly 1 card
    const s = robotBuySetup();
    await s.manager.buyCardsForBot(30, s.engine, 'g1', 'bot_a', {}, new Set(), 1);
    assert.equal(s.purchased.cardIds.length, 1);
});

test('a robot buys the number of cards it was planned for, never over the room limit', async () => {
    for (const [stake, wanted, expected] of [[10, 5, 5], [10, 3, 3], [10, 1, 1], [30, 5, 4], [30, 4, 4], [50, 2, 2]]) {
        const s = robotBuySetup();
        await s.manager.buyCardsForBot(stake, s.engine, 'g1', 'bot_a', {}, new Set(), wanted);
        assert.equal(s.purchased.cardIds.length, expected, `${stake} birr, wanted ${wanted}`);
    }
});

test('a hot-card wave of robots buys in the first seconds, in every room; the rest keep normal timing', () => {
    const manager = new BotManager({}, {});
    const bots = Array.from({ length: 20 }, (_, i) => ({ telegramId: `bot_${i}` }));
    for (const stake of [5, 10, 30, 50, 100]) {
        const w = hotWaveFor(stake);
        const delays = [...manager.buyInDelays(stake, bots, 20).values()];
        assert.equal(delays.length, 20);
        const wave = Math.ceil(20 * w.share);
        const sortedDelays = [...delays].sort((a, b) => a - b);
        // The wave all buys within its window; normal robots buy from 2s, so
        // inside a wave window longer than 2s count at least.
        assert.ok(sortedDelays[wave - 1] < w.maxMs, `${stake} birr: hot wave size`);
        assert.ok(sortedDelays[0] >= w.minMs || sortedDelays[0] >= 2000, `${stake} birr: nobody before the wave starts`);
        if (w.maxMs <= 2000) {
            assert.equal(delays.filter(d => d < w.maxMs).length, wave, `${stake} birr: exact hot wave size`);
        }
        for (const d of sortedDelays.slice(wave)) {
            assert.ok(d >= Math.min(2000, w.minMs) && d < 38_000, `${stake} birr: ${d}ms`);
        }
    }
    // The other rooms keep the default wave
    assert.deepEqual(hotWaveFor(5), { share: HOT_WAVE_SHARE, minMs: 100, maxMs: HOT_WAVE_MAX_MS });
});

test('10 birr: a calmer wave — half the robots, from 1.5 to 5 seconds, nobody in the first 1.5 seconds', () => {
    const manager = new BotManager({}, {});
    const bots = Array.from({ length: 25 }, (_, i) => ({ telegramId: `bot_${i}` }));
    assert.deepEqual(hotWaveFor(10), { share: 0.5, minMs: 1500, maxMs: 5000 });
    for (let round = 0; round < 50; round++) {
        const delays = [...manager.buyInDelays(10, bots, 25).values()];
        assert.ok(delays.every(d => d >= 1500), 'no robot buys in the first 1.5 seconds');
        assert.ok(delays.filter(d => d < 2000).length < 25 * 0.5, 'far fewer than before buy in the first 2 seconds');
        const sorted = [...delays].sort((a, b) => a - b);
        assert.ok(sorted[Math.ceil(25 * 0.5) - 1] < 5000, 'the wave (13 robots) is in by 5 seconds');
    }
});

test('the hot-card wave is a different set of robots each round', () => {
    const manager = new BotManager({}, {});
    const bots = Array.from({ length: 30 }, (_, i) => ({ telegramId: `bot_${i}` }));
    const wave = () => [...manager.buyInDelays(5, bots, 30)].filter(([, d]) => d < HOT_WAVE_MAX_MS).map(([id]) => id).sort().join();
    const waves = new Set(Array.from({ length: 10 }, wave));
    assert.ok(waves.size > 1);
});

test('a robot that loses its card to another buyer picks again instead of sitting out', async () => {
    const s = robotBuySetup();
    let tries = 0;
    s.manager.purchaseBotCards = async () => (++tries < 3 ? LOST_RACE : true);
    assert.equal(await s.manager.buyCardsForBot(10, s.engine, 'g1', 'bot_a', {}, new Set()), true);
    assert.equal(tries, 3);

    // It gives up after 3 lost races, and never reports the race as a success
    tries = 0;
    s.manager.purchaseBotCards = async () => { tries++; return LOST_RACE; };
    assert.equal(await s.manager.buyCardsForBot(10, s.engine, 'g1', 'bot_a', {}, new Set()), false);
    assert.equal(tries, 3);

    // A cooldown card can't be swapped for another, so it is not retried
    tries = 0;
    assert.equal(await s.manager.buyCardsForBot(10, s.engine, 'g1', 'bot_a', {}, new Set(), false, ['7']), false);
    assert.equal(tries, 1);
});

test('in every room, including 30 and 50 birr, a cooldown card is bought at a random moment, not instantly', () => {
    const manager = new BotManager({}, {});
    for (const stake of [5, 10, 30, 50, 100]) {
        for (let i = 0; i < 50; i++) {
            const delay = manager.lockedCardDelayMs(stake);
            assert.ok(delay >= 2000 && delay < 38_000, `${stake} birr: ${delay}ms`);
        }
    }
});

