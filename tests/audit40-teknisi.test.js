'use strict';
/* Audit40 TEKNISI (temuan 1-9). Perilaku nyata server
   (sqlite in-memory) + kontrak statis rute.
   BUKAN bukti HP fisik/live/MikroTik/ACS asli.
   Jalankan:
   NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/audit40-teknisi.test.js */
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
    (9,'tek9','x','Teknisi Nonaktif','081200000003','utara',0),
    (10,'tek10','x','Teknisi Zombie','081200000004','utara',1),
    (11,'tek11','x','Teknisi Payroll','081200000005','utara',1),
    (13,'tek13','x','Teknisi Baterai','081200000006','utara',1);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, is_active INTEGER);
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY, name TEXT, phone TEXT, area TEXT,
    address TEXT DEFAULT '', package_id INTEGER, router_id INTEGER,
    pppoe_username TEXT, hotspot_username TEXT, onu_sn TEXT,
    genieacs_tag TEXT, mac_address TEXT, status TEXT DEFAULT 'active',
    lat TEXT, lng TEXT);
  INSERT INTO customers
    (id,name,phone,area,pppoe_username,onu_sn,genieacs_tag,mac_address)
    VALUES
    (1,'Pelanggan Satu','081200000101','utara','user-satu','SN-SATU',
     'TAG-SATU','AA:BB:CC:DD:EE:01'),
    (2,'Pelanggan Dua','081200000102','utara','user-dua','SN-DUA',
     'TAG-DUA','AA:BB:CC:DD:EE:02');
  CREATE TABLE routers (
    id INTEGER PRIMARY KEY, name TEXT, host TEXT, is_active INTEGER);
  INSERT INTO routers VALUES
    (1,'MikroTik PPPoE Utama','10.0.0.1',1),
    (2,'MikroTik Voucher','10.0.0.2',1);
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, olt_id INTEGER, pon_port TEXT);
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY, customer_id INTEGER, subject TEXT,
    status TEXT, technician_id INTEGER, completed_at TEXT,
    created_at TEXT, updated_at TEXT);
  INSERT INTO tickets VALUES
    (60,1,'Selesai kosong',' Resolved ',7,'',
     '2026-12-24 08:00:00','2026-12-24 16:00:00'),
    (61,1,'Selesai tanpa teknisi','done',NULL,'2026-12-24 15:00:00',
     '2026-12-24 08:00:00','2026-12-24 15:00:00'),
    (62,1,'Selesai nonaktif','closed',9,'2026-12-24 14:00:00',
     '2026-12-24 08:00:00','2026-12-24 14:00:00'),
    (70,1,'Terbuka','open',7,NULL,
     '2026-12-25 07:00:00','2026-12-25 07:00:00'),
    (71,1,'Menunggu','pending',NULL,NULL,
     '2026-12-25 07:00:00','2026-12-25 07:00:00'),
    (72,1,'Proses nonaktif',' In_Progress ',9,NULL,
     '2026-12-25 07:00:00','2026-12-25 07:00:00'),
    (73,1,'Batal','cancelled',7,NULL,
     '2026-12-25 07:00:00','2026-12-25 07:00:00');
  CREATE TABLE attendance (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    employee_name TEXT, check_in_time TEXT, check_out_time TEXT,
    work_duration_minutes INTEGER DEFAULT 0, status TEXT,
    duration_review_required INTEGER DEFAULT 0);
  INSERT INTO attendance VALUES
    -- Payroll 11: 24 Des normal 720 (lembur 240), 23 Des
    -- durasi review 1500 (lembur tertahan 960).
    (1,'technician',11,'Teknisi Payroll','2026-12-24 07:00:00',
     '2026-12-24 19:00:00',720,'checked_out',0),
    (2,'technician',11,'Teknisi Payroll','2026-12-23 07:00:00',
     '2026-12-23 23:00:00',1500,'checked_out',1),
    -- Absen 25 Des: 7 kemarin aktif checkout '', 8 ganda
    -- aktif, 9 nonaktif, 10 zombie 20 Des, 13 hari ini.
    (3,'technician',7,'Teknisi A','2026-12-24 23:00:00','',0,' Checked_In ',0),
    (4,'technician',8,'Teknisi B','2026-12-25 00:05:00',
     '2026-12-25 00:20:00',15,'checked_out',0),
    (5,'technician',8,'Teknisi B','2026-12-25 00:30:00',NULL,0,'checked_in',0),
    (6,'technician',9,'Teknisi Nonaktif','2026-12-25 01:00:00',
     NULL,0,'checked_in',0),
    (7,'technician',10,'Teknisi Zombie','2026-12-20 07:00:00',
     NULL,0,'checked_in',0),
    (8,'technician',13,'Teknisi Baterai','2026-12-25 07:00:00',
     NULL,0,'checked_in',0);
  CREATE TABLE collector_payment_requests (
    id INTEGER PRIMARY KEY, collector_id INTEGER, amount INTEGER,
    status TEXT, created_at TEXT, decided_at TEXT);
  INSERT INTO collector_payment_requests VALUES
    (1,3,50000,'approved','2026-12-10 10:00:00',''),
    (2,3,70000,'approved','2026-12-11 10:00:00','   '),
    (3,3,90000,'approved','2027-01-02 10:00:00','');
  CREATE TABLE payroll_settings (
    id INTEGER PRIMARY KEY, employee_type TEXT, employee_id INTEGER,
    base_salary INTEGER, transport_allowance INTEGER,
    meal_allowance INTEGER, phone_allowance INTEGER,
    other_allowance INTEGER, other_allowance_note TEXT,
    absence_deduction_per_day INTEGER, bonus_per_ticket INTEGER,
    commission_percentage REAL, working_days_per_month INTEGER);
  INSERT INTO payroll_settings VALUES
    (1,'technician',11,1000000,0,0,0,0,'',0,0,0,26);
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
  INSERT INTO payroll_slips
    (id,employee_type,employee_id,employee_name,period_month,
     period_year,net_salary,status) VALUES
    (101,'technician',7,'Teknisi A',12,2026,100000,'approved'),
    (102,'technician',8,'Teknisi B',12,2026,200000,'approved'),
    (103,'technician',7,'Teknisi A',1,2027,300000,'approved'),
    (104,'technician',7,'Teknisi A',2,2027,400000,'approved'),
    (105,'technician',8,'Teknisi B',2,2027,500000,'approved');
  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY, date TEXT, category TEXT, amount INTEGER,
    description TEXT, payment_method TEXT, recorded_by_name TEXT,
    receipt_number TEXT);
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY, name TEXT, brand TEXT, model TEXT,
    unit TEXT, min_stock INTEGER DEFAULT 0);
  INSERT INTO inventory_items VALUES
    (1,'ONT','-','-','pcs',0),(2,'Kabel','-','-','meter',0);
  CREATE TABLE inventory_stock (
    id INTEGER PRIMARY KEY, item_id INTEGER, serial_number TEXT,
    quantity INTEGER, condition TEXT DEFAULT 'new', location TEXT,
    status TEXT, holder_technician_id INTEGER, price INTEGER DEFAULT 0,
    supplier TEXT DEFAULT '', note TEXT DEFAULT '',
    created_at TEXT DEFAULT '2026-12-25 00:00:00',
    updated_at TEXT DEFAULT '2026-12-25 00:00:00');
  INSERT INTO inventory_stock
    (id,item_id,serial_number,quantity,location,status,holder_technician_id)
    VALUES
    (10,1,'SN-A',1,'Teknisi: A','with_technician',7),
    (11,1,NULL,2,'Teknisi: A','with_technician',7),
    (12,1,'SN-BAD',2,'Teknisi: A','with_technician',7),
    (13,2,NULL,5,'Teknisi: A','with_technician',7);
  CREATE TABLE inventory_logs (
    id INTEGER PRIMARY KEY, item_id INTEGER, stock_id INTEGER,
    type TEXT, quantity INTEGER, remaining_stock INTEGER, actor TEXT,
    recipient TEXT, reference_no TEXT, note TEXT,
    technician_id INTEGER, client_ref TEXT);
  CREATE TABLE tech_live_locations (
    technician_id INTEGER PRIMARY KEY, lat REAL, lng REAL,
    is_tracking INTEGER DEFAULT 1, recorded_at_ms INTEGER,
    received_at_ms INTEGER, battery_percent INTEGER,
    battery_charging INTEGER);
