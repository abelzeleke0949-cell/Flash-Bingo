import React, { useEffect, useRef, useState } from 'react';

// `stake` drives the socket/API calls; `label` is the already-formatted display
// string. The old `description` was never rendered, and `maxCards` duplicated a
// server-side rule it had already drifted from (the engine grants 6 cards in the
// 5 and 10 birr rooms and 4 everywhere else) while the card-selection screen already
// states the limit — so both fields are gone.
// `emoji` and `accent` (an "r, g, b" triplet, so the CSS can tint it with any
// alpha) give each room its own icon tile; they climb in value with the stake.
const ROOMS = [
  { stake: 5, label: '5 ብር', emoji: '💸', accent: '34, 197, 94' },
  { stake: 10, label: '10 ብር', emoji: '🎯', accent: '59, 130, 246' },
  // { stake: 20, label: '20 ብር' },
  { stake: 30, label: '30 ብር', emoji: '🔥', accent: '249, 115, 22' },
  { stake: 50, label: '50 ብር', emoji: '💎', accent: '168, 85, 247' },
  { stake: 100, label: '100 ብር', emoji: '👑', accent: '234, 179, 8' },
];

// Amounts elsewhere print as plain digits + ' ብር' (header balance, the in-game
// ደራሽ, the card-selection total). Match that, but group thousands because the
// 100 birr room can reach 40,000 (500 cards x 100 x 0.8). The decimal branch
// can't fire with the current stakes — 5 x 0.6 and 10/30/50/100 x 0.8 are all
// integers —
// it's only there so a future odd stake can't print 47.99999999.
function formatBirr(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  const rounded = Math.round(amount * 100) / 100;
  return Number.isInteger(rounded)
    ? rounded.toLocaleString('en-US')
    : rounded.toFixed(2);
}

// ---------- lightning strike ----------
// Every STRIKE_EVERY_MS a bolt strikes the heading and splits its two words.
// Every FULL_STRIKE_EVERY-th strike (the first one included) is a full strike:
// the bolt carries on down through every room card, breaking each one in two
// along the bolt's own jagged path. A new random path is drawn every strike,
// so the broken edges never have the same shape twice.
//
// The cards themselves never move. During a full strike they're hidden
// (still clickable) under an overlay of copies, each clipped to the left or
// right of the crack; the copies split apart as the bolt reaches them and
// rejoin together at JOIN_AT_MS, after which the overlay is removed and the
// real cards show again, pixel for pixel where the copies were.
const FIRST_STRIKE_MS = 900;
const STRIKE_EVERY_MS = 5000;
const FULL_STRIKE_EVERY = 3;
const DRAW_MS_HEADING = 140; // bolt travel time, top to bottom
const DRAW_MS_FULL = 480;
const JOIN_AT_MS = 1000;
const STRIKE_DONE_MS = 1500;
const CLIP_OUTSET = 30; // keeps each card's glow inside its half's clip

const rand = (min, max) => min + Math.random() * (max - min);
const toPoints = (pts) => pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
const toPolygon = (pts) => `polygon(${pts.map(([x, y]) => `${x.toFixed(1)}px ${y.toFixed(1)}px`).join(', ')})`;

// x of the bolt path at height y (straight line between its points)
function xAt(path, y) {
  for (let i = 1; i < path.length; i++) {
    const [x1, y1] = path[i - 1];
    const [x2, y2] = path[i];
    if (y <= y2) return y2 === y1 ? x2 : x1 + ((y - y1) / (y2 - y1)) * (x2 - x1);
  }
  return path[path.length - 1][0];
}

