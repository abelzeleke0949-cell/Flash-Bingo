/**
 * Ludo rules — pure functions, no money, no database (ludoManager.js runs the
 * tables). Quick Ludo: the first player with TOKENS_TO_WIN tokens home wins.
 *
 * Board: a 52-square track shared by everyone. Seat s (0 red, 1 green,
 * 2 yellow, 3 blue) enters the track at START[s] = 13 * s. 2-player tables
 * use seats 1 and 3 (green and blue, opposite corners).
 *
 * A token's position is its own progress:
 *   -1      in base
 *   0..50   on the track (square (START[seat] + pos) % 52)
 *   51..55  on its home column
 *   56      home (finished)
 *
 *  - A 6 brings a token out of base (to 0).
 *  - Exact roll needed to reach home (56).
 *  - Landing on a track square that isn't safe sends every opponent token
 *    there back to base. Safe: the 4 start squares and the 4 star squares.
 *  - Another roll after a 6, a capture, or a token reaching home.
 *  - Three 6s in a row: the turn is lost.
 */

const TRACK = 52;
const HOME_COLUMN_START = 51;
const HOME = 56;
const BASE = -1;
const TOKENS = 4;
const TOKENS_TO_WIN = 2;
const START = [0, 13, 26, 39];
const SAFE = new Set([0, 13, 26, 39, 8, 21, 34, 47]);
const COLORS = ['red', 'green', 'yellow', 'blue'];

// 2-player tables play green and blue (opposite corners, so neither player
// starts nearer the other); 4-player tables use every colour
function seatsFor(size) {
    return size === 2 ? [1, 3] : [0, 1, 2, 3];
}

// The square on the shared track, or null when not on it
function trackSquare(seat, pos) {
    if (pos < 0 || pos >= HOME_COLUMN_START) return null;
    return (START[seat] + pos) % TRACK;
}

function newBoard(seats) {
    const tokens = {};
    for (const s of seats) tokens[s] = Array(TOKENS).fill(BASE);
    return tokens;
}

// Where token `i` of `seat` ends up with `dice`, or null if it can't move
function target(pos, dice) {
    if (pos === HOME) return null;
    if (pos === BASE) return dice === 6 ? 0 : null;
    const to = pos + dice;
    return to > HOME ? null : to;
}

// Token indexes of `seat` that can move with `dice`
function legalMoves(tokens, seat, dice) {
    return tokens[seat].map((pos, i) => (target(pos, dice) === null ? -1 : i)).filter(i => i >= 0);
}

// Legal moves that lead to different results (tokens on the same square are
// interchangeable) — one choice means the move can be made automatically
function distinctMoves(tokens, seat, dice) {
    const seen = new Set();
    return legalMoves(tokens, seat, dice).filter(i => {
        const key = tokens[seat][i];
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/**
 * Moves token `i` of `seat`. Returns a new board and what happened:
 * { tokens, from, to, captured: [{ seat, token }], reachedHome, extraTurn, won }
 */
function applyMove(tokens, seat, i, dice) {
    const from = tokens[seat][i];
    const to = target(from, dice);
    if (to === null) throw new Error('Illegal move');
    const next = {};
    for (const s of Object.keys(tokens)) next[s] = [...tokens[s]];
    next[seat][i] = to;

    const captured = [];
    const square = trackSquare(seat, to);
    if (square !== null && !SAFE.has(square)) {
        for (const s of Object.keys(next)) {
            const other = Number(s);
            if (other === seat) continue;
            next[s].forEach((p, j) => {
                if (trackSquare(other, p) === square) {
                    next[s][j] = BASE;
                    captured.push({ seat: other, token: j });
                }
            });
        }
    }
    const reachedHome = to === HOME;
    const won = next[seat].filter(p => p === HOME).length >= TOKENS_TO_WIN;
    return { tokens: next, from, to, captured, reachedHome, extraTurn: dice === 6 || captured.length > 0 || reachedHome, won };
}

// The move a timed-out player makes: capture, then reach home, then leave
// base, then the token furthest along
function autoMove(tokens, seat, dice) {
    const moves = legalMoves(tokens, seat, dice);
    if (moves.length === 0) return null;
    const score = (i) => {
        const r = applyMove(tokens, seat, i, dice);
        return (r.captured.length ? 1000 : 0) + (r.reachedHome ? 500 : 0) + (tokens[seat][i] === BASE ? 100 : 0) + r.to;
    };
    return moves.reduce((best, i) => (score(i) > score(best) ? i : best), moves[0]);
}

function tokensHome(tokens, seat) {
    return tokens[seat].filter(p => p === HOME).length;
}

module.exports = {
    TRACK, HOME_COLUMN_START, HOME, BASE, TOKENS, TOKENS_TO_WIN, START, SAFE, COLORS,
    seatsFor, trackSquare, newBoard, target, legalMoves, distinctMoves, applyMove, autoMove, tokensHome
};
