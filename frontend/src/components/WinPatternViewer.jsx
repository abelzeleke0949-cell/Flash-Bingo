import { useState, useEffect, useMemo } from 'react';

// Every winning shape on a 5x5 card, as cell indices (row-major, 12 = centre).
const LINE_PATTERNS = [
  ...[0, 1, 2, 3, 4].map(r => ({ label: `ረድፍ ${r + 1}`, cells: [0, 1, 2, 3, 4].map(c => r * 5 + c) })),
  ...['B', 'I', 'N', 'G', 'O'].map((l, c) => ({ label: `አምድ ${l}`, cells: [0, 1, 2, 3, 4].map(r => r * 5 + c) })),
  { label: 'ሰያፍ ↘', cells: [0, 6, 12, 18, 24] },
  { label: 'ሰያፍ ↗', cells: [4, 8, 12, 16, 20] },
];
const CORNERS_PATTERN = { label: '4 ማዕዘኖች', cells: [0, 4, 20, 24] };

const STEP_MS = 1000;

// Watch-mode helper: an eye button that opens a small floating card cycling
// through every winning shape, so spectators learn what counts as a BINGO.
export default function WinPatternViewer({ roomStake }) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);

  // The 4 corners only win in the 10 and 30 birr rooms — keep in step with
  // hasBingo() in utils/bingoWin.js.
  const patterns = useMemo(
    () => ([10, 30].includes(Number(roomStake)) ? [...LINE_PATTERNS, CORNERS_PATTERN] : LINE_PATTERNS),
    [roomStake]
  );

  useEffect(() => {
    if (!open) return;
    setStep(0);
    const t = setInterval(() => setStep(s => (s + 1) % patterns.length), STEP_MS);
    return () => clearInterval(t);
  }, [open, patterns.length]);

  const current = patterns[step % patterns.length];
  const lit = new Set(current.cells);

  return (
    <>
      {open && (
        <div className="win-pattern-card" role="img" aria-label={`የማሸነፊያ መስመር: ${current.label}`}>
          <div className="win-pattern-header">
            {['B', 'I', 'N', 'G', 'O'].map(l => <div key={l}>{l}</div>)}
          </div>
          <div className="win-pattern-grid">
            {Array.from({ length: 25 }, (_, i) => (
              <div key={i} className={`win-pattern-cell ${lit.has(i) ? 'is-lit' : ''}`}>
                {i === 12 ? '★' : ''}
              </div>
            ))}
          </div>
          <div className="win-pattern-label">{current.label}</div>
        </div>
      )}
      <button
        type="button"
        className="win-pattern-toggle"
        onClick={() => setOpen(o => !o)}
        aria-pressed={open}
        aria-label={open ? 'Hide winning patterns' : 'Show winning patterns'}
        title={open ? 'Hide winning patterns' : 'Show winning patterns'}
      >
        {open ? '🙈' : '👁️'}
      </button>
    </>
  );
}
