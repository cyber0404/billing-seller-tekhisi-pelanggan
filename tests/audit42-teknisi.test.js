'use strict';
/* Audit42 TEKNISI (temuan 1-13). Perilaku nyata server
   (sqlite in-memory) + kontrak statis APK.
   BUKAN bukti HP fisik/live/MikroTik/ACS/WA asli.
   Jalankan:
   NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit42-teknisi.test.js */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const NOW_MS = Date.parse('2026-12-25T08:00:00+07:00');

const sqlite = new DatabaseSync(':memory:');
sqlite.function('NOW_LOCAL', () => '2026-12-25 08:00:00');
sqlite.exec(`
  CREATE TABLE technicians (
    id INTEGER PRIMARY KEY, username TEXT, password TEXT, name TEXT,
    phone TEXT, area TEXT, is_active INTEGER DEFAULT 1);
  INSERT INTO technicians VALUES
    (7,'tek7','x','Teknisi A','081200000001','utara',1),
    (8,'tek8','x','Teknisi B','081200000002','utara',1);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER);
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT,
    address TEXT DEFAULT '', pppoe_username TEXT, status TEXT DEFAULT 'active');
  INSERT INTO customers (id,name,phone,area) VALUES
    (1,'Pelanggan Satu','081200000101','utara');
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, subject TEXT,
    message TEXT DEFAULT '', status TEXT, technician_id INTEGER,
    completed_at TEXT, created_at TEXT, updated_at TEXT,
    technician_notes TEXT DEFAULT '', photos TEXT DEFAULT '[]',
    photo_metadata TEXT DEFAULT '[]', checklist_json TEXT,
    rating_stars INTEGER, rating_comment TEXT, rated_at TEXT);
  INSERT INTO tickets
    (id,customer_id,subject,status,technician_id,completed_at,
     created_at,updated_at,technician_notes) VALUES
    (1,1,'Done legacy',' DONE ',7,' 2026-12-25 07:00:00 ',
     '2026-12-24 08:00:00','2026-12-25 07:00:00','catatan lama'),
    (2,1,'Completed legacy',' Completed ',7,'2026-12-25 07:10:00',
     '2026-12-24 08:00:00','2026-12-25 07:10:00',''),
    (3,1,'Selesai legacy',' Selesai ',7,'2026-12-25 07:20:00',
     '2026-12-24 08:00:00','2026-12-25 07:20:00',''),
    (4,1,'Ditutup legacy',' Ditutup ',7,'2026-12-25 07:30:00',
     '2026-12-24 08:00:00','2026-12-25 07:30:00',''),
    (5,1,'Open','open',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00',''),
    (6,1,'In progress legacy','In Progress',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00','');
  CREATE TABLE inventory_categories (
    id INTEGER PRIMARY KEY, name TEXT, description TEXT DEFAULT '');
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY, category_id INTEGER, name TEXT,
    brand TEXT DEFAULT '', model TEXT DEFAULT '', unit TEXT DEFAULT 'pcs',
    min_stock INTEGER DEFAULT 5, description TEXT DEFAULT '');
  INSERT INTO inventory_items (id,name,brand,model) VALUES
    (1,'ONT Huawei','Huawei','EG8021V5'),
    (2,'Kabel Dropcore','Fiber','1 Core');
  CREATE TABLE inventory_stock (
    id INTEGER PRIMARY KEY, item_id INTEGER, serial_number TEXT,
    quantity INTEGER, condition TEXT DEFAULT 'new', location TEXT,
    status TEXT, holder_technician_id INTEGER,
    assigned_to_customer_id INTEGER, price INTEGER DEFAULT 0,
    supplier TEXT DEFAULT '', note TEXT DEFAULT '',
    created_at TEXT DEFAULT '2026-12-25 00:00:00',
    updated_at TEXT DEFAULT '2026-12-25 00:00:00');
  INSERT INTO inventory_stock
    (id,item_id,serial_number,quantity,location,status,holder_technician_id)
    VALUES
    (10,1,'SN-LEGACY',1,'Gudang',' Available ',NULL),
    (11,1,NULL,5,'Gudang','AVAILABLE',NULL),
    (12,1,NULL,3,'Teknisi',' With_Technician ',7),
    (13,1,NULL,2,'Pelanggan',' Assigned ',NULL),
    (14,1,NULL,1,'Gudang',' Broken ',NULL),
    (15,2,NULL,4,'Teknisi','with technician',7);
  CREATE TABLE inventory_logs (
    id INTEGER PRIMARY KEY, item_id INTEGER, stock_id INTEGER,
    type TEXT, quantity INTEGER, remaining_stock INTEGER, actor TEXT,
    recipient TEXT, reference_no TEXT, note TEXT,
    ticket_id INTEGER, technician_id INTEGER, client_ref TEXT,
    stock_report_id INTEGER);
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    work_duration_minutes INTEGER DEFAULT 0, status TEXT,
    check_in_photo_sha256 TEXT, check_out_photo_sha256 TEXT,
    check_in_photo_captured_at TEXT, check_out_photo_captured_at TEXT);
  INSERT INTO attendance
    (id,employee_type,employee_id,check_in_time,status,
     check_in_photo_sha256,check_in_photo_captured_at) VALUES
    (1,' Technician ',7,'2026-12-25 06:00:00','checked_in',
     'hash-lama',' 2026-12-25 06:00:00 ');
  CREATE TABLE payroll_settings (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    base_salary INTEGER DEFAULT 0, transport_allowance INTEGER DEFAULT 0,
    meal_allowance INTEGER DEFAULT 0, phone_allowance INTEGER DEFAULT 0,
    other_allowance INTEGER DEFAULT 0, other_allowance_note TEXT DEFAULT '',
    absence_deduction_per_day INTEGER DEFAULT 0,
    bonus_per_ticket INTEGER DEFAULT 0,
    commission_percentage REAL DEFAULT 0,
    working_days_per_month INTEGER DEFAULT 26, updated_at TEXT);
  INSERT INTO payroll_settings (id,employee_type,employee_id,base_salary)
    VALUES (1,'technician',7,1000000);
  CREATE TABLE payroll_slips (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, period_month INTEGER, period_year INTEGER,
    base_salary INTEGER DEFAULT 0, transport_allowance INTEGER DEFAULT 0,
    meal_allowance INTEGER DEFAULT 0, phone_allowance INTEGER DEFAULT 0,
    other_allowance INTEGER DEFAULT 0, other_allowance_note TEXT DEFAULT '',
    working_days INTEGER DEFAULT 0, absent_days INTEGER DEFAULT 0,
    late_days INTEGER DEFAULT 0, overtime_hours REAL DEFAULT 0,
    total_tickets_resolved INTEGER DEFAULT 0,
    total_collection_amount INTEGER DEFAULT 0,
    ticket_bonus INTEGER DEFAULT 0, collection_commission INTEGER DEFAULT 0,
    overtime_bonus INTEGER DEFAULT 0, absence_deduction INTEGER DEFAULT 0,
    late_deduction INTEGER DEFAULT 0, other_deduction INTEGER DEFAULT 0,
    other_deduction_note TEXT DEFAULT '', gross_salary INTEGER DEFAULT 0,
    total_deductions INTEGER DEFAULT 0, net_salary INTEGER DEFAULT 0,
    status TEXT DEFAULT 'draft', notes TEXT DEFAULT '',
    approved_at TEXT, paid_at TEXT);
  CREATE TABLE collector_payment_requests (
    id INTEGER PRIMARY KEY, collector_id INTEGER, amount INTEGER,
    status TEXT, created_at TEXT, decided_at TEXT);
  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY, date TEXT, category TEXT, amount INTEGER,
    description TEXT, payment_method TEXT, recorded_by_name TEXT,
    receipt_number TEXT);
`);

