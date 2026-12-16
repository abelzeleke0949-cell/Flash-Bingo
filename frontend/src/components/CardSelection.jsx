import { useState, useEffect, useRef, useCallback } from 'react';
import { getAuthHeaders } from '../utils/auth';
import { parseNumber } from '../utils/bingoFormat';
import { generateCardNumbers } from '../utils/cardGenerator';
import { maxCardsPerPlayer } from '../utils/bingoWin';

async function authFetch(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(body)
  });
  return res.json();
}

// Full 5x5 grid preview of a specific card (deterministic — same as server deal)
function BingoPreview({ id, salt }) {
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
        {generateCardNumbers(id, salt).map((num, i) => (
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

  const takenCards = gameState?.takenCards || [];
  // Latest selection, for socket callbacks that outlive a render
  const selectedRef = useRef(selectedCards);
  selectedRef.current = selectedCards;

  // Ask the server to hold `num` for this player. If someone else (a player or
  // a robot) already holds it, the server says no: the card is un-selected and
  // the player is told, instead of it looking like theirs until they press buy.
  // No answer within 5s (bad connection) leaves the selection as it is — the
  // reconnect handler below asks again.
  const reserveCard = useCallback((num) => {
    if (!socket) return;
    socket.timeout(5000).emit('reserve-card', { cardNum: num, stake: roomStake }, (err, res) => {
      if (err || !res || res.success) return;
      if (!selectedRef.current.includes(num)) return; // already un-selected by the player
      setSelectedCards(cards => cards.filter(c => c !== num));
      setError(`ካርድ #${num} አሁን በሌላ ተጫዋች ተይዟል — እባክዎ ሌላ ካርድ ይምረጡ`);
    });
  }, [socket, roomStake]);

  const toggleCard = (num) => {
    setError(null);

    if (takenCards.includes(num) && !selectedCards.includes(num)) return;

    if (selectedCards.includes(num)) {
      const remaining = selectedCards.filter(c => c !== num);
      setSelectedCards(remaining);
      if (socket) {
        socket.emit('release-card', { cardNum: num, stake: roomStake, userId: user.telegramId });
      }
    } else {
      const limit = user?.cardLimit ?? maxCardsPerPlayer(roomStake);
      if (selectedCards.length < limit) {
        setSelectedCards([...selectedCards, num]);
        reserveCard(num);
      } else {
        setError(`�%��%��<> �S��^�S" ${limit} �S��^-�<�%��S �%��%� �^~�^?�^"�O� �<-�%��^<�^%!`);
      }
    }
    }
  };

  // After a dropped connection, hold the selected cards again. The server keeps
  // them for 10 seconds after a disconnect; if it was longer and someone else
  // took one meanwhile, reserveCard un-selects it and tells the player.
  useEffect(() => {
    if (!socket) return;
    const handleReconnect = () => {
      for (const num of selectedRef.current) reserveCard(num);
    };
    socket.on('connect', handleReconnect);
    return () => socket.off('connect', handleReconnect);
  }, [socket, reserveCard]);


  useEffect(() => {
    return () => {
      // Release all soft locks held by this user upon unmount/cancel
      if (socket && user?.telegramId) {
        socket.emit('release-all-cards', { stake: roomStake, userId: user.telegramId });
      }
    };
  }, [socket, roomStake, user]);

  const handleBuy = async () => {
    if (selectedCards.length === 0) {
      setError("�S��%��S-�<Z �%��<��S�^� �S��S�<� �S��^-�<� �<-�^?�^"�O�!");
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
        setError(data.error || "�O?�<� �S��^?�%��^3�S��^?");
      }
    } catch (e) {
      setError("�S��^-�<�%��S �%��^~�O?�<>�%� �^<�<- �^�^.�%��%� �%��?^�O��^_�^?");
      console.error('Buy cards error:', e);
    }
    
    setBuying(false);
  };

  const totalCost = selectedCards.length * (gameState?.stakePerCard || roomStake || 10);
  const canAfford = user.balance >= totalCost;
  const countdownActive = gameState?.countdown > 0;
  const maxCards = user?.cardLimit ?? maxCardsPerPlayer(roomStake);
  const totalCards = 500;
  // One preview at a time — the most recently picked card. Derived from
  // selectedCards rather than held in its own state, so it can never disagree
  // with what's actually selected.
  const previewCard = selectedCards.length > 0 ? selectedCards[selectedCards.length - 1] : null;

  return (
    <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', maxHeight: '80vh' }}>
      {/* Countdown on the left, players on the right — the card preview pop-up
          appears in the middle of the screen, so it never covers either one */}
      <div className="selection-stats">
        <div className="selection-stat">
          <span className="selection-stat-label">ቆጠራ</span>
          <span className="selection-stat-value">{gameState?.countdown || 0} ሰከንድ</span>
        </div>
        <div className="selection-stat">
          <span className="selection-stat-label">ተጫዋቾች</span>
          <span className="selection-stat-value">{gameState?.playersCount ?? 0}</span>
        </div>
      </div>
      
      <h2 style={{ textAlign: 'center', marginBottom: 5 }}>
        {`እስከ ${maxCards} ካርዶችን ይምረጡ`}
      </h2>
      <p style={{ textAlign: 'center', color: 'var(--text-muted)', marginBottom: 10 }}>
        የተመረጠው: {selectedCards.length}/{maxCards}
      </p>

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
          ⚠️ በቂ ሂሳብ የለዎትም! ({parseFloat((user.balance || 0).toFixed(2))} ብር አሎት)
        </div>
      )}
      
      {/* 10 per row, small square buttons — 100 cards fit on screen without scrolling */}
      <div className="card-picker-grid">
        {Array.from({ length: totalCards }, (_, i) => i + 1).map(num => {
          const isSelected = selectedCards.includes(num);
          // It's truly 'taken' (unavailable) only if the server says it's taken AND we haven't selected it ourselves locally
          const isUnavailable = takenCards.includes(num) && !isSelected;
          
          let bg = 'var(--chip-bg)';
          let color = 'var(--text-color)';
          
          if (isUnavailable) {
            bg = '#ff3b3b';
            color = 'white';
          } else if (isSelected) {
            bg = 'var(--primary-color)';
            // Inverted from bg instead of a hardcoded 'black' so this stays
            // readable in light mode too, where --primary-color is black —
            // hardcoded black text would go invisible on a black background.
            color = 'var(--bg-color)';
          }
          
          return (
            <button
              key={num}
              onClick={() => toggleCard(num)}
              className="card-picker-btn"
              style={{
                background: bg,
                color: color,
                cursor: isUnavailable ? 'not-allowed' : 'pointer',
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
      
      {/* Footer: the preview sits BESIDE the price and buttons rather than above
          them, so the bottom block is only as tall as the card instead of card +
          price + buttons stacked. That difference goes back to the picker grid,
          which is what the preview was crowding out. */}
      <div className="selection-footer">
        {previewCard != null && (
          <div className="selected-hand-card">
            <BingoPreview id={previewCard} salt={gameState?.cardSalt || 0} />
            <button
              type="button"
              className="selected-hand-remove"
              onClick={() => toggleCard(previewCard)}
              aria-label={`ካርድ ${previewCard} ያስወግዱ`}
            >
              ✕
            </button>
          </div>
        )}

        <div className="selection-footer-actions">
          <p className="selection-total">
            ጠቅላላ ዋጋ: {totalCost} ብር
          </p>

          <div className="lobby-actions">
        <button
          className="btn back-btn"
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
        </div>
      </div>
    </div>
  );
}