`);
sqlite.prepare(`INSERT INTO tech_live_locations VALUES
  (13,-6.2,106.8,1,?,?,15,0)`).run(NOW_MS - 20 * 60000, NOW_MS - 20 * 60000);
sqlite.prepare(`INSERT INTO tech_live_locations VALUES
  (10,-6.2,106.8,1,?,?,15,0)`).run(NOW_MS, NOW_MS);
sqlite.prepare(`INSERT INTO tech_live_locations VALUES
  (8,-6.2,106.8,1,?,?,80,0)`).run(NOW_MS + 10 * 60000, NOW_MS);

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

// Stub Cindy: paket/router/secret terkendali, tanpa rahasia asli.
const packages = [
  { id: 1, name: 'Paket Nonaktif', price: 100000, is_active: 0, router_id: null },
  { id: 2, name: 'Paket Aktif', price: 150000, is_active: 1, router_id: null },
  { id: 3, name: 'Paket Router Voucher', price: 120000, is_active: 1, router_id: 2 }
];
let secretShouldFail = false;
const secretCalls = [];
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
           router_id,pppoe_username,status)
         VALUES (?,?,?,?,?,?,?,?)`)
        .run(d.name, d.phone, d.area, d.address, d.package_id,
          d.router_id, d.pppoe_username, d.status)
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
      createPppoeSecret: async (o) => {
        secretCalls.push({ username: o.username, routerId: o.routerId,
          profile: o.profile });
        if (secretShouldFail) throw new Error('router tidak terjangkau');
        return true;
      }
    };
  }
  if (request === './customerDeviceService') return {};
  if (request === './agentService') return { getAllAgents: () => [] };
  if (/moneyAudit34Service$/.test(request)) {
    return { assertNotMaintenance: () => true };
  }
  return origLoad.call(this, request, ...args);
};

