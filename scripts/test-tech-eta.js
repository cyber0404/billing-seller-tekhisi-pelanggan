'use strict';
/** Regresi estimasi waktu tiba teknisi ke pelanggan. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const locations = require('../services/techLocationService');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-tech-eta-'));
const db = new Database(path.join(dir, 'test.db'));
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
    started_trip_at DATETIME, arrived_at DATETIME, work_started_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL())
  );
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    check_in_time DATETIME, status TEXT
  );
  INSERT INTO technicians VALUES (1, 'jajang', 'Jajang', '0811', 'Mendem', 1);
  INSERT INTO customers VALUES
    (1, 'Pelanggan Dekat', '0833', 'RT 015', 'Mendem', '-7.700900', '108.500000'),
    (2, 'Pelanggan Jauh', '0844', 'RT 016', 'Mendem', '-7.720000', '108.500000'),
    (3, 'Tanpa GPS', '0866', 'RT 015', 'Mendem', '', '');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, started_trip_at) VALUES
    (10, 2, 1, 'Perbaikan jauh', 'in_progress', '2026-12-21 06:55:00'),
    (11, 1, 1, 'Perbaikan dekat', 'in_progress', '2026-12-21 06:58:00'),
    (12, 3, 1, 'Tanpa koordinat', 'in_progress', '2026-12-21 06:55:00'),
    (13, 1, 1, 'Belum berangkat', 'in_progress', NULL),
    (14, 1, NULL, 'Belum ditugaskan', 'open', NULL);
  INSERT INTO tickets (id, customer_id, technician_id, subject, status, started_trip_at, arrived_at)
    VALUES (15, 1, 1, 'Sudah tiba', 'in_progress', '2026-12-21 06:50:00', '2026-12-21 06:59:00');
  INSERT INTO attendance VALUES (1, 'technician', 1, '2026-12-21 06:30:00', 'checked_in');
`);
const svc = locations._withDb(db);
svc.ensureSchema();
const now = Date.parse('2026-12-21T00:00:00Z');
svc.record(1, {
  lat: -7.700000, lng: 108.500000, accuracyM: 8, speedMps: 0,
  recordedAtMs: now
}, now);

const far = svc.etaForTicket(10, now);
ok(far.state === 'en_route' && far.eta_minutes >= 4 && far.eta_minutes <= 8,
  `ETA jauh masuk akal (${far.eta_text})`);
ok(far.eta_min_minutes <= far.eta_minutes && far.eta_max_minutes >= far.eta_minutes,
  'ETA selalu punya rentang min-maks');
ok(far.road_distance_m > far.distance_m && far.arrival_at,
  'jarak jalan perkiraan lebih besar dari garis lurus dan jam tiba ada');
ok(!('lat' in far) && !('lng' in far),
  'ETA pelanggan tidak membocorkan koordinat teknisi');

const near = svc.etaForTicket(11, now);
ok(near.state === 'en_route' && near.eta_minutes <= 3, 'ETA dekat kecil');
ok(svc.etaForTicket(12, now).state === 'no_customer_gps',
  'pelanggan tanpa GPS: ETA jujur belum bisa dihitung');
ok(svc.etaForTicket(13, now).state === 'not_departed',
  'belum berangkat: tidak ada janji ETA');
ok(svc.etaForTicket(14, now).state === 'unassigned',
  'belum ditugaskan: tidak ada ETA');
const arrived = svc.etaForTicket(15, now);
ok(arrived.state === 'arrived' && arrived.eta_minutes === 0, 'sudah tiba: ETA nol');

const stale = svc.etaForTicket(10, now + 6 * 60 * 1000);
ok(stale.state === 'gps_stale' && stale.eta_minutes === null,
  'GPS basi >5 menit: ETA tidak dikarang');

const byCustomer = svc.etaForCustomerTickets(2, now);
ok(byCustomer[10] && byCustomer[10].state === 'en_route',
  'ETA per pelanggan hanya tiket miliknya');
ok(!svc.etaForCustomerTickets(1, now)[10], 'tiket pelanggan lain tidak ikut');

const route = svc.routeFor(1, now);
ok(route.route.length >= 2 && route.route[0].eta_text,
  'rute teknisi membawa ETA per tugas');
ok(route.route[1].cumulative_travel_minutes >= route.route[0].cumulative_travel_minutes,
  'ETA perjalanan kumulatif mengikuti urutan rute');

const nearest = svc.nearestTechniciansForTicket(10, now);
ok(nearest.technicians[0].eta_if_depart_now_minutes > 0,
  'teknisi terdekat punya perkiraan bila berangkat sekarang');

const api = read('routes/customerAPI.js');
ok(api.includes('etaForCustomerTickets') && api.includes('eta: etaByTicket'),
  'API tiket pelanggan mengirim ETA');
const portal = read('routes/customerPortal.js');
ok(portal.includes('withTicketEta'), 'portal pelanggan menempel ETA');
const dash = read('views/dashboard.ejs');
ok(dash.includes('Perkiraan tiba'), 'dashboard pelanggan menampilkan perkiraan tiba');
const apkCust = read('android-app/app/src/main/java/net/gobes/billing/ui/tickets/TicketsFragment.kt');
ok(apkCust.includes('Perkiraan tiba'), 'APK pelanggan menampilkan perkiraan tiba');
const apkTech = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
ok(apkTech.includes('eta_text') && apkTech.includes('cumulative_travel_minutes'),
  'APK teknisi menampilkan ETA rute + kumulatif');
const wa = read('services/whatsappBot.mjs');
ok(wa.includes('etaForCustomerTickets') && wa.includes('Perkiraan tiba'),
  'WhatsApp jadwalteknisi menyebut perkiraan tiba');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'scripts/test-tech-eta.js'"), 'tes ETA terdaftar permanen updater');

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} pemeriksaan ETA teknisi lulus.`);
