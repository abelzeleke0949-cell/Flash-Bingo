// Client-side copy of the server's win rule (backend/game/engine.js
// fullCheckWin), used by auto-play to know when to press BINGO and by the
// watch-mode pattern card. The server still validates every claim.
//   5 / 10 birr: 1 line
//   30 birr: 2 lines
//   50 birr: 3 lines
//   100 birr: 4 lines
// A line is any row, column or diagonal, and the 4 corners count as one
// line in every room.
export function linesRequired(stake) {
  const s = Number(stake);
  if (s === 5 || s === 10) return 1;
  return s === 30 ? 2 : s === 50 ? 3 : 4;
}

// Most cards one player may hold in a round — client copy of the server's
// maxCardsPerPlayer (backend/game/engine.js)
export function maxCardsPerPlayer(stake) {
  const s = Number(stake);
  return s === 5 || s === 10 ? 6 : 4;
}

export function hasBingo(cardNumbers, markedNumbers, stake) {
  const marked = new Set(markedNumbers);
  const grid = cardNumbers.map(n => marked.has(n));

  let lines = 0;
  for (let i = 0; i < 5; i++) {
    if ([0, 1, 2, 3, 4].every(j => grid[i * 5 + j])) lines++;
    if ([0, 1, 2, 3, 4].every(j => grid[i + j * 5])) lines++;
  }
  if ([0, 6, 12, 18, 24].every(i => grid[i])) lines++;
  if ([4, 8, 12, 16, 20].every(i => grid[i])) lines++;
  if ([0, 4, 20, 24].every(i => grid[i])) lines++;

  return lines >= linesRequired(stake);
}
