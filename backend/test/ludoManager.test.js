// Ludo tables: matching, money, turns (ludo/ludoManager.js). Run with: npm test
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { LudoSettings, LudoTable } = require('../models/Ludo');
const walletService = require('../services/walletService');
const ludo = require('../ludo/ludoManager');

let wallets, saved, real, diceQueue, settings;
const q = (v) => ({ lean: async () => v });

beforeEach(() => {
    wallets = new Map([['a', 100], ['b', 100], ['c', 100], ['d', 100], ['poor', 5]]);
    saved = new Map();
    settings = { key: 'current', enabled: true, stakes: [10, 20, 50, 100], commissionPercent: 20 };
    diceQueue = [];
    real = {
        sFind: LudoSettings.findOne, tCreate: LudoTable.create, tUpdate: LudoTable.updateOne, tFind: LudoTable.find, tFou: LudoTable.findOneAndUpdate,
        deduct: walletService.deductBalance, add: walletService.addBalance, bonus: walletService.addBonusBalance, win: walletService.creditWin
    };
    LudoSettings.findOne = () => q(settings);
    let n = 0;
    LudoTable.create = async (doc) => { const id = `t${++n}`; saved.set(id, { ...doc, _id: id }); return { _id: id }; };
    LudoTable.updateOne = async (f, u) => { saved.set(f._id, { ...(saved.get(f._id) || {}), ...u.$set }); };
    walletService.deductBalance = async (id, amount) => {
        const bal = wallets.get(id) ?? 0;
        if (bal < amount) return { success: false, error: 'Insufficient balance' };
        wallets.set(id, bal - amount);
        return { success: true, user: { telegramId: id, username: id.toUpperCase() }, deductFromReal: amount, deductFromBonus: 0 };
    };
    walletService.addBalance = async (id, amount) => { wallets.set(id, (wallets.get(id) || 0) + amount); return { success: true }; };
    walletService.addBonusBalance = async (id, amount) => { wallets.set(id, (wallets.get(id) || 0) + amount); return { success: true }; };
    walletService.creditWin = async (id, amount) => { wallets.set(id, (wallets.get(id) || 0) + amount); return { success: true, user: { balance: wallets.get(id) } }; };
    ludo._reset({ dice: () => (diceQueue.length ? diceQueue.shift() : 1) });
});
afterEach(() => {
    LudoSettings.findOne = real.sFind; LudoTable.create = real.tCreate; LudoTable.updateOne = real.tUpdate;
    LudoTable.find = real.tFind; LudoTable.findOneAndUpdate = real.tFou;
    walletService.deductBalance = real.deduct; walletService.addBalance = real.add;
    walletService.addBonusBalance = real.bonus; walletService.creditWin = real.win;
    ludo._reset();
});

test('two players with the same stake and size are matched; the game starts and stakes are taken', async () => {
    const first = await ludo.join('a', 20, 2);
    assert.equal(first.table.status, 'waiting');
    assert.equal(wallets.get('a'), 80);
    // A different stake or size goes to another table
    const other = await ludo.join('c', 50, 2);
    assert.notEqual(other.table.id, first.table.id);
    const second = await ludo.join('b', 20, 2);
    assert.equal(second.table.id, first.table.id);
    assert.equal(second.table.status, 'playing');
    assert.deepEqual(second.table.players.map(p => p.seat).sort(), [1, 3]);
    assert.equal(second.table.pot, 40);
    assert.equal(second.table.phase, 'roll');
});

test('a full table never blocks anyone: the next players get a new table at the same stake, all playing at once', async () => {
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];
    for (const id of ids) wallets.set(id, 100);
    const joined = [];
    for (const id of ids) joined.push(await ludo.join(id, 20, 4));
    const tableIds = [...new Set(joined.map(j => j.table.id))];
    assert.equal(tableIds.length, 3);                        // 4 + 4 + 1
    assert.equal(ludo._table(tableIds[0]).status, 'playing');
    assert.equal(ludo._table(tableIds[1]).status, 'playing');
    assert.equal(ludo._table(tableIds[2]).status, 'waiting'); // p9 waits for 3 more
    assert.equal(ludo._table(tableIds[2]).players[0].telegramId, 'p9');
});

test('joining is refused: closed, unknown stake, wrong size, not enough money, already at a table', async () => {
    settings.enabled = false;
    assert.equal((await ludo.join('a', 20, 2)).error, 'CLOSED');
    settings.enabled = true;
    assert.equal((await ludo.join('a', 25, 2)).error, 'BAD_STAKE');
    assert.equal((await ludo.join('a', 20, 3)).error, 'BAD_SIZE');
    assert.equal((await ludo.join('poor', 20, 2)).error, 'INSUFFICIENT');
    await ludo.join('a', 20, 4);
    assert.equal((await ludo.join('a', 20, 2)).error, 'ALREADY_IN_TABLE');
    assert.equal(wallets.get('a'), 80);   // charged once
});

test('leaving a table before it starts refunds the stake', async () => {
    await ludo.join('a', 20, 4);
    await ludo.join('b', 20, 4);
    await ludo.leave('a');
    assert.equal(wallets.get('a'), 100);
    assert.equal(wallets.get('b'), 80);
    assert.equal(ludo.current('a'), null);
});

async function startTwoPlayer() {
    await ludo.join('a', 50, 2);
    const r = await ludo.join('b', 50, 2);
    const t = ludo._table(r.table.id);
    t.turnSeat = 1;                 // make 'a' (seat 1, green) go first
    t.phase = 'roll';
    return t;
}

