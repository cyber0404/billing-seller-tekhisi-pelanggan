'use strict';
/**
 * Regresi peringatan teknisi keluar area tugas.
 * Database sementara sungguhan: radius 500 m, konfirmasi 3 menit,
 * pengingat 30 menit, kembali sekali, GPS basi/akurat rendah diam,
 * perjalanan belum tiba tidak diperingatkan, koordinat pelanggan yang
 * belum pernah dimasuki tidak salah tuduh.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const geofence = require('../services/techGeofenceService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-geofence-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, name TEXT, area TEXT, is_active INTEGER DEFAULT 1
  );
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, address TEXT, area TEXT,
    lat TEXT, lng TEXT
  );
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, technician_id INTEGER,
    subject TEXT, status TEXT DEFAULT 'open',
    arrived_at DATETIME, work_started_at DATETIME
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    status TEXT DEFAULT 'checked_in'
  );
  CREATE TABLE tech_live_locations (
    technician_id INTEGER PRIMARY KEY, lat REAL, lng REAL,
    accuracy_m REAL, speed_mps REAL, heading_deg REAL, provider TEXT,
    battery_percent INTEGER, is_tracking INTEGER DEFAULT 1,
    recorded_at_ms INTEGER, received_at_ms INTEGER
  );
  CREATE TABLE tech_ticket_events (
    id INTEGER PRIMARY KEY, ticket_id INTEGER, technician_id INTEGER,
    event_type TEXT, lat REAL, lng REAL
  );
  INSERT INTO technicians VALUES
    (1, 'Jajang', 'Mendem', 1),
    (2, 'Teknisi Dua', 'Mendem', 1),
    (3, 'Belum Absen', 'Mendem', 1);
  INSERT INTO customers VALUES
    (1, 'Pelanggan Uji', 'Dusun Mendem', 'Mendem', '-7.700000', '108.500000'),
    (2, 'Pelanggan Dua', 'Dusun Mendem', 'Mendem', '-7.710000', '108.510000');
  INSERT INTO attendance (employee_type, employee_id, employee_name, check_in_time, status)
    VALUES ('technician', 1, 'Jajang', '2026-12-21 07:00:00', 'checked_in'),
           ('technician', 2, 'Teknisi Dua', '2026-12-21 07:00:00', 'checked_in');
`);

const svc = geofence._withDb(db);
const events = [];
const emit = ev => { events.push(ev); return true; };
const T0 = Date.parse('2026-12-21T00:00:00Z');
const MIN = 60 * 1000;
// Titik tugas Jajang: -7.700000,108.500000.
// +0,01 derajat lintang ≈ 1,11 km (di luar radius 500 m).
function setGps(techId, lat, lng, atMs, accuracy = 10, tracking = 1) {
  db.prepare(`
    INSERT INTO tech_live_locations (
      technician_id, lat, lng, accuracy_m, is_tracking,
      recorded_at_ms, received_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(technician_id) DO UPDATE SET
      lat=excluded.lat, lng=excluded.lng, accuracy_m=excluded.accuracy_m,
      is_tracking=excluded.is_tracking,
      recorded_at_ms=excluded.recorded_at_ms,
      received_at_ms=excluded.received_at_ms
  `).run(techId, lat, lng, accuracy, tracking, atMs, atMs);
}
const outEvents = () => events.filter(e => e.type === 'tech_out_of_task_area');
const backEvents = () => events.filter(e => e.type === 'tech_back_in_task_area');

// 1) Masih perjalanan (belum tiba): jauh pun tidak diperingatkan.
db.prepare(`
  INSERT INTO tickets (id, customer_id, technician_id, subject, status)
  VALUES (10, 1, 1, 'Perbaikan internet', 'in_progress')
`).run();
setGps(1, -7.720000, 108.500000, T0);
let s = svc.evaluateTechnician(1, T0, emit);
ok(s.phase === 'no_active_task' && events.length === 0,
  'perjalanan menuju tugas (belum tiba) tidak dianggap keluar area');

// 2) Sudah tiba di titik pelanggan, lalu keluar radius: tunggu 3 menit.
db.prepare("UPDATE tickets SET arrived_at = '2026-12-21 07:10:00' WHERE id = 10").run();
setGps(1, -7.700100, 108.500000, T0 + MIN);
s = svc.evaluateTechnician(1, T0 + MIN, emit);
ok(s.phase === 'inside' && s.distance_m < 500 && events.length === 0,
  'di titik tugas: status di dalam area, tidak ada peringatan');

setGps(1, -7.710000, 108.500000, T0 + 2 * MIN);
s = svc.evaluateTechnician(1, T0 + 2 * MIN, emit);
ok(s.phase === 'outside_pending' && outEvents().length === 0,
  'baru keluar radius: masa konfirmasi, belum bunyi');

setGps(1, -7.710500, 108.500000, T0 + 4 * MIN);
s = svc.evaluateTechnician(1, T0 + 4 * MIN, emit);
ok(s.phase === 'outside_pending' && outEvents().length === 0,
  'di luar baru 2 menit: belum bunyi (anti kedip GPS)');

setGps(1, -7.711000, 108.500000, T0 + 6 * MIN);
s = svc.evaluateTechnician(1, T0 + 6 * MIN, emit);
ok(s.phase === 'outside' && outEvents().length === 1 &&
   outEvents()[0].severity === 'warning' &&
   outEvents()[0].body.includes('Jajang') &&
   outEvents()[0].body.includes('Pelanggan Uji') &&
   outEvents()[0].payload.distanceM > 1000,
  'di luar >=3 menit: peringatan keluar area sekali dengan nama/jarak/tugas');

setGps(1, -7.711500, 108.500000, T0 + 10 * MIN);
svc.evaluateTechnician(1, T0 + 10 * MIN, emit);
ok(outEvents().length === 1, 'masih di luar: tidak spam tiap evaluasi');

setGps(1, -7.712000, 108.500000, T0 + 37 * MIN);
svc.evaluateTechnician(1, T0 + 37 * MIN, emit);
ok(outEvents().length === 2 && outEvents()[1].payload.reminder === true,
  'masih di luar sesudah 30 menit: pengingat sekali');

// 3) Kembali ke area: kabar sekali, lalu diam.
setGps(1, -7.700200, 108.500000, T0 + 40 * MIN);
s = svc.evaluateTechnician(1, T0 + 40 * MIN, emit);
ok(s.phase === 'inside' && backEvents().length === 1,
  'kembali ke radius tugas: kabar kembali sekali');
setGps(1, -7.700100, 108.500000, T0 + 41 * MIN);
svc.evaluateTechnician(1, T0 + 41 * MIN, emit);
ok(backEvents().length === 1, 'tetap di dalam: kabar kembali tidak dobel');

// 4) Keluar sebentar lalu kembali sebelum 3 menit: diam dua arah.
setGps(1, -7.710000, 108.500000, T0 + 42 * MIN);
svc.evaluateTechnician(1, T0 + 42 * MIN, emit);
setGps(1, -7.700100, 108.500000, T0 + 43 * MIN);
svc.evaluateTechnician(1, T0 + 43 * MIN, emit);
ok(outEvents().length === 2 && backEvents().length === 1,
  'keluar <3 menit lalu kembali: tidak ada bunyi dua arah');

// 5) GPS akurasi rendah / basi tidak memicu transisi.
setGps(1, -7.720000, 108.500000, T0 + 44 * MIN, 500);
s = svc.evaluateTechnician(1, T0 + 44 * MIN, emit);
ok(s.reason === 'gps_accuracy_low' && outEvents().length === 2,
  'akurasi GPS >100 m: tidak diperingatkan');
setGps(1, -7.720000, 108.500000, T0 + 45 * MIN, 10);
s = svc.evaluateTechnician(1, T0 + 55 * MIN, emit);
ok(s.reason === 'gps_stale' && outEvents().length === 2,
  'GPS basi >5 menit: tidak diperingatkan dari titik lama');

// 6) Koordinat pelanggan belum pernah dimasuki: tidak salah tuduh.
//    Teknisi dua langsung jauh dari koordinat pelanggan (mungkin GPS
//    pelanggan salah / belum benar-benar tiba), jadi diam.
db.prepare(`
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, arrived_at)
  VALUES (11, 2, 2, 'Pasang baru', 'in_progress', '2026-12-21 07:20:00')
`).run();
setGps(2, -7.730000, 108.510000, T0 + 60 * MIN);
s = svc.evaluateTechnician(2, T0 + 60 * MIN, emit);
ok(s.phase === 'outside_unarmed' && outEvents().length === 2,
  'koordinat pelanggan belum terbukti dimasuki: tidak salah tuduh');
// Sesudah pernah masuk radius lalu keluar 3 menit, baru diperingatkan.
setGps(2, -7.710100, 108.510000, T0 + 61 * MIN);
svc.evaluateTechnician(2, T0 + 61 * MIN, emit);
setGps(2, -7.720000, 108.510000, T0 + 62 * MIN);
svc.evaluateTechnician(2, T0 + 62 * MIN, emit);
setGps(2, -7.720500, 108.510000, T0 + 66 * MIN);
s = svc.evaluateTechnician(2, T0 + 66 * MIN, emit);
ok(s.phase === 'outside' && outEvents().length === 3 &&
   outEvents()[2].body.includes('Teknisi Dua'),
  'pernah masuk lalu keluar >=3 menit: teknisi dua diperingatkan');

// 7) Event tiba menjadi pusat tugas walau koordinat pelanggan meleset.
db.prepare("UPDATE tickets SET status = 'resolved' WHERE id = 11").run();
s = svc.evaluateTechnician(2, T0 + 67 * MIN, emit);
ok(s.phase === 'no_active_task' && backEvents().length === 1,
  'tiket selesai: state bersih diam-diam, tanpa kabar kembali palsu');
db.prepare(`
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, work_started_at)
  VALUES (12, 2, 2, 'Perbaikan ODP', 'in_progress', '2026-12-21 08:00:00')
`).run();
db.prepare(`
  INSERT INTO tech_ticket_events (ticket_id, technician_id, event_type, lat, lng)
  VALUES (12, 2, 'work_started', -7.730000, 108.510000)
`).run();
setGps(2, -7.730100, 108.510000, T0 + 68 * MIN);
s = svc.evaluateTechnician(2, T0 + 68 * MIN, emit);
ok(s.phase === 'inside' && s.distance_m < 500,
  'pusat area dari event mulai kerja, bukan koordinat pelanggan yang meleset');

// 8) Belum absen: tidak dievaluasi.
db.prepare(`
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, arrived_at)
  VALUES (13, 1, 3, 'Tugas tanpa absen', 'in_progress', '2026-12-21 08:00:00')
`).run();
setGps(3, -7.720000, 108.500000, T0 + 70 * MIN);
s = svc.evaluateTechnician(3, T0 + 70 * MIN, emit);
ok(s.phase === 'no_active_task' && s.reason === 'not_checked_in',
  'belum absen masuk: geofence tidak aktif');

// 9) Status panel terbaca per teknisi.
const map = svc.statusByTechnician(T0 + 70 * MIN);
ok(map.get(1).phase === 'inside' && map.get(2).phase === 'inside' &&
   map.get(1).radius_m === 500,
  'status geofence per teknisi terbaca untuk panel admin');

// 9b) Kebijakan admin: radius/konfirmasi/aktif-nonaktif.
// Bawaan tetap 500 m / 3 menit / aktif; nilai rusak jatuh ke bawaan.
ok(geofence.policyFromSettings({}).radiusM === 500 &&
   geofence.policyFromSettings({}).confirmMinutes === 3 &&
   geofence.policyFromSettings({}).enabled === true,
  'kebijakan bawaan pagar area tugas 500 m / 3 menit / aktif');
ok(geofence.policyFromSettings({ tech_task_geofence_radius_m: '99999',
     tech_task_geofence_confirm_minutes: '0',
     tech_task_geofence_enabled: 'ngawur' }).radiusM === 500,
  'nilai kebijakan rusak jatuh ke bawaan, tidak melonggarkan diam-diam');
// Radius admin 2000 m: titik 1,1 km yang tadi di luar kini di dalam.
const svcWide = geofence._withDb(db, { settings: {
  tech_task_geofence_enabled: true,
  tech_task_geofence_radius_m: 2000,
  tech_task_geofence_confirm_minutes: 1
} });
setGps(1, -7.710000, 108.500000, T0 + 71 * MIN);
s = svcWide.evaluateTechnician(1, T0 + 71 * MIN, emit);
ok(s.phase === 'inside' && s.radius_m === 2000 && s.confirm_minutes === 1,
  'radius area tugas mengikuti Pengaturan admin (2000 m)');
ok(svcWide.statusByTechnician(T0 + 71 * MIN).get(1).radius_m === 2000,
  'status panel menampilkan radius kebijakan admin');
// Konfirmasi admin 1 menit: keluar radius 200 m, bunyi sesudah 1 menit.
const svcTight = geofence._withDb(db, { settings: {
  tech_task_geofence_enabled: 'true',
  tech_task_geofence_radius_m: '200',
  tech_task_geofence_confirm_minutes: '1'
} });
setGps(1, -7.700100, 108.500000, T0 + 72 * MIN);
svcTight.evaluateTechnician(1, T0 + 72 * MIN, emit);
setGps(1, -7.704000, 108.500000, T0 + 73 * MIN);
s = svcTight.evaluateTechnician(1, T0 + 73 * MIN, emit);
ok(s.phase === 'outside_pending', 'radius admin 200 m: 440 m dianggap keluar, konfirmasi mulai');
const beforeTight = outEvents().length;
setGps(1, -7.704500, 108.500000, T0 + 74 * MIN + 1000);
s = svcTight.evaluateTechnician(1, T0 + 74 * MIN + 1000, emit);
ok(s.phase === 'outside' && outEvents().length === beforeTight + 1 &&
   outEvents()[outEvents().length - 1].body.includes('radius 200 m'),
  'konfirmasi admin 1 menit: peringatan bunyi sesudah 1 menit di luar');
// Nonaktif admin: tidak ada peringatan, state dibersihkan, status jujur.
const svcOff = geofence._withDb(db, { settings: {
  tech_task_geofence_enabled: false,
  tech_task_geofence_radius_m: 200,
  tech_task_geofence_confirm_minutes: 1
} });
setGps(1, -7.720000, 108.500000, T0 + 80 * MIN);
s = svcOff.evaluateTechnician(1, T0 + 80 * MIN, emit);
ok(s.phase === 'disabled' && s.enabled === false &&
   outEvents().length === beforeTight + 1,
  'peringatan keluar area nonaktif admin: diam dan status disabled');
ok(svcOff.statusByTechnician(T0 + 80 * MIN).get(1).phase === 'disabled',
  'panel menampilkan pagar area tugas nonaktif');
// Form + validasi admin hanya di Pengaturan admin.
const settingsView = read('views/admin/settings.ejs');
ok(settingsView.includes('name="tech_task_geofence_enabled"') &&
   settingsView.includes('name="tech_task_geofence_radius_m"') &&
   settingsView.includes('name="tech_task_geofence_confirm_minutes"') &&
   settingsView.includes('Radius Area Tugas (meter)'),
  'Pengaturan admin punya form pagar area tugas teknisi');
const adminPortalSrc = read('routes/adminPortal.js');
ok(adminPortalSrc.includes("'tech_task_geofence_radius_m'") &&
   adminPortalSrc.includes('Radius Area Tugas teknisi') &&
   adminPortalSrc.includes('Pengaturan lama tidak diubah'),
  'simpan Pengaturan admin memvalidasi radius/konfirmasi area tugas');

// 10) Permukaan integrasi: scanner notifikasi + panel + updater permanen.
const adminNotifySrc = read('services/adminNotifyService.js');
ok(adminNotifySrc.includes('techGeofenceService') &&
   adminNotifySrc.includes('evaluateAll'),
  'scanner notifikasi admin mengevaluasi geofence berkala');
const techView = read('views/admin/technicians.ejs');
ok(techView.includes('keluar area tugas') || techView.includes('Keluar area tugas'),
  'panel GPS admin menampilkan peringatan keluar area tugas');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/techGeofenceService.js'") &&
   updater.includes("'scripts/test-tech-geofence.js'"),
  'service + tes geofence masuk daftar permanen updater');

const customerApi = read('routes/customerAPI.js');
ok(customerApi.includes('techGeofence.evaluateTechnician') &&
   customerApi.includes('adminNotify.notify'),
  'titik GPS masuk langsung dievaluasi dan peringatan masuk antrean admin');
ok(customerApi.includes("req.admin?.role || ''"),
  'API notifikasi meneruskan peran untuk filter kasir');
const apkGps = read('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
ok(apkGps.includes('handleGeofence') && apkGps.includes('Keluar area tugas') &&
   apkGps.includes('Kembali ke area tugas'),
  'APK teknisi diperingatkan keluar area dan dikabari saat kembali');

// Filter peran antrean notifikasi: kasir hanya pembayaran.
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/settingsManager.js', { getSetting: () => false });
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
const adminNotify = require('../services/adminNotifyService');
adminNotify.notify({
  dedupeKey: 'uji-bayar-1', type: 'payment', title: 'Bayar',
  body: 'Pembayaran masuk', speech: 'Pembayaran masuk', ts: T0
});
adminNotify.notify({
  dedupeKey: 'uji-geofence-1', type: 'tech_out_of_task_area',
  title: 'Keluar area', body: 'Jajang keluar area tugas',
  speech: 'Teknisi keluar area tugas', severity: 'warning', ts: T0 + 1
});
const cashierList = adminNotify.listNotifications(0, 50, 'cashier');
ok(cashierList.length === 1 && cashierList[0].type === 'payment',
  'kasir hanya menerima notifikasi pembayaran, bukan geofence');
const adminList = adminNotify.listNotifications(0, 50, 'admin');
ok(adminList.some(e => e.type === 'tech_out_of_task_area') &&
   adminList.some(e => e.type === 'payment'),
  'admin menerima peringatan geofence dan pembayaran');
ok(adminNotify.listNotificationHistory(50, 'cashier')
     .every(e => e.type === 'payment'),
  'riwayat notifikasi kasir juga hanya pembayaran');

console.log(`\n${n} pemeriksaan lulus.`);
