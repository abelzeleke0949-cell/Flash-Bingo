import { useState, useEffect, useCallback, useRef } from 'react';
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

function App() {
  const [user, setUser] = useState(null);
  const [gameState, setGameState] = useState(null);
  const [view, setView] = useState('roomSelection');
  const [roomStake, setRoomStake] = useState(null);
  const [myCards, setMyCards] = useState([]);
  const [hideBalance, setHideBalance] = useState(false);
  const [winnerInfo, setWinnerInfo] = useState(null);
  
  // Use refs to track socket room membership and avoid stale closures
  const currentRoomRef = useRef(null);
  const isInitializedRef = useRef(false);
  const userRef = useRef(null);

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
      setGameState(state);
    };

    const handleNumberCalled = ({ number, drawnNumbers }) => {
      setGameState(prev => prev ? { ...prev, drawnNumbers } : prev);
    };

    const handleGameEnded = ({ winners }) => {
      if (winners && winners.length > 0) {
        const w = winners[0];
        setWinnerInfo(w);
        // If the current user is the winner, sync their balance from the server
        if (w.userId && w.userId === userRef.current?.telegramId && w.newBalance != null) {
          setUser(prev => prev ? { ...prev, balance: w.newBalance } : prev);
        }
      } else {
        setWinnerInfo({ name: 'ማንም', amount: 0, cardId: 'N/A' });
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

    // Register listeners
    socket.on('connect', handleConnect);
    socket.on('gameState', handleGameState);
    socket.on('numberCalled', handleNumberCalled);
    socket.on('gameEnded', handleGameEnded);

    return () => {
      console.log('🔌 Cleaning up socket listeners...');
      socket.off('connect', handleConnect);
      socket.off('gameState', handleGameState);
      socket.off('numberCalled', handleNumberCalled);
      socket.off('gameEnded', handleGameEnded);
    };
  }, []); // Empty dependency - runs ONCE

  // ============================================
  // EFFECT 2.5: Keep userRef in sync for socket callbacks
  // ============================================
  useEffect(() => {
    userRef.current = user;
  }, [user]);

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

    // Optimistic update: mark instantly in UI for zero lag
    setMyCards(cards => cards.map(c =>
      c.cardId === cardId && !c.markedNumbers?.includes(number)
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
      if (data.success) {
        // Sync with server truth
        setMyCards(cards => cards.map(c =>
          c.cardId === cardId ? { ...c, markedNumbers: data.markedNumbers } : c
        ));
      } else {
        // Revert optimistic mark on failure
        setMyCards(cards => cards.map(c =>
          c.cardId === cardId ? { ...c, markedNumbers: (c.markedNumbers || []).filter(n => n !== number) } : c
        ));
      }
    })
    .catch(() => {
      // Revert on network error
      setMyCards(cards => cards.map(c =>
        c.cardId === cardId ? { ...c, markedNumbers: (c.markedNumbers || []).filter(n => n !== number) } : c
      ));
    });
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
      if (data.success) {
        setUser(prev => prev ? { ...prev, balance: data.newBalance || prev.balance } : prev);
        if (data.winner) {
          setWinnerInfo(data.winner);
        }
      }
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
          <div className="glass-panel" style={{ textAlign: 'center', maxWidth: 400, width: '90%', padding: '30px', border: '1px solid rgba(0,200,255,0.4)', boxShadow: '0 0 40px rgba(0,200,255,0.3)' }}>
            <div style={{ fontSize: '3rem', marginBottom: '8px', filter: 'drop-shadow(0 0 20px rgba(0,200,255,0.8))' }}>⚡</div>
            <h1 style={{ color: 'var(--primary-color)', fontSize: '3rem', margin: '0 0 10px 0', textShadow: '0 0 20px rgba(0,200,255,0.7)' }}>BINGO!</h1>
            <h2 style={{ marginBottom: 20, color: '#cce8ff' }}>Light Bingo - ጨዋታው አልቋል</h2>
            <div style={{ fontSize: '1.2rem', marginBottom: 10 }}><strong style={{ color: 'var(--primary-color)' }}>አሸናፊ:</strong> {winnerInfo.name}</div>
            <div style={{ fontSize: '1.2rem', marginBottom: 10 }}><strong style={{ color: 'var(--primary-color)' }}>ያሸነፉት መጠን:</strong> {winnerInfo.amount} ብር</div>
            <div style={{ fontSize: '1.2rem', marginBottom: 20 }}><strong style={{ color: 'var(--primary-color)' }}>ያሸነፈው ካርድ:</strong> #{winnerInfo.cardId}</div>
            <button className="btn btn-primary" onClick={() => setWinnerInfo(null)} style={{ width: '100%' }}>አሪፍ!</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