const dbStub = {
  prepare: (sql) => sqlite.prepare(sql),
  exec: (sql) => sqlite.exec(sql),
  getAppSetting: (k, fb) => fb,
  saveAppSetting: () => true,
  transaction: (fn) => (...args) => {
    sqlite.exec('BEGIN');
    try {
      const r = fn(...args);
      sqlite.exec('COMMIT');
      return r;
    } catch (e) {
      try { sqlite.exec('ROLLBACK'); } catch (_) {}
      throw e;
    }
  }
};

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) {
    return {
      getSetting: (k, fb) => fb,
      getSettings: () => ({}),
      getSettingsWithCache: () => ({}),
      getBroadcastDelaySeconds: () => 15
    };
  }
  if (/config\/database$/.test(request)) return dbStub;
  if (/moneyAudit34Service$/.test(request)) {
    return { assertNotMaintenance: () => true };
  }
  return origLoad.call(this, request, ...args);
};

const techService = require('../services/techService');
const ticketService = require('../services/ticketService');
const rating = require('../services/customerTicketRatingService');
const inventory = require('../services/inventoryService');
const payroll = require('../services/payrollService');
const techLocation = require('../services/techLocationService')._withDb(dbStub);
const waGuard = require('../utils/waGuard');
const matrix = require('../utils/notificationMatrix');
const attendanceRules = require('../utils/attendanceRules');
const attendanceSelfie = require('../utils/attendanceSelfie');
const brute = require('../services/bruteUnblockService');
const techMapPrivacy = require('../utils/techMapPrivacy');
const greeting = require('../utils/ticketGreeting');

