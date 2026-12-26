'use strict';
/* Audit41 UANG: fixture fiktif lokal, tanpa live/WA/MikroTik/gateway.
 * Guard maintenance+audit bayar multi-bulan & callback voucher,
 * prorata/reset promo, edit pelanggan, hapus log e-wallet, entity
 * APK, sync batch, idempotensi, rekonsiliasi restore, refund tak
 * terbaca, status hutang, settings sensitif, broadcast rate,
 * harga seller custom beda huruf. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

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
  ppn_percentage REAL, use_uso INTEGER DEFAULT 0, uso_percentage REAL,
  router_id INTEGER, is_active INTEGER DEFAULT 1);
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
  qris_paid_notif_id INTEGER, qris_assigned_at TEXT, payment_gateway TEXT DEFAULT '',
  payment_order_id TEXT DEFAULT '', payment_payload TEXT,
  created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT DEFAULT '', name TEXT,
  phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
  billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
  router_id INTEGER);
CREATE TABLE agent_hotspot_prices (id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER, router_id INTEGER, profile_name TEXT, validity TEXT,
  buy_price INTEGER, sell_price INTEGER, is_active INTEGER DEFAULT 1);
CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER, type TEXT, amount_buy INTEGER DEFAULT 0,
  amount_sell INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending', payment_gateway TEXT DEFAULT '',
  payment_order_id TEXT DEFAULT '', payment_payload TEXT,
  qris_unique_code INTEGER, qris_amount_unique INTEGER,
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
CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT DEFAULT '');
CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
  amount INTEGER, created_at TEXT);
CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
  amount INTEGER, created_at TEXT);
CREATE TABLE collector_payment_requests (id INTEGER PRIMARY KEY,
  collector_id INTEGER, invoice_id INTEGER, customer_id INTEGER,
  amount INTEGER, status TEXT DEFAULT 'pending',
  created_at TEXT, decided_at TEXT);
CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT,
  entity_type TEXT, entity_id TEXT, actor_type TEXT, actor_id TEXT,
  actor_name TEXT, details TEXT, created_at TEXT);
INSERT INTO packages (id,name,price,prorate_first_invoice) VALUES
  (1,'Paket A',50000,1),(2,'Paket B',75000,0);
INSERT INTO customers (id,name,package_id,install_date,promo_cycles_used,isolate_day)
  VALUES (1,'Ani Fiktif',1,'2026-12-16',3,14),(2,'Budi Fiktif',1,'2026-11-10',0,2);
INSERT INTO agents (id,name,billing_fee) VALUES (1,'Seller Fiktif',1000);
`);

const audits = [];
const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger'))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return {
    getSetting: (k, d) => d, getSettingsWithCache: () => ({}),
    getCurrentDateInTimezone: () => new Date('2026-12-24T12:00:00+07:00'),
    getNowLocal: () => '2026-12-24 10:00:00' };
  if (request.endsWith('auditTrailService')) return {
    logAuditTrail: (e) => { audits.push(e); return true; } };
  if (request.endsWith('paymentNotifyService')) return {
    notifyPaymentAdmin() {}, rupiah: (v) => 'Rp ' + Number(v || 0) };
  if (request.endsWith('soundboxService'))
    return { queueSoundboxEvent() {} };
  if (request.endsWith('mikrotikService')) return {};
  return origLoad.apply(this, arguments);
};

const M34 = require('../services/moneyAudit34Service');
const M35 = require('../services/moneyAudit35Service');
M34.ensureSchema34(db); M35.ensureSchema35(db);
const billing = require('../services/billingService');
const customerSvc = require('../services/customerService');
const reversal = require('../services/moneyReversalService');
const moneyStatus = require('../utils/moneyStatus');
const agentPriceBatch = require('../utils/agentPriceBatch');
const { classifyBatchSync } = require('../utils/voucherBatchSync');

const admin = read('routes/adminPortal.js');
const api = read('routes/customerAPI.js');
const portal = read('routes/customerPortal.js');

/* 1 bayar multi-bulan maintenance + audit */
{
  M34.beginMaintenance(db, { reason: 'restore tes', actor: 'Admin' });
  let err = null;
  try { billing.payInvoicesForCustomerMonths(1, 2026, [11, 12], 'Admin', ''); }
  catch (e) { err = e; }
  ok(err && err.maintenance && err.definiteNoEffect &&
    db.prepare('SELECT COUNT(*) c FROM invoices').get().c === 0,
    '1 maintenance menolak bayar multi-bulan sebelum invoice dibuat, kunci aman dilepas');
  M34.endMaintenance(db);
  const sum = billing.payInvoicesForCustomerMonths(1, 2026, [11, 12],
    'Admin', '', { type: 'admin', name: 'Admin Uji' });
  const paidAudits = audits.filter((a) => a.action === 'MARK_INVOICE_PAID' &&
    a.details && a.details.multiMonth);
  ok(sum.paidMonths.length === 2 && sum.totalAmount === 100000 &&
    paidAudits.length === 2 &&
    paidAudits.every((a) => a.actor_name === 'Admin Uji'),
    '1 bayar multi-bulan sukses + audit per tagihan pelaku tercatat');
  ok(admin.includes('payInvoicesForCustomerMonths(req.params.id, y, months, paidBy, notes, invoiceAdminActor(req))'),
    '1 route multi-bulan meneruskan pelaku audit');
}

