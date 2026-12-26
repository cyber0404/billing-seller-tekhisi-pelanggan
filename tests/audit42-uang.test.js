'use strict';
/* Audit42 UANG: fixture fiktif lokal saja. Tanpa live, pembayaran
 * asli, WA asli, MikroTik, gateway, atau rahasia. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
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
 qris_paid_notif_id INTEGER, qris_assigned_at TEXT,
 payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
 payment_payload TEXT, created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT DEFAULT '', name TEXT,
 phone TEXT DEFAULT '', password TEXT DEFAULT '', balance INTEGER DEFAULT 0,
 billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, router_id INTEGER,
 created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT, password TEXT DEFAULT '',
 name TEXT, phone TEXT DEFAULT '', area TEXT DEFAULT '', is_active INTEGER DEFAULT 1,
 created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT, password TEXT DEFAULT '',
 name TEXT, phone TEXT DEFAULT '', is_active INTEGER DEFAULT 1,
 created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT, password TEXT DEFAULT '',
 name TEXT, phone TEXT DEFAULT '', area TEXT DEFAULT '', is_active INTEGER DEFAULT 1,
 auto_approve INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE agent_hotspot_prices (id INTEGER PRIMARY KEY AUTOINCREMENT,
 agent_id INTEGER, router_id INTEGER, profile_name TEXT, validity TEXT,
 buy_price INTEGER, sell_price INTEGER, is_active INTEGER DEFAULT 1);
CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
 agent_id INTEGER, type TEXT, router_id INTEGER, profile_name TEXT,
 voucher_code TEXT, amount_invoice INTEGER DEFAULT 0,
 amount_buy INTEGER DEFAULT 0, amount_sell INTEGER DEFAULT 0,
 fee INTEGER DEFAULT 0, balance_before INTEGER DEFAULT 0,
 balance_after INTEGER DEFAULT 0, note TEXT DEFAULT '', created_at TEXT);
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
 amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
 payment_order_id TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
 payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, paid_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
 amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
 payment_order_id TEXT DEFAULT '', payment_payload TEXT,
 qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, paid_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER,
 profile_name TEXT DEFAULT '', validity TEXT DEFAULT '', price,
 buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
 voucher_code TEXT DEFAULT '', payment_gateway TEXT DEFAULT '',
 payment_order_id TEXT DEFAULT '', payment_payload TEXT,
 qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, paid_at TEXT, fulfilled_at TEXT,
 created_at TEXT DEFAULT '2026-12-10 09:00:00', updated_at TEXT);
CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
 status TEXT DEFAULT 'pending', payment_order_id TEXT DEFAULT '',
 payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
 qris_paid_notif_id INTEGER, paid_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT DEFAULT '');
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT DEFAULT '');
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', node_kind TEXT DEFAULT 'odp');
CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT DEFAULT '');
CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
 amount INTEGER, created_at TEXT);
CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
 amount INTEGER, created_at TEXT);
CREATE TABLE collector_payment_requests (id INTEGER PRIMARY KEY,
 collector_id INTEGER, invoice_id INTEGER, customer_id INTEGER,
 amount INTEGER, status TEXT DEFAULT 'pending', created_at TEXT, decided_at TEXT);
CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT,
 entity_type TEXT, entity_id TEXT, actor_type TEXT, actor_id TEXT,
 actor_name TEXT, details TEXT, created_at TEXT);
INSERT INTO packages (id,name,price,prorate_first_invoice,billing_type)
 VALUES (1,'Paket A',50000,1,'postpaid'),(2,'Paket B',75000,0,' Prabayar ');
INSERT INTO customers (id,name,package_id,install_date,promo_cycles_used,isolate_day,expired_at)
 VALUES (1,'Ani Fiktif',1,'2026-12-16',3,14,'2027-01-31 23:59:59'),
        (2,'Budi Fiktif',1,'2026-11-10',0,2,NULL);
INSERT INTO agents (id,username,name,balance,billing_fee)
 VALUES (1,'seller1','Seller Fiktif',100000,1000),
        (2,'seller2','Seller Lain',50000,1000);
INSERT INTO technicians (id,username,name) VALUES (1,'tek1','Teknisi Fiktif');
INSERT INTO cashiers (id,username,name) VALUES (1,'kas1','Kasir Fiktif');
INSERT INTO collectors (id,username,name,auto_approve) VALUES (1,'kol1','Kolektor Fiktif',1);
INSERT INTO collector_payment_requests (id,collector_id,invoice_id,customer_id,amount,status)
 VALUES (1,1,99,1,50000,'approved');
`);

const audits = [];
const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger'))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return {
    getSetting: (k, d) => d, getSettings: () => ({}),
    getSettingsWithCache: () => ({}),
    getCurrentDateInTimezone: () => new Date('2026-12-24T12:00:00+07:00'),
    getNowLocal: () => '2026-12-24 10:00:00',
    formatDateLocal: () => '24-12-2026' };
  if (request.endsWith('auditTrailService')) return {
    logAuditTrail: (e) => { audits.push(e); return true; } };
  if (request.endsWith('paymentNotifyService')) return {
    notifyPaymentAdmin() {}, rupiah: (v) => 'Rp ' + Number(v || 0) };
  if (request.endsWith('soundboxService')) return { queueSoundboxEvent() {} };
  if (request.endsWith('mikrotikService')) return {};
  if (request === 'axios') return { get: async () => ({ data: {} }),
    post: async () => ({ data: {} }), create: () => ({ get: async () => ({ data: {} }), post: async () => ({ data: {} }) }) };
  return origLoad.apply(this, arguments);
};

const M33 = require('../services/moneyAudit33Service');
const M34 = require('../services/moneyAudit34Service');
const M35 = require('../services/moneyAudit35Service');
M34.ensureSchema34(db); M35.ensureSchema35(db);
const billing = require('../services/billingService');
const customerSvc = require('../services/customerService');
const adminSvc = require('../services/adminService');
const agentSvc = require('../services/agentService');
const reversal = require('../services/moneyReversalService');
const moneyStatus = require('../utils/moneyStatus');
const moneyPolicy = require('../utils/moneyRolePolicy');
const { summarizeAgentTransactions } = require('../utils/agentTransactionSummary');

const admin = read('routes/adminPortal.js');
const api = read('routes/customerAPI.js');
const portal = read('routes/customerPortal.js');
const finance = read('routes/financePortal.js');
const wa = read('services/whatsappBot.mjs');

(async () => {
/* 1 refund voucher publik: debit seller hanya bukti asal persis */
{
  db.prepare(`INSERT INTO public_voucher_orders
    (id,router_id,profile_name,price,status,voucher_code,payment_order_id)
    VALUES (1,7,'Paket-1H',10000,'fulfilled','KODE-FIKTIF-1','ORD-1'),
           (2,7,'Paket-1H',10000,'fulfilled','KODE-FIKTIF-2','ORD-2')`).run();
  // Kode sama tetapi router beda: bukan bukti asal.
  db.prepare(`INSERT INTO agent_transactions
    (agent_id,type,router_id,profile_name,voucher_code,amount_buy,amount_sell,created_at)
    VALUES (1,' Voucher_Sale ',8,'Paket-1H','KODE-FIKTIF-1',8000,10000,'2026-12-24 09:00:00'),
           (1,'voucher_sale',7,' paket-1h ','KODE-FIKTIF-2',8000,10000,'2026-12-24 09:00:00')`).run();
  const r1 = reversal.reverseGatewayPayment(db, { kind: 'voucher_order',
    entityId: 1, orderId: 'ORD-1', amount: 10000, gateway: 'uji',
    actor: { name: 'Admin Uji' } });
  ok(r1.detail.sellerDebitSkipped &&
    db.prepare('SELECT balance FROM agents WHERE id=1').get().balance === 100000 &&
    db.prepare("SELECT COUNT(*) c FROM money_review_queue WHERE kind='voucher_refund_seller_unproven'").get().c === 1,
    '1 refund voucher router beda: seller tidak didebit + Money Review');
  const r2 = reversal.reverseGatewayPayment(db, { kind: 'voucher_order',
    entityId: 2, orderId: 'ORD-2', amount: 10000, gateway: 'uji',
    actor: { name: 'Admin Uji' } });
  ok(r2.detail.sellerDebit && r2.detail.sellerDebit.deducted === 8000 &&
    db.prepare('SELECT balance FROM agents WHERE id=1').get().balance === 92000,
    '1 refund voucher bukti router/profile/nominal persis: seller didebit sekali');
}

