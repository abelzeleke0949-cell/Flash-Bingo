import { useState, useEffect, useCallback } from 'react';
import WinnerCard from './WinnerCard';

const PAGE_SIZE = 5;

// Format a date as "Nov 10, 14:32"
function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString('en-US', {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

// One collapsed row that expands to show winner cards
function HistoryRow({ game }) {
  const [open, setOpen] = useState(false);

  const stake = game.stake;
  const time  = formatTime(game.startTime);
  const winners = game.winners || [];

  return (
    <div className="wh-row">
      <button
        type="button"
        className={`wh-row-header ${open ? 'is-open' : ''}`}
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
      >
        {/* left: room + time */}
        <span className="wh-meta">
          <span className="wh-stake">{stake} ብር</span>
          <span className="wh-time">{time}</span>
        </span>

        {/* middle: winner names + amounts */}
        <span className="wh-names">
          {winners.map((w, i) => (
            <span key={i} className="wh-name-chip">
              {w.isRobot ? '🤖' : '👤'} {w.name}
              <span className="wh-amount"> +{w.amount} ብር</span>
            </span>
          ))}
        </span>

        {/* right: chevron */}
        <span className="wh-chevron" aria-hidden="true">{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div className="wh-cards">
          {winners.map((w, i) => (
            <WinnerCard
              key={i}
              winner={{
                cardId:         w.cardId,
                name:           w.name,
                amount:         w.amount,
                cardNumbers:    w.cardNumbers,
                markedNumbers:  w.markedNumbers,
                // No winningPattern stored in history — highlight all marked cells
                winningPattern: [],
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default function WinnerHistory() {
  const [page,    setPage]    = useState(1);
  const [data,    setData]    = useState(null);   // { games, total, pages }
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState(null);
  // Collapse the whole section so it doesn't clutter the room list by default
  const [visible, setVisible] = useState(false);

  const load = useCallback((p) => {
    setLoading(true);
    setError(null);
    fetch(`/api/game-history?page=${p}&limit=${PAGE_SIZE}`)
      .then(r => r.json())
      .then(d => {
        setData(d);
        setPage(p);
      })
      .catch(() => setError('መጫን አልተቻለም'))
      .finally(() => setLoading(false));
  }, []);

  // Fetch when section is expanded for the first time
  useEffect(() => {
    if (visible && !data && !loading) load(1);
  }, [visible, data, loading, load]);

  return (
    <div className="winner-history">
      {/* Toggle header */}
      <button
        type="button"
        className={`wh-toggle ${visible ? 'is-open' : ''}`}
        onClick={() => setVisible(v => !v)}
        aria-expanded={visible}
      >
        <span>🏆 የቀደሙ አሸናፊዎች</span>
        <span className="wh-toggle-chevron" aria-hidden="true">{visible ? '▲' : '▼'}</span>
      </button>

      {visible && (
        <div className="wh-body">
          {loading && (
            <div className="wh-status">⏳ በመጫን ላይ...</div>
          )}
          {error && !loading && (
            <div className="wh-status wh-error">{error}</div>
          )}

          {data && !loading && data.games.length === 0 && (
            <div className="wh-status">እስካሁን አሸናፊ ታሪክ የለም</div>
          )}

          {data && data.games.length > 0 && (
            <>
              <div className="wh-list">
                {data.games.map(g => (
                  <HistoryRow key={String(g._id)} game={g} />
                ))}
              </div>

              {/* Pagination */}
              {data.pages > 1 && (
                <div className="wh-pagination">
                  <button
                    type="button"
                    className="wh-page-btn"
                    disabled={page <= 1 || loading}
                    onClick={() => load(page - 1)}
                    aria-label="ቀዳሚ ገጽ"
                  >
                    ‹ ቀዳሚ
                  </button>

                  <span className="wh-page-info">
                    {page} / {data.pages}
                  </span>

                  <button
                    type="button"
                    className="wh-page-btn"
                    disabled={page >= data.pages || loading}
                    onClick={() => load(page + 1)}
                    aria-label="ቀጣይ ገጽ"
                  >
                    ቀጣይ ›
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
