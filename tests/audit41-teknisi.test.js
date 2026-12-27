'use strict';
/* Audit41 TEKNISI (temuan 1-12). Perilaku nyata server
   (sqlite in-memory) + kontrak statis rute Add-WAN.
   BUKAN bukti HP fisik/live/MikroTik/ACS asli.
   Jalankan:
   NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit41-teknisi.test.js */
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
    (8,'tek8','x','Teknisi B','081200000002','utara',1),
    (9,'tek9','x','Teknisi C','081200000003','utara',1),
    (10,'tek10','x','Teknisi D','081200000004','utara',1),
    (11,'tek11','x','Teknisi Payroll','081200000005','utara',1),
    (13,'tek13','x','Teknisi GPS','081200000006','utara',1);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER);
  INSERT INTO collectors VALUES (3,'Kolektor A','081200000010',1);
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT,
    address TEXT DEFAULT '', package_id INTEGER, router_id INTEGER,
    pppoe_username TEXT, hotspot_username TEXT, onu_sn TEXT,
    genieacs_tag TEXT, mac_address TEXT, status TEXT DEFAULT 'active',
    lat TEXT, lng TEXT, odp_id INTEGER, olt_id INTEGER, pon_port TEXT);
  INSERT INTO customers
    (id,name,phone,area,pppoe_username,onu_sn,genieacs_tag)
    VALUES
    (1,'Pelanggan Satu','081200000101','utara','user-satu','SN-SATU','TAG-SATU'),
    (2,'Pelanggan Dua','081200000102','utara','user-dua','SN-DUA','TAG-DUA');
  CREATE TABLE routers (
    id INTEGER PRIMARY KEY, name TEXT, host TEXT, is_active INTEGER);
  INSERT INTO routers VALUES
    (1,'MikroTik PPPoE Utama','10.0.0.1',1),
    (2,'MikroTik Voucher','10.0.0.2',1);
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, olt_id INTEGER, pon_port TEXT);
  INSERT INTO odps VALUES (1,'ODP-01',NULL,'1');
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, subject TEXT,
    status TEXT, technician_id INTEGER, completed_at TEXT,
    created_at TEXT, updated_at TEXT, due_at TEXT,
    scheduled_at TEXT, priority TEXT DEFAULT 'normal',
    is_emergency INTEGER DEFAULT 0, emergency_group_id TEXT DEFAULT '',
    checklist_json TEXT);
  INSERT INTO tickets
    (id,customer_id,subject,status,technician_id,completed_at,
     created_at,updated_at,due_at) VALUES
    (60,1,'Open legacy',' Open ',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00','2026-12-25 20:00:00'),
    (61,1,'Proses legacy','In Progress',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00','2026-12-25 07:00:00'),
    (62,1,'Pending legacy',' Pending ',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00',''),
    (63,1,'Batal','cancelled',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00','2026-12-24 09:00:00'),
    (64,1,'Done legacy','done',7,'2026-12-24 15:00:00',
     '2026-12-24 08:00:00','2026-12-24 15:00:00',NULL),
    (65,1,'Resolved legacy',' Resolved ',7,'2026-12-24 16:00:00',
     '2026-12-24 08:00:00','2026-12-24 16:00:00',NULL),
    (66,1,'Status asing','waiting_vendor',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00','2026-12-24 09:00:00'),
    (67,1,'Status kosong','',7,NULL,
     '2026-12-24 08:00:00','2026-12-24 08:00:00','2026-12-24 09:00:00'),
    (68,1,'Pool open legacy',' OPEN ',NULL,NULL,
     '2026-12-25 07:00:00','2026-12-25 07:00:00',NULL);
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    check_in_lat TEXT, check_in_lng TEXT, check_in_note TEXT,
    check_in_photo TEXT, check_out_lat TEXT, check_out_lng TEXT,
    check_out_note TEXT, check_out_photo TEXT,
    work_duration_minutes INTEGER DEFAULT 0, status TEXT,
    duration_review_required INTEGER DEFAULT 0);
  INSERT INTO attendance
    (id,employee_type,employee_id,employee_name,check_in_time,
     check_out_time,work_duration_minutes,status) VALUES
    -- #1/#2: 7 aktif legacy kemarin; 8 aktif kemarin tertutup
    -- baris pulang hari ini; 9 checked_in tapi sudah pulang.
    (1,' Technician ',7,'Teknisi A','2026-12-24 23:00:00','   ',0,' Checked_In '),
    (2,'technician',8,'Teknisi B','2026-12-24 22:00:00','',0,'checked_in'),
    (3,'technician',8,'Teknisi B','2026-12-25 00:05:00',
     '2026-12-25 00:20:00',15,'checked_out'),
    (4,'technician',9,'Teknisi C','2026-12-25 01:00:00',
     '2026-12-25 02:00:00',60,' Checked_In '),
    (5,'technician',10,'Teknisi D','2026-12-25 06:00:00',NULL,0,'checked_in'),
    (6,'technician',13,'Teknisi GPS','2026-12-25 06:30:00',NULL,0,'checked_in'),
    -- #10 payroll 11: durasi negatif + hari lembur.
    (7,' Technician ',11,'Teknisi Payroll','2026-12-23 07:00:00',
     '2026-12-23 17:00:00',-600,'checked_out'),
    (8,'technician',11,'Teknisi Payroll','2026-12-24 07:00:00',
     '2026-12-24 17:00:00',600,'checked_out');
  CREATE TABLE collector_payment_requests (
    id INTEGER PRIMARY KEY, collector_id INTEGER, invoice_id INTEGER,
    customer_id INTEGER, amount INTEGER, note TEXT DEFAULT '',
    status TEXT, decided_by_role TEXT DEFAULT '',
    decided_by_name TEXT DEFAULT '', decided_note TEXT DEFAULT '',
    created_at TEXT, decided_at TEXT);
  CREATE TABLE payroll_settings (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    base_salary INTEGER, transport_allowance INTEGER,
    meal_allowance INTEGER, phone_allowance INTEGER,
    other_allowance INTEGER, other_allowance_note TEXT,
    absence_deduction_per_day INTEGER, bonus_per_ticket INTEGER,
    commission_percentage REAL, working_days_per_month INTEGER,
    updated_at TEXT);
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
  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY, date TEXT, category TEXT, amount INTEGER,
    description TEXT, payment_method TEXT, recorded_by_name TEXT,
    receipt_number TEXT);
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY, name TEXT, brand TEXT, model TEXT,
    unit TEXT, min_stock INTEGER DEFAULT 0);
  INSERT INTO inventory_items VALUES (1,'ONT','-','-','pcs',0);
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
    (10,1,' SN-A ',1,'Teknisi: A','with_technician',7),
    (11,1,'   ',5,'Teknisi: A','with_technician',7),
    (12,1,'SN-BAD',2,'Teknisi: A','with_technician',7),
    (13,1,'SN-DUP',1,'Gudang','available',NULL),
    (14,1,'SN-DUP',1,'Gudang','available',NULL);
  CREATE TABLE inventory_logs (
    id INTEGER PRIMARY KEY, item_id INTEGER, stock_id INTEGER,
    type TEXT, quantity INTEGER, remaining_stock INTEGER, actor TEXT,
    recipient TEXT, reference_no TEXT, note TEXT,
    ticket_id INTEGER, technician_id INTEGER, client_ref TEXT,
    stock_report_id INTEGER);
  CREATE TABLE tech_live_locations (
    technician_id INTEGER PRIMARY KEY, lat REAL, lng REAL,
    accuracy_m REAL, speed_mps REAL, heading_deg REAL,
    provider TEXT DEFAULT '', is_mock INTEGER,
    gps_integrity_status TEXT DEFAULT 'trusted',
    gps_integrity_reasons TEXT DEFAULT '[]',
    elapsed_realtime_ms INTEGER, heartbeat INTEGER,
    point_age_ms INTEGER,
    is_tracking INTEGER DEFAULT 1, recorded_at_ms INTEGER,
    received_at_ms INTEGER, battery_percent INTEGER,
    battery_charging INTEGER, updated_at TEXT);
`);
const loc = sqlite.prepare(
  'INSERT INTO tech_live_locations (technician_id,lat,lng,is_tracking,recorded_at_ms,received_at_ms,battery_percent,battery_charging) VALUES (?,?,?,?,?,?,?,?)');
// 8 segar baterai rendah, 9 segar (bukan kandidat),
// 10 future diterima 20 mnt lalu, 13 future baru diterima.
loc.run(8, -6.2, 106.8, 1, NOW_MS, NOW_MS, 15, 0);
loc.run(9, -6.2, 106.8, 1, NOW_MS, NOW_MS, 15, 0);
loc.run(10, -6.2, 106.8, 1, NOW_MS + 2 * 3600000, NOW_MS - 20 * 60000, 15, 0);
loc.run(13, -6.2, 106.8, 1, NOW_MS + 2 * 3600000, NOW_MS, 90, 0);
loc.run(7, -6.2, 106.8, 1, NOW_MS, NOW_MS, 90, 0);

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

const packages = [
  { id: 2, name: 'Paket Aktif', price: 150000, is_active: 1, router_id: null }
];
let secretShouldFail = false;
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
      getCurrentDateInTimezone: () => new Date(NOW_MS),
      formatDateLocal: () => '25 Desember 2026',
      parseDateInTimezone: (v) => {
        if (!v) return null;
        const raw = String(v).trim().replace(' ', 'T');
        const d = new Date(/Z|[+-]\d{2}:?\d{2}$/.test(raw)
          ? raw : raw + '+07:00');
        return Number.isNaN(d.getTime()) ? null : d;
      }
    };
  }
  if (/config\/database$/.test(request)) return dbStub;
  if (request === './customerService') {
    return {
      getAllPackages: () => packages,
      getCustomerById: (id) =>
        sqlite.prepare('SELECT * FROM customers WHERE id = ?').get(id),
      createCustomer: (d) => sqlite.prepare(
        `INSERT INTO customers (name,phone,area,address,package_id,
           router_id,pppoe_username,genieacs_tag,status,odp_id,olt_id,pon_port)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(d.name, d.phone, d.area, d.address, d.package_id,
          d.router_id, d.pppoe_username, d.genieacs_tag, d.status,
          d.odp_id, d.olt_id, d.pon_port)
    };
  }
  if (request === './billingService') {
    return { ensureCurrentInvoice: () => true,
      getInvoiceById: () => null, getUnpaidInvoicesByCustomerId: () => [] };
  }
  if (request === './mikrotikService') {
    return {
      voucherRouterInfo: () => ({
        voucherRouter: { id: 2, name: 'MikroTik Voucher' },
        pppoeRouter: { id: 1, name: 'MikroTik PPPoE Utama' },
        voucherRouters: [{ id: 2, name: 'MikroTik Voucher' }],
        pppoeRouters: [{ id: 1, name: 'MikroTik PPPoE Utama' }]
      }),
      createPppoeSecret: async () => {
        if (secretShouldFail) throw new Error('router tidak terjangkau');
        return true;
      }
    };
  }
  if (request === './customerDeviceService') return {};
  if (request === './agentService') return { getAllAgents: () => [] };
  if (/acsServerService$/.test(request)) {
    return { isBuiltinAcsEnabled: () => false,
      createBuiltinTask: () => ({ success: false }) };
  }
  if (/telegramGuard$/.test(request)) {
    return { enqueueNow: () => ({ queued: true }),
      enqueue: () => ({ queued: true }), start: () => {} };
  }
  if (/techWaNotifyService$/.test(request)) {
    return new Proxy({}, { get: () => () => ({ whatsappQueued: 0 }) });
  }
  if (/moneyAudit34Service$/.test(request)) {
    return { assertNotMaintenance: () => true };
  }
  return origLoad.call(this, request, ...args);
};