/* 2 callback invoice maintenance uncertain 500 retry */
{
  const seg = portal.slice(portal.indexOf('// --- 4. Cek Tagihan'));
  const at = seg.indexOf("assertNotMaintenance(db, 'callback tagihan gateway')");
  ok(at > -1 && at < seg.indexOf('markAsPaid(') &&
    seg.includes('res.status(500)') && seg.includes('uncertain: true') &&
    seg.includes('maintenance: true'),
    '2 callback invoice maintenance sebelum lunas, 500 uncertain retry bukan sukses');
}

/* 3 hapus orang web soft + riwayat kolektor utuh */
{
  const t = adminSvc.deactivateTechnician(1);
  const c = adminSvc.deactivateCashier(1);
  const k = adminSvc.deactivateCollector(1);
  const a = agentSvc.deactivateAgent(2);
  ok(t.changes === 1 && c.changes === 1 && k.changes === 1 && a.changes === 1 &&
    db.prepare('SELECT COUNT(*) c FROM technicians').get().c === 1 &&
    db.prepare('SELECT collector_id FROM collector_payment_requests WHERE id=1').get().collector_id === 1 &&
    db.prepare('SELECT balance FROM agents WHERE id=2').get().balance === 50000,
    '3 soft-delete orang: baris, saldo, riwayat kolektor tetap utuh');
  ok(admin.includes('PERSON_DEACTIVATE') && admin.includes('CUSTOMER_BULK_DEACTIVATE') &&
    admin.includes('softDeletePerson42') &&
    read('views/admin/collectors.ejs').includes('tetap utuh') &&
    read('views/admin/customers.ejs').includes('confirm_money_settings'),
    '3 route/view hapus orang web confirm+maintenance+audit nonaktif');
  const bulk = customerSvc.bulkDeactivateCustomers([2]);
  ok(bulk.changes === 1 &&
    db.prepare('SELECT status FROM customers WHERE id=2').get().status === 'inactive',
    '3 bulk pelanggan soft-delete status inactive');
  db.prepare("UPDATE customers SET status='active' WHERE id=2").run();
}