// Measures the heading and cards, and draws a new random bolt through them.
// Coordinates are relative to the screen container, which the overlay covers.
function buildStrike(full, refs) {
  const screen = refs.screen.current;
  const heading = refs.heading.current;
  const gap = refs.gap.current;
  if (!screen || !heading || !gap) return null;

  const box = screen.getBoundingClientRect();
  const head = heading.getBoundingClientRect();
  const gapBox = gap.getBoundingClientRect();
  const rows = ROOMS.map(({ stake }) => ({ stake, el: refs.rows.current[stake] })).filter(r => r.el);
  if (full && rows.length === 0) return null;

  const cx = gapBox.left + gapBox.width / 2 - box.left;
  const headTop = head.top - box.top;
  const headBottom = head.bottom - box.top;
  const startY = Math.max(0, headTop - 26);
  const endY = full
    ? rows[rows.length - 1].el.getBoundingClientRect().bottom - box.top + 6
    : headBottom + 2;

  // The main bolt: short random zigzag steps down. Tight through the heading
  // so it stays in the gap between the words; wilder through the cards.
  const path = [[cx, startY]];
  for (let y = startY; y < endY;) {
    y = Math.min(endY, y + rand(10, 22));
    const wide = y > headBottom;
    const swing = wide ? (Math.random() < 0.2 ? 15 : 9) : 3;
    path.push([cx + rand(-swing, swing), y]);
  }

  // When the bolt, drawn top to bottom at an even pace, reaches height y
  const drawMs = full ? DRAW_MS_FULL : DRAW_MS_HEADING;
  const total = endY - startY;
  const reachedAt = (y) => Math.round(drawMs * Math.min(1, Math.max(0, (y - startY) / total)));

  // A couple of thin forks branching off the bolt beside the cards
  const forks = [];
  if (full) {
    for (let f = 0; f < 2; f++) {
      const from = path[Math.floor(rand(0.3, 0.9) * path.length)];
      const dir = Math.random() < 0.5 ? -1 : 1;
      const fork = [from];
      for (let s = 0; s < 3; s++) {
        const [px, py] = fork[fork.length - 1];
        fork.push([px + dir * rand(8, 18), py + rand(8, 16)]);
      }
      forks.push({ points: toPoints(fork), delay: reachedAt(from[1]) });
    }
  }

  // Each card's two halves, cut along the bolt's path where it crosses the card
  const cards = full ? rows.map(({ stake, el }) => {
    const r = el.getBoundingClientRect();
    const top = r.top - box.top;
    const left = r.left - box.left;
    const w = r.width;
    const h = r.height;
    const crack = [
      [xAt(path, top) - left, -CLIP_OUTSET],
      [xAt(path, top) - left, 0],
      ...path.filter(([, y]) => y > top && y < top + h).map(([x, y]) => [x - left, y - top]),
      [xAt(path, top + h) - left, h],
      [xAt(path, top + h) - left, h + CLIP_OUTSET],
    ];
    return {
      stake,
      rect: { left, top, width: w, height: h },
      leftClip: toPolygon([[-CLIP_OUTSET, -CLIP_OUTSET], ...crack, [-CLIP_OUTSET, h + CLIP_OUTSET]]),
      rightClip: toPolygon([[w + CLIP_OUTSET, -CLIP_OUTSET], ...crack, [w + CLIP_OUTSET, h + CLIP_OUTSET]]),
      delay: reachedAt(top + h / 2),
    };
  }) : [];

  return {
    id: Date.now(),
    full,
    drawMs,
    width: box.width,
    height: box.height,
    bolt: toPoints(path),
    forks,
    headingImpact: reachedAt((headTop + headBottom) / 2),
    cards,
  };
}

