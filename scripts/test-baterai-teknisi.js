'use strict';
/**
 * Regresi peringatan baterai HP teknisi rendah.
 * Database sementara sungguhan: <=20% sekali, <=10% kritis + pengingat
 * 60 menit, histeresis 21-29%, pulih saat cas/>=30%, GPS basi / belum
 * absen / tidak tracking / baterai tak terbaca diam, kasir tidak menerima.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const battery = require('../services/techBatteryService');
const locations = require('../services/techLocationService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) {
  assert(cond, msg);
  n++;
  console.log('ok -', msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-baterai-teknisi-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => '2026-12-21 07:00:00');
db.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, name TEXT, username TEXT, phone TEXT,
    area TEXT, is_active INTEGER DEFAULT 1
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    status TEXT DEFAULT 'checked_in'
  );
  INSERT INTO technicians VALUES
    (1, 'Jajang', 'jajang', '', 'Mendem', 1),
    (2, 'Belum Absen', 'belum', '', 'Mendem', 1),
    (3, 'Nonaktif', 'nonaktif', '', 'Mendem', 0);
  INSERT INTO attendance (employee_type, employee_id, employee_name, check_in_time, status)
    VALUES ('technician', 1, 'Jajang', '2026-12-21 07:00:00', 'checked_in'),
           ('technician', 3, 'Nonaktif', '2026-12-21 07:00:00', 'checked_in');
`);

const locSvc = locations._withDb(db);
const svc = battery._withDb(db);
const events = [];
const emit = ev => { events.push(ev); return true; };
const T0 = Date.parse('2026-12-21T00:00:00Z');
const MIN = 60 * 1000;
const low = () => events.filter(e => e.type === 'tech_battery_low');
const recovered = () => events.filter(e => e.type === 'tech_battery_recovered');

function send(techId, percent, charging, atMs) {
  return locSvc.record(techId, {
    lat: -7.7, lng: 108.5, accuracyM: 10,
    batteryPercent: percent, batteryCharging: charging, recordedAtMs: atMs
  }, atMs);
}

// Baterai sehat: diam, status charging/normal terbaca benar.
let r = send(1, 80, false, T0);
ok(r.location.battery_percent === 80 && r.location.battery_charging === false &&
   r.location.battery_level === 'normal', 'baterai 80% tersimpan, level normal');
svc.evaluateAll(T0, emit);
ok(events.length === 0, 'baterai sehat tidak diperingatkan');

// Turun ke 20%: peringatan sekali, scan ulang tidak spam.
r = send(1, 20, false, T0 + MIN);
ok(r.location.battery_level === 'low', 'baterai 20% level rendah');
svc.evaluateAll(T0 + MIN, emit);
ok(low().length === 1 && low()[0].severity === 'warning' &&
   /Jajang/.test(low()[0].title) && /20%/.test(low()[0].title),
  'baterai 20%: peringatan admin sekali menyebut nama + persen');
send(1, 18, false, T0 + 2 * MIN);
svc.evaluateAll(T0 + 2 * MIN, emit);
ok(low().length === 1, 'masih rendah: tidak spam tiap titik GPS');

// Naik 25% tanpa cas: histeresis, belum pulih, turun lagi tidak bunyi ulang.
send(1, 25, false, T0 + 3 * MIN);
svc.evaluateAll(T0 + 3 * MIN, emit);
send(1, 19, false, T0 + 4 * MIN);
svc.evaluateAll(T0 + 4 * MIN, emit);
ok(low().length === 1 && recovered().length === 0,
  'naik 25% tanpa cas: histeresis anti kedip, belum diklaim pulih');

// Turun 10%: kritis sekali (suara keras), pengingat hanya sesudah 60 menit.
r = send(1, 10, false, T0 + 5 * MIN);
ok(r.location.battery_level === 'critical', 'baterai 10% level kritis');
svc.evaluateAll(T0 + 5 * MIN, emit);
ok(low().length === 2 && low()[1].severity === 'critical',
  'baterai 10%: eskalasi kritis sekali');
send(1, 8, false, T0 + 35 * MIN);
svc.evaluateAll(T0 + 35 * MIN, emit);
ok(low().length === 2, 'kritis 30 menit: belum diingatkan lagi');
send(1, 7, false, T0 + 66 * MIN);
svc.evaluateAll(T0 + 66 * MIN, emit);
ok(low().length === 3 && low()[2].severity === 'critical',
  'masih kritis sesudah 60 menit: pengingat kritis sekali lagi');

// Mulai mengisi daya: pulih sekali, sesudah itu diam.
r = send(1, 9, true, T0 + 67 * MIN);
ok(r.location.battery_charging === true && r.location.battery_level === 'charging',
  'status mengisi daya tersimpan');
svc.evaluateAll(T0 + 67 * MIN, emit);
ok(recovered().length === 1 && /mengisi daya/.test(recovered()[0].body),
  'mulai cas: kabar pulih sekali');
send(1, 15, true, T0 + 68 * MIN);
svc.evaluateAll(T0 + 68 * MIN, emit);
ok(low().length === 3 && recovered().length === 1,
  'sedang cas walau persen rendah: tidak diperingatkan lagi');

// Lepas cas di 15%: episode baru, peringatan lagi. Naik >=30%: pulih.
send(1, 15, false, T0 + 69 * MIN);
svc.evaluateAll(T0 + 69 * MIN, emit);
ok(low().length === 4 && low()[3].severity === 'warning',
  'lepas cas masih 15%: peringatan episode baru');
send(1, 35, false, T0 + 70 * MIN);
svc.evaluateAll(T0 + 70 * MIN, emit);
ok(recovered().length === 2, 'baterai >=30%: kabar pulih sekali');

// GPS basi: baterai rendah lama tidak diperingatkan.
send(1, 5, false, T0 + 71 * MIN);
const beforeStale = events.length;
svc.evaluateAll(T0 + 71 * MIN + 6 * MIN, emit);
ok(events.length === beforeStale, 'GPS basi >5 menit: tidak ada peringatan palsu');

// Belum absen masuk + teknisi nonaktif: diam walau baterai kritis segar.
send(2, 5, false, T0 + 80 * MIN);
// Teknisi nonaktif: titiknya ditolak layanan GPS; sisipkan langsung untuk
// membuktikan scanner baterai pun melewatinya.
db.prepare(`INSERT INTO tech_live_locations
  (technician_id, lat, lng, battery_percent, battery_charging, is_tracking,
   recorded_at_ms, received_at_ms) VALUES (3, -7.7, 108.5, 5, 0, 1, ?, ?)`)
  .run(T0 + 80 * MIN, T0 + 80 * MIN);
svc.evaluateAll(T0 + 80 * MIN, emit);
ok(!events.some(e => e.payload && [2, 3].includes(e.payload.technicianId)),
  'belum absen masuk / nonaktif: tidak diperingatkan');

// Baterai tidak terbaca: diam, tidak mengarang.
send(1, null, null, T0 + 81 * MIN);
const beforeNull = events.length;
svc.evaluateAll(T0 + 81 * MIN, emit);
ok(events.length === beforeNull, 'baterai tidak terbaca: diam');

// Permukaan: scanner admin, endpoint GPS, APK teknisi/admin, web admin.
const adminNotify = read('services/adminNotifyService.js');
ok(adminNotify.includes('techBattery.evaluateAll'),
  'scanner notifikasi admin mengevaluasi baterai teknisi');
ok(!require('../utils/notificationMatrix').roleCanSee('cashier', 'tech_battery_low', {}),
  'kasir tidak melihat notifikasi baterai teknisi');
const api = read('routes/customerAPI.js');
ok(api.includes('techBattery.evaluateTechnician') && api.includes('geofence, battery'),
  'endpoint GPS mengevaluasi baterai dan mengembalikan statusnya');
const kt = read('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
ok(kt.includes('batteryCharging') && kt.includes('isCharging') &&
   kt.includes('handleBattery') && kt.includes('Baterai HP kritis'),
  'APK teknisi mengirim status cas + peringatan lokal rendah/kritis');
ok(kt.includes('percent >= 30') && kt.includes('percent <= 10') && kt.includes('percent <= 20'),
  'ambang APK sama dengan server: 20 / 10 / pulih 30');
const adminKt = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminTechniciansFragment.kt');
ok(adminKt.includes('KRITIS') && adminKt.includes('mengisi daya'),
  'APK admin menampilkan label baterai kritis/rendah/mengisi daya');
const web = read('views/admin/technicians.ejs');
ok(web.includes('KRITIS') && web.includes('mengisi daya'),
  'web admin menampilkan label baterai kritis/rendah/mengisi daya');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'services/techBatteryService.js'") &&
   updater.includes("'scripts/test-baterai-teknisi.js'"),
  'service + tes baterai terdaftar permanen di updater');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan baterai teknisi lulus.`);
