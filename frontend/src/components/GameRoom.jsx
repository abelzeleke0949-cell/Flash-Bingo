import { useState, useEffect, useCallback, useMemo } from 'react';
import { getAuthHeaders } from '../utils/auth';
import { parseNumber } from '../utils/bingoFormat';

// Letter color map
const LETTER_COLORS = { B: '#4fc3f7', I: '#81c784', N: '#ffb74d', G: '#ba68c8', O: '#e57373' };

// Telegram haptic tick so players feel that a tap registered
const hapticImpact = (style) => {
  try { window.Telegram?.WebApp?.HapticFeedback?.impactOccurred(style); } catch { /* noop */ }
};

export default function GameRoom({ gameState, isPlay, myCards, onMarkNumber, onClaimBingo, onClose, user, roomStake, onRefund, autoPlay, onToggleAutoPlay }) {
  // All 75 bingo numbers grouped by letter for the watch-mode reference display
  const allBingoColumns = useMemo(() => ({
    B: Array.from({ length: 15 }, (_, i) => `B${i + 1}`),
    I: Array.from({ length: 15 }, (_, i) => `I${i + 16}`),
    N: Array.from({ length: 15 }, (_, i) => `N${i + 31}`),
    G: Array.from({ length: 15 }, (_, i) => `G${i + 46}`),
    O: Array.from({ length: 15 }, (_, i) => `O${i + 61}`),
  }), []);
  const [cancelling, setCancelling] = useState(false);
  const [claimingId, setClaimingId] = useState(null);
  const [cancelMsg, setCancelMsg] = useState('');
  const [showWinPatterns, setShowWinPatterns] = useState(false);

  // Get winning pattern cells based on stake
  const getWinningPatterns = useCallback(() => {
    const patterns = [];
    
    // Rows (0-4, 5-9, 10-14, 15-19, 20-24)
    for (let row = 0; row < 5; row++) {
      patterns.push({
        type: 'row',
        cells: Array.from({ length: 5 }, (_, i) => row * 5 + i),
        label: `Row ${row + 1}`
      });
    }
    
    // Columns (0,5,10,15,20 etc)
    for (let col = 0; col < 5; col++) {
      patterns.push({
        type: 'col',
        cells: Array.from({ length: 5 }, (_, i) => col + i * 5),
        label: `Col ${col + 1}`
      });
    }
    
    // Diagonals
    patterns.push({
      type: 'diag',
      cells: [0, 6, 12, 18, 24],
      label: 'Diagonal \\'
    });
    patterns.push({
      type: 'diag',
      cells: [4, 8, 12, 16, 20],
      label: 'Diagonal /'
    });
    
    // 4 Corners (only for 10 Birr)
    if (roomStake === 10) {
      patterns.push({
        type: 'corners',
        cells: [0, 4, 20, 24],
        label: '4 Corners'
      });
    }
    
    return patterns;
  }, [roomStake]);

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

  const handleClaimBingo = useCallback(async (cardId) => {
    setClaimingId(cardId);
    setCancelMsg('');
    const res = await onClaimBingo(cardId);
    setClaimingId(null);
    if (res && !res.success) {
      setCancelMsg(`❌ ${res.message || 'ትክክለኛ BINGO አይደለም!'}`);
      setTimeout(() => setCancelMsg(''), 4000);
    } else if (res && res.success) {
      // Short settlement window — final results + instant payout arrive via 'gameEnded' in ~3s
      setCancelMsg('✅ BINGO! ውጤቱ በመወሰን ላይ...');
      setTimeout(() => setCancelMsg(''), 4000);
    }
  }, [onClaimBingo]);

  // Handle phone call / app focus interruption — re-join room on visibility restore
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        // Re-initialize Telegram WebApp in case it was suspended
        window.Telegram?.WebApp?.ready();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  if (!gameState) return null;

  const drawnNumbers = gameState.drawnNumbers || [];
  const currentNumber = drawnNumbers.length > 0 ? drawnNumbers[drawnNumbers.length - 1] : null;
  // Letter/number of the called number, driving the billiard ball below.
  // parseNumber(null) safely yields { letter: '', num: null }.
  const { letter: currentLetter, num: currentNum } = parseNumber(currentNumber);

  // All drawn numbers reversed so most recent is first
  const allCalledReversed = [...drawnNumbers].reverse();

  const isWaiting = gameState.state === 'COUNTDOWN' || gameState.status === 'waiting';
  const hasCards = myCards && myCards.length > 0;
  // 2-4 cards means a 2-row grid below — shrink the live-numbers panel so the
  // whole screen (panel + cards) fits without scrolling, which is what
  // actually keeps the cards from appearing to drift down mid-game.
  const isMultiCard = myCards && myCards.length > 1;
  const noOtherPlayers = gameState.playersCount <= 1;

  return (
    <div className="game-room" style={!isPlay ? { display: 'flex', flexDirection: 'column', height: 'calc(100vh - 80px)', gap: 0 } : undefined}>
      {/* Top bar */}
      <div className="top-bar-info" style={{ flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-start', gap: '6px 14px', marginBottom: 8 }}>
        <span>ተጫዋቾች: {gameState.playersCount}</span>
        <span>ደራሽ: {gameState.totalStake} ብር</span>
        {isPlay && hasCards && onToggleAutoPlay && (
          <button
            type="button"
            className={`auto-play-toggle ${autoPlay ? 'is-on' : ''}`}
            onClick={onToggleAutoPlay}
            aria-pressed={!!autoPlay}
            title="Auto: marks numbers and presses BINGO for you"
          >
            <span className="auto-play-knob" />
            Auto {autoPlay ? 'ON' : 'OFF'}
          </button>
        )}
      </div>

      {/* ── LIVE NUMBERS AREA ── */}
      {isPlay ? (
        /* Play mode or waiting: full live numbers area */
        <div className="glass-panel live-numbers-area" style={{ padding: isMultiCard ? '8px 12px' : '10px 14px', margin: '0 0 8px', minHeight: isMultiCard ? '130px' : '190px' }}>
          {/* Screen-reader channel for the called number. Mounted
              unconditionally: a live region inserted into the DOM at the same
              moment as its first content is commonly not announced, which would
              silently drop the first number of every game. */}
          <span className="called-ball-live" aria-live="polite" aria-atomic="true">
            {currentNumber ? `${currentLetter} ${currentNum}` : ''}
          </span>

          {currentNumber ? (
            <div className={`called-ball-stage ${isMultiCard ? 'is-compact' : ''}`}>
              {/* key={currentNumber} remounts the ball on every new call so the
                  CSS entrance animation replays. One element, so it's free. */}
              <div
                key={currentNumber}
                className="called-ball"
                style={{ '--ball-color': LETTER_COLORS[currentLetter] || '#4fc3f7' }}
                role="img"
                aria-label={`ወቅታዊ ቁጥር ${currentLetter} ${currentNum}`}
              >
                <span className="called-ball-inset" aria-hidden="true">
                  <span className="called-ball-text">
                    <span className="called-ball-letter">{currentLetter}</span>
                    <span className="called-ball-digit">{currentNum}</span>
                  </span>
                </span>
              </div>
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '16px 0', color: 'var(--text-muted)', fontSize: '15px' }}>
              {isWaiting ? `⏳ ጨዋታው በ ${gameState.countdown} ሰከንድ ይጀምራል...` : 'ቁጥሮች ሲጠሩ ይታያሉ'}
            </div>
          )}

          {/* Called numbers list — only in play mode. Height-capped + scrollable
              so this list growing (up to 75 numbers over a game) never pushes
              the cards below it down the page. Shrunk further for 2-4 cards,
              where the card grid below needs the extra room to fit on screen
              without scrolling — that's what actually keeps cards from
              appearing to drift down mid-game. */}
          {isPlay && allCalledReversed.length > 0 && (
            <div>
              <div style={{ fontSize: isMultiCard ? '10px' : '12px', color: 'var(--text-muted)', textAlign: 'center', marginBottom: '4px' }}>
                የተጠሩ ቁጥሮች ({drawnNumbers.length})
              </div>
              <div style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: isMultiCard ? '4px' : '6px',
                justifyContent: 'center',
                padding: '4px',
                maxHeight: isMultiCard ? '54px' : '110px',
                overflowY: 'auto'
              }}>
                {allCalledReversed.map((n, i) => {
                  const { letter, num } = parseNumber(n);
                  const isCurrent = i === 0;
                  return (
                    <div key={i} className={`called-number-bubble ${isCurrent ? 'is-current' : ''}`} style={{
                      padding: isMultiCard ? '2px 6px' : '3px 8px',
                      fontWeight: '800',
                      fontSize: isMultiCard ? (isCurrent ? '13px' : '11px') : (isCurrent ? '16px' : '13px'),
                      transition: 'all 0.2s'
                    }}>
                      <span className="called-number-letter">{letter}</span>
                      <span className="called-number-digit">{num}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* Cancel & Refund button — only during countdown with cards purchased and no other players */}
      {isPlay && isWaiting && hasCards && noOtherPlayers && (
        <div style={{ textAlign: 'center', margin: '0 0 8px' }}>
          <button
            onClick={handleCancelRefund}
            disabled={cancelling}
            className="cancel-refund-btn"
            style={{
              padding: '10px 24px',
              fontSize: '14px',
              cursor: cancelling ? 'not-allowed' : 'pointer',
              opacity: cancelling ? 0.7 : 1
            }}
          >
            {cancelling ? '⏳ በመሰረዝ ላይ...' : '❌ ጨዋታ ሰርዝ እና ገንዘብ መልስ'}
          </button>
        </div>
      )}

      {/* Global Message Area for Errors and Info */}
      {cancelMsg && (
        <div style={{
          margin: '0 0 8px',
          padding: '10px 14px',
          borderRadius: '8px',
          background: cancelMsg.startsWith('✅') ? 'rgba(76,209,55,0.15)' : (cancelMsg.startsWith('⚠️') ? 'rgba(255,165,0,0.15)' : 'rgba(244,63,94,0.15)'),
          color: cancelMsg.startsWith('✅') ? '#4cd137' : (cancelMsg.startsWith('⚠️') ? '#ffa502' : '#ff6b6b'),
          fontSize: '14px',
          fontWeight: '700',
          textAlign: 'center',
          boxShadow: '0 4px 12px rgba(0,0,0,0.2)'
        }}>
          {cancelMsg}
        </div>
      )}

      {/* Cards Area */}
      {isPlay ? (
        <div className={`cards-container ${myCards.length > 1 ? 'multi-cards' : ''}`}>
          {myCards.map((card, idx) => (
            <div key={idx} className="bingo-card">
              <div className="card-header">
                <span>ካርድ #{card.cardId}</span>
                <button
                  className="bingo-btn"
                  onClick={() => handleClaimBingo(card.cardId)}
                  disabled={claimingId === card.cardId}
                  style={{ opacity: claimingId === card.cardId ? 0.5 : 1 }}
                >
                  {claimingId === card.cardId ? '⏳...' : 'BINGO!'}
                </button>
              </div>

              <div className="bingo-header-row">
                {['B', 'I', 'N', 'G', 'O'].map(l => (
                  <div key={l}>{l}</div>
                ))}
              </div>

              <div className="bingo-grid">
                {card.numbers.map((num, i) => {
                  const isDrawn = gameState.drawnNumbers?.includes(num);
                  const isMarked = card.markedNumbers?.includes(num);
                  const isReadyToMark = isDrawn && !isMarked;
                  const { num: numPart } = parseNumber(num);

                  return (
                    <div
                      key={i}
                      className={`grid-cell ${isMarked ? 'marked' : ''} ${num === 'FREE' ? 'free-cell' : ''}`}
                      onClick={(e) => {
                        if (num === 'FREE' || isMarked) return;
                        if (isReadyToMark) {
                          hapticImpact('light');
                          onMarkNumber(card.cardId, num);
                        } else {
                          hapticImpact('rigid');
                          const el = e.currentTarget;
                          el.classList.remove('invalid-tap');
                          void el.offsetWidth;
                          el.classList.add('invalid-tap');
                        }
                      }}
                      style={{ cursor: isReadyToMark ? 'pointer' : 'default', touchAction: 'manipulation' }}
                    >
                      {num === 'FREE' ? 'FREE' : numPart}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : (
        /* Watch mode: 75-number reference board (left, narrow + tall) beside the
           called ball and the spectator notice (right). Both columns size by
           proportional flex-grow against a 0% basis — percentage widths would
           sum to 100% PLUS the row gap and overflow. */
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, minHeight: 0 }}>
          
          {/* Back Button */}
          <button
            onClick={onClose}
            style={{
              alignSelf: 'flex-start',
              padding: '8px 16px',
              background: 'var(--glass-bg)',
              border: '1px solid var(--glass-border)',
              borderRadius: '8px',
              color: 'var(--text-color)',
              fontWeight: '600',
              fontSize: '14px',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              transition: 'all 0.2s'
            }}
          >
            ← Back to Rooms
          </button>

          {/* Current Called Number - Compact */}
          {currentNumber && (
            <div style={{
              background: 'var(--card-bg)',
              border: '1px solid var(--glass-border)',
              borderRadius: '10px',
              padding: '8px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px'
            }}>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: '600' }}>
                Current:
              </span>
              <div
                className="called-ball"
                style={{
                  '--ball-color': LETTER_COLORS[currentLetter] || '#4fc3f7',
                  width: '50px',
                  height: '50px',
                  fontSize: '14px'
                }}
                role="img"
                aria-label={`ወቅታዊ ቁጥር ${currentLetter} ${currentNum}`}
              >
                <span className="called-ball-inset" aria-hidden="true">
                  <span className="called-ball-text">
                    <span className="called-ball-letter" style={{ fontSize: '12px' }}>{currentLetter}</span>
                    <span className="called-ball-digit" style={{ fontSize: '18px' }}>{currentNum}</span>
                  </span>
                </span>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flex: 1, minHeight: 0 }}>

          {/* ── LEFT: full 75-number reference board ── */}
          <div style={{ flex: '58 1 0%', minWidth: 0, display: 'flex', gap: '4px' }}>
            {['B', 'I', 'N', 'G', 'O'].map(letter => (
              <div key={letter} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                <div style={{
                  textAlign: 'center',
                  fontWeight: '900',
                  fontSize: '18px',
                  color: LETTER_COLORS[letter],
                  textShadow: `0 0 12px ${LETTER_COLORS[letter]}80`,
                  padding: '8px 0',
                  background: 'var(--card-header-bg)',
                  borderRadius: '10px 10px 0 0',
                  borderBottom: `2px solid ${LETTER_COLORS[letter]}60`
                }}>
                  {letter}
                </div>
                {/* overflow:hidden is load-bearing: the cells are flex 1 1 0 with
                    minHeight 0, so on a very short viewport (landscape) they can
                    shrink below their own line box and the text would spill out
                    of the column. */}
                <div style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '3px',
                  flex: 1,
                  minHeight: 0,
                  overflow: 'hidden',
                  padding: '6px 3px',
                  background: 'var(--card-bg)',
                  borderRadius: '0 0 10px 10px'
                }}>
                  {allBingoColumns[letter].map(num => {
                    const isDrawn = gameState.drawnNumbers?.includes(num);
                    // Number only ("13", not "B13") — the header above carries the
                    // letter. Same idiom as the play-mode cards below.
                    const { num: numPart } = parseNumber(num);
                    return (
                      <div key={num} style={{
                        flex: '1 1 0',
                        minHeight: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        textAlign: 'center',
                        borderRadius: '8px',
                        fontWeight: '700',
                        fontSize: 'clamp(9px, 2.4vh, 15px)',
                        lineHeight: 1,
                        transition: 'all 0.3s',
                        background: isDrawn ? `${LETTER_COLORS[letter]}30` : 'var(--card-cell-bg)',
                        border: isDrawn ? `1px solid ${LETTER_COLORS[letter]}90` : '1px solid transparent',
                        color: isDrawn ? 'var(--text-color)' : 'var(--text-muted)',
                        textShadow: isDrawn ? `0 0 8px ${LETTER_COLORS[letter]}` : 'none'
                      }}>
                        {numPart}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {/* ── RIGHT: spectator notice ── */}
          <div style={{
            flex: '42 1 0%',
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '14px',
            padding: '10px 8px',
            background: 'var(--card-bg)',
            /* border, never box-shadow: the [data-theme="light"] * rule strips
               every shadow, and --card-bg is #ffffff in light mode, so this 1px
               border is the column's only edge there. */
            border: '1px solid var(--glass-border)',
            borderRadius: '10px'
          }}>
            {/* Gold via a class, not inline: the colour needs a light-theme
                override and inline styles can't carry one. */}
            <div className="watch-notice" style={{ textAlign: 'center', fontWeight: 600, lineHeight: 1.45 }}>
              <small>በተመልካች ሀኔታ ላይ ነወት<br />ይሄ ዙር እስኪያልቅ ይጠብቁ</small>
            </div>
            
            {/* Called numbers in watch mode */}
            {allCalledReversed.length > 0 && (
              <div style={{ width: '100%' }}>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', textAlign: 'center', marginBottom: '6px' }}>
                  Called ({drawnNumbers.length})
                </div>
                <div style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '4px',
                  justifyContent: 'center',
                  maxHeight: '120px',
                  overflowY: 'auto',
                  padding: '4px'
                }}>
                  {allCalledReversed.slice(0, 15).map((n, i) => {
                    const { letter, num } = parseNumber(n);
                    return (
                      <div key={i} style={{
                        padding: '2px 6px',
                        fontWeight: '700',
                        fontSize: '11px',
                        borderRadius: '4px',
                        background: `${LETTER_COLORS[letter]}30`,
                        border: `1px solid ${LETTER_COLORS[letter]}60`,
                        color: 'var(--text-color)'
                      }}>
                        {letter}{num}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
        
        {/* Eye Toggle Button - Bottom Right */}
        <button
          onClick={() => {
            hapticImpact('light');
            setShowWinPatterns(!showWinPatterns);
          }}
          style={{
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            width: '56px',
            height: '56px',
            borderRadius: '50%',
            background: showWinPatterns ? 'var(--accent-primary)' : 'var(--glass-bg)',
            border: `2px solid ${showWinPatterns ? 'var(--accent-primary)' : 'var(--glass-border)'}`,
            color: showWinPatterns ? '#fff' : 'var(--text-color)',
            fontSize: '24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
            zIndex: 100,
            transition: 'all 0.3s'
          }}
          aria-label="Show winning patterns"
        >
          👁️
        </button>
        
        {/* Winning Patterns Modal */}
        {showWinPatterns && (
          <div
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.85)',
              zIndex: 999,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '20px'
            }}
            onClick={() => setShowWinPatterns(false)}
          >
            <div
              style={{
                background: 'var(--card-bg)',
                borderRadius: '16px',
                padding: '20px',
                maxWidth: '400px',
                width: '100%',
                maxHeight: '80vh',
                overflowY: 'auto',
                position: 'relative'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <h3 style={{ margin: '0 0 16px', textAlign: 'center', fontSize: '18px', fontWeight: '700' }}>
                Winning Patterns for {roomStake} Birr
              </h3>
              
              <div style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '16px', textAlign: 'center' }}>
                {roomStake === 10 && 'Complete 1 line OR 4 corners to win'}
                {roomStake === 30 && 'Complete any 2 lines to win'}
                {(roomStake === 50 || roomStake === 100) && 'Complete any 3 lines to win'}
              </div>
              
              <div style={{ display: 'grid', gap: '16px' }}>
                {getWinningPatterns().map((pattern, idx) => (
                  <div key={idx} style={{
                    background: 'var(--card-header-bg)',
                    borderRadius: '10px',
                    padding: '12px'
                  }}>
                    <div style={{ fontSize: '12px', fontWeight: '600', marginBottom: '8px', textAlign: 'center' }}>
                      {pattern.label}
                    </div>
                    
                    {/* Mini Bingo Card showing pattern */}
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(5, 1fr)',
                      gap: '3px',
                      background: 'var(--card-bg)',
                      padding: '8px',
                      borderRadius: '6px'
                    }}>
                      {Array.from({ length: 25 }).map((_, cellIdx) => {
                        const isHighlighted = pattern.cells.includes(cellIdx);
                        const isFree = cellIdx === 12;
                        return (
                          <div
                            key={cellIdx}
                            style={{
                              aspectRatio: '1',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              borderRadius: '4px',
                              fontSize: '10px',
                              fontWeight: '700',
                              background: isHighlighted 
                                ? 'var(--accent-primary)' 
                                : (isFree ? 'var(--glass-bg)' : 'var(--card-cell-bg)'),
                              border: isHighlighted 
                                ? '2px solid var(--accent-secondary)' 
                                : '1px solid var(--glass-border)',
                              color: isHighlighted ? '#fff' : 'var(--text-color)',
                              boxShadow: isHighlighted ? '0 0 8px var(--accent-primary)' : 'none'
                            }}
                          >
                            {isFree ? '★' : ''}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
              
              <button
                onClick={() => setShowWinPatterns(false)}
                style={{
                  width: '100%',
                  marginTop: '16px',
                  padding: '12px',
                  background: 'var(--glass-bg)',
                  border: '1px solid var(--glass-border)',
                  borderRadius: '8px',
                  color: 'var(--text-color)',
                  fontWeight: '600',
                  fontSize: '14px',
                  cursor: 'pointer'
                }}
              >
                Close
              </button>
            </div>
          </div>
        )}
        </div>
      )}
    </div>
  );
}