// ── #1 tiket selesai legacy ─────────────────────────────────
test('#1 guard/riwayat/statistik/label tiket selesai legacy', () => {
  // Riwayat selesai teknisi mencakup semua varian legacy.
  const done = techService.getResolvedTickets(7).map((t) => t.id);
  assert.deepStrictEqual(done.sort(), [1, 2, 3, 4]);
  const stats = techService.getTechStats(7);
  assert.strictEqual(stats.resolved, 4);
  // Ambil ulang tiket sendiri yang sudah selesai = duplicate,
  // bukan error / bukan dibuka lagi.
  assert.strictEqual(techService.takeTicket(1, 7).duplicate, true);
  // Tiket selesai legacy tidak bisa dibuka lagi (409).
  assert.throws(
    () => techService.updateTicketStatus(2, 7, 'open'),
    (e) => e.statusCode === 409);
  // Catatan baru sesudah selesai legacy ditolak (bukti beku).
  assert.throws(
    () => techService.updateTicketStatus(3, 7, 'resolved',
      { notes: 'catatan baru' }),
    (e) => e.statusCode === 409);
  // Retry selesai tanpa isi baru: completed_at stabil (dedupe).
  techService.updateTicketStatus(1, 7, 'resolved');
  const row1 = sqlite.prepare(
    'SELECT status, completed_at FROM tickets WHERE id = 1').get();
  assert.strictEqual(row1.status, 'resolved');
  assert.strictEqual(row1.completed_at.trim(), '2026-12-25 07:00:00');
  // Statistik + filter + label admin.
  const ts = ticketService.getTicketStats();
  assert.strictEqual(ts.resolved, 3);
  assert.strictEqual(ts.closed, 1);
  assert.strictEqual(ts.completed, 4);
  assert.deepStrictEqual(
    ticketService.getAllTickets('resolved').map((t) => t.id).sort(),
    [1, 2, 3]);
  assert.deepStrictEqual(
    ticketService.getAllTickets('closed').map((t) => t.id), [4]);
  assert.strictEqual(ticketService.ticketStatusLabel(' Done '), 'Selesai');
  assert.strictEqual(ticketService.ticketStatusLabel(' Ditutup '), 'Ditutup');
  assert.strictEqual(greeting.customerStatusLabel(' Completed '), 'Selesai');
  // Rating pelanggan untuk tiket selesai legacy.
  const rateable = rating.latestRateableTicket(1);
  assert.ok(rateable && [1, 2, 3, 4].includes(rateable.id));
  const rated = rating.submitCustomerRating(
    { customerId: 1, ticketId: 3, stars: 5, comment: 'bagus' });
  assert.strictEqual(rated.rating.stars, 5);
  // Scanner: status + completed_at ternormalisasi, dedupe trim.
  const scanner = read('services/adminNotifyService.js');
  assert.match(scanner,
    /normSql44\('t\.status'\)\} IN \('resolved','closed','done','completed','selesai','ditutup','tuntas'/); // Audit46 #2
  assert.match(scanner, /TRIM\(t\.completed_at\) AS completed_at/);
  // Riwayat API teknisi + guard bukti customerAPI.
  const api = read('routes/customerAPI.js');
  assert.match(api,
    /t\.technician_id = \? AND LOWER\(TRIM\(COALESCE\(t\.status,''\)\)\) IN \('resolved','closed','done','completed','selesai','ditutup'\)/);
  assert.match(api, /function ticketEvidenceFrozen\(row\) \{\s*\/\/ Audit42 #1/);
});

// ── #2 callerId/MAC keluar payload teknisi ──────────────────
test('#2 callerId AP keluar peta teknisi, ringkasan status utuh', () => {
  const summary = techMapPrivacy.safeTechApSummary({
    total: 1, online: 1, offline: 0, disabled: 0, unknown: 0,
    callerId: 'MAC-RAHASIA-AP',
    items: [{
      profileId: 9, locationName: 'AP Utara', status: 'online',
      online: true, hasActiveSession: true, sessionCount: 12,
      callerId: 'MAC-RAHASIA-AP', macAddress: 'MAC-RAHASIA-AP',
      apMode: 'voucher', voucherUsersOnline: 12
    }]
  });
  const json = JSON.stringify(summary);
  assert.ok(!json.includes('MAC-RAHASIA'), 'MAC tidak boleh tampil');
  assert.ok(!('callerId' in summary.items[0]));
  assert.strictEqual(summary.items[0].status, 'online');
  assert.strictEqual(summary.items[0].online, true);
  assert.strictEqual(summary.items[0].sessionCount, 12);
  assert.strictEqual(summary.online, 1);
  // Monitoring generik: sesi PPPoE/hotspot tanpa MAC.
  const scrubbed = techMapPrivacy.scrubTechMonitoring({
    routers: [{
      name: 'PPPoE', pppoeSessions: [{
        username: 'user-satu', address: '10.0.0.5',
        callerId: 'MAC-RAHASIA-AP', 'caller-id': 'MAC-RAHASIA-AP'
      }],
      hotspotSessions: [{
        username: 'vc1', macAddress: 'MAC-RAHASIA-AP',
        'mac-address': 'MAC-RAHASIA-AP'
      }]
    }]
  });
  assert.ok(!JSON.stringify(scrubbed).includes('MAC-RAHASIA'));
  assert.strictEqual(
    scrubbed.routers[0].pppoeSessions[0].username, 'user-satu');
  // Endpoint jaringan pelanggan teknisi + field pelanggan.
  const api = read('routes/customerAPI.js');
  assert.ok(!api.includes(
    "callerId: session['caller-id']"));
  assert.ok(!/'connection_type', 'static_ip', 'mac_address'/.test(api));
});

// ── #3 waGuard kategori ─────────────────────────────────────
test('#3 waGuard normalisasi kategori, asing aman jam tenang', () => {
  assert.strictEqual(waGuard.normalizeCategory(' Broadcast '), 'broadcast');
  assert.strictEqual(waGuard.normalizeCategory('BROADCAST'), 'broadcast');
  assert.strictEqual(waGuard.normalizeCategory(' Payment '), 'payment');
  assert.strictEqual(waGuard.normalizeCategory(' Ticket-Done '), 'ticket_done');
  assert.strictEqual(waGuard.normalizeCategory('promo_xyz'), 'notification');
  assert.strictEqual(waGuard.normalizeCategory(''), 'notification');
  assert.strictEqual(waGuard.normalizeCategory(null), 'notification');
  // Kategori asing = notification: kena jam tenang sama persis.
  assert.strictEqual(
    waGuard.holdReason('promo_xyz'),
    waGuard.holdReason('notification'));
  assert.strictEqual(
    waGuard.holdReason(' Broadcast '),
    waGuard.holdReason('broadcast'));
  // Payment tetap ringan walau ejaan ber-spasi.
  assert.strictEqual(waGuard.holdReason(' Payment '), null);
  // Briefing terjadwal dikenali walau kategori ber-spasi.
  assert.strictEqual(waGuard.isScheduledBriefing(
    ' Briefing ', 'briefing:admin:1:2026-12-25:pagi:whatsapp'), true);
});

// ── #4 stok Available legacy ────────────────────────────────
test('#4 stok Available legacy semua query hitungan', () => {
  assert.strictEqual(inventory.getItemAvailableStock(1), 6);
  assert.strictEqual(inventory.getItemAssignedStock(1), 2);
  assert.strictEqual(inventory.getItemBrokenStock(1), 1);
  const item = inventory.getItemById(1);
  assert.strictEqual(item.stock_available, 6);
  assert.strictEqual(item.stock_with_technician, 3);
  assert.strictEqual(item.stock_assigned, 2);
  assert.strictEqual(item.stock_broken, 1);
  const serials = inventory.getAvailableSerialNumbers(1);
  assert.deepStrictEqual(serials.map((s) => s.serial_number), ['SN-LEGACY']);
  const summary = inventory.getInventorySummary
    ? inventory.getInventorySummary() : null;
  if (summary) {
    assert.strictEqual(Number(summary.available), 6);
    assert.strictEqual(Number(summary.with_technician), 7);
  }
  // Tidak ada query status stok exact-match tersisa.
  for (const f of ['services/inventoryService.js',
    'services/techStockReportService.js',
    'services/techStockHoldingService.js',
    'services/techStockTransferService.js',
    'routes/customerAPI.js']) {
    const src = read(f);
    // SET status = '...' (tulis kanonis) sah; yang dilarang
    // perbandingan baca exact-match.
    const reads = src.split('\n').filter((l) =>
      !/SET status =/.test(l)).join('\n');
    assert.ok(!/status = '(available|with_technician|assigned|broken)'/
      .test(reads), f + ' masih exact-match status stok');
  }
});

// ── #5 GPS mock API/web sama ────────────────────────────────
test('#5 GPS mock API/web sama, nilai asing ditolak', () => {
  for (const body of [
    { isMock: ' yes ' }, { isMock: 'True' }, { is_mock: 'TRUE' },
    { mock: true }, { isFromMockProvider: 'ya' },
    { is_from_mock_provider: 1 }
  ]) {
    assert.throws(() => attendanceRules.assertNotMockGps(body),
      /GPS palsu/, JSON.stringify(body));
  }
  for (const body of [
    { isMock: 'banana' }, { isMock: 'mock' }, { isMock: {} },
    { isMock: true, is_mock: false }
  ]) {
    assert.throws(() => attendanceRules.assertNotMockGps(body),
      /belum terbaca/, JSON.stringify(body));
  }
  for (const body of [
    {}, { isMock: false }, { isMock: ' tidak ' }, { is_mock: 0 }
  ]) {
    attendanceRules.assertNotMockGps(body);
  }
  // validateAttendanceGps (web) menolak alias yang sama.
  assert.throws(() => attendanceRules.validateAttendanceGps(
    { lat: -6.2, lng: 106.8, mock: 'yes' }), /GPS palsu/);
  // API absensi memakai parser yang sama, bukan _boolOrNull.
  const api = read('routes/customerAPI.js');
  assert.ok(!api.includes('_boolOrNull(body?.isMock'));
  assert.match(api, /validateAttendanceGpsMeta\(body \|\| \{\}\)/);
  // Live GPS: mock ' yes ' terdeteksi, nilai asing ditolak.
  const base = {
    lat: -6.2, lng: 106.8, recordedAtMs: NOW_MS,
    accuracyM: 10, provider: 'gps'
  };
  assert.strictEqual(
    techLocation._normalize({ ...base, isMock: ' yes ' }, NOW_MS).is_mock,
    true);
  assert.throws(
    () => techLocation._normalize({ ...base, isMock: 'banana' }, NOW_MS),
    (e) => e.statusCode === 400);
});

// ── #6 tipe notifikasi spasi server/APK ─────────────────────
test('#6 tipe notifikasi spasi server/APK', () => {
  assert.strictEqual(
    matrix.normalizeNotificationType(' report done '), 'report_done');
  assert.strictEqual(
    matrix.normalizeNotificationType('ticket-completed'),
    'ticket_completed');
  assert.strictEqual(matrix.categoryOf(' report done '), 'tiket');
  assert.strictEqual(matrix.categoryOf('ticket-completed'), 'tiket');
  assert.strictEqual(matrix.isQuietExemptType(' Report Done '), true);
  assert.strictEqual(matrix.isQuietExemptType('ticket-completed'), true);
  // Pengecualian tidak meluas ke varian admin/customer.
  assert.strictEqual(
    matrix.isQuietExemptType('ticket completed admin'), false);
  assert.strictEqual(
    matrix.isQuietExemptType('ticket_completed_customer'), false);
  assert.strictEqual(matrix.waAllowed(' ticket completed ').allowed, true);
  assert.strictEqual(
    matrix.deepLinkFor(' report done ', { ticketId: 5 }).route,
    'ticket_detail');
  const presented = matrix.presentForRole('tech', {
    type: ' report done ', title: 'Selesai', body: 'ok',
    payload: { ticketId: 5, technicianId: 7 }
  }, 7, NOW_MS);
  assert.strictEqual(presented.type, 'report_done');
  // APK cermin normalisasi yang sama.
  const policy = read(
    'android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
  assert.match(policy, /fun normalizeType\(type: String\)/);
  assert.ok(!policy.includes('type.lowercase()'));
  const soundbox = read(
    'android-app/app/src/main/java/net/gobes/billing/service/SoundboxPoller.kt');
  assert.match(soundbox, /NotificationPolicy\.normalizeType\(/);
});

// ── #7 selfie employee_type legacy ──────────────────────────
test('#7 selfie employee_type legacy tertangkap anti pakai-ulang', () => {
  // Cap waktu sama, hash beda (kompres ulang), type legacy.
  assert.throws(() => attendanceSelfie.assertSelfieNotReused(dbStub, {
    sha256: 'hash-baru',
    capturedAtText: '2026-12-25 06:00:00',
    employeeType: 'technician',
    employeeId: 7
  }), /waktu ambil yang sama/);
  // Cap waktu baru lolos.
  attendanceSelfie.assertSelfieNotReused(dbStub, {
    sha256: 'hash-baru-2',
    capturedAtText: '2026-12-25 07:00:00',
    employeeType: ' Technician ',
    employeeId: 7
  });
  const api = read('routes/customerAPI.js');
  assert.match(api,
    /LOWER\(TRIM\(COALESCE\(employee_type, ''\)\)\) =\s*\n?\s*LOWER\(TRIM\(COALESCE\(\?, ''\)\)\)/);
});

// ── #8 item stok null/duplikat 400/409 terminal ─────────────
test('#8 item stok null/duplikat 400/409 terminal', () => {
  const isTerminal = (status) => (e) =>
    e.statusCode === status && e.terminal === true;
  assert.throws(() => inventory.createItem(null), isTerminal(400));
  assert.throws(() => inventory.createItem({ name: null }), isTerminal(400));
  assert.throws(() => inventory.createItem({ name: 123 }), isTerminal(400));
  assert.throws(() => inventory.createItem(
    { name: 'Barang X', brand: { a: 1 } }), isTerminal(400));
  assert.throws(() => inventory.createItem(
    { name: '  ont   huawei ', brand: 'HUAWEI', model: 'eg8021v5' }),
    isTerminal(409));
  // Nama sama brand/model beda tetap boleh.
  const ok = inventory.createItem(
    { name: 'ONT Huawei', brand: 'Huawei', model: 'HG8245' });
  assert.ok(Number(ok.lastInsertRowid) > 0);
  // Update menjadi duplikat barang lain = 409; update diri sendiri ok.
  assert.throws(() => inventory.updateItem(2,
    { name: 'ONT Huawei', brand: 'Huawei', model: 'EG8021V5' }),
    isTerminal(409));
  inventory.updateItem(1, { name: 'ONT Huawei' });
  assert.throws(() => inventory.updateItem(1, null), isTerminal(400));
  assert.throws(() => inventory.createCategory(null), isTerminal(400));
  inventory.createCategory({ name: 'Kategori Uji' });
  assert.throws(() => inventory.createCategory(
    { name: ' kategori uji ' }), isTerminal(409));
});

// ── #9 sapaan APK sama server, fakta tidak hilang ───────────
test('#9 sapaan server fakta utuh + APK cermin strip legacy', () => {
  // Fakta sebelum koma pertama tidak terhapus server.
  const out1 = greeting.ensureCustomerMessage(
    'Yth. Bapak Ani tagihan Rp50.123 jatuh tempo 2 Januari, ' +
    'mohon segera dibayar.', { name: 'Ani', context: 'billing' });
  assert.ok(out1.includes('Rp50.123'), out1);
  assert.ok(out1.includes('jatuh tempo 2 Januari'), out1);
  // Keluhan pelanggan bukan sapaan template: utuh.
  const out2 = greeting.stripLegacyGreeting(
    'Halo Ani, internet mati sejak pagi, mohon dicek.', 'Ani');
  assert.ok(out2.includes('internet mati sejak pagi'), out2);
  // Nama gabungan dipertahankan sebagai baris Pelanggan.
  const out3 = greeting.stripLegacyGreeting(
    'Halo Ani, Budi, berikut rincian tagihan bulan ini.', '');
  assert.ok(out3.includes('Ani, Budi'), out3);
  assert.ok(out3.includes('rincian tagihan'), out3);
  // cleanName sama: kutip/Pelanggan/undefined.
  assert.strictEqual(greeting.cleanName('"Ani"'), 'Ani');
  assert.strictEqual(greeting.cleanName('Pelanggan'), '');
  assert.strictEqual(greeting.cleanName('undefined'), '');
  // APK memakai stripLegacyGreeting cermin server, bukan regex
  // rakus lama yang menghapus fakta sebelum koma.
  const sapaan = read(
    'android-app/app/src/main/java/net/gobes/billing/util/SapaanPelanggan.kt');
  assert.match(sapaan, /private fun stripLegacyGreeting\(/);
  assert.match(sapaan, /private fun stripGreetingPrefix\(/);
  assert.ok(!sapaan.includes('[^\\\\n]*?[,!]'));
  assert.match(sapaan, /"nama belum terbaca"/);
});

// ── #10 wake Cindy / BUKA tanda baca ────────────────────────
test('#10 BUKA tanda baca + wake Cindy tanda baca', () => {
  for (const [text, index] of [
    ['BUKA', null], ['BUKA.', null], ['BUKA!', null],
    ['*BUKA*', null], ['`BUKA 1`', 1], ['BUKA 1.', 1],
    ['BUKA: 2', 2], ['buka #3', 3]
  ]) {
    assert.deepStrictEqual(
      brute.parseBukaCommand(text), { index }, text);
  }
  for (const text of [
    'tolong buka blokirnya', 'BUKA pintu', 'saya mau BUKA 1',
    'BUKA 123', '', 'BUKAA'
  ]) {
    assert.strictEqual(brute.parseBukaCommand(text), null, text);
  }
  const voice = read(
    'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVoiceAssistantFragment.kt');
  assert.match(voice,
    /\(halo\|hai\|hei\|hello\)\[\\\\s,\.:;-\]\*\(cindy\+\|cindi\|sindy\|sindi\)/); // Audit46 #12 pola diperluas
  assert.match(voice, /trim\(',', '\.', '!', '\?', ':', ';', '-'/); // Audit46 #12 trim kutip ikut
});

// ── #11 baterai rentang ─────────────────────────────────────
test('#11 baterai di luar rentang = belum terbaca', () => {
  const parse = techLocation._parseBatteryPercent;
  assert.strictEqual(parse(-50), null);
  assert.strictEqual(parse(150), null);
  assert.strictEqual(parse(true), null);
  assert.strictEqual(parse('15%'), null);
  assert.strictEqual(parse('15'), 15);
  assert.strictEqual(parse(0), 0);
  assert.strictEqual(parse(100), 100);
  assert.strictEqual(parse(15.6), 16);
  const charging = techLocation._parseBatteryCharging;
  assert.strictEqual(charging(' yes '), 1);
  assert.strictEqual(charging('tidak'), 0);
  assert.strictEqual(charging('banana'), null);
  // Normalize live: -50 tidak jadi 0% kritis palsu.
  const point = techLocation._normalize({
    lat: -6.2, lng: 106.8, recordedAtMs: NOW_MS, accuracyM: 10,
    batteryPercent: -50, batteryCharging: 'banana'
  }, NOW_MS);
  assert.strictEqual(point.battery_percent, null);
  assert.strictEqual(point.battery_charging, null);
  // Baris legacy decorate: 150/-5 tidak tampil normal/kritis.
  for (const pct of [-5, 150]) {
    const decorated = techLocation._decorate({
      technician_id: 7, lat: -6.2, lng: 106.8,
      recorded_at_ms: NOW_MS, received_at_ms: NOW_MS,
      battery_percent: pct, battery_charging: 0, is_tracking: 1
    }, NOW_MS);
    assert.strictEqual(decorated.battery_percent, null);
    assert.strictEqual(decorated.battery_level, null);
  }
  // Kandidat peringatan baterai menyaring rentang.
  const batterySvc = read('services/techBatteryService.js');
  assert.match(batterySvc, /parseBatteryPercent43\(row\.battery_percent\) !== null/); // Audit43 parser ketat
});

// ── #12 payroll periode valid ───────────────────────────────
test('#12 payroll periode tidak sah ditolak, tidak tersimpan', () => {
  assert.deepStrictEqual(
    payroll.validatePayrollPeriod('12', '2026'),
    { month: 12, year: 2026 });
  for (const [m, y] of [
    [0, 2026], [13, 2026], [-1, 2026], [12.5, 2026], ['abc', 2026],
    ['12abc', 2026], [true, 2026], [12, 0], [12, 999], [12, 10000],
    [12, 'tahun'], [null, 2026], [12, null]
  ]) {
    assert.throws(() => payroll.validatePayrollPeriod(m, y),
      (e) => e.statusCode === 400, `${m}/${y}`);
  }
  const before = sqlite.prepare(
    'SELECT COUNT(*) AS c FROM payroll_slips').get().c;
  assert.throws(() => payroll.generateSlip('technician', 7, 13, 2026),
    (e) => e.statusCode === 400);
  assert.throws(() => payroll.generateAllSlips(0, 2026),
    (e) => e.statusCode === 400);
  assert.throws(() => payroll.getSlipsByPeriod('x', 2026),
    (e) => e.statusCode === 400);
  assert.throws(() => payroll.bulkApprove(12, 99),
    (e) => e.statusCode === 400);
  assert.throws(() => payroll.deleteSlipsByPeriod(12.5, 2026),
    (e) => e.statusCode === 400);
  assert.strictEqual(sqlite.prepare(
    'SELECT COUNT(*) AS c FROM payroll_slips').get().c, before);
  // Periode sah string dinormalkan integer saat tersimpan.
  payroll.generateSlip('technician', 7, '12', '2026');
  const slip = sqlite.prepare(
    'SELECT period_month, period_year FROM payroll_slips').get();
  assert.strictEqual(slip.period_month, 12);
  assert.strictEqual(slip.period_year, 2026);
  assert.strictEqual(payroll.getSlipsByPeriod(12, 2026).length, 1);
});

// ── #13 job soon logout cancel ──────────────────────────────
test('#13 logout membatalkan job periodik + job soon', () => {
  const worker = read(
    'android-app/app/src/main/java/net/gobes/billing/service/NotificationSyncWorker.kt');
  assert.match(worker, /scheduler\.cancel\(JOB_ID\)/);
  assert.match(worker, /scheduler\.cancel\(JOB_ID_SOON\)/);
  assert.match(worker,
    /getPendingJob\(JOB_ID\) == null &&\s*\n?\s*scheduler\.getPendingJob\(JOB_ID_SOON\) == null/);
});