const guard = require('../utils/techAudit32Guard');
const nocIdentity = require('../utils/nocOntIdentity');
const payroll = require('../services/payrollService');
const briefing = require('../services/morningBriefingService');
const dailyAdmin = require('../services/techDailyAdminReportService');
const stockTransfers = require('../services/techStockTransferService')
  ._withDb(dbStub);
const gpsAlert = require('../services/techGpsAlertService')._withDb(dbStub);
const battery = require('../services/techBatteryService')._withDb(dbStub);
const cindy = require('../services/adminAiTools');

// ── #1 stok transfer serial campuran ────────────────────────
test('#1 serial campuran: tanpa stockId hanya non-serial, gagal jujur', () => {
  stockTransfers.ensureSchema();
  const before = sqlite.prepare(
    'SELECT COUNT(*) c FROM tech_stock_transfers').get().c;
  assert.throws(() => stockTransfers.create({
    fromTechnicianId: 7, toTechnicianId: 8,
    items: [{ itemId: 1, quantity: 3 }]
  }), /campuran.*tanpa serial bebas hanya 2/);
  assert.strictEqual(sqlite.prepare(
    'SELECT COUNT(*) c FROM tech_stock_transfers').get().c, before,
    'transfer campuran mustahil tidak dibuat');
  // Non-serial 2 berpindah, serial tetap di pengirim.
  const t1 = stockTransfers.create({
    fromTechnicianId: 7, toTechnicianId: 8,
    items: [{ itemId: 1, quantity: 2 }] });
  stockTransfers.decide(t1.id,
    { decision: 'accepted', actorTechnicianId: 8 });
  assert.strictEqual(sqlite.prepare(
    'SELECT holder_technician_id h FROM inventory_stock WHERE id = 11')
    .get().h, 8);
  assert.strictEqual(sqlite.prepare(
    'SELECT holder_technician_id h FROM inventory_stock WHERE id = 10')
    .get().h, 7);
  // Serial dipilih stockId: unit itu yang berpindah.
  const t2 = stockTransfers.create({
    fromTechnicianId: 7, toTechnicianId: 8,
    items: [{ stockId: 10, quantity: 1 }] });
  stockTransfers.decide(t2.id,
    { decision: 'accepted', actorTechnicianId: 8 });
  assert.strictEqual(sqlite.prepare(
    'SELECT holder_technician_id h FROM inventory_stock WHERE id = 10')
    .get().h, 8);
  // Baris serial qty>1 lama: gagal jujur, tetap pending.
  const t3 = stockTransfers.create({
    fromTechnicianId: 7, toTechnicianId: 8,
    items: [{ stockId: 12, quantity: 1 }] });
  assert.throws(() => stockTransfers.decide(t3.id,
    { decision: 'accepted', actorTechnicianId: 8 }), /satu serial/);
  assert.strictEqual(stockTransfers.get(t3.id).status, 'pending');
  assert.strictEqual(sqlite.prepare(
    'SELECT holder_technician_id h FROM inventory_stock WHERE id = 12')
    .get().h, 7);
  // Stok menyusut sesudah pending: terima gagal, tidak
  // accepted tanpa barang berpindah.
  const t4 = stockTransfers.create({
    fromTechnicianId: 7, toTechnicianId: 8,
    items: [{ itemId: 2, quantity: 3 }] });
  sqlite.exec('UPDATE inventory_stock SET quantity = 1 WHERE id = 13');
  assert.throws(() => stockTransfers.decide(t4.id,
    { decision: 'accepted', actorTechnicianId: 8 }), /tidak bisa diterima|tetap pending/);
  assert.strictEqual(stockTransfers.get(t4.id).status, 'pending');
});

