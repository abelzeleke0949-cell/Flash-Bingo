import { useCallback, useEffect, useRef, useState } from 'react';
import { getAuthHeaders } from '../utils/auth';
import { COLORS, COLOR_NAMES, TRACK, HOME_COLUMN, BASE_ORIGIN, START, SAFE, tokenPoint } from '../utils/ludoBoard';
import './Ludo.css';

// Quick Ludo with real-money stakes. The server (backend/ludo/) runs the
// table: it rolls the dice, checks every move and pays the winner. This
// screen only shows the board and sends "roll" / "move token i".

const ERRORS = {
  CLOSED: 'ሉዶ አሁን ዝግ ነው።',
  BAD_STAKE: 'ይህ የመወራረጃ መጠን የለም።',
  INSUFFICIENT: 'በቂ ሂሳብ የለዎትም።',
  ALREADY_IN_TABLE: 'አስቀድመው በአንድ ጠረጴዛ ላይ ነዎት።',
  NOT_YOUR_TURN: 'የእርስዎ ተራ አይደለም።',
  ILLEGAL_MOVE: 'ይህ ጠጠር መንቀሳቀስ አይችልም።',
  NO_TABLE: 'ጠረጴዛው አልተገኘም።',
  FAILED: 'አልተሳካም፣ እባክዎ እንደገና ይሞክሩ።'
};