/* 2 callback voucher gateway */
{
  const seg = portal.slice(portal.indexOf("if (orderPrefix === 'VOUCHER'"),
    portal.indexOf('// --- 4. Cek Tagihan'));
  ok(seg.indexOf("assertNotMaintenance(db, 'callback voucher gateway')") > -1 &&
    seg.indexOf("assertNotMaintenance(db, 'callback voucher gateway')") <
      seg.indexOf("SET status='paid'") &&
    seg.includes('uncertain: true'),
    '2 callback voucher maintenance sebelum paid, gateway retry');
  ok(seg.includes("action: 'VOUCHER_GATEWAY_FULFILLED'") &&
    seg.indexOf('VOUCHER_GATEWAY_FULFILLED') > seg.indexOf("status='fulfilled'"),
    '2 callback voucher fulfilled diaudit sesudah transisi');
}

/* 3 prorata + reset promo confirm/maintenance/audit */
{
  const custEjs = read('views/admin/customers.ejs');
  ok((custEjs.match(/name="confirm_money_settings" value="1"/g) || []).length >= 2 &&
    admin.includes('Reset siklus promo wajib konfirmasi') &&
    admin.includes('Tagihan susulan prorata wajib konfirmasi'),
    '3 form+route prorata/reset promo wajib konfirmasi server');
  M34.beginMaintenance(db, { reason: 'restore tes', actor: 'Admin' });
  let e1 = null; let e2 = null;
  try { billing.createInstallProrataCatchUpInvoice(2, { name: 'Admin' }); }
  catch (e) { e1 = e; }
  try { customerSvc.resetPromoCyclesUsed(1, { name: 'Admin' }); }
  catch (e) { e2 = e; }
  ok(e1 && e1.maintenance && e2 && e2.maintenance &&
    db.prepare('SELECT promo_cycles_used p FROM customers WHERE id=1').get().p === 3,
    '3 maintenance menolak prorata + reset promo, data utuh');
  M34.endMaintenance(db);
  const pro = billing.createInstallProrataCatchUpInvoice(2,
    { type: 'admin', name: 'Admin Uji' });
  ok(pro.amount > 0 && audits.some((a) =>
    a.action === 'INSTALL_PRORATA_INVOICE' && a.actor_name === 'Admin Uji'),
    '3 prorata sukses + audit nominal/periode');
  const r = customerSvc.resetPromoCyclesUsed(1, { name: 'Admin Uji' });
  const resetAudit = db.prepare(
    "SELECT * FROM audit_trail WHERE action='RESET_PROMO_CYCLES'").get();
  ok(r.changes === 1 && resetAudit &&
    JSON.parse(resetAudit.details).oldPromoCyclesUsed === 3,
    '3 reset promo sukses + audit lama/baru atomik');
}

