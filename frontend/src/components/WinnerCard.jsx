import { parseNumber } from '../utils/bingoFormat';

// Clean winner card: card id label + BINGO letters + 5x5 grid with the
// winning line highlighted in gold. Numbers sized to match the surrounding
// result info (amount/name scale).
export default function WinnerCard({ winner }) {
  const numbers = winner?.cardNumbers || [];
  if (numbers.length === 0) return null;

  const marked = new Set(winner.markedNumbers || []);
  const pattern = new Set(winner.winningPattern || []);

  return (
    <div className="winner-card">
      <div className="winner-card-label">🎫 የአሸናፊው ካርድ #{winner.cardId}</div>
      <div className="winner-card-letters">
        {['B', 'I', 'N', 'G', 'O'].map((l) => (
          <span key={l}>{l}</span>
        ))}
      </div>
      <div className="winner-card-cells">
        {numbers.map((num, i) => {
          const isMarked = num === 'FREE' || marked.has(num);
          const isWinning = pattern.has(i);
          const cls = [
            'wc-cell',
            isMarked ? 'wc-marked' : '',
            isWinning ? 'wc-winning' : '',
            num === 'FREE' ? 'wc-free' : '',
          ].filter(Boolean).join(' ');
          return (
            <div key={i} className={cls}>
              {num === 'FREE' ? 'FREE' : parseNumber(num).num}
            </div>
          );
        })}
      </div>
    </div>
  );
}
