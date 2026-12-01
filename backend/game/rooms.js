// The open rooms, by card price in birr. Every backend list of rooms reads
// this (index.js engines, the admin routes, the scripts). The player app
// keeps its own copy in frontend/src/components/RoomSelection.jsx and
// frontend/src/utils/helpFaq.js — change those with it.
// The 50 and 100 birr rooms were closed in December 2026; unfinished rounds
// left in a closed room are refunded at startup (services/roomRetirement.js).
const STAKES = [5, 10, 30];

module.exports = { STAKES };
