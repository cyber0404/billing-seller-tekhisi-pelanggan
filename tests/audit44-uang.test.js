'use strict';
/* Audit44 UANG: fixture fiktif lokal saja. Tanpa live, pembayaran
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
CREATE TABLE customers (id INTEGER PRIMARY KEY, no_broadcast_tagihan INTEGER NOT NULL DEFAULT 0, nik TEXT DEFAULT '', name TEXT,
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

(async () => {
  /* 1. Kas deposit manual pelanggan */
  db.exec(`
  INSERT INTO customer_topup_requests
    (id,customer_id,amount,status,payment_gateway,payment_payload,paid_at,created_at) VALUES
    (101,1,50000,'paid','MANUAL_TOPUP','{"source":"manual"}','2026-12-10 10:00:00','2026-12-10 10:00:00'),
    (102,1,30000,'paid','MANUAL_ADMIN','{}','2026-12-10 11:00:00','2026-12-10 11:00:00'),
    (103,1,7000,'paid','MANUAL_TOPUP','{"source":"wa-bayar-kelebihan"}','2026-12-10 12:00:00','2026-12-10 12:00:00');
  INSERT INTO cash_ledger (kind,amount,entity_type,entity_id,created_at)
    VALUES ('wa_pay_excess',7000,'customer',1,'2026-12-10 12:00:00');`);
  const kas = cashIn.cashInComponents(db, '2026-12-01', '2026-12-31');
  eq(kas.customerTopup, 50000, '#1 deposit manual pelanggan masuk kas tepat sekali');
  eq(kas.customerTopupManualDeposit, 50000, '#1 rincian deposit manual transparan');
  eq(kas.customerTopupManualFree, 30000, '#1 MANUAL_ADMIN gratis tetap di luar kas');
  eq(kas.waPayExcessCash, 7000, '#1 kelebihan WA hanya dari ledger, tidak dobel');
  eq(kas.total, 57000, '#1 total kas deposit+kelebihan WA persis');

  /* 2. Boolean legacy satu definisi */
  eq(moneyStatus.parseMoneyBoolean('ya'), true, '#2 ya aktif');
  eq(moneyStatus.parseMoneyBoolean(' Aktif '), true, '#2 aktif kapital/spasi aktif');
  eq(moneyStatus.parseMoneyBoolean('tidak'), false, '#2 tidak mati');
  eq(moneyStatus.parseMoneyBoolean('nonaktif'), false, '#2 nonaktif mati');
  eq(moneyStatus.parseMoneyBoolean('mungkin'), null, '#2 nilai asing tidak ditebak');
  eq(moneyStatus.normalizeBooleanSetting('automation_enabled', 'tidak').value,
    false, '#2 automation tidak tersimpan mati');
  eq(moneyStatus.normalizeBooleanSetting('hourly_report_enabled', 'ya').value,
    true, '#2 hourly report ya tersimpan aktif');
  eq(moneyStatus.normalizeBooleanSetting('telegram_enabled', 'mungkin').ok,
    false, '#2 tulis boolean asing ditolak');
  const boolSources = [
    'services/cronService.js', 'services/telegramBot.js',
    'utils/telegramGuard.js', 'services/whatsappBot.mjs',
    'routes/adminPortal.js', 'routes/agentPortal.js',
    'routes/customerPortal.js', 'services/paymentService.js',
    'services/techDailyAdminReportService.js', 'config/genieacs.js'];
  ok(boolSources.every((f) => /parseBooleanSetting|parseMoneyBoolean/.test(read(f))),
    '#2 pembaca automation/briefing/report/QRIS/Telegram memakai parser pusat');
  ok(!/telegram_welcome_enabled[^\n]*=== 'true'/.test(read('services/telegramBot.js')) &&
     !/qris_static_enabled[^\n]*!== 'false'/.test(read('services/cronService.js')),
    '#2 pembaca boolean mentah lama tidak kembali');

  /* 3. Router/collector hantu */
  settings.multi_router_mode = 'disabled';
  settings.default_router_id = 999;
  eq(customerSvc.getEffectiveRouterId(999), null,
    '#3 router pelanggan hantu tidak jatuh ke router lain');
  eq(customerSvc.getEffectiveRouterId(null), null,
    '#3 default router hantu tidak dipakai');
  settings.default_router_id = 1;
  eq(customerSvc.getEffectiveRouterId(null), 1, '#3 default router sah dipakai');
  eq(customerSvc.getEffectiveRouterId(1), 1, '#3 router pelanggan sah dipakai');
  ok(throws(() => customerSvc.createCustomer({
    name: 'Hantu Router', package_id: 1, router_id: 999 })),
    '#3 buat pelanggan router hantu ditolak');
  ok(throws(() => customerSvc.createCustomer({
    name: 'Hantu Kolektor', package_id: 1, router_id: 1, collector_id: 999 })),
    '#3 buat pelanggan collector hantu ditolak');
  ok(throws(() => customerSvc.updateCustomer(1, { router_id: 999 })),
    '#3 ganti router pelanggan ke hantu ditolak');
  eq(db.prepare('SELECT router_id FROM customers WHERE id=1').get().router_id, 1,
    '#3 router lama utuh sesudah penolakan');
  ok(throws(() => agentSvc.createAgent({
    username: 'sellerhantu', name: 'Seller Hantu', password: 'x', router_id: 999 })),
    '#3 seller router hantu ditolak');
  ok(throws(() => agentSvc.createAgent({
    username: 'sellerrusak', name: 'Seller Rusak', password: 'x', router_id: '1abc' })),
    '#3 seller router 1abc tidak dipotong jadi router 1');
  ok(/default_router_id[\s\S]{0,600}strictPositiveId/.test(read('routes/adminPortal.js')),
    '#3 settings default router ID ketat + cek ada');

  /* 4. Refund credit_amount + donasi lunas/success */
  eq(audit35.topupCreditedAmount({ amount: 50000, credit_amount: 50000 }),
    50000, '#4 credit_amount sama dasar diterima');
  eq(audit35.topupCreditedAmount({
    amount: 50000, credit_amount: 50123, qris_unique_code: 123 }),
    50123, '#4 credit_amount dasar+kode diterima');
  eq(audit35.topupCreditedAmount({
    amount: 50000, credit_amount: 50456, qris_unique_code: 123 }),
    null, '#4 credit_amount selisih beda kode perlu review');
  eq(audit35.topupCreditedAmount({ amount: 50000, credit_amount: 50000.5 }),
    null, '#4 credit_amount pecahan perlu review');
  eq(audit35.topupCreditedAmount({ amount: 50000, credit_amount: 60000 }),
    null, '#4 credit_amount di atas dasar+999 perlu review');
  db.exec(`
  INSERT INTO public_donation_orders
    (id,amount,status,payment_order_id,paid_at,created_at) VALUES
    (201,25000,'lunas','DON-FIKTIF-1','2026-12-11 10:00:00','2026-12-11 10:00:00'),
    (202,30000,'success','DON-FIKTIF-2','2026-12-11 11:00:00','2026-12-11 11:00:00');`);
  const ref1 = reversal.reverseGatewayPayment(db, {
    kind: 'donation', entityId: 201, orderId: 'DON-FIKTIF-1',
    amount: 25000, gateway: 'manual', reason: 'tes audit44',
    actor: { name: 'Admin Fiktif' } });
  eq(ref1.detail.transitioned, true, '#4 refund donasi lunas mentransisikan');
  eq(db.prepare('SELECT status FROM public_donation_orders WHERE id=201').get().status,
    'refunded', '#4 donasi lunas jadi refunded');
  const ref2 = reversal.reverseGatewayPayment(db, {
    kind: 'donation', entityId: '202', orderId: 'DON-FIKTIF-2',
    amount: 30000, gateway: 'manual', reason: 'tes audit44',
    actor: { name: 'Admin Fiktif' } });
  eq(ref2.detail.transitioned, true, '#4 refund donasi success mentransisikan');
  const ledgerRefund = db.prepare(
    "SELECT COALESCE(SUM(amount),0) t, COUNT(*) c FROM cash_ledger WHERE kind LIKE 'refund%'").get();
  ok(ledgerRefund.c >= 2 && ledgerRefund.t === -55000,
    '#4 ledger refund donasi tercatat sekali per donasi');

  /* 5. Status + connection_type asing aktivasi */
  ok(throws(() => customerSvc.createCustomer({
    name: 'Status Asing', package_id: 1, router_id: 1, status: 'aneh' })),
    '#5 buat pelanggan status asing ditolak');
  ok(throws(() => customerSvc.createCustomer({
    name: 'Koneksi Asing', package_id: 1, router_id: 1, connection_type: 'fiber' })),
    '#5 buat pelanggan connection_type asing ditolak');
  const aliasId = customerSvc.createCustomer({
    name: 'Alias Fiktif', package_id: 1, router_id: 1,
    status: 'isolir', connection_type: ' PPPoE ',
    pppoe_username: 'alias-fiktif' });
  const aliasRow = db.prepare('SELECT status,connection_type FROM customers WHERE id=?')
    .get(aliasId.lastInsertRowid || aliasId.id || aliasId);
  eq(aliasRow.status, 'suspended', '#5 alias isolir dinormalkan suspended');
  eq(aliasRow.connection_type, 'pppoe', '#5 PPPoE kapital/spasi dinormalkan');
  db.exec(`INSERT INTO customers
    (id,name,package_id,status,connection_type,pppoe_username,router_id)
    VALUES (901,'Asing Fiktif',1,'aneh','pppoe','asing-fiktif',1),
           (902,'Fiber Fiktif',1,'suspended','fiber','fiber-fiktif',1),
           (903,'Static Fiktif',1,'suspended',' Static ','',1)`);
  db.prepare("UPDATE customers SET static_ip='10.0.0.9' WHERE id=903").run();
  const callsBefore = mikrotikCalls.length;
  let actErr = null;
  try { await customerSvc.activateCustomer(901); } catch (e) { actErr = e; }
  ok(actErr && /belum terbaca/.test(actErr.message),
    '#5 aktivasi status asing ditolak jujur');
  eq(db.prepare('SELECT status FROM customers WHERE id=901').get().status, 'aneh',
    '#5 status asing lama utuh');
  actErr = null;
  try { await customerSvc.activateCustomer(902); } catch (e) { actErr = e; }
  ok(actErr && /belum terbaca/.test(actErr.message),
    '#5 aktivasi connection_type asing ditolak walau username ada');
  eq(mikrotikCalls.length, callsBefore,
    '#5 MikroTik tidak disentuh untuk data asing');
  const staticOut = await customerSvc.activateCustomer(903);
  ok(staticOut.activated !== false &&
     mikrotikCalls.some((c) => c[0] === 'static'),
    '#5 static kapital/spasi menjalankan cabang static');

  /* 6. Restore settings report/markup/bonus */
  const merged = backupSvc.mergeRestoredSettings(
    { hourly_report_enabled: true, digiflazz_markup: 1000,
      bonus_per_ticket: 5000, footer_info: 'lama' },
    { hourly_report_enabled: false, digiflazz_markup: 999999,
      bonus_per_ticket: 999999, seller_markup_bonus: 123,
      footer_info: 'baru' });
  eq(merged.settings.hourly_report_enabled, true,
    '#6 restore tidak mematikan hourly report');
  eq(merged.settings.digiflazz_markup, 1000, '#6 restore tidak mengubah markup');
  eq(merged.settings.bonus_per_ticket, 5000, '#6 restore tidak mengubah bonus');
  ok(merged.droppedProtected.includes('seller_markup_bonus'),
    '#6 varian markup/bonus ikut dilindungi');
  eq(merged.settings.footer_info, 'baru', '#6 settings aman tetap bisa direstore');

  /* 7. Payroll kolektor ketat + isolir kolektor + ID + kode unik */
  ok(throws(() => payroll.upsertPayrollSetting({
    employee_type: 'collector', employee_id: 999, base_salary: 1000000 })),
    '#7 payroll pegawai hantu ditolak');
  ok(throws(() => payroll.upsertPayrollSetting({
    employee_type: 'collector', employee_id: 3, base_salary: 1000000.5 })),
    '#7 payroll gaji pecahan ditolak, tidak di-trunc');
  ok(throws(() => payroll.upsertPayrollSetting({
    employee_type: 'collector', employee_id: true, base_salary: 1000000 })),
    '#7 payroll employee_id boolean ditolak');
  db.exec(`
  INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status,paid_at)
    VALUES (301,1,12,2026,50000,'paid','2026-12-10 10:00:00'),
           (302,1,11,2026,75000,'unpaid',NULL),
           (303,2,12,2026,60000,'lunas','2026-12-10 10:00:00');
  INSERT INTO collector_payment_requests
    (id,collector_id,invoice_id,customer_id,amount,status,created_at,decided_at) VALUES
    (401,3,301,1,50000,'approved','2026-12-10 10:00:00','2026-12-10 11:00:00'),
    (402,3,302,1,75000,'approved','2026-12-10 10:00:00','2026-12-10 11:00:00'),
    (403,3,303,1,60000,'approved','2026-12-10 10:00:00','2026-12-10 11:00:00'),
    (404,3,999,1,40000,'approved','2026-12-10 10:00:00','2026-12-10 11:00:00');`);
  eq(payroll.getCollectionAmount(3, 12, 2026), 50000,
    '#7 komisi hanya setoran approved lunas nominal persis');
  eq(payroll.getCollectionCount(3, 12, 2026), 1,
    '#7 jumlah komisi definisi sama dengan nominal');
  eq(payroll.getCollectionAmount(true, 12, 2026), 0,
    '#7 collector_id boolean tidak jadi kolektor 1');
  ok(/'suspended','isolated','isolir','terisolir'/.test(read('routes/customerAPI.js')) &&
     /'suspended','isolated','isolir','terisolir'/.test(read('routes/collectorPortal.js')) &&
     /'suspended','isolated','isolir','terisolir'/.test(read('routes/adminPortal.js')),
    '#7 isolir kolektor alias sama di API/portal/admin');
  eq(moneyStatus.strictPositiveId44('123'), 123, '#7 ID string normal sah');
  eq(moneyStatus.strictPositiveId44('1e2'), null, '#7 ID 1e2 ditolak');
  eq(moneyStatus.strictPositiveId44(true), null, '#7 ID boolean ditolak');
  eq(moneyStatus.strictPositiveId44('1.0'), null, '#7 ID 1.0 ditolak');
  ok(throws(() => audit35.resolveMoneyReview(db, {
    id: '1e2', actor: { name: 'Admin Fiktif' }, reason: 'tes' })),
    '#7 Money Review ID 1e2 tidak menunjuk review lain');
  eq(uniqueSvc.strictUniqueCode44(123), 123, '#7 kode unik bulat sah');
  eq(uniqueSvc.strictUniqueCode44(1.5), null, '#7 kode unik pecahan ditolak');
  eq(uniqueSvc.strictUniqueCode44(true), null, '#7 kode unik boolean ditolak');
  eq(uniqueSvc.strictUniqueCode44('1e2'), null, '#7 kode unik 1e2 ditolak');
  eq(uniqueSvc.isQrisAmountAvailable(50123.5), false,
    '#7 nominal unik pecahan tidak tersedia');
  const alloc = uniqueSvc.allocateUniqueCode(50000, {
    preferredCode: 1.5, skipCleanup: true, randomize: false });
  ok(Number.isSafeInteger(alloc.uniqueCode) &&
     alloc.amountUnique === 50000 + alloc.uniqueCode,
    '#7 preferredCode pecahan tidak menghasilkan kode pecahan');
  const plan = uniqueSvc.planCombinedInvoiceSettlement({
    paidAmount: 125123,
    matchedInvoice: { id: 301, amount: 50000, qris_unique_code: true },
    otherUnpaidInvoices: [{ id: 302, amount: 75000 }] });
  eq(plan.ambiguous, true, '#7 gabungan tagihan kode boolean perlu review');

  console.log(`\n${n} pemeriksaan Audit44 UANG lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
