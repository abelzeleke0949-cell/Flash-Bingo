// Closed rooms (50 and 100 birr): rounds left open there are refunded once,
// real money back as balance and bonus money back as bonus.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const Game = require('../models/Game');
const walletService = require('../services/walletService');
const { STAKES } = require('../game/rooms');

test('the open rooms are 5, 10 and 30 birr', () => {
    assert.deepEqual(STAKES, [5, 10, 30]);
});

test('open rounds in closed rooms are refunded once, real and bonus money apart', async () => {
    const rounds = [
        {   // a 50 birr countdown: one player with 2 cards (1 real, 1 half bonus), one robot
            _id: 'r50', stakePerCard: 50, status: 'waiting', winners: [],
            cards: [
                { ownerId: 'p1', realFraction: 1 },
                { ownerId: 'p1', realFraction: 0.5 },
                { ownerId: 'bot_x', realFraction: 0 }
            ]
        },
        {   // a 100 birr round that was being played
            _id: 'r100', stakePerCard: 100, status: 'active', winners: [],
            cards: [{ ownerId: 'p2', realFraction: 1 }]
        },
        {   // has a winner already: may be partly paid, so left for a manual check
            _id: 'paid', stakePerCard: 100, status: 'settling', winners: [{ userId: 'p3' }],
            cards: [{ ownerId: 'p3', realFraction: 1 }]
        }
    ];
    const real = { find: Game.find, fou: Game.findOneAndUpdate, add: walletService.addBalance, bonus: walletService.addBonusBalance };
    let findFilter;
    Game.find = (filter) => {
        findFilter = filter;
        const q = { select: () => q, lean: async () => rounds.map(r => ({ ...r })) };
        return q;
    };
    // Closing is atomic: only the first call for a still-open round matches
    Game.findOneAndUpdate = (filter, update) => ({
        lean: async () => {
            const r = rounds.find(x => x._id === filter._id);
            if (!r || !filter.status.$in.includes(r.status) || r.winners.length) return null;
            const before = { ...r, cards: [...r.cards] };
            Object.assign(r, update.$set);
            return before;
        }
    });
    const credits = [];
    walletService.addBalance = async (id, amount) => { credits.push(['real', id, amount]); return { success: true }; };
    walletService.addBonusBalance = async (id, amount) => { credits.push(['bonus', id, amount]); return { success: true }; };
    // Loaded after the stubs so it picks them up
    delete require.cache[require.resolve('../services/roomRetirement')];
    const { refundClosedRoomRounds } = require('../services/roomRetirement');
    try {
        await refundClosedRoomRounds();
        assert.deepEqual(findFilter.stakePerCard, { $nin: [5, 10, 30] });
        assert.deepEqual(credits.sort(), [
            ['bonus', 'bot_x', 50],
            ['bonus', 'p1', 25],
            ['real', 'p1', 75],
            ['real', 'p2', 100]
        ]);
        assert.equal(rounds[0].status, 'finished');
        assert.equal(rounds[0].totalStake, 0);
        assert.deepEqual(rounds[0].cards, []);
        assert.equal(rounds[2].status, 'settling'); // untouched

        // A second run (e.g. the next restart) refunds nothing again
        credits.length = 0;
        await refundClosedRoomRounds();
        assert.deepEqual(credits, []);
    } finally {
        Game.find = real.find;
        Game.findOneAndUpdate = real.fou;
        walletService.addBalance = real.add;
        walletService.addBonusBalance = real.bonus;
        delete require.cache[require.resolve('../services/roomRetirement')];
    }
});