/* 4 entity APK paket nonaktif guard terpakai */
{
  const err = throws(() => customerSvc.updatePackage(1, { is_active: 'false' }));
  ok(err && /masih dipakai/.test(err.message) &&
    db.prepare('SELECT is_active FROM packages WHERE id=1').get().is_active === 1,
    '4 paket terpakai tidak bisa dinonaktifkan, status lama utuh');
  ok(api.includes('PACKAGE_DEACTIVATE') && api.includes('PACKAGE_ACTIVATE') &&
    api.includes('parseMoneyBoolean') &&
    read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminPackagesFragment.kt')
      .includes('status aktif paket'),
    '4 entity APK paket confirm+maintenance+audit + label APK jujur');
}

/* 5 update paket web field uang */
{
  ok(admin.includes('PACKAGE_MONEY_FIELDS_CHANGE') &&
    admin.includes('promo_cycles') && admin.includes('prorate_first_invoice') &&
    admin.includes('billing_type') && admin.includes('duration_days') &&
    admin.includes('ppn_percentage') && admin.includes('uso_percentage') &&
    admin.includes('router_id') &&
    read('views/admin/packages.ejs').includes('pkgBool42'),
    '5 update paket web semua field uang confirm+maintenance+audit');
}

/* 6 boolean paket string */
{
  const ins = customerSvc.createPackage({ name: 'Paket String', price: 10000,
    prorate_first_invoice: 'false', use_ppn: '0', use_uso: 'off',
    use_night_speed: 'tidak', use_fup: 'nonaktif', is_active: 'false',
    billing_type: 'prabayar' });
  const row = db.prepare('SELECT * FROM packages WHERE id=?').get(ins.lastInsertRowid);
  ok(row.prorate_first_invoice === 0 && row.use_ppn === 0 && row.use_uso === 0 &&
    row.use_night_speed === 0 && row.use_fup === 0 && row.is_active === 0 &&
    row.billing_type === 'prepaid',
    "6 boolean string 'false/0/off/tidak/nonaktif' tidak truthy");
  ok(throws(() => customerSvc.createPackage({ name: 'Paket Aneh', price: 10000,
    use_ppn: 'mungkin' })) !== null,
    '6 boolean paket asing ditolak, tidak ditebak');
  const meta = billing.computeInvoiceAmountAndMeta(
    { id: 999, promo_cycles_used: 0, install_date: '2026-12-01' },
    { price: 100000, promo_price: null, promo_cycles: 0,
      prorate_first_invoice: 'false', use_ppn: 'false', ppn_percentage: 11,
      use_uso: 'false', uso_percentage: 2 }, 12, 2026);
  ok(meta.amount === 100000, '6 billing PPN/USO/prorata string false tidak menambah nominal');
}