const attendance = require('../services/attendanceService');
const guard = require('../utils/techAudit32Guard');
const nocIdentity = require('../utils/nocOntIdentity');
const ticketAge = require('../utils/ticketAgeReminder');
const techService = require('../services/techService');
const payroll = require('../services/payrollService');
const dailyAdmin = require('../services/techDailyAdminReportService');
const stockReports = require('../services/techStockReportService')._withDb(dbStub);
const gpsAlert = require('../services/techGpsAlertService')._withDb(dbStub);
const battery = require('../services/techBatteryService')._withDb(dbStub);
const techLocation = require('../services/techLocationService')._withDb(dbStub);
const cindy = require('../services/adminAiTools');

// ── #1 sesi absen legacy inti ───────────────────────────────
test('#1 status/checkout kosong legacy = sesi aktif inti', () => {
  const active = attendance.getActiveAttendance('technician', 7);
  assert.strictEqual(active.id, 1);
  assert.strictEqual(active.status, 'checked_in');
  assert.strictEqual(active.check_out_time, null);
  const state = attendance.getAttendanceSessionState('technician', 7);
  assert.strictEqual(state.checkedIn, true);
  assert.strictEqual(state.tasksLocked, false);
  assert.strictEqual(state.previousDaySession, true);
  assert.throws(() => attendance.checkIn({
    employee_type: 'technician', employee_id: 7,
    employee_name: 'Teknisi A', lat: '', lng: ''
  }), /sudah absen masuk/);
  // 9 checked_in tetapi checkout terisi bukan aktif.
  assert.strictEqual(attendance.getActiveAttendance('technician', 9), null);
  assert.strictEqual(
    attendance.getTodayAttendance('technician', 9).status, 'checked_out');
});

