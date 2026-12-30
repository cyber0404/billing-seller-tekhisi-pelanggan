'use strict';
/**
 * Regresi deteksi GPS palsu teknisi.
 * Database sementara sungguhan: mock location dikarantina, lompatan
 * mustahil dikarantina, akurasi buruk tidak salah tuduh, anti-spam
 * episode, kabar pulih sekali, posisi tepercaya tidak tertimpa.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const locations = require('../services/techLocationService');
const integrity = require('../services/techGpsIntegrityService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-gps-palsu-'));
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
    (2, 'dedi', 'Dedi', '0822', 'Mendem', 1);
  INSERT INTO attendance VALUES
    (1, 'technician', 1, '2026-12-21 06:30:00', NULL, 'checked_in'),
    (2, 'technician', 2, '2026-12-21 06:30:00', NULL, 'checked_in');
`);
const svc = locations._withDb(db);
svc.ensureSchema();
const T0 = Date.parse('2026-12-21T00:00:00Z');
const MIN = 60 * 1000;

// 1) Titik asli pertama diterima.
let r = svc.record(1, {
  lat: -7.700000, lng: 108.500000, accuracyM: 8, provider: 'gps',
  isMock: false, recordedAtMs: T0
}, T0);
ok(r.accepted && !r.quarantined && r.integrity.status === 'trusted',
  'titik GPS asli diterima sebagai tepercaya');

// 2) Mock location: dikarantina, posisi live tidak berubah, admin bunyi.
r = svc.record(1, {
  lat: -6.200000, lng: 106.800000, accuracyM: 5, provider: 'gps',
  isMock: true, recordedAtMs: T0 + MIN
}, T0 + MIN);
ok(!r.accepted && r.quarantined && r.integrity.status === 'mock' &&
   r.integrity.level === 2 && r.location.lat === -7.7,
  'mock location dikarantina, posisi tepercaya terakhir tidak tertimpa');
ok(r.integrity.notify && r.integrity.notify.type === 'tech_gps_fake' &&
   r.integrity.notify.severity === 'critical' &&
   r.integrity.notify.body.includes('Jajang') &&
   r.integrity.notify.body.includes('dikarantina'),
  'admin diperingatkan kritis sekali saat GPS palsu terdeteksi');
ok(svc.history(1).every(h => h.lat === -7.7),
  'titik palsu tidak masuk riwayat rute');

// 3) Mock berlanjut: tetap karantina, tidak spam notifikasi.
r = svc.record(1, {
  lat: -6.200100, lng: 106.800100, accuracyM: 5, provider: 'gps',
  isMock: true, recordedAtMs: T0 + 2 * MIN
}, T0 + 2 * MIN);
ok(r.quarantined && !r.integrity.notify && r.integrity.state.suspect_count === 2,
  'mock berlanjut dikarantina tanpa spam notifikasi');
const liveFake = svc.listLive(T0 + 2 * MIN).find(t => t.technician_id === 1);
ok(liveFake.gps_integrity.active && liveFake.gps_integrity.status === 'mock' &&
   liveFake.location.lat === -7.7,
  'panel admin melihat status GPS palsu + posisi tepercaya terakhir');

// 4) Titik asli kembali: anti-flapping wajib 2 titik asli berbeda
// sebelum episode tertutup dan kabar pulih terkirim sekali.
r = svc.record(1, {
  lat: -7.700100, lng: 108.500000, accuracyM: 9, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 3 * MIN
}, T0 + 3 * MIN);
ok(r.accepted && !r.integrity.notify && r.integrity.state.recovering,
  'titik asli pertama diterima, episode menunggu konfirmasi pulih');
r = svc.record(1, {
  lat: -7.700200, lng: 108.500000, accuracyM: 9, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 4 * MIN
}, T0 + 4 * MIN);
ok(r.accepted && r.integrity.notify &&
   r.integrity.notify.type === 'tech_gps_fake_recovered',
  'titik asli kedua: pulih dan kabar pulih sekali');
r = svc.record(1, {
  lat: -7.700250, lng: 108.500000, accuracyM: 9, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 4 * MIN + 30000
}, T0 + 4 * MIN + 30000);
ok(r.accepted && !r.integrity.notify, 'tetap asli: kabar pulih tidak dobel');

// 5) Lompatan mustahil tanpa flag mock (aplikasi spoof canggih).
r = svc.record(1, {
  lat: -7.200000, lng: 108.500000, accuracyM: 6, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 5 * MIN
}, T0 + 5 * MIN);
ok(r.quarantined && r.integrity.status === 'suspect' &&
   r.integrity.implied_speed_kmh > 400 && r.location.lat === -7.70025,
  'lompatan ±55 km dalam 1 menit dikarantina walau flag mock mati');
r = svc.record(1, {
  lat: -7.700300, lng: 108.500000, accuracyM: 9, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 6 * MIN
}, T0 + 6 * MIN);
ok(r.accepted && !r.integrity.notify && r.integrity.state.recovering,
  'kembali masuk akal: menunggu titik asli konfirmasi');
r = svc.record(1, {
  lat: -7.700350, lng: 108.500000, accuracyM: 9, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 7 * MIN
}, T0 + 7 * MIN);
// Episode ini mulai <30 menit sesudah alarm sebelumnya: alarmnya
// tertahan cooldown anti-flapping, jadi pulihnya diam-diam tetapi
// status tetap tertutup oleh titik asli kedua.
ok(r.accepted && !r.integrity.notify && !r.integrity.state.active,
  'titik asli kedua memulihkan status, kabar pulih diam-diam dalam cooldown');

// 6) Perjalanan masuk akal tidak dituduh: 3 km dalam 10 menit.
svc.record(2, {
  lat: -7.700000, lng: 108.500000, accuracyM: 10, provider: 'gps',
  isMock: false, recordedAtMs: T0
}, T0);
r = svc.record(2, {
  lat: -7.673000, lng: 108.500000, accuracyM: 12, provider: 'gps',
  isMock: false, recordedAtMs: T0 + 10 * MIN
}, T0 + 10 * MIN);
ok(r.accepted && !r.quarantined, 'perjalanan motor masuk akal tidak dituduh palsu');

// 7) Akurasi sangat buruk: lompatan tidak dipakai menuduh.
r = svc.record(2, {
  lat: -7.200000, lng: 108.500000, accuracyM: 2000, provider: 'network',
  isMock: false, recordedAtMs: T0 + 11 * MIN
}, T0 + 11 * MIN);
ok(r.accepted && !r.quarantined,
  'titik akurasi 2 km tidak dituduh dari lompatan saja');

// 8) Provider mock + sinyal lemah tunggal tidak menuduh.
const weak = integrity._assessPoint(null, {
  lat: -7.7, lng: 108.5, accuracy_m: 0.1, provider: 'gps',
  is_mock: false, speed_mps: 5, satellites: 9, recorded_at_ms: T0
});
ok(!weak.quarantined && weak.weak_reasons.length === 1,
  'satu sinyal lemah saja tidak menuduh teknisi');
const providerMock = integrity._assessPoint(null, {
  lat: -7.7, lng: 108.5, accuracy_m: 5, provider: 'mock',
  is_mock: null, speed_mps: 0, recorded_at_ms: T0
});
ok(providerMock.quarantined && providerMock.status === 'mock',
  'provider bernama mock terdeteksi GPS palsu');

// 9) Pengingat scanner maks tiap 30 menit selama titik segar.
svc.record(1, {
  lat: -6.2, lng: 106.8, accuracyM: 5, provider: 'gps',
  isMock: true, recordedAtMs: T0 + 10 * MIN
}, T0 + 10 * MIN);
const events = [];
const emit = ev => { events.push(ev); return true; };
integrity._withDb(db).evaluateAll(T0 + 20 * MIN, emit);
ok(events.length === 0, 'scanner tidak mengingatkan sebelum 30 menit');
r = svc.record(1, {
  lat: -6.2, lng: 106.8, accuracyM: 5, provider: 'gps',
  isMock: true, recordedAtMs: T0 + 39 * MIN
}, T0 + 39 * MIN);
ok(r.integrity.notify?.type === 'tech_gps_fake',
  'episode tertahan cooldown dikabari sesudah cooldown lewat');
svc.record(1, {
  lat: -6.2, lng: 106.8, accuracyM: 5, provider: 'gps',
  isMock: true, recordedAtMs: T0 + 68 * MIN
}, T0 + 68 * MIN);
integrity._withDb(db).evaluateAll(T0 + 70 * MIN, emit);
ok(events.length === 1 && events[0].payload.reminder === true,
  'masih GPS palsu sesudah 30 menit: pengingat scanner sekali');

// 10) Permukaan terhubung: API, scanner, APK teknisi/admin, web, updater.
const api = read('routes/customerAPI.js');
ok(api.includes('result.quarantined') && api.includes('tech_gps_fake') === false &&
   api.includes('result.integrity?.notify'),
  'endpoint titik mengarantina GPS palsu dan memperingatkan admin');
ok(read('utils/attendanceRules.js')
    .includes('GPS palsu (mock location) terdeteksi'),
  'absen masuk dan pulang menolak mock location (aturan bersama)');
const adminNotify = read('services/adminNotifyService.js');
ok(adminNotify.includes('techGpsIntegrity.evaluateAll'),
  'scanner notifikasi admin mengingatkan GPS palsu berkala');
const kt = read('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
ok(kt.includes('location.isMock') && kt.includes('isFromMockProvider') &&
   kt.includes('put("isMock"') && kt.includes('handleGpsIntegrity') &&
   kt.includes('GPS palsu terdeteksi'),
  'APK teknisi mengirim flag mock dan diperingatkan berbunyi');
const attendanceKt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt');
ok(attendanceKt.includes('GpsGuard.isMock') &&
   attendanceKt.includes('bukan mock'),
  'APK absensi menolak titik mock lewat GpsGuard');
const web = read('views/admin/technicians.ejs');
ok(web.includes('gps_integrity') && web.includes('GPS PALSU terdeteksi'),
  'web admin menampilkan peringatan GPS palsu');
const adminApk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminTechniciansFragment.kt');
ok(adminApk.includes('gps_integrity') && adminApk.includes('GPS PALSU terdeteksi'),
  'APK admin menampilkan peringatan GPS palsu');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/techGpsIntegrityService.js'") &&
   updater.includes("'scripts/test-gps-palsu-teknisi.js'"),
  'service + tes GPS palsu terdaftar permanen di updater');
ok(!/alijaya/i.test(read('services/techGpsIntegrityService.js')),
  'bau nama upstream di service baru: nol');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan lulus.`);