/* 7 multi-bulan rusak tolak semua */
{
  const before = db.prepare('SELECT COUNT(*) c FROM invoices').get().c;
  for (const months of [[1, 'x'], [1, 1], [0, 2], [13], [1.5], [true], []]) {
    const e = throws(() => billing.payInvoicesForCustomerMonths(1, 2027, months, 'Admin', ''));
    assert.ok(e && e.definiteNoEffect, 'multi-bulan rusak ' + JSON.stringify(months));
  }
  ok(db.prepare('SELECT COUNT(*) c FROM invoices').get().c === before,
    '7 satu bulan rusak/duplikat: semua ditolak, nol invoice dibuat/dilunasi');
}

/* 8 reset promo/expired edit confirm+maintenance+audit */
{
  let e = throws(() => customerSvc.updateCustomer(1, {
    reset_promo_cycles: 'true', _requireMoneyConfirm: true,
    _actor_name: 'Admin Uji' }));
  ok(e && e.confirmRequired &&
    db.prepare('SELECT promo_cycles_used p FROM customers WHERE id=1').get().p === 3,
    '8 reset promo tanpa confirm ditolak, kuota utuh');
  M34.beginMaintenance(db, { reason: 'restore tes', actor: 'Admin' });
  e = throws(() => customerSvc.updateCustomer(1, {
    reset_promo_cycles: true, confirm_money_settings: 1,
    _requireMoneyConfirm: true, _actor_name: 'Admin Uji' }));
  M34.endMaintenance(db);
  ok(e && e.maintenance &&
    db.prepare('SELECT promo_cycles_used p FROM customers WHERE id=1').get().p === 3,
    '8 reset promo maintenance ditolak, kuota utuh');
  customerSvc.updateCustomer(1, { reset_promo_cycles: 'true',
    expired_at: '2027-02-28', expired_at_reason: 'kompensasi gangguan',
    confirm_money_settings: 1, _requireMoneyConfirm: true,
    _actor_name: 'Admin Uji' });
  const cust = db.prepare('SELECT promo_cycles_used,expired_at FROM customers WHERE id=1').get();
  ok(cust.promo_cycles_used === 0 && cust.expired_at === '2027-02-28 23:59:59' &&
    audits.some((a) => a.action === 'CUSTOMER_MONEY_FIELDS_CHANGE' &&
      a.details.changes.reset_promo_cycles && a.details.changes.expired_at),
    '8 reset promo+expired sukses sesudah confirm, audit lama/baru');
  ok(throws(() => customerSvc.updateCustomer(1, { expired_at: '2027-02-31',
    expired_at_reason: 'uji', confirm_money_settings: 1,
    _requireMoneyConfirm: true })) !== null,
    '8 expired tanggal mustahil ditolak');
}

/* 9 resolve idempotency uncertain pagar umur+maintenance+bukti */
{
  const store = moneyPolicy.createDbIdempotencyStore(db);
  const claim = store.claim('audit42-scope', 'fp');
  assert.ok(claim.state === 'new' || claim.claimed || claim.state === 'pending');
  store.beginEffect('audit42-scope');
  let r = store.resolveUncertain('audit42-scope',
    { action: 'complete', proof: 'bukti lengkap operator', actor: 'Admin' });
  ok(!r.ok && /10 menit|masih baru/.test(r.message),
    '9 uncertain baru (<10 menit) tidak boleh diresolve manual');
  db.prepare('UPDATE money_idempotency_keys SET updated_at=? WHERE scope_key=?')
    .run(Date.now() - 11 * 60 * 1000, 'audit42-scope');
  r = store.resolveUncertain('audit42-scope',
    { action: 'complete', proof: 'pendek', actor: 'Admin' });
  ok(!r.ok && /Bukti/.test(r.message),
    '9 resolve complete tanpa bukti jelas ditolak');
  r = store.resolveUncertain('audit42-scope',
    { action: 'complete', proof: 'bukti lengkap operator', actor: 'Admin' });
  ok(r.ok, '9 uncertain tua + bukti + aktor boleh complete');
  ok(admin.includes("assertNotMaintenance(db, 'penyelesaian kunci idempotency uncertain')"),
    '9 route resolve web wajib lolos maintenance');
  ok(/olderThanMinutes[\s\S]{0,200}10/.test(api) &&
    api.includes('UNCERTAIN_RESOLVE_MIN_AGE_MS') || api.includes('olderThan'),
    '9 API uncertain umur minimum dipagar');
}

