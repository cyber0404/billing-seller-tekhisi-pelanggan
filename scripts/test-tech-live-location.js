'use strict';
/** Regresi GPS real-time teknisi, pantauan admin, dan rute tugas terdekat. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const locations = require('../services/techLocationService');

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
  ok(Boolean(err && String(err.message).includes(text)), msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-gps-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, username TEXT, name TEXT, phone TEXT,
    area TEXT DEFAULT '', is_active INTEGER DEFAULT 1
  );
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, phone TEXT, address TEXT,
    area TEXT, lat TEXT, lng TEXT
  );
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'open', priority TEXT DEFAULT 'normal',
    is_emergency INTEGER DEFAULT 0, scheduled_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    check_in_time DATETIME, check_out_time DATETIME, status TEXT
  );
  INSERT INTO technicians VALUES
    (1, 'jajang', 'Jajang', '0811', 'Mendem', 1),
    (2, 'dua', 'Teknisi Dua', '0822', 'Mendem', 1),
    (3, 'mati', 'Nonaktif', '', '', 0);
  INSERT INTO customers VALUES
    (1, 'Pelanggan Dekat', '0833', 'RT 015', 'Mendem', '-7.700900', '108.500000'),
    (2, 'Pelanggan Jauh', '0844', 'RT 016', 'Mendem', '-7.720000', '108.500000'),
    (3, 'Pelanggan Tengah', '0855', 'RT 017', 'Mendem', '-7.705000', '108.500000'),
    (4, 'Tanpa GPS', '0866', 'RT 015', 'Mendem', '', '');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status) VALUES
    (10, 2, 1, 'Perbaikan jauh', 'open'),
    (11, 1, 1, 'Perbaikan dekat', 'in_progress'),
    (12, 3, 1, 'Pemasangan tengah', 'open'),
    (13, 4, 1, 'Tanpa koordinat', 'open'),
    (14, 1, 1, 'Sudah selesai', 'resolved');
  INSERT INTO attendance VALUES
    (1, 'technician', 1, '2026-12-21 06:30:00', NULL, 'checked_in'),
    (2, 'technician', 2, '2026-12-21 06:30:00', NULL, 'checked_in');
`);
const svc = locations._withDb(db);
svc.ensureSchema();
const now = Date.parse('2026-12-21T00:00:00Z');

const first = svc.record(1, {
  lat: -7.700000, lng: 108.500000, accuracyM: 8, speedMps: 5,
  headingDeg: 90, provider: 'gps', batteryPercent: 77, recordedAtMs: now
}, now);
ok(first.accepted && first.location.status === 'online' && first.location.speed_kmh === 18,
  'titik GPS teknisi diterima, status online, kecepatan terbaca');
ok(first.location.maps_url.includes('google.com/maps'), 'tautan posisi Maps tersedia untuk admin');

const stale = svc.record(1, {
  lat: -7.800000, lng: 108.600000, recordedAtMs: now - 60000
}, now + 1000);
ok(stale.stale && stale.location.lat === -7.7,
  'titik lama antre offline tidak menimpa posisi live terbaru');
throwsWith(() => svc.record(1, { lat: 0, lng: 0, recordedAtMs: now }, now),
  'tidak valid', 'koordinat 0,0 ditolak');
throwsWith(() => svc.record(1, { lat: -7.7, lng: 108.5, recordedAtMs: now + 3600000 }, now),
  'masa depan', 'jam HP terlalu maju ditolak jujur');
throwsWith(() => svc.record(3, { lat: -7.7, lng: 108.5, recordedAtMs: now }, now),
  'tidak aktif', 'teknisi nonaktif tidak bisa kirim GPS');

svc.record(2, {
  lat: -7.701500, lng: 108.500000, accuracyM: 12, recordedAtMs: now
}, now);
const live = svc.listLive(now + 10000);
const jajang = live.find(t => t.technician_id === 1);
ok(jajang.checked_in && jajang.gps_status === 'online' && jajang.location.battery_percent === 77,
  'admin melihat Jajang absen masuk, GPS online, baterai');
ok(jajang.nearest_task.customer_name === 'Pelanggan Dekat' &&
   jajang.nearest_task.distance_from_technician_m < 150,
  'tugas terdekat Jajang adalah pelanggan dekat');
ok(jajang.tasks_without_gps_count === 1, 'tugas tanpa koordinat dihitung jujur, tidak dikarang');

const route = svc.routeFor(1, now + 10000);
ok(route.route.map(t => t.customer_name).join('|') ===
   'Pelanggan Dekat|Pelanggan Tengah|Pelanggan Jauh',
  'rute kunjungan urut terdekat dari posisi teknisi');
ok(route.route_maps_url.includes('waypoints=') && route.total_distance_m > 2000,
  'rute Maps multi-tujuan dan total jarak tersedia');
ok(route.tasks_without_gps.length === 1 && route.route.length === 3,
  'tiket selesai tidak masuk rute, tiket tanpa GPS terpisah');

const nearest = svc.nearestTechniciansForTicket(11, now + 10000);
ok(nearest.technicians[0].technician_id === 2 || nearest.technicians[0].technician_id === 1,
  'admin bisa melihat teknisi terdekat untuk tiket');
ok(nearest.technicians.every(t => t.checked_in && t.location),
  'rekomendasi teknisi hanya yang absen masuk dan GPS-nya ada');

svc.stop(1, now + 20000);
const stopped = svc.listLive(now + 21000).find(t => t.technician_id === 1);
ok(stopped.gps_status === 'stopped' && !stopped.location.is_tracking,
  'absen pulang menandai GPS berhenti');
ok(svc.history(1).length >= 1, 'riwayat titik GPS tersimpan untuk audit admin');

// Permukaan API/web/APK + batas peran.
const api = read('routes/customerAPI.js');
ok(api.includes("'/app/tech/location'") && api.includes("'/app/tech/location/route'"),
  'API kirim GPS dan rute teknisi tersedia');
ok(/live-locations', requireAdminApiAuth, requireAdminOnlyApiAuth/.test(api) &&
   /nearest-technicians', requireAdminApiAuth, requireAdminOnlyApiAuth/.test(api),
  'pantauan GPS API khusus admin utama, kasir ditolak');
ok(api.includes("role === 'cashier'") && api.includes('Kasir tidak dapat melihat GPS'),
  'rute GPS menolak kasir secara eksplisit');
ok(api.includes('techLocations.stop(techId)'), 'checkout server menghentikan status GPS');
const webRoute = read('routes/adminPortal.js');
ok(/technicians\/live-locations', requireAdminSession, restrictToAdmin/.test(webRoute),
  'pantauan GPS web khusus admin utama');
const web = read('views/admin/technicians.ejs');
ok(web.includes('GPS Real-Time Teknisi') && web.includes('Rute Tugas') &&
   web.includes('setInterval(load, 10000)'),
  'web admin memantau GPS dan rute, refresh 10 detik');
const manifest = read('android-app/app/src/main/AndroidManifest.xml');
ok(manifest.includes('FOREGROUND_SERVICE_LOCATION') &&
   manifest.includes('TechLocationService') &&
   manifest.includes('android:foregroundServiceType="location"'),
  'APK punya foreground service lokasi resmi');
const service = read('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
ok(service.includes('attendance/today') && service.includes('checkedIn') &&
   service.includes('/api/customer/app/tech/location') &&
   service.includes('GPS teknisi aktif selama bertugas'),
  'APK hanya kirim GPS sesudah absen masuk dengan notifikasi transparan');
ok(!service.includes('ACCESS_BACKGROUND_LOCATION'),
  'APK tidak meminta izin lokasi latar yang berat untuk Play Store');
const main = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
ok(main.includes('TechLocationService.start(this)') &&
   main.includes('TechLocationService.stop(this)'),
  'GPS mulai dari aplikasi teknisi dan berhenti saat logout');
const adminApk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminTechniciansFragment.kt');
ok(adminApk.includes('live-locations') && adminApk.includes('Tugas terdekat') &&
   adminApk.includes('Rute Tugas') && adminApk.includes('delay(15_000)'),
  'APK admin memantau GPS, tugas terdekat, rute, refresh 15 detik');
const techApk = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(techApk.includes('Rute Tugas Terdekat dari GPS Saya') &&
   techApk.includes('/api/customer/app/tech/location/route') &&
   techApk.includes('showNearestRoute'),
  'APK teknisi punya rute terdekat dan keterangan GPS live jujur');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`test-tech-live-location: ${n} lulus`);