test('a full game: winner gets 80% of the pot, the house keeps 20%', async () => {
    const t = await startTwoPlayer();
    // Put green two steps from winning: one token home, one on the last square
    t.tokens[1] = [56, 55, -1, -1];
    diceQueue.push(1);
    const r = await ludo.roll('a');
    assert.equal(r.table.status, 'finished');
    assert.equal(r.table.winnerSeat, 1);
    assert.equal(r.table.prize, 80);              // pot 100 - 20%
    assert.equal(wallets.get('a'), 50 + 80);
    assert.equal(wallets.get('b'), 50);
    assert.equal(saved.get(t.id).commission, 20);
});

test('turns: no move passes the turn; a 6 gives another roll; you can only act on your turn', async () => {
    const t = await startTwoPlayer();
    assert.equal((await ludo.roll('b')).error, 'NOT_YOUR_TURN');
    diceQueue.push(3);                            // all in base: no move
    let r = await ludo.roll('a');
    assert.equal(r.table.lastEvent.type, 'no-move');
    assert.equal(r.table.turnSeat, 3);
    // The roll stays on show after the turn moved on (the die isn't blanked)
    assert.equal(r.table.dice, null);
    assert.deepEqual(r.table.lastRoll, { seat: 1, value: 3 });
    diceQueue.push(6);                            // out of base (one real choice: automatic), roll again
    r = await ludo.roll('b');
    assert.equal(r.table.tokens[3][0], 0);
    assert.equal(r.table.turnSeat, 3);
    assert.equal(r.table.phase, 'roll');
    diceQueue.push(6);                            // now two choices: token on the track or another out of base
    r = await ludo.roll('b');
    assert.equal(r.table.phase, 'move');
    assert.equal((await ludo.move('b', 3)).table.tokens[3][3], 0);
    assert.equal((await ludo.move('a', 0)).error, 'NOT_YOUR_TURN');
});

test('a player who leaves a started game loses; the last player wins the pot', async () => {
    const t = await startTwoPlayer();
    await ludo.leave('b');
    const after = ludo._table(t.id);
    assert.equal(after.status, 'finished');
    assert.equal(after.winnerSeat, 1);
    assert.equal(wallets.get('a'), 50 + 80);
    assert.equal(wallets.get('b'), 50);            // stake lost
});

test('missing 3 turns in a row forfeits', async () => {
    const t = await startTwoPlayer();
    // 'a' never acts: each of their turns times out (roll 1, no move)
    for (let i = 0; i < 3; i++) {
        t.turnSeat = 1;
        t.phase = 'roll';
        t.acted = false;
        await ludo.onTimeout(t);
    }
    assert.equal(t.status, 'finished');
    assert.equal(t.winnerSeat, 3);
    assert.equal(wallets.get('b'), 50 + 80);
});

test('a restart cancels unfinished tables and refunds everyone still in them', async () => {
    const docs = [
        { _id: 'x', stake: 20, status: 'playing', players: [{ telegramId: 'a', realFraction: 1 }, { telegramId: 'b', realFraction: 0.5, left: false }, { telegramId: 'c', realFraction: 1, left: true }] }
    ];
    LudoTable.find = () => q(docs);
    let closed = 0;
    LudoTable.findOneAndUpdate = async () => (closed++ === 0 ? docs[0] : null);
    await ludo.refundUnfinishedTables();
    assert.equal(wallets.get('a'), 120);
    assert.equal(wallets.get('b'), 120);           // 10 real + 10 bonus
    assert.equal(wallets.get('c'), 100);           // had forfeited: no refund
    await ludo.refundUnfinishedTables();           // already closed: nothing twice
    assert.equal(wallets.get('a'), 120);
});

test('commission 0%: the winner gets the whole pot', async () => {
    settings.commissionPercent = 0;
    const t = await startTwoPlayer();
    t.tokens[1] = [56, 55, -1, -1];
    diceQueue.push(1);
    const r = await ludo.roll('a');
    assert.equal(r.table.prize, 100);
    assert.equal(wallets.get('a'), 50 + 100);
    assert.equal(saved.get(t.id).commission, 0);
});

test('commission lowered while a table is open: the lower rate applies when it finishes', async () => {
    const t = await startTwoPlayer();            // opened at 20%
    settings.commissionPercent = 0;
    await ludo.getSettings();                    // admin saves 0% (saveSettings reads it back)
    t.tokens[1] = [56, 55, -1, -1];
    diceQueue.push(1);
    const r = await ludo.roll('a');
    assert.equal(r.table.prize, 100);
    assert.equal(saved.get(t.id).commissionPercent, 0);
});

test('commission raised while a table is open: the table keeps its lower rate', async () => {
    settings.commissionPercent = 10;
    const t = await startTwoPlayer();            // opened at 10%
    settings.commissionPercent = 30;
    await ludo.getSettings();
    t.tokens[1] = [56, 55, -1, -1];
    diceQueue.push(1);
    const r = await ludo.roll('a');
    assert.equal(r.table.prize, 90);
});

test('no commission saved yet: 10% is taken', async () => {
    settings = null;
    assert.equal((await ludo.getSettings()).commissionPercent, 10);
});

test('commission 10%: the winner gets 90% of the pot', async () => {
    settings.commissionPercent = 10;
    const t = await startTwoPlayer();
    t.tokens[1] = [56, 55, -1, -1];
    diceQueue.push(1);
    const r = await ludo.roll('a');
    assert.equal(r.table.prize, 90);             // pot 100 - 10%
    assert.equal(wallets.get('a'), 50 + 90);
    assert.equal(saved.get(t.id).commission, 10);
});