// ── #2 Cindy pasang baru ────────────────────────────────────
test('#2 Cindy paket aktif/router PPPoE/password eksplisit ringkasan', async () => {
  const propose = cindy._internals.resolveToolProposal;
  const base = { name: 'Budi Baru', phone: '081200000999',
    packageName: 'Paket Aktif', pppoeUsername: 'budi-baru',
    pppoePassword: 'sandi-eksplisit' };
  assert.match(propose('add_customer',
    { ...base, packageName: 'Paket Nonaktif' }).error, /Paket aktif/);
  assert.match(propose('add_customer',
    { ...base, packageName: '' }).error, /paket aktif/);
  assert.match(propose('add_customer',
    { ...base, pppoePassword: '' }).error, /Password PPPoE wajib/);
  assert.match(propose('add_customer',
    { ...base, pppoePassword: 'budi-baru' }).error, /tidak boleh sama/);
  assert.match(propose('add_customer',
    { ...base, packageName: 'Paket Router Voucher' }).error, /Voucher/);
  const ok = propose('add_customer', base);
  assert.ok(!ok.error, ok.error);
  assert.match(ok.summary, /Paket Aktif.*status: aktif/);
  assert.match(ok.summary, /MikroTik PPPoE ID 1/);
  assert.match(ok.summary, /password eksplisit/);
  // Tanpa konteks admin asli ringkasan tetap tersamar; admin
  // utama (Imam 2026-12-27) password tampil utuh persis.
  assert.ok(!ok.summary.includes('sandi-eksplisit'),
    'password tidak tampil di ringkasan non-admin');
  const ctx = { role: 'admin', adminName: 'Owner' };
  const okAdmin = propose('add_customer', base, ctx);
  assert.ok(!okAdmin.error, okAdmin.error);
  assert.ok(okAdmin.summary.includes('sandi-eksplisit'),
    'password utuh di ringkasan admin utama');
  // Eksekusi lewat konfirmasi server: secret ke router PPPoE.
  const proposalText = await cindy.executeAdminTool(
    'add_customer', base, ctx);
  assert.ok(proposalText.includes('sandi-eksplisit'),
    'usulan konfirmasi admin utama utuh');
  const code = /KONFIRMASI ([A-Z0-9]+)/.exec(proposalText)[1];
  const done = await cindy.confirmPendingAdminTool(code, ctx);
  assert.match(done, /paket aktif Paket Aktif/);
  assert.match(done, /Secret PPPoE berhasil/);
  assert.ok(done.includes('sandi-eksplisit'),
    'hasil eksekusi admin utama utuh');
  assert.deepStrictEqual(secretCalls[secretCalls.length - 1],
    { username: 'budi-baru', routerId: 1, profile: 'Paket Aktif' });
  // Secret gagal = SEBAGIAN jujur, bukan sukses penuh.
  secretShouldFail = true;
  const p2 = await cindy.executeAdminTool('add_customer',
    { ...base, name: 'Citra Baru', pppoeUsername: 'citra-baru' }, ctx);
  const code2 = /KONFIRMASI ([A-Z0-9]+)/.exec(p2)[1];
  const partial = await cindy.confirmPendingAdminTool(code2, ctx);
  secretShouldFail = false;
  assert.match(partial, /^SEBAGIAN:/);
  assert.match(partial, /Secret PPPoE GAGAL/);
  assert.ok(partial.includes('sandi-eksplisit'),
    'hasil SEBAGIAN admin utama tetap utuh');
});

