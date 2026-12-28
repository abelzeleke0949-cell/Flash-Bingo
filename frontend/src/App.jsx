import { useState, useEffect, useCallback, useRef } from 'react';
import { io } from 'socket.io-client';
import GameRoom from './components/GameRoom';
import CardSelection from './components/CardSelection';
import RoomSelection from './components/RoomSelection';
import HelpChat from './components/HelpChat';
import WinnerCard from './components/WinnerCard';
import PromoBanner from './components/PromoBanner';
import { getAuthHeaders } from './utils/auth';
import SpinWheel from './components/SpinWheel';
import Ludo, { LudoEntry } from './components/Ludo';

// Format a birr amount to at most 2 decimal places, trimming trailing zeros.
// 33.333... → "33.33"   100 → "100"   49.5 → "49.5"
function fmt(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return String(amount ?? '');
  return parseFloat(amount.toFixed(2)).toString();
}
import { speakNumber, preloadNumberSounds } from './utils/amharicNumbers';
import { hasBingo } from './utils/bingoWin';
import { playGameStart, playGameEnd, preloadGameSounds } from './utils/gameSounds';
import { stopVoice, voiceTimeLeftMs } from './utils/voicePlayer';

// Initialize socket outside component to prevent re-creation
// Use a dynamic auth callback so it always grabs the latest Telegram initData on connect/reconnect
const socket = io({
  auth: (cb) => {
    cb({ initData: window.Telegram?.WebApp?.initData || '' });
  }
});

// Longest a BINGO press waits for the player's mark taps to be saved first
const MARK_WAIT_BEFORE_CLAIM_MS = 3000;

// "I'm here" signal, every 2 seconds while the app is on screen. When it stops
// (battery dead, data off, airplane mode, Telegram closed, screen locked), the
// server marks and claims this player's bought cards for them
// (backend/services/offlinePlay.js), so a card still wins and is paid.
function sendAlive() {
  if (socket.connected && document.visibilityState === 'visible') socket.emit('alive');
}
setInterval(sendAlive, 2000);
document.addEventListener('visibilitychange', sendAlive);
socket.on('connect', sendAlive);

// Opened from the bot's "🎲 Play Ludo" button (?open=ludo): start on Ludo.
// Read once and removed from the address, so a reload starts normally.
function takeOpenLudoRequest() {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get('open') !== 'ludo') return false;
    url.searchParams.delete('open');
    window.history.replaceState(window.history.state, '', url.toString());
    return true;
  } catch {
    return false;
  }
}
const startOnLudo = takeOpenLudoRequest();

// The last number of a round stays on screen at least this long before the
// results replace it (longer if its voice is still speaking) …
const LAST_NUMBER_SHOWN_MS = 1000;
// … but the results are never held back longer than this: the server opens the
// next round 3 seconds after the results.
const MAX_RESULTS_DELAY_MS = 1600;

