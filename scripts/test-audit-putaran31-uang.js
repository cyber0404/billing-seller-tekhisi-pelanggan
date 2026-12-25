'use strict';
/** Audit putaran 31 kelompok UANG:
 * 1) Callback gateway (signature + pembuatan transaksi TIDAK
 *    diubah): nominal callback diparse per gateway dan wajib
 *    cocok persis order tersimpan (payment_order_id +
 *    payment_gateway + nominal, termasuk fee_customer Tripay
 *    yang tersimpan di payload) sebelum kredit. Mismatch/
 *    basi/tidak dikenal/dobel sesudah lunas tidak dikredit dan
 *    admin di-alert review/refund (dedupe per order+alasan+
 *    nominal). Callback sah cocok jalan persis seperti lama
 *    (invoice/topup pelanggan/topup seller/voucher).
 * 2) Batal lunas admin: wajib alasan+actor audit, hanya dari
 *    lunas, reversal saldo Seller + ledger transaksi atomik,
 *    catatan lama dipertahankan, order gateway lama dibersihkan.
 *    Hapus invoice: lunas dilarang, hanya belum bayar + alasan
 *    + snapshot audit; bulk menghitung perubahan nyata dan
 *    melaporkan yang dilewati per ID.
 * 3) Kas Masuk Riil satu definisi (utils/cashInReport) untuk
 *    web/print/CSV/mingguan: tambah topup saldo pelanggan +
 *    kode unik QRIS statis TERBUKTI (qris_paid_notif_id cocok
 *    nominal unik; invoice gabungan kode sekali), komponen
 *    lama tidak berubah definisinya.
 * Lokal saja: DB in-memory, signature gateway fixture sah,
 * MikroTik/WA di-stub, tanpa jaringan/pembayaran asli/build/
 * upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 19:00:00');
rawDb.exec(`
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER DEFAULT 0,
    billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
    address TEXT DEFAULT '', pppoe_username TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0, package_id INTEGER,
    created_at TEXT DEFAULT '2026-12-01 09:00:00');
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    period_month INTEGER, period_year INTEGER, amount INTEGER,
    status TEXT DEFAULT 'unpaid', paid_at TEXT, paid_by_name TEXT DEFAULT '',
    notes TEXT DEFAULT '', qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, qris_paid_notif_id INTEGER,
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT,
    created_at TEXT DEFAULT '2026-12-01 09:00:00');
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT,
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, qris_paid_notif_id INTEGER, paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY, agent_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT, paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, type TEXT, invoice_id INTEGER, customer_id INTEGER,
    router_id INTEGER, profile_name TEXT DEFAULT '', voucher_code TEXT DEFAULT '',
    voucher_password TEXT DEFAULT '', amount_invoice INTEGER DEFAULT 0,
    amount_buy INTEGER DEFAULT 0, amount_sell INTEGER DEFAULT 0,
    fee INTEGER DEFAULT 0, balance_before INTEGER DEFAULT 0,
    balance_after INTEGER DEFAULT 0, note TEXT DEFAULT '',
    digi_price INTEGER DEFAULT 0, digi_status TEXT DEFAULT '',
    created_at TEXT DEFAULT '2026-12-24 09:00:00');
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, router_id INTEGER,
    profile_name TEXT, validity TEXT DEFAULT '', price INTEGER,
    buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT,
    voucher_code TEXT DEFAULT '', voucher_password TEXT DEFAULT '',
    voucher_comment TEXT DEFAULT '', wa_sent INTEGER DEFAULT 0,
    wa_sent_at TEXT, wa_error TEXT DEFAULT '',
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, qris_paid_notif_id INTEGER,
    paid_at TEXT, fulfilled_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY,
    donor_name TEXT DEFAULT '', donor_phone TEXT DEFAULT '', amount INTEGER,
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_paid_notif_id INTEGER, status TEXT DEFAULT 'pending',
    paid_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, profile_name TEXT,
    price INTEGER, validity TEXT, is_active INTEGER DEFAULT 1,
    router_id INTEGER, prefix TEXT DEFAULT '', code_length INTEGER DEFAULT 8,
    charset TEXT DEFAULT 'numbers');
  CREATE TABLE cash_in (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
    amount INTEGER, description TEXT DEFAULT '');
  CREATE TABLE expenses (id INTEGER PRIMARY KEY, date TEXT, category TEXT,
    amount INTEGER, description TEXT DEFAULT '');
  CREATE TABLE webhook_payment_notifs (id INTEGER PRIMARY KEY, service TEXT,
    content TEXT DEFAULT '', parsed_amount INTEGER, parsed_ok INTEGER DEFAULT 1,
    matched_invoice_id INTEGER, created_at TEXT DEFAULT '2026-12-24 09:00:00');
  CREATE TABLE tickets (id INTEGER PRIMARY KEY, created_at TEXT);
  INSERT INTO packages VALUES (1, 'Paket 50rb', 50000, 'postpaid', 30);
  INSERT INTO customers (id, name, phone, balance, package_id)
    VALUES (1, 'Pelanggan Satu', '081200000001', 1000, 1),
    (2, 'Pelanggan Dua', '081200000002', 1000, 1),
    (3, 'Pelanggan Tiga', '081200000003', 1000, 1),
    (4, 'Pelanggan Empat', '081200000004', 1000, 1),
    (5, 'Pelanggan Lima', '081200000005', 1000, 1),
    (6, 'Pelanggan Enam', '081200000006', 1000, 1),
    (7, 'Pelanggan Tujuh', '081200000007', 1000, 1),
    (8, 'Pelanggan Delapan', '081200000008', 1000, 1),
    (9, 'Pelanggan Sembilan', '081200000009', 1000, 1),
    (10, 'Pelanggan Sepuluh', '081200000010', 1000, 1),
    (11, 'Pelanggan Sebelas', '081200000011', 1000, 1),
    (12, 'Pelanggan Duabelas', '081200000012', 1000, 1);
  INSERT INTO agents (id, username, name, phone, balance, billing_fee)
    VALUES (1, 'seller1', 'Seller Satu', '081300000001', 500000, 2000);
  INSERT INTO voucher_packages (id, profile_name, price, validity, is_active, router_id)
    VALUES (1, '1hari', 10000, '1d', 1, 1);
`);
const db = {
  prepare: (sql) => rawDb.prepare(sql),
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  transaction: (fn) => (...args) => {
    rawDb.exec('BEGIN');
    try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
    catch (e) { try { rawDb.exec('ROLLBACK'); } catch (_) {} throw e; }
  },
  getAppSetting: (k, d) => d,
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);
const one = (sql, ...a) => rawDb.prepare(sql).get(...a);
const all = (sql, ...a) => rawDb.prepare(sql).all(...a);

// ---------- Stub modul ----------
const settings = {
  company_header: 'GobesNet', whatsapp_enabled: false,
  tripay_enabled: true, tripay_api_key: 'tripay-api-fixture',
  tripay_private_key: 'tripay-private-fixture', tripay_merchant_code: 'T123',
  midtrans_enabled: true, midtrans_server_key: 'midtrans-server-fixture',
  xendit_enabled: true, xendit_api_key: 'xendit-api-fixture',
  xendit_callback_token: 'xendit-token-fixture',
  duitku_enabled: true, duitku_merchant_code: 'D123',
  duitku_api_key: 'duitku-api-fixture',
};
const settingsStub = {
  getSetting: (k, d) => (k in settings ? settings[k] : d),
  getSettings: () => settings, getSettingsWithCache: () => settings,
  getNowLocal: () => '2026-12-24 19:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T19:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  getNowLocalISO: () => '2026-12-24T19:00:00',
  formatDateLocal: (v) => String(v || ''), formatTimeLocal: (v) => String(v || ''),
};
const notifyEvents = [];
const hotspotUsers = [];
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'axios') {
    return { post: async () => ({ data: {} }), get: async () => ({ data: {} }) };
  }
  if (/config\/database$/.test(request)) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) return settingsStub;
  if (/middleware\/rateLimiter$/.test(request)) {
    const mw = (req, res, next) => next();
    return { loginRateLimiter: mw, otpResendRateLimiter: mw,
      otpVerifyRateLimiter: mw, publicRateLimiter: mw, registerRateLimiter: mw };
  }
  if (/middleware\/attendanceUpload$/.test(request)) {
    return { uploadExists: () => false };
  }
  if (/services\/paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin: (ev) => { notifyEvents.push(ev); },
      rupiah: (v) => 'Rp ' + Number(v || 0).toLocaleString('id-ID') };
  }
  if (/services\/techWaNotifyService$/.test(request)) {
    return { enqueuePaymentCustomer: () => ({ queued: 1 }) };
  }
  if (/services\/customerService$/.test(request)) {
    return {
      getCustomerById: (id) => one('SELECT * FROM customers WHERE id=?', id) || null,
      getAllCustomers: () => all('SELECT * FROM customers'),
      getAllPackages: () => [], getPackageById: () => null,
      activateCustomer: async () => true,
    };
  }
  if (/services\/mikrotikService$/.test(request)) {
    return {
      addHotspotUser: async (data, routerId) => { hotspotUsers.push({ ...data, routerId }); return {}; },
      kickPppoeUser: async () => false, kickHotspotUser: async () => false,
      voucherRouterInfo: () => ({ voucherRouter: { id: 1 } }),
      lockedVoucherRouterId: (id) => (id == null ? 1 : id),
      getHotspotUserProfiles: async () => [],
    };
  }
  if (/services\/whatsappService$/.test(request)) {
    return { formatPaymentSuccessMessage: () => 'lunas',
      formatUnpaidInvoicesSummary: () => ({ totalAmount: 0, periodText: '', isMultiple: false, breakdownText: '' }) };
  }
  if (/services\/(billingService|paymentService|uniqueCodeService|auditTrailService|anomalyHealthService|moneyAudit32Service|moneyAudit33Service|moneyReversalService)(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/services\//.test(request)) return genericStub;
  if (request === 'jimp') return { Jimp: class {} };
  if (request === '@zxing/library') {
    return { BinaryBitmap: class {}, HybridBinarizer: class {},
      RGBLuminanceSource: class {}, MultiFormatReader: class {},
      BarcodeFormat: {}, DecodeHintType: {} };
  }
  return origLoad.apply(this, arguments);
};

const guard = require(path.join(root, 'utils/paymentCallbackGuard.js'));
const cashInReport = require(path.join(root, 'utils/cashInReport.js'));
const billing = require(path.join(root, 'services/billingService.js'));
const auditTrail = require(path.join(root, 'services/auditTrailService.js'));

(async () => {
  // ===== 1. Guard nominal/order (unit) =====
  eq(guard.parseGatewayCallbackAmount('Tripay', { total_amount: 51000 }), 51000,
    'guard31: Tripay total_amount terbaca');
  eq(guard.parseGatewayCallbackAmount('Midtrans', { gross_amount: '50000.00' }), 50000,
    'guard31: Midtrans gross_amount .00 terbaca');
  eq(guard.parseGatewayCallbackAmount('Midtrans', { gross_amount: '50000.50' }), null,
    'guard31: pecahan sen bukan nominal rupiah utuh');
  eq(guard.parseGatewayCallbackAmount('Xendit', { amount: 50000, paid_amount: 49000 }), null,
    'guard31: Xendit paid_amount beda = tidak persis');
  eq(guard.parseGatewayCallbackAmount('Duitku', { amount: '50000' }), 50000,
    'guard31: Duitku amount string terbaca');
  eq(guard.parseGatewayCallbackAmount('Tripay', { status: 'PAID' }), null,
    'guard31: callback tanpa nominal tidak terbaca');
  let m = guard.matchStoredCallbackOrder({
    gateway: 'Tripay', gatewayOrderId: 'INV-1-111',
    body: { total_amount: 51000 },
    row: { payment_order_id: 'INV-1-111', payment_gateway: 'tripay',
      payment_payload: JSON.stringify({ amount: 50000, fee_customer: 1000, total_amount: 51000 }) },
    baseAmount: 50000 });
  ok(m.ok && m.expectedAmount === 51000,
    'guard31: Tripay fee_customer tersimpan tetap cocok persis');
  m = guard.matchStoredCallbackOrder({
    gateway: 'Tripay', gatewayOrderId: 'INV-1-222',
    body: { total_amount: 50000 },
    row: { payment_order_id: 'INV-1-111', payment_gateway: 'tripay', payment_payload: null },
    baseAmount: 50000 });
  eq([m.ok, m.reason], [false, 'stale_order'],
    'guard31: order tersimpan berbeda = basi');
  m = guard.matchStoredCallbackOrder({
    gateway: 'Midtrans', gatewayOrderId: 'INV-1-111',
    body: { gross_amount: '50000.00' },
    row: { payment_order_id: 'INV-1-111', payment_gateway: 'tripay', payment_payload: null },
    baseAmount: 50000 });
  eq([m.ok, m.reason], [false, 'stale_gateway'],
    'guard31: gateway berbeda = basi');
  m = guard.matchStoredCallbackOrder({
    gateway: 'Tripay', gatewayOrderId: 'TOPUP-TOPUP7-111',
    body: { total_amount: 50000 },
    row: { payment_order_id: '', payment_gateway: '', payment_payload: null },
    baseAmount: 50000 });
  ok(m.ok, 'guard31: baris lama order kosong + nominal persis tetap cocok');
  eq(guard.extractCallbackEntityId('TOPUP', 'TOPUP-TOPUP7-111'), 7,
    'guard31: ID topup terenkode terbaca');
  eq(guard.extractCallbackEntityId('AGTOP', 'AGTOP-AGTOP9-111'), 9,
    'guard31: ID topup seller terenkode terbaca');

  // ===== 2. Callback fungsional lewat route asli =====
  const express = require('express');
  const app = express();
  app.use('/customer', require(path.join(root, 'routes/customerPortal.js')));
  const server = app.listen(0);
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = async (body, headers = {}) => {
    const raw = JSON.stringify(body);
    const r = await fetch(base + '/customer/payment/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: raw,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const tripay = (body) => post(body, {
    'x-callback-signature': crypto.createHmac('sha256', settings.tripay_private_key)
      .update(JSON.stringify(body)).digest('hex') });
  const reviewAlerts = (reason, orderId) => notifyEvents.filter((e) =>
    e.type === 'payment_review' &&
    String(e.dedupeKey || '').includes('payment-review:callback:' + reason + ':' + orderId));

  // Invoice sah cocok -> lunas persis; dobel -> alert, tidak dobel.
  seed(`INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status,
    payment_gateway, payment_order_id) VALUES (1,1,12,2026,50000,'unpaid','tripay','INV-1-111')`);
  let res = await tripay({ merchant_ref: 'INV-1-111', status: 'PAID', total_amount: 50000 });
  eq([res.status, one('SELECT status FROM invoices WHERE id=1').status], [200, 'paid'],
    'callback31: invoice sah cocok lunas');
  res = await tripay({ merchant_ref: 'INV-1-111', status: 'PAID', total_amount: 50000 });
  eq(res.body.review, true, 'callback31: dobel sesudah lunas ditandai review');
  eq(reviewAlerts('already_paid', 'INV-1-111').length, 1,
    'callback31: dobel sesudah lunas alert admin review/refund');
  ok(/refund/i.test(reviewAlerts('already_paid', 'INV-1-111')[0].text),
    'callback31: alert dobel menyebut refund');
  await tripay({ merchant_ref: 'INV-1-111', status: 'PAID', total_amount: 50000 });
  eq(new Set(reviewAlerts('already_paid', 'INV-1-111').map((e) => e.dedupeKey)).size, 1,
    'callback31: retry dobel dedupeKey sama (tidak spam)');

  // Invoice mismatch + basi + tidak dikenal + tanpa nominal.
  seed(`INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status,
    payment_gateway, payment_order_id) VALUES
    (2,2,12,2026,50000,'unpaid','tripay','INV-2-111'),
    (3,3,12,2026,50000,'unpaid','tripay','INV-3-999')`);
  res = await tripay({ merchant_ref: 'INV-2-111', status: 'PAID', total_amount: 49000 });
  eq([res.body.review, one('SELECT status FROM invoices WHERE id=2').status],
    [true, 'unpaid'], 'callback31: nominal mismatch tidak melunaskan');
  eq(reviewAlerts('amount_mismatch', 'INV-2-111').length, 1,
    'callback31: mismatch alert admin');
  res = await tripay({ merchant_ref: 'INV-3-111', status: 'PAID', total_amount: 50000 });
  eq(one('SELECT status FROM invoices WHERE id=3').status, 'unpaid',
    'callback31: order basi tidak melunaskan');
  eq(reviewAlerts('stale_order', 'INV-3-111').length, 1,
    'callback31: basi alert admin');
  res = await tripay({ merchant_ref: 'INV-404-111', status: 'PAID', total_amount: 50000 });
  eq(reviewAlerts('unknown_order', 'INV-404-111').length, 1,
    'callback31: order tidak dikenal alert admin');
  res = await tripay({ merchant_ref: 'INV-2-111', status: 'PAID' });
  eq([one('SELECT status FROM invoices WHERE id=2').status,
    reviewAlerts('amount_unreadable', 'INV-2-111').length],
    ['unpaid', 1], 'callback31: tanpa nominal tidak melunaskan + alert');

  // Tripay fee_customer sah.
  seed(`INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status,
    payment_gateway, payment_order_id, payment_payload)
    VALUES (4,4,12,2026,50000,'unpaid','tripay','INV-4-111',?)`,
    JSON.stringify({ amount: 50000, fee_customer: 1000, total_amount: 51000 }));
  res = await tripay({ merchant_ref: 'INV-4-111', status: 'PAID', total_amount: 51000 });
  eq(one('SELECT status FROM invoices WHERE id=4').status, 'paid',
    'callback31: Tripay total ber-fee pelanggan sah lunas');

  // Topup pelanggan Midtrans sah + mismatch + dobel.
  const midtrans = (orderId, amount) => {
    const gross = amount.toFixed(2);
    const signature = crypto.createHash('sha512')
      .update(orderId + '200' + gross + settings.midtrans_server_key).digest('hex');
    return post({ order_id: orderId, transaction_status: 'settlement',
      status_code: '200', gross_amount: gross, fraud_status: 'accept',
      signature_key: signature });
  };
  seed(`INSERT INTO customer_topup_requests (id, customer_id, amount, status,
    payment_gateway, payment_order_id) VALUES
    (1,1,50000,'pending','midtrans','TOPUP-TOPUP1-111'),
    (2,1,60000,'pending','midtrans','TOPUP-TOPUP2-111')`);
  const bal0 = one('SELECT balance FROM customers WHERE id=1').balance;
  res = await midtrans('TOPUP-TOPUP1-111', 50000);
  eq([one("SELECT status FROM customer_topup_requests WHERE id=1").status,
    one('SELECT balance FROM customers WHERE id=1').balance],
    ['paid', bal0 + 50000], 'callback31: topup pelanggan sah masuk saldo sekali');
  res = await midtrans('TOPUP-TOPUP1-111', 50000);
  eq(one('SELECT balance FROM customers WHERE id=1').balance, bal0 + 50000,
    'callback31: topup dobel tidak kredit dua kali');
  eq(reviewAlerts('already_paid', 'TOPUP-TOPUP1-111').length, 1,
    'callback31: topup dobel alert review/refund');
  res = await midtrans('TOPUP-TOPUP2-111', 59000);
  eq([one("SELECT status FROM customer_topup_requests WHERE id=2").status,
    one('SELECT balance FROM customers WHERE id=1').balance],
    ['pending', bal0 + 50000], 'callback31: topup mismatch tidak masuk saldo');
  eq(reviewAlerts('amount_mismatch', 'TOPUP-TOPUP2-111').length, 1,
    'callback31: topup mismatch alert admin');

  // Topup seller Duitku sah + mismatch + manual ditahan.
  const duitku = (orderId, amount) => post({
    merchantCode: settings.duitku_merchant_code, amount: String(amount),
    merchantOrderId: orderId, resultCode: '00',
    signature: crypto.createHash('md5')
      .update(settings.duitku_merchant_code + String(amount) + orderId +
        settings.duitku_api_key).digest('hex') });
  seed(`INSERT INTO agent_topup_requests (id, agent_id, amount, status,
    payment_gateway, payment_order_id, payment_payload) VALUES
    (1,1,70000,'pending','duitku','AGTOP-AGTOP1-111',?),
    (2,1,80000,'pending','duitku','AGTOP-AGTOP2-111',?),
    (3,1,90000,'pending','manual','AGTOP3',?)`,
    JSON.stringify({ unique_code: 0, total_amount: 70000, method: 'QRIS' }),
    JSON.stringify({ unique_code: 0, total_amount: 80000, method: 'QRIS' }),
    JSON.stringify({ unique_code: 123, total_amount: 90123, method: 'QRIS', manual_verification: true }));
  const sellerBal0 = one('SELECT balance FROM agents WHERE id=1').balance;
  res = await duitku('AGTOP-AGTOP1-111', 70000);
  eq([one("SELECT status FROM agent_topup_requests WHERE id=1").status,
    one('SELECT balance FROM agents WHERE id=1').balance],
    ['paid', sellerBal0 + 70000], 'callback31: topup seller sah masuk saldo sekali');
  res = await duitku('AGTOP-AGTOP2-111', 79000);
  eq([one("SELECT status FROM agent_topup_requests WHERE id=2").status,
    one('SELECT balance FROM agents WHERE id=1').balance],
    ['pending', sellerBal0 + 70000], 'callback31: topup seller mismatch tidak masuk saldo');
  eq(reviewAlerts('amount_mismatch', 'AGTOP-AGTOP2-111').length, 1,
    'callback31: topup seller mismatch alert admin');
  res = await tripay({ merchant_ref: 'AGTOP3', status: 'PAID', total_amount: 90123 });
  eq([res.status, one('SELECT balance FROM agents WHERE id=1').balance],
    [500, sellerBal0 + 70000], 'callback31: topup seller manual tetap ditahan 500');
  eq(reviewAlerts('manual_lane', 'AGTOP3').length, 1,
    'callback31: topup seller manual alert review admin');

  // Voucher Xendit sah + mismatch + dobel + expired basi.
  const xendit = (orderId, amount) => post(
    { external_id: orderId, status: 'PAID', amount, paid_amount: amount },
    { 'x-callback-token': settings.xendit_callback_token });
  seed(`INSERT INTO public_voucher_orders (id, router_id, profile_name, validity,
    price, buyer_phone, status, payment_gateway, payment_order_id) VALUES
    (1,1,'1hari','1d',10000,'081200000001','pending','xendit','VOUCHER-1-111'),
    (2,1,'1hari','1d',10000,'081200000001','pending','xendit','VOUCHER-2-111'),
    (3,1,'1hari','1d',10000,'081200000001','expired','xendit','VOUCHER-3-111')`);
  res = await xendit('VOUCHER-1-111', 10000);
  eq([one('SELECT status FROM public_voucher_orders WHERE id=1').status,
    hotspotUsers.length], ['fulfilled', 1],
    'callback31: voucher sah cocok fulfilled sekali');
  res = await xendit('VOUCHER-1-111', 10000);
  eq(hotspotUsers.length, 1, 'callback31: voucher dobel tanpa user MikroTik kedua');
  eq(reviewAlerts('already_paid', 'VOUCHER-1-111').length, 1,
    'callback31: voucher dobel alert review/refund');
  res = await xendit('VOUCHER-2-111', 9000);
  eq([one('SELECT status FROM public_voucher_orders WHERE id=2').status,
    hotspotUsers.length], ['pending', 1],
    'callback31: voucher mismatch tidak dibuat');
  eq(reviewAlerts('amount_mismatch', 'VOUCHER-2-111').length, 1,
    'callback31: voucher mismatch alert admin');
  res = await xendit('VOUCHER-3-111', 10000);
  eq([one('SELECT status FROM public_voucher_orders WHERE id=3').status,
    hotspotUsers.length], ['expired', 1],
    'callback31: voucher expired basi tidak dibuat');
  eq(reviewAlerts('stale_status', 'VOUCHER-3-111').length, 1,
    'callback31: voucher basi alert review/refund');
  server.close();

  // ===== 3. Batal lunas + hapus invoice =====
  const actor = { type: 'admin', name: 'Owner', id: 'owner' };
  // Lunas lewat Seller: potong 48000 (fee 2000), ledger tercatat.
  seed(`INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status,
    paid_at, paid_by_name, notes, payment_gateway, payment_order_id)
    VALUES (10,5,12,2026,50000,'paid','2026-12-24 10:00:00',
      'Agent Seller Satu (@seller1)','Via Agent | Fee: Rp 2.000','tripay','INV-10-111')`);
  seed('UPDATE agents SET balance=452000 WHERE id=1');
  const sellerTx = seed(`INSERT INTO agent_transactions
    (agent_id, type, invoice_id, customer_id, amount_invoice, amount_buy,
     amount_sell, fee, balance_before, balance_after, note)
    VALUES (1,'invoice_payment',10,5,50000,48000,50000,2000,500000,452000,'')`);
  assert.throws(() => billing.markAsUnpaid(10, actor, ''), /Alasan wajib/);
  n++; console.log('ok - unpay31: tanpa alasan ditolak');
  assert.throws(() => billing.markAsUnpaid(10, null, 'salah lunas'), /actor/);
  n++; console.log('ok - unpay31: tanpa actor ditolak');
  assert.throws(() => billing.markAsUnpaid(2, actor, 'salah lunas'), /Hanya tagihan LUNAS/);
  n++; console.log('ok - unpay31: tagihan belum lunas tidak bisa dibatalkan');
  eq(one('SELECT balance FROM agents WHERE id=1').balance, 452000,
    'unpay31: penolakan tanpa gerak saldo');
  let out = billing.markAsUnpaid(10, actor, 'salah pelanggan');
  eq(out.changes, 1, 'unpay31: batal lunas berubah nyata');
  eq(one('SELECT balance FROM agents WHERE id=1').balance, 500000,
    'unpay31: saldo Seller kembali persis potongannya');
  eq(out.reversal.amount, 48000, 'unpay31: reversal sebesar amount_buy');
  const reversalRow = one(
    "SELECT * FROM agent_transactions WHERE type='invoice_payment_reversal' AND invoice_id=10");
  ok(reversalRow && reversalRow.balance_before === 452000 &&
     reversalRow.balance_after === 500000 &&
     reversalRow.note.includes('[reversal-tx:' + Number(sellerTx.lastInsertRowid) + ']') &&
     reversalRow.note.includes('salah pelanggan'),
    'unpay31: ledger reversal tercatat lengkap');
  const inv10 = one('SELECT * FROM invoices WHERE id=10');
  eq([inv10.status, inv10.paid_at, inv10.paid_by_name, inv10.payment_order_id],
    ['unpaid', null, '', ''], 'unpay31: status/order lama dibersihkan');
  ok(inv10.notes.includes('Via Agent') && inv10.notes.includes('BATAL LUNAS oleh Owner') &&
     inv10.notes.includes('salah pelanggan'),
    'unpay31: catatan lama dipertahankan + jejak batal');
  const auditUnpay = all("SELECT * FROM audit_trail WHERE action='MARK_INVOICE_UNPAID'");
  eq(auditUnpay.length, 1, 'unpay31: audit batal lunas tercatat');
  const auditDetails = JSON.parse(auditUnpay[0].details);
  ok(auditUnpay[0].actor_name === 'Owner' && auditDetails.reason === 'salah pelanggan' &&
     auditDetails.seller_reversal.amount === 48000,
    'unpay31: audit memuat actor+alasan+reversal');
  eq(auditTrail.auditActionLabel('MARK_INVOICE_UNPAID'), 'Lunas Tagihan Dibatalkan',
    'unpay31: label audit bahasa Indonesia');
  assert.throws(() => billing.markAsUnpaid(10, actor, 'lagi'), /Hanya tagihan LUNAS/);
  n++; console.log('ok - unpay31: batal kedua ditolak');
  eq(one('SELECT balance FROM agents WHERE id=1').balance, 500000,
    'unpay31: reversal tidak dobel');
  // Lunas lagi tunai lalu batal lagi: ledger Seller lama yang
  // sudah di-reversal tidak dikredit lagi.
  billing.markAsPaid(10, 'Admin', 'tunai', { type: 'admin', name: 'Owner' });
  out = billing.markAsUnpaid(10, actor, 'koreksi kedua');
  eq(out.reversal, null, 'unpay31: lunas tunai tanpa reversal Seller');
  eq(one('SELECT balance FROM agents WHERE id=1').balance, 500000,
    'unpay31: saldo Seller tidak dikredit dari ledger lama');

  // Hapus: lunas dilarang, belum bayar + alasan + snapshot.
  assert.throws(() => billing.deleteInvoice(1, actor, 'bersihkan'), /LUNAS tidak boleh dihapus/);
  n++; console.log('ok - delete31: tagihan lunas dilarang dihapus');
  ok(one('SELECT id FROM invoices WHERE id=1'), 'delete31: tagihan lunas tetap ada');
  assert.throws(() => billing.deleteInvoice(2, actor, ''), /Alasan wajib/);
  n++; console.log('ok - delete31: tanpa alasan ditolak');
  seed(`INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status)
    VALUES (11,6,12,2026,50000,'status-aneh')`);
  assert.throws(() => billing.deleteInvoice(11, actor, 'bersihkan'), /belum terbaca/);
  n++; console.log('ok - delete31: status belum terbaca ditahan');
  out = billing.deleteInvoice(2, actor, 'tagihan dobel');
  eq(out.changes, 1, 'delete31: hapus belum bayar berubah nyata');
  eq(one('SELECT id FROM invoices WHERE id=2'), undefined,
    'delete31: baris benar-benar hilang');
  const auditDelete = all("SELECT * FROM audit_trail WHERE action='DELETE_INVOICE'");
  eq(auditDelete.length, 1, 'delete31: audit hapus tercatat');
  const deleteDetails = JSON.parse(auditDelete[0].details);
  ok(deleteDetails.reason === 'tagihan dobel' &&
     deleteDetails.snapshot.id === 2 && deleteDetails.snapshot.amount === 50000 &&
     deleteDetails.snapshot.status === 'unpaid' &&
     deleteDetails.snapshot.payment_order_id === 'INV-2-111',
    'delete31: snapshot + alasan masuk audit');
  assert.throws(() => billing.deleteInvoice(404, actor, 'bersihkan'), /tidak ditemukan/);
  n++; console.log('ok - delete31: tidak ditemukan ditolak jujur');

  // Bulk: perubahan nyata + laporan dilewati (sumber route/view).
  const adminSrc = read('routes/adminPortal.js');
  const bulkSeg = adminSrc.slice(adminSrc.indexOf("router.post('/billing/delete-bulk'"),
    adminSrc.indexOf("router.post('/billing/:id/pay'"));
  ok(bulkSeg.includes('dedupePositiveIds') && bulkSeg.includes('result.changes === 1') &&
     bulkSeg.includes('dilewati') && bulkSeg.includes("req.body.reason"),
    'bulk31: dedupe + changes nyata + dilewati per ID + alasan wajib');
  ok(!bulkSeg.includes('deleted++;\n      } catch {}'),
    'bulk31: tidak ada hitung sukses buta lama');
  const billingView = read('views/admin/billing.ejs');
  ok(billingView.includes('data-reason-prompt="Alasan batal lunas') &&
     billingView.includes('data-reason-prompt="Alasan hapus tagihan') &&
     billingView.includes("prompt('Alasan hapus massal"),
    'bulk31: UI meminta alasan batal/hapus/hapus massal');
  ok(billingView.includes("inv.status==='unpaid'") &&
     billingView.includes('/delete"'),
    'delete31: tombol hapus hanya tagihan belum bayar');

  // ===== 4. Kas Masuk Riil bersama =====
  // Bersihkan data callback di atas dari rentang kas Desember:
  // geser paid_at/created_at komponen lama ke November.
  rawDb.exec(`
    UPDATE invoices SET paid_at='2026-11-24 10:00:00' WHERE paid_at IS NOT NULL;
    UPDATE customer_topup_requests SET paid_at='2026-11-24 10:00:00', created_at='2026-11-24 09:00:00';
    UPDATE agent_transactions SET created_at='2026-11-24 09:00:00';
    UPDATE public_voucher_orders SET paid_at='2026-11-24 10:00:00',
      fulfilled_at='2026-11-24 10:00:00', created_at='2026-11-24 09:00:00';
  `);
  // Notifikasi QRIS statis terbukti.
  seed("INSERT INTO webhook_payment_notifs (id, parsed_amount) VALUES (101,100123),(102,100456),(103,75321),(104,10111),(105,25222)");
  // Tagihan langsung + kode terbukti 123; tunai berkode terpasang
  // tanpa notif tidak ikut kode; gabungan 456 sekali.
  seed(`INSERT INTO invoices (id, customer_id, period_month, period_year, amount, status,
    paid_at, paid_by_name, qris_unique_code, qris_amount_unique, qris_paid_notif_id) VALUES
    (20,8,12,2026,100000,'paid','2026-12-10 10:00:00','QRIS',123,100123,101),
    (21,10,12,2026,80000,'paid','2026-12-11 10:00:00','Admin',999,80999,NULL),
    (22,11,12,2026,50000,'paid','2026-12-12 10:00:00','QRIS',456,100456,102),
    (23,12,12,2026,50000,'paid','2026-12-12 10:00:00','QRIS',789,100789,102),
    (24,7,12,2026,60000,'paid','2026-12-13 10:00:00','Agent Seller Satu (@seller1)',NULL,NULL,NULL),
    (25,9,11,2026,70000,'paid','2026-11-13 10:00:00','Admin',NULL,NULL,NULL)`);
  // Topup Seller ledger + reversal bukan kas.
  seed(`INSERT INTO agent_transactions (agent_id, type, amount_buy, amount_sell,
    balance_before, balance_after, created_at, note) VALUES
    (1,'topup',200000,200000,0,200000,'2026-12-10 09:00:00','topup gateway terverifikasi'),
    (1,'invoice_payment_reversal',48000,50000,452000,500000,'2026-12-10 11:00:00','')`);
  // Topup pelanggan: QRIS terbukti 75000+321, manual potong
  // -5000 bersih, pending diabaikan.
  seed(`INSERT INTO customer_topup_requests (id, customer_id, amount, status,
    payment_gateway, qris_unique_code, qris_amount_unique, qris_paid_notif_id,
    paid_at, created_at) VALUES
    (20,1,75000,'paid','qris_static',321,75321,103,'2026-12-14 10:00:00','2026-12-14 09:00:00'),
    (21,1,-5000,'paid','MANUAL_ADMIN',NULL,NULL,NULL,'2026-12-15 10:00:00','2026-12-15 09:00:00'),
    (22,1,99000,'pending','tripay',NULL,NULL,NULL,NULL,'2026-12-16 09:00:00')`);
  // Voucher publik terbukti 10000+111; gateway berkode terpasang
  // tanpa notif hanya harga dasar.
  seed(`INSERT INTO public_voucher_orders (id, router_id, profile_name, validity,
    price, buyer_phone, status, payment_gateway, qris_unique_code,
    qris_amount_unique, qris_paid_notif_id, paid_at, fulfilled_at, created_at) VALUES
    (20,1,'1hari','1d',10000,'0812','fulfilled','qris_static',111,10111,104,
      '2026-12-17 10:00:00','2026-12-17 10:01:00','2026-12-17 09:00:00'),
    (21,1,'1hari','1d',20000,'0812','fulfilled','tripay',555,20555,NULL,
      '2026-12-18 10:00:00','2026-12-18 10:01:00','2026-12-18 09:00:00')`);
  seed(`INSERT INTO public_donation_orders (id, amount, qris_unique_code,
    qris_amount_unique, qris_paid_notif_id, status, paid_at, created_at)
    VALUES (20,25000,222,25222,105,'paid','2026-12-19 10:00:00','2026-12-19 09:00:00')`);
  seed("INSERT INTO cash_in (date, category, amount) VALUES ('2026-12-20','Lain',30000),('2026-11-20','Lain',31000)");

  const dec = cashInReport.monthRange(2026, 12);
  const cash = cashInReport.cashInComponents(db, dec.start, dec.end);
  eq([cash.direct, cash.agent_topup, cash.customer_topup, cash.voucher,
      cash.donation, cash.manual, cash.qris_unique],
    [280000, 200000, 70000, 30000, 25000, 30000, 123 + 456 + 321 + 111 + 222],
    'kas31: komponen Desember persis (topup pelanggan + kode terbukti)');
  eq(cash.total, 280000 + 200000 + 70000 + 30000 + 25000 + 30000 + 1233,
    'kas31: total = jumlah semua komponen');
  ok(!JSON.stringify(cash).includes('80999'),
    'kas31: kode terpasang tanpa bukti tidak dihitung');
  // Rentang mingguan yang sama definisinya.
  const anomaly = require(path.join(root, 'services/anomalyHealthService.js'));
  const weekly = anomaly._internals.cashComponentsBetween(dec.start, dec.end);
  eq([weekly.total, weekly.customerTopup, weekly.qrisUnique],
    [cash.total, cash.customer_topup, cash.qris_unique],
    'kas31: mingguan sama persis definisi kas');
  // Web/print/CSV memakai util yang sama.
  ok((adminSrc.match(/cashInReport\.cashInComponents/g) || []).length >= 3,
    'kas31: web/print/CSV memakai cashInComponents bersama');
  ok(adminSrc.includes('Topup saldo pelanggan,${_comp.customer_topup}') &&
     adminSrc.includes('Kode unik QRIS statis terbukti,${_comp.qris_unique}') &&
     adminSrc.includes('TOTAL KAS MASUK RIIL,${_comp.total}'),
    'kas31: CSV memuat topup pelanggan + kode terbukti + total bersama');
  const reportsView = read('views/admin/reports.ejs');
  const printView = read('views/admin/reports_print.ejs');
  ok(reportsView.includes('_cc.customer_topup') && reportsView.includes('_cc.qris_unique') &&
     reportsView.includes('_w.current.customerTopup') && reportsView.includes('_w.current.qrisUnique'),
    'kas31: web + mingguan menampilkan komponen baru');
  ok(printView.includes('_pcc.customer_topup') && printView.includes('_pcc.qris_unique'),
    'kas31: print menampilkan komponen baru');

  // ===== 5. Signature/pembuatan gateway tidak diubah =====
  const portalSrc = read('routes/customerPortal.js');
  ok((portalSrc.match(/matchCallback\(/g) || []).length >= 5,
    'callback31: semua jalur kredit melewati guard bersama');
  const paymentSrc = read('services/paymentService.js');
  ok(paymentSrc.includes('function verifyTripayWebhook') &&
     paymentSrc.includes('function verifyMidtransWebhook') &&
     paymentSrc.includes('function verifyDuitkuWebhook'),
    'callback31: verifikasi signature lama tetap');

  console.log(`\nSEMUA LULUS audit putaran31 uang (${n} pemeriksaan)`);
})().catch((e) => { console.error(e); process.exit(1); });
