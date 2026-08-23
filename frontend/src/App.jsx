import { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react';
import { io } from 'socket.io-client';
import Lobby from './components/Lobby';
import GameRoom from './components/GameRoom';
import CardSelection from './components/CardSelection';
import RoomSelection from './components/RoomSelection';
import { getAuthHeaders } from './utils/auth';

// Initialize socket outside component to prevent re-creation
// Use a dynamic auth callback so it always grabs the latest Telegram initData on connect/reconnect
const socket = io({
  auth: (cb) => {
    cb({ initData: window.Telegram?.WebApp?.initData || '' });
  }
});

// Parses "B15" → { letter: "B", num: "15" }
function parseNumber(str) {
  if (!str || str === 'FREE') return { letter: '', num: str };
  const letter = str[0];
  const num = str.substring(1);
  return { letter, num };
}

// Renders the winner's bingo card with all their marks + highlighted winning line
const WinnerCard = memo(function WinnerCard({ winner }) {
  const numbers = winner.cardNumbers || [];
  const marked = winner.markedNumbers || [];
  const pattern = new Set(winner.winningPattern || []);
  if (numbers.length === 0) return null;

  return (
    <div style={{ margin: '14px auto', maxWidth: 320 }}>
      <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginBottom: 6 }}>
        የአሸናፊው ካርድ #{winner.cardId}
      </div>
      <div className="bingo-header-row">
        {['B', 'I', 'N', 'G', 'O'].map(l => (
          <div key={l} style={{ color: '#ffffff', textShadow: '0 0 10px rgba(255,255,255,0.5)' }}>{l}</div>
        ))}
      </div>
      <div className="bingo-grid">
        {numbers.map((num, i) => {
          const isMarked = num === 'FREE' || marked.includes(num);
          const isWinning = pattern.has(i);
          const { num: numPart } = parseNumber(num);
          return (
            <div
              key={i}
              className={`grid-cell ${isMarked ? 'marked' : ''} ${num === 'FREE' ? 'free-cell' : ''}`}
              style={isWinning ? {
                background: 'linear-gradient(135deg, #ffd700, #ffa500)',
                border: '2px solid #fff',
                boxShadow: '0 0 12px rgba(255,215,0,0.9)'
              } : undefined}
            >
              {num === 'FREE' ? 'FREE' : <span><span style={{ color: '#ffffff' }}>{numPart}</span></span>}
            </div>
          );
        })}
      </div>
    </div>
  );
});

