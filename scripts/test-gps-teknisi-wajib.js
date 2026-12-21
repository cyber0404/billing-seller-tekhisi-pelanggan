'use strict';
/**
 * Regresi GPS teknisi wajib menyala selama absen masuk.
 * Database sementara sungguhan: tenggang 5 menit, peringatan sekali,
 * kritis >15 menit + pengingat 30 menit, pulih sekali, belum absen /
 * sudah pulang diam, titik belum pernah masuk, pelacakan berhenti.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const gpsAlert = require('../services/techGpsAlertService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-gps-wajib-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    status TEXT DEFAULT 'checked_in'
  );
  CREATE TABLE tech_live_locations (
    technician_id INTEGER PRIMARY KEY, lat REAL, lng REAL,
    is_tracking INTEGER DEFAULT 1, received_at_ms INTEGER
  );
  INSERT INTO technicians VALUES
    (1, 'Jajang', 1), (2, 'Belum Absen', 1), (3, 'Sudah Pulang', 1),
    (4, 'Tanpa Titik', 1), (5, 'Nonaktif', 0);
  INSERT INTO attendance (employee_type, employee_id, employee_name, check_in_time, status)
    VALUES ('technician', 1, 'Jajang', '2026-12-21 07:00:00', 'checked_in'),
           ('technician', 3, 'Sudah Pulang', '2026-12-21 07:00:00', 'checked_out'),
           ('technician', 4, 'Tanpa Titik', '2026-12-21 07:00:00', 'checked_in'),
           ('technician', 5, 'Nonaktif', '2026-12-21 07:00:00', 'checked_in');
`);

const svc = gpsAlert._withDb(db);
const events = [];
const emit = ev => { events.push(ev); return true; };
const T0 = Date.parse('2026-12-21T00:00:00Z'); // 07.00 WIB
const MIN = 60 * 1000;
const off = () => events.filter(e => e.type === 'tech_gps_off');
const back = () => events.filter(e => e.type === 'tech_gps_recovered');
function setGps(techId, atMs, tracking = 1) {
  db.prepare(`
    INSERT INTO tech_live_locations (technician_id, lat, lng, is_tracking, received_at_ms)
    VALUES (?, -7.7, 108.5, ?, ?)
    ON CONFLICT(technician_id) DO UPDATE SET
      is_tracking=excluded.is_tracking, received_at_ms=excluded.received_at_ms
  `).run(techId, tracking, atMs);
}

// 1) Titik segar: online, diam.
setGps(1, T0);
let s = svc.evaluateTechnician(1, T0 + MIN, emit);
ok(s.phase === 'online' && events.length === 0, 'GPS segar: online, tidak ada peringatan');

// 2) Berhenti terkirim <5 menit: masa tenggang anti kedip.
s = svc.evaluateTechnician(1, T0 + 4 * MIN, emit);
ok(s.phase === 'grace' && off().length === 0, 'tanpa titik 4 menit: tenggang, belum bunyi');

// 3) >5 menit: peringatan sekali, scan ulang tidak spam.
s = svc.evaluateTechnician(1, T0 + 6 * MIN, emit);
ok(s.phase === 'warning' && off().length === 1 && off()[0].severity === 'warning' &&
   off()[0].body.includes('Jajang') && off()[0].body.includes('wajib menyala'),
  '>5 menit tanpa titik: peringatan GPS wajib menyala sekali');
svc.evaluateTechnician(1, T0 + 10 * MIN, emit);
ok(off().length === 1, 'masih mati 10 menit: tidak spam');

// 4) >15 menit: kritis sekali, pengingat maks tiap 30 menit.
s = svc.evaluateTechnician(1, T0 + 16 * MIN, emit);
ok(s.phase === 'critical' && off().length === 2 && off()[1].severity === 'critical',
  '>15 menit: kritis (suara keras) sekali');
svc.evaluateTechnician(1, T0 + 30 * MIN, emit);
ok(off().length === 2, 'kritis belum 30 menit: tidak spam');
s = svc.evaluateTechnician(1, T0 + 47 * MIN, emit);
ok(off().length === 3 && off()[2].payload.reminder === true,
  'masih mati sesudah 30 menit: pengingat kritis sekali');

// 5) Titik segar kembali: kabar pulih sekali, lalu diam.
setGps(1, T0 + 50 * MIN);
s = svc.evaluateTechnician(1, T0 + 50 * MIN, emit);
ok(s.phase === 'online' && back().length === 1, 'GPS menyala lagi: kabar pulih sekali');
setGps(1, T0 + 51 * MIN);
svc.evaluateTechnician(1, T0 + 51 * MIN, emit);
ok(back().length === 1 && off().length === 3, 'tetap online: kabar pulih tidak dobel');

// 6) Kedip <5 menit lalu pulih: diam dua arah.
setGps(1, T0 + 52 * MIN);
svc.evaluateTechnician(1, T0 + 55 * MIN, emit);
setGps(1, T0 + 56 * MIN);
svc.evaluateTechnician(1, T0 + 56 * MIN, emit);
ok(off().length === 3 && back().length === 1, 'kedip <5 menit: tidak bunyi dua arah');

// 7) Pelacakan berhenti (logout/aplikasi tertutup) saat masih absen masuk.
setGps(1, T0 + 60 * MIN, 0);
s = svc.evaluateTechnician(1, T0 + 66 * MIN, emit);
ok(s.phase === 'warning' && s.reason === 'tracking_stopped' && off().length === 4,
  'pelacakan berhenti saat bertugas: diperingatkan');
setGps(1, T0 + 67 * MIN, 1);
svc.evaluateTechnician(1, T0 + 67 * MIN, emit);
ok(back().length === 2, 'pelacakan jalan lagi: kabar pulih');

// 8) Belum pernah ada titik sejak absen masuk: tenggang dari jam absen.
s = svc.evaluateTechnician(4, T0 + 4 * MIN, emit);
ok(s.phase === 'grace' && s.reason === 'never_sent', 'belum ada titik 4 menit sesudah absen: tenggang');
s = svc.evaluateTechnician(4, T0 + 6 * MIN, emit);
ok(s.phase === 'warning' && off().some(e => e.body.includes('Tanpa Titik')),
  'belum ada titik >5 menit sesudah absen: diperingatkan');

// 9) Belum absen / sudah pulang / nonaktif: diam, keadaan dibersihkan.
setGps(4, T0 + 59 * MIN);
svc.evaluateTechnician(4, T0 + 59 * MIN, emit); // pulih, keadaan bersih
const before = events.length;
ok(svc.evaluateTechnician(2, T0 + 60 * MIN, emit).phase === 'not_on_duty',
  'belum absen masuk: tidak diperingatkan');
ok(svc.evaluateTechnician(3, T0 + 60 * MIN, emit).phase === 'not_on_duty',
  'sudah absen pulang: tidak diperingatkan');
const all = svc.evaluateAll(T0 + 60 * MIN, emit);
ok(!all.some(r => [2, 3, 5].includes(r.technician_id)) && events.length === before,
  'evaluateAll hanya teknisi aktif yang sedang bertugas');

// 10) Permukaan terhubung: scanner admin, endpoint titik, APK, updater.
const adminNotify = read('services/adminNotifyService.js');
ok(adminNotify.includes('techGpsAlert.evaluateAll') &&
   adminNotify.includes('GPS teknisi WAJIB menyala'),
  'scanner notifikasi admin mengevaluasi GPS mati tiap menit');
const api = read('routes/customerAPI.js');
ok(api.includes('techGpsAlert.evaluateTechnician'),
  'titik GPS segar memicu kabar pulih ke admin');
const kt = read('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
ok(kt.includes('checkGpsMandatory') && kt.includes('onProviderDisabled') &&
   kt.includes('ACTION_LOCATION_SOURCE_SETTINGS') &&
   kt.includes('GPS wajib menyala'),
  'APK memperingatkan teknisi berbunyi dan membuka pengaturan lokasi');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/techGpsAlertService.js'") &&
   updater.includes("'scripts/test-gps-teknisi-wajib.js'"),
  'service + tes GPS wajib terdaftar permanen di updater');
ok(!/alijaya/i.test(read('services/techGpsAlertService.js')),
  'bau nama upstream di service baru: nol');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan lulus.`);