// ── #3 payroll review lembur ditahan ────────────────────────
test('#3 lembur hari review ditahan + tanda di slip', () => {
  const data = payroll.getAttendanceData('technician', 11, 12, 2026);
  assert.strictEqual(data.workingDays, 2);
  assert.strictEqual(data.overtimeMinutes, 240);
  assert.strictEqual(data.heldOvertimeMinutes, 960);
  assert.strictEqual(data.durationReviewDays, 1);
  const slipId = payroll.generateSlip('technician', 11, 12, 2026);
  const slip = payroll.getSlipById(slipId);
  assert.strictEqual(slip.overtime_hours, 4);
  assert.strictEqual(slip.overtime_bonus, 60000);
  assert.match(slip.notes, /PERLU REVIEW DURASI ABSEN/);
  assert.match(slip.notes, /DITAHAN/);
});

// ── #4 payroll expense atomik idempoten bulk ────────────────
test('#4 expense gaji atomik + idempoten tunggal/bulk', () => {
  const bulk = payroll.bulkMarkPaid(12, 2026);
  assert.strictEqual(bulk.paid, 2);
  assert.strictEqual(sqlite.prepare(
    "SELECT COUNT(*) c FROM expenses WHERE receipt_number LIKE 'PAYROLL-SLIP-%'")
    .get().c, 2);
  const again = payroll.bulkMarkPaid(12, 2026);
  assert.strictEqual(again.paid, 0);
  assert.strictEqual(payroll.markSlipPaid(101).duplicate, true);
  assert.strictEqual(sqlite.prepare(
    'SELECT COUNT(*) c FROM expenses').get().c, 2, 'expense tidak dobel');
  // Gagal expense tunggal: slip tetap approved.
  sqlite.exec(`CREATE TRIGGER fail_exp_103 BEFORE INSERT ON expenses
    WHEN NEW.receipt_number = 'PAYROLL-SLIP-103'
    BEGIN SELECT RAISE(ABORT, 'expense gagal'); END`);
  assert.throws(() => payroll.markSlipPaid(103), /expense gagal/);
  assert.strictEqual(payroll.getSlipById(103).status, 'approved');
  sqlite.exec('DROP TRIGGER fail_exp_103');
  payroll.markSlipPaid(103);
  assert.strictEqual(payroll.getSlipById(103).status, 'paid');
  // Gagal expense bulk: tidak ada yang paid/parsial.
  sqlite.exec(`CREATE TRIGGER fail_exp_105 BEFORE INSERT ON expenses
    WHEN NEW.receipt_number = 'PAYROLL-SLIP-105'
    BEGIN SELECT RAISE(ABORT, 'expense bulk gagal'); END`);
  assert.throws(() => payroll.bulkMarkPaid(2, 2027), /expense bulk gagal/);
  assert.strictEqual(payroll.getSlipById(104).status, 'approved');
  assert.strictEqual(payroll.getSlipById(105).status, 'approved');
  assert.strictEqual(sqlite.prepare(
    "SELECT COUNT(*) c FROM expenses WHERE receipt_number IN ('PAYROLL-SLIP-104','PAYROLL-SLIP-105')")
    .get().c, 0);
  sqlite.exec('DROP TRIGGER fail_exp_105');
  assert.strictEqual(payroll.bulkMarkPaid(2, 2027).paid, 2);
});