function App() {
  const [user, setUser] = useState(null);
  const [gameState, setGameState] = useState(null);
  const [view, setView] = useState(startOnLudo ? 'ludo' : 'roomSelection');
  const [roomStake, setRoomStake] = useState(null);
  const [myCards, setMyCards] = useState([]);
  const [hideBalance, setHideBalance] = useState(false);
  const [winnerInfo, setWinnerInfo] = useState(null);
  const [playerCount, setPlayerCount] = useState(null);
  // Running deposit-bonus promotion (header banner), or null
  const [promotion, setPromotion] = useState(null);
  const [isDisconnected, setIsDisconnected] = useState(false);
  // Per-room live status for the room-list badges ({ [stake]: { state, playing } })
  const [roomStatuses, setRoomStatuses] = useState(null);
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('lightBingoTheme') || 'dark'; } catch { return 'dark'; }
  });
  const [autoPlay, setAutoPlay] = useState(() => {
    try { return localStorage.getItem('lightBingoAutoPlay') === 'true'; } catch { return false; }
  });
  const [soundEnabled, setSoundEnabled] = useState(() => {
    try { return localStorage.getItem('lightBingoSound') !== 'false'; } catch { return true; }
  });

  // Apply the theme to the document root so every CSS variable (and any
  // future page content) picks it up, and remember the choice for next visit.
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('lightBingoTheme', theme); } catch { /* noop */ }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme(prev => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const toggleAutoPlay = useCallback(() => {
    setAutoPlay(prev => {
      const next = !prev;
      try { localStorage.setItem('lightBingoAutoPlay', String(next)); } catch { /* noop */ }
      return next;
    });
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled(prev => {
      const newValue = !prev;
      try { localStorage.setItem('lightBingoSound', String(newValue)); } catch { /* noop */ }
      return newValue;
    });
  }, []);

  // After a mini-app reload all client state is gone. Once the user is known,
  // ask the server whether they still hold cards in a live game and, if so,
  // put them straight back in that game room instead of the room list.
  // Load all number voices into memory early so each call plays the instant
  // the number appears, instead of downloading the file at call time.
  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
    if (soundEnabled) {
      preloadNumberSounds();
      preloadGameSounds();
    } else {
      stopVoice();
    }
  }, [soundEnabled]);

  const sessionRestoredRef = useRef(false);
  useEffect(() => {
    if (!user || sessionRestoredRef.current) return;
    sessionRestoredRef.current = true;

    fetch('/api/active-game', { method: 'POST', headers: getAuthHeaders(), body: '{}' })
      .then(res => res.json())
      .then(data => {
        if (data?.success && data.stake && Array.isArray(data.cards) && data.cards.length > 0) {
          setMyCards(data.cards);
          setRoomStake(data.stake);
          setView('play');
        }
      })
      .catch(err => console.warn('Session restore failed:', err.message));
  }, [user]);

  // Use refs to track socket room membership and avoid stale closures
  const currentRoomRef = useRef(null);
  const isInitializedRef = useRef(false);
  const userRef = useRef(null);
  const myCardsRef = useRef([]);
  const gameStateRef = useRef(null);
  const viewRef = useRef(view);
  const soundEnabledRef = useRef(soundEnabled);
  // When the newest called number appeared on screen (performance.now())
  const numberShownAtRef = useRef(-Infinity);
  // Mark requests still on their way to the server (BINGO waits for them)
  const pendingMarksRef = useRef(new Set());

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
  // EFFECT 1.5: Registered players count (header badge, refreshed every 30s)
  // ============================================
  useEffect(() => {
    let cancelled = false;
    const fetchPlayerCount = () => {
      fetch('/api/stats/players')
        .then(res => res.json())
        .then(d => {
          if (!cancelled && d && typeof d.count === 'number') setPlayerCount(d.count);
        })
        .catch(() => {});
    };
    fetchPlayerCount();
    const timer = setInterval(fetchPlayerCount, 30000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // ============================================
  // EFFECT 1.6: Promotion banner (refreshed every minute, so it appears and
  // goes away on its own when the admin switches it or its dates pass)
  // ============================================
  useEffect(() => {
    let cancelled = false;
    const fetchPromotion = () => {
      fetch('/api/promotion')
        .then(res => res.json())
        .then(d => {
          if (cancelled) return;
          const p = d && d.promotion;
          // Hide it the moment its end date passes, without waiting for the server
          const ended = p && p.endsAt && new Date(p.endsAt) <= new Date();
          setPromotion(p && p.bannerText && !ended ? p : null);
        })
        .catch(() => {});
    };
    fetchPromotion();
    const timer = setInterval(fetchPromotion, 60000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // ============================================
  // EFFECT 2: Socket event listeners (set up once, use refs for state)
  // ============================================
  useEffect(() => {
    console.log('🔌 Setting up socket listeners...');

    const inRoom = () => !['roomSelection', 'ludo'].includes(viewRef.current);
    const ballOnScreen = () => ['play', 'watch'].includes(viewRef.current);

    // Say a number at the moment its ball appears — and only if it does: a
    // player who went back to the room list doesn't see the balls.
    const announceNumber = (number) => {
      if (!ballOnScreen()) return;
      numberShownAtRef.current = performance.now();
      if (soundEnabledRef.current) speakNumber(number);
    };

    // The results of a round, held back until its last number has been heard
    let pendingResults = null;
    const showPendingResults = () => {
      if (!pendingResults) return;
      const { timer, show } = pendingResults;
      pendingResults = null;
      clearTimeout(timer);
      show();
    };

    const handleGameState = (state) => {
      const prev = gameStateRef.current;
      if (prev?.id !== state?.id) showPendingResults();

      const sameRound = Boolean(prev && state && prev.id === state.id);
      const known = sameRound ? (prev.drawnNumbers || []) : [];
      const drawn = state?.drawnNumbers || [];
      // A snapshot read just before the newest call can arrive just after it —
      // never step back to the previous number
      const next = drawn.length < known.length ? { ...state, drawnNumbers: known } : state;
      gameStateRef.current = next;
      setGameState(next);

      // Announce the game starting the moment it flips from waiting/countdown to active
      if (state?.status === 'active' && prev?.status && prev.status !== 'active') {
        if (soundEnabledRef.current && inRoom()) playGameStart();
      } else if (sameRound && state.status === 'active' && drawn.length > known.length) {
        // The snapshot brought a new number before its own message did
        announceNumber(drawn[drawn.length - 1]);
      }
    };

    const handleNumberCalled = ({ number, drawnNumbers }) => {
      const prev = gameStateRef.current;
      // Not showing a round yet, or a snapshot already brought this number
      if (!prev || !number || drawnNumbers.length <= (prev.drawnNumbers || []).length) return;

      // Voice first, then the ball: both happen within the same frame
      announceNumber(number);
      const next = { ...prev, drawnNumbers };
      gameStateRef.current = next;
      setGameState(next);
    };

    const handleGameEnded = ({ winners }) => {
      const list = winners || [];
      // If the current user is among the winners, sync their balance from the server
      for (const w of list) {
        if (w.userId && w.userId === userRef.current?.telegramId && w.newBalance != null) {
          setUser(prev => prev ? { ...prev, balance: w.newBalance } : prev);
        }
      }

      const show = () => {
        if (soundEnabledRef.current && inRoom()) playGameEnd();
        // Show ALL winners — the pot is split equally among them
        setWinnerInfo({ winners: list });
        // Straight back to picking cards for the next round in the same room
        setView(prev => (prev === 'play' || prev === 'watch' ? 'selectCards' : prev));
        setMyCards([]);
      };

      // The round can end a moment after its last number is called. Let the
      // player see and hear that number before the results replace it.
      const ballTimeLeft = numberShownAtRef.current + LAST_NUMBER_SHOWN_MS - performance.now();
      const wait = ballOnScreen()
        ? Math.min(Math.max(ballTimeLeft, voiceTimeLeftMs(), 0), MAX_RESULTS_DELAY_MS)
        : 0;
      showPendingResults();
      pendingResults = { show, timer: setTimeout(showPendingResults, wait) };
    };

    const handleConnect = () => {
      console.log('🔌 Socket connected');
      showPendingResults();
      setIsDisconnected(false);
      // Re-join room if we were in one
      if (currentRoomRef.current) {
        socket.emit('joinRoom', currentRoomRef.current);
      }
      // Back after being offline mid-round: the server may have marked (or
      // won with) these cards meanwhile — show the cards as the server has them
      if (myCardsRef.current.length > 0) {
        fetch('/api/active-game', { method: 'POST', headers: getAuthHeaders(), body: '{}' })
          .then(res => res.json())
          .then(data => {
            if (data?.success && Array.isArray(data.cards) && data.cards.length > 0) setMyCards(data.cards);
          })
          .catch(err => console.warn('Card sync after reconnect failed:', err.message));
        fetch('/api/user', { method: 'POST', headers: getAuthHeaders(), body: '{}' })
          .then(res => res.json())
          .then(data => { if (data && data.balance != null) setUser(prev => prev ? { ...prev, balance: data.balance } : prev); })
          .catch(() => {});
      }
    };

    // Fires when the connection actually drops (network loss, server restart,
    // Telegram WebView backgrounding, etc). socket.io keeps retrying on its
    // own in the background — we just surface that to the player so a silent
    // stall doesn't look like the app froze mid-game.
    const handleDisconnect = (reason) => {
      console.log('🔌 Socket disconnected:', reason);
      setIsDisconnected(true);
    };

    const handleBalanceUpdate = ({ userId, balance }) => {
      if (userId && userId === userRef.current?.telegramId) {
        setUser(prev => prev ? { ...prev, balance } : prev);
      }
    };

    // All-rooms snapshot used by the room list, which isn't joined to any
    // single room and so never sees that room's 'gameState'.
    const handleRoomsStatus = (statuses) => {
      setRoomStatuses(statuses || {});
    };

    // Register listeners
    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('gameState', handleGameState);
    socket.on('numberCalled', handleNumberCalled);
    socket.on('gameEnded', handleGameEnded);
    socket.on('balanceUpdate', handleBalanceUpdate);
    socket.on('roomsStatus', handleRoomsStatus);

    return () => {
      console.log('🔌 Cleaning up socket listeners...');
      clearTimeout(pendingResults?.timer);
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('gameState', handleGameState);
      socket.off('numberCalled', handleNumberCalled);
      socket.off('gameEnded', handleGameEnded);
      socket.off('balanceUpdate', handleBalanceUpdate);
      socket.off('roomsStatus', handleRoomsStatus);
    };
  }, []); // Everything that changes is read through refs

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
    viewRef.current = view;
  }, [view]);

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

  // Right after choosing a stake: once that room's state arrives, go straight
  // to card selection, or to watch mode if a game is already being played.
  useEffect(() => {
    if (view !== 'joining' || !gameState || gameState.stakePerCard !== roomStake) return;
    const inProgress = gameState.state === 'PLAYING' || gameState.state === 'SETTLING' ||
      gameState.status === 'active' || gameState.status === 'settling';
    setView(inProgress ? 'watch' : 'selectCards');
  }, [view, gameState, roomStake]);

  // ============================================
  // CALLBACKS
  // ============================================
  
  const handleBuyCards = useCallback((cards, newBalance) => {
    setMyCards(cards);
    setUser(prev => prev ? { ...prev, balance: newBalance } : prev);
    setView('play');
  }, []);

  const handleMarkNumber = useCallback((cardId, number) => {
    if (!user) return Promise.resolve(false);

    // Marking still works while another player's BINGO is being settled, so a
    // player who completed a line on the same number can tap it and claim too.
    // The server validates everything else.
    const status = gameStateRef.current?.status;
    if (status === 'finished') return Promise.resolve(false);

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

    // Server call for persistence. Taps don't wait on it; auto-play does
    // (resolves true once the server has saved the mark). BINGO waits for
    // every mark still in flight (see claimBingo).
    const request = fetch('/api/mark-number', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ telegramId: user.telegramId, cardId, number, stake: roomStake })
    })
    .then(res => res.json())
    .then(data => {
      if (data.success && Array.isArray(data.cardsMarks)) {
        // Sync every card with server truth, as a UNION rather than a replace.
        // Marks fly in parallel — auto-play catch-up fires one request per
        // pending number at once, and a fast tapper does the same by hand — so
        // responses can land out of order. Each response carries the server's
        // snapshot as of ITS own write, so replacing wholesale lets an older
        // response erase a newer mark and the number pops back to unmarked.
        // The server uses $addToSet, so marks only ever accumulate; unioning
        // can never show a mark the server doesn't have.
        setMyCards(cards => cards.map(c => {
          const m = data.cardsMarks.find(x => x.cardId === c.cardId);
          if (!m) return c;
          const merged = new Set(c.markedNumbers || []);
          for (const n of m.markedNumbers) merged.add(n);
          return { ...c, markedNumbers: Array.from(merged) };
        }));
        return true;
      }
      revert();
      return false;
    })
    .catch(() => {
      revert();
      return false;
    });
    pendingMarksRef.current.add(request);
    request.finally(() => pendingMarksRef.current.delete(request));
    return request;
  }, [user, roomStake]);

  const claimBingo = useCallback(async (cardId) => {
    if (!user) return { success: false };

    // A player who taps the last number and presses BINGO right away would
    // otherwise send the claim before that mark is saved; the server judges
    // a claim on saved marks only and would refuse it, losing a shared win.
    // So wait for marks still on their way (at most a few seconds).
    const pending = [...pendingMarksRef.current];
    if (pending.length > 0) {
      await Promise.race([
        Promise.all(pending),
        new Promise(resolve => setTimeout(resolve, MARK_WAIT_BEFORE_CLAIM_MS))
      ]);
    }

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

  // ============================================
  // AUTO-PLAY: when the player turns it on, every called number is marked on
  // their cards and BINGO is pressed the moment a card wins. Same server
  // endpoints and checks as tapping by hand.
  // ============================================
  const autoDoneRef = useRef({ gameId: null, marked: new Set(), claimTries: new Set() });

  useEffect(() => {
    if (!autoPlay || view !== 'play' || !gameState || !user) return;
    const status = gameState.status;
    if (status !== 'active' && status !== 'settling') return;

    // Fresh round → forget what was done last round
    if (autoDoneRef.current.gameId !== gameState.id) {
      autoDoneRef.current = { gameId: gameState.id, marked: new Set(), claimTries: new Set() };
    }
    const done = autoDoneRef.current;
    const drawn = gameState.drawnNumbers || [];
    const cards = myCardsRef.current || [];
    if (cards.length === 0 || drawn.length === 0) return;

    // Mark every called number that's on a card and not marked yet. Turning
    // auto-play on mid-game catches up on numbers called before.
    const pending = [];
    for (const number of drawn) {
      if (done.marked.has(number)) continue;
      const card = cards.find(c => c.numbers?.includes(number) && !c.markedNumbers?.includes(number));
      if (!card) continue;
      done.marked.add(number);
      pending.push(
        handleMarkNumber(card.cardId, number).then(ok => {
          if (!ok) done.marked.delete(number); // let a later pass retry it
          return ok;
        })
      );
    }

    Promise.all(pending).then(() => {
      if (autoDoneRef.current !== done) return;
      const calledMarks = new Set(['FREE', ...drawn]);
      for (const card of cards) {
        // Claim with what's actually marked on the server-synced card plus
        // what we just marked (called numbers on this card)
        const marks = (card.numbers || []).filter(n => calledMarks.has(n));
        if (!hasBingo(card.numbers || [], marks, roomStake)) continue;

        // One attempt per card per called number — if the server says no
        // (e.g. a mark hadn't reached the server yet), try again next call
        const tryKey = `${card.cardId}:${drawn.length}`;
        if (done.claimTries.has(tryKey)) continue;
        done.claimTries.add(tryKey);
        claimBingo(card.cardId);
      }
    });
  }, [autoPlay, view, gameState?.id, gameState?.status, gameState?.drawnNumbers, user, roomStake, handleMarkNumber, claimBingo]);

  const handleSelectRoom = useCallback((stake) => {
    // Clear the previous room's state so we route on this room's state only
    gameStateRef.current = null;
    setGameState(null);
    setRoomStake(stake);
    setView('joining');
  }, []);

  const handleBackToRooms = useCallback(() => {
    setRoomStake(null);
    setView('roomSelection');
    gameStateRef.current = null;
    setGameState(null);
    setMyCards([]);
    stopVoice();
  }, []);

  // ============================================
  // RENDER
  // ============================================
  
  if (!user) {
    return (
      <div style={{ color: 'var(--text-color)', padding: 20, textAlign: 'center', marginTop: 50 }}>
        <div style={{ fontSize: 24, marginBottom: 10, color: '#00c8ff' }}>⚡ Light Bingo</div>
        <div style={{ fontSize: 16, marginBottom: 8 }}>የተጠቃሚ መረጃ በመጫን ላይ...</div>
        <div style={{ fontSize: 14, opacity: 0.7 }}>እባክዎ በቴሌግራም ቦት በኩል ይክፈቱ።</div>
      </div>
    );
  }

  return (
    <div className="app-container">
      {isDisconnected && (
        <div className="network-banner">
          <span className="network-banner-spinner" />
          ግንኙነት ተቋርጧል (Connection lost)
        </div>
      )}

      <div className="app-header">
        <div className="header-left">
          <div className="title-section">
            <h1 className="title">⚡ Light Bingo</h1>
            <span className="players-badge" title="የተመዘገቡ ተጫዋቾች">👥 {playerCount ?? '—'} users</span>
          </div>
        </div>
        <div className="header-right">
          <button
            className="theme-toggle-btn"
            onClick={toggleTheme}
            title={theme === 'light' ? 'ወደ ጨለማ ገጽታ ይቀይሩ (Switch to dark mode)' : 'ወደ ብሩህ ገጽታ ይቀይሩ (Switch to light mode)'}
            aria-label="Toggle light/dark mode"
          >
            {theme === 'light' ? '🌙' : '☀️'}
          </button>
          <button
            className="theme-toggle-btn"
            onClick={toggleSound}
            title={soundEnabled ? 'ድምጽ ያጥፉ (Turn off sound)' : 'ድምጽ ያብሩ (Turn on sound)'}
            aria-label="Toggle sound"
          >
            {soundEnabled ? '🔊' : '🔇'}
          </button>
          <div className="balance-box">
            <span className="balance-amount">
              {hideBalance ? '***' : `${fmt(user.balance)} ብር`}
            </span>
            <span className="eye-toggle" onClick={() => setHideBalance(!hideBalance)}>
              {hideBalance ? '👁️' : '🙈'}
            </span>
          </div>
        </div>
      </div>

      {/* Promotion only on the stake selection screen, never over card selection or play */}
      {view === 'roomSelection' && <PromoBanner promotion={promotion} />}

      {/* Spin the wheel, while the admin has it on (real depositors, once per switch-on) */}
      {view === 'roomSelection' && (
        <SpinWheel onBalance={(balance) => setUser(prev => prev ? { ...prev, balance } : prev)} />
      )}

      {/* Ludo: a separate game with its own tables (components/Ludo.jsx) */}
      {view === 'roomSelection' && <LudoEntry onOpen={() => setView('ludo')} />}
      {view === 'ludo' && (
        <Ludo
          socket={socket}
          onExit={() => setView('roomSelection')}
          onBalance={(balance) => setUser(prev => prev ? { ...prev, balance } : prev)}
        />
      )}

      {view === 'roomSelection' && (
        <RoomSelection onSelectRoom={handleSelectRoom} roomStatuses={roomStatuses} />
      )}

      {/* Help chat only on the room list, where it can't cover cards in play */}
      {view === 'roomSelection' && <HelpChat />}

      {view === 'joining' && (
        <div className="glass-panel" style={{ textAlign: 'center', padding: '30px 16px' }}>
          <p>ከአገልጋዩ ጋር በመገናኘት ላይ...</p>
        </div>
      )}

      {view === 'selectCards' && (
        <CardSelection
          gameState={gameState}
          user={user}
          roomStake={roomStake}
          socket={socket}
          onBuy={handleBuyCards}
          onCancel={handleBackToRooms}
        />
      )}

      {(view === 'watch' || view === 'play') && (
        <GameRoom 
          gameState={gameState}
          isPlay={view === 'play'}
          myCards={myCards}
          onMarkNumber={handleMarkNumber}
          autoPlay={autoPlay}
          onToggleAutoPlay={toggleAutoPlay}
          onClaimBingo={claimBingo}
          onClose={() => setView('selectCards')}
          onBackToRooms={handleBackToRooms}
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
          {/* This celebration screen keeps its dark styling in both themes — its
              light-on-dark text (e.g. #cce8ff) is only readable against a dark
              panel, and a full-bleed dark backdrop already covers the page.
              color is pinned here too so plain text (winner name/amount below,
              which sets no color of its own) doesn't inherit var(--text-color)
              and go dark-on-dark in light mode. */}
          <div className="glass-panel" style={{ textAlign: 'center', maxWidth: 400, width: '90%', padding: '30px', background: 'rgba(6, 16, 36, 0.94)', color: '#eaf6ff', border: '1px solid rgba(0,200,255,0.4)', boxShadow: '0 0 40px rgba(0,200,255,0.3)', maxHeight: '92vh', overflowY: 'auto' }}>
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
                    <div style={{ fontSize: '1.2rem', marginBottom: 8 }}><strong style={{ color: 'var(--primary-color)' }}>{winnerInfo.winners.length > 1 ? 'የተካፈለው መጠን:' : 'ያሸነፉት መጠን:'}</strong> {fmt(w.amount)} ብር</div>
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
