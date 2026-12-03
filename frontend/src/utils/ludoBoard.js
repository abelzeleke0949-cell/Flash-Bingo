// Ludo board geometry on a 15 x 15 grid ([row, col]). Kept in step with the
// server's rules (backend/ludo/rules.js): 52 shared track squares, seat s
// starts at square 13 * s, positions 51-55 are the seat's home column and 56
// is home. Seats: 0 red (top-left base), 1 green (top-right),
// 2 yellow (bottom-right), 3 blue (bottom-left).

export const COLORS = ['#e53935', '#43a047', '#fbc02d', '#1e88e5'];
export const COLOR_NAMES = ['ቀይ', 'አረንጓዴ', 'ቢጫ', 'ሰማያዊ'];
export const START = [0, 13, 26, 39];
export const SAFE = new Set([0, 13, 26, 39, 8, 21, 34, 47]);
export const HOME = 56;

// Track square 0 is red's start; squares run clockwise
export const TRACK = [
  [6, 1], [6, 2], [6, 3], [6, 4], [6, 5],
  [5, 6], [4, 6], [3, 6], [2, 6], [1, 6], [0, 6],
  [0, 7],
  [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8],
  [6, 9], [6, 10], [6, 11], [6, 12], [6, 13], [6, 14],
  [7, 14],
  [8, 14], [8, 13], [8, 12], [8, 11], [8, 10], [8, 9],
  [9, 8], [10, 8], [11, 8], [12, 8], [13, 8], [14, 8],
  [14, 7],
  [14, 6], [13, 6], [12, 6], [11, 6], [10, 6], [9, 6],
  [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  [7, 0],
  [6, 0]
];

// Each seat's 5 home-column squares, from the track inwards
export const HOME_COLUMN = [
  [[7, 1], [7, 2], [7, 3], [7, 4], [7, 5]],
  [[1, 7], [2, 7], [3, 7], [4, 7], [5, 7]],
  [[7, 13], [7, 12], [7, 11], [7, 10], [7, 9]],
  [[13, 7], [12, 7], [11, 7], [10, 7], [9, 7]]
];

// Top-left corner of each seat's 6 x 6 base
export const BASE_ORIGIN = [[0, 0], [0, 9], [9, 9], [9, 0]];

// Where a seat's finished tokens sit, in its triangle of the centre
const HOME_POINT = [[7.5, 6.6], [6.6, 7.5], [7.5, 8.4], [8.4, 7.5]];

// Centre of token `i` of `seat` at progress `pos`, as [x, y] in cell units
export function tokenPoint(seat, pos, i) {
  if (pos < 0) {
    const [r0, c0] = BASE_ORIGIN[seat];
    const r = r0 + (i < 2 ? 2 : 4);
    const c = c0 + (i % 2 === 0 ? 2 : 4);
    return [c, r];
  }
  if (pos >= HOME) {
    const [r, c] = HOME_POINT[seat];
    const spread = [[-0.22, -0.22], [0.22, -0.22], [-0.22, 0.22], [0.22, 0.22]][i];
    return [c + spread[0], r + spread[1]];
  }
  const [r, c] = pos >= 51 ? HOME_COLUMN[seat][pos - 51] : TRACK[(START[seat] + pos) % 52];
  return [c + 0.5, r + 0.5];
}
