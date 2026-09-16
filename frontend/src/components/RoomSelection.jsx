import React from 'react';

const ROOMS = [
  {
    stake: 10,
    label: '10 ብር',
    maxCards: 4,
    description: 'ወደ Light Bingo እንኳን በደህና መጡ! እስከ 4 ካርዶች — አሁን በመግባት እድልዎን ይሞክሩ።',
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
    maxCards: 3,
    description: 'እስከ 3 ካርዶች — ለፈጣን ድል ዝግጁ ይሁኑ።',
  },
  {
    stake: 50,
    label: '50 ብር',
    maxCards: 2,
    description: 'እስከ 2 ካርዶች — ለከፍተኛ ድርሻ ተጫዋቾች።',
  },
  {
    stake: 100,
    label: '100 ብር',
    maxCards: 2,
    description: 'እስከ 2 ካርዶች — ከፍተኛ ሽልማት።',
  },
];

export default function RoomSelection({ onSelectRoom }) {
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
      {ROOMS.map(({ stake, label, maxCards, description }) => (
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

          <div className="premium-room-card-label">
            {label}
          </div>

          <div className="premium-room-card-desc">
            እስከ {maxCards} ካርድ{maxCards > 1 ? 'ዎች' : ''}
          </div>
        </button>
      ))}
      </div>
    </div>
  );
}
