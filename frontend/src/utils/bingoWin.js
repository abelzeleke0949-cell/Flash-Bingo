// Client-side copy of the server's win rule (backend/game/engine.js
// fullCheckWin), used only by auto-play to know when to press BINGO.
// The server still validates every claim.
//   10 birr: 1 line or the 4 corners
//   30 birr: 2 lines or the 4 corners
//   50 / 100 birr: 3 lines
// Keep the corner rooms in step with GameEngine's cornersCountAsWin getter.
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

  const required = stake === 10 ? 1 : stake === 30 ? 2 : 3;
  if (lines >= required) return true;
  const cornersCountAsWin = stake === 10 || stake === 30;
  return cornersCountAsWin && grid[0] && grid[4] && grid[20] && grid[24];
}
