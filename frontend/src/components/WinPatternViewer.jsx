import { useState, useEffect, useMemo } from 'react';
import { linesRequired } from '../utils/bingoWin';

// Every single line on a 5x5 card, as cell indices (row-major, 12 = centre).
// The 4 corners count as one line in every room.
const ROWS = [0, 1, 2, 3, 4].map(r => ({ label: `ረድፍ ${r + 1}`, cells: [0, 1, 2, 3, 4].map(c => r * 5 + c) }));
const COLS = ['B', 'I', 'N', 'G', 'O'].map((l, c) => ({ label: `አምድ ${l}`, cells: [0, 1, 2, 3, 4].map(r => r * 5 + c) }));
const DIAG_DOWN = { label: 'ሰያፍ ↘', cells: [0, 6, 12, 18, 24] };
const DIAG_UP = { label: 'ሰያፍ ↗', cells: [4, 8, 12, 16, 20] };
const CORNERS = { label: '4 ማዕዘኖች', cells: [0, 4, 20, 24] };
const SINGLE_LINES = [...ROWS, ...COLS, DIAG_DOWN, DIAG_UP, CORNERS];

// Example winning cards for the 2-, 3- and 4-line rooms. There are too many
// combinations to show them all, so these cover each kind of shape.
const TWO_LINE_EXAMPLES = [
  [ROWS[0], ROWS[4]],
  [COLS[0], COLS[4]],
  [DIAG_DOWN, DIAG_UP],
  [ROWS[2], COLS[2]],
  [ROWS[0], COLS[0]],
  [CORNERS, ROWS[2]],
  [CORNERS, DIAG_DOWN],
  [ROWS[1], ROWS[3]],
  [COLS[1], COLS[3]],
];
const THREE_LINE_EXAMPLES = [
  [ROWS[0], ROWS[2], ROWS[4]],
  [COLS[0], COLS[2], COLS[4]],
  [DIAG_DOWN, DIAG_UP, ROWS[2]],
  [DIAG_DOWN, DIAG_UP, COLS[2]],
  [COLS[0], COLS[4], ROWS[2]],
  [ROWS[0], ROWS[4], COLS[2]],
  [CORNERS, DIAG_DOWN, DIAG_UP],
  [CORNERS, ROWS[2], COLS[2]],
  [ROWS[1], ROWS[2], ROWS[3]],
];
const FOUR_LINE_EXAMPLES = [
  [ROWS[0], ROWS[1], ROWS[3], ROWS[4]],
  [COLS[0], COLS[1], COLS[3], COLS[4]],
  [DIAG_DOWN, DIAG_UP, ROWS[2], COLS[2]],
  [ROWS[0], ROWS[2], ROWS[4], COLS[2]],
  [COLS[0], COLS[2], COLS[4], ROWS[2]],
  [CORNERS, DIAG_DOWN, DIAG_UP, ROWS[2]],
  [CORNERS, ROWS[2], COLS[2], DIAG_DOWN],
  [ROWS[1], ROWS[2], ROWS[3], COLS[2]],
  [COLS[1], COLS[2], COLS[3], ROWS[2]],
];

const STEP_MS = 1500;

function examplesFor(required) {
  if (required === 1) return SINGLE_LINES.map(line => [line]);
  if (required === 2) return TWO_LINE_EXAMPLES;
  return required === 3 ? THREE_LINE_EXAMPLES : FOUR_LINE_EXAMPLES;
}

// Watch-mode helper: a small card cycling through example winning cards for
// this room's rule, so spectators learn what counts as a BINGO here.
export default function WinPatternViewer({ roomStake }) {
  const [step, setStep] = useState(0);
  const required = linesRequired(roomStake);

  const examples = useMemo(
    () => examplesFor(required).map(lines => ({
      label: lines.map(l => l.label).join(' + '),
      cells: new Set(lines.flatMap(l => l.cells))
    })),
    [required]
  );

  useEffect(() => {
    setStep(0);
    const t = setInterval(() => setStep(s => (s + 1) % examples.length), STEP_MS);
    return () => clearInterval(t);
  }, [examples.length]);

  const current = examples[step % examples.length];

  return (
    <div className="win-pattern-card" role="img" aria-label={`ለማሸነፍ ${required} መስመር: ${current.label}`}>
      <div className="win-pattern-rule">ለማሸነፍ {required} መስመር</div>
      <div className="win-pattern-header">
        {['B', 'I', 'N', 'G', 'O'].map(l => <div key={l}>{l}</div>)}
      </div>
      <div className="win-pattern-grid">
        {Array.from({ length: 25 }, (_, i) => (
          <div key={i} className={`win-pattern-cell ${current.cells.has(i) ? 'is-lit' : ''}`}>
            {i === 12 ? '★' : ''}
          </div>
        ))}
      </div>
      <div className="win-pattern-label">{current.label}</div>
    </div>
  );
}