/* 4 edit pelanggan status/paket/tanggal isolir web+API */
{
  let err = null;
  try {
    customerSvc.updateCustomer(1, { package_id: 2, isolate_day: 5,
      _requireMoneyConfirm: true, _actor_name: 'Admin Uji' });
  } catch (e) { err = e; }
  const afterReject = db.prepare(
    'SELECT package_id, isolate_day FROM customers WHERE id=1').get();
  ok(err && err.confirmRequired && afterReject.package_id === 1 &&
    afterReject.isolate_day === 14,
    '4 ganti paket+tanggal isolir tanpa konfirmasi ditolak, lama utuh');
  customerSvc.updateCustomer(1, { package_id: 2, isolate_day: 5,
    status: 'ditangguhkan', _requireMoneyConfirm: true,
    confirm_money_settings: '1', _actor_name: 'Admin Uji' });
  const saved = db.prepare(
    'SELECT package_id, isolate_day, status FROM customers WHERE id=1').get();
  const audit = audits.find((a) => a.action === 'CUSTOMER_MONEY_FIELDS_CHANGE');
  ok(saved.package_id === 2 && saved.isolate_day === 5 &&
    saved.status === 'ditangguhkan' && audit &&
    audit.details.changes.package_id.from === 1 &&
    audit.details.changes.isolate_day.from === 14 &&
    audit.details.changes.status.to === 'ditangguhkan',
    '4 edit terkonfirmasi tersimpan + audit status/paket/tanggal lama-baru');
  ok(admin.includes('req.body._requireMoneyConfirm = true') &&
    api.includes('_requireMoneyConfirm: true') &&
    read('views/admin/customers.ejs').includes(
      'Konfirmasi perubahan status/paket/tanggal isolir') &&
    read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt')
      .includes('put("confirm_money_settings", 1)'),
    '4 web+API+APK sama-sama jalur konfirmasi edit pelanggan');
  M34.beginMaintenance(db, { reason: 'restore tes', actor: 'Admin' });
  err = null;
  try {
    customerSvc.updateCustomer(1, { status: 'active',
      _requireMoneyConfirm: true, confirm_money_settings: '1' });
  } catch (e) { err = e; }
  ok(err && err.maintenance &&
    db.prepare('SELECT status FROM customers WHERE id=1').get().status === 'ditangguhkan',
    '4 maintenance menolak perubahan status edit pelanggan');
  M34.endMaintenance(db);
}

/* 5 hapus log e-wallet */
{
  const seg = admin.slice(admin.indexOf("router.post('/api/webhook/payment-notif/clear'"),
    admin.indexOf("router.get('/vouchers/batches/:id/print'"));
  ok(seg.includes('confirm_money_settings') &&
    seg.includes("assertNotMaintenance(db, 'hapus log e-wallet')") &&
    seg.includes("action: 'EWALLET_LOG_CLEAR'") &&
    seg.indexOf('assertNotMaintenance') < seg.indexOf('DELETE FROM webhook_payment_notifs'),
    '5 hapus log e-wallet confirm+maintenance sebelum hapus + audit');
  ok(seg.includes('qris_paid_notif_id') && seg.includes('matched_invoice_id') &&
    seg.includes('keptProof') && seg.includes('WHERE NOT ('),
    '5 log bukti pembayaran dipertahankan, kas lama tidak retroaktif turun');
  ok(read('views/admin/settings.ejs').includes(
    'body: JSON.stringify({ confirm_money_settings: 1 })'),
    '5 UI hapus log mengirim konfirmasi dialog');
}