// ── #5 mapping ONT semua bukti ──────────────────────────────
test('#5 konflik semua bukti ambigu, AP identik cocok', () => {
  const customers = sqlite.prepare('SELECT * FROM customers').all();
  const index = nocIdentity.buildOntIdentityIndex({
    customers,
    apProfiles: [
      { secret_name: 'ap-identik', location_name: 'Dusun A', seller_name: 'Seller A' },
      { secret_name: 'ap-identik', location_name: 'Dusun A', seller_name: 'Seller A' },
      { secret_name: 'ap-lain', location_name: 'Dusun B', seller_name: 'Seller B' }
    ],
    secretNames: ['ap-identik', 'ap-lain']
  });
  const resolve = (d) => nocIdentity.resolveOntIdentity(d, index);
  assert.strictEqual(resolve(
    { pppoeUsername: 'user-satu', serial: 'SN-DUA' }).ambiguous, true);
  assert.strictEqual(resolve(
    { pppoeUsername: 'user-satu', tags: ['ap-lain'] }).ambiguous, true);
  assert.strictEqual(resolve(
    { pppoeUsername: 'tidak-dikenal',
      mac_addresses: ['AA:BB:CC:DD:EE:01'] }).ambiguous, true);
  const ap = resolve({ pppoeUsername: 'ap-identik' });
  assert.strictEqual(ap.category, 'ap_voucher');
  assert.strictEqual(ap.locationName, 'Dusun A');
  const cust = resolve({ pppoeUsername: 'user-satu', serial: 'SN-SATU',
    mac_addresses: ['AA:BB:CC:DD:EE:01'] });
  assert.strictEqual(cust.customerId, 1);
  // Dua username dari jalur ACS berbeda = ambigu di daftar.
  const device = {
    VirtualParameters: {
      pppoeUsername: { _value: 'user-satu' },
      pppoeUsername2: { _value: 'user-dua' }
    },
    _deviceId: { _SerialNumber: 'SN-SATU' }
  };
  assert.deepStrictEqual(
    guard.devicePppoeUsernames(device).sort(), ['user-dua', 'user-satu']);
  assert.deepStrictEqual(guard.deviceSerialNumbers(device), ['SN-SATU']);
  const listed = guard.resolveDeviceCustomer(customers, {
    identities: [...guard.devicePppoeUsernames(device),
      ...guard.deviceSerialNumbers(device)] });
  assert.strictEqual(listed.ambiguous, true);
  assert.strictEqual(listed.customer, null);
  for (const route of ['routes/techPortal.js', 'routes/customerAPI.js',
                       'routes/acsPortal.js']) {
    assert.match(read(route), /devicePppoeUsernames\(d\)/, route);
    assert.match(read(route), /deviceSerialNumbers\(d\)/, route);
  }
});

// ── #6 briefing/report absen+tiket konsisten ────────────────
test('#6 briefing/report absen dan tiket satu definisi', () => {
  const att = briefing._internals.queryAttendanceToday(
    dbStub, '2026-12-25');
  assert.deepStrictEqual(att, { total: 3, done: 0 });
  const report = dailyAdmin.collectDailyAdminReport('2026-12-25');
  assert.strictEqual(report.totals.attended, att.total);
  assert.strictEqual(report.totals.checkedOut, att.done);
  assert.strictEqual(report.totals.ticketsOpen, 2, 'open + pending = terbuka');
  assert.strictEqual(report.totals.ticketsInProgress, 1);
  assert.strictEqual(report.totals.unassignedOpen, 2);
  const yesterday = dailyAdmin.collectDailyAdminReport('2026-12-24');
  const closed = briefing._internals.countClosedYesterday(
    dbStub, '2026-12-24 00:00:00', '2026-12-25 00:00:00');
  assert.strictEqual(closed, 3);
  assert.strictEqual(yesterday.totals.ticketsCompleted, closed);
});

// ── #7 timestamp kosong ─────────────────────────────────────
test('#7 completed_at/decided_at kosong memakai cadangan', () => {
  assert.strictEqual(payroll.getTicketsResolvedCount(7, 12, 2026), 1);
  assert.strictEqual(payroll.getCollectionAmount(3, 12, 2026), 120000);
  assert.strictEqual(payroll.getCollectionCount(3, 12, 2026), 2);
  assert.strictEqual(payroll.getCollectionAmount(3, 1, 2027), 90000);
  assert.match(read('services/ticketService.js'),
    /NULLIF\(TRIM\(completed_at\), ''\)/);
  assert.match(read('services/techService.js'),
    /NULLIF\(TRIM\(completed_at\), ''\)/);
});