async function post(path, body = {}) {
  const res = await fetch(path, { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw Object.assign(new Error(ERRORS[data.error] || ERRORS.FAILED), { data });
  return data;
}

// Shows the last roll, with a border in the colour of whoever rolled it. On
// your turn the die itself is a roll button too.
function Die({ value, rolling, color, canRoll, onRoll }) {
  const pips = {
    1: [[50, 50]], 2: [[28, 28], [72, 72]], 3: [[28, 28], [50, 50], [72, 72]],
    4: [[28, 28], [72, 28], [28, 72], [72, 72]], 5: [[28, 28], [72, 28], [50, 50], [28, 72], [72, 72]],
    6: [[28, 25], [72, 25], [28, 50], [72, 50], [28, 75], [72, 75]]
  }[value] || [];
  const face = (
    <svg className={`ludo-die ${rolling ? 'is-rolling' : ''}`} viewBox="0 0 100 100" aria-hidden="true">
      <rect x="4" y="4" width="92" height="92" rx="18" style={color ? { stroke: color, strokeWidth: 7 } : undefined} />
      {pips.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="9" />)}
    </svg>
  );
  if (canRoll) {
    return (
      <button type="button" className="ludo-die-btn is-ready" onClick={onRoll} aria-label="ዳይሱን ይጣሉ">
        {face}
      </button>
    );
  }
  return <span className="ludo-die-btn" aria-label={value ? `ዳይስ ${value}` : 'ዳይስ'}>{face}</span>;
}

// Clockwise turn (degrees) that puts `seat`'s base at the bottom-left of the
// screen. Bases on the unturned board: red top-left, green top-right,
// yellow bottom-right, blue bottom-left. Each player sees their own corner
// nearest them and the opponents across the board; the game itself is the
// same for everyone.
const BOARD_TURN = [270, 180, 90, 0];
function boardTurn(seat) {
  return BOARD_TURN[seat] ?? 0;
}

function Board({ table, mySeat, canMove, onToken }) {
  const legal = new Set(table.phase === 'move' && table.turnSeat === mySeat ? table.legal : []);
  // Tokens sharing a square are spread a little so all stay visible
  const placed = [];
  const counts = new Map();
  for (const seat of Object.keys(table.tokens || {}).map(Number)) {
    const player = table.players.find(p => p.seat === seat);
    if (player?.left) continue;
    table.tokens[seat].forEach((pos, i) => {
      const [x, y] = tokenPoint(seat, pos, i);
      const key = pos >= 0 && pos < 56 ? `${x},${y}` : null;
      const n = key ? (counts.get(key) || 0) : 0;
      if (key) counts.set(key, n + 1);
      placed.push({ seat, i, pos, x: x + (n % 2) * 0.22 - (n > 0 ? 0.11 : 0), y: y + Math.floor(n / 2) * 0.22 - (n > 0 ? 0.11 : 0) });
    });
  }
  return (
    <svg className="ludo-board" viewBox="0 0 15 15">
      {/* Turned so the player's own base is at the bottom-left, nearest them */}
      <g transform={`rotate(${boardTurn(mySeat)} 7.5 7.5)`}>
      <rect x="0" y="0" width="15" height="15" className="ludo-board-bg" />
      {BASE_ORIGIN.map(([r, c], seat) => (
        <g key={`base${seat}`}>
          <rect x={c} y={r} width="6" height="6" fill={COLORS[seat]} />
          <rect x={c + 1} y={r + 1} width="4" height="4" rx="0.5" className="ludo-base-inner" />
          {[0, 1, 2, 3].map(i => {
            const [x, y] = tokenPoint(seat, -1, i);
            return <circle key={i} cx={x} cy={y} r="0.55" fill={COLORS[seat]} opacity="0.35" />;
          })}
        </g>
      ))}
      {TRACK.map(([r, c], sq) => {
        const startSeat = START.indexOf(sq);
        return (
          <g key={`t${sq}`}>
            <rect x={c} y={r} width="1" height="1" className="ludo-cell" fill={startSeat >= 0 ? COLORS[startSeat] : undefined} />
            {SAFE.has(sq) && <text x={c + 0.5} y={r + 0.56} className="ludo-star">★</text>}
          </g>
        );
      })}
      {HOME_COLUMN.map((cells, seat) => cells.map(([r, c], k) => (
        <rect key={`h${seat}${k}`} x={c} y={r} width="1" height="1" className="ludo-cell" fill={COLORS[seat]} />
      )))}
      <polygon points="6,6 6,9 7.5,7.5" fill={COLORS[0]} />
      <polygon points="6,6 9,6 7.5,7.5" fill={COLORS[1]} />
      <polygon points="9,6 9,9 7.5,7.5" fill={COLORS[2]} />
      <polygon points="6,9 9,9 7.5,7.5" fill={COLORS[3]} />
      {placed.map(({ seat, i, x, y }) => {
        const isLegal = canMove && seat === mySeat && legal.has(i);
        return (
          <g
            key={`k${seat}-${i}`}
            className={`ludo-token ${isLegal ? 'is-legal' : ''}`}
            style={{ transform: `translate(${x}px, ${y}px)` }}
            onClick={isLegal ? () => onToken(i) : undefined}
          >
            {isLegal && <circle r="0.62" className="ludo-token-ring" />}
            <circle r="0.38" fill={COLORS[seat]} className="ludo-token-body" />
            <circle r="0.15" className="ludo-token-dot" />
          </g>
        );
      })}
      </g>
    </svg>
  );
}

// Countdown from the server's ms-left (client and server clocks may differ)
function useCountdown(msLeft, key) {
  const [left, setLeft] = useState(msLeft || 0);
  const until = useRef(0);
  useEffect(() => {
    until.current = Date.now() + (msLeft || 0);
    setLeft(msLeft || 0);
    if (!msLeft) return undefined;
    const t = setInterval(() => setLeft(Math.max(0, until.current - Date.now())), 250);
    return () => clearInterval(t);
  }, [msLeft, key]);
  return left;
}

function eventText(table, mySeat) {
  const ev = table.lastEvent;
  if (!ev) return '';
  const who = (seat) => (seat === mySeat ? 'እርስዎ' : (table.players.find(p => p.seat === seat)?.name || COLOR_NAMES[seat]));
  if (ev.type === 'no-move') return `${who(ev.seat)} ${ev.dice} ጣሉ — የሚንቀሳቀስ ጠጠር የለም`;
  if (ev.type === 'three-sixes') return `${who(ev.seat)} ሶስት 6 በተከታታይ — ተራው አለፈ`;
  if (ev.type === 'left') return `${who(ev.seat)} ጨዋታውን ለቀቁ`;
  if (ev.type === 'move') {
    if (ev.captured?.length) return `💥 ${who(ev.seat)} ጠጠር በሉ!`;
    if (ev.reachedHome) return `🏠 ${who(ev.seat)} ጠጠር ቤት አስገቡ!`;
    return `${who(ev.seat)} ${ev.dice} ጣሉ`;
  }
  return '';
}

export default function Ludo({ socket, onExit, onBalance }) {
  const [info, setInfo] = useState(null);          // { enabled, stakes, commissionPercent }
  const [size, setSize] = useState(2);
  const [table, setTable] = useState(null);
  const [mySeat, setMySeat] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rolling, setRolling] = useState(false);

  // The parent passes a new onBalance every render; a ref keeps
  // refreshBalance stable so the effects below don't re-run (and loop)
  const onBalanceRef = useRef(onBalance);
  onBalanceRef.current = onBalance;
  const refreshBalance = useCallback(() => {
    fetch('/api/user', { method: 'POST', headers: getAuthHeaders(), body: '{}' })
      .then(r => r.json())
      .then(d => { if (typeof d?.balance === 'number') onBalanceRef.current(d.balance); })
      .catch(() => {});
  }, []);

  const watch = useCallback((t) => { if (t?.id) socket.emit('ludo:watch', t.id); }, [socket]);

  useEffect(() => {
    fetch('/api/ludo', { headers: getAuthHeaders() })
      .then(r => r.json())
      .then(d => {
        setInfo(d);
        if (d.current) {
          setTable(d.current.table);
          setMySeat(d.current.seat);
          watch(d.current.table);
        }
      })
      .catch(() => setInfo({ enabled: false }));
  }, [watch]);

  // Live table state; re-follow the table after a reconnect
  useEffect(() => {
    const onState = (t) => setTable(prev => (prev && prev.id === t.id ? t : prev));
    const onConnect = () => setTable(prev => { watch(prev); return prev; });
    socket.on('ludo:state', onState);
    socket.on('connect', onConnect);
    return () => {
      socket.off('ludo:state', onState);
      socket.off('connect', onConnect);
    };
  }, [socket, watch]);

  // The money changes when a game ends or a table is cancelled
  const status = table?.status;
  useEffect(() => {
    if (status === 'finished' || status === 'cancelled') refreshBalance();
  }, [status, refreshBalance]);

  const act = async (fn) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const join = (stake) => act(async () => {
    const d = await post('/api/ludo/join', { stake, size });
    setTable(d.table);
    setMySeat(d.seat);
    watch(d.table);
    refreshBalance();
  });

  const roll = () => act(async () => {
    setRolling(true);
    try {
      const d = await post('/api/ludo/roll');
      setTable(d.table);
    } finally {
      setTimeout(() => setRolling(false), 300);
    }
  });

  const moveToken = (i) => act(async () => {
    const d = await post('/api/ludo/move', { token: i });
    setTable(d.table);
  });

  const leave = () => {
    const playing = table?.status === 'playing';
    if (playing && !window.confirm('ጨዋታውን ከለቀቁ የመወራረጃ ገንዘብዎን ያጣሉ። እርግጠኛ ነዎት?')) return;
    act(async () => {
      await post('/api/ludo/leave');
      setTable(null);
      setMySeat(null);
      refreshBalance();
    });
  };

  const msLeft = table?.deadline ? table.msLeft : (table?.waitUntil ? table.waitMsLeft : 0);
  const left = useCountdown(msLeft, `${table?.id}-${table?.turnSeat}-${table?.phase}-${table?.lastEvent?.type}-${table?.dice}`);

  if (!info) return <div className="ludo-screen"><p className="ludo-note">በመጫን ላይ...</p></div>;

  // ---------- lobby ----------
  if (!table || (table.status !== 'waiting' && table.status !== 'playing' && !mySeatIsIn(table, mySeat))) {
    const keep = 1 - (info.commissionPercent ?? 20) / 100;
    return (
      <div className="ludo-screen">
        <div className="ludo-top">
          <button type="button" className="ludo-back" onClick={onExit}>‹ ቢንጎ</button>
          <h2 className="ludo-title">🎲 ሉዶ</h2>
          <span />
        </div>
        {!info.enabled ? <p className="ludo-note">ሉዶ አሁን ዝግ ነው። በቅርቡ ይከፈታል!</p> : (
          <>
            <p className="ludo-note">ፈጣን ሉዶ: መጀመሪያ 2 ጠጠር ቤት ያስገባ ያሸንፋል።</p>
            <div className="ludo-size">
              {[2, 4].map(s => (
                <button key={s} type="button" className={`ludo-size-btn ${size === s ? 'is-on' : ''}`} onClick={() => setSize(s)}>
                  {s} ተጫዋች
                </button>
              ))}
            </div>
            <div className="ludo-stakes">
              {info.stakes.map(stake => (
                <button key={stake} type="button" className="ludo-stake" onClick={() => join(stake)} disabled={busy}>
                  <span className="ludo-stake-amount">{stake} ብር</span>
                  <span className="ludo-stake-prize">ደራሽ {Math.round(stake * size * keep * 100) / 100} ብር</span>
                </button>
              ))}
            </div>
          </>
        )}
        {error && <p className="ludo-error">{error}</p>}
      </div>
    );
  }

  const me = table.players.find(p => p.seat === mySeat);
  const myTurn = table.status === 'playing' && table.turnSeat === mySeat && !me?.left;
  const seconds = Math.ceil(left / 1000);

  // ---------- waiting ----------
  if (table.status === 'waiting') {
    return (
      <div className="ludo-screen">
        <div className="ludo-top">
          <span />
          <h2 className="ludo-title">🎲 ሉዶ · {table.stake} ብር</h2>
          <span />
        </div>
        <p className="ludo-note">ተጫዋቾችን በመጠበቅ ላይ... ({table.players.length}/{table.size})</p>
        <div className="ludo-seats">
          {table.seats.map(seat => {
            const p = table.players.find(x => x.seat === seat);
            return (
              <div key={seat} className="ludo-seat" style={{ borderColor: COLORS[seat] }}>
                <span className="ludo-dot" style={{ background: COLORS[seat] }} />
                {p ? (seat === mySeat ? `${p.name} (እርስዎ)` : p.name) : '...'}
              </div>
            );
          })}
        </div>
        <p className="ludo-note">ደራሽ: {table.pot * (1 - (info.commissionPercent ?? 20) / 100)} ብር ሙሉ ሲሆን · {seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} ውስጥ ካልሞላ ገንዘብዎ ይመለሳል` : ''}</p>
        <button type="button" className="ludo-leave" onClick={leave} disabled={busy}>ውጣ (ገንዘቤ ይመለስ)</button>
        {error && <p className="ludo-error">{error}</p>}
      </div>
    );
  }

  // ---------- playing / finished ----------
  const winner = table.winnerSeat !== null ? table.players.find(p => p.seat === table.winnerSeat) : null;
  return (
    <div className="ludo-screen">
      <div className="ludo-top">
        {table.status === 'playing'
          ? <button type="button" className="ludo-back" onClick={leave} disabled={busy}>ውጣ</button>
          : <span />}
        <h2 className="ludo-title">🎲 {table.stake} ብር · ደራሽ {table.status === 'finished' ? table.prize : Math.round(table.pot * (1 - (info.commissionPercent ?? 20) / 100) * 100) / 100} ብር</h2>
        <span />
      </div>

      <div className="ludo-players">
        {table.players.map(p => (
          <div key={p.seat} className={`ludo-player ${table.turnSeat === p.seat && table.status === 'playing' ? 'is-turn' : ''} ${p.left ? 'is-left' : ''}`} style={{ borderColor: COLORS[p.seat] }}>
            <span className="ludo-dot" style={{ background: COLORS[p.seat] }} />
            <span className="ludo-player-name">{p.seat === mySeat ? 'እርስዎ' : p.name}</span>
            <span className="ludo-player-home">🏠 {(table.tokens?.[p.seat] || []).filter(x => x >= 56).length}/{table.tokensToWin}</span>
          </div>
        ))}
      </div>

      <Board table={table} mySeat={mySeat} canMove={myTurn && !busy} onToken={moveToken} />

      {table.status === 'playing' && (
        <div className="ludo-controls">
          <Die
            value={table.dice ?? table.lastRoll?.value}
            color={table.lastRoll ? COLORS[table.lastRoll.seat] : undefined}
            rolling={rolling}
            canRoll={myTurn && table.phase === 'roll' && !busy}
            onRoll={roll}
          />
          <div className="ludo-turn">
            <div className="ludo-turn-text">
              {myTurn
                ? (table.phase === 'roll' ? 'የእርስዎ ተራ — ዳይሱን ይጣሉ' : 'የሚያበራ ጠጠር ይንኩ')
                : `${table.players.find(p => p.seat === table.turnSeat)?.name || ''} እየተጫወቱ ነው`}
            </div>
            <div className="ludo-timer"><div style={{ width: `${Math.min(100, (left / 15000) * 100)}%` }} /></div>
            <div className="ludo-event">{eventText(table, mySeat)}</div>
          </div>
          <button type="button" className="ludo-roll" onClick={roll} disabled={!myTurn || table.phase !== 'roll' || busy}>
            🎲 ጣል
          </button>
        </div>
      )}

      {table.status === 'finished' && (
        <div className={`ludo-result ${table.winnerSeat === mySeat ? 'is-win' : ''}`}>
          {table.winnerSeat === mySeat
            ? <>🏆 አሸንፈዋል! <strong>+{table.prize} ብር</strong></>
            : <>{winner?.name || ''} አሸነፈ · {table.prize} ብር</>}
          <button type="button" className="ludo-again" onClick={() => { setTable(null); setMySeat(null); }}>እንደገና ይጫወቱ</button>
        </div>
      )}
      {table.status === 'cancelled' && (
        <div className="ludo-result">
          ጠረጴዛው ተሰርዟል — ገንዘብዎ ተመልሷል።
          <button type="button" className="ludo-again" onClick={() => { setTable(null); setMySeat(null); }}>ተመለስ</button>
        </div>
      )}
      {error && <p className="ludo-error">{error}</p>}
    </div>
  );
}

// A finished/cancelled table stays on screen for the player who was in it
function mySeatIsIn(table, seat) {
  return seat !== null && table.players.some(p => p.seat === seat);
}

// Entry on the room list: open Ludo, or go back to a game in progress
export function LudoEntry({ onOpen }) {
  const [state, setState] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const load = () => fetch('/api/ludo', { headers: getAuthHeaders() })
      .then(r => r.json())
      .then(d => { if (!cancelled) setState(d); })
      .catch(() => {});
    load();
    const t = setInterval(load, 60000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);
  if (!state || (!state.enabled && !state.current)) return null;
  return (
    <button type="button" className="ludo-entry" onClick={onOpen}>
      <span className="ludo-entry-icon" aria-hidden="true">🎲</span>
      <span className="ludo-entry-text">
        <strong>{state.current ? 'ወደ ሉዶ ጨዋታዎ ይመለሱ' : 'ሉዶ ይጫወቱ'}</strong>
        <span>{state.current ? 'ጨዋታዎ እየጠበቀዎት ነው' : `2 ወይም 4 ተጫዋች · ${state.stakes?.[0] ?? 10} ብር ጀምሮ`}</span>
      </span>
      <span className="ludo-entry-go" aria-hidden="true">›</span>
    </button>
  );
}