// ── #2 kandidat GPS/baterai sesi aktif ──────────────────────
test('#2 GPS/baterai kandidat hanya sesi aktif terakhir', () => {
  const gpsEmitsAll = [];
  const gps = gpsAlert.evaluateAll(NOW_MS, (e) => gpsEmitsAll.push(e));
  assert.ok(gpsEmitsAll.some((e) =>
    e.dedupeKey.startsWith('tech_gps_off:10:2:')),
    'future legacy diterima lama dieskalasi kritis sekali');
  const gpsIds = gps.map((r) => r.technician_id);
  assert.ok(gpsIds.includes(8), 'sesi aktif 8 tidak tertutup baris pulang');
  assert.ok(!gpsIds.includes(9), '9 sudah pulang bukan kandidat GPS');
  const battEmits = [];
  const batt = battery.evaluateAll(NOW_MS, (e) => battEmits.push(e));
  assert.ok(batt.some((r) => r.technician_id === 8 && r.level === 1));
  assert.ok(!batt.some((r) => r.technician_id === 9));
});

// ── #3 GPS masa depan legacy ────────────────────────────────
test('#3 titik future legacy tidak online/mengunci/eskalasi basi', () => {
  const gpsEmits = [];
  const ten = gpsAlert.evaluateTechnician(10, NOW_MS,
    (e) => gpsEmits.push(e));
  assert.strictEqual(ten.level, 2);
  assert.strictEqual(ten.phase, 'already_notified',
    'sudah kritis di #2, anti-spam tidak emit ulang');
  assert.strictEqual(gpsEmits.length, 0);
  const thirteen = gpsAlert.evaluateTechnician(13, NOW_MS, () => {
    throw new Error('future baru diterima tidak boleh emit');
  });
  assert.strictEqual(thirteen.phase, 'future_point');
  const listed = techLocation.listLive(NOW_MS)
    .find((t) => t.technician_id === 13);
  assert.strictEqual(listed.gps_status, 'future');
  assert.strictEqual(listed.checked_in, true);
  // Titik baru sah diterima, tidak dikunci future legacy.
  const recorded = techLocation.record(13,
    { lat: -6.21, lng: 106.81, recordedAtMs: NOW_MS }, NOW_MS);
  assert.strictEqual(recorded.accepted, true);
  assert.strictEqual(recorded.location.status, 'online');
});

