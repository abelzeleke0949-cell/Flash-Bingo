// Card shuffle tests. Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { generateCard, TOTAL_CARDS } = require('../game/engine');

// The mini app's preview generator, which must deal exactly what the server deals
const loadPreview = () => import(pathToFileURL(path.join(__dirname, '../../frontend/src/utils/cardGenerator.js')).href);
const grid = (cardId, salt) => generateCard('p', 'P', String(cardId), salt).numbers.join(',');

test('salt 0 keeps every card\'s original grid', () => {
    for (const id of [1, 7, 10, 250, TOTAL_CARDS]) {
        assert.equal(grid(id, 0), grid(id));
    }
});

test('a shuffle gives the low card numbers new grids', () => {
    const salt = 123456789;
    for (let id = 1; id <= 10; id++) assert.notEqual(grid(id, salt), grid(id, 0));
});

test('within one shuffle every card number has its own grid', () => {
    const seen = new Set();
    for (let id = 1; id <= TOTAL_CARDS; id++) seen.add(grid(id, 987654321));
    assert.equal(seen.size, TOTAL_CARDS);
});

test('the mini app preview matches the dealt card, shuffled or not', async () => {
    const { generateCardNumbers } = await loadPreview();
    for (const salt of [0, 1, 123456789, 2 ** 31 - 1]) {
        for (const id of [1, 2, 10, 77, TOTAL_CARDS]) {
            assert.deepEqual(generateCardNumbers(id, salt), generateCard('p', 'P', String(id), salt).numbers);
        }
    }
});