export default function RoomSelection({ onSelectRoom, roomStatuses }) {
  const [strike, setStrike] = useState(null);
  const screenRef = useRef(null);
  const headingRef = useRef(null);
  const gapRef = useRef(null);
  const rowRefs = useRef({});

  useEffect(() => {
    // No lightning for players who've asked their phone to reduce motion
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined;

    const refs = { screen: screenRef, heading: headingRef, gap: gapRef, rows: rowRefs };
    let count = 0;
    let timer;
    let doneTimer;
    const run = () => {
      if (!document.hidden) {
        const next = buildStrike(count % FULL_STRIKE_EVERY === 0, refs);
        count++;
        if (next) {
          setStrike(next);
          clearTimeout(doneTimer);
          doneTimer = setTimeout(() => setStrike(null), STRIKE_DONE_MS);
        }
      }
      timer = setTimeout(run, STRIKE_EVERY_MS);
    };
    timer = setTimeout(run, FIRST_STRIKE_MS);
    return () => {
      clearTimeout(timer);
      clearTimeout(doneTimer);
    };
  }, []);

  const renderRow = ({ stake, label, emoji, accent }, isCopy) => {
    // null until the first 'roomsStatus' arrives — the rows keep their
    // full height and show placeholders so nothing jumps when it lands.
    const status = roomStatuses ? roomStatuses[stake] : null;
    const isPlaying = !!status?.playing;
    // `pool` is absent when a cached bundle talks to a backend that
    // predates it, so guard rather than printing 'undefined ብር'. A pool
    // of 0 is a real value (nobody has bought in yet) and prints as such.
    const pool = formatBirr(status?.pool);

    return (
      // --room-accent is set on the whole row: the border, tint, glow,
      // icon tile and stake amount all take the room's colour from it
      <div
        className={`room-row ${isPlaying ? 'is-playing' : ''}`}
        style={{ '--room-accent': accent }}
        ref={isCopy ? undefined : (el) => { rowRefs.current[stake] = el; }}
      >
        {/* Decorative — the stake is already read out by the BET field */}
        <div className="room-icon" aria-hidden="true">
          {emoji}
        </div>

        <div className="room-fields">
          <div className="room-field">
            <span className="room-field-label">BET</span>
            <span className="room-field-value is-bet">{label}</span>
          </div>

          <div className="room-field">
            <span className="room-field-label">POSSIBLE WIN</span>
            {/* Gold only for a real amount — a gold em-dash would read as
                a broken value rather than "not available yet". */}
            <span className={`room-field-value ${pool !== null ? 'is-win' : ''}`}>
              {pool !== null ? (
                <><span className="room-win-prefix">ደራሽ</span>{pool} ብር</>
              ) : '—'}
            </span>
          </div>

          <div className="room-field">
            <span className="room-field-label">STATUS</span>
            {/* Unchanged from the shipped badge — same classes, same
                Amharic values — so the pill styling, the pulse and the
                light-theme colour exceptions all still apply. */}
            <div className={`room-status-badge ${!status ? 'is-unknown' : isPlaying ? 'is-playing' : 'is-waiting'}`}>
              <span className="room-status-dot" />
              {status ? (isPlaying ? 'በጨዋታ ላይ' : 'በመጠባበቅ') : ' '}
            </div>
          </div>
        </div>

        <button
          type="button"
          className="btn btn-primary btn-join"
          onClick={isCopy ? undefined : () => onSelectRoom(stake)}
          tabIndex={isCopy ? -1 : undefined}
          aria-label={`${label} ክፍል ይቀላቀሉ`}
        >
          JOIN
        </button>
      </div>
    );
  };

  return (
    <div className="room-selection-screen" ref={screenRef}>
      {/* The entrance plays once on the wrapper; the heading inside is
          re-keyed per strike so its split animation restarts each time. The
          aria-label keeps it read as one phrase, since the gap span replaces
          the space between the words. */}
      <div className="room-heading-wrap">
        <h2
          key={strike ? strike.id : 'rest'}
          ref={headingRef}
          className={`room-selection-heading ${strike ? 'is-striking' : ''}`}
          style={strike ? {
            '--impact-delay': `${strike.headingImpact}ms`,
            '--join-delay': `${JOIN_AT_MS}ms`,
          } : undefined}
          aria-label="ክፍል ይምረጡ"
        >
          <span className="room-heading-word is-left" aria-hidden="true">ክፍል</span>
          <span className="room-heading-gap" ref={gapRef} aria-hidden="true" />
          <span className="room-heading-word is-right" aria-hidden="true">ይምረጡ</span>
        </h2>
      </div>

      <div className={`room-list ${strike?.full ? 'is-shattering' : ''}`}>
        {ROOMS.map(room => (
          <React.Fragment key={room.stake}>{renderRow(room, false)}</React.Fragment>
        ))}
      </div>

      {/* Broken halves of each card, laid exactly over the real (hidden) card */}
      {strike?.full && strike.cards.map(card => {
        const room = ROOMS.find(r => r.stake === card.stake);
        const timing = { '--impact-delay': `${card.delay}ms`, '--join-delay': `${JOIN_AT_MS}ms` };
        return (
          <div className="room-shards" key={`${strike.id}-${card.stake}`} style={card.rect} aria-hidden="true">
            <div className="room-shard is-left" style={{ ...timing, clipPath: card.leftClip, WebkitClipPath: card.leftClip }}>
              {renderRow(room, true)}
            </div>
            <div className="room-shard is-right" style={{ ...timing, clipPath: card.rightClip, WebkitClipPath: card.rightClip }}>
              {renderRow(room, true)}
            </div>
          </div>
        );
      })}

      {strike && (
        <svg
          key={strike.id}
          className="strike-overlay"
          width={strike.width}
          height={strike.height}
          style={{ '--draw-ms': `${strike.drawMs}ms` }}
          aria-hidden="true"
        >
          <polyline className="strike-bolt" points={strike.bolt} pathLength="1" />
          {strike.forks.map((fork, i) => (
            <polyline
              key={i}
              className="strike-bolt is-fork"
              points={fork.points}
              pathLength="1"
              style={{ '--fork-delay': `${fork.delay}ms` }}
            />
          ))}
        </svg>
      )}
    </div>
  );
}
