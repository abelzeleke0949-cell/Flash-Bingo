// Deterministic bingo card generator — an exact port of the server's
// generateCard() in backend/game/engine.js (Mulberry32 PRNG seeded by cardId),
// so the preview shown during card selection matches the real dealt card.

const BINGO_RANGES = {
  B: Array.from({ length: 15 }, (_, i) => i + 1),
  I: Array.from({ length: 15 }, (_, i) => i + 16),
  N: Array.from({ length: 15 }, (_, i) => i + 31),
  G: Array.from({ length: 15 }, (_, i) => i + 46),
  O: Array.from({ length: 15 }, (_, i) => i + 61),
};

function getSeededRandom(arr, n, rng) {
  const result = new Array(n);
  let len = arr.length;
  const taken = new Array(len);
  let remaining = n;
  while (remaining--) {
    const x = Math.floor(rng() * len);
    result[remaining] = arr[x in taken ? taken[x] : x];
    taken[x] = --len in taken ? taken[len] : len;
  }
  return result;
}

function mulberry32(seed) {
  let s = seed;
  return function () {
    let t = (s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// salt: the round's deck shuffle (gameState.cardSalt); 0 = original grids
export function generateCardNumbers(cardId, salt = 0) {
  const idStr = String(cardId);

  let seed = parseInt(idStr, 10);
  if (Number.isNaN(seed)) {
    seed = 0;
    for (let i = 0; i < idStr.length; i++) {
      seed = (seed << 5) - seed + idStr.charCodeAt(i);
      seed |= 0;
    }
  }
  if (salt) seed = Math.imul(seed ^ salt, 0x9e3779b1);

  const rng = mulberry32(seed);
  const b = getSeededRandom(BINGO_RANGES.B, 5, rng).map((n) => `B${n}`);
  const i = getSeededRandom(BINGO_RANGES.I, 5, rng).map((n) => `I${n}`);
  const n = getSeededRandom(BINGO_RANGES.N, 5, rng).map((num) => `N${num}`);
  const g = getSeededRandom(BINGO_RANGES.G, 5, rng).map((num) => `G${num}`);
  const o = getSeededRandom(BINGO_RANGES.O, 5, rng).map((num) => `O${num}`);

  // Row-major interleave — identical to the server, index 12 is FREE
  const numbers = [];
  for (let row = 0; row < 5; row++) {
    numbers.push(b[row], i[row], n[row], g[row], o[row]);
  }
  numbers[12] = 'FREE';
  return numbers;
}
