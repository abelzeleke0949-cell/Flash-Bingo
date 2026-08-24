import { useState, useEffect } from 'react';
import { getAuthHeaders } from '../utils/auth';
import { parseNumber } from '../utils/bingoFormat';
import { generateCardNumbers } from '../utils/cardGenerator';

async function authFetch(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(body)
  });
  return res.json();
}

// Full 5x5 grid preview of a specific card (deterministic — same as server deal)
function BingoPreview({ id }) {
  return (
    <div className="bingo-card">
      <div className="card-header">
        <span>ካርድ #{id}</span>
      </div>
      <div className="bingo-header-row">
        {['B', 'I', 'N', 'G', 'O'].map(l => (
          <div key={l}>{l}</div>
        ))}
      </div>
      <div className="bingo-grid">
        {generateCardNumbers(id).map((num, i) => (
          <div
            key={i}
            className={`grid-cell ${num === 'FREE' ? 'free-cell' : ''}`}
            style={{ cursor: 'default' }}
          >
            {num === 'FREE' ? 'FREE' : parseNumber(num).num}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function CardSelection({ gameState, user, roomStake, socket, onBuy, onCancel }) {
  const [selectedCards, setSelectedCards] = useState([]);
  const [buying, setBuying] = useState(false);
  const [error, setError] = useState(null);
  const [hoveredCard, setHoveredCard] = useState(null);

  const takenCards = gameState?.takenCards || [];

  const toggleCard = (num) => {
    setError(null);
    
    if (takenCards.includes(num) && !selectedCards.includes(num)) return;

    if (selectedCards.includes(num)) {
      setSelectedCards(selectedCards.filter(c => c !== num));
      if (socket) {
        socket.emit('release-card', { cardNum: num, stake: roomStake, userId: user.telegramId });
      }
    } else {
      const limit = roomStake === 10 ? 4 : 1;
      if (selectedCards.length < limit) {
        setSelectedCards([...selectedCards, num]);
        if (socket) {
          socket.emit('reserve-card', { cardNum: num, stake: roomStake, userId: user.telegramId });
        }
      } else {
        setError(roomStake === 10 
          ? "ቢበዛ እስከ 4 ካርዶችን ብቻ መምረጥ ይችላሉ!" 
          : "ከ 10 ብር በላይ ለሆኑ ክፍሎች 1 ካርድ ብቻ መምረጥ ይችላሉ!");
      }
    }
  };


  useEffect(() => {
    return () => {
      // Release all soft locks held by this user upon unmount/cancel
      if (socket && user?.telegramId) {
        socket.emit('release-all-cards', { stake: roomStake, userId: user.telegramId });
      }
    };
  }, [socket, roomStake, user]);

  // Drop the hover preview if the card under the cursor gets reserved by someone else
  // (disabled buttons no longer fire mouse events, so the popup would otherwise stick)
  useEffect(() => {
    if (hoveredCard != null && takenCards.includes(hoveredCard) && !selectedCards.includes(hoveredCard)) {
      setHoveredCard(null);
    }
  }, [takenCards, hoveredCard, selectedCards]);

  const handleBuy = async () => {
    if (selectedCards.length === 0) {
      setError("እባክዎ ቢያንስ አንድ ካርድ ይምረጡ!");
      return;
    }
    
    setBuying(true);
    setError(null);
    
    try {
      const data = await authFetch('/api/buy-cards', {
        cardIds: selectedCards, 
        stake: roomStake
      });
      
      if (data.success) {
        onBuy(data.cards, data.balance);
      } else {
        setError(data.error || "ግዢ አልተሳካም");
      }
    } catch (e) {
      setError("ካርዶችን በመግዛት ላይ ስህተት ተፈጥሯል");
      console.error('Buy cards error:', e);
    }
    
    setBuying(false);
  };

  const totalCost = selectedCards.length * (gameState?.stakePerCard || roomStake || 10);
  const canAfford = user.balance >= totalCost;
  const countdownActive = gameState?.countdown > 0;
  const maxCards = roomStake === 10 ? 4 : 1;
  const totalCards = roomStake === 500 ? 10 : roomStake === 200 ? 25 : roomStake === 100 ? 50 : roomStake === 50 ? 100 : 500;

  return (
    <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', maxHeight: '80vh' }}>
      <div className="top-bar-info">
        <span>ቆጠራ: {gameState?.countdown || 0} ሰከንዶች</span>
        <span>ለአንድ ካርድ ውርርድ: {gameState?.stakePerCard || roomStake} ብር</span>
      </div>
      
      <h2 style={{ textAlign: 'center', marginBottom: 5 }}>
        {maxCards === 4 ? 'እስከ 4 ካርዶችን ይምረጡ' : '1 ካርድ ይምረጡ'}
      </h2>
      <p style={{ textAlign: 'center', color: 'var(--text-muted)', marginBottom: 10 }}>
        የተመረጠው: {selectedCards.length}/{maxCards}
      </p>

      {/* Live preview — appears when a card is selected, disappears on deselect */}
      {selectedCards.length > 0 && (
        <div className="card-preview-area">
          <div className="card-preview-hint">👀 የተመረጡ ካርዶዎች — ከማረጋገጫው በፊት ይመልከቱ</div>
          <div className={`cards-container ${selectedCards.length > 1 ? 'multi-cards' : ''}`}>
            {[...selectedCards].sort((a, b) => a - b).map(id => (
              <BingoPreview key={id} id={id} />
            ))}
          </div>
        </div>
      )}
      
      
      {/* Error display */}
      {error && (
        <div style={{ 
          background: 'rgba(244, 63, 94, 0.2)', 
          border: '1px solid var(--accent-color)',
          borderRadius: '8px',
          padding: '10px',
          marginBottom: '10px',
          color: '#ff6b6b',
          textAlign: 'center'
        }}>
          {error}
        </div>
      )}
      
      {/* Balance warning */}
      {!canAfford && selectedCards.length > 0 && (
        <div style={{ 
          background: 'rgba(255, 165, 0, 0.2)', 
          borderRadius: '8px',
          padding: '8px',
          marginBottom: '10px',
          color: '#ffa500',
          textAlign: 'center',
          fontSize: '0.9rem'
        }}>
          ⚠️ በቂ ሂሳብ የለዎትም! ({user.balance} ብር አሎት)
        </div>
      )}
      
      <div style={{ 
        flex: 1, 
        overflowY: 'auto', 
        display: 'grid', 
        gridTemplateColumns: 'repeat(auto-fill, minmax(60px, 1fr))', 
        gap: '10px', 
        padding: '5px',
        marginBottom: '20px'
      }}>
        {Array.from({ length: totalCards }, (_, i) => i + 1).map(num => {
          const isSelected = selectedCards.includes(num);
          // It's truly 'taken' (unavailable) only if the server says it's taken AND we haven't selected it ourselves locally
          const isUnavailable = takenCards.includes(num) && !isSelected;
          
          let bg = 'rgba(255,255,255,0.1)';
          let color = 'white';
          
          if (isUnavailable) {
            bg = '#ff3b3b';
            color = 'white';
          } else if (isSelected) {
            bg = 'var(--primary-color)';
            color = 'black';
          }
          
          return (
            <button
              key={num}
              onClick={() => toggleCard(num)}
              onMouseEnter={() => setHoveredCard(num)}
              onMouseLeave={() => setHoveredCard(prev => (prev === num ? null : prev))}
              style={{
                padding: '10px 5px',
                background: bg,
                color: color,
                border: '1px solid var(--glass-border)',
                borderRadius: '8px',
                cursor: isUnavailable ? 'not-allowed' : 'pointer',
                fontWeight: 'bold',
                transition: 'all 0.2s',
                opacity: isUnavailable ? 0.7 : 1
              }}
              disabled={isUnavailable}
              aria-label={`ካርድ ${num}${isUnavailable ? ' (ተይዟል)' : ''}`}
            >
              {num}
            </button>
          );
        })}
      </div>
      
      <p style={{ textAlign: 'center', color: 'var(--text-muted)', marginBottom: 10 }}>
        ጠቅላላ ዋጋ: {totalCost} ብር
      </p>
      
      <div className="lobby-actions">
        <button
          className="btn"
          style={{ background: '#333' }}
          onClick={onCancel}
          disabled={buying}
        >
          ይቅር
        </button>
        <button
          className="btn btn-primary"
          onClick={handleBuy}
          disabled={buying || selectedCards.length === 0 || !canAfford || !countdownActive}
        >
          {buying ? 'በመግዛት ላይ...' : 'ግዢውን ያረጋግጡ'}
        </button>
      </div>

      {/* Hover popup — full grid of the card under the cursor (desktop) */}
      {hoveredCard != null && (
        <div className="card-hover-preview">
          <BingoPreview id={hoveredCard} />
        </div>
      )}
    </div>
  );
}