// ── #4 laporan stok serial ──────────────────────────────────
test('#4 serial qty>1/whitespace/duplikat laporan stok', () => {
  const base = { technicianId: 7, technicianName: 'Teknisi A',
    stockUsage: 'used', requirePhoto: false, note: 'pasang ONT' };
  const bySerial = stockReports.create({ ...base,
    clientReportId: 'a41-serial',
    items: [{ serialNumber: 'sn-a', quantity: 1 }] });
  assert.strictEqual(bySerial.items.length, 1);
  assert.strictEqual(sqlite.prepare(
    'SELECT status FROM inventory_stock WHERE id = 10').get().status,
    'assigned');
  const whitespace = stockReports.create({ ...base,
    clientReportId: 'a41-whitespace',
    items: [{ stockId: 11, quantity: 2 }] });
  assert.strictEqual(whitespace.items.length, 1);
  assert.strictEqual(sqlite.prepare(
    'SELECT quantity FROM inventory_stock WHERE id = 11').get().quantity, 3);
  const reportsBefore = sqlite.prepare(
    'SELECT COUNT(*) c FROM tech_stock_reports').get().c;
  assert.throws(() => stockReports.create({ ...base,
    clientReportId: 'a41-bad',
    items: [{ stockId: 12, quantity: 1 }] }), /satu serial wajib 1 unit/);
  assert.strictEqual(sqlite.prepare(
    'SELECT quantity, status FROM inventory_stock WHERE id = 12')
    .get().quantity, 2);
  assert.throws(() => stockReports.create({ ...base,
    clientReportId: 'a41-dup',
    items: [{ serialNumber: 'SN-DUP', quantity: 1 }] }), /data ganda/);
  assert.strictEqual(sqlite.prepare(
    'SELECT COUNT(*) c FROM tech_stock_reports').get().c, reportsBefore,
    'laporan gagal rollback utuh');
});

