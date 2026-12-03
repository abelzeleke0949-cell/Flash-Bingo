// Ludo rules (ludo/rules.js). Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const r = require('../ludo/rules');

const board = (over = {}) => ({ 0: [-1, -1, -1, -1], 2: [-1, -1, -1, -1], ...over });

test('2-player tables play green and blue (opposite corners); 4-player use all seats', () => {
    assert.deepEqual(r.seatsFor(2), [1, 3]);
    assert.deepEqual(r.seatsFor(4), [0, 1, 2, 3]);
});

test('a token leaves base only with a 6', () => {
    for (let d = 1; d <= 5; d++) assert.deepEqual(r.legalMoves(board(), 0, d), []);
    assert.deepEqual(r.legalMoves(board(), 0, 6), [0, 1, 2, 3]);
    // All four are in base: one real choice, so it can be made automatically
    assert.deepEqual(r.distinctMoves(board(), 0, 6), [0]);
    const m = r.applyMove(board(), 0, 0, 6);
    assert.equal(m.to, 0);
    assert.equal(m.extraTurn, true);
});

test('track squares are shared: each seat starts 13 squares after the last', () => {
    assert.equal(r.trackSquare(0, 0), 0);
    assert.equal(r.trackSquare(2, 0), 26);
    assert.equal(r.trackSquare(2, 30), 4);       // wraps round the 52 squares
    assert.equal(r.trackSquare(0, 51), null);    // home column: off the shared track
    assert.equal(r.trackSquare(0, -1), null);
});

test('landing on an opponent sends it to base and gives another roll', () => {
    // Yellow at its pos 30 = square 4; red at 1 rolls 3 -> square 4
    const m = r.applyMove(board({ 0: [1, -1, -1, -1], 2: [30, -1, -1, -1] }), 0, 0, 3);
    assert.deepEqual(m.captured, [{ seat: 2, token: 0 }]);
    assert.equal(m.tokens[2][0], -1);
    assert.equal(m.extraTurn, true);
});

test('no capture on safe squares (starts and stars)', () => {
    // Yellow at its pos 34 = square 8 (a star); red at 5 rolls 3 -> square 8
    const star = r.applyMove(board({ 0: [5, -1, -1, -1], 2: [34, -1, -1, -1] }), 0, 0, 3);
    assert.deepEqual(star.captured, []);
    assert.equal(star.tokens[2][0], 34);
    // Yellow's own start square (26) is safe from red
    const start = r.applyMove(board({ 0: [24, -1, -1, -1], 2: [0, -1, -1, -1] }), 0, 0, 2);
    assert.deepEqual(start.captured, []);
});

test('home needs the exact roll', () => {
    const b = board({ 0: [53, -1, -1, -1] });
    assert.deepEqual(r.legalMoves(b, 0, 4), []);      // 57 would overshoot
    assert.deepEqual(r.legalMoves(b, 0, 3), [0]);
    const m = r.applyMove(b, 0, 0, 3);
    assert.equal(m.to, 56);
    assert.equal(m.reachedHome, true);
    assert.equal(m.extraTurn, true);
    assert.deepEqual(r.legalMoves({ 0: [56, -1, -1, -1] }, 0, 6), [1, 2, 3]); // a token home can't move
});

test(`quick Ludo: ${r.TOKENS_TO_WIN} tokens home wins`, () => {
    const b = board({ 0: [56, 55, -1, -1] });
    const m = r.applyMove(b, 0, 1, 1);
    assert.equal(m.won, true);
    assert.equal(r.applyMove(board({ 0: [55, 10, -1, -1] }), 0, 0, 1).won, false);
});

test('a plain move without a 6, capture or home ends the turn', () => {
    const m = r.applyMove(board({ 0: [3, -1, -1, -1] }), 0, 0, 4);
    assert.equal(m.to, 7);
    assert.equal(m.extraTurn, false);
});

test('timed-out move: capture first, then home, then out of base, then furthest', () => {
    // Token 0 can capture (yellow at square 4), token 1 is further along
    assert.equal(r.autoMove(board({ 0: [1, 20, -1, -1], 2: [30, -1, -1, -1] }), 0, 3), 0);
    // Token 1 can go home
    assert.equal(r.autoMove(board({ 0: [10, 53, -1, -1] }), 0, 3), 1);
    // Nothing special: the furthest token
    assert.equal(r.autoMove(board({ 0: [10, 20, -1, -1] }), 0, 2), 1);
    assert.equal(r.autoMove(board(), 0, 3), null);
});
