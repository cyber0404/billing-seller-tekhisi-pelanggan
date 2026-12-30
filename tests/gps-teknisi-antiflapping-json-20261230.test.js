'use strict';
/* GPS teknisi anti-flapping + JSON mentah (Imam 30 Des 2026).
   Akar 1: episode palsu/mencurigakan tertutup 1 titik asli, jadi
   bergantian palsu/asli = rentetan alarm + kabar pulih + suara.
   Akar 2: deep link notifikasi monitoring_teknisi menunjuk endpoint
   JSON live-locations, klik notifikasi web mendarat di JSON mentah
   berisi nomor/alamat/null berlebih.
   Jalankan: NODE_PATH=<node_modules> node --test tests/gps-teknisi-antiflapping-json-20261230.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const ejs = require('ejs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const locations = require('../services/techLocationService');
const integrity = require('../services/techGpsIntegrityService');
const matrix = require('../utils/notificationMatrix');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-gps-flap-'));
const db = new Database(path.join(dir, 'test.db'));
db.pragma('foreign_keys = ON');
db.function('NOW_LOCAL', () => '2026-12-30 15:00:00');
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
    (1, 'satu', 'Teknisi Satu', '080000000001', 'Mendem', 1),
    (2, 'dua', 'Teknisi Dua', '080000000002', 'Mendem', 1);
  INSERT INTO customers VALUES
    (1, 'Pelanggan Dekat', '080000000003', 'Alamat Contoh', 'Mendem', '-7.700900', '108.500000');
  INSERT INTO tickets (id, customer_id, technician_id, subject, status)
    VALUES (10, 1, 1, 'Perbaikan dekat', 'in_progress');
  INSERT INTO attendance VALUES
    (1, 'technician', 1, '2026-12-30 07:00:00', NULL, 'checked_in'),
    (2, 'technician', 2, '2026-12-30 07:00:00', NULL, 'checked_in');
`);
const svc = locations._withDb(db);
svc.ensureSchema();
const T0 = Date.parse('2026-12-30T08:00:00Z');
const MIN = 60 * 1000;
const asli = (lat, t) => ({
  lat, lng: 108.5, accuracyM: 9, provider: 'gps',
  isMock: false, recordedAtMs: t
});
const mock = (t) => ({
  lat: -6.2, lng: 106.8, accuracyM: 5, provider: 'gps',
  isMock: true, recordedAtMs: t
});

test('mock: alarm sekali, pulih wajib 2 titik asli berbeda, kabar pulih sekali', () => {
  let r = svc.record(1, asli(-7.7, T0), T0);
  assert.equal(r.accepted, true);
  r = svc.record(1, mock(T0 + MIN), T0 + MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake');
  assert.equal(r.location.lat, -7.7, 'posisi tepercaya tidak tertimpa mock');
  // Titik asli pertama: diterima sebagai posisi live, episode belum
  // tertutup, belum ada kabar pulih.
  r = svc.record(1, asli(-7.7001, T0 + 2 * MIN), T0 + 2 * MIN);
  assert.equal(r.accepted, true);
  assert.equal(r.integrity.notify, null);
  assert.equal(r.integrity.state.active, true);
  assert.equal(r.integrity.state.recovering, true);
  // Heartbeat titik yang sama tidak mengonfirmasi pulih.
  r = svc.record(1, asli(-7.7001, T0 + 2 * MIN), T0 + 2 * MIN + 30000);
  assert.equal(r.integrity.notify, null);
  assert.equal(r.integrity.state.active, true);
  // Titik asli berbeda kedua: pulih + kabar sekali.
  r = svc.record(1, asli(-7.7002, T0 + 3 * MIN), T0 + 3 * MIN);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake_recovered');
  assert.equal(r.integrity.state.active, false);
  r = svc.record(1, asli(-7.7003, T0 + 4 * MIN), T0 + 4 * MIN);
  assert.equal(r.integrity.notify, null, 'kabar pulih tidak dobel');
});

test('flapping mock/asli bergantian tidak jadi rentetan notifikasi', () => {
  const types = [];
  let t = T0 + 40 * MIN; // sesudah cooldown alarm pertama
  for (let i = 0; i < 4; i++) {
    let r = svc.record(1, mock(t), t); t += MIN;
    if (r.integrity.notify) types.push(r.integrity.notify.type);
    r = svc.record(1, asli(-7.7003, t), t); t += MIN;
    if (r.integrity.notify) types.push(r.integrity.notify.type);
  }
  // Episode tidak pernah tertutup oleh 1 titik asli di antaranya:
  // cukup 1 alarm untuk seluruh rentetan.
  assert.deepEqual(types, ['tech_gps_fake']);
  // Titik asli terakhir di loop adalah konfirmasi pertama; satu titik
  // asli berbeda lagi menutup episode dengan tepat 1 kabar pulih.
  let r = svc.record(1, asli(-7.7004, t), t); t += MIN;
  assert.equal(r.integrity.notify.type, 'tech_gps_fake_recovered');
  r = svc.record(1, asli(-7.7005, t), t);
  assert.equal(r.integrity.notify, null);
});

test('lompatan level 1 sekali (glitch) dikarantina diam-diam, pulih diam-diam', () => {
  svc.record(2, asli(-7.7, T0), T0);
  // ±30 km dalam 5 menit = ±360 km/jam -> level 1 mencurigakan.
  let r = svc.record(2, asli(-7.43, T0 + 5 * MIN), T0 + 5 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.level, 1);
  assert.equal(r.integrity.notify, null, 'glitch tunggal tidak membunyikan alarm');
  assert.equal(r.location.lat, -7.7, 'titik glitch tidak menimpa posisi');
  r = svc.record(2, asli(-7.7001, T0 + 6 * MIN), T0 + 6 * MIN);
  assert.equal(r.integrity.notify, null);
  r = svc.record(2, asli(-7.7002, T0 + 7 * MIN), T0 + 7 * MIN);
  assert.equal(r.integrity.notify, null, 'episode tak terkabari pulih tanpa kabar');
  assert.equal(r.integrity.state.active, false);
});

test('lompatan level 1 berlanjut terkonfirmasi: alarm pada titik kedua', () => {
  let r = svc.record(2, asli(-7.43, T0 + 12 * MIN), T0 + 12 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.notify, null);
  r = svc.record(2, asli(-7.431, T0 + 13 * MIN), T0 + 13 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake');
  assert.equal(r.integrity.notify.severity, 'warning');
  // Scanner tidak mengingatkan sebelum 30 menit / saat mulai pulih.
  const events = [];
  integrity._withDb(db).evaluateAll(T0 + 20 * MIN, (ev) => { events.push(ev); return true; });
  assert.equal(events.length, 0);
  svc.record(2, asli(-7.7002, T0 + 14 * MIN), T0 + 14 * MIN);
  integrity._withDb(db).evaluateAll(T0 + 45 * MIN, (ev) => { events.push(ev); return true; });
  assert.equal(events.length, 0, 'episode mulai pulih tidak diingatkan scanner');
  r = svc.record(2, asli(-7.7003, T0 + 15 * MIN), T0 + 15 * MIN);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake_recovered');
});

test('akurasi sangat buruk tidak dituduh dari lompatan saja', () => {
  const r = svc.record(2, {
    lat: -7.2, lng: 108.5, accuracyM: 2000, provider: 'network',
    isMock: false, recordedAtMs: T0 + 20 * MIN
  }, T0 + 20 * MIN);
  assert.equal(r.accepted, true);
  assert.equal(r.quarantined, false);
});

test('payload tampilan ramping: tanpa nomor/alamat/koordinat mentah', () => {
  const rows = svc.listLiveDisplay(T0 + 30 * MIN);
  const satu = rows.find((t) => t.technician_id === 1);
  assert.ok(satu, 'teknisi tampil');
  assert.equal(satu.checked_in, true);
  assert.ok(satu.location.maps_url.includes('google.com/maps'));
  assert.equal(satu.nearest_task.customer_name, 'Pelanggan Dekat');
  const json = JSON.stringify(rows);
  for (const banned of ['080000000001', '080000000003', 'Alamat Contoh',
    'customer_phone', 'customer_address', '"phone"', '"lat"', '"lng"',
    'suspect_lat', 'username']) {
    assert.ok(!json.includes(banned), `payload tampilan tidak memuat ${banned}`);
  }
  // Field yang dibaca web + APK admin tetap ada.
  for (const key of ['technician_id', 'name', 'checked_in', 'gps_status',
    'location', 'nearest_task', 'tasks_without_gps_count',
    'route_maps_url', 'geofence', 'gps_integrity']) {
    assert.ok(key in satu, `field ${key} tetap ada`);
  }
  for (const key of ['age_seconds', 'accuracy_m', 'speed_kmh',
    'battery_percent', 'battery_charging', 'maps_url']) {
    assert.ok(key in satu.location, `location.${key} tetap ada`);
  }
});

test('deep link notifikasi GPS ke halaman Teknisi, route APK tetap', () => {
  for (const type of ['tech_gps_fake', 'tech_gps_fake_recovered',
    'tech_battery_low', 'tech_geofence_out']) {
    const link = matrix.deepLinkFor(type, { technicianId: 1 }, 'admin');
    assert.equal(link.webPath, '/admin/technicians', type);
    assert.equal(link.route, 'tech_live_locations', type);
  }
});

test('route web: manusia diarahkan halaman, fetch JSON tetap JSON, auth admin', () => {
  const portal = read('routes/adminPortal.js');
  assert.match(portal, /technicians\/live-locations', requireAdminSession, restrictToAdmin/);
  assert.match(portal, /wantsHtmlPage\(req\)\) return res\.redirect\('\/admin\/technicians'\)/);
  assert.ok(portal.includes('techLocations.listLiveDisplay()'));
  assert.ok(!portal.includes('data: techLocations.listLive()'),
    'route web tidak lagi mengirim payload gemuk');
  const api = read('routes/customerAPI.js');
  assert.match(api, /app\/admin\/technicians\/live-locations', requireAdminApiAuth, requireAdminOnlyApiAuth/);
  assert.ok(api.includes('techLocations.listLiveDisplay()'));
});

test('notifikasi monitoring teknisi hanya admin, peran lain tidak', () => {
  assert.equal(matrix.roleCanSee('admin', 'tech_gps_fake', {}), true);
  for (const role of ['cashier', 'tech', 'seller', 'collector']) {
    assert.equal(matrix.roleCanSee(role, 'tech_gps_fake', {}), false, role);
    assert.equal(matrix.roleCanSee(role, 'tech_gps_fake_recovered', {}), false, role);
  }
});

test('halaman Teknisi render rapi tanpa JSON/null mentah', () => {
  const t = (k, fb) => fb || k;
  const html = ejs.render(read('views/admin/technicians.ejs'), {
    lang: 'id', t, company: 'Gobes Net', session: {}, msg: null,
    sidebarSections: [], sidebarBottomNavItems: [], multiRouterMode: false,
    assetVersion: 'x',
    technicians: [{ id: 1, name: 'Teknisi Satu', username: 'satu', phone: '', area: '', is_active: 1 }],
    masterAreas: []
  }, { filename: path.join(ROOT, 'views/admin/technicians.ejs') });
  assert.ok(html.includes('GPS Real-Time Teknisi'));
  assert.ok(html.includes('menunggu titik asli berikutnya'));
  assert.ok(!html.includes('>null<'));
  // Sintaks JS inline halaman lulus.
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1]).filter((s) => s.trim());
  for (const s of scripts) new Function(s);
});

test('flap berpasangan mock-pulih-mock dalam 30 menit: 1 alarm + 1 kabar pulih', () => {
  db.prepare("INSERT INTO technicians VALUES (3,'tiga','Teknisi Tiga','', '',1)").run();
  const types = [];
  const push = (r) => { if (r.integrity && r.integrity.notify) types.push(r.integrity.notify.type); };
  push(svc.record(3, asli(-7.7, T0), T0));
  push(svc.record(3, mock(T0 + MIN), T0 + MIN));
  push(svc.record(3, asli(-7.7001, T0 + 2 * MIN), T0 + 2 * MIN));
  push(svc.record(3, asli(-7.7002, T0 + 3 * MIN), T0 + 3 * MIN));
  // Episode baru <30 menit sesudah alarm: dikarantina + tampil panel,
  // tetapi tidak membunyikan alarm/kabar pulih kedua.
  let r = svc.record(3, mock(T0 + 4 * MIN), T0 + 4 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.state.active, true);
  push(r);
  push(svc.record(3, asli(-7.7003, T0 + 5 * MIN), T0 + 5 * MIN));
  push(svc.record(3, asli(-7.7004, T0 + 6 * MIN), T0 + 6 * MIN));
  assert.deepEqual(types, ['tech_gps_fake', 'tech_gps_fake_recovered']);
});

test('downgrade level tidak menghidupkan eskalasi kedua', () => {
  db.prepare("INSERT INTO technicians VALUES (4,'empat','Teknisi Empat','', '',1)").run();
  svc.record(4, asli(-7.7, T0), T0);
  let r = svc.record(4, mock(T0 + MIN), T0 + MIN);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake');
  r = svc.record(4, asli(-7.43, T0 + 6 * MIN), T0 + 6 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.notify, null);
  assert.equal(r.integrity.state.level, 2, 'level episode monoton');
  r = svc.record(4, mock(T0 + 7 * MIN), T0 + 7 * MIN);
  assert.equal(r.integrity.notify, null, 'mock lagi bukan eskalasi baru');
});

test('konfirmasi level 1 putus oleh titik asli di antaranya', () => {
  db.prepare("INSERT INTO technicians VALUES (5,'lima','Teknisi Lima','', '',1)").run();
  svc.record(5, asli(-7.7, T0), T0);
  let r = svc.record(5, asli(-7.43, T0 + 5 * MIN), T0 + 5 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.notify, null);
  svc.record(5, asli(-7.7001, T0 + 6 * MIN), T0 + 6 * MIN);
  r = svc.record(5, asli(-7.43, T0 + 11 * MIN), T0 + 11 * MIN);
  assert.equal(r.quarantined, true);
  assert.equal(r.integrity.notify, null, 'glitch kedua sesudah titik asli bukan konfirmasi');
});

test('titik antre lama tidak menutup episode, titik segar bermutu menutup', () => {
  db.prepare("INSERT INTO technicians VALUES (6,'enam','Teknisi Enam','', '',1)").run();
  svc.record(6, asli(-7.7, T0), T0);
  let r = svc.record(6, mock(T0 + 10 * MIN), T0 + 10 * MIN);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake');
  // Direkam sebelum titik mock, diterima sesudahnya: bukan bukti pulih.
  r = svc.record(6, asli(-7.7001, T0 + 5 * MIN), T0 + 11 * MIN);
  assert.equal(r.integrity.notify, null);
  assert.equal(r.integrity.state.active, true);
  r = svc.record(6, asli(-7.7002, T0 + 6 * MIN), T0 + 12 * MIN);
  assert.equal(r.integrity.notify, null);
  assert.equal(r.integrity.state.active, true);
  svc.record(6, asli(-7.7003, T0 + 13 * MIN), T0 + 13 * MIN);
  r = svc.record(6, asli(-7.7004, T0 + 14 * MIN), T0 + 14 * MIN);
  assert.equal(r.integrity.notify.type, 'tech_gps_fake_recovered');
});

test('scanner: emit gagal tidak dianggap terkirim, coba lagi berhasil sekali', () => {
  db.prepare("INSERT INTO technicians VALUES (7,'tujuh','Teknisi Tujuh','', '',1)").run();
  svc.record(7, asli(-7.7, T0), T0);
  svc.record(7, mock(T0 + MIN), T0 + MIN);
  svc.record(7, asli(-7.7001, T0 + 2 * MIN), T0 + 2 * MIN);
  svc.record(7, asli(-7.7002, T0 + 3 * MIN), T0 + 3 * MIN);
  // Episode baru tertahan cooldown, titik suspect segar lagi di +30.
  let r = svc.record(7, mock(T0 + 4 * MIN), T0 + 4 * MIN);
  assert.equal(r.integrity.notify, null);
  r = svc.record(7, mock(T0 + 30 * MIN), T0 + 30 * MIN);
  assert.equal(r.integrity.notify, null, 'masih dalam cooldown 30 menit dari alarm +1');
  const ig = integrity._withDb(db);
  let res = ig.evaluateAll(T0 + 32 * MIN, () => false)
    .find((x) => x.technician_id === 7);
  assert.equal(res.reminded, false);
  const sent = [];
  res = ig.evaluateAll(T0 + 33 * MIN, (ev) => { sent.push(ev); return true; })
    .find((x) => x.technician_id === 7);
  assert.equal(res.reminded, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'tech_gps_fake');
  res = ig.evaluateAll(T0 + 34 * MIN, (ev) => { sent.push(ev); return true; })
    .find((x) => x.technician_id === 7);
  assert.equal(res.reminded, false, 'tidak dobel sesudah terkirim');
  assert.equal(sent.length, 1);
});

test.after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