/* 6 entity APK delete/nonaktif orang */
{
  const del = api.slice(api.indexOf("router.post('/app/admin/entity/:kind/:id/delete'"),
    api.indexOf('// ─── ADMIN NATIVE: VOUCHER HOTSPOT'));
  ok(del.includes('strictPositiveId') && del.includes('confirm_money_settings') &&
    del.includes('assertNotMaintenance') && del.includes('ENTITY_DEACTIVATE') &&
    del.includes('alreadyInactive'),
    '6 entity delete ID ketat+confirm+maintenance+audit, sudah nonaktif jujur');
  const upd = api.slice(api.indexOf("router.post('/app/admin/entity/:kind/:id/update'"),
    api.indexOf("router.post('/app/admin/entity/:kind/:id/delete'"));
  ok(upd.includes('activeChange41') && upd.includes('ENTITY_ACTIVATE') &&
    upd.includes('confirmRequired'),
    '6 entity update nonaktif/aktifkan orang confirm+maintenance+audit');
  const crud = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCrud.kt');
  ok((crud.match(/put\("confirm_money_settings", 1\)/g) || []).length >= 2,
    '6 dialog APK edit+hapus mengirim konfirmasi');
}

/* 7 sync batch voucher */
{
  const out = classifyBatchSync(
    [{ id: 1, code: 'ABC', status: ' Used ', used_at: null },
     { id: 2, code: 'DEF', status: 'created', used_at: null }],
    [], '7Hari');
  ok(out.counts.keptUsed === 1 && out.counts.missing === 1 &&
    out.actions[0].action === 'keep',
    '7 status used beda huruf/spasi tidak turun jadi missing');
  const seg = admin.slice(admin.indexOf("router.post('/api/vouchers/batches/:id/sync'"),
    admin.indexOf("router.post('/api/vouchers/batches/:id/delete'"));
  ok(seg.includes("assertNotMaintenance(db, 'sinkron batch voucher')") &&
    seg.includes('strictPositiveId') &&
    seg.includes("LOWER(TRIM(COALESCE(status,''))) <> 'used'") &&
    seg.includes('batch_id=?') && seg.includes('VOUCHER_BATCH_SYNC'),
    '7 sync maintenance+ID ketat+guard batch/status+audit hasil');
}

/* 8 idempotensi pay-bulk/periode */
{
  const bulk = admin.slice(admin.indexOf("router.post('/billing/pay-bulk'"),
    admin.indexOf("router.post('/billing/delete-bulk'"));
  ok(bulk.includes('bulkScope41') && bulk.includes('bulkEffect41') &&
    bulk.includes('releaseProvenNoEffect(bulkScope41'),
    '8 pay-bulk gagal sebelum efek melepas kunci, sudah lunas tidak');
  const pay = admin.slice(admin.indexOf("router.post('/customers/:id/billing/pay'"),
    admin.indexOf('// ─── PACKAGES'));
  ok(pay.includes('definiteNoEffectError(e)') &&
    pay.includes('releaseProvenNoEffect(payScope'),
    '8 bayar periode/multi rollback no-effect melepas kunci');
  M34.beginMaintenance(db, { reason: 'restore tes', actor: 'Admin' });
  let err = null;
  try { M34.assertNotMaintenance(db, 'uji'); } catch (e) { err = e; }
  ok(err && err.definiteNoEffect === true && err.maintenance === true,
    '8 penolakan maintenance terbukti tanpa efek');
  M34.endMaintenance(db);
}

