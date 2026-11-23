/**
 * Read-only check of how much database space the game rounds take. Makes NO
 * changes.
 *
 * Shows:
 *   1. Every collection's size (data, on disk, indexes)
 *   2. Rounds by status and by room, oldest and newest
 *   3. How fast rounds grow (last 7 days, per day)
 *   4. How much space the rounds older than [days] take, and how much of
 *      that is the `cards` lists (what removing cards from old rounds frees)
 *
 * Usage:
 *   node scripts/storage-size.js [days]
 *   e.g. node scripts/storage-size.js        (old = older than 30 days)
 *        node scripts/storage-size.js 7      (old = older than 7 days)
 */

require('dotenv').config();
const mongoose = require('mongoose');
const Game = require('../models/Game');

const DAY_MS = 24 * 60 * 60 * 1000;
const mb = (bytes) => `${((bytes || 0) / 1024 / 1024).toFixed(1)} MB`;
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);
const date = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '-');

async function collectionStats(db, name) {
    const [s] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    return s.storageStats;
}

// Rounds matching `match`: count, total size, and size of their `cards` lists
async function roundSizes(match) {
    const [r] = await Game.aggregate([
        { $match: match },
        { $group: {
            _id: null,
            rounds: { $sum: 1 },
            bytes: { $sum: { $bsonSize: '$$ROOT' } },
            cardBytes: { $sum: { $bsonSize: { c: { $ifNull: ['$cards', []] } } } },
            cards: { $sum: { $size: { $ifNull: ['$cards', []] } } }
        } }
    ]).allowDiskUse(true);
    return r || { rounds: 0, bytes: 0, cardBytes: 0, cards: 0 };
}

async function main() {
    const days = Math.max(1, parseInt(process.argv[2], 10) || 30);
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }

    await mongoose.connect(process.env.MONGO_URI);
    const db = mongoose.connection.db;
    console.log('✅ Connected — read-only, nothing will be changed\n');

    // 1. Every collection
    console.log('── Collections (largest on disk first) ──');
    const rows = [];
    for (const { name, type } of await db.listCollections().toArray()) {
        if (type === 'view' || name.startsWith('system.')) continue;
        try {
            const s = await collectionStats(db, name);
            rows.push({ name, count: s.count, size: s.size, disk: s.storageSize, index: s.totalIndexSize });
        } catch (err) {
            rows.push({ name, error: err.message });
        }
    }
    rows.sort((a, b) => (b.disk || 0) - (a.disk || 0));
    console.log(`${pad('collection', 22)}${padL('documents', 12)}${padL('data', 12)}${padL('on disk', 12)}${padL('indexes', 12)}`);
    let totalDisk = 0;
    for (const r of rows) {
        if (r.error) { console.log(`${pad(r.name, 22)}  (no stats: ${r.error})`); continue; }
        totalDisk += (r.disk || 0) + (r.index || 0);
        console.log(`${pad(r.name, 22)}${padL(r.count, 12)}${padL(mb(r.size), 12)}${padL(mb(r.disk), 12)}${padL(mb(r.index), 12)}`);
    }
    console.log(`Total on disk (data + indexes): ${mb(totalDisk)}`);
    console.log('"data" is the uncompressed size; "on disk" is what the database file really uses.\n');

    // 2. Rounds by status and room
    console.log('── Rounds ──');
    const byStatus = await Game.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }, { $sort: { n: -1 } }]);
    console.log('By status: ' + byStatus.map(s => `${s._id}=${s.n}`).join(', '));
    const byRoom = await Game.aggregate([
        { $match: { status: 'finished' } },
        { $group: { _id: '$stakePerCard', n: { $sum: 1 }, oldest: { $min: '$startTime' }, newest: { $max: '$startTime' } } },
        { $sort: { _id: 1 } }
    ]);
    console.log(`${pad('room', 10)}${padL('finished', 10)}   ${pad('oldest', 18)}newest`);
    for (const r of byRoom) {
        console.log(`${pad(`${r._id} birr`, 10)}${padL(r.n, 10)}   ${pad(date(r.oldest), 18)}${date(r.newest)}`);
    }
    console.log('');

    // 3. Growth over the last 7 days
    const now = Date.now();
    const week = await roundSizes({ status: 'finished', startTime: { $gte: new Date(now - 7 * DAY_MS) } });
    console.log('── Growth (last 7 days) ──');
    console.log(`Rounds: ${week.rounds} (${Math.round(week.rounds / 7)} per day)`);
    console.log(`Size:   ${mb(week.bytes)} (${mb(week.bytes / 7)} per day, uncompressed)`);
    if (week.rounds > 0) {
        console.log(`Average round: ${(week.bytes / week.rounds / 1024).toFixed(1)} KB, ${(week.cards / week.rounds).toFixed(1)} cards`);
    }
    console.log('');

    // 4. Rounds older than `days`
    const all = await roundSizes({ status: 'finished' });
    const old = await roundSizes({ status: 'finished', startTime: { $lt: new Date(now - days * DAY_MS) } });
    console.log(`── Rounds older than ${days} days ──`);
    console.log(`All finished rounds: ${all.rounds}, ${mb(all.bytes)} (${mb(all.cardBytes)} of it is card lists)`);
    console.log(`Older than ${days} days: ${old.rounds} rounds, ${mb(old.bytes)}`);
    console.log(`  Removing only their card lists would free about ${mb(old.cardBytes)}`);
    console.log(`  Deleting them completely would free about    ${mb(old.bytes)}`);
    console.log('Sizes are uncompressed — the real disk saving is smaller (the database compresses data).');
    console.log('Robots read the newest 200 rounds per room; the admin history shows the newest 50.');

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('❌ Failed:', err.message);
    if (/\$bsonSize|\$collStats/.test(err.message)) {
        console.error('   This check needs MongoDB 4.4 or newer.');
    }
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