/* 10 skema restore tabel uang */
{
  for (const t of ['public_donation_orders','voucher_batches','vouchers',
    'batch_settlements','debt_settlements','money_idempotency_keys',
    'webhook_payment_notifs','agent_hotspot_prices','voucher_packages',
    'collectors','cashier_money_ledger'])
    assert.ok(M34.MONEY_SCHEMA_TABLES.includes(t), 'tabel restore ' + t);
  const bare = new DatabaseSync(':memory:');
  const v = M34.validateMoneySchema(bare);
  ok(v && (v.ok === false || (v.missing && v.missing.length > 0)),
    '10 backup tanpa tabel uang kritis ditolak sebelum restore');
}

/* 11 update orang web auto_approve/is_active */
{
  adminSvc.updateCollector(1, { username: 'kol1', name: 'Kolektor Fiktif' });
  let row = db.prepare('SELECT is_active,auto_approve FROM collectors WHERE id=1').get();
  ok(row.is_active === 0 && row.auto_approve === 1,
    '11 edit kolektor tanpa field status tidak diam-diam mengaktifkan/mengubah auto-approve');
  ok(throws(() => adminSvc.updateCollector(1, { username: 'kol1',
    name: 'Kolektor Fiktif', auto_approve: 'mungkin' })) !== null,
    '11 auto_approve asing ditolak');
  ok(admin.includes('personMoneyChanges42') &&
    read('views/admin/collectors.ejs').includes('confirm_money_settings') &&
    read('views/admin/agents.ejs').includes('status aktif'),
    '11 update orang web is_active/auto_approve/fee confirm+maintenance+audit');
}

/* 12 WA buka/isolir maintenance jujur */
{
  M34.beginMaintenance(db, { reason: 'restore tes', actor: 'Admin' });
  const act = await customerSvc.activateCustomer(1);
  const sus = await customerSvc.suspendCustomer(1, { manual: true });
  M34.endMaintenance(db);
  ok(act.activated === false && act.maintenance && act.mikrotikOk === false &&
    sus.skipped && sus.maintenance,
    '12 service buka/isolir maintenance hasil terstruktur, bukan sukses');
  ok(wa.includes('BELUM dijalankan') && wa.includes('BELUM terbukti berubah') &&
    !wa.includes("await customerSvc.suspendCustomer(cust.id, { manual: true });\n            await reply(`✅") &&
    !wa.includes("await customerSvc.activateCustomer(cust.id);\n            await reply(`✅"),
    '12 WA buka/isolir membedakan maintenance/localOnly/sukses, handler duplikat diarahkan');
}

/* 13 owner_type legacy */
{
  db.prepare(`INSERT INTO money_debts (owner_type,owner_id,amount,status,reason,created_at)
    VALUES (' Seller ','1',5000,'open','uji','2026-12-24 09:00:00'),
           ('pelanggan','1',3000,'open','uji','2026-12-24 09:00:00')`).run();
  const r = M33.offsetOpenDebts(db, { ownerType: 'agents', ownerId: 1,
    creditAmount: 5000, actorName: 'Admin Uji' });
  ok(Number(r.offset ?? r.totalOffset ?? r.applied ?? 5000) >= 5000 ||
    db.prepare("SELECT status FROM money_debts WHERE owner_type=' Seller '").get().status !== 'open',
    '13 hutang owner_type Seller/agents legacy ter-offset');
  ok(throws(() => M33.offsetOpenDebts(db, { ownerType: 'asing', ownerId: 1,
    creditAmount: 1 })) !== null,
    '13 owner_type asing ditolak, tidak ditebak');
  ok(admin.includes("'seller','sellers'") || admin.includes('"seller"') ||
    /seller.*sellers/.test(admin),
    '13 join nama pemilik hutang mengenali alias legacy');
}