// ── #5 Cindy quick-provision ────────────────────────────────
test('#5 Cindy ringkasan serial/SSID/nomor valid + snapshot', async () => {
  const propose = cindy._internals.resolveToolProposal;
  const base = { name: 'Budi Baru', phone: '+62 812-0000-0999',
    packageName: 'Paket Aktif', serialNumber: 'ztegcb86524a',
    wifiSsid: 'Budi_Net', wifiPassword: 'sandi-wifi-123',
    pppoeUser: 'budi-baru', pppoePass: 'sandi-eksplisit' };
  assert.match(propose('quick_provision_customer_ont',
    { ...base, phone: '12345' }).error, /nomor WhatsApp.*valid/);
  assert.match(propose('quick_provision_customer_ont',
    { ...base, serialNumber: 'SN ADA SPASI' }).error, /Serial Number ONT tidak valid/);
  assert.match(propose('quick_provision_customer_ont',
    { ...base, wifiSsid: 'X'.repeat(33) }).error, /32 byte/);
  assert.match(propose('quick_provision_customer_ont',
    { ...base, serialNumber: '' }).error, /tanpa Serial Number/);
  assert.match(propose('quick_provision_customer_ont',
    { ...base, wifiPassword: 'pendek' }).error, /8-63/);
  const ok = propose('quick_provision_customer_ont', base);
  assert.ok(!ok.error, ok.error);
  assert.match(ok.summary, /HP 081200000999/);
  assert.match(ok.summary, /serial ONT ZTEGCB86524A/);
  assert.match(ok.summary, /SSID WiFi Budi_Net/);
  // Tanpa konteks admin asli ringkasan tetap tersamar; admin
  // utama (Imam 2026-12-27) password WiFi+PPPoE utuh persis.
  assert.ok(!ok.summary.includes('sandi-wifi-123'),
    'password WiFi tidak tampil di ringkasan non-admin');
  assert.ok(!ok.summary.includes('sandi-eksplisit'),
    'password PPPoE tidak tampil di ringkasan non-admin');
  const ctx = { role: 'admin', adminName: 'Owner' };
  const okAdmin = propose('quick_provision_customer_ont', base, ctx);
  assert.ok(!okAdmin.error, okAdmin.error);
  assert.ok(okAdmin.summary.includes('sandi-wifi-123'),
    'password WiFi utuh di ringkasan admin utama');
  assert.ok(okAdmin.summary.includes('sandi-eksplisit'),
    'password PPPoE utuh di ringkasan admin utama');
  assert.strictEqual(ok.args.__resolvedSnapshot.packageName, 'Paket Aktif');
  assert.strictEqual(ok.args.__resolvedSnapshot.packagePrice, 150000);
  // Harga berubah sesudah usulan: konfirmasi ditolak.
  const proposalText = await cindy.executeAdminTool(
    'quick_provision_customer_ont', base, ctx);
  const code = /KONFIRMASI ([A-Z0-9]+)/.exec(proposalText)[1];
  packages[0].price = 175000;
  const changed = await cindy.confirmPendingAdminTool(code, ctx);
  packages[0].price = 150000;
  assert.match(changed, /nama\/harga.*sudah berubah/);
  assert.strictEqual(sqlite.prepare(
    "SELECT COUNT(*) c FROM customers WHERE pppoe_username = 'budi-baru'")
    .get().c, 0);
  // Secret gagal = SEBAGIAN, bukan BERHASIL.
  secretShouldFail = true;
  const p2 = await cindy.executeAdminTool(
    'quick_provision_customer_ont', base, ctx);
  const code2 = /KONFIRMASI ([A-Z0-9]+)/.exec(p2)[1];
  const partial = await cindy.confirmPendingAdminTool(code2, ctx);
  secretShouldFail = false;
  assert.match(partial, /SEBAGIAN: AKTIVASI/);
  assert.ok(partial.includes('sandi-wifi-123'),
    'hasil SEBAGIAN admin utama: password WiFi utuh');
  assert.ok(partial.includes('sandi-eksplisit'),
    'hasil SEBAGIAN admin utama: password PPPoE utuh');
  const cust = sqlite.prepare(
    "SELECT phone, genieacs_tag FROM customers WHERE pppoe_username = 'budi-baru'")
    .get();
  assert.strictEqual(cust.phone, '081200000999');
  assert.strictEqual(cust.genieacs_tag, 'ZTEGCB86524A');
});

