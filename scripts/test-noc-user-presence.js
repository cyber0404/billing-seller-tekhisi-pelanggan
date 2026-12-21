'use strict';
/* Uji pelacak suara user PPPoE offline/online/>1 hari anti-spam. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPresenceTracker } = require('../utils/nocUserPresence');

let checks = 0;
const ok = (cond, msg) => { assert(cond, msg); checks++; };
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const roster = (...names) => names.map(n => ({ username: n, label: n }));
const t0 = 1700000000000;

// Baseline: tidak bunyi apa pun walau ada yang offline sejak awal.
{
  const tr = createPresenceTracker();
  ok(tr.observe(roster('jajang', 'budi'), ['jajang'], t0).length === 0,
    'baseline diam');
  // Budi offline sejak baseline: 6 menit kemudian tetap diam
  // (bukan "baru offline"), tetapi >1 hari teramati -> pengingat.
  ok(tr.observe(roster('jajang', 'budi'), ['jajang'], t0 + 6 * MIN).length === 0,
    'offline baseline tidak diklaim baru offline');
  const ev = tr.observe(roster('jajang', 'budi'), ['jajang'], t0 + 25 * HOUR);
  ok(ev.length === 1 && ev[0].type === 'long-offline' && ev[0].label === 'budi',
    'baseline offline >1 hari teramati dapat pengingat');
  // Pengingat tidak spam: poll berikutnya diam, 12 jam kemudian bunyi lagi.
  ok(tr.observe(roster('jajang', 'budi'), ['jajang'], t0 + 26 * HOUR).length === 0,
    'pengingat >1 hari tidak spam tiap poll');
  const ev2 = tr.observe(roster('jajang', 'budi'), ['jajang'], t0 + 37 * HOUR);
  ok(ev2.length === 1 && ev2[0].type === 'long-offline',
    'pengingat >1 hari berkala 12 jam');
}

// Kedip <5 menit: diam total dua arah.
{
  const tr = createPresenceTracker();
  tr.observe(roster('jajang'), ['jajang'], t0);
  ok(tr.observe(roster('jajang'), [], t0 + MIN).length === 0,
    'baru offline belum bunyi (tunggu konfirmasi)');
  ok(tr.observe(roster('jajang'), ['jajang'], t0 + 3 * MIN).length === 0,
    'kembali online sebelum 5 menit diam total');
  ok(tr.observe(roster('jajang'), ['jajang'], t0 + 10 * MIN).length === 0,
    'sesudah kedip tidak ada sisa pengumuman');
}

// Offline terkonfirmasi 5 menit -> bunyi sekali; online -> bunyi sekali.
{
  const tr = createPresenceTracker();
  tr.observe(roster('jajang'), ['jajang'], t0);
  tr.observe(roster('jajang'), [], t0 + MIN);
  ok(tr.observe(roster('jajang'), [], t0 + 5 * MIN).length === 0,
    'belum genap 5 menit sejak terdeteksi offline belum bunyi');
  const ev = tr.observe(roster('jajang'), [], t0 + 6 * MIN);
  ok(ev.length === 1 && ev[0].type === 'offline' && ev[0].label === 'jajang',
    'offline terkonfirmasi 5 menit bunyi sekali');
  ok(tr.observe(roster('jajang'), [], t0 + 7 * MIN).length === 0,
    'offline yang sama tidak bunyi berulang');
  const back = tr.observe(roster('jajang'), ['jajang'], t0 + 30 * MIN);
  ok(back.length === 1 && back[0].type === 'online',
    'online kembali sesudah pengumuman offline bunyi sekali');
  ok(tr.observe(roster('jajang'), ['jajang'], t0 + 31 * MIN).length === 0,
    'online yang sama tidak bunyi berulang');
}

// Offline >1 hari dari transisi nyata + online sesudahnya.
{
  const tr = createPresenceTracker();
  tr.observe(roster('jajang'), ['jajang'], t0);
  tr.observe(roster('jajang'), [], t0 + MIN);
  tr.observe(roster('jajang'), [], t0 + 6 * MIN);
  const ev = tr.observe(roster('jajang'), [], t0 + MIN + 24 * HOUR);
  ok(ev.length === 1 && ev[0].type === 'long-offline',
    'offline genap 1 hari bunyi pengingat tindak lanjut');
  const back = tr.observe(roster('jajang'), ['jajang'], t0 + 30 * HOUR);
  ok(back.length === 1 && back[0].type === 'online',
    'online kembali sesudah >1 hari tetap bunyi sekali');
}

// Gangguan massal diringkas jadi satu pengumuman.
{
  const names = Array.from({ length: 15 }, (_, i) => `user${i + 1}`);
  const tr = createPresenceTracker();
  tr.observe(roster(...names), names, t0);
  tr.observe(roster(...names), [], t0 + MIN);
  const ev = tr.observe(roster(...names), [], t0 + 6 * MIN);
  ok(ev.length === 1 && ev[0].type === 'offline-mass' && ev[0].count === 15,
    '15 user offline bersamaan = satu ringkasan');
  const back = tr.observe(roster(...names), names, t0 + 20 * MIN);
  ok(back.length === 1 && back[0].type === 'online-mass' && back[0].count === 15,
    '15 user online bersamaan = satu ringkasan');
}

// User dihapus dari secret: tidak bunyi, tidak nyangkut di pelacak.
{
  const tr = createPresenceTracker();
  tr.observe(roster('jajang', 'budi'), ['jajang', 'budi'], t0);
  tr.observe(roster('jajang'), ['jajang'], t0 + MIN);
  ok(tr.observe(roster('jajang'), ['jajang'], t0 + 10 * MIN).length === 0,
    'user terhapus tidak dibunyikan offline');
  ok(tr.snapshot().tracked === 1, 'user terhapus dibuang dari pelacak');
}

// Label pelanggan dipakai, username mentah tidak wajib tampil.
{
  const tr = createPresenceTracker();
  tr.observe([{ username: 'jajang123', label: 'Jajang' }], ['jajang123'], t0);
  tr.observe([{ username: 'jajang123', label: 'Jajang' }], [], t0 + MIN);
  const ev = tr.observe([{ username: 'jajang123', label: 'Jajang' }], [], t0 + 6 * MIN);
  ok(ev[0].label === 'Jajang', 'label nama pelanggan dipakai di pengumuman');
}

// State persisten: hitungan >1 hari selamat dari restart.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-presence-'));
  const file = path.join(dir, 'state.json');
  const tr1 = createPresenceTracker({ filePath: file });
  tr1.observe(roster('jajang'), ['jajang'], t0);
  tr1.observe(roster('jajang'), [], t0 + MIN);
  tr1.observe(roster('jajang'), [], t0 + 6 * MIN);
  const tr2 = createPresenceTracker({ filePath: file });
  const ev = tr2.observe(roster('jajang'), [], t0 + MIN + 24 * HOUR);
  ok(ev.length === 1 && ev[0].type === 'long-offline',
    'sesudah restart offline >1 hari tetap terdeteksi');
  ok(ev[0].id > 1, 'id event tidak mengulang sesudah restart');
  fs.rmSync(dir, { recursive: true, force: true });
}

// Teks pengumuman di layar sesuai permintaan Imam + anti replay.
{
  const ejs = fs.readFileSync(
    path.join(__dirname, '..', 'views', 'admin', 'mikrotik_display.ejs'), 'utf8');
  ok(ejs.includes('baru saja offline, sudah terkonfirmasi 5 menit. Kita tunggu 5 menit ke depan'),
    'teks offline tunggu 5 menit ada');
  ok(ejs.includes('baru saja online kembali'), 'teks online kembali ada');
  ok(ejs.includes('telah offline lebih dari 1 hari. Mohon untuk ditindaklanjuti, melalui chat admin atau periksa ke lapangan'),
    'teks offline >1 hari tindak lanjut ada');
  ok(ejs.includes('lastPresenceEventId === null'),
    'event lama tidak diputar ulang sesudah reload');
  ok(ejs.includes('if (!isNocVoiceEnabled) continue'),
    'event saat voice OFF dilewati, tidak menumpuk');
  ok(ejs.includes('presenceSpeechQueue.length >= 10'),
    'antrean suara dibatasi anti-spam');
  const svc = fs.readFileSync(
    path.join(__dirname, '..', 'services', 'nocService.js'), 'utf8');
  ok(svc.includes('feedPresenceTracker(pppoeBundle, now)'),
    'pelacak diberi makan dari data PPPoE NOC');
  ok(svc.includes('!activeRes || !activeRes.ok') && svc.includes('!secretsRes || !secretsRes.ok'),
    'fetch MikroTik gagal tidak membunyikan semua user offline');
}

console.log(`OK test-noc-user-presence: ${checks} checks`);