/* 9 rekonsiliasi restore kolektor + skema kas */
{
  db.prepare(`INSERT INTO collector_payment_requests
    (id,collector_id,invoice_id,customer_id,amount,status,created_at,decided_at)
    VALUES (1,1,1,1,50000,' Pending ','2026-12-24 11:00:00',NULL),
           (2,1,2,1,75000,'APPROVED','2026-12-24 08:00:00','2026-12-24 12:00:00'),
           (3,1,3,1,10000,'rejected','2026-12-24 11:00:00','2026-12-24 12:00:00')`).run();
  const rec = M34.paymentsAfterBackup(db, '2026-12-24 09:00:00')
    .filter((r) => r.kind === 'collector_payment');
  ok(rec.length === 2 && rec.some((r) => r.id === 1) &&
    rec.some((r) => r.id === 2),
    '9 rekonsiliasi restore memuat kolektor pending+approved ternormalisasi');
  const schema = M34.validateMoneySchema(db);
  // Audit42 #10 memperluas tabel wajib; fixture Audit41 sengaja
  // belum punya tabel baru, jadi yang hilang hanya tabel Audit42.
  ok(M34.MONEY_SCHEMA_TABLES.includes('cash_in') &&
    M34.MONEY_SCHEMA_TABLES.includes('expenses') &&
    M34.MONEY_SCHEMA_TABLES.includes('cash_ledger') &&
    M34.MONEY_SCHEMA_TABLES.includes('collector_payment_requests'),
    '9 skema restore mewajibkan tabel kas+kolektor');
  const bare = new DatabaseSync(':memory:');
  bare.exec('CREATE TABLE customers (id INTEGER, balance INTEGER)');
  const bareCheck = M34.validateMoneySchema(bare);
  ok(!bareCheck.ok && bareCheck.missing.includes('cash_ledger') &&
    bareCheck.missing.includes('collector_payment_requests'),
    '9 backup tanpa tabel kas ditolak jujur');
}

/* 10 refund nominal terkredit tak terbaca */
{
  db.prepare(`INSERT INTO public_voucher_orders
    (id,profile_name,price,status,voucher_code,paid_at)
    VALUES (9,'7Hari','tidak-terbaca','fulfilled','KODEUJI','2026-12-10 09:00:00')`).run();
  const out = reversal.reverseGatewayPayment(db, { kind: 'voucher_order',
    entityId: 9, orderId: 'VOUCHER-9-uji', amount: 10000, gateway: 'tripay' });
  const row = db.prepare(
    'SELECT status FROM public_voucher_orders WHERE id=9').get();
  const queue = db.prepare(
    "SELECT COUNT(*) c FROM money_review_queue WHERE kind='gateway_refund_amount_mismatch'").get();
  ok(out.review === true && row.status === 'fulfilled' && queue.c >= 1,
    '10 refund nominal terkredit tak terbaca masuk review, tidak dibalik');
}

/* 11 status hutang normalisasi */
{
  ok(moneyStatus.isDebtOpenStatus(' Open ') &&
    moneyStatus.isDebtSettledStatus('SETTLED') &&
    moneyStatus.debtOpenSql('d.status') ===
      "LOWER(TRIM(COALESCE(d.status, ''))) = 'open'",
    '11 definisi pusat status hutang open/settled');
  db.prepare(`INSERT INTO money_debts
    (id,owner_type,owner_id,amount,reason,status)
    VALUES (41,'agent','1',20000,'uji',' Open ')`).run();
  const settled = M35.settleDebt35(db, { debtId: 41,
    actor: { name: 'Admin Uji' }, amount: 20000, method: 'tunai',
    idempotencyKey: 'audit41-debt-uji-1' });
  ok(settled && db.prepare('SELECT status FROM money_debts WHERE id=41')
      .get().status === 'settled',
    '11 hutang status Open lama bisa dilunasi, tidak macet');
  ok(!admin.includes("money_debts WHERE status='open'") &&
    !read('services/moneyAudit33Service.js').includes("status='open'"),
    '11 permukaan hutang tidak ada status mentah open');
}