// ── #6 mapping secret pelanggan+AP + tag customer_id ────────
test('#6 secret pelanggan+AP ambigu, tag customer_id bukti', () => {
  const customers = sqlite.prepare(
    'SELECT * FROM customers WHERE id IN (1,2)').all();
  const index = nocIdentity.buildOntIdentityIndex({
    customers,
    apProfiles: [{ secret_name: 'user-satu',
      location_name: 'Dusun A', seller_name: 'Seller A' }],
    secretNames: ['user-satu', 'user-dua']
  });
  assert.strictEqual(nocIdentity.resolveOntIdentity(
    { pppoeUsername: 'user-satu' }, index).ambiguous, true,
    'secret pelanggan + AP tidak boleh pelanggan menang diam-diam');
  assert.strictEqual(nocIdentity.resolveOntIdentity(
    { pppoeUsername: 'user-dua', tags: ['customer_1'] }, index)
    .ambiguous, true);
  const byTag = nocIdentity.resolveOntIdentity(
    { tags: ['customer_2'] }, index);
  assert.strictEqual(byTag.customerId, 2);
  assert.strictEqual(byTag.matchedBy, 'tag_customer_id');
  assert.strictEqual(nocIdentity.resolveOntIdentity(
    { tags: ['customer_999'] }, index).ambiguous, true);
});