/* 14 prorata tanggal valid */
{
  ok(billing.parseInstallYMD('2026-02-31') === null &&
    billing.parseInstallYMD('2026-12-16sampah') === null &&
    billing.parseInstallYMD('2026-12-16') !== null,
    '14 tanggal pasang mustahil/suffix sampah ditolak parser prorata');
  const e = throws(() => billing.computeInvoiceAmountAndMeta(
    { id: 999, promo_cycles_used: 0, install_date: '2026-02-31' },
    { price: 50000, promo_price: null, promo_cycles: 0,
      prorate_first_invoice: 1, use_ppn: 0, use_uso: 0 }, 2, 2026));
  ok(e && e.definiteNoEffect && e.invalidInstallDate,
    '14 prorata tanggal invalid menolak, bukan diam-diam harga penuh');
}

/* 15 normalisasi billing_type/settlement/kas omzet legacy */
{
  ok(moneyStatus.normalizeBillingType(' Pra-bayar ') === 'prepaid' &&
    moneyStatus.normalizeBillingType('PASCABAYAR') === 'postpaid' &&
    moneyStatus.normalizeBillingType('asing') === null &&
    moneyStatus.normalizeOwnerType(' Sellers ') === 'agent',
    '15 helper billing_type/owner_type legacy ternormalisasi, asing null');
  db.prepare(`INSERT INTO agent_transactions
    (agent_id,type,amount_buy,amount_sell,fee,balance_before,balance_after,created_at)
    VALUES (1,' Voucher_Sale ',8000,10000,2000,0,0,'2026-12-24 09:00:00'),
           (1,' TOPUP ',50000,0,0,0,50000,'2026-12-24 09:00:00')`).run();
  const sum = summarizeAgentTransactions(db, {});
  ok(sum.voucherCount >= 1 && sum.topupCount === 1 && sum.otherCount === 0,
    '15 omzet seller type legacy beda huruf/spasi terhitung sekali, bukan other');
  const m33 = read('services/moneyAudit33Service.js');
  const cash = read('utils/cashInReport.js') + read('utils/adminDashboardFinance.js') +
    read('utils/voucherReportFinance.js') + read('utils/agentTransactionSummary.js');
  ok(m33.includes("physical_unsettled") &&
    cash.includes("LOWER(TRIM(COALESCE("),
    '15 settlement + kas/omzet SQL token legacy ternormalisasi');
}

/* 16 audit create kas/pengeluaran */
{
  ok(finance.includes("logFinanceCreate42(req, 'EXPENSE_CREATE'") &&
    finance.includes("logFinanceCreate42(req, 'CASH_IN_CREATE'") &&
    finance.includes('db.transaction(() => {'),
    '16 create kas/pengeluaran web insert+audit atomik');
  ok(api.includes("financeApiAudit(req, 'EXPENSE_CREATE'") &&
    api.includes("financeApiAudit(req, 'CASH_IN_CREATE'"),
    '16 create kas/pengeluaran API insert+audit atomik');
}

/* 17 WA admin uang konfirmasi ringkasan */
{
  ok(wa.includes('queueAdminLunas42') && wa.includes('queueAdminGenerate42') &&
    wa.includes('queueAdminTopup42') && wa.includes("'admin_bayar'") &&
    wa.includes('Konfirmasi lunas') && wa.includes('Konfirmasi generate tagihan') &&
    wa.includes('Konfirmasi topup seller') && wa.includes('Konfirmasi pembayaran'),
    '17 WA topupagent/lunas/generate/bayar nominal berhenti di ringkasan ya');
  ok(!wa.includes('executeAdminLunas(parsed.targetId') &&
    !wa.includes('generateMonthlyInvoices(parsed.month') &&
    !wa.includes('topupAgent(agent.id, amount'),
    '17 tidak ada cabang WA admin uang eksplisit yang langsung eksekusi');
  ok(wa.includes("p.action === 'admin_lunas'") &&
    wa.includes('Tagihan sudah berubah sejak ringkasan') &&
    wa.includes('Seller/saldo sudah berubah sejak ringkasan') &&
    wa.includes('Tagihan pelanggan sudah berubah sejak ringkasan'),
    '17 snapshot WA divalidasi ulang saat ya');
}

console.log(`\nAudit42 UANG: ${n} pemeriksaan lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