function App() {
  const [user, setUser] = useState(null);
  const [gameState, setGameState] = useState(null);
  const [view, setView] = useState('roomSelection');
  const [roomStake, setRoomStake] = useState(null);
  const [myCards, setMyCards] = useState([]);
  const [hideBalance, setHideBalance] = useState(false);
  const [winnerInfo, setWinnerInfo] = useState(null);
  const [bingoClaims, setBingoClaims] = useState([]);
  
  // Use refs to track socket room membership and avoid stale closures
  const currentRoomRef = useRef(null);
  const isInitializedRef = useRef(false);
  const userRef = useRef(null);
  const myCardsRef = useRef([]);
  const winnerInfoRef = useRef(null);
  const gameIdRef = useRef(null);
  const gameStateRef = useRef(null);

  // ============================================
  // EFFECT 1: Run-once initialization (Telegram WebApp + User fetch)
  // ============================================
  useEffect(() => {
    if (isInitializedRef.current) return;
    isInitializedRef.current = true;

    console.log('🚀 App initialization...');

    // Initialize Telegram WebApp
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
    }

    // Get Telegram initData (for production HMAC auth) or fallback telegramId (dev)
    const initData = tg?.initData || '';
    const telegramId = tg?.initDataUnsafe?.user?.id?.toString() || '123456789';

    console.log('📱 Telegram initData present:', !!initData);
    console.log('👤 Telegram ID:', telegramId);

    // Build headers - send initData if available for proper auth
    const headers = { 
      'Content-Type': 'application/json',
      'ngrok-skip-browser-warning': '69420'
    };
    if (initData) {
      headers['Authorization'] = `Bearer ${initData}`;
    }

    // Fetch User Info
    fetch('/api/user', {
      method: 'POST',
      headers,
      body: JSON.stringify({ telegramId })
    })
    .then(res => res.json())
    .then(data => {
      if (!data.error) {
        setUser(data);
        console.log('✅ User loaded:', data.telegramId);
      }
    })
    .catch(err => {
      console.error('❌ Failed to fetch user:', err);
    });
  }, []); // Empty dependency - runs ONCE

  // ============================================
  // EFFECT 2: Socket event listeners (set up once, use refs for state)
  // ============================================
  useEffect(() => {
    console.log('🔌 Setting up socket listeners...');

    const handleGameState = (state) => {
      // A brand-new game starting invalidates any winner cards still on screen
      if (state?.id && gameIdRef.current && gameIdRef.current !== state.id) {
        setBingoClaims([]);
      }
      if (state?.id) gameIdRef.current = state.id;
      gameStateRef.current = state;
      setGameState(state);
    };

    const handleNumberCalled = ({ number, drawnNumbers }) => {
      setGameState(prev => prev ? { ...prev, drawnNumbers } : prev);
    };

    const handleGameEnded = ({ winners }) => {
      setBingoClaims([]);
      if (winners && winners.length > 0) {
        // Show ALL winners — the pot is split equally among them
        setWinnerInfo({ winners });
        // If the current user is among the winners, sync their balance from the server
        for (const w of winners) {
          if (w.userId && w.userId === userRef.current?.telegramId && w.newBalance != null) {
            setUser(prev => prev ? { ...prev, balance: w.newBalance } : prev);
          }
        }
      } else {
        setWinnerInfo({ winners: [] });
      }
      setView('lobby');
      setMyCards([]);
    };

    const handleConnect = () => {
      console.log('🔌 Socket connected');
      // Re-join room if we were in one
      if (currentRoomRef.current) {
        socket.emit('joinRoom', currentRoomRef.current);
      }
    };

    const handleBingoClaimed = (claim) => {
      // Once final results are on screen, ignore straggler claim broadcasts —
      // the winner's card is already included in the results modal
      if (winnerInfoRef.current) return;
      // Multiple players can bingo simultaneously — stack every claim so
      // all winners' cards stay visible until final results arrive
      setBingoClaims(prev => {
        if (prev.some(c => c.userId === claim.userId && c.cardId === claim.cardId)) return prev;
        return [...prev, claim];
      });
    };

    const handleBalanceUpdate = ({ userId, balance }) => {
      if (userId && userId === userRef.current?.telegramId) {
        setUser(prev => prev ? { ...prev, balance } : prev);
      }
    };

    // Register listeners
    socket.on('connect', handleConnect);
    socket.on('gameState', handleGameState);
    socket.on('numberCalled', handleNumberCalled);
    socket.on('gameEnded', handleGameEnded);
    socket.on('bingoClaimed', handleBingoClaimed);
    socket.on('balanceUpdate', handleBalanceUpdate);

    return () => {
      console.log('🔌 Cleaning up socket listeners...');
      socket.off('connect', handleConnect);
      socket.off('gameState', handleGameState);
      socket.off('numberCalled', handleNumberCalled);
      socket.off('gameEnded', handleGameEnded);
      socket.off('bingoClaimed', handleBingoClaimed);
      socket.off('balanceUpdate', handleBalanceUpdate);
    };
  }, []); // Empty dependency - runs ONCE

  // ============================================
  // EFFECT 2.5: Keep userRef in sync for socket callbacks
  // ============================================
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    myCardsRef.current = myCards;
  }, [myCards]);

  useEffect(() => {
    winnerInfoRef.current = winnerInfo;
  }, [winnerInfo]);

  // ============================================
  // EFFECT 3: Room joining (only when roomStake changes)
  // ============================================
  useEffect(() => {
    if (!roomStake) return;

    console.log('🎮 Joining room:', roomStake);
    
    // Leave previous room
    if (currentRoomRef.current && currentRoomRef.current !== roomStake) {
      socket.emit('leaveRoom', currentRoomRef.current);
    }

    // Join new room
    socket.emit('joinRoom', roomStake);
    currentRoomRef.current = roomStake;

    // Request game state
    socket.emit('getGameState', roomStake);
  }, [roomStake]); // Only depends on roomStake

  // ============================================
  // EFFECT 4: Handle game state transitions
  // ============================================
  useEffect(() => {
    if (!gameState) return;

    // Auto-transition from card selection to play when game starts
    if (gameState.state === 'PLAYING' && view === 'selectCards') {
      if (myCards.length > 0) {
        setView('play');
      } else {
        setView('watch');
      }
    }
  }, [gameState?.state]); // Only depends on game state

  // ============================================
  // CALLBACKS
  // ============================================
  
  const handleBuyCards = useCallback((cards, newBalance) => {
    setMyCards(cards);
    setUser(prev => prev ? { ...prev, balance: newBalance } : prev);
    setView('play');
  }, []);

  const handleMarkNumber = useCallback((cardId, number) => {
    if (!user) return;

    // Board is frozen once someone bingos — marking then would just
    // flash the cell and snap back when the server rejects it
    const status = gameStateRef.current?.status;
    if (status && status !== 'active') return;

    // The number may appear on several of this player's cards — mark them all
    const targetIds = myCardsRef.current
      .filter(c => c.numbers?.includes(number) && !c.markedNumbers?.includes(number))
      .map(c => c.cardId);

    const revert = () => setMyCards(cards => cards.map(c =>
      targetIds.includes(c.cardId)
        ? { ...c, markedNumbers: (c.markedNumbers || []).filter(n => n !== number) }
        : c
    ));

    // Optimistic update: mark instantly on every matching card for zero lag
    setMyCards(cards => cards.map(c =>
      targetIds.includes(c.cardId)
        ? { ...c, markedNumbers: [...(c.markedNumbers || []), number] }
        : c
    ));

    // Non-blocking server call for persistence
    fetch('/api/mark-number', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ telegramId: user.telegramId, cardId, number, stake: roomStake })
    })
    .then(res => res.json())
    .then(data => {
      if (data.success && Array.isArray(data.cardsMarks)) {
        // Sync every card with server truth
        setMyCards(cards => cards.map(c => {
          const m = data.cardsMarks.find(x => x.cardId === c.cardId);
          return m ? { ...c, markedNumbers: m.markedNumbers } : c;
        }));
      } else {
        revert();
      }
    })
    .catch(revert);
  }, [user, roomStake]);

  const claimBingo = useCallback((cardId) => {
    if (!user) return Promise.resolve({ success: false });
    
    return fetch('/api/claim-bingo', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ telegramId: user.telegramId, cardId, stake: roomStake })
    })
    .then(res => res.json())
    .then(data => {
      // On success the server opens a short settlement window for simultaneous
      // bingos; the final result (with all winners + shared amounts) arrives
      // via the 'gameEnded' socket event, so nothing is set here.
      return data;
    })
    .catch(err => {
      console.error('Claim bingo error:', err);
      return { success: false, message: 'ግንኙነት ተቋርጧል (Network Error)' };
    });
  }, [user, roomStake]);

  const handleSelectRoom = useCallback((stake) => {
    setRoomStake(stake);
    setView('lobby');
  }, []);

  const handleBackToRooms = useCallback(() => {
    setRoomStake(null);
    setView('roomSelection');
    setGameState(null);
    setMyCards([]);
  }, []);

  // ============================================
  // RENDER
  // ============================================
  
  if (!user) {
    return (
      <div style={{ color: 'white', padding: 20, textAlign: 'center', marginTop: 50 }}>
        <div style={{ fontSize: 24, marginBottom: 10, color: '#00c8ff' }}>⚡ Light Bingo</div>
        <div style={{ fontSize: 16, marginBottom: 8 }}>የተጠቃሚ መረጃ በመጫን ላይ...</div>
        <div style={{ fontSize: 14, opacity: 0.7 }}>እባክዎ በቴሌግራም ቦት በኩል ይክፈቱ።</div>
      </div>
    );
  }

  return (
    <div className="app-container">
      <div className="app-header">
        <h1 className="title">⚡ Light Bingo</h1>
        <div className="balance-box">
          <span className="balance-amount">
            {hideBalance ? '***' : `${user.balance} ብር`}
          </span>
          <span className="eye-toggle" onClick={() => setHideBalance(!hideBalance)}>
            {hideBalance ? '👁️' : '🙈'}
          </span>
        </div>
      </div>

      {view === 'roomSelection' && (
        <RoomSelection onSelectRoom={handleSelectRoom} />
      )}

      {view === 'lobby' && (
        <Lobby 
          gameState={gameState} 
          roomStake={roomStake}
          onWatch={() => setView('watch')}
          onPlay={() => setView('selectCards')}
          onBack={handleBackToRooms}
        />
      )}

      {view === 'selectCards' && (
        <CardSelection 
          gameState={gameState}
          user={user}
          roomStake={roomStake}
          socket={socket}
          onBuy={handleBuyCards}
          onCancel={() => setView('lobby')}
        />
      )}

      {(view === 'watch' || view === 'play') && (
        <GameRoom 
          gameState={gameState}
          isPlay={view === 'play'}
          myCards={myCards}
          onMarkNumber={handleMarkNumber}
          onClaimBingo={claimBingo}
          onClose={() => setView('lobby')}
          onRefund={(newBalance) => {
            setUser(prev => prev ? { ...prev, balance: newBalance } : prev);
            setMyCards([]);
          }}
          user={user}
          roomStake={roomStake}
        />
      )}

      {bingoClaims.length > 0 && (
        <div className="claims-stack">
          <button
            onClick={() => setBingoClaims([])}
            style={{
              alignSelf: 'flex-end',
              background: 'rgba(255,215,0,0.15)',
              border: '1px solid rgba(255,215,0,0.5)',
              color: '#ffd700',
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: 700,
              borderRadius: '8px',
              padding: '4px 10px'
            }}
          >
            ✖ ዝጋ
          </button>
          {bingoClaims.map((claim, i) => (
            <div
              key={`${claim.userId}-${claim.cardId}-${i}`}
              className="glass-panel winner-card-panel"
              style={{ animationDelay: `${i * 120}ms` }}
            >
              <div style={{ fontSize: '1.5rem', fontWeight: 900, color: '#ffd700', textShadow: '0 0 15px rgba(255,215,0,0.7)' }}>
                🏆 {claim.name} — BINGO!
              </div>
              <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)', margin: '4px 0 2px' }}>
                እንዴት እንዳሸነፈ የአሸናፊውን ካርድ ይመልከቱ 👇
              </div>
              <WinnerCard winner={claim} />
            </div>
          ))}
        </div>
      )}

      {winnerInfo && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(0,0,0,0.85)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 9999
        }}>
          <div className="glass-panel" style={{ textAlign: 'center', maxWidth: 400, width: '90%', padding: '30px', border: '1px solid rgba(0,200,255,0.4)', boxShadow: '0 0 40px rgba(0,200,255,0.3)', maxHeight: '92vh', overflowY: 'auto' }}>
            <div style={{ fontSize: '3rem', marginBottom: '8px', filter: 'drop-shadow(0 0 20px rgba(0,200,255,0.8))' }}>⚡</div>
            <h1 style={{ color: 'var(--primary-color)', fontSize: '3rem', margin: '0 0 10px 0', textShadow: '0 0 20px rgba(0,200,255,0.7)' }}>BINGO!</h1>
            <h2 style={{ marginBottom: 16, color: '#cce8ff' }}>Light Bingo - ጨዋታው አልቋል</h2>
            {winnerInfo.winners && winnerInfo.winners.length > 0 ? (
              <>
                {winnerInfo.winners.length > 1 && (
                  <div style={{
                    margin: '0 0 14px 0',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: 'linear-gradient(135deg, rgba(255,215,0,0.18), rgba(255,165,0,0.12))',
                    border: '1px solid rgba(255,215,0,0.5)',
                    color: '#ffd700',
                    fontSize: '1.05rem',
                    fontWeight: '800'
                  }}>
                    🏆 {winnerInfo.winners.length} አሸናፊዎች! ገንዘቡ በእኩልነት ተካፍሏል
                  </div>
                )}
                {winnerInfo.winners.map((w, i) => (
                  <div key={i} style={i < winnerInfo.winners.length - 1 ? {
                    paddingBottom: 14,
                    marginBottom: 14,
                    borderBottom: '1px solid rgba(255,255,255,0.15)'
                  } : undefined}>
                    <div style={{ fontSize: '1.2rem', marginBottom: 8 }}><strong style={{ color: 'var(--primary-color)' }}>አሸናፊ:</strong> 🏆 {w.name}</div>
                    <div style={{ fontSize: '1.2rem', marginBottom: 8 }}><strong style={{ color: 'var(--primary-color)' }}>{winnerInfo.winners.length > 1 ? 'የተካፈለው መጠን:' : 'ያሸነፉት መጠን:'}</strong> {w.amount} ብር</div>
                    <WinnerCard winner={w} />
                  </div>
                ))}
              </>
            ) : (
              <div style={{ fontSize: '1.2rem', marginBottom: 20, color: '#cce8ff' }}>ጨዋታው አልቋል — አሸናፊ የለም</div>
            )}
            <button className="btn btn-primary" onClick={() => setWinnerInfo(null)} style={{ width: '100%' }}>አሪፍ!</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