// ── #7 Add-WAN Enable vendor + verifikasi eksternal ────────
test('#7 Enable vendor ditulis+diverifikasi, eksternal getParameterValues', () => {
  const plan = guard.addWanWifiParamValues({
    1: { Channel: { _value: 6 }, Enable: { _value: true },
         X_HW_Enable: { _value: false } }
  }, { configureWifi: true, wifiSsid24: 'Gobes24' });
  assert.deepStrictEqual(plan.unknownEnableBands, ['2,4GHz']);
  assert.ok(plan.values.some((v) =>
    v[0].endsWith('WLANConfiguration.1.X_HW_Enable') && v[1] === true));
  assert.ok(plan.verifyNames.some((n) =>
    n.endsWith('WLANConfiguration.1.X_HW_Enable')));
  for (const route of ['routes/acsPortal.js', 'routes/techPortal.js']) {
    const src = read(route);
    assert.match(src, /verifikasi hasil provisioning/, route);
    assert.match(src, /name: 'getParameterValues'/, route);
    assert.match(src, /wifiPlan\.verifyNames/, route);
  }
});

// ── #8 tiket aktif legacy statistik/scanner ─────────────────
test('#8 statistik/scanner hanya tiket aktif legacy sah', () => {
  const stats = techService.getTechStats(7);
  assert.strictEqual(stats.assigned, 3);
  assert.strictEqual(stats.inProgress, 1);
  assert.strictEqual(stats.pending, 1);
  assert.strictEqual(stats.resolved, 2);
  assert.strictEqual(stats.open, 1);
  assert.deepStrictEqual(
    techService.getAssignedTickets(7).map((t) => t.id).sort(),
    [60, 61, 62]);
  assert.deepStrictEqual(
    techService.getOpenTickets(7).map((t) => t.id), [68]);
  const stale = ticketAge.listStaleTickets(dbStub);
  assert.deepStrictEqual(stale.map((t) => t.id).sort(), [60, 61, 62]);
});

// ── #9 report overdue/stok status ───────────────────────────
test('#9 report overdue jujur + status stok legacy', () => {
  sqlite.exec(`
    INSERT INTO tech_stock_reports
      (technician_id, usage_status, status, created_at)
      VALUES
      (7,' Used ',' Pending ','2026-12-25 07:00:00'),
      (7,'none','','2026-12-25 07:30:00'),
      (7,'used',' Rejected ','2026-12-25 07:45:00')`);
  const report = dailyAdmin.collectDailyAdminReport('2026-12-25');
  assert.strictEqual(report.totals.ticketsOpen, 3, 'open 60+62+pool 68');
  assert.strictEqual(report.totals.ticketsInProgress, 1);
  assert.strictEqual(report.totals.ticketsOverdue, 1,
    'hanya due 07.00; due 20.00 nanti + due kosong bukan terlambat');
  const tech7 = report.technicians.find((t) => t.id === 7);
  assert.strictEqual(tech7.stock.usedReports, 3);
  assert.strictEqual(tech7.stock.noneReports, 1);
  assert.strictEqual(tech7.stock.pendingReports, 4,
    '2 laporan nyata + Pending legacy + status kosong');
  assert.strictEqual(report.totals.stockPendingTotal, 4);
});

