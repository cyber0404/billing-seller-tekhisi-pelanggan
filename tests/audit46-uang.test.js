'use strict';
/* Audit46 UANG: fixture fiktif lokal saja. Tanpa live, pembayaran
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
db.function('NOW_LOCAL', () => '2026-12-25 10:00:00');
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
CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT DEFAULT '',
 password TEXT DEFAULT '', name TEXT DEFAULT '', phone TEXT DEFAULT '',
 area TEXT DEFAULT '', is_active INTEGER DEFAULT 1, auto_approve INTEGER DEFAULT 0,
 created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT DEFAULT '',
 password TEXT DEFAULT '', name TEXT DEFAULT '', phone TEXT DEFAULT '',
 is_active INTEGER DEFAULT 1, created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE cash_ledger (id INTEGER PRIMARY KEY, kind TEXT, amount INTEGER,
 entity_type TEXT, entity_id INTEGER, dedupe_key TEXT UNIQUE, note TEXT DEFAULT '',
 proven TEXT DEFAULT '1', created_at TEXT);
CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
 amount INTEGER, description TEXT DEFAULT '', payment_method TEXT DEFAULT '',
 recorded_by_name TEXT DEFAULT '', receipt_number TEXT DEFAULT '',
 row_version INTEGER DEFAULT 1, created_at TEXT);
CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
 amount INTEGER, description TEXT DEFAULT '', payment_method TEXT DEFAULT '',
 recorded_by_name TEXT DEFAULT '', receipt_number TEXT DEFAULT '',
 vendor TEXT DEFAULT '', row_version INTEGER DEFAULT 1, created_at TEXT);
INSERT INTO routers (id,name) VALUES (1,'Router Fiktif');
INSERT INTO packages (id,name,price) VALUES (1,'Paket A',50000);
INSERT INTO customers (id,name,package_id,status,pppoe_username,router_id,balance,auto_isolate)
 VALUES (1,'Ani Fiktif',1,'isolir','ani-fiktif',1,0,'ya'),
        (2,'Budi Fiktif',1,'aktif','budi-fiktif',1,100000,'tidak');
INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status)
 VALUES (101,1,12,2026,50000,'unpaid');
INSERT INTO agents (id,username,name,password,balance,router_id,is_active) VALUES
 (11,'seller-ya','Seller Ya','x',0,1,'ya'),
 (12,'seller-tidak','Seller Tidak','x',0,1,'tidak'),
 (13,'seller-nol','Seller Nol','x',0,1,'0');
INSERT INTO cashiers (id,username,name,is_active) VALUES
 (21,'kasir-aktif','Kasir Aktif','aktif'),(22,'kasir-mati','Kasir Mati','false');
INSERT INTO collectors (id,username,name,is_active,auto_approve) VALUES
 (31,'kol-ya','Kolektor Ya','ya','aktif'),(32,'kol-mati','Kolektor Mati','nonaktif','tidak');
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
    getCurrentDateInTimezone: () => new Date('2026-12-25T12:00:00+07:00'),
    getNowLocal: () => '2026-12-25 10:00:00',
    getWibNow: (instant) => instant instanceof Date ? instant : new Date('2026-12-25T12:00:00+07:00'),
    getWibDateString: () => '2026-12-25',
    getBroadcastDelaySeconds: () => 15,
    formatDateWib: () => '25-12-2026',
    formatTimeLocal: () => '10:00:00',
    formatDateLocal: () => '25-12-2026' };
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

const moneyStatus = require('../utils/moneyStatus');
const moneyPolicy = require('../utils/moneyRolePolicy');
const billingSvc = require('../services/billingService');
const customerSvc = require('../services/customerService');
const agentSvc = require('../services/agentService');
const adminSvc = require('../services/adminService');
const cashIn = require('../utils/cashInReport');
const reversal = require('../services/moneyReversalService');
const audit34 = require('../services/moneyAudit34Service');
const customerImport = require('../utils/customerImport');
const { parseBooleanSetting } = require('../utils/backupSchedule');

(async () => {
  /* 1. Alias isolir/aktif: auto-unisolate, RSC, peta, kolektor, cron */
  eq(moneyStatus.isCustomerIsolatedLegacyStatus(' Terisolir '), true, '#1 terisolir = isolir');
  eq(moneyStatus.isCustomerActiveStatus('aktif'), true, '#1 aktif = active');
  const paid46 = billingSvc.markAsPaid(101, 'Admin Fiktif');
  eq(paid46.changes, 1, '#1 tagihan pelanggan isolir lunas');
  await new Promise((r) => setTimeout(r, 100));
  eq(db.prepare('SELECT status FROM customers WHERE id=1').get().status, 'active',
    '#1 auto-unisolate alias isolir membuka layanan');
  ok(/isCustomerIsolatedLegacyStatus\(customer\.status\)/.test(read('services/agentService.js')),
    '#1 auto-unisolate seller alias isolir');
  ok(/'suspended','isolated','isolir','terisolir'/.test(read('services/mikrotikService.js')) &&
     /\['inactive','nonaktif'\]/.test(read('services/mikrotikService.js')),
    '#1 RSC profil isolir + disabled nonaktif alias');
  for (const f of ['views/admin/map.ejs', 'views/admin/map_mobile.ejs', 'views/tech/map.ejs']) {
    const src = read(f);
    ok(src.includes("'isolir','terisolir'") && src.includes("'active','aktif'"),
      '#1 peta alias isolir/aktif ' + f);
    ok(!/\['suspended','isolated'\]\.includes/.test(src), '#1 peta daftar lama hilang ' + f);
  }
  eq((read('routes/customerAPI.js').match(/peta kolektor/g) || []).length, 2,
    '#1 peta kolektor API alias isolir dua query');
  ok(/IN \('active','aktif'\)/.test(read('services/cronService.js')),
    '#1 cron auto-isolir pelanggan aktif alias');

  /* 2. Form settings boolean legacy gateway/WA/Telegram/QRIS/donasi */
  eq(parseBooleanSetting('ya', false), true, '#2 ya tampil aktif');
  eq(parseBooleanSetting('tidak', true), false, '#2 tidak tampil nonaktif');
  eq(parseBooleanSetting('false', true), false, '#2 false string bukan truthy');
  eq(parseBooleanSetting('0', true), false, '#2 0 string mati');
  const adminSrc = read('routes/adminPortal.js');
  for (const key of ['whatsapp_enabled', 'telegram_group_ai_enabled',
    'telegram_welcome_enabled', 'tripay_enabled', 'midtrans_enabled',
    'xendit_enabled', 'duitku_enabled', 'qris_static_enabled']) {
    ok(adminSrc.includes(`['${key}',`), '#2 render settings normalisasi ' + key);
  }
  ok(/donation_qris_enabled =\n/.test(adminSrc) && /whatsapp_ai_enabled =\n/.test(adminSrc),
    '#2 render donasi/WA AI khusus dinormalkan');
  ok(!/getSetting\('whatsapp_(billing_to_customer|auto_billing)_enabled', (true|false)\) \? 'checked'/.test(
    read('views/admin/broadcast.ejs')), '#2 checkbox broadcast bukan truthy string');

  /* 3. Badge/form seller/kasir/kolektor/auto-approve */
  const agents46 = agentSvc.getAllAgents();
  eq(agents46.find((a) => a.id === 11).is_active, 1, '#3 badge seller ya aktif');
  eq(agents46.find((a) => a.id === 12).is_active, 0, '#3 badge seller tidak nonaktif');
  eq(agents46.find((a) => a.id === 13).is_active, 0, '#3 badge seller 0 nonaktif');
  eq(agentSvc.getAgentById(12).is_active, 0, '#3 form seller tidak = 0');
  const cashiers46 = adminSvc.getAllCashiers();
  eq(cashiers46.find((c) => c.id === 21).is_active, 1, '#3 badge kasir aktif');
  eq(cashiers46.find((c) => c.id === 22).is_active, 0, '#3 badge kasir false nonaktif');
  const collectors46 = adminSvc.getAllCollectors();
  eq(collectors46.find((c) => c.id === 31).auto_approve, 1, '#3 badge auto-approve aktif');
  eq(collectors46.find((c) => c.id === 32).is_active, 0, '#3 badge kolektor nonaktif');
  eq(collectors46.find((c) => c.id === 32).auto_approve, 0, '#3 badge auto-approve tidak');
  ok(/autoIsolateValue46|is_active===true/.test(read('views/admin/cashiers.ejs')),
    '#3 form kasir legacy dinormalkan');

  /* 4. Polling web topup/donasi lunas/success */
  eq(moneyStatus.canonicalPaidStatus46('lunas'), 'paid', '#4 lunas kanonis paid');
  eq(moneyStatus.canonicalPaidStatus46(' Success '), 'paid', '#4 success kanonis paid');
  eq(moneyStatus.canonicalPaidStatus46('pending'), 'pending', '#4 pending tetap');
  ok(/canonicalPaidStatus46\(topup\.status/.test(read('routes/customerPortal.js')),
    '#4 polling topup pelanggan kanonis');
  ok(/canonicalPaidStatus46\(treq\.status/.test(read('routes/agentPortal.js')),
    '#4 polling topup seller kanonis');
  ok(/canonicalPaidStatus46\(order\.status\)/.test(read('app-customer.js')),
    '#4 polling donasi kanonis');
  for (const f of ['views/agent/dashboard.ejs', 'views/donate.ejs', 'views/qris_static.ejs']) {
    ok(read(f).includes("'paid','lunas','success'"), '#4 klien polling alias ' + f);
  }
  ok(read('views/customer/topup.ejs').includes("lunas: ['BERHASIL'"),
    '#4 badge topup pelanggan lunas berhasil');
  ok(!/terminal\.includes/.test(read('routes/customerAPI.js').split('\n')
    .filter((l) => l.includes('// Audit45')).join('\n')),
    '#4 komentar tidak menelan includes terminal topup');

  /* 5. Kas voucher lunas/success + refund + rekonsiliasi */
  eq(moneyStatus.isPaidVoucherOrderStatus('lunas'), true, '#5 voucher lunas uang masuk');
  eq(moneyStatus.isPaidVoucherOrderStatus('success'), true, '#5 voucher success uang masuk');
  const info46 = moneyPolicy.voucherOrderStatusInfo('lunas');
  eq(info46.status, 'paid', '#5 status info voucher lunas kanonis paid');
  eq(info46.paymentReceived, true, '#5 status info pembayaran diterima');
  eq(info46.isFulfilled, false, '#5 lunas belum tentu fulfilled');
  db.exec(`
  INSERT INTO public_voucher_orders
    (id,router_id,profile_name,price,status,paid_at,created_at) VALUES
    (701,1,'Paket V',10000,'lunas','2026-12-11 10:00:00','2026-12-11 10:00:00'),
    (702,1,'Paket V',12000,'success','2026-12-11 11:00:00','2026-12-11 11:00:00');`);
  const kas46 = cashIn.cashInComponents(db, '2026-12-01', '2026-12-31');
  eq(kas46.voucher, 22000, '#5 kas voucher lunas+success masuk');
  const recon46 = audit34.paymentsAfterBackup(db, '2026-12-11 09:00:00');
  ok(recon46.some((r) => r.kind === 'voucher_order' && Number(r.id) === 701),
    '#5 rekonsiliasi restore voucher lunas tercatat');
  const ref46 = reversal.reverseGatewayPayment(db, {
    kind: 'voucher_order', entityId: 702, orderId: 'VC-FIKTIF-1',
    amount: 12000, gateway: 'manual', reason: 'tes audit46',
    actor: { name: 'Admin Fiktif' } });
  eq(ref46.detail.transitioned, true, '#5 refund voucher success mentransisikan');
  eq(db.prepare('SELECT status FROM public_voucher_orders WHERE id=702').get().status,
    'refunded', '#5 voucher success jadi refunded');
  const kas46b = cashIn.cashInComponents(db, '2026-12-01', '2026-12-31');
  eq(kas46b.voucher, 22000, '#5 penjualan voucher refunded tetap periode penjualan');
  eq(ref46.detail.ledgerRecorded, true, '#5 ledger refund voucher tercatat');
  eq(db.prepare("SELECT COALESCE(SUM(amount),0) t FROM cash_ledger WHERE kind='refund_voucher_order'").get().t,
    -12000, '#5 ledger refund voucher sekali -12000');

  /* 6. auto_isolate legacy */
  const impYa = customerImport.normalizeImportRow(
    { Nama: 'Impor Fiktif', Status: 'aktif', 'Auto Isolir': 'ya' }, {});
  eq(impYa.ok && impYa.data.auto_isolate, 1, '#6 impor auto isolir ya + status aktif');
  eq(impYa.data.status, 'active', '#6 impor status aktif kanonis');
  const impTidak = customerImport.normalizeImportRow(
    { Nama: 'Impor Fiktif', Status: 'terisolir', 'Auto Isolir': 'tidak' }, {});
  eq(impTidak.data.auto_isolate, 0, '#6 impor auto isolir tidak mati');
  eq(impTidak.data.status, 'suspended', '#6 impor terisolir kanonis suspended');
  eq(customerImport.normalizeImportRow(
    { Nama: 'Impor Fiktif', 'Auto Isolir': 'mungkin' }, {}).ok, false,
    '#6 impor auto isolir asing ditolak');
  eq(customerImport.normalizeImportRow(
    { Nama: 'Impor Fiktif', auto_isolate: '0' }, {}).data.auto_isolate, 0,
    '#6 impor auto_isolate string 0 mati');
  // Edit nama saja: status aktif + auto_isolate ya lama bukan
  // perubahan sensitif, tidak menuntut konfirmasi palsu.
  db.exec("UPDATE customers SET status='aktif', auto_isolate='ya' WHERE id=2");
  customerSvc.updateCustomer(2, { name: 'Budi Fiktif Baru',
    _requireMoneyConfirm: true });
  const cust2 = db.prepare('SELECT status, auto_isolate FROM customers WHERE id=2').get();
  eq(cust2.status, 'active', '#6 edit status aktif kanonis tanpa konfirmasi palsu');
  eq(Number(cust2.auto_isolate), 1, '#6 edit auto_isolate ya dinormalkan 1');
  ok(/parseMoneyBoolean\(c\.auto_isolate\)/.test(read('routes/adminPortal.js')),
    '#6 export Auto Isolir legacy YA/TIDAK');
  ok(read('views/admin/customers.ejs').includes('autoIsolateValue46'),
    '#6 badge/form auto isolir legacy');

  /* 7. ID ketat permukaan uang */
  db.exec(`INSERT INTO cash_in (id,date,category,amount,row_version)
    VALUES (801,'2026-12-20','Lain-lain',5000,1);
    INSERT INTO expenses (id,date,category,amount,row_version)
    VALUES (802,'2026-12-20','Operasional',3000,1);`);
  ok(throws(() => audit34.updateCashRowWithAudit(db, {
    table: 'cash_in', id: '1e2', expectedVersion: 1,
    fields: { amount: 6000 }, actor: { name: 'Admin Fiktif' }, reason: 'tes' })),
    '#7 edit kas ID 1e2 ditolak');
  ok(throws(() => audit34.updateCashRowWithAudit(db, {
    table: 'cash_in', id: true, expectedVersion: 1,
    fields: { amount: 6000 }, actor: { name: 'Admin Fiktif' }, reason: 'tes' })),
    '#7 edit kas ID boolean ditolak');
  ok(throws(() => audit34.deleteCashRowWithAudit(db, {
    table: 'expenses', id: [802], expectedVersion: 1,
    actor: { name: 'Admin Fiktif' }, reason: 'tes hapus' })),
    '#7 hapus kas ID array ditolak');
  ok(throws(() => audit34.updateCashRowWithAudit(db, {
    table: 'cash_in', id: 801, expectedVersion: true,
    fields: { amount: 6000 }, actor: { name: 'Admin Fiktif' }, reason: 'tes' })),
    '#7 versi kas boolean ditolak');
  ok(throws(() => audit34.updateCashRowWithAudit(db, {
    table: 'cash_in', id: 801, expectedVersion: '1e0',
    fields: { amount: 6000 }, actor: { name: 'Admin Fiktif' }, reason: 'tes' })),
    '#7 versi kas 1e0 ditolak');
  const upd46 = audit34.updateCashRowWithAudit(db, {
    table: 'cash_in', id: '801', expectedVersion: '1',
    fields: { amount: 6000 }, actor: { name: 'Admin Fiktif' }, reason: 'tes' });
  eq(upd46.changes, 1, '#7 edit kas ID/versi string normal sah');
  ok(throws(() => reversal.payInvoiceWithCustomerBalance(db,
    { customerId: true, invoiceId: 101, actor: { name: 'Fiktif' } })),
    '#7 bayar saldo ID pelanggan boolean ditolak');
  ok(throws(() => reversal.payInvoiceWithCustomerBalance(db,
    { customerId: 2, invoiceId: [101], actor: { name: 'Fiktif' } })),
    '#7 bayar saldo ID tagihan array ditolak');
  const priceBatch = require('../utils/agentPriceBatch');
  ok(throws(() => priceBatch.validateAgentPriceItem({
    router_id: '1e2', profile_name: 'Paket V', buy_price: 8000, sell_price: 10000 })),
    '#7 harga seller router_id 1e2 ditolak');
  eq(priceBatch.validateAgentPriceItem({
    router_id: '1', profile_name: 'Paket V', buy_price: 8000,
    sell_price: 10000, is_active: 'ya' }).is_active, 1,
    '#7 harga seller router normal + is_active ya sah');
  for (const [f, label] of [
    ['routes/collectorPortal.js', 'struk kolektor'],
    ['routes/agentPortal.js', 'seller web'],
    ['routes/customerPortal.js', 'portal pelanggan'],
    ['app-customer.js', 'donasi'],
  ]) {
    ok(read(f).includes('strictPositiveId44'), '#7 ID ketat ' + label);
  }
  ok(!/const sellerId = Number\(req\.body\.sellerId\)/.test(
    read('routes/customerAPI.js') + read('routes/adminPortal.js')),
    '#7 sellerId batch/voucher bukan Number longgar');
  ok(!/const (agentId|batchId|invId) = Number\(req\.params\.id\)/.test(
    read('routes/adminPortal.js') + read('routes/customerAPI.js')),
    '#7 ID seller/batch/tagihan admin-API bukan Number longgar');

  console.log(`\n${n} pemeriksaan Audit46 UANG lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
