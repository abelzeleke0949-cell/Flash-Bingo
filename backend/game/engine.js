const { EventEmitter } = require('events');
const crypto = require('crypto');
const Game = require('../models/Game');
const User = require('../models/User');
const RoomState = require('../models/RoomState');

// Card-selection countdown before each round, in seconds (all rooms).
// The robot fill timing in services/botManager.js is derived from this.
const COUNTDOWN_SECONDS = 45;
const CardLock = require('../models/CardLock');
const CardShuffle = require('../models/CardShuffle');
const { addBalance, creditWin } = require('../services/walletService');
const { payRoundCommissions } = require('../services/agentService');
const { recordBonusPlay } = require('../services/promotionService');
const { stripOldRoundCards } = require('../services/roundHistory');

// The round ends the moment the first valid bingo lands: there is no waiting
// window. Everyone else whose card is complete at that moment is found on the
// server (see tiedWinners) and shares the pot, without having to press BINGO.

// Gap between called numbers. Each voice is about 1.3s of speech (2.5s at
// most), so 2.7 seconds gives it enough time to finish before the next call.
const NUMBER_CALL_INTERVAL_MS = 2700;
const WIN_CLAIM_GRACE_MS = 1000; // extra time to press BINGO before the next number when a claim window is open

const round2 = (n) => Math.round(n * 100) / 100;

// House cut per room, as a fraction of the collected stake. The 5 birr room
// takes 40% (2 birr of every 5 birr card); every other room takes 20%.
const DEFAULT_COMMISSION_RATE = 0.2;
const COMMISSION_RATE_BY_STAKE = { 5: 0.4 };

function commissionRateFor(stake) {
    return COMMISSION_RATE_BY_STAKE[stake] ?? DEFAULT_COMMISSION_RATE;
}

// Completed lines needed to win in a room.
// Kept in step with the client's copy in utils/bingoWin.js — if they ever
// disagree the auto-play button fires on a pattern the server rejects, or the
// watch-mode rule shows the wrong count.
//   5 / 10 birr: 1 line, 30 birr: 2 lines, 50 birr: 3 lines, 100 birr: 4 lines
// Rooms where a real player and a robot who complete on the same number share
// the pot (both are paid). In other rooms the first type to claim keeps it.
// Stakes where a real player and a robot can share the same winning round:
// every room. A player and a robot whose cards complete on the same number
// split the pot, and both are paid. (A room left out of this set would go
// back to "the first type to claim keeps the pot": the WIN-GUARD in
// claimBingoCorrect and the CREDIT-GUARD in creditWinners.)
const SHARED_WIN_STAKES = new Set([5, 10, 30, 50, 100]);

function linesRequiredFor(stake) {
    if (stake === 5 || stake === 10) return 1;
    return stake === 30 ? 2 : stake === 50 ? 3 : 4;
}

// Most cards one player may hold in a round: 6 in the cheap rooms, 4 elsewhere
function maxCardsPerPlayer(stake) {
    return stake === 5 || stake === 10 ? 6 : 4;
}

// Commission is fixed FIRST as exactly the room's rate of the collected
// stake; whatever remains is the prize pool. This guarantees a consistent cut
// regardless of how many winners later split the pool.
function computeCommission(totalStake, rate = DEFAULT_COMMISSION_RATE) {
    const stake = round2(totalStake || 0);
    const commission = round2(stake * rate);
    return { commission, pool: round2(stake - commission) };
}

// Split pool into n cent-exact shares that sum to exactly `pool`
// (any leftover cents go to the first winners)
function splitEvenly(pool, n) {
    const count = Math.max(1, n);
    const cents = Math.round(pool * 100);
    const base = Math.floor(cents / count);
    const leftover = cents - base * count;
    return Array.from({ length: count }, (_, i) => (i < leftover ? base + 1 : base) / 100);
}