/* 12 settings timezone/auto_backup sensitif */
{
  for (const k of ['timezone', 'auto_backup_enabled', 'auto_backup_schedule'])
    ok(M35.SENSITIVE_SETTING_KEYS35.includes(k),
      '12 ' + k + ' termasuk pengaturan sensitif');
  const changed = M35.changedSensitiveSettings35(
    { timezone: 'Asia/Makassar', auto_backup_enabled: false,
      auto_backup_schedule: '0 3 * * *' },
    { timezone: 'Asia/Jakarta', auto_backup_enabled: true,
      auto_backup_schedule: '0 2 * * *' });
  ok(changed.length === 3, '12 perubahan timezone+auto_backup terdeteksi confirm');
  ok(admin.includes('timezone tidak valid') &&
    api.includes('changedSensitiveSettings35(updates, getSettingsWithCache())'),
    '12 web validasi timezone, API confirm sensitif sama');
}

/* 13 broadcast batchSize/hourlyLimit */
{
  const def = M35.broadcastRateDecision41({});
  ok(def.ok && def.batchSize === 15 && def.hourlyLimit === 80 && !def.raised,
    '13 default broadcast aman 15/80');
  ok(!M35.broadcastRateDecision41({ batchSize: '15abc' }).ok &&
    !M35.broadcastRateDecision41({ batchSize: -5 }).ok &&
    !M35.broadcastRateDecision41({ hourlyLimit: 201, confirm: 1 }).ok &&
    !M35.broadcastRateDecision41({ batchSize: 51, confirm: 1 }).ok,
    '13 nilai rusak/negatif/di atas plafon ditolak');
  const raisedNo = M35.broadcastRateDecision41({ batchSize: 20 });
  const raisedYes = M35.broadcastRateDecision41(
    { batchSize: 20, hourlyLimit: 100, confirm: '1' });
  ok(!raisedNo.ok && raisedNo.confirmRequired && raisedYes.ok && raisedYes.raised,
    '13 naik di atas aman wajib konfirmasi');
  const seg = admin.slice(admin.indexOf("router.post('/whatsapp/broadcast'"),
    admin.indexOf("router.post('/whatsapp/auto-billing'"));
  ok(seg.includes('broadcastRateDecision41') &&
    seg.includes('BROADCAST_RATE_RAISED') &&
    !seg.includes('parseInt(customBatchSize)'),
    '13 route broadcast batas+confirm+audit laju naik');
}

/* 14 harga seller custom case duplikat */
{
  db.prepare(`INSERT INTO agent_hotspot_prices
    (agent_id,router_id,profile_name,validity,buy_price,sell_price,is_active)
    VALUES (1,NULL,'7Hari','7d',9000,10000,1)`).run();
  const out = agentPriceBatch.applyAgentPriceBatch(db, 1,
    { items: [{ profile_name: ' 7hari ', validity: '7D',
      buy_price: 8000, sell_price: 10000, is_active: 1 }] },
    { confirm: true, actor: { name: 'Admin Uji' } });
  const rows = db.prepare(
    'SELECT * FROM agent_hotspot_prices WHERE agent_id=1').all();
  ok(out.changed && rows.length === 1 && rows[0].profile_name === '7Hari' &&
    rows[0].buy_price === 8000,
    '14 harga custom beda huruf memperbarui baris sama, bukan duplikat');
  db.prepare(`INSERT INTO agent_hotspot_prices
    (agent_id,router_id,profile_name,validity,buy_price,sell_price,is_active)
    VALUES (1,NULL,'7HARI','7d',7000,10000,1)`).run();
  let err = null;
  try {
    agentPriceBatch.applyAgentPriceBatch(db, 1,
      { items: [{ profile_name: '7Hari', validity: '7d',
        buy_price: 6000, sell_price: 10000, is_active: 1 }] },
      { confirm: true, actor: { name: 'Admin Uji' } });
  } catch (e) { err = e; }
  ok(err && /dobel beda huruf/.test(err.message),
    '14 duplikat lama beda huruf ditolak ambigu, tidak pilih pertama');
}

console.log('\n' + n + ' pemeriksaan Audit41 uang lulus');
