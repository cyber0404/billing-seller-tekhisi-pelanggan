'use strict';
/* Audit45 UANG: fixture fiktif lokal saja. Tanpa live, pembayaran
 * asli, WA/Telegram asli, MikroTik, gateway, atau rahasia. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
let depth = 0;
db.transaction = (fn) => (...args) => {
  const sp = 'sp' + (++depth);
  db.exec('SAVEPOINT ' + sp);
  try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
  catch (e) {
    try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {}
    throw e;
  }
};
db.exec(`
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
 promo_price INTEGER, promo_cycles INTEGER DEFAULT 0,
 prorate_first_invoice INTEGER DEFAULT 0, billing_type TEXT DEFAULT 'postpaid',
 duration_days INTEGER DEFAULT 30, use_ppn INTEGER DEFAULT 0,
 ppn_percentage REAL DEFAULT 11, use_uso INTEGER DEFAULT 0,
 uso_percentage REAL DEFAULT 1.75, router_id INTEGER,
 is_active INTEGER DEFAULT 1, speed_down INTEGER DEFAULT 0,
 speed_up INTEGER DEFAULT 0, speed_down_upto INTEGER DEFAULT 0,
 speed_up_upto INTEGER DEFAULT 0, use_night_speed INTEGER DEFAULT 0,
 night_profile_name TEXT, night_speed_down INTEGER DEFAULT 0,
 night_speed_up INTEGER DEFAULT 0, use_fup INTEGER DEFAULT 0,
 fup_profile_name TEXT, fup_limit_gb REAL DEFAULT 0,
 fup_speed_down INTEGER DEFAULT 0, description TEXT DEFAULT '');
CREATE TABLE customers (id INTEGER PRIMARY KEY, nik TEXT DEFAULT '', name TEXT,
 phone TEXT DEFAULT '', email TEXT DEFAULT '', birth_date TEXT DEFAULT '',
 address TEXT DEFAULT '', area TEXT DEFAULT '', package_id INTEGER,
 router_id INTEGER, olt_id INTEGER, odp_id INTEGER, pon_port TEXT DEFAULT '',
 lat TEXT DEFAULT '', lng TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
 pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
 pppoe_remote_address TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
 status TEXT DEFAULT 'active', install_date TEXT, expired_at TEXT,
 notes TEXT DEFAULT '', auto_isolate INTEGER DEFAULT 1,
 isolate_day INTEGER DEFAULT 2, cable_path TEXT,
 connection_type TEXT DEFAULT 'pppoe', static_ip TEXT DEFAULT '',
 mac_address TEXT DEFAULT '', hotspot_username TEXT DEFAULT '',
 hotspot_password TEXT DEFAULT '', hotspot_profile TEXT DEFAULT '',
 collector_id INTEGER, is_radius INTEGER DEFAULT 0,
 balance INTEGER DEFAULT 0, promo_cycles_used INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
 period_month INTEGER, period_year INTEGER, amount INTEGER,
 status TEXT DEFAULT 'unpaid', paid_at TEXT, paid_by_name TEXT DEFAULT '',
 notes TEXT DEFAULT '', qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, qris_assigned_at TEXT, proof_status TEXT DEFAULT '',
 payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
 payment_payload TEXT, created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT DEFAULT '', name TEXT,
 phone TEXT DEFAULT '', password TEXT DEFAULT '', balance INTEGER DEFAULT 0,
 billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, router_id INTEGER,
 created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
 agent_id INTEGER, type TEXT, router_id INTEGER, profile_name TEXT,
 voucher_code TEXT, amount_invoice INTEGER DEFAULT 0,
 amount_buy INTEGER DEFAULT 0, amount_sell INTEGER DEFAULT 0,
 fee INTEGER DEFAULT 0, balance_before INTEGER DEFAULT 0,
 balance_after INTEGER DEFAULT 0, note TEXT DEFAULT '', source TEXT DEFAULT '',
 created_at TEXT);
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
 amount INTEGER, credit_amount INTEGER, status TEXT DEFAULT 'pending',
 payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
 payment_reference TEXT DEFAULT '', payment_payload TEXT,
 qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, proof_status TEXT DEFAULT '',
 paid_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
 amount INTEGER, credit_amount INTEGER, status TEXT DEFAULT 'pending',
 payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
 payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, proof_status TEXT DEFAULT '',
 paid_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER,
 profile_name TEXT DEFAULT '', validity TEXT DEFAULT '', price INTEGER,
 buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
 voucher_code TEXT DEFAULT '', payment_gateway TEXT DEFAULT '',
 payment_order_id TEXT DEFAULT '', payment_payload TEXT,
 qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, proof_status TEXT DEFAULT '',
 paid_at TEXT, fulfilled_at TEXT,
 created_at TEXT DEFAULT '2026-12-10 09:00:00', updated_at TEXT);
CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
 status TEXT DEFAULT 'pending', payment_order_id TEXT DEFAULT '',
 payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, proof_status TEXT DEFAULT '',
 paid_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT DEFAULT '');
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', node_kind TEXT DEFAULT 'odp');
CREATE TABLE collectors (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', phone TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
CREATE TABLE technicians (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', phone TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
CREATE TABLE cashiers (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', phone TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
CREATE TABLE collector_payment_requests (id INTEGER PRIMARY KEY,
 collector_id INTEGER, invoice_id INTEGER, customer_id INTEGER,
 amount INTEGER, status TEXT DEFAULT 'pending', created_at TEXT, decided_at TEXT);
CREATE TABLE payroll_settings (id INTEGER PRIMARY KEY, employee_type TEXT,
 employee_id INTEGER, base_salary INTEGER DEFAULT 0,
 transport_allowance INTEGER DEFAULT 0, meal_allowance INTEGER DEFAULT 0,
 phone_allowance INTEGER DEFAULT 0, other_allowance INTEGER DEFAULT 0,
 other_allowance_note TEXT DEFAULT '', absence_deduction_per_day INTEGER DEFAULT 0,
 bonus_per_ticket INTEGER DEFAULT 0, commission_percentage REAL DEFAULT 0,
 working_days_per_month INTEGER DEFAULT 26);
CREATE TABLE payroll_slips (id INTEGER PRIMARY KEY, employee_type TEXT,
 employee_id INTEGER, employee_name TEXT DEFAULT '', period_month INTEGER,
 period_year INTEGER, base_salary INTEGER DEFAULT 0,
 transport_allowance INTEGER DEFAULT 0, meal_allowance INTEGER DEFAULT 0,
 phone_allowance INTEGER DEFAULT 0, other_allowance INTEGER DEFAULT 0,
 other_allowance_note TEXT DEFAULT '', working_days INTEGER DEFAULT 0,
 absent_days INTEGER DEFAULT 0, late_days INTEGER DEFAULT 0,
 overtime_hours REAL DEFAULT 0, overtime_bonus INTEGER DEFAULT 0,
 ticket_bonus INTEGER DEFAULT 0, collection_commission INTEGER DEFAULT 0,
 absence_deduction INTEGER DEFAULT 0, late_deduction INTEGER DEFAULT 0,
 other_deduction INTEGER DEFAULT 0, other_deduction_note TEXT DEFAULT '',
 gross_salary INTEGER DEFAULT 0, total_deductions INTEGER DEFAULT 0,
 net_salary INTEGER DEFAULT 0, status TEXT DEFAULT 'draft', notes TEXT DEFAULT '',
 approved_at TEXT, paid_at TEXT, created_at TEXT);
CREATE TABLE cash_ledger (id INTEGER PRIMARY KEY, kind TEXT, amount INTEGER,
 entity_type TEXT, entity_id INTEGER, dedupe_key TEXT UNIQUE, note TEXT DEFAULT '', proven TEXT DEFAULT '1', created_at TEXT);
CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
 amount INTEGER, created_at TEXT);
CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
 amount INTEGER, description TEXT DEFAULT '', payment_method TEXT DEFAULT '',
 recorded_by_name TEXT DEFAULT '', receipt_number TEXT DEFAULT '',
 created_at TEXT);
INSERT INTO routers (id,name) VALUES (1,'Router Fiktif');
INSERT INTO packages (id,name,price) VALUES (1,'Paket A',50000);
INSERT INTO collectors (id,name) VALUES (3,'Kolektor Fiktif');
INSERT INTO technicians (id,name) VALUES (7,'Teknisi Fiktif');
INSERT INTO customers (id,name,package_id,status,pppoe_username,router_id,collector_id,balance)
 VALUES (1,'Ani Fiktif',1,'suspended','ani-fiktif',1,3,0),
        (2,'Budi Fiktif',1,'active','budi-fiktif',1,3,0);
INSERT INTO agents (id,username,name,balance,router_id)
 VALUES (1,'seller1','Seller Fiktif',0,1);
`);

const settings = {};
const mikrotikCalls = [];
const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger'))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return {
    getSetting: (k, d) => (k in settings ? settings[k] : d),
    getSettings: () => ({ ...settings }),
    getSettingsWithCache: () => ({ ...settings }),
    getCurrentDateInTimezone: () => new Date('2026-12-24T12:00:00+07:00'),
    getNowLocal: () => '2026-12-24 10:00:00',
    getWibNow: (instant) => instant instanceof Date ? instant : new Date('2026-12-24T12:00:00+07:00'),
    getWibDateString: () => '2026-12-24',
    getBroadcastDelaySeconds: () => 15,
    formatDateWib: () => '24-12-2026',
    formatTimeLocal: () => '10:00:00',
    formatDateLocal: () => '24-12-2026' };
  if (request.endsWith('mikrotikService')) return {
    setPppoeProfile: async (...a) => { mikrotikCalls.push(['pppoe', ...a]); },
    manageStaticIp: async (...a) => { mikrotikCalls.push(['static', ...a]); },
    upsertHotspotUser: async (...a) => { mikrotikCalls.push(['hotspot', ...a]); },
    setHotspotUserDisabled: async (...a) => { mikrotikCalls.push(['hotspotOff', ...a]); },
    ensurePppProfileIsolirAddressListHook: async () => ({ ok: true }),
    ensurePppoeIsolated: async (...a) => { mikrotikCalls.push(['pppoe-isolir', ...a]); return { verified: true, kicked: 1 }; },
    getHotspotUserByName: async () => null,
    removeStaticIp: async () => {},
  };
  if (request === 'axios') return { get: async () => ({ data: {} }),
    post: async () => ({ data: {} }),
    create: () => ({ get: async () => ({ data: {} }),
      post: async () => ({ data: {} }) }) };
  return origLoad.apply(this, arguments);
};

const customerSvc = require('../services/customerService');
const agentSvc = require('../services/agentService');
const moneyStatus = require('../utils/moneyStatus');
const cashIn = require('../utils/cashInReport');
const backupSvc = require('../services/backupService');
const payroll = require('../services/payrollService');
const uniqueSvc = require('../services/uniqueCodeService');
const audit35 = require('../services/moneyAudit35Service');
const reversal = require('../services/moneyReversalService');
const billingSvc = require('../services/billingService');
const adminSvc = require('../services/adminService');
const isolirSchedule = require('../utils/isolirSchedule');
const moneyPolicy = require('../utils/moneyRolePolicy');
const audit34 = require('../services/moneyAudit34Service');
const { parseBooleanSetting } = require('../utils/backupSchedule');

(async () => {
  /* 1. Restore qris_string/qris_payload alias QRIS */
  const merged = backupSvc.mergeRestoredSettings(
    { qris_string: 'AKTIF', qris_payload: 'AKTIF2', footer_info: 'lama' },
    { qris_string: 'LAIN', qris_payload: 'LAIN2',
      'qris-string': 'LAIN3', donation_qris_string: 'LAIN4',
      footer_info: 'baru' });
  eq(merged.settings.qris_string, 'AKTIF', '#1 restore qris_string aktif dipertahankan');
  eq(merged.settings.qris_payload, 'AKTIF2', '#1 restore qris_payload aktif dipertahankan');
  ok(!('qris-string' in merged.settings) && !('donation_qris_string' in merged.settings),
    '#1 alias QRIS varian pemisah/donasi dibuang dari restore');
  eq(merged.settings.footer_info, 'baru', '#1 settings aman tetap bisa direstore');
  ok(/qris_string/.test(read('config/settingsEncryption.js')),
    '#1 qris_string ikut daftar enkripsi/samar settings');

  /* 2. Boolean is_active/auto_approve satu definisi */
  eq(moneyStatus.isMoneyBooleanTrue('ya'), true, '#2 ya aktif');
  eq(moneyStatus.isMoneyBooleanTrue(' Aktif '), true, '#2 aktif kapital/spasi aktif');
  eq(moneyStatus.isMoneyBooleanTrue('tidak'), false, '#2 tidak mati');
  eq(moneyStatus.isMoneyBooleanTrue('0'), false, '#2 string 0 mati bukan truthy');
  eq(moneyStatus.isMoneyBooleanTrue('false'), false, '#2 string false mati');
  eq(moneyStatus.isMoneyBooleanTrue('mungkin'), false, '#2 asing fail-closed');
  eq(moneyStatus.isMoneyBooleanTrue(null, true), true, '#2 null fallback pemanggil');
  db.exec(`
  INSERT INTO agents (id,username,name,password,balance,router_id,is_active) VALUES
    (11,'seller-ya','Seller Ya','x',0,1,'ya'),
    (12,'seller-tidak','Seller Tidak','x',0,1,'tidak');
  INSERT INTO cashiers (id,name,is_active) VALUES (21,'Kasir Aktif','aktif'),(22,'Kasir Mati','nonaktif');
  INSERT INTO collectors (id,name,is_active) VALUES (31,'Kolektor Ya','ya');`);
  // cashiers/collectors fixture tanpa username/password: tambah kolom bila perlu
  try { db.exec("ALTER TABLE cashiers ADD COLUMN username TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE cashiers ADD COLUMN password TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE collectors ADD COLUMN username TEXT DEFAULT ''"); } catch (_) {}
  try { db.exec("ALTER TABLE collectors ADD COLUMN password TEXT DEFAULT ''"); } catch (_) {}
  db.exec(`UPDATE cashiers SET username='kasir-ya',password='x' WHERE id=21;
           UPDATE cashiers SET username='kasir-mati',password='x' WHERE id=22;
           UPDATE collectors SET username='kol-ya',password='x' WHERE id=31;`);
  ok(agentSvc.authenticate('seller-ya', 'x'), '#2 seller is_active ya bisa login');
  eq(agentSvc.authenticate('seller-tidak', 'x'), undefined, '#2 seller is_active tidak tidak bisa login');
  ok(adminSvc.authenticateCashier('kasir-ya', 'x'), '#2 kasir is_active aktif bisa login');
  eq(adminSvc.authenticateCashier('kasir-mati', 'x'), undefined, '#2 kasir nonaktif tidak bisa login');
  ok(adminSvc.authenticateCollector('kol-ya', 'x'), '#2 kolektor is_active ya bisa login');
  ok(/isMoneyBooleanTrue\(collector\.auto_approve\)/.test(read('routes/collectorPortal.js')) &&
     /isMoneyBooleanTrue\(collector\.auto_approve\)/.test(read('routes/customerAPI.js')),
    '#2 auto_approve web+API satu definisi');
  ok(!/auto_approve === 1/.test(read('routes/collectorPortal.js') + read('routes/customerAPI.js')),
    '#2 auto_approve ===1 lama tidak kembali');
  const boolSqlRow = db.prepare(
    `SELECT ${moneyStatus.moneyBooleanSql('is_active')} AS v FROM agents WHERE id=11`).get();
  eq(boolSqlRow.v, 1, '#2 SQL boolean sama definisi JS');

  /* 3. Alias status broadcast/kolektor/buka/generate/prorata */
  eq(moneyStatus.normalizeCustomerStatusAlias45(' Aktif '), 'active', '#3 aktif -> active');
  eq(moneyStatus.normalizeCustomerStatusAlias45('deferred'), 'ditangguhkan', '#3 deferred -> ditangguhkan');
  eq(moneyStatus.normalizeCustomerStatusAlias45('aneh'), null, '#3 status asing tidak ditebak');
  eq(moneyStatus.normalizeCustomerStatusAlias45(['active']), null, '#3 status array ditolak');
  const targets = isolirSchedule.broadcastTargets([
    { status: 'aktif', pppoe_username: 'a', phone: '081234567890' },
    { status: 'active', pppoe_username: 'b', phone: '081234567891' },
    { status: '', pppoe_username: 'c', phone: '081234567892' },
    { status: 'isolir', pppoe_username: 'd', phone: '081234567893' }]);
  eq(targets.length, 2, '#3 broadcast aktif+active saja, kosong/isolir tidak');
  ok(/'suspended','isolated','isolir','terisolir'/.test(read('routes/customerAPI.js')),
    '#3 filter isolir kolektor API alias lengkap');
  db.exec(`
  UPDATE packages SET prorate_first_invoice=1 WHERE id=1;
  INSERT INTO customers (id,name,package_id,status,pppoe_username,router_id,collector_id,install_date)
   VALUES (41,'Aktif Fiktif',1,'aktif','aktif-fiktif',1,3,'2026-12-16'),
          (42,'Tunda Fiktif',1,'deferred','tunda-fiktif',1,3,'2026-12-16'),
          (43,'Isolir Fiktif',1,'isolir','isolir-fiktif',1,3,'2026-12-16'),
          (44,'Pause Fiktif',1,'paused','pause-fiktif',1,3,'2026-12-16');`);
  const created45 = billingSvc.generateMonthlyInvoices(12, 2026);
  ok(created45 >= 3, '#3 generate aktif/deferred/paused terbuat');
  eq(db.prepare('SELECT COUNT(*) c FROM invoices WHERE customer_id IN (41,42,44)').get().c, 3,
    '#3 tagihan alias aktif/tunda persis 3');
  eq(db.prepare("SELECT status FROM customers WHERE id=42").get().status, 'active',
    '#3 deferred kembali active sesudah generate');
  eq(db.prepare('SELECT COUNT(*) c FROM invoices WHERE customer_id=43').get().c, 0,
    '#3 isolir tidak digenerate tagihan baru');
  const guard45 = audit34.invoiceGenerationGuard({
    customer: { status: 'terisolir' }, pkg: { is_active: 'ya', price: 50000 },
    allowActivation: true });
  eq(guard45.ok, true, '#3 guard generate terisolir+paket ya lolos aktivasi');
  const prorata45 = billingSvc.createInstallProrataCatchUpInvoice(43);
  ok(prorata45.amount > 0, '#3 prorata pelanggan isolir bisa dibuat');
  const opened45 = await customerSvc.activateCustomer(43, 'aktif');
  ok(opened45.activated !== false, '#3 buka isolir target alias aktif diterima');
  eq(db.prepare('SELECT status FROM customers WHERE id=43').get().status, 'active',
    '#3 status hasil buka kanonis active');

  /* 4. Topup lunas/success kas + refund */
  db.exec(`
  UPDATE customers SET balance=80000 WHERE id=1;
  UPDATE agents SET balance=90000 WHERE id=1;
  INSERT INTO customer_topup_requests
    (id,customer_id,amount,status,payment_gateway,paid_at,created_at) VALUES
    (501,1,40000,'lunas','QRIS','2026-12-11 10:00:00','2026-12-11 10:00:00'),
    (502,1,40000,'success','QRIS','2026-12-11 11:00:00','2026-12-11 11:00:00');
  INSERT INTO agent_topup_requests
    (id,agent_id,amount,status,payment_gateway,paid_at,created_at) VALUES
    (601,1,45000,'lunas','QRIS','2026-12-11 10:00:00','2026-12-11 10:00:00'),
    (602,1,45000,'success','QRIS','2026-12-11 11:00:00','2026-12-11 11:00:00');`);
  const kas45 = cashIn.cashInComponents(db, '2026-12-01', '2026-12-31');
  eq(kas45.customerTopup, 80000, '#4 kas topup pelanggan lunas+success masuk');
  const refC = reversal.reverseGatewayPayment(db, {
    kind: 'customer_topup', entityId: 501, orderId: 'TOP-FIKTIF-1',
    amount: 40000, gateway: 'manual', reason: 'tes audit45',
    actor: { name: 'Admin Fiktif' } });
  eq(refC.detail.transitioned, true, '#4 refund topup pelanggan lunas mentransisikan');
  const refA = reversal.reverseGatewayPayment(db, {
    kind: 'agent_topup', entityId: 602, orderId: 'TOP-FIKTIF-2',
    amount: 45000, gateway: 'manual', reason: 'tes audit45',
    actor: { name: 'Admin Fiktif' } });
  eq(refA.detail.transitioned, true, '#4 refund topup seller success mentransisikan');
  eq(db.prepare('SELECT status FROM customer_topup_requests WHERE id=501').get().status,
    'refunded', '#4 topup lunas jadi refunded');
  eq(db.prepare('SELECT balance FROM customers WHERE id=1').get().balance, 40000,
    '#4 saldo pelanggan terpotong refund tepat sekali');
  const kas45b = cashIn.cashInComponents(db, '2026-12-01', '2026-12-31');
  eq(kas45b.customerTopup, 80000, '#4 penjualan topup refunded tetap periode penjualan');
  const led45 = db.prepare(
    "SELECT COALESCE(SUM(amount),0) t, COUNT(*) c FROM cash_ledger WHERE kind LIKE 'refund%topup'").get();
  ok(led45.c === 2 && led45.t === -85000, '#4 ledger refund topup tercatat sekali per topup');
  const recon45 = audit34.paymentsAfterBackup(db, '2026-12-11 09:00:00');
  ok(recon45.some((r) => r.kind === 'customer_topup' && Number(r.id) === 502),
    '#4 rekonsiliasi restore topup success tercatat');

  /* 5. ID/nominal Number ketat */
  eq(moneyStatus.strictPositiveId44([1]), null, '#5 ID array ditolak');
  eq(moneyStatus.strictPositiveId44(true), null, '#5 ID boolean ditolak');
  eq(moneyStatus.strictPositiveId44('1e2'), null, '#5 ID 1e2 ditolak');
  eq(moneyStatus.strictPositiveId44('12'), 12, '#5 ID string normal sah');
  eq(moneyStatus.strictMoneyAmount45([50000], { min: 1 }), null, '#5 nominal array ditolak');
  eq(moneyStatus.strictMoneyAmount45('50000', { min: 1 }), 50000, '#5 nominal string sah');
  eq(moneyPolicy.parsePositiveIntMoney([50000]), null, '#5 nominal positif array ditolak');
  eq(moneyPolicy.parsePositiveIntMoney(true), null, '#5 nominal boolean ditolak');
  eq(moneyPolicy.parsePositiveIntMoney('50.000'), 50000, '#5 nominal ribuan id-ID tetap sah');
  const inv45 = db.prepare('SELECT * FROM invoices WHERE customer_id=41').get();
  eq(moneyPolicy.invoicePayableGuard(inv45, { expectedCustomerId: true }).ok, false,
    '#5 guard pelanggan boolean tidak cocok');
  eq(moneyPolicy.invoicePayableGuard(inv45, { expectedAmount: [inv45.amount] }).ok, false,
    '#5 guard nominal array tidak cocok');
  eq(billingSvc.markAsPaid(true, 'Admin Fiktif').changes, 0, '#5 markAsPaid ID boolean tidak melunasi');
  eq(billingSvc.markAsPaid('1e2', 'Admin Fiktif').changes, 0, '#5 markAsPaid ID 1e2 tidak melunasi');
  ok(throws(() => billingSvc.createInstallProrataCatchUpInvoice([41])),
    '#5 prorata ID array ditolak');
  ok(throws(() => billingSvc.payInvoiceForCustomerPeriod(41, [12], 2026, 'Admin Fiktif')),
    '#5 bayar periode bulan array ditolak');
  eq(billingSvc.getLatestInvoiceForCustomer(true), null, '#5 invoice terakhir ID boolean kosong');

  /* 6. Login OTP boolean */
  eq(parseBooleanSetting('false', false), false, '#6 OTP false string mati');
  eq(parseBooleanSetting('tidak', false), false, '#6 OTP tidak mati');
  eq(parseBooleanSetting('0', false), false, '#6 OTP 0 mati');
  eq(parseBooleanSetting('ya', false), true, '#6 OTP ya hidup');
  eq(parseBooleanSetting('mungkin', false), false, '#6 OTP asing fail-closed');
  ok(/parseBooleanSetting\(settings\.login_otp_enabled/.test(read('routes/customerPortal.js')),
    '#6 login OTP memakai parser boolean pusat');
  ok(!/if \(settings\.login_otp_enabled\)/.test(read('routes/customerPortal.js')),
    '#6 login OTP truthy mentah tidak kembali');

  console.log(`\n${n} pemeriksaan Audit45 UANG lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