const BINGO_NUMBERS = {
    B: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    I: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    N: [31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    G: [46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60],
    O: [61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]
};

function getSeededRandom(arr, n, rng) {
    let result = new Array(n),
        len = arr.length,
        taken = new Array(len);
    if (n > len) throw new RangeError("getRandom: more elements taken than available");
    while (n--) {
        let x = Math.floor(rng() * len);
        result[n] = arr[x in taken ? taken[x] : x];
        taken[x] = --len in taken ? taken[len] : len;
    }
    return result;
}

// Cryptographically secure float in [0, 1) for the number draw. Math.random
// (V8 xorshift128+) can be reconstructed from enough observed outputs — and
// robot card picks broadcast some — which would let someone predict the call
// order. The crypto source can't be predicted that way. 48 random bits fit a
// double exactly, so the result is uniform in [0, 1).
function secureRandom() {
    return crypto.randomBytes(6).readUIntBE(0, 6) / 2 ** 48;
}

function getRandom(arr, n) {
    return getSeededRandom(arr, n, secureRandom);
}

// Random call order for all 75 numbers in which the same letter is never
// called twice in a row (players read runs like O74, O69, O63 as broken).
// Which number comes out of each letter is still fully random.
// `numbers` defaults to all 75; pass the numbers not yet called to reshuffle
// the rest of a round, with `lastLetter` (the letter called last) so the first
// new number doesn't repeat it.
function scatteredCallOrder(numbers = null, lastLetter = null) {
    const groups = {};
    if (numbers) {
        for (const n of numbers) (groups[n[0]] = groups[n[0]] || []).push(n);
        for (const letter in groups) groups[letter] = getRandom(groups[letter], groups[letter].length);
    } else {
        for (const letter in BINGO_NUMBERS) {
            groups[letter] = getRandom(BINGO_NUMBERS[letter], BINGO_NUMBERS[letter].length).map(n => `${letter}${n}`);
        }
    }

    const order = [];
    let last = lastLetter;
    for (;;) {
        const letters = Object.keys(groups).filter(l => groups[l].length > 0);
        if (letters.length === 0) break;
        const remaining = letters.reduce((sum, l) => sum + groups[l].length, 0);

        let choices = letters.filter(l => l !== last);
        if (choices.length === 0) choices = letters; // only that letter is left — unavoidable
        // A letter holding more than half of what's left has to go now, or it
        // would be forced back-to-back near the end.
        const crowded = choices.find(l => groups[l].length * 2 > remaining);
        if (crowded) choices = [crowded];

        // Pick a letter weighted by how many of its numbers are left
        let r = secureRandom() * choices.reduce((sum, l) => sum + groups[l].length, 0);
        let pick = choices[choices.length - 1];
        for (const l of choices) {
            r -= groups[l].length;
            if (r < 0) { pick = l; break; }
        }

        order.push(groups[pick].pop());
        last = pick;
    }
    return order;
}

// salt: the round's deck shuffle (Game.cardSalt). 0 keeps the original grid
// for each card number; any other value gives every card number a new one.
// Keep in sync with frontend/src/utils/cardGenerator.js.
function generateCard(ownerId, ownerName, cardId, salt = 0) {
    let rng = Math.random;
    let finalCardId = cardId !== undefined ? cardId.toString() : Math.random().toString(36).substring(7);

    if (cardId !== undefined) {
        let seed = parseInt(cardId, 10);
        if (isNaN(seed)) {
            // Generate a seed from the string
            seed = 0;
            for (let i = 0; i < finalCardId.length; i++) {
                seed = ((seed << 5) - seed) + finalCardId.charCodeAt(i);
                seed |= 0;
            }
        }
        // XOR then multiply by an odd constant is one-to-one, so no two card
        // numbers in a round share a grid
        if (salt) seed = Math.imul(seed ^ salt, 0x9E3779B1);

        // Mulberry32 deterministic PRNG
        rng = function() {
            let t = seed += 0x6D2B79F5;
            t = Math.imul(t ^ t >>> 15, t | 1);
            t ^= t + Math.imul(t ^ t >>> 7, t | 61);
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    // Generate a flat array of 25 strings (B1, I16, etc.)
    const b = getSeededRandom(BINGO_NUMBERS.B, 5, rng).map(n => `B${n}`);
    const i = getSeededRandom(BINGO_NUMBERS.I, 5, rng).map(n => `I${n}`);
    const n = getSeededRandom(BINGO_NUMBERS.N, 5, rng).map(num => `N${num}`);
    const g = getSeededRandom(BINGO_NUMBERS.G, 5, rng).map(num => `G${num}`);
    const o = getSeededRandom(BINGO_NUMBERS.O, 5, rng).map(num => `O${num}`);
    
    // Create card array (row by row for 5x5 grid)
    let numbers = [];
    for(let row=0; row<5; row++) {
        numbers.push(b[row], i[row], n[row], g[row], o[row]);
    }
    numbers[12] = 'FREE'; // Center space

    return {
        cardId: finalCardId,
        ownerId,
        ownerName,
        numbers,
        markedNumbers: ['FREE'],
        isWinner: false
    };
}

// Lines on a bingo card that pass through the FREE center (index 12).
// Indices are into the card's 25-element numbers array (row-major).
//   Diag1 (top-left → bottom-right): 0,6,12,18,24
//   Diag2 (top-right → bottom-left): 4,8,12,16,20
//   N column (column index 2):        2,7,12,17,22
const FREE_PASSING_LINE_INDICES = [
    [0, 6, 12, 18, 24],
    [4, 8, 12, 16, 20],
    [2, 7, 12, 17, 22],
];

/**
 * Build a rigged call sequence that guarantees the given card completes
 * the required number of lines within N calls, where N is randomly chosen
 * per round per room:
 *   5 / 10 birr (1 line needed):  5–15 calls
 *   30 birr     (2 lines needed): 16–20 calls
 *
 * For 1-line rooms: uses one FREE-passing line (4 must-call numbers).
 * For 2-line rooms: uses two FREE-passing lines (8 must-call numbers).
 * The completing number is always at sequence[N-1]. All fillers come from
 * the same bot card and are screened so they never complete the required
 * number of lines before the final call.
 *
 * @param {string[]} cardNumbers  25-element numbers array from generateCard()
 * @param {number}   linesNeeded  1 for 5/10 birr, 2 for 30 birr
 * @returns {{ sequence: string[], winNumber: string }}
 */
function buildRiggedSequence(cardNumbers, linesNeeded = 1) {
    // Call count range per room:
    //   1-line (5/10 birr): 17–19  → 17 + rand(0..2)
    //   2-line (30 birr):   16–19  → 16 + rand(0..3)
    //   (ceiling capped at 19: bot cards have 16 eligible fillers for 1-line
    //    and 12 for 2-line; the premature-win screen can reduce that further,
    //    so 19 is the highest call count all cards can reliably reach)
    const totalCalls = linesNeeded === 2
        ? 16 + Math.floor(Math.random() * 4)
        : 17 + Math.floor(Math.random() * 3);

    // All lines on the card — used to pick winning lines and screen fillers
    const ALL_LINES = [
        ...Array.from({ length: 5 }, (_, r) => [0,1,2,3,4].map(c => r*5+c)), // rows
        ...Array.from({ length: 5 }, (_, c) => [0,1,2,3,4].map(r => r*5+c)), // cols
        [0,6,12,18,24], [4,8,12,16,20],                                       // diagonals
        [0,4,20,24],                                                           // 4 corners
    ];

    // How many lines the calledSet already completes on this card
    function completedLineCount(calledSet) {
        return ALL_LINES.filter(line => line.every(i => calledSet.has(cardNumbers[i]))).length;
    }

    // Build must-call numbers:
    //   1-line: one FREE-passing line  → 4 non-FREE must-calls
    //   2-line: two FREE-passing lines → 8 non-FREE must-calls (no overlap)
    let mustCall;
    if (linesNeeded === 1) {
        const lineIdx = Math.floor(Math.random() * FREE_PASSING_LINE_INDICES.length);
        mustCall = FREE_PASSING_LINE_INDICES[lineIdx]
            .map(i => cardNumbers[i])
            .filter(n => n !== 'FREE');
    } else {
        // Fisher-Yates shuffle to pick 2 of the 3 FREE-passing lines uniformly
        const idxPool = [0, 1, 2];
        const i0 = Math.floor(Math.random() * 3);
        [idxPool[0], idxPool[i0]] = [idxPool[i0], idxPool[0]];
        const i1 = 1 + Math.floor(Math.random() * 2);
        [idxPool[1], idxPool[i1]] = [idxPool[i1], idxPool[1]];
        const line1 = FREE_PASSING_LINE_INDICES[idxPool[0]].map(i => cardNumbers[i]).filter(n => n !== 'FREE');
        const line2 = FREE_PASSING_LINE_INDICES[idxPool[1]].map(i => cardNumbers[i]).filter(n => n !== 'FREE');
        mustCall = [...new Set([...line1, ...line2])];
    }

    // Pick the win number: must be a must-call number whose removal leaves the
    // remaining 7 must-calls completing FEWER than linesNeeded lines (i.e. it
    // is genuinely required to close the final line). Try candidates in random
    // order; fall back to the last one if all are equally necessary.
    const mustCallShuffled = mustCall.slice().sort(() => Math.random() - 0.5);
    let winNumber = mustCallShuffled[mustCallShuffled.length - 1]; // fallback
    for (const candidate of mustCallShuffled) {
        const without = new Set(['FREE', ...mustCall.filter(n => n !== candidate)]);
        if (completedLineCount(without) < linesNeeded) {
            winNumber = candidate;
            break;
        }
    }
    // earlyMustCall = all must-calls except the win number
    const earlyMustCall = mustCall.filter(n => n !== winNumber);

    const mustCallSet = new Set(mustCall);
    const cardNumberSet = new Set(cardNumbers); // all numbers on the bot's card

    // ── 1-LINE PATH (5 / 10 birr) ────────────────────────────────────────────
    // All fillers come from the bot's card. Collect every safe filler (those
    // that don't prematurely complete the line), then cap totalCalls to however
    // many are available.
    if (linesNeeded === 1) {
        const eligible = cardNumbers.filter(n => n !== 'FREE' && !mustCallSet.has(n));
        const pool = eligible.slice();
        const safeFillers = [];
        while (pool.length > 0) {
            const idx = Math.floor(Math.random() * pool.length);
            const candidate = pool.splice(idx, 1)[0];
            const testSet = new Set(['FREE', ...earlyMustCall, ...safeFillers, candidate]);
            if (completedLineCount(testSet) >= linesNeeded) continue;
            safeFillers.push(candidate);
        }
        const maxCalls = safeFillers.length + earlyMustCall.length + 1;
        const effectiveCalls = Math.min(totalCalls, maxCalls);
        const fillerCount = (effectiveCalls - 1) - earlyMustCall.length;
        const fillers = safeFillers.slice(0, fillerCount);

        const firstN = [...earlyMustCall, ...fillers];
        for (let i = firstN.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [firstN[i], firstN[j]] = [firstN[j], firstN[i]];
        }
        return { sequence: [...firstN, winNumber], winNumber };
    }

    // ── 2-LINE PATH (30 birr) ─────────────────────────────────────────────────
    // Slot breakdown (totalCalls = 16–19):
    //   • 8 early must-calls  (always, from the 2 winning lines)
    //   • 3–4 card fillers    (from bot's card, screened — so the winner's card
    //                          shows ~11–12 marked cells, not suspiciously sparse)
    //   • remaining = neutrals (numbers NOT on the bot's card at all — spread
    //                          across the board so other players' cards also fill
    //                          up, making the win look natural)
    //   • 1 win number        (last slot, closes the 2nd line)

    // Step 1: pick 3–4 safe card fillers
    const cardFillerTarget = 3 + Math.floor(Math.random() * 2); // 3 or 4
    const eligibleCard = cardNumbers.filter(n => n !== 'FREE' && !mustCallSet.has(n));
    const cardPool = eligibleCard.slice();
    const cardFillers = [];
    while (cardPool.length > 0 && cardFillers.length < cardFillerTarget) {
        const idx = Math.floor(Math.random() * cardPool.length);
        const candidate = cardPool.splice(idx, 1)[0];
        const testSet = new Set(['FREE', ...earlyMustCall, ...cardFillers, candidate]);
        if (completedLineCount(testSet) >= linesNeeded) continue;
        cardFillers.push(candidate);
    }

    // Step 2: how many neutral slots are needed
    // slots before win = totalCalls - 1 = earlyMustCall(7) + cardFillers + neutrals
    const neutralCount = (totalCalls - 1) - earlyMustCall.length - cardFillers.length;

    // Step 3: pick neutral numbers — valid bingo numbers NOT on the bot's card
    // Build the full 1–75 pool as "Letter+number" strings, excluding anything
    // already on the bot's card or already chosen
    const usedSet = new Set([...mustCall, ...cardFillers, 'FREE']);
    const neutralPool = [];
    for (const [letter, nums] of Object.entries(BINGO_NUMBERS)) {
        for (const n of nums) {
            const str = `${letter}${n}`;
            if (!cardNumberSet.has(str) && !usedSet.has(str)) {
                neutralPool.push(str);
            }
        }
    }
    // Shuffle the neutral pool and take what we need
    for (let i = neutralPool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [neutralPool[i], neutralPool[j]] = [neutralPool[j], neutralPool[i]];
    }
    const neutrals = neutralPool.slice(0, neutralCount);

    // Step 4: shuffle all non-winning slots together so neutrals and card
    // numbers are fully interleaved — no visible pattern
    const firstN = [...earlyMustCall, ...cardFillers, ...neutrals];
    for (let i = firstN.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [firstN[i], firstN[j]] = [firstN[j], firstN[i]];
    }

    return { sequence: [...firstN, winNumber], winNumber };
}

// Every room sells cards 1..TOTAL_CARDS
const TOTAL_CARDS = 500;
// Card cooldown: a card number that wins REPEAT_WINS_TO_LOCK times within
// REPEAT_WIN_WINDOW_ROUNDS rounds in a room is locked there for the next
// CARD_COOLDOWN_ROUNDS rounds. Players can't pick it — a robot holds and
// plays it instead (see BotManager.holdLockedCards), so it looks and pays
// like any taken card. When the lock ends its win history starts fresh.
// 1 = a card is locked right after any win, so the same card number can't
// win back-to-back (with 2, a card could win twice before the lock started).
const REPEAT_WINS_TO_LOCK = 1;
const REPEAT_WIN_WINDOW_ROUNDS = 20;
const CARD_COOLDOWN_ROUNDS = 5;
// Rooms with no card cooldown: a winning card is free for anyone to pick
// next round, and no robot takes it.
const NO_COOLDOWN_STAKES = new Set([5, 30, 50]);

function cardCooldownEnabled(stake) {
    return !NO_COOLDOWN_STAKES.has(stake);
}

// The one accepted spelling of a card number: a whole number 1..TOTAL_CARDS
// as a plain decimal string ("7", never "07", "7x" or 7.0). generateCard
// seeds from parseInt, so without this "07" would be a second copy of card 7
// that another account could hold at the same time.
// Returns null for anything else.
function normalizeCardId(raw) {
    let n;
    if (typeof raw === 'number') n = raw;
    else if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) n = Number(raw);
    else return null;
    if (!Number.isInteger(n) || n < 1 || n > TOTAL_CARDS) return null;
    return String(n);
}

// Ensure at least one game exists and is 'waiting' for a specific stake
async function ensureWaitingGame(stake) {
    let game = await Game.findOne({ status: 'waiting', stakePerCard: stake });
    if (!game) {
        // A new round deals from the current shuffle; a round already waiting
        // keeps the one it was created with, so a shuffle starts next round
        const shuffle = await CardShuffle.findOne({ key: 'current' }).lean();
        game = new Game({ status: 'waiting', stakePerCard: stake, cardSalt: shuffle?.salt || 0 });
        await game.save();
    }
    return game;
}

class GameEngine extends EventEmitter {
    constructor(io, stake) {
        super();
        this.io = io;
        this.stake = stake || 10;
        this.currentGameId = null;
        this.timer = null;
        this.settleTimer = null;
        this.countdown = 0;
        this.state = 'IDLE'; // IDLE, COUNTDOWN, PLAYING
        this.availableNumbers = [];
        this.riggedSequence = null;   // 7-call guarantee (5 / 10 birr rooms)
        this.lastCalledNumber = null; // letter rule for an admin reshuffle
        this.softLocks = new Map();
        // Card cooldown: this room's round counter (RoomState.round) and the
        // card numbers still locked for it, loaded at the start of each round
        this.round = 0;
        this.lockedCards = new Set();
        // Locked cards players are allowed to see as taken. A locked card looks
        // free (so nobody can tell it's locked) until its robot buys it or a
        // player tries to take it — see revealLockedCard.
        this.revealedLocks = new Set();
        this.creditedUsers = new Set(); // winner userIds already credited this game
        // Prize pool from the last getGameState() call, cached so the all-rooms
        // snapshot in index.js can read it synchronously without a DB hit.
        // Always a number, never undefined — JSON.stringify drops undefined keys,
        // which would make that snapshot's change-detection compare inconsistent
        // object shapes between rooms.
        this.lastPool = 0;
        this.setup();
    }

    async setup() {
        // New round, new pot — don't let the room list advertise the finished
        // round's pool. Deliberately only here: startCountdown() is also
        // re-entered for the *same* game when a round restarts for lack of
        // players, and zeroing there would blink a real pool to 0 every 45s.
        this.lastPool = 0;
        this.riggedSequence = null;
        const game = await ensureWaitingGame(this.stake);
        this.currentGameId = game._id;
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
        this.creditedUsers.clear();
        for (const [_, lock] of this.softLocks) clearTimeout(lock.timeout);
        this.softLocks.clear();
        await this.loadCardLocks();
        this.startCountdown();
    }

    // Load which card numbers are still in their cooldown. A card locked in
    // round R stays locked for rounds R+1..R+CARD_COOLDOWN_ROUNDS
    // (unlockRound = R + CARD_COOLDOWN_ROUNDS; the upcoming round is
    // this.round + 1). A failure here only means no locks this round.
    async loadCardLocks() {
        try {
            const state = await RoomState.findOne({ stake: this.stake }).lean();
            this.round = state ? state.round : 0;
            if (!cardCooldownEnabled(this.stake)) {
                // Ignores any lock saved before this room's cooldown was turned off
                this.lockedCards = new Set();
                this.revealedLocks = new Set();
                return;
            }
            const locks = await CardLock.find({ stake: this.stake, unlockRound: { $gt: this.round } })
                .select('cardId').lean();
            this.lockedCards = new Set(locks.map(l => l.cardId));
            this.revealedLocks = new Set();
        } catch (err) {
            console.error(`[CardLock] Failed to load locks for room ${this.stake}:`, err.message);
        }
    }

    // Record this round's winning cards. A card that has now won
    // REPEAT_WINS_TO_LOCK times within REPEAT_WIN_WINDOW_ROUNDS rounds is
    // locked for the next CARD_COOLDOWN_ROUNDS rounds, and its win history
    // starts fresh. Never throws — the round is already settled.
    async recordCardWins(winners) {
        if (!cardCooldownEnabled(this.stake)) return;
        const round = this.round;
        for (const cardId of new Set((winners || []).map(w => w.cardId).filter(Boolean))) {
            try {
                const record = await CardLock.findOne({ stake: this.stake, cardId }).lean();
                // A win while the card is locked (its robot won) doesn't count:
                // the history starts fresh once the lock ends
                if (record && round <= (record.unlockRound || 0)) continue;

                const wins = [...(record?.winRounds || []), round]
                    .filter(r => round - r <= REPEAT_WIN_WINDOW_ROUNDS);
                const update = wins.length >= REPEAT_WINS_TO_LOCK
                    ? { winRounds: [], unlockRound: round + CARD_COOLDOWN_ROUNDS }
                    : { winRounds: wins };

                // Only this room's engine writes its records, one card at a time
                await CardLock.updateOne({ stake: this.stake, cardId }, { $set: update }, { upsert: true });
                if (update.unlockRound) {
                    this.lockedCards.add(cardId);
                    console.log(`[CardLock] Card ${cardId} won ${wins.length}x in ${REPEAT_WIN_WINDOW_ROUNDS} rounds in room ${this.stake} — locked for ${CARD_COOLDOWN_ROUNDS} rounds`);
                }
            } catch (err) {
                console.error(`[CardLock] Failed to record win for card ${cardId} in room ${this.stake}:`, err.message);
            }
        }
    }

    startCountdown() {
        this.state = 'COUNTDOWN';
        this.countdown = COUNTDOWN_SECONDS; // seconds to buy cards (same for all rooms)

        console.log(`Starting countdown for game ${this.currentGameId}`);
        this.emit('countdownStarted', { gameId: this.currentGameId });

        clearTimeout(this.timer);

        // Self-scheduling timeout instead of setInterval: each tick waits for the
        // previous tick's DB/emit work to finish before scheduling the next one.
        // A plain setInterval(async () => ...) would fire again after 1s even if
        // the DB call from the prior tick was still pending (e.g. slow/laggy Mongo
        // connection), letting ticks overlap — this raced multiple concurrent
        // reads of `this.countdown`, could trip the <=0 branch more than once,
        // and fired startGame() several times for the same game (seen in prod
        // logs as "Starting game <id>" repeated back-to-back), which reset the
        // shuffled number pool and leaked duplicate call-number timers — the
        // root cause of drawn numbers failing to show up reliably for players.
        const tick = async () => {
            this.countdown--;
            try {
                this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
            } catch (err) {
                console.error('[Countdown] Failed to emit gameState:', err.message);
            }

            if (this.countdown <= 0) {
                const game = await Game.findById(this.currentGameId);
                const uniquePlayers = new Set(game.cards.map(c => c.ownerId)).size;

                // Require at least 2 unique players to start a multiplayer competition
                if (uniquePlayers >= 2) {
                    await this.startGame();
                } else {
                    console.log('Not enough players to start. Restarting countdown...');
                    // Reset countdown so players have more time to join
                    this.startCountdown();
                }
                return; // startGame()/startCountdown() now owns this.timer
            }

            this.timer = setTimeout(tick, 1000);
        };
        this.timer = setTimeout(tick, 1000);
    }

    async startGame() {
        // Idempotency guard: if startCountdown ever manages to invoke this twice
        // for the same game (e.g. a slow DB round-trip during the transition),
        // only the first call should actually start play.
        if (this.state === 'PLAYING' || this.state === 'SETTLING') return;

        console.log(`Starting game ${this.currentGameId}`);
        this.state = 'PLAYING';
        const game = await Game.findById(this.currentGameId);
        game.status = 'active';
        game.startTime = new Date();

        // Populate available numbers. Reversed because callNextNumber() pops
        // from the end, so the first number in the order is called first.
        this.availableNumbers = scatteredCallOrder().reverse();
        this.lastCalledNumber = null;

        await game.save();

        // Who is really in this round — a robot shortfall shows up here
        const robotCards = game.cards.filter(c => String(c.ownerId).startsWith('bot_'));
        const playerCards = game.cards.length - robotCards.length;
        const robots = new Set(robotCards.map(c => c.ownerId)).size;
        const players = new Set(game.cards.map(c => c.ownerId)).size - robots;
        console.log(`[Round] ${this.stake} birr: robots in round ${robots} (${robotCards.length} cards), players ${players} (${playerCards} cards)`);

        // ── RIGGED SEQUENCE (5 ብር, 10 ብር and 30 ብር rooms) ────────────────────
        // Pick one random bot card and build a sequence that completes the
        // room's required lines within a randomly chosen call count:
        //   5 / 10 birr (1 line):  5–15 calls
        //   30 birr     (2 lines): 16–20 calls
        // If no bots are present the round falls back to normal unlimited calling.
        this.riggedSequence = null;
        if (this.stake === 5 || this.stake === 10 || this.stake === 30) {
            const botCards = game.cards.filter(c => c.ownerId && String(c.ownerId).startsWith('bot_'));
            // Pick a RANDOM bot card each round so no single card number wins every time
            const botCard = botCards.length > 0
                ? botCards[Math.floor(Math.random() * botCards.length)]
                : null;
            if (botCard) {
                const linesNeeded = linesRequiredFor(this.stake); // 1 for 5/10, 2 for 30
                const rig = buildRiggedSequence(botCard.numbers, linesNeeded);
                this.riggedSequence = { remaining: [...rig.sequence], winNumber: rig.winNumber };
                this.availableNumbers = []; // rigged sequence drives all calls
            }
        }
        // ───────────────────────────────────────────────────────────────────────

        // Who played this round, and with how much real money — the daily
        // streak and weekly cashback (services/rewardsService.js) listen
        this.emit('roundStarted', {
            gameId: game._id,
            stakePerCard: game.stakePerCard,
            startTime: game.startTime,
            cards: game.cards.map(c => ({ ownerId: c.ownerId, realFraction: c.realFraction }))
        });

        // Count this round for the card cooldown. Only rounds that actually
        // start count — a countdown restarted for lack of players doesn't.
        try {
            const state = await RoomState.findOneAndUpdate(
                { stake: this.stake },
                { $inc: { round: 1 } },
                { upsert: true, returnDocument: 'after' }
            );
            this.round = state.round;
        } catch (err) {
            console.error(`[CardLock] Failed to advance round counter for room ${this.stake}:`, err.message);
        }

        // Broadcast the transition to 'active' — clients gate marking on this status,
        // and without this emit their cached state stays stuck on 'waiting'
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());

        clearTimeout(this.timer);
        // Same self-scheduling pattern as the countdown — waits for each
        // callNextNumber() DB round-trip to finish before queuing the next one,
        // so slow-DB ticks can never overlap and race on `this.availableNumbers`.
        const callLoop = async () => {
            await this.callNextNumber();
            if (this.state === 'PLAYING') {
                this.timer = setTimeout(callLoop, NUMBER_CALL_INTERVAL_MS);
            }
        };
        this.timer = setTimeout(callLoop, NUMBER_CALL_INTERVAL_MS);

        // Agent commission is earned once the round has really started. Not
        // awaited, and payRoundCommissions never throws, so a payout problem
        // can't delay or break the round.
        payRoundCommissions(this.currentGameId);
        // Same for counting cards toward a first-deposit bonus's play requirement
        recordBonusPlay(this.currentGameId);
    }

    async callNextNumber() {
        // If a rigged sequence is active (5 / 10 birr rooms with bots), pop from
        // it. When the sequence empties, availableNumbers is already [] so the
        // next call hits the length === 0 guard and fires endGame() naturally.
        // If no rigged sequence (no bots, or 30 birr room), use the normal pool.
        if (!this.riggedSequence && this.availableNumbers.length === 0) {
            await this.endGame();
            return;
        }

        // If someone is inside a claim window, hold the next number back a little
        // so a fast human still has time to tap and press BINGO. A winning claim
        // during this pause freezes the board (state leaves PLAYING).
        const hasOpenWindow = await Game.exists({
            _id: this.currentGameId,
            cards: { $elemMatch: { winWindowStartDrawCount: { $ne: null } } }
        });
        if (hasOpenWindow) {
            await new Promise(resolve => setTimeout(resolve, WIN_CLAIM_GRACE_MS));
            if (this.state !== 'PLAYING') return;
        }

        const game = await Game.findById(this.currentGameId);
        // Board is frozen once a bingo claim opens the settlement window
        if (!game || game.status !== 'active') return;

        // Claim windows opened by the previous call end here. A late BINGO
        // still wins; the window only sets the pause before the next call.
        await this.closeOpenWinWindows();

        // A claim can land while the windows above were being lapsed. Only
        // add the next number if the board is still open — checked in the
        // same atomic write — otherwise a number would be called after the
        // board froze, and only players still allowed to mark could use it.
        if (this.state !== 'PLAYING') return;
        // Choose the next number: rigged sequence (5/10 birr with bots) or
        // the normal random pool.
        let number;
        if (this.riggedSequence && this.riggedSequence.remaining.length > 0) {
            number = this.riggedSequence.remaining.shift();
            // Once the last rigged number is consumed, leave availableNumbers = []
            // so the NEXT callNextNumber() hits the endGame() guard above.
        } else {
            if (this.availableNumbers.length === 0) {
                await this.endGame();
                return;
            }
            number = this.availableNumbers[this.availableNumbers.length - 1];
        }
        const updated = await Game.findOneAndUpdate(
            { _id: this.currentGameId, status: 'active' },
            { $push: { drawnNumbers: number } },
            { returnDocument: 'after' }
        );
        if (!updated) return;
        // For the normal pool: remove the number by value (not pop()) so an
        // admin reshuffle racing this write can't drop a never-called number.
        // The rigged sequence uses shift() above, so nothing to remove here.
        if (!this.riggedSequence) {
            const calledAt = this.availableNumbers.lastIndexOf(number);
            if (calledAt !== -1) this.availableNumbers.splice(calledAt, 1);
        }
        this.lastCalledNumber = number;
        const drawnNumbers = updated.drawnNumbers;

        console.log(`Called number: ${number} in room ${this.stake}`);

        // The moment the called numbers complete a card's win requirement, that
        // card's one-call claim window opens (before the number is announced).
        await this.openWinWindowsFromDrawn(updated);

        // Someone won while this number was being saved: the round is over, so
        // it isn't announced
        if (this.state !== 'PLAYING') return;

        // Bots act on the new number BEFORE it is broadcast to human clients.
        // We await the bot handler here so their mark+claim DB writes are
        // already in-flight (and fast claims may already be landing in MongoDB)
        // before the socket packet is even sent to human devices over the network.
        // The hook is registered by BotManager at startup; if no hook is set
        // Broadcast the number to all players and robots at the same time.
        this.io.to(`room-${this.stake}`).emit('numberCalled', { number, drawnNumbers });
        this.emit('numberCalled', { gameId: this.currentGameId, number, drawnNumbers });

        // Robots process the number after it has been sent to players — no head-start.
        if (this.onBeforeNumberBroadcast) {
            this.onBeforeNumberBroadcast({ gameId: this.currentGameId, number, drawnNumbers });
        }

        // We do NOT check for auto-win because user must mark numbers and then claim bingo.
        // We will expose an endpoint to claim bingo.
    }

    // Admin button: re-shuffle the numbers not yet called in the round being
    // played, from the next call on. Same random rules as the start of a
    // round. Only counts are returned — the order is never shown to anyone.
    reshuffleRemainingNumbers() {
        const remaining = this.availableNumbers.length;
        if (this.state !== 'PLAYING' || remaining === 0) {
            return { stake: this.stake, reshuffled: false, remaining };
        }
        const lastLetter = this.lastCalledNumber ? this.lastCalledNumber[0] : null;
        this.availableNumbers = scatteredCallOrder(this.availableNumbers, lastLetter).reverse();
        console.log(`[Reshuffle] room ${this.stake}: ${remaining} remaining numbers reshuffled by admin`);
        return { stake: this.stake, reshuffled: true, remaining };
    }

    // The number that completes a card's win requirement opens a claim window
    // lasting until the NEXT number is called; while one is open the next call
    // waits WIN_CLAIM_GRACE_MS longer. Called at the start of every call, this closes
    // every open window. Missing it costs nothing: the card can still claim
    // later with the room's normal line count. Each card is updated with a
    // targeted positional $set so it can never race/clobber a concurrent
    // mark-number write on a different card.
    async closeOpenWinWindows() {
        // ONE write, no read: every card with an open window is cleared by the
        // same update. Only winWindowStartDrawCount is touched, so it can't
        // clobber a concurrent mark write on any card.
        await Game.updateOne(
            { _id: this.currentGameId },
            { $set: { 'cards.$[c].winWindowStartDrawCount': null } },
            { arrayFilters: [{ 'c.winWindowStartDrawCount': { $ne: null } }] }
        );
    }

    // Opens the claim window for every card that the newest called number just
    // completed (called numbers plus FREE). A card that was already complete
    // before it doesn't get a new window, or an unclaimed card would slow every
    // remaining call by the grace pause.
    //
    // `game` is the round as the caller just wrote it (callNumber passes the
    // document its drawnNumbers write returned), which saves a read. Without
    // it, only the fields needed here are read.
    async openWinWindowsFromDrawn(game = null) {
        if (!game) {
            game = await Game.findById(
                this.currentGameId,
                { drawnNumbers: 1, 'cards.cardId': 1, 'cards.numbers': 1, 'cards.winWindowStartDrawCount': 1 },
                { lean: true }
            );
        }
        if (!game) return;

        const calledMarks = ['FREE', ...game.drawnNumbers];
        const calledBefore = calledMarks.slice(0, -1);

        const completedIds = game.cards
            .filter(card =>
                card.winWindowStartDrawCount == null &&
                this.fullCheckWin(card.numbers, calledMarks) &&
                !this.fullCheckWin(card.numbers, calledBefore)
            )
            .map(card => card.cardId);
        if (completedIds.length === 0) return;

        // ONE write for every card the number completed (card ids are unique
        // within a round). The null check is in the filter too, so a window
        // that's already open is never moved.
        await Game.updateOne(
            { _id: this.currentGameId },
            { $set: { 'cards.$[c].winWindowStartDrawCount': game.drawnNumbers.length } },
            { arrayFilters: [{ 'c.cardId': { $in: completedIds }, 'c.winWindowStartDrawCount': null }] }
        );
    }

    // Completed lines needed to win in this room — see linesRequiredFor()
    get linesRequired() {
        return linesRequiredFor(this.stake);
    }

    fullCheckWin(cardNumbers, markedNumbers) {
        const grid = Array(25).fill(false);
        markedNumbers.forEach(num => {
            const idx = cardNumbers.indexOf(num);
            if(idx !== -1) grid[idx] = true;
        });

        // Collect all completed lines (rows, cols, diagonals)
        const completedLines = [];

        // Check rows
        for(let i=0; i<5; i++) {
            if(grid[i*5] && grid[i*5+1] && grid[i*5+2] && grid[i*5+3] && grid[i*5+4]) {
                completedLines.push(`row${i}`);
            }
        }
        // Check cols
        for(let i=0; i<5; i++) {
            if(grid[i] && grid[i+5] && grid[i+10] && grid[i+15] && grid[i+20]) {
                completedLines.push(`col${i}`);
            }
        }
        // Check diagonals
        if(grid[0] && grid[6] && grid[12] && grid[18] && grid[24]) {
            completedLines.push('diag1');
        }
        if(grid[4] && grid[8] && grid[12] && grid[16] && grid[20]) {
            completedLines.push('diag2');
        }

        // The 4 corners count as one line in every room
        const hasFourCorners = grid[0] && grid[4] && grid[20] && grid[24];
        if (hasFourCorners) {
            completedLines.push('corners');
        }

        // Stake-specific win conditions (see linesRequired):
        // 5 / 10 birr: 1 line (4 corners alone wins)
        // 30 birr: 2 lines, 50 birr: 3 lines, 100 birr: 4 lines
        if (completedLines.length >= this.linesRequired) {
            return true;
        }

        return false;
    }

    // Return indexes (0-24) of ALL completed winning patterns on a card
    // For multi-line wins, this returns the union of all completed lines
    getWinningPatternIndexes(cardNumbers, markedNumbers) {
        const grid = Array(25).fill(false);
        markedNumbers.forEach(num => {
            const idx = cardNumbers.indexOf(num);
            if(idx !== -1) grid[idx] = true;
        });

        const allPatternIndexes = new Set();

        // Check rows
        for(let i=0; i<5; i++) {
            const row = [0,1,2,3,4].map(j => i*5+j);
            if(row.every(j => grid[j])) {
                row.forEach(idx => allPatternIndexes.add(idx));
            }
        }
        // Check cols
        for(let i=0; i<5; i++) {
            const col = [0,1,2,3,4].map(j => j*5+i);
            if(col.every(j => grid[j])) {
                col.forEach(idx => allPatternIndexes.add(idx));
            }
        }
        // Check diagonals
        const diag1 = [0,6,12,18,24];
        if(diag1.every(j => grid[j])) {
            diag1.forEach(idx => allPatternIndexes.add(idx));
        }
        const diag2 = [4,8,12,16,20];
        if(diag2.every(j => grid[j])) {
            diag2.forEach(idx => allPatternIndexes.add(idx));
        }
        // 4 corners — a line in every room, the same as fullCheckWin counts it,
        // so a win that used the corners shows them lit on the winner card
        const corners = [0,4,20,24];
        if(corners.every(j => grid[j])) {
            corners.forEach(idx => allPatternIndexes.add(idx));
        }

        return Array.from(allPatternIndexes).sort((a, b) => a - b);
    }

    // Build the public winner payload: identity + prize + the actual card with marks
    buildWinnerPayload(winnerRecord, game) {
        const card = game.cards.find(c => c.cardId === winnerRecord.cardId);
        let marks = card ? this.effectiveMarks(winnerRecord.userId, card, game.drawnNumbers) : [];
        // A tied player who hadn't marked the last number yet: show the card
        // with its called numbers, so the winning line is visible
        if (card && !this.fullCheckWin(card.numbers, marks)) {
            const called = new Set(['FREE', ...(game.drawnNumbers || [])]);
            marks = card.numbers.filter(n => called.has(n));
        }
        return {
            userId: winnerRecord.userId,
            cardId: winnerRecord.cardId,
            name: winnerRecord.name || 'Unknown',
            amount: winnerRecord.amount,
            ...(card ? {
                cardNumbers: card.numbers,
                markedNumbers: marks,
                winningPattern: this.getWinningPatternIndexes(card.numbers, marks)
            } : { cardNumbers: [], markedNumbers: [], winningPattern: [] })
        };
    }

    // The marks a card's win is judged and shown by. Robots mark every called
    // number, and they claim before their mark write lands (botManager), so
    // their marks are the card's called numbers plus FREE, not what's stored
    // yet. A player's marks are what they actually marked.
    effectiveMarks(userId, card, drawnNumbers) {
        if (!String(userId).startsWith('bot_')) return card.markedNumbers || [];
        const called = new Set(['FREE', ...(drawnNumbers || [])]);
        return card.numbers.filter(n => called.has(n));
    }

    // Everyone who shares the win besides `game.winners`: each other account
    // (player or robot) with a card the called numbers complete. One win per
    // account, the same as for claims. The board is frozen when this is used,
    // so the answer doesn't depend on who is quicker to tap or on their network.
    tiedWinners(game) {
        if (!SHARED_WIN_STAKES.has(this.stake)) return [];
        const seen = new Set((game.winners || []).map(w => String(w.userId)));
        const called = ['FREE', ...(game.drawnNumbers || [])];
        const tied = [];
        for (const card of game.cards || []) {
            if (seen.has(String(card.ownerId)) || !Array.isArray(card.numbers)) continue;
            if (!this.fullCheckWin(card.numbers, called)) continue;
            seen.add(String(card.ownerId));
            tied.push({ userId: card.ownerId, cardId: card.cardId, name: card.ownerName || 'Unknown' });
        }
        return tied;
    }

    async claimBingoCorrect(gameId, cardId, userId) {
        // First read for validation (read-only). Only the claimed card comes
        // back, not every card in the round — with a full room the whole
        // document is large, and every claim (robot or player) waits on it.
        const game = await Game.findById(
            gameId,
            { status: 1, drawnNumbers: 1, winners: 1, cards: { $elemMatch: { cardId, ownerId: userId } } },
            { lean: true }
        );
        if (!game) return { success: false, message: 'Game not found' };

        const card = (game.cards || []).find(c => c.cardId === cardId && c.ownerId === userId);

        if (game.status !== 'active' && game.status !== 'settling') {
            // Pressed BINGO just after the round ended with their card also
            // complete: they already share the win, so don't show an error
            if (game.status === 'finished' && (game.winners || []).length > 0 && card &&
                SHARED_WIN_STAKES.has(this.stake) &&
                this.fullCheckWin(card.numbers, ['FREE', ...(game.drawnNumbers || [])])) {
                return { success: true, message: 'BINGO!', pendingSettlement: true };
            }
            return { success: false, message: 'Game not active' };
        }

        if (!card) return { success: false, message: 'Card not found' };

        // Robots only: they always mark every called number, so their win is
        // judged on drawnNumbers directly — they claim before their mark write
        // lands (2 round-trips). Players are judged on their SAVED marks only:
        // a player's /mark-number has to land before their claim can win.
        const isBot = String(userId).startsWith('bot_');
        const marksForWinCheck = this.effectiveMarks(userId, card, game.drawnNumbers);

        if (!isBot) {
            const invalidMark = card.markedNumbers.find(n => n !== 'FREE' && !game.drawnNumbers.includes(n));
            if (invalidMark) return { success: false, message: 'Invalid marks found' };
        }

        if (!this.fullCheckWin(card.numbers, marksForWinCheck)) {
            console.log(`[BINGO MISS] userId=${userId} cardId=${cardId} - invalid claim, game continues.`);
            return { success: false, message: '1 ዝግ ይዝጉ' };
        }

        // --- Robot/player win guard (rooms NOT in SHARED_WIN_STAKES; today
        // every room shares, so this never triggers) ---
        // If the settlement window is already open, check whether the existing
        // winners are of the opposite type. In such a room a robot win
        // locks out every real player — the full pot goes to the robot.
        // Real-player-first wins likewise lock out robots in that room.
        // Other rooms (5 birr) allow mixed winners and skip this check.
        if (!SHARED_WIN_STAKES.has(this.stake) && game.status === 'settling' && (game.winners || []).length > 0) {
            const existingWinnerIsBot = String(game.winners[0].userId).startsWith('bot_');
            if (existingWinnerIsBot && !isBot) {
                // A robot already holds this win; real players are excluded.
                console.log(`[WIN-GUARD] Real player ${userId} blocked — robot winner already registered.`);
                // Record it so the admin dashboard can show this under "Won with robot, not paid".
                // Once per card: a player tapping BINGO again must not add another row
                // (with blockedAt in it, $addToSet saw every tap as a new entry).
                Game.updateOne(
                    { _id: gameId, 'blockedPlayers.cardId': { $ne: cardId } },
                    { $push: { blockedPlayers: { userId, name: card.ownerName || 'Unknown', cardId, reason: 'blocked', blockedAt: new Date() } } }
                ).catch(err => console.error(`[WIN-GUARD] Could not record blocked player ${userId}:`, err.message));
                return { success: false, message: 'Robot player won this round!' };
            }
            if (!existingWinnerIsBot && isBot) {
                // A real player already holds this win; robots are excluded.
                console.log(`[WIN-GUARD] Robot ${userId} blocked — real player winner already registered.`);
                return { success: false, message: 'Real player won this round!' };
            }
        }

        // Valid bingo. Atomically either end the round (first winner) or join as
        // an additional simultaneous winner. One win entry per user.
        const filter = { _id: gameId, status: { $in: ['active', 'settling'] }, 'winners.userId': { $ne: userId } };
        const update = {
            $push: {
                winners: {
                    userId,
                    cardId,
                    amount: 0, // set in finalizeSettlement
                    name: card.ownerName || 'Unknown'
                }
            }
        };
        if (game.status === 'active') update.$set = { status: 'settling' };

        // Only the winners come back, not the whole round
        const updatedGame = await Game.findOneAndUpdate(filter, update, {
            returnDocument: 'after',
            projection: { winners: 1 },
            lean: true
        });

        if (!updatedGame) {
            const current = await Game.findById(gameId, { status: 1, winners: 1 }, { lean: true });
            // Already a winner, or the round finished between the check above
            // and this write: this card is complete, so tiedWinners includes it
            const sharesWin = current && (current.winners.some(w => w.userId === userId) ||
                (SHARED_WIN_STAKES.has(this.stake) && current.status === 'finished' && current.winners.length > 0));
            if (sharesWin) {
                return { success: true, message: 'BINGO!', pendingSettlement: true };
            }
            return { success: false, message: 'Another player won first — game over!' };
        }

        // Freeze the board on the first valid claim: stop calling numbers
        if (this.state === 'PLAYING') {
            this.state = 'SETTLING';
            clearTimeout(this.timer);
            this.timer = null;
            // Discard the rigged sequence — a winner was found, no more calls needed
            this.riggedSequence = null;
        }

        // End the round now. finalizeSettlement adds everyone else who tied.
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => this.finalizeSettlement(), 0);

        // Instantly broadcast the winner's card to the whole room so every
        // player can see exactly how the bingo was made (marks + winning line)
        this.io.to(`room-${this.stake}`).emit('bingoClaimed', {
            userId,
            cardId,
            name: card.ownerName || 'Unknown',
            cardNumbers: card.numbers,
            markedNumbers: marksForWinCheck,
            winningPattern: this.getWinningPatternIndexes(card.numbers, marksForWinCheck)
        });

        // Tell the robots and offline play that the round was won
        if ((updatedGame.winners || []).length === 1) {
            this.emit('claimOpened', { gameId, drawnNumbers: game.drawnNumbers });
        }

        return { success: true, message: 'BINGO!', pendingSettlement: true };
    }

    // Build and broadcast the final results (all winners + their cards)
    async emitResults() {
        const game = await Game.findById(this.currentGameId);
        if (!game) return;

        const winnersData = game.winners.map(w => this.buildWinnerPayload(w, game));
        for (const w of winnersData) {
            const u = await User.findOne({ telegramId: w.userId });
            w.newBalance = u ? u.balance : w.amount;
        }
        this.io.to(`room-${this.stake}`).emit('gameEnded', { winners: winnersData });
    }

    async creditWinners() {
        const game = await Game.findById(this.currentGameId);
        if (!game || game.status !== 'finished') return;

        // Safety net: if any robot is in the winners list, skip crediting real players.
        // The gate in claimBingoCorrect() already prevents mixed winners, but this
        // double-checks in case a race slipped through.
        // Rooms in SHARED_WIN_STAKES (today: every room) allow mixed winners and
        // pay everyone; in any other room the robot would take the full pot.
        const sharedWinRoom = SHARED_WIN_STAKES.has(this.stake);
        const hasRobotWinner = !sharedWinRoom && game.winners.some(w => String(w.userId).startsWith('bot_'));
        const hasRealWinner  = game.winners.some(w => !String(w.userId).startsWith('bot_'));
        if (hasRobotWinner && hasRealWinner) {
            console.warn(`[CREDIT-GUARD] Mixed winners detected in game ${game._id} — skipping real player payouts.`);
        }

        for (const w of game.winners) {
            if (this.creditedUsers.has(String(w.userId))) continue;
            this.creditedUsers.add(String(w.userId));

            // If there are any robot winners, skip crediting real players entirely.
            if (hasRobotWinner && !String(w.userId).startsWith('bot_')) {
                console.warn(`[CREDIT-GUARD] Skipped real player payout: userId=${w.userId} game=${game._id}`);
                // Record it, so the admin dashboard can show this winner wasn't paid
                await Game.updateOne(
                    { _id: game._id },
                    { $set: { 'winners.$[w].notPaid': true } },
                    { arrayFilters: [{ 'w.userId': w.userId }] }
                ).catch(err => console.error(`[CREDIT-GUARD] Could not record unpaid winner ${w.userId}:`, err.message));
                continue;
            }

            // Find the winning card to get the realFraction stamped at purchase
            // time (how much of the card cost was real money vs bonus money).
            // Default to 0 (treat as bonus) if not present — safe for old games
            // created before this field existed.
            const winningCard = game.cards.find(c => c.cardId === w.cardId && c.ownerId === w.userId);
            const realFraction = winningCard?.realFraction ?? 0;

            const result = await creditWin(w.userId, w.amount, realFraction);
            if (result.success) {
                this.io.to(`room-${this.stake}`).emit('balanceUpdate', {
                    userId: w.userId,
                    balance: result.user.balance
                });
                // Counted against the player's week for cashback (rewardsService)
                this.emit('playerCredited', { userId: w.userId, amount: w.amount });
            }
        }
    }

    // A round a robot won: record every real player whose card was also complete
    // on the called numbers but who isn't among the winners, for the admin
    // dashboard's "Won with robot, not paid" tab. Robots claim within
    // milliseconds, so a player usually presses BINGO after the settlement
    // window has closed: that claim gets "Game not active" and left no record.
    // The board froze at the first claim, so these cards were complete on the
    // same call the robot won on (or earlier). Works the same in every room.
    //   reason 'blocked': pressed BINGO in the window, stopped by the win guard
    //   reason 'late':    card complete, BINGO not pressed before the round closed
    async recordMissedRealWins(game) {
        const winners = game.winners || [];
        if (!winners.some(w => String(w.userId).startsWith('bot_'))) return 0;
        const winnerIds = new Set(winners.map(w => String(w.userId)));
        const called = ['FREE', ...(game.drawnNumbers || [])];
        const seen = new Set();
        const missed = (game.cards || []).filter(c => {
            if (String(c.ownerId).startsWith('bot_') || winnerIds.has(String(c.ownerId))) return false;
            if (seen.has(c.cardId) || !Array.isArray(c.numbers) || !this.fullCheckWin(c.numbers, called)) return false;
            seen.add(c.cardId);
            return true;
        });
        if (missed.length === 0) return 0;
        // Each card at most once: a card the win guard already recorded keeps
        // its 'blocked' entry
        await Game.bulkWrite(missed.map(c => ({
            updateOne: {
                filter: { _id: game._id, 'blockedPlayers.cardId': { $ne: c.cardId } },
                update: { $push: { blockedPlayers: { userId: c.ownerId, name: c.ownerName || 'Unknown', cardId: c.cardId, reason: 'late', blockedAt: new Date() } } }
            }
        })), { ordered: false });
        console.log(`[WIN-GUARD] ${this.stake} birr game ${game._id}: ${missed.length} real player card(s) were complete when a robot won — not paid`);
        return missed.length;
    }

    // End the round: split the pot equally among everyone who won or tied
    async finalizeSettlement() {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;

        // Atomically finish the round exactly once; no claim can join after this
        const game = await Game.findOneAndUpdate(
            { _id: this.currentGameId, status: { $in: ['active', 'settling'] } },
            { $set: { status: 'finished' } },
            { returnDocument: 'after' }
        );
        if (!game) return;
        this.state = 'IDLE';
        this.riggedSequence = null;

        // Immediately tell clients the round is over — otherwise their gameState
        // stays stale at state:'PLAYING' until the next countdown tick, which made
        // the Lobby keep showing the "Watch" button (and hid the "preparing next
        // round" message) for the whole gap between rounds.
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());

        // Commission is locked at exactly the room's rate of the stake; the rest is split
        const rate = commissionRateFor(this.stake);
        const { commission, pool } = computeCommission(game.totalStake, rate);
        // Those who claimed, plus everyone else whose card is complete
        const everyone = [...game.winners, ...this.tiedWinners(game)];
        const winnerCount = Math.max(1, everyone.length);
        const shares = splitEvenly(pool, winnerCount);
        const winners = everyone.map((w, i) => ({
            userId: w.userId, cardId: w.cardId, name: w.name, amount: shares[i]
        }));
        game.winners = winners;

        if (winners.length > 0) {
            await Game.updateOne({ _id: game._id }, { $set: { winners } });
        }

        console.log(`[SETTLEMENT] Stake ${round2(game.totalStake)} birr — commission ${commission} birr (${Math.round(rate * 100)}%), pool ${pool} birr split by ${winnerCount} winner(s): ${shares.join(', ')}`);

        // Credit wallets FIRST so the results payload already carries each
        // winner's true post-payout balance — money arrives instantly.
        await this.creditWinners();
        await this.emitResults();
        this.emit('gameEnded', { gameId: game._id });
        // After the payouts, so it never delays them
        await this.recordMissedRealWins(game).catch(err =>
            console.error(`[WIN-GUARD] Could not record missed real-player wins for game ${game._id}:`, err.message));
        await this.recordCardWins(game.winners);
        this.trimRoundHistory();

        // Brief pause so the winner announcement is visible, then start the next round
        setTimeout(() => {
            this.setup();
        }, 3000);
    }

    // After every round: only this room's newest rounds keep their card lists
    // (see services/roundHistory.js). Not awaited and never throws, so a slow
    // or failed trim can't delay or break the next round.
    trimRoundHistory() {
        stripOldRoundCards(this.stake)
            .then(({ rounds }) => {
                if (rounds > 0) console.log(`[RoundHistory] room ${this.stake}: removed cards from ${rounds} old round(s)`);
            })
            .catch(err => console.error(`[RoundHistory] room ${this.stake}: trim failed:`, err.message));
    }

    async cancelAndRefund(gameId, userId, stake) {
        const game = await Game.findById(gameId);
        if (!game) return { success: false, message: 'Game not found' };
        if (this.state !== 'COUNTDOWN') return { success: false, message: 'Can only cancel during countdown' };

        // Get cards owned by this user
        const userCards = game.cards.filter(c => c.ownerId === userId);
        if (userCards.length === 0) return { success: false, message: 'No cards to refund' };

        // Check if there are other REAL (non-bot) players — bots filling the
        // room shouldn't strand a human's ability to back out during
        // countdown, since bots are meant to be invisible filler, not
        // "other players" from the human's perspective.
        const otherOwnerIds = [...new Set(game.cards.filter(c => c.ownerId !== userId).map(c => c.ownerId))];
        const otherRealPlayers = otherOwnerIds.length
            ? await User.countDocuments({ telegramId: { $in: otherOwnerIds }, isBot: { $ne: true } })
            : 0;
        if (otherRealPlayers > 0) return { success: false, message: 'Cannot cancel — other players have joined' };
        
        // Remove this player's cards in one atomic update, only while the round
        // hasn't started. Writing back the whole card list from the read above
        // (the old game.save()) could erase a card another player bought in
        // the meantime — after they had already paid for it.
        const perCard = game.stakePerCard || stake;
        let refundAmount = userCards.length * perCard;
        const before = await Game.findOneAndUpdate(
            { _id: gameId, status: 'waiting', 'cards.ownerId': userId },
            { $pull: { cards: { ownerId: userId } }, $inc: { totalStake: -refundAmount } },
            { returnDocument: 'before' }
        );
        if (!before) return { success: false, message: 'Can only cancel during countdown' };

        // If the player bought more cards between the read and the pull, those
        // were removed too — refund (and take out of the pot) every one of them.
        const removedCount = before.cards.filter(c => c.ownerId === userId).length;
        if (removedCount !== userCards.length) {
            const extra = (removedCount - userCards.length) * perCard;
            await Game.updateOne({ _id: gameId }, { $inc: { totalStake: -extra } });
            refundAmount += extra;
        }

        // Release all soft locks by user
        await this.releaseAllCards(userId);

        // Refund user
        const walletResult = await addBalance(userId, refundAmount);
        const newBalance = walletResult.success ? walletResult.user.balance : 0;
        
        // Emit updated game state
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
        
        return { success: true, refundAmount, newBalance };
    }

    // Admin-triggered: immediately pull a bot's card out of whatever round
    // it's currently sitting in (any state — waiting, active, or settling),
    // so deleting a bot from the dashboard takes effect right away instead
    // of only applying to the next round.
    async removeBotCard(telegramId) {
        if (!this.currentGameId) return;
        const game = await Game.findById(this.currentGameId);
        if (!game) return;

        // A robot can hold several cards — pull all of them and reduce the pot by each
        const cardCount = game.cards.filter(c => c.ownerId === telegramId).length;
        if (cardCount === 0) return;

        const amount = game.stakePerCard * cardCount;
        const before = await Game.findOneAndUpdate(
            { _id: this.currentGameId, 'cards.ownerId': telegramId },
            { $pull: { cards: { ownerId: telegramId } }, $inc: { totalStake: -amount } },
            { returnDocument: 'before' }
        );
        if (!before) return;

        // The stake leaves the pot, so it goes back to the robot's balance —
        // otherwise that (house) money would simply disappear.
        const removedCount = before.cards.filter(c => c.ownerId === telegramId).length;
        if (removedCount !== cardCount) {
            await Game.updateOne({ _id: this.currentGameId }, { $inc: { totalStake: -(removedCount - cardCount) * game.stakePerCard } });
        }
        const refund = removedCount * game.stakePerCard;
        if (refund > 0) {
            await addBalance(telegramId, refund).catch(err =>
                console.error(`[Engine] Refund to robot ${telegramId} failed (${refund}):`, err.message)
            );
        }

        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
    }

    async endGame() {
        clearTimeout(this.timer);
        clearTimeout(this.settleTimer);
        this.timer = null;
        this.settleTimer = null;
        this.state = 'IDLE';
        this.riggedSequence = null;
        
        const game = await Game.findById(this.currentGameId);
        game.status = 'finished';
        await game.save();

        // Immediately tell clients the round is over — see the matching comment
        // in finalizeSettlement() for why this can't wait for the next tick.
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());

        // Emit winner info (with the winning card + marked numbers) and updated balance for the frontend
        const winnersData = game.winners.map(w => this.buildWinnerPayload(w, game));
        // Attach each winner's fresh balance from DB
        for (const w of winnersData) {
            const u = await User.findOne({ telegramId: w.userId });
            w.newBalance = u ? u.balance : w.amount;
        }

        this.io.to(`room-${this.stake}`).emit('gameEnded', { winners: winnersData });
        this.emit('gameEnded', { gameId: game._id });
        this.trimRoundHistory();

        // Brief pause so the winner announcement is visible, then start the next round
        setTimeout(() => {
            this.setup();
        }, 3000);
    }

    async reserveCard(rawCardId, userId, cardLimit = null) {
        if (this.state !== 'COUNTDOWN') return false;
        const cardId = normalizeCardId(rawCardId);
        if (!cardId) return false;
        if (this.lockedCards.has(cardId)) {
            await this.revealLockedCard(cardId);
            return false;
        }
        if (this.softLocks.has(cardId)) {
            const existing = this.softLocks.get(cardId);
            if (existing.userId !== userId) return false;
            if (existing.timeout) clearTimeout(existing.timeout); // Clear old timeout if migrating
        }
        
        const limit = cardLimit ?? maxCardsPerPlayer(this.stake);
        let count = 0;
        for (const [_, lock] of this.softLocks) {
            if (lock.userId === userId) count++;
        }
        if (count >= limit && !this.softLocks.has(cardId)) return false;

        // No timeout - lock remains until game starts or user releases
        this.softLocks.set(cardId, { userId, timeout: null });
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
        return true;
    }

    // A player tried to take a locked card. To them it must look like someone
    // else just got it first: its robot (if any) buys it right now
    // (BotManager listens for 'lockedCardWanted'), and the card shows as
    // taken from here on, the same as any card another player bought.
    async revealLockedCard(cardId) {
        if (!this.lockedCards.has(cardId) || this.revealedLocks.has(cardId)) return;
        this.revealedLocks.add(cardId);
        this.emit('lockedCardWanted', { gameId: this.currentGameId, cardId });
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
    }

    // Card numbers in `cardIds` that someone other than `userId` has selected
    // (soft-locked) this countdown
    cardsHeldByOthers(cardIds, userId) {
        return cardIds.filter(cardId => {
            const lock = this.softLocks.get(String(cardId));
            return lock && lock.userId !== userId;
        });
    }

    async releaseCard(rawCardId, userId) {
        const cardId = normalizeCardId(rawCardId);
        const existing = this.softLocks.get(cardId);
        if (existing && existing.userId === userId) {
            clearTimeout(existing.timeout);
            this.softLocks.delete(cardId);
            this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
            return true;
        }
        return false;
    }

    async releaseAllCards(userId) {
        let changed = false;
        for (const [cardId, lock] of this.softLocks) {
            if (lock.userId === userId) {
                clearTimeout(lock.timeout);
                this.softLocks.delete(cardId);
                changed = true;
            }
        }
        if (changed) {
            this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
        }
        return changed;
    }

    async getGameState() {
        if (!this.currentGameId) return null;
        const game = await Game.findById(this.currentGameId).lean();
        const uniquePlayers = game.cards ? new Set(game.cards.map(c => c.ownerId)).size : 0;
        const hardTakenCards = game.cards ? game.cards.map(c => parseInt(c.cardId)) : [];
        const softTakenCards = Array.from(this.softLocks.keys()).map(c => parseInt(c));
        // Cooldown cards show as taken (red) from the start of the countdown,
        // like any other taken card, so nobody can pick them. Their robot
        // buys them at a random moment in the countdown (botManager.holdLockedCards).
        const cooldownCards = Array.from(this.lockedCards).map(c => parseInt(c, 10));
        const takenCards = Array.from(new Set([...hardTakenCards, ...softTakenCards, ...cooldownCards]));

        // Cached for buildRoomsStatus() in index.js, which has to stay synchronous
        // and DB-free. Every pot mutation is either followed by a getGameState()
        // (bot buys, refunds, admin bot removal) or picked up by the 1s countdown
        // tick (human buys), so this is at most 1s stale while cards are selling
        // and exact once the round is playing, since purchases are gated on the
        // game still being 'waiting'.
        const pool = computeCommission(game.totalStake, commissionRateFor(this.stake)).pool;
        this.lastPool = pool;

        return {
            id: game._id,
            status: game.status,
            state: this.state,
            countdown: this.countdown,
            totalStake: pool, // Display actual winning pot (stake minus the room's commission)
            rawTotalStake: game.totalStake,
            playersCount: uniquePlayers,
            cardsCount: game.cards ? game.cards.length : 0, // Total cards bought this round, vs playersCount (unique buyers)
            stakePerCard: game.stakePerCard,
            cardSalt: game.cardSalt || 0, // the mini app's card preview deals from this
            drawnNumbers: game.drawnNumbers,
            takenCards: takenCards
        };
    }
}

module.exports = { GameEngine, COUNTDOWN_SECONDS, cardCooldownEnabled, generateCard, buildRiggedSequence, ensureWaitingGame, normalizeCardId, computeCommission, commissionRateFor, linesRequiredFor, maxCardsPerPlayer, scatteredCallOrder, TOTAL_CARDS, CARD_COOLDOWN_ROUNDS, REPEAT_WINS_TO_LOCK, REPEAT_WIN_WINDOW_ROUNDS };