// ── #8 Add-WAN Enable tak terbaca ───────────────────────────
test('#8 Enable tak terbaca/konflik dinyalakan+verifikasi', () => {
  const wifi = { configureWifi: true, wifiSsid24: 'Gobes24' };
  // Slot menyala terbukti didahulukan atas tak terbaca.
  const prefer = guard.addWanWifiParamValues({
    1: { Channel: { _value: 6 } },
    2: { Channel: { _value: 11 }, Enable: { _value: true } }
  }, wifi);
  assert.strictEqual(prefer.slots.band24, '2');
  assert.deepStrictEqual(prefer.unknownEnableBands, []);
  // Hanya slot tak terbaca: Enable=true + verifikasi Enable.
  const unknown = guard.addWanWifiParamValues({
    1: { Channel: { _value: 6 }, Enable: { _value: '' } }
  }, wifi);
  assert.deepStrictEqual(unknown.unknownEnableBands, ['2,4GHz']);
  assert.deepStrictEqual(unknown.enableBands, []);
  assert.ok(unknown.values.some((v) =>
    v[0].endsWith('WLANConfiguration.1.Enable') && v[1] === true));
  assert.ok(unknown.verifyNames.some((n) =>
    n.endsWith('WLANConfiguration.1.Enable')));
  // Konflik vendor true/false = tak terbaca, bukan menyala.
  const conflict = guard.addWanWifiParamValues({
    1: { Channel: { _value: 6 }, Enable: { _value: true },
         X_HW_Enable: { _value: false } }
  }, wifi);
  assert.deepStrictEqual(conflict.unknownEnableBands, ['2,4GHz']);
  for (const route of ['routes/acsPortal.js', 'routes/techPortal.js']) {
    assert.match(read(route), /wifiUnknownEnableBands/, route);
    assert.match(read(route), /belum terbukti menyala/, route);
  }
});

// ── #9 GPS zombie + baterai state pulang ────────────────────
test('#9 zombie dibatasi, state baterai bersih saat pulang', () => {
  const gpsEmits = [];
  const results = gpsAlert.evaluateAll(NOW_MS, (e) => gpsEmits.push(e));
  assert.ok(!results.some((r) => r.technician_id === 10),
    'sesi zombie 20 Des tidak memicu GPS');
  assert.ok(results.some((r) => r.technician_id === 13 &&
    r.phase === 'critical'));
  const future = gpsAlert.evaluateTechnician(8, NOW_MS, () => {
    throw new Error('tidak boleh emit');
  });
  assert.strictEqual(future.phase, 'future_point');
  sqlite.prepare(`UPDATE tech_live_locations
    SET recorded_at_ms = ? WHERE technician_id = 13`).run(NOW_MS);
  const battEmits = [];
  const batt = battery.evaluateAll(NOW_MS, (e) => battEmits.push(e));
  assert.ok(batt.some((r) => r.technician_id === 13 && r.level === 1));
  assert.ok(!batt.some((r) => r.technician_id === 10));
  assert.strictEqual(sqlite.prepare(
    'SELECT COUNT(*) c FROM tech_battery_alert_state WHERE technician_id = 13')
    .get().c, 1);
  // Pulang: state dibersihkan, tidak ada kabar pulih palsu.
  sqlite.exec(`UPDATE attendance SET status = 'checked_out',
    check_out_time = '2026-12-25 08:05:00' WHERE id = 8`);
  sqlite.prepare(`UPDATE tech_live_locations
    SET battery_percent = 90, recorded_at_ms = ? WHERE technician_id = 13`)
    .run(NOW_MS);
  const after = [];
  battery.evaluateAll(NOW_MS, (e) => after.push(e));
  assert.strictEqual(after.length, 0);
  assert.strictEqual(sqlite.prepare(
    'SELECT COUNT(*) c FROM tech_battery_alert_state WHERE technician_id = 13')
    .get().c, 0);
  const gpsAfter = gpsAlert.evaluateAll(NOW_MS, () => true);
  assert.ok(!gpsAfter.some((r) => r.technician_id === 13));
});
