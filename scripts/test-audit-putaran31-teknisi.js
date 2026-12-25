'use strict';
/* Audit putaran 31 TEKNISI (7 temuan).
   1) Paket nonaktif masih ditawarkan + diterima pasang baru
      web dan API teknisi.
   2) Pasang baru web tidak punya kolom password PPPoE sama
      sekali; pelanggan tersimpan password kosong.
   3) Teknisi bebas menentukan auto_isolate/status/isolate_day
      pasang baru (bisa nonaktif/tanpa isolir/tgl bebas).
   4) Tiket resolved bisa dibuka lagi teknisi; completed_at
      terhapus lalu WA selesai terkirim dobel saat selesai lagi.
   5) Ambil ulang tiket milik sendiri ditolak "diambil teknisi
      lain" (klik dobel/retry antrean macet).
   6) Router voucher/nonaktif tampil di pilihan pasang baru
      web/API dan router_id tidak divalidasi server.
   7) Checkout web tidak menghentikan lokasi live (API sudah).
   Perbaikan: utils/techInstallGuard satu sumber (paket aktif,
   router PPPoE aktif, password wajib, default terkunci),
   techService take idempotent + tolak buka lagi, checkOut
   sentral menghentikan lokasi teknisi.
   Fungsional: guard, techService, attendanceService dengan
   DB in-memory. Sisanya statis terikat sumber. BUKAN
   HP/MikroTik/live. Tanpa build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
function throwsMsg(fn, re, msg) {
  assert.throws(fn, re); n++; console.log('ok -', msg);
}

// ── DB in-memory + stub sebelum service dimuat ───────────────
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 18:00:00');
rawDb.exec(`
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT, phone TEXT, area TEXT, is_active INTEGER);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, area TEXT);
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer_id INTEGER,
    technician_id INTEGER, status TEXT, technician_notes TEXT,
    photos TEXT, photo_metadata TEXT, checklist_json TEXT,
    completed_at TEXT, updated_at TEXT);
  CREATE TABLE attendance (id INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_type TEXT, employee_id INTEGER, employee_name TEXT,
    check_in_time TEXT, check_in_lat TEXT, check_in_lng TEXT,
    check_in_note TEXT, check_in_photo TEXT,
    check_out_time TEXT, check_out_lat TEXT, check_out_lng TEXT,
    check_out_note TEXT, check_out_photo TEXT,
    work_duration_minutes INTEGER,
    status TEXT DEFAULT 'checked_in');
  INSERT INTO technicians VALUES (1,'tek','pw','Tek','08','',1);
  INSERT INTO technicians VALUES (2,'tek2','pw','Tek2','08','',1);
  INSERT INTO customers VALUES (1,'Pelanggan','utara');
  INSERT INTO tickets VALUES (10,1,NULL,'open','',NULL,NULL,NULL,NULL,'2026-12-24 10:00:00');
  INSERT INTO tickets VALUES (11,1,1,'in_progress','',NULL,NULL,NULL,NULL,'2026-12-24 10:00:00');
  INSERT INTO tickets VALUES (12,1,1,'pending','',NULL,NULL,NULL,NULL,'2026-12-24 10:00:00');
  INSERT INTO tickets VALUES (13,1,1,'resolved','',NULL,NULL,NULL,'2026-12-24 12:00:00','2026-12-24 12:00:00');
  INSERT INTO tickets VALUES (14,1,2,'in_progress','',NULL,NULL,NULL,NULL,'2026-12-24 10:00:00');
  INSERT INTO tickets VALUES (15,1,1,'open','',NULL,NULL,NULL,NULL,'2026-12-24 10:00:00');
`);
const db = { prepare: sql => rawDb.prepare(sql),
  exec: sql => rawDb.exec(sql), pragma: () => {},
  transaction: fn => () => fn() };
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', db);
stub('config/logger.js', { logger: {
  warn() {}, info() {}, error() {}, debug() {} } });
stub('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(),
  parseDateInTimezone: s => new Date(String(s).replace(' ', 'T')) });
const stoppedLocations = [];
stub('services/techLocationService.js', {
  stop: id => { stoppedLocations.push(Number(id)); return { stopped: true }; } });

const guard = require('../utils/techInstallGuard');
const techSvc = require('../services/techService');
const attendanceSvc = require('../services/attendanceService');

// ── #1 paket nonaktif ────────────────────────────────────────
{
  const pkgs = [
    { id: 1, name: 'Aktif', is_active: 1 },
    { id: 2, name: 'Mati', is_active: 0 },
    { id: 3, name: 'Mati teks', is_active: '0' },
    { id: 4, name: 'Legacy kosong', is_active: null }
  ];
  ok(JSON.stringify(guard.activeInstallPackages(pkgs).map(p => p.id)) === '[1,4]',
    '#1 daftar pasang baru hanya paket aktif (0/"0" dibuang)');
  throwsMsg(() => guard.assertInstallPackageActive(pkgs[1]),
    /sudah nonaktif/, '#1 paket nonaktif dikirim paksa ditolak server');
  ok(guard.assertInstallPackageActive(pkgs[0]) === pkgs[0],
    '#1 paket aktif tetap diterima');
}

// ── #2 password PPPoE wajib ──────────────────────────────────
{
  throwsMsg(() => guard.validateInstallPppoePassword('user1', ''),
    /Password PPPoE wajib/, '#2 username tanpa password ditolak');
  throwsMsg(() => guard.validateInstallPppoePassword('user1', '123456'),
    /tidak boleh 123456/, '#2 password 123456 ditolak');
  ok(guard.validateInstallPppoePassword('user1', ' rahasia1 ') === 'rahasia1' &&
     guard.validateInstallPppoePassword('', '') === '',
    '#2 password eksplisit diterima trim; tanpa username boleh kosong');
}

// ── #3 default terkunci ──────────────────────────────────────
{
  const d = guard.techInstallDefaults();
  ok(d.status === 'active' && d.auto_isolate === 1 && d.isolate_day === 2,
    '#3 default aman: aktif + auto isolir + tgl 2');
  d.isolate_day = 31;
  ok(guard.techInstallDefaults().isolate_day === 2,
    '#3 default salinan baru, tidak bisa diubah pemanggil');
}

// ── #6 router voucher/nonaktif ───────────────────────────────
{
  const routers = [
    { id: 1, name: 'MikroTik PPPoE', is_active: 1 },
    { id: 2, name: 'MikroTik Voucher', is_active: 1 },
    { id: 3, name: 'PPPoE Lama', is_active: 0 },
    { id: 4, name: 'Router Generik', is_active: 1 },
    { id: 5, name: 'Dual', is_active: 1 }
  ];
  const info = {
    pppoeRouters: [{ id: 1 }, { id: 3 }, { id: 5 }],
    voucherRouters: [{ id: 2 }, { id: 5 }],
    unknownRouters: [{ id: 4 }]
  };
  ok(JSON.stringify(guard.installPppoeRouters(routers, info).map(r => r.id)) === '[1,5]',
    '#6 pilihan hanya PPPoE aktif + dual; voucher/nonaktif/generik disaring');
  ok(guard.validateInstallRouterId('1', routers, info) === 1 &&
     guard.validateInstallRouterId('', routers, info) === null,
    '#6 router PPPoE aktif diterima; kosong = null');
  throwsMsg(() => guard.validateInstallRouterId(2, routers, info),
    /MikroTik Voucher/, '#6 router_id voucher dikirim paksa ditolak');
  throwsMsg(() => guard.validateInstallRouterId(3, routers, info),
    /sedang nonaktif/, '#6 router_id nonaktif ditolak');
  throwsMsg(() => guard.validateInstallRouterId(4, routers, info),
    /belum teridentifikasi/, '#6 router peran belum dikenal ditolak gagal tertutup');
  throwsMsg(() => guard.validateInstallRouterId(99, routers, info),
    /tidak ditemukan/, '#6 router_id tidak ada ditolak');
  throwsMsg(() => guard.validateInstallRouterId('1.5', routers, info),
    /tidak valid/, '#6 router_id desimal/teks ditolak');
  const single = [{ id: 7, name: 'Router Satu', is_active: 1 }];
  ok(guard.installPppoeRouters(single,
      { pppoeRouters: [], voucherRouters: [], unknownRouters: [{ id: 7 }] })
      .length === 1 &&
     guard.validateInstallRouterId(7, single,
      { pppoeRouters: [], voucherRouters: [], unknownRouters: [{ id: 7 }] }) === 7,
    '#6 instalasi satu router aktif bukan voucher tidak dikunci mati');
  ok(guard.installPppoeRouters(
      [{ id: 8, name: 'Voucher Saja', is_active: 1 }],
      { pppoeRouters: [], voucherRouters: [{ id: 8 }], unknownRouters: [] })
      .length === 0,
    '#6 satu-satunya router voucher tetap tidak ditawarkan PPPoE');
}

// ── #5 ambil tiket idempotent milik sendiri ──────────────────
{
  const first = techSvc.takeTicket(10, 1);
  ok(first.duplicate === false && first.status === 'in_progress',
    '#5 ambil tiket open pertama berhasil');
  const again = techSvc.takeTicket(10, 1);
  ok(again.duplicate === true && again.status === 'in_progress',
    '#5 ambil ulang milik sendiri idempotent, bukan gagal');
  ok(techSvc.takeTicket(11, 1).duplicate === true &&
     techSvc.takeTicket(12, 1).status === 'pending',
    '#5 milik sendiri in_progress/pending duplicate, status tidak dipaksa');
  const assigned = techSvc.takeTicket(15, 1);
  ok(assigned.duplicate === false &&
     rawDb.prepare('SELECT status FROM tickets WHERE id=15').get().status === 'in_progress',
    '#5 tiket ditugaskan admin (open, milik saya) tetap transisi nyata');
  const done = techSvc.takeTicket(13, 1);
  ok(done.duplicate === true && done.status === 'resolved' &&
     rawDb.prepare('SELECT status FROM tickets WHERE id=13').get().status === 'resolved',
    '#5 retry ambil sesudah selesai duplicate tanpa membuka tiket');
  throwsMsg(() => techSvc.takeTicket(14, 1),
    /teknisi lain/, '#5 tiket teknisi lain tetap ditolak');
}

// ── #4 resolved tidak bisa dibuka lagi ───────────────────────
{
  for (const target of ['open', 'in_progress', 'pending']) {
    throwsMsg(() => techSvc.updateTicketStatus(13, 1, target, {}),
      /tidak bisa dibuka lagi/, `#4 resolved -> ${target} ditolak`);
  }
  const row = rawDb.prepare(
    'SELECT status, completed_at FROM tickets WHERE id=13').get();
  ok(row.status === 'resolved' && row.completed_at === '2026-12-24 12:00:00',
    '#4 penolakan tidak mengubah status/completed_at (kunci dedupe WA stabil)');
  techSvc.updateTicketStatus(13, 1, 'resolved', {});
  const retry = rawDb.prepare(
    'SELECT status, completed_at FROM tickets WHERE id=13').get();
  ok(retry.status === 'resolved' && retry.completed_at === '2026-12-24 12:00:00',
    '#4 retry resolved idempotent, completed_at tidak bergeser');
  techSvc.updateTicketStatus(11, 1, 'pending', {});
  ok(rawDb.prepare('SELECT status FROM tickets WHERE id=11').get().status === 'pending',
    '#4 tiket belum selesai tetap bisa berubah status normal');
}

// ── #7 checkout menghentikan lokasi ──────────────────────────
{
  const checkin = attendanceSvc.checkIn({
    employee_type: 'technician', employee_id: 1, employee_name: 'Tek',
    lat: '-6.2', lng: '106.8', note: '', photo: '/x.jpg' });
  ok(Number(checkin.lastInsertRowid) > 0,
    '#7 regresi checkIn tetap mengembalikan hasil insert');
  attendanceSvc.checkOut(Number(checkin.lastInsertRowid), {
    lat: '-6.2', lng: '106.8', note: '', photo: '/y.jpg' });
  ok(JSON.stringify(stoppedLocations) === '[1]',
    '#7 checkOut sentral menghentikan lokasi live teknisi (web = API)');
  const other = attendanceSvc.checkIn({
    employee_type: 'cashier', employee_id: 9, employee_name: 'Kasir',
    lat: '-6.2', lng: '106.8', note: '', photo: '/x.jpg' });
  attendanceSvc.checkOut(Number(other.lastInsertRowid), {
    lat: '-6.2', lng: '106.8', note: '', photo: '/y.jpg' });
  ok(JSON.stringify(stoppedLocations) === '[1]',
    '#7 checkout bukan teknisi tidak menyentuh lokasi teknisi');
}

// ── Statis web ───────────────────────────────────────────────
{
  const web = read('routes/techPortal.js');
  const getSeg = web.slice(web.indexOf("router.get('/customers/new'"),
    web.indexOf("router.post('/customers'"));
  ok(getSeg.includes('techInstallGuard.activeInstallPackages(') &&
     getSeg.includes('techInstallGuard.installPppoeRouters(') &&
     !getSeg.includes('host: r.host'),
    '#1/#6 web: paket aktif + router PPPoE aktif saja, host tidak dikirim');
  const postSeg = web.slice(web.indexOf("router.post('/customers'"),
    web.indexOf('// API Endpoints for Technician'));
  ok(postSeg.includes('techInstallGuard.assertInstallPackageActive(pkgWeb)') &&
     postSeg.includes('techInstallGuard.validateInstallRouterId(') &&
     postSeg.includes('techInstallGuard.validateInstallPppoePassword(') &&
     postSeg.includes('pppoe_password: pppoePasswordWeb'),
    '#1/#2/#6 web POST: paket/router/password divalidasi + password disimpan');
  ok(postSeg.includes('...techInstallGuard.techInstallDefaults()') &&
     !postSeg.includes('req.body.status') &&
     !postSeg.includes('req.body.auto_isolate') &&
     !postSeg.includes('req.body.isolate_day'),
    '#3 web POST: status/auto_isolate/isolate_day terkunci, isian diabaikan');
  ok(postSeg.includes('results[0].password') &&
     postSeg.includes('tidak cocok dengan secret di MikroTik'),
    '#2 web: password dicocokkan secret MikroTik tanpa membocorkannya');
  const view = read('views/tech/create_customer.ejs');
  ok(view.includes('name="pppoe_password"') &&
     !view.includes('name="status"') &&
     !view.includes('name="auto_isolate"') &&
     !view.includes('name="isolate_day"') &&
     view.includes('Aktif, isolir otomatis tgl 2'),
    '#2/#3 form web: kolom password ada, status/isolir terkunci tampil jujur');
  const usersSeg = web.slice(web.indexOf("router.get('/api/mikrotik/pppoe-users'"),
    web.indexOf("router.get('/api/odps/:id/ports'"));
  ok((usersSeg.match(/validateInstallRouterId/g) || []).length === 2,
    '#6 web daftar user+profile PPPoE menolak router voucher/nonaktif');
  const takeSeg = web.slice(web.indexOf("router.post('/tickets/:id/take'"),
    web.indexOf("router.post('/tickets/:id/update'"));
  ok(takeSeg.includes('if (!taken.duplicate)') &&
     takeSeg.indexOf('takeTicket') < takeSeg.indexOf('notifyTicketStatusChanged'),
    '#5 web ambil duplicate tanpa WA lagi');
  const updSeg = web.slice(web.indexOf("router.post('/tickets/:id/update'"),
    web.indexOf('// --- MONITORING ONU ---'));
  ok(updSeg.indexOf('techSvc.updateTicketStatus') <
       updSeg.indexOf('notifyTicketStatusChanged'),
    '#4 web: penolakan buka lagi berhenti sebelum WA status');
  ok(web.includes('checkOut sentral menghentikan lokasi live'),
    '#7 checkout web lewat checkOut sentral penghenti lokasi');
}

// ── Statis API ───────────────────────────────────────────────
{
  const api = read('routes/customerAPI.js');
  const optSeg = api.slice(api.indexOf("router.get('/app/tech/customers/options'"),
    api.indexOf("router.post('/app/tech/customers/create'"));
  ok(optSeg.includes('techInstallGuard.activeInstallPackages(') &&
     optSeg.includes('techInstallGuard.installPppoeRouters(') &&
     !optSeg.includes("WHERE is_active = 1"),
    '#1/#6 API options: paket aktif + router PPPoE aktif saja');
  const createSeg = api.slice(api.indexOf("router.post('/app/tech/customers/create'"),
    api.indexOf('// ─── TEKNISI NATIVE: ABSENSI'));
  ok(createSeg.includes('techInstallGuard.assertInstallPackageActive(pkgTech)') &&
     createSeg.includes('techInstallGuard.validateInstallRouterId(') &&
     createSeg.includes('router_id: routerIdTech'),
    '#1/#6 API create: paket nonaktif + router voucher/nonaktif ditolak');
  ok(createSeg.includes('...techInstallGuard.techInstallDefaults()') &&
     !createSeg.includes('req.body.isolate_day') &&
     !createSeg.includes('req.body.auto_isolate') &&
     !createSeg.includes('req.body.status'),
    '#3 API create: status/auto_isolate/isolate_day terkunci default aman');
  for (const marker of ["router.post('/app/tech/tickets/take'",
      "router.post('/tech/tickets/:id/take'"]) {
    const seg = api.slice(api.indexOf(marker), api.indexOf(marker) + 1800);
    ok(seg.includes('.duplicate') && seg.includes('duplicate:') &&
       seg.indexOf('takeTicket') < seg.indexOf('notifyTicketStatusChanged'),
      `#5 API ${marker} duplicate idempotent tanpa WA lagi`);
  }
  for (const marker of ["router.post('/app/tech/tickets/update'",
      "router.post('/tech/tickets/:id/update'"]) {
    const seg = api.slice(api.indexOf(marker), api.indexOf(marker) + 2600);
    ok(seg.indexOf('techSvc.updateTicketStatus') >= 0 &&
       seg.indexOf('techSvc.updateTicketStatus') <
         seg.indexOf('notifyTicketStatusChanged'),
      `#4 API ${marker}: penolakan buka lagi sebelum WA`);
  }
  ok(api.includes('techLocations.stop(techId)'),
    '#7 checkout API tetap menghentikan lokasi (selaras web sentral)');
  const att = read('services/attendanceService.js');
  ok(att.includes("require('./techLocationService').stop(attendance.employee_id)") &&
     att.includes("attendance.employee_type || '') === 'technician'"),
    '#7 stop lokasi di checkOut sentral khusus teknisi');
}

console.log(`\nPASS audit putaran31 teknisi: ${n} pemeriksaan`);
