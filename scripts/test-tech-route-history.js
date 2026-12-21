'use strict';
/**
 * Regresi riwayat rute teknisi per hari.
 * Database sementara sungguhan: titik absen + GPS real-time digabung,
 * dedupe/throttle, jarak & berhenti, lompatan GPS diabaikan, batch
 * offline, batas tanggal WIB, dan permukaan API/admin/APK.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const routeHistory = require('../services/techRouteHistoryService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}
function throwsWith(fn, text, msg) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  ok(Boolean(err && String(err.message).includes(text)),
    msg + (err ? ` (${err.message})` : ' (tidak error)'));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-route-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 12:00:00');
db.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
  INSERT INTO technicians VALUES (1, 'Jajang', 1), (2, 'Teknisi Dua', 1);
  CREATE TABLE tech_location_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, technician_id INTEGER NOT NULL,
    lat REAL NOT NULL, lng REAL NOT NULL, accuracy_m REAL, speed_mps REAL,
    heading_deg REAL, provider TEXT DEFAULT '',
    recorded_at_ms INTEGER NOT NULL, received_at_ms INTEGER NOT NULL
  );
`);
// "Sekarang" uji: 21 Des 2026 12.00 WIB = 05.00 UTC.
const NOW = Date.UTC(2026, 11, 21, 5, 0, 0);
const wib = (h, m = 0) => Date.UTC(2026, 11, 21, h - 7, m, 0);

// Absen masuk 07.00 di kantor.
let r = routeHistory.recordPoint(db, {
  technicianId: 1, lat: -7.330000, lng: 108.220000, source: 'checkin',
  recordedAt: wib(7), clientRef: 'checkin-1', note: 'Absen masuk'
}, { nowMs: NOW });
ok(r.saved && r.point.route_date === '2026-12-21', 'titik absen masuk tersimpan tanggal WIB');
r = routeHistory.recordPoint(db, {
  technicianId: 1, lat: -7.330000, lng: 108.220000, source: 'checkin',
  recordedAt: wib(7), clientRef: 'checkin-1'
}, { nowMs: NOW });
ok(r.duplicate && !r.saved, 'kirim ulang clientRef sama tidak dobel');

// GPS real-time APK (tabel tech_location_history) bergerak ke timur.
const liveInsert = db.prepare(`
  INSERT INTO tech_location_history
    (technician_id, lat, lng, accuracy_m, recorded_at_ms, received_at_ms)
  VALUES (1, ?, ?, 8, ?, ?)`);
liveInsert.run(-7.330000, 108.230000, wib(7, 20), wib(7, 20));
liveInsert.run(-7.330000, 108.240000, wib(7, 40), wib(7, 40));
// Berhenti lama di titik pelanggan 08.00-08.30 (3 titik radius sama).
liveInsert.run(-7.330100, 108.240100, wib(8), wib(8));
liveInsert.run(-7.330120, 108.240120, wib(8, 15), wib(8, 15));
liveInsert.run(-7.330110, 108.240110, wib(8, 30), wib(8, 30));
// Lompatan GPS mustahil 09.00 (jauh sekali dalam 30 menit dari titik
// berhenti tetap masuk akal? pakai loncat 1 derajat dalam 1 menit).
liveInsert.run(-6.330110, 109.240110, wib(8, 31), wib(8, 31));
// Kembali dekat titik berhenti 09.00.
liveInsert.run(-7.330200, 108.240200, wib(9), wib(9));

const daily = routeHistory.getDailyRoute(db, { technicianId: 1, date: '2026-12-21' });
ok(daily.points.length === 8, `titik absen + GPS real-time tergabung (${daily.points.length})`);
ok(daily.points[0].source === 'checkin', 'titik pertama absen masuk');
ok(daily.summary.distance_m > 1500 && daily.summary.distance_m < 3500,
  `jarak tempuh masuk akal tanpa lompatan (${daily.summary.distance_m} m)`);
ok(daily.summary.gps_jumps_ignored >= 1, 'lompatan GPS mustahil tidak dihitung jarak');
ok(daily.summary.stops.length === 1 && daily.summary.stops[0].minutes >= 10,
  'berhenti lama terdeteksi sekali');
ok(daily.summary.start_at === '2026-12-21 07:00:00', 'jam mulai rute benar');
ok(daily.summary.duration_minutes === 120, 'durasi rute 2 jam');

// Throttle titik GPS rapat.
r = routeHistory.recordPoint(db, {
  technicianId: 1, lat: -7.330210, lng: 108.240210, source: 'gps',
  recordedAt: wib(9) + 5000
}, { nowMs: NOW });
ok(r.throttled && !r.saved, 'titik GPS terlalu rapat tidak disimpan lagi');
// Titik peristiwa tidak kena throttle.
r = routeHistory.recordPoint(db, {
  technicianId: 1, lat: -7.330210, lng: 108.240210, source: 'checkout',
  recordedAt: wib(9) + 5000, clientRef: 'checkout-1', note: 'Absen pulang'
}, { nowMs: NOW });
ok(r.saved, 'titik absen pulang tetap tersimpan walau rapat');

// Batch offline teknisi 2 + validasi.
const batch = routeHistory.recordPoints(db, 2, [
  { lat: -7.340000, lng: 108.220000, recordedAt: wib(8), clientRef: 'b-1' },
  { lat: -7.340000, lng: 108.230000, recordedAt: wib(8, 30), clientRef: 'b-2' },
  { lat: 0, lng: 0, recordedAt: wib(8, 40), clientRef: 'b-3' },
  { lat: -7.340000, lng: 108.230000, recordedAt: wib(8, 30), clientRef: 'b-2' }
], { nowMs: NOW });
ok(batch.saved === 2 && batch.rejected === 1 && batch.duplicate === 1,
  `batch offline: 2 tersimpan, 1 ditolak, 1 dobel (${JSON.stringify(batch)})`);

throwsWith(() => routeHistory.recordPoint(db, {
  technicianId: 1, lat: 91, lng: 108, recordedAt: wib(9)
}, { nowMs: NOW }), 'tidak valid', 'koordinat mustahil ditolak');
throwsWith(() => routeHistory.recordPoint(db, {
  technicianId: 1, lat: -7.33, lng: 108.22, recordedAt: NOW + 60 * 60 * 1000
}, { nowMs: NOW }), 'masa depan', 'titik masa depan ditolak');
throwsWith(() => routeHistory.getDailyRoute(db, { technicianId: 99, date: '2026-12-21' }),
  'tidak ditemukan', 'teknisi tidak ada ditolak jujur');

// Tanggal lain kosong, ringkasan semua teknisi selaras.
const empty = routeHistory.getDailyRoute(db, { technicianId: 1, date: '2026-12-20' });
ok(empty.points.length === 0 && empty.summary.distance_m === 0,
  'tanggal tanpa rute kosong jujur, bukan angka karangan');
const summaries = routeHistory.listDailySummaries(db, { date: '2026-12-21' });
ok(summaries.length === 2 && summaries[0].summary.point_count === 9 &&
   summaries[1].summary.point_count === 2,
  'ringkasan semua teknisi selaras dengan rincian');
const latest = routeHistory.latestPointsToday(db, { date: '2026-12-21' });
ok(latest.length === 2 && latest[0].source === 'checkout',
  'titik terakhir hari ini = absen pulang');

// Batas hari WIB: 00.30 WIB 22 Des bukan masuk 21 Des.
routeHistory.recordPoint(db, {
  technicianId: 2, lat: -7.35, lng: 108.22, source: 'gps',
  recordedAt: Date.UTC(2026, 11, 21, 17, 30, 0), clientRef: 'b-next-day'
}, { nowMs: Date.UTC(2026, 11, 21, 18, 0, 0) });
ok(routeHistory.getDailyRoute(db, { technicianId: 2, date: '2026-12-21' }).points.length === 2 &&
   routeHistory.getDailyRoute(db, { technicianId: 2, date: '2026-12-22' }).points.length === 1,
  'batas tanggal mengikuti WIB, bukan UTC');

// Permukaan API/admin/APK.
const api = read('routes/customerAPI.js');
ok(api.includes("'/app/tech/route-points'") && api.includes("'/app/tech/route-history'"),
  'API titik + riwayat rute teknisi ada');
ok(api.includes("'/app/admin/tech-route-history'") &&
   api.includes('requireAdminOnlyApiAuth'),
  'API riwayat rute admin khusus admin utama (kasir tidak bisa)');
ok(api.includes("source: 'checkin'") && api.includes("source: 'checkout'"),
  'absen masuk/pulang menjadi titik awal/akhir rute');
const admin = read('routes/adminPortal.js');
ok(admin.includes("'/technicians/route-history'") && admin.includes('restrictToAdmin'),
  'halaman admin riwayat rute khusus admin utama');
const view = read('views/admin/tech_route_history.ejs');
ok(view.includes('Riwayat Rute Teknisi') && view.includes('Jarak tempuh') &&
   view.includes('Garis Waktu Rute') && view.includes('Ringkasan Semua Teknisi'),
  'tampilan admin: ringkasan + garis waktu + semua teknisi');
const techs = read('views/admin/technicians.ejs');
ok(techs.includes('/admin/technicians/route-history'),
  'tombol Riwayat Rute ada di halaman Teknisi');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/techRouteHistoryService.js'") &&
   updater.includes("'views/admin/tech_route_history.ejs'"),
  'file riwayat rute terdaftar permanen di updater');
ok(!/alijaya/i.test(read('services/techRouteHistoryService.js') + view),
  'tidak ada bau nama upstream di file baru');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan riwayat rute teknisi lulus.`);
