import { useState, useEffect } from 'react';

export default function GameRoom({ gameState, isPlay, myCards, onMarkNumber, onClaimBingo, onClose }) {
  const [dummyCard, setDummyCard] = useState(null);

  useEffect(() => {
    if (!isPlay && !dummyCard) {
      const randoms = (min, max, count) => {
          let res = new Set();
          while(res.size < count) res.add(Math.floor(Math.random() * (max - min + 1)) + min);
          return Array.from(res);
      };
      const b = randoms(1, 15, 5).map(n => 'B'+n);
      const i = randoms(16, 30, 5).map(n => 'I'+n);
      const n = randoms(31, 45, 5).map(n => 'N'+n);
      const g = randoms(46, 60, 5).map(n => 'G'+n);
      const o = randoms(61, 75, 5).map(n => 'O'+n);

      let numbers = [];
      for(let row=0; row<5; row++) {
          numbers.push(b[row], i[row], n[row], g[row], o[row]);
      }
      numbers[12] = 'FREE';
      setDummyCard({ cardId: 'DEMO-WATCH', numbers, markedNumbers: ['FREE'] });
    }
  }, [isPlay, dummyCard]);

  if (!gameState) return null;

  const currentNumber = gameState.drawnNumbers?.length > 0 
    ? gameState.drawnNumbers[gameState.drawnNumbers.length - 1] 
    : 'በመጠባበቅ ላይ...';
    
  const recentNumbers = gameState.drawnNumbers?.slice(-6, -1).reverse() || [];

  const cardsToRender = isPlay ? myCards : (dummyCard ? [dummyCard] : []);

  return (
    <div className="game-room">
      <div className="top-bar-info" style={{ flexWrap: 'wrap', alignItems: 'center', gap: '10px' }}>
        <span>ተጫዋቾች: {gameState.playersCount}</span>
        <span>ደራሽ: {gameState.totalStake} ብር</span>
        {(gameState.status === 'waiting' || gameState.state === 'COUNTDOWN') && (
          <span style={{ 
            color: '#000', 
            background: 'var(--primary-color)', 
            padding: '3px 12px', 
            borderRadius: '20px', 
            fontWeight: '900', 
            fontSize: '13px',
            boxShadow: '0 0 10px rgba(255, 215, 0, 0.6)',
            animation: 'pulseHighlight 1.5s infinite',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px'
          }}>
            ⏳ ቆጠራ: {gameState.countdown || 0} ሰከንድ
          </span>
        )}
        <button onClick={onClose} style={{ background: 'none', border: 'none', color: 'white', cursor: 'pointer', fontSize: 18, marginLeft: 'auto' }}>✖</button>
      </div>
      
      {!isPlay && (
        <div style={{ textAlign: 'center', marginBottom: 10, color: 'var(--accent-color)' }}>
          <small>እርስዎ በተመልካች ሁነታ ላይ ነዎት። ይህ የሙከራ ካርድ ነው።</small>
        </div>
      )}

      {/* Live Numbers Area (Compact Layout) */}
      <div className="glass-panel live-numbers-area" style={{ padding: '10px 15px', margin: '10px 0' }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%' }}>
          <span style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '5px' }}>የተጠሩ ቁጥሮች</span>
          
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '15px', width: '100%' }}>
            <div className="current-number" style={{ fontSize: '36px', margin: '0', lineHeight: '1' }}>
              {currentNumber}
            </div>
            
            {recentNumbers.length > 0 && (
              <div className="recent-numbers" style={{ padding: '0', margin: '0', alignItems: 'center' }}>
                {recentNumbers.map((n, i) => (
                  <div key={i} className="recent-bubble" style={{ width: '30px', height: '30px', fontSize: '12px' }}>{n}</div>
                ))}
              </div>
            )}
          </div>
        </div>

        {(gameState.status === 'waiting' || gameState.state === 'COUNTDOWN') && (
          <div style={{ textAlign: 'center', width: '100%', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,0.1)' }}>
            <h4 style={{ color: 'var(--primary-color)', margin: '0 0 5px 0', fontSize: '16px' }}>
              ጨዋታው ለመጀመር የቀረው ጊዜ
            </h4>
            <div className="countdown-timer" style={{ fontSize: '32px', color: '#fff', margin: '5px 0', textShadow: '0 0 15px rgba(255, 215, 0, 0.6)' }}>
              ⏳ {gameState.countdown || 0} <span style={{ fontSize: '18px' }}>ሰ.</span>
            </div>
            <p style={{ color: 'var(--text-muted)', margin: '5px 0 0 0', fontSize: '13px' }}>
              ሌሎች ተጫዋቾችን በመጠበቅ ላይ... ቆጠራው እንዳለቀ ይጀምራል!
            </p>
          </div>
        )}
      </div>

      {/* Cards Area */}
      <div className={`cards-container ${cardsToRender.length > 1 ? 'multi-cards' : ''}`}>
        {cardsToRender.map((card, idx) => (
          <div key={idx} className="bingo-card">
            <div className="card-header">
              <span>ካርድ #{card.cardId}</span>
              {isPlay && (
                <button 
                  onClick={() => onClaimBingo(card.cardId)}
                >
                  BINGO!
                </button>
              )}
            </div>
            
            <div className="bingo-header-row">
              <div>B</div><div>I</div><div>N</div><div>G</div><div>O</div>
            </div>

            <div className="bingo-grid">
              {card.numbers.map((num, i) => {
                // For dummy cards, auto-mark if it's drawn
                const isDrawn = gameState.drawnNumbers?.includes(num);
                const isMarked = card.markedNumbers?.includes(num) || (!isPlay && isDrawn);
                const isReadyToMark = isPlay && isDrawn && !isMarked;
                
                return (
                  <div 
                    key={i} 
                    className={`grid-cell ${isMarked ? 'marked' : ''} ${isReadyToMark ? 'ready-to-mark' : ''} ${num === 'FREE' ? 'free-cell' : ''}`}
                    onClick={() => {
                      if (isReadyToMark) {
                        onMarkNumber(card.cardId, num);
                      }
                    }}
                  >
                    {num === 'FREE' ? 'FREE' : num.substring(1)}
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