// ── #10 payroll negatif/durasi/employee_type ────────────────
test('#10 payroll negatif ditolak, durasi negatif review, type legacy', () => {
  assert.throws(() => payroll.upsertPayrollSetting({
    employee_type: 'technician', employee_id: 11,
    base_salary: -1000, working_days_per_month: 26
  }), /tidak boleh negatif/);
  assert.throws(() => payroll.upsertPayrollSetting({
    employee_type: 'manager', employee_id: 11, base_salary: 1000
  }), /Tipe pegawai/);
  payroll.upsertPayrollSetting({
    employee_type: ' Technician ', employee_id: 11,
    base_salary: 1000000, working_days_per_month: 26
  });
  assert.ok(payroll.getPayrollSetting('technician', 11));
  const data = payroll.getAttendanceData(' Technician ', 11, 12, 2026);
  assert.strictEqual(data.workingDays, 2);
  assert.strictEqual(data.totalMinutes, 600,
    'durasi -600 tidak mengurangi hari lain');
  assert.strictEqual(data.overtimeMinutes, 120);
  assert.strictEqual(data.durationReviewDays, 1);
  const slipId = payroll.generateSlip(' Technician ', 11, 12, 2026);
  const slip = payroll.getSlipById(slipId);
  assert.strictEqual(slip.employee_type, 'technician');
  assert.strictEqual(slip.overtime_bonus, 30000);
  assert.match(slip.notes, /PERLU REVIEW DURASI/);
  assert.throws(() => payroll.generateSlip('technician', 11, 12, 2026),
    /sudah ada/);
  assert.throws(() => payroll.updateSlip(slipId,
    { other_deduction: -50000 }), /tidak boleh negatif/);
  assert.throws(() => payroll.updateSlipDeductions(slipId, -1, 'x'),
    /tidak boleh negatif/);
});

// ── #11 hapus absensi ID/stop GPS ───────────────────────────
test('#11 hapus absensi ID persis + stop GPS sesi aktif', () => {
  assert.throws(() => attendance.deleteAttendance(9999),
    (e) => e.statusCode === 404);
  assert.throws(() => attendance.deleteAttendance('6abc'),
    (e) => e.statusCode === 404);
  assert.ok(attendance.getActiveAttendance('technician', 13));
  const deleted = attendance.deleteAttendance(6);
  assert.strictEqual(deleted.changes, 1);
  assert.strictEqual(sqlite.prepare(
    'SELECT is_tracking FROM tech_live_locations WHERE technician_id = 13')
    .get().is_tracking, 0);
  // Checkout legacy 7 juga menghentikan GPS.
  const out = attendance.checkOut(1, { lat: '', lng: '' });
  assert.strictEqual(out.changes, 1);
  assert.strictEqual(attendance.getActiveAttendance('technician', 7), null);
  assert.strictEqual(sqlite.prepare(
    'SELECT is_tracking FROM tech_live_locations WHERE technician_id = 7')
    .get().is_tracking, 0);
});

// ── #12 notifikasi kolektor decided_at kosong ──────────────
test('#12 keputusan kolektor decided_at kosong ternotifikasi', async () => {
  const adminNotify = require('../services/adminNotifyService');
  const nowText = new Date().toLocaleString('sv-SE',
    { timeZone: 'Asia/Jakarta' }).replace('T', ' ');
  sqlite.prepare(`INSERT INTO collector_payment_requests
    (id,collector_id,invoice_id,customer_id,amount,status,created_at,decided_at)
    VALUES (1,3,1,1,50000,'approved',?,'')`).run(nowText);
  await adminNotify.scanOnce(Date.now());
  assert.strictEqual(sqlite.prepare(
    "SELECT COUNT(*) c FROM admin_notifications WHERE dedupe_key LIKE 'collector_deposit:%'")
    .get().c, 0, 'baseline riwayat tidak dibunyikan');
  sqlite.prepare(`INSERT INTO collector_payment_requests
    (id,collector_id,invoice_id,customer_id,amount,status,created_at,decided_at)
    VALUES (2,3,2,1,70000,' Approved ',?,'   ')`).run(nowText);
  await adminNotify.scanOnce(Date.now() + 1000);
  const rows = sqlite.prepare(
    "SELECT dedupe_key, type FROM admin_notifications WHERE dedupe_key LIKE 'collector_deposit:%'")
    .all();
  assert.deepStrictEqual(rows.map((r) => r.dedupe_key),
    ['collector_deposit:2:approved']);
  await adminNotify.scanOnce(Date.now() + 2000);
  assert.strictEqual(sqlite.prepare(
    "SELECT COUNT(*) c FROM admin_notifications WHERE dedupe_key LIKE 'collector_deposit:%'")
    .get().c, 1, 'tidak dobel');
});
