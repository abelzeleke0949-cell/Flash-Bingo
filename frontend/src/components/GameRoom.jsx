import { useState, useEffect, useCallback } from 'react';

function getAuthHeaders() {
  const initData = window.Telegram?.WebApp?.initData || '';
  const headers = { 
    'Content-Type': 'application/json',
    'ngrok-skip-browser-warning': '69420'
  };
  if (initData) headers['Authorization'] = `Bearer ${initData}`;
  return headers;
}

// Parses "B15" → { letter: "B", num: "15" }
function parseNumber(str) {
  if (!str || str === 'FREE') return { letter: '', num: str };
  const letter = str[0];
  const num = str.substring(1);
  return { letter, num };
}

// Letter color map
const LETTER_COLORS = { B: '#ffffff', I: '#ffffff', N: '#ffffff', G: '#ffffff', O: '#ffffff' };

export default function GameRoom({ gameState, isPlay, myCards, onMarkNumber, onClaimBingo, onClose, user, roomStake, onRefund }) {
  const [dummyCard, setDummyCard] = useState(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelMsg, setCancelMsg] = useState('');

  useEffect(() => {
    if (!isPlay && !dummyCard) {
      const randoms = (min, max, count) => {
        let res = new Set();
        while (res.size < count) res.add(Math.floor(Math.random() * (max - min + 1)) + min);
        return Array.from(res);
      };
      const b = randoms(1, 15, 5).map(n => 'B' + n);
      const i = randoms(16, 30, 5).map(n => 'I' + n);
      const n = randoms(31, 45, 5).map(n => 'N' + n);
      const g = randoms(46, 60, 5).map(n => 'G' + n);
      const o = randoms(61, 75, 5).map(n => 'O' + n);
      let numbers = [];
      for (let row = 0; row < 5; row++) {
        numbers.push(b[row], i[row], n[row], g[row], o[row]);
      }
      numbers[12] = 'FREE';
      setDummyCard({ cardId: 'DEMO-WATCH', numbers, markedNumbers: ['FREE'] });
    }
  }, [isPlay, dummyCard]);

  const handleCancelRefund = useCallback(async () => {
    if (!user || !roomStake) return;
    setCancelling(true);
    setCancelMsg('');
    try {
      const res = await fetch('/api/cancel-refund', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ stake: roomStake })
      });
      const data = await res.json();
      if (data.success) {
        if (onRefund) onRefund(data.newBalance);
        setCancelMsg(`✅ ተሰርዟል! ${data.refundAmount} ብር ወደ ሂሳብዎ ተመልሷል። አዲሱ ሂሳብ: ${data.newBalance} ብር`);
        setTimeout(() => onClose(), 2500);
      } else {
        setCancelMsg(`❌ ${data.error || data.message || 'መሰረዝ አልተቻለም'}`);
      }
    } catch (e) {
      setCancelMsg('❌ ግንኙነት ስህተት ተፈጥሯል');
    }
    setCancelling(false);
  }, [user, roomStake, onClose]);

  if (!gameState) return null;

  const drawnNumbers = gameState.drawnNumbers || [];
  const currentNumber = drawnNumbers.length > 0 ? drawnNumbers[drawnNumbers.length - 1] : null;

  // All drawn numbers reversed so most recent is first
  const allCalledReversed = [...drawnNumbers].reverse();

  const isWaiting = gameState.state === 'COUNTDOWN' || gameState.status === 'waiting';
  const hasCards = myCards && myCards.length > 0;
  const noOtherPlayers = gameState.playersCount <= 1;

  const cardsToRender = isPlay ? myCards : (dummyCard ? [dummyCard] : []);

  return (
    <div className="game-room">
      {/* Top bar */}
      <div className="top-bar-info" style={{ flexWrap: 'wrap', alignItems: 'center', gap: '10px' }}>
        <span>ተጫዋቾች: {gameState.playersCount}</span>
        <span>ደራሽ: {gameState.totalStake} ብር</span>
        <button onClick={onClose} style={{ background: 'none', border: 'none', color: 'white', cursor: 'pointer', fontSize: 18, marginLeft: 'auto' }}>✖</button>
      </div>

      {!isPlay && (
        <div style={{ textAlign: 'center', marginBottom: 10, color: 'var(--accent-color)' }}>
          <small>እርስዎ በተመልካች ሁነታ ላይ ነዎት። ይህ የሙከራ ካርድ ነው።</small>
        </div>
      )}

      {/* ── LIVE NUMBERS AREA ── */}
      <div className="glass-panel live-numbers-area" style={{ padding: '12px 15px', margin: '8px 0' }}>

        {/* Current number — BIG with split letter/number coloring */}
        {currentNumber ? (
          <div style={{ textAlign: 'center', marginBottom: '10px' }}>
            <span style={{ fontSize: '14px', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
              ወቅታዊ ቁጥር
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: '2px', lineHeight: 1 }}>
              <span style={{
                fontSize: '72px',
                fontWeight: '900',
                color: '#ffffff',
                textShadow: '0 0 20px rgba(255,255,255,0.6)',
                letterSpacing: '-2px'
              }}>
                {parseNumber(currentNumber).letter}
              </span>
              <span style={{
                fontSize: '72px',
                fontWeight: '900',
                color: '#ff3b3b',
                textShadow: '0 0 20px rgba(255,60,60,0.7)',
                letterSpacing: '-2px'
              }}>
                {parseNumber(currentNumber).num}
              </span>
            </div>
          </div>
        ) : (
          <div style={{ textAlign: 'center', padding: '16px 0', color: 'var(--text-muted)', fontSize: '15px' }}>
            {isWaiting ? `⏳ ጨዋታው በ ${gameState.countdown} ሰከንድ ይጀምራል...` : 'ቁጥሮች ሲጠሩ ይታያሉ'}
          </div>
        )}

        {/* All called numbers scrollable list */}
        {allCalledReversed.length > 0 && (
          <div>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', textAlign: 'center', marginBottom: '6px' }}>
              የተጠሩ ቁጥሮች ({drawnNumbers.length})
            </div>
            <div style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '6px',
              justifyContent: 'center',
              maxHeight: '110px',
              overflowY: 'auto',
              padding: '4px'
            }}>
              {allCalledReversed.map((n, i) => {
                const { letter, num } = parseNumber(n);
                const isCurrent = i === 0;
                return (
                  <div key={i} style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    background: isCurrent ? 'rgba(0, 200, 255, 0.18)' : 'rgba(0,40,100,0.45)',
                    border: isCurrent ? '1px solid rgba(0,200,255,0.6)' : '1px solid rgba(0,150,200,0.2)',
                    borderRadius: '8px',
                    padding: '3px 8px',
                    fontWeight: '800',
                    fontSize: isCurrent ? '16px' : '13px',
                    transition: 'all 0.2s'
                  }}>
                    <span style={{ color: '#ffffff' }}>{letter}</span>
                    <span style={{ color: '#ff5555' }}>{num}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Cancel & Refund button — only during countdown with cards purchased and no other players */}
      {isPlay && isWaiting && hasCards && noOtherPlayers && (
        <div style={{ textAlign: 'center', margin: '8px 0' }}>
          <button
            onClick={handleCancelRefund}
            disabled={cancelling}
            style={{
              background: 'linear-gradient(135deg, #c0392b, #922b21)',
              color: 'white',
              border: 'none',
              borderRadius: '8px',
              padding: '10px 24px',
              fontWeight: '700',
              fontSize: '14px',
              cursor: cancelling ? 'not-allowed' : 'pointer',
              opacity: cancelling ? 0.7 : 1,
              boxShadow: '0 4px 12px rgba(192,57,43,0.4)',
              transition: 'all 0.2s'
            }}
          >
            {cancelling ? '⏳ በመሰረዝ ላይ...' : '❌ ጨዋታ ሰርዝ እና ገንዘብ መልስ'}
          </button>
          {cancelMsg && (
            <div style={{
              marginTop: '8px',
              padding: '8px 14px',
              borderRadius: '8px',
              background: cancelMsg.startsWith('✅') ? 'rgba(76,209,55,0.15)' : 'rgba(244,63,94,0.15)',
              color: cancelMsg.startsWith('✅') ? '#4cd137' : '#ff6b6b',
              fontSize: '13px',
              fontWeight: '600'
            }}>
              {cancelMsg}
            </div>
          )}
        </div>
      )}

      {/* Cards Area */}
      <div className={`cards-container ${cardsToRender.length > 1 ? 'multi-cards' : ''}`}>
        {cardsToRender.map((card, idx) => (
          <div key={idx} className="bingo-card">
            <div className="card-header">
              <span>ካርድ #{card.cardId}</span>
              {isPlay && (
                <button onClick={() => onClaimBingo(card.cardId)}>
                  BINGO!
                </button>
              )}
            </div>

            <div className="bingo-header-row">
              {['B', 'I', 'N', 'G', 'O'].map(l => (
                <div key={l} style={{ color: '#ffffff', textShadow: '0 0 10px rgba(255,255,255,0.5)' }}>{l}</div>
              ))}
            </div>

            <div className="bingo-grid">
              {card.numbers.map((num, i) => {
                const isDrawn = gameState.drawnNumbers?.includes(num);
                const isMarked = card.markedNumbers?.includes(num) || (!isPlay && isDrawn);
                // NO ready-to-mark highlight — player must find and mark themselves
                const isReadyToMark = isPlay && isDrawn && !isMarked;
                const { letter, num: numPart } = parseNumber(num);

                return (
                  <div
                    key={i}
                    className={`grid-cell ${isMarked ? 'marked' : ''} ${num === 'FREE' ? 'free-cell' : ''}`}
                    onClick={() => {
                      if (isReadyToMark) {
                        onMarkNumber(card.cardId, num);
                      }
                    }}
                    style={{ cursor: isReadyToMark ? 'pointer' : (isMarked ? 'default' : 'pointer') }}
                  >
                    {num === 'FREE' ? (
                      'FREE'
                    ) : (
                      <span>
                        <span style={{ color: isMarked ? '#fff' : '#ffffff' }}>{numPart}</span>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
