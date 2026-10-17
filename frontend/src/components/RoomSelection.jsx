import React from 'react';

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

export default function RoomSelection({ onSelectRoom, roomStatuses }) {
  return (
    <div className="room-selection-screen">
      {/* Every few seconds a lightning bolt strikes between the two words
          and splits them apart; they rejoin when it fades — see
          .room-selection-heading in index.css. The aria-label keeps the
          heading read as one phrase, since the gap span replaces the space. */}
      <h2 className="room-selection-heading" aria-label="ክፍል ይምረጡ">
        <span className="room-heading-word is-left" aria-hidden="true">ክፍል</span>
        <span className="room-heading-gap" aria-hidden="true">
          <span className="room-heading-bolt">
            <svg viewBox="0 0 24 48" preserveAspectRatio="none">
              <polygon points="15,0 4,27 11,27 6,48 21,19 13,19 19,0" />
            </svg>
          </span>
        </span>
        <span className="room-heading-word is-right" aria-hidden="true">ይምረጡ</span>
      </h2>

      <div className="room-list">
        {ROOMS.map(({ stake, label, emoji, accent }) => {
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
              key={stake}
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
                    {status ? (isPlaying ? 'በጨዋታ ላይ' : 'በመጠባበቅ') : '\u00a0'}
                  </div>
                </div>
              </div>

              <button
                type="button"
                className="btn btn-primary btn-join"
                onClick={() => onSelectRoom(stake)}
                aria-label={`${label} ክፍል ይቀላቀሉ`}
              >
                JOIN
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
