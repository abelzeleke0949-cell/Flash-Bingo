const mongoose = require('mongoose');

// Per-room rigged-sequence settings. One document per stake.
// Loaded fresh at the start of every round so changes take effect immediately
// without a server restart (see game/engine.js startGame()).
//
// 1-line rooms (5 / 10 birr):
//   commonMin/Max  — the main call-count range (e.g. 10–15)
//   rareValues     — [{ calls, weight }] rare call counts (e.g. [{calls:5,weight:3}])
//   commonWeight   — total weight for the common range (e.g. 93)
//
// 2-line room (30 birr):
//   commonMin/Max  — call-count range (e.g. 28–38)
//   rareValues     — [] (none by default)
//   commonWeight   — 100
const rigSettingsSchema = new mongoose.Schema({
    stake:        { type: Number, required: true, unique: true },
    commonMin:    { type: Number, required: true },
    commonMax:    { type: Number, required: true },
    // e.g. [{ calls: 5, weight: 3 }, { calls: 8, weight: 4 }]
    rareValues:   { type: [{ calls: Number, weight: Number }], default: [] },
    // weight reserved for the common range = 100 - sum(rareValues weights)
    // stored for reference / UI display only; engine recomputes it
    commonWeight: { type: Number, default: 93 },
}, { timestamps: true });

module.exports = mongoose.model('RigSettings', rigSettingsSchema);
