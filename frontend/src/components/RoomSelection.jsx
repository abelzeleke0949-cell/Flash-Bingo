import React from 'react';

const ROOMS = [
  {
    stake: 10,
    label: '10 ብር',
    maxCards: 6,
    description: 'ወደ Light Bingo እንኳን በደህና መጡ! እስከ 6 ካርዶች — አሁን በመግባት እድልዎን ይሞክሩ።',
  },
  // {
  //   stake: 20,
  //   label: '20 ብር',
  //   maxCards: 2,
  //   description: 'እስከ 2 ካርዶች — ትንሽ ከፍ ያለ ድርሻ፣ ትልቅ ሽልማት።',
  // },
  {
    stake: 30,
    label: '30 ብር',
    maxCards: 4,
    description: 'እስከ 4 ካርዶች — ለፈጣን ድል ዝግጁ ይሁኑ።',
  },
  {
    stake: 50,
    label: '50 ብር',
    maxCards: 4,
    description: 'እስከ 4 ካርዶች — ለከፍተኛ ድርሻ ተጫዋቾች።',
  },
  {
    stake: 100,
    label: '100 ብር',
    maxCards: 4,
    description: 'እስከ 4 ካርዶች — ከፍተኛ ሽልማት።',
  },
];

export default function RoomSelection({ onSelectRoom, roomStatuses }) {
  return (
    <div style={{
      textAlign: 'center',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'flex-start',
      padding: '20px',
      paddingTop: '40px',
      width: '100%',
      minHeight: 'calc(100vh - 120px)'
    }}>
      <h2 className="room-selection-heading">
        ክፍል ይምረጡ (Choose Room)
      </h2>

      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
        gap: '12px',
        width: '100%',
        maxWidth: '500px'
      }}>
      {ROOMS.map(({ stake, label, maxCards, description }) => {
        // undefined until the first 'roomsStatus' arrives — keep the badge
        // slot in the layout but blank so the cards don't jump when it lands.
        const status = roomStatuses ? roomStatuses[stake] : null;
        const isPlaying = !!status?.playing;
        return (
        <button
          key={stake}
          onClick={() => onSelectRoom(stake)}
          className="premium-room-card"
        >
          {/* Lightning glow */}
          <div className="premium-room-card-glow" />

          <div className="premium-room-card-icon">
            ⚡
          </div>

          <div className={`room-status-badge ${!status ? 'is-unknown' : isPlaying ? 'is-playing' : 'is-waiting'}`}>
            <span className="room-status-dot" />
            {status ? (isPlaying ? 'በጨዋታ ላይ' : 'በመጠባበቅ') : '\u00a0'}
          </div>

          <div className="premium-room-card-label">
            {label}
          </div>

          <div className="premium-room-card-desc">
            እስከ {maxCards} ካርድ{maxCards > 1 ? 'ዎች' : ''}
          </div>
        </button>
        );
      })}

      </div>
    </div>
  );
}
