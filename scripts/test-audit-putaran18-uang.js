'use strict';
/** Audit putaran 18 kelompok UANG: gateway/method dari klien tidak
 * boleh memaksa gateway nonaktif/asing/minimum nominal, QRIS statis
 * nonaktif tidak boleh tetap menampilkan QR.
 * Lokal saja: DB in-memory, gateway/WA di-stub (tanpa jaringan),
 * tanpa build/upload, tanpa mengubah matching gateway/callback. */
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

const QRIS_PAYLOAD = '00020101021126570011ID.DANA.WWW011893600915300000000002090000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204737253033605802ID5912TOKO WIFI KU6011Kab. Contoh6105462616304AAAA';
const SESSION_SECRET = 'test-secret-audit18-0123456789';

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
    genieacs_tag TEXT DEFAULT '', status TEXT DEFAULT 'active',
    balance INTEGER DEFAULT 0, package_id INTEGER);
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'unpaid', period_month INTEGER,
    period_year INTEGER, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '', payment_payload TEXT,
    payment_expires_at TEXT, paid_at TEXT, notes TEXT DEFAULT '',
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY, profile_name TEXT,
    price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    payment_gateway TEXT DEFAULT '', payment_expires_at TEXT,
    payment_order_id TEXT, payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, proof_url TEXT, voucher_code TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER, amount INTEGER, status TEXT DEFAULT 'pending',
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    payment_gateway TEXT DEFAULT '', payment_expires_at TEXT,
    payment_order_id TEXT, payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '', payment_payload TEXT, paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
    status TEXT DEFAULT 'pending', qris_amount_unique INTEGER, phone TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, name TEXT,
    phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1, password TEXT DEFAULT 'pw-agent');
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, amount INTEGER, payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
    payment_reference TEXT DEFAULT '', payment_payload TEXT,
    payment_expires_at TEXT, status TEXT DEFAULT 'pending', paid_at TEXT,
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00',
    updated_at TEXT DEFAULT '2026-12-24 09:00:00');
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, type TEXT, amount_buy INTEGER, amount_sell INTEGER,
    fee INTEGER, balance_before INTEGER, balance_after INTEGER, note TEXT,
    created_at TEXT DEFAULT '2026-12-24 10:00:00');
`);
const db = {
  prepare(sql) {
    const st = rawDb.prepare(sql);
    return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => st.run(...a) };
  },
  exec: (sql) => rawDb.exec(sql),
  transaction(fn) {
    return (...args) => {
      rawDb.exec('BEGIN');
      try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
      catch (e) { try { rawDb.exec('ROLLBACK'); } catch (_) {} throw e; }
    };
  },
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);
seed("INSERT INTO packages VALUES (1,'Paket 50rb',50000)");
seed("INSERT INTO customers VALUES (1,'Pelanggan Satu','081200000001','cust1','pw-cust','TAG1','active',0,1)");
seed("INSERT INTO agents VALUES (1,'seller1','Seller Satu','081300000001',100000,1,'pw-agent')");
seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (1,1,50000,'unpaid',12,2026)");
seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (2,1,5000,'unpaid',11,2026)");

// ---------- Settings + stub modul ----------
let currentSettings = { session_secret: SESSION_SECRET };
const setSettings = (extra) => {
  currentSettings = { session_secret: SESSION_SECRET, whatsapp_enabled: false, ...extra };
};
const settingsStub = {
  getSetting: (k, d) => (k in currentSettings ? currentSettings[k] : d),
  getSettings: () => currentSettings,
  getSettingsWithCache: () => currentSettings,
  saveSettings: () => {}, normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 0, saveBroadcastDelaySeconds: () => {},
  getNowLocal: () => '2026-12-24 10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({}), getNowLocalISO: () => '2026-12-24T10:00:00',
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''), parseDateInTimezone: (v) => new Date(v),
};
const axiosCalls = [];
const axiosStub = {
  post: async (url, payload) => {
    axiosCalls.push({ url, payload });
    return { data: { success: true, data: { checkout_url: 'https://pay.example/x', reference: 'REF1' },
      redirect_url: 'https://pay.example/x', token: 'TOK1', invoice_url: 'https://pay.example/x',
      id: 'X1', paymentUrl: 'https://pay.example/x', reference: 'REF1' } };
  },
  get: async (url) => { axiosCalls.push({ url }); return { data: { success: true, data: [] } }; },
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});

// paymentService ASLI dimuat dulu (guard create/resolver diuji apa adanya),
// lalu route memakai stub yang mendelegasikan guard ke yang asli dan
// hanya mencatat create* (tanpa jaringan).
let realPaymentSvc = null;
const gatewayCalls = [];
let tripayChannels = [{ code: 'QRIS', min_amount: 1000, max_amount: 10000000 },
  { code: 'BCAVA', min_amount: 10000, max_amount: 10000000 }];
function gwResult(inv) {
  return { success: true, link: 'https://pay.example/' + inv.id,
    order_id: String(inv.id), reference: String(inv.id), payload: {} };
}
const paymentSvcStub = {
  getTripayChannels: async () => tripayChannels,
  createMidtransTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'midtrans', amount: inv.amount, method }); return gwResult(inv);
  },
  createXenditTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'xendit', amount: inv.amount, method }); return gwResult(inv);
  },
  createDuitkuTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'duitku', amount: inv.amount, method }); return gwResult(inv);
  },
  createTripayTransaction: async (inv, buyer, method) => {
    gatewayCalls.push({ gateway: 'tripay', amount: inv.amount, method }); return gwResult(inv);
  },
  isGatewayConfigured: (...a) => realPaymentSvc.isGatewayConfigured(...a),
  resolveConfiguredGateway: (...a) => realPaymentSvc.resolveConfiguredGateway(...a),
  resolveConfiguredGatewayForAmount: (...a) => realPaymentSvc.resolveConfiguredGatewayForAmount(...a),
  verifyTripayWebhook: () => true,
  verifyMidtransWebhook: () => true,
  verifyDuitkuWebhook: () => true,
  resolvePublicTokenSecret: (...a) => realPaymentSvc.resolvePublicTokenSecret(...a),
  signPublicToken: (...a) => realPaymentSvc.signPublicToken(...a),
  verifyPublicToken: (...a) => realPaymentSvc.verifyPublicToken(...a),
  getFallbackEmail: (...a) => realPaymentSvc.getFallbackEmail(...a),
  isEnabledFlag: (...a) => realPaymentSvc.isEnabledFlag(...a),
  resolvePaymentExpiresAt: (...a) => realPaymentSvc.resolvePaymentExpiresAt(...a),
  gatewayDefaultExpiresAtIso: (...a) => realPaymentSvc.gatewayDefaultExpiresAtIso(...a),
  gatewayNoTransactionError: (...a) => realPaymentSvc.gatewayNoTransactionError(...a),
  isGatewayNoTransactionError: (...a) => realPaymentSvc.isGatewayNoTransactionError(...a),
};
let loadingRealPayment = false;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') return axiosStub;
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) return settingsStub;
  // Audit33 integrasi: service uang asli (bukan generic stub)
  // agar offset hutang/konfirmasi secret teruji perilaku nyata.
  if (/services\/moneyAudit3[23]Service(\.js)?$/.test(request) ||
      /services\/moneyReversalService(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/services\/paymentService(\.js)?$/.test(request)) {
    return loadingRealPayment ? origLoad.apply(this, arguments) : paymentSvcStub;
  }
  if (/services\/agentService$/.test(request)) {
    return {
      getAgentById: (id) => db.prepare('SELECT * FROM agents WHERE id=?').get(id) || null,
      getAgentPrices: () => [], listAgentTransactions: () => [],
      authenticate: () => null,
    };
  }
  if (/services\/billingService$/.test(request)) {
    return {
      getInvoiceById: (id) => {
        const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(id);
        return inv ? { ...inv, customer_name: 'Pelanggan Satu', customer_phone: '081200000001' } : null;
      },
      getInvoicesByAny: () => [], getInvoicesByCustomerId: () => [],
      getUnpaidInvoicesByCustomerId: () => [],
      updatePaymentInfo: (id, info) => db.prepare(
        `UPDATE invoices SET payment_gateway=?, payment_order_id=?,
           payment_link=?, payment_reference=?
         WHERE id=? AND status='unpaid'`)
        .run(info.gateway, info.order_id, info.link, info.reference, id),
    };
  }
  if (/services\/customerService$/.test(request)) {
    return {
      getAllCustomers: () => db.prepare('SELECT * FROM customers').all(),
      findCustomerByAny: () => db.prepare('SELECT * FROM customers WHERE id=1').get(),
      getCustomerById: (id) => db.prepare('SELECT * FROM customers WHERE id=?').get(id) || null,
      getAllPackages: () => [],
    };
  }
  if (/services\/uniqueCodeService(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/services\/voucherPaymentService(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/services\//.test(request) || /middleware\/attendanceUpload$/.test(request)) {
    if (/attendanceUpload/.test(request)) {
      const mw = (req, res, next) => next();
      return { uploadExists: () => false,
        uploadAttendance: { single: () => mw, array: () => mw, fields: () => mw },
        verifyAttendanceImageFile: () => {}, removeAttendanceFile: () => {},
        annotateAttendancePhotos: (v) => v };
    }
    return genericStub;
  }
  if (request === 'jimp') return { Jimp: class {} };
  if (request === '@zxing/library') {
    return { BinaryBitmap: class {}, HybridBinarizer: class {},
      RGBLuminanceSource: class {}, MultiFormatReader: class {},
      BarcodeFormat: {}, DecodeHintType: {} };
  }
  return origLoad.apply(this, arguments);
};
loadingRealPayment = true;
realPaymentSvc = require(path.join(root, 'services/paymentService.js'));
loadingRealPayment = false;

// Token API seperti format server (secret + sidik kredensial diketahui tes)
const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
function apiToken(payload, credSecret) {
  const id = payload.customerId || payload.agentId || payload.id;
  const pwdv = b64url(crypto.createHmac('sha256', SESSION_SECRET)
    .update(`pwdv:${payload.role}:${id}:${credSecret}`).digest()).slice(0, 32);
  const body = b64url(JSON.stringify({ ...payload, pwdv,
    iat: Date.now(), exp: Date.now() + 3600000 }));
  const sig = b64url(crypto.createHmac('sha256', SESSION_SECRET).update(body).digest());
  return body + '.' + sig;
}
const custToken = apiToken({ customerId: 1, role: 'customer' }, 'pw-cust|081200000001');
const agentToken = apiToken({ agentId: 1, role: 'agent' }, 'pw-agent');

const TRIPAY_ON = { tripay_enabled: true, tripay_api_key: 'k', tripay_private_key: 'p', tripay_merchant_code: 'm' };
const MIDTRANS_ON = { midtrans_enabled: true, midtrans_server_key: 'k' };
const XENDIT_ON = { xendit_enabled: true, xendit_api_key: 'k' };
const DUITKU_ON = { duitku_enabled: true, duitku_merchant_code: 'm', duitku_api_key: 'k' };
const QRIS_ON = { qris_static_enabled: true, qris_static_payload: QRIS_PAYLOAD };
const QRIS_OFF = { qris_static_enabled: false, qris_static_payload: QRIS_PAYLOAD };

(async () => {
  // ===== 1. paymentService asli: create* menolak gateway nonaktif/minimum =====
  const inv = { id: 1, amount: 50000 };
  const buyer = { name: 'Pelanggan Satu', phone: '081200000001' };
  const disabledCases = [
    ['tripay', 'createTripayTransaction', { ...TRIPAY_ON, tripay_enabled: false }],
    ['midtrans', 'createMidtransTransaction', { ...MIDTRANS_ON, midtrans_enabled: false }],
    ['xendit', 'createXenditTransaction', { ...XENDIT_ON, xendit_enabled: 'false' }],
    ['duitku', 'createDuitkuTransaction', { ...DUITKU_ON, duitku_enabled: 0 }],
  ];
  for (const [gw, fn, cfg] of disabledCases) {
    setSettings(cfg);
    const callsBefore = axiosCalls.length;
    await assert.rejects(() => realPaymentSvc[fn](inv, buyer, 'QRIS', 'https://x.example'),
      /belum aktif/, `${gw} nonaktif ditolak create`);
    n++; console.log(`ok - ${gw} enabled=false + kredensial lengkap tetap ditolak create`);
    eq(axiosCalls.length, callsBefore, `${gw} nonaktif tanpa panggilan jaringan gateway`);
  }
  const minCases = [
    ['midtrans', 'createMidtransTransaction', MIDTRANS_ON, 5000],
    ['xendit', 'createXenditTransaction', XENDIT_ON, 500],
    ['duitku', 'createDuitkuTransaction', DUITKU_ON, 500],
  ];
  for (const [gw, fn, cfg, amount] of minCases) {
    setSettings(cfg);
    const callsBefore = axiosCalls.length;
    await assert.rejects(
      () => realPaymentSvc[fn]({ id: 2, amount }, buyer, 'QRIS', 'https://x.example'),
      /minimum/, `${gw} di bawah minimum ditolak`);
    n++; console.log(`ok - ${gw} nominal ${amount} di bawah minimum ditolak create`);
    eq(axiosCalls.length, callsBefore, `${gw} minimum tanpa panggilan jaringan`);
  }
  setSettings({ ...TRIPAY_ON, tripay_enabled: false });
  eq(await realPaymentSvc.getTripayChannels(), [], 'channel Tripay nonaktif kosong tanpa jaringan');
  // Resolver: minimum + asing + nonaktif
  eq(realPaymentSvc.resolveConfiguredGatewayForAmount(
    { default_gateway: 'midtrans', ...MIDTRANS_ON, ...TRIPAY_ON }, 5000),
    'tripay', 'resolver: midtrans di bawah minimum jatuh gateway aktif lain');
  eq(realPaymentSvc.resolveConfiguredGatewayForAmount(
    { default_gateway: 'midtrans', ...MIDTRANS_ON }, 5000),
    null, 'resolver: hanya midtrans + nominal kecil = null jujur');
  // Audit32 lebih ketat: default gateway asing/tidak dikenal =
  // null jujur, tidak diam-diam jatuh ke gateway lain.
  eq(realPaymentSvc.resolveConfiguredGatewayForAmount(
    { default_gateway: 'asing', ...TRIPAY_ON }, 50000),
    null, 'resolver: default asing = null, tidak jatuh diam-diam');
  eq(realPaymentSvc.resolveConfiguredGatewayForAmount(
    { default_gateway: 'qris_static', ...QRIS_OFF, ...TRIPAY_ON }, 50000),
    'tripay', 'resolver: QRIS statis nonaktif dilewati');
  eq(realPaymentSvc.resolveConfiguredGatewayForAmount(
    { default_gateway: 'tripay', ...TRIPAY_ON, tripay_enabled: false, ...QRIS_OFF }, 50000),
    null, 'resolver: semua nonaktif = null, bukan fallback tripay/qris');
  eq(realPaymentSvc.isGatewayConfigured(QRIS_OFF, 'qris_static'), false,
    'isGatewayConfigured qris_static enabled=false false walau payload ada');

  // ===== HTTP harness =====
  const express = require('express');
  const customerAPI = require(path.join(root, 'routes/customerAPI.js'));
  const customerPortal = require(path.join(root, 'routes/customerPortal.js'));
  const agentPortal = require(path.join(root, 'routes/agentPortal.js'));
  const app = express();
  app.set('trust proxy', true);
  app.set('views', path.join(root, 'views'));
  app.engine('ejs', (file, opts, cb) => cb(null, JSON.stringify({
    info: opts.info || null, error: opts.error || null, kind: opts.kind || null,
    qrisQrUrl: opts.qrisQrUrl || null,
  })));
  app.set('view engine', 'ejs');
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    req.session = { isAgent: true, agentId: 1, phone: '081200000001', customerId: 1 };
    // Sesi fixture = login sesudah update audit19 (dicap sidik
    // kredensial); sesi lama tanpa cap memang wajib login ulang.
    require(path.join(root, 'utils/roleSession.js'))
      .stampSessionCredential(req.session, 'agent', 1);
    require(path.join(root, 'utils/roleSession.js'))
      .stampSessionCredential(req.session, 'customer', 1);
    next();
  });
  app.use('/api/customer', customerAPI);
  app.use('/customer', customerPortal);
  app.use('/agent', agentPortal);
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let idemSeq = 0;
  const postJson = (urlPath, body, token) => fetch(base + urlPath, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      'idempotency-key': 'audit18-' + (++idemSeq) + '-' + Date.now() },
    body: JSON.stringify(body),
  });
  const getJson = async (urlPath, token) => {
    const res = await fetch(base + urlPath, {
      headers: token ? { authorization: 'Bearer ' + token } : {} });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const postForm = (urlPath, fields) => fetch(base + urlPath, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });

  try {
    // ===== 2. API pelanggan POST /invoices/:id/pay =====
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON,
      ...MIDTRANS_ON, midtrans_enabled: false, ...QRIS_OFF });
    let callsBefore = gatewayCalls.length;
    let res = await postJson('/api/customer/invoices/1/pay',
      { gateway: 'midtrans', method: 'QRIS' }, custToken);
    let body = await res.json();
    eq([res.status, body.data && body.data.gateway], [200, 'tripay'],
      'pay: gateway midtrans nonaktif dari klien diabaikan, server pilih tripay');
    eq(gatewayCalls.slice(callsBefore).map((c) => c.gateway), ['tripay'],
      'pay: hanya order tripay dibuat, bukan midtrans nonaktif');

    res = await postJson('/api/customer/invoices/1/pay',
      { gateway: 'gateway-asing', method: 'QRIS_STATIC' }, custToken);
    body = await res.json();
    eq(body.data && body.data.gateway, 'tripay',
      'pay: gateway asing + method QRIS_STATIC tidak memaksa jalur statis/asing');

    // Minimum nominal: hanya midtrans aktif, tagihan Rp5.000
    setSettings({ default_gateway: 'midtrans', ...MIDTRANS_ON, ...QRIS_OFF });
    callsBefore = gatewayCalls.length;
    res = await postJson('/api/customer/invoices/2/pay',
      { gateway: 'midtrans', method: 'QRIS' }, custToken);
    body = await res.json();
    eq(res.status, 409, 'pay: nominal di bawah minimum gateway aktif ditolak 409');
    ok(/belum aktif/.test(body.message || ''), 'pay: penolakan minimum jujur menyebut belum aktif');
    eq(gatewayCalls.length, callsBefore, 'pay: minimum tanpa order gateway dibuat');

    // Semua nonaktif: tidak jatuh Tripay/QRIS karangan
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, tripay_enabled: false, ...QRIS_OFF });
    callsBefore = gatewayCalls.length;
    res = await postJson('/api/customer/invoices/1/pay',
      { gateway: 'tripay', method: 'QRIS' }, custToken);
    body = await res.json();
    eq(res.status, 409, 'pay: semua gateway nonaktif ditolak 409');
    eq(gatewayCalls.length, callsBefore, 'pay: semua nonaktif tanpa order karangan');

    // QRIS statis aktif sebagai gateway terpilih server tetap jalan
    setSettings({ default_gateway: 'qris_static', ...QRIS_ON });
    res = await postJson('/api/customer/invoices/1/pay',
      { gateway: 'tripay', method: 'QRIS' }, custToken);
    body = await res.json();
    eq(body.data && body.data.gateway, 'qris_static',
      'pay: QRIS statis terpilih server tetap dilayani walau klien minta tripay');
    ok(body.data.payload.qris_payload !== QRIS_PAYLOAD &&
       body.data.payload.total_amount > 50000,
      'pay: QR statis dinamis berkode unik, bukan payload mentah');

    // ===== 3. Detail + gambar QRIS =====
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, ...QRIS_OFF });
    let detail = await getJson('/api/customer/invoices/1', custToken);
    eq([detail.body.data.qrisAvailable, detail.body.data.qrisPayload,
        detail.body.data.activeGateway],
      [false, '', 'tripay'],
      'detail: QRIS nonaktif tidak menampilkan QR, gateway aktif tripay');
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, tripay_enabled: false, ...QRIS_OFF });
    detail = await getJson('/api/customer/invoices/1', custToken);
    eq([detail.body.data.qrisAvailable, detail.body.data.activeGateway],
      [false, null], 'detail: tanpa gateway aktif activeGateway null jujur');
    res = await fetch(base + '/api/customer/invoices/1/qris-image',
      { headers: { authorization: 'Bearer ' + custToken } });
    eq(res.status, 409, 'gambar QRIS nonaktif ditolak 409');
    setSettings({ default_gateway: 'qris_static', ...QRIS_ON });
    detail = await getJson('/api/customer/invoices/1', custToken);
    eq([detail.body.data.qrisAvailable, detail.body.data.activeGateway],
      [true, 'qris_static'], 'detail: QRIS aktif menampilkan QR + gateway qris_static');
    res = await fetch(base + '/api/customer/invoices/1/qris-image',
      { headers: { authorization: 'Bearer ' + custToken } });
    eq(res.status, 200, 'gambar QRIS aktif tetap 200');

    // Cek publik: QRIS nonaktif tidak bocor QR
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, ...QRIS_OFF });
    res = await postJson('/api/customer/public-check-bill', { q: '081200000001' });
    body = await res.json();
    ok(body.data.invoices.every((i) => i.qrisAvailable === false && !i.qrisPayload),
      'cek publik: QRIS nonaktif tanpa payload QR di semua tagihan');

    // ===== 4. Topup pelanggan API (QRIS statis murni) =====
    const custTopupRows = () =>
      db.prepare('SELECT * FROM customer_topup_requests ORDER BY id').all();
    let rowsBefore = custTopupRows().length;
    res = await postJson('/api/customer/app/customer/topup/create',
      { amount: 50000 }, custToken);
    eq(res.status, 409, 'topup pelanggan API: QRIS nonaktif ditolak 409');
    eq(custTopupRows().length, rowsBefore, 'topup pelanggan API nonaktif tanpa baris');
    setSettings({ default_gateway: 'qris_static', ...QRIS_ON });
    res = await postJson('/api/customer/app/customer/topup/create',
      { amount: 50000 }, custToken);
    body = await res.json();
    eq(res.status, 200, 'topup pelanggan API: QRIS aktif diterima');
    ok(body.data.qrisString && body.data.qrisString !== QRIS_PAYLOAD,
      'topup pelanggan API: QR dinamis berkode unik');

    // ===== 5. Topup seller API: method + campuran QR statis =====
    const agentRows = () =>
      db.prepare('SELECT * FROM agent_topup_requests ORDER BY id').all();
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, ...QRIS_ON,
      bank_name: 'BCA', bank_account_number: '123', bank_account_holder: 'Owner' });
    rowsBefore = agentRows().length;
    res = await postJson('/api/customer/agent/topup/create',
      { amount: 50000, method: 'MANUAL_BANK' }, agentToken);
    eq(res.status, 409, 'topup seller API: method manual saat gateway online ditolak');
    eq(agentRows().length, rowsBefore, 'topup seller API method manual tanpa baris');
    res = await postJson('/api/customer/agent/topup/create',
      { amount: 51000, method: 'QRIS_STATIC' }, agentToken);
    eq(res.status, 409, 'topup seller API: method QRIS_STATIC saat tripay ditolak');
    eq(agentRows().length, rowsBefore, 'topup seller API QRIS_STATIC tanpa baris');
    res = await postJson('/api/customer/agent/topup/create',
      { amount: 52000, method: 'QRIS' }, agentToken);
    body = await res.json();
    eq([res.status, body.data.paymentGateway], [200, 'tripay'],
      'topup seller API: method saluran tripay diterima');
    ok(!body.data.qrString,
      'topup seller API gateway online tidak dicampur QR statis walau QRIS aktif');
    seed("UPDATE agent_topup_requests SET status='expired' WHERE agent_id=1 AND status='pending'");

    // Manual tanpa gateway + QRIS nonaktif: tanpa QR statis, transfer bank tetap
    setSettings({ default_gateway: 'tripay', ...QRIS_OFF,
      bank_name: 'BCA', bank_account_number: '123', bank_account_holder: 'Owner' });
    res = await postJson('/api/customer/agent/topup/create',
      { amount: 53000, method: 'MANUAL_BANK' }, agentToken);
    body = await res.json();
    eq([res.status, body.data.paymentGateway, body.data.manualVerification],
      [200, 'manual', true], 'topup seller API manual tanpa gateway tetap manual tegas');
    ok(!body.data.qrString, 'topup seller API manual QRIS nonaktif tanpa QR statis');
    seed("UPDATE agent_topup_requests SET status='expired' WHERE agent_id=1 AND status='pending'");
    setSettings({ default_gateway: 'qris_static', ...QRIS_ON,
      bank_name: 'BCA', bank_account_number: '123', bank_account_holder: 'Owner' });
    res = await postJson('/api/customer/agent/topup/create',
      { amount: 54000, method: 'QRIS' }, agentToken);
    body = await res.json();
    eq(res.status, 200, 'topup seller API manual QRIS aktif diterima');
    ok(body.data.qrString && body.data.qrString !== QRIS_PAYLOAD,
      'topup seller API manual QRIS aktif menampilkan QR dinamis');
    seed("UPDATE agent_topup_requests SET status='expired' WHERE agent_id=1 AND status='pending'");

    // ===== 6. Portal web pelanggan: topup + halaman QR =====
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, ...QRIS_ON });
    rowsBefore = custTopupRows().length;
    callsBefore = gatewayCalls.length;
    res = await postForm('/customer/topup/create',
      { amount: '55000', method: 'QRIS_STATIC' });
    eq(res.status, 302, 'topup web: submit diterima redirect');
    ok(String(res.headers.get('location') || '').startsWith('https://pay.example/'),
      'topup web: method QRIS_STATIC tidak memaksa statis, redirect gateway tripay');
    eq(custTopupRows()[custTopupRows().length - 1].payment_gateway, 'tripay',
      'topup web: baris tersimpan gateway tripay');
    eq(gatewayCalls.slice(callsBefore).map((c) => c.gateway), ['tripay'],
      'topup web: hanya order tripay dibuat');
    seed("UPDATE customer_topup_requests SET status='expired' WHERE status='pending'");

    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, tripay_enabled: false, ...QRIS_OFF });
    rowsBefore = custTopupRows().length;
    res = await postForm('/customer/topup/create',
      { amount: '56000', method: 'QRIS_STATIC' });
    ok(String(res.headers.get('location') || '').includes('/customer/topup?err='),
      'topup web: tanpa gateway aktif ditolak jujur redirect error');
    eq(custTopupRows().length, rowsBefore, 'topup web tanpa gateway tanpa baris yatim');

    // Halaman QR topup order gateway online tidak bisa dipaksa statis via URL
    const gwTopup = seed(`INSERT INTO customer_topup_requests
      (customer_id,amount,status,payment_gateway) VALUES (1,57000,'pending','tripay')`);
    setSettings({ default_gateway: 'qris_static', ...QRIS_ON });
    res = await fetch(base + '/customer/topup/pay/' + Number(gwTopup.lastInsertRowid),
      { redirect: 'manual' });
    ok(String(res.headers.get('location') || '').includes('err='),
      'halaman QR topup order tripay ditolak walau QRIS aktif');
    const qrisTopup = seed(`INSERT INTO customer_topup_requests
      (customer_id,amount,status,payment_gateway) VALUES (1,58000,'pending','qris_static')`);
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON, ...QRIS_OFF });
    res = await fetch(base + '/customer/topup/pay/' + Number(qrisTopup.lastInsertRowid),
      { redirect: 'manual' });
    ok(String(res.headers.get('location') || '').includes('err='),
      'halaman QR topup QRIS nonaktif tidak menampilkan QR');

    // ===== 7. Seller web manual: QR statis nonaktif tidak tampil =====
    setSettings({ default_gateway: 'tripay', ...QRIS_OFF,
      bank_name: 'BCA', bank_account_number: '123', bank_account_holder: 'Owner' });
    seed("UPDATE agent_topup_requests SET status='expired' WHERE agent_id=1 AND status='pending'");
    res = await postForm('/agent/topup/create', { amount: '59000', method: 'MANUAL_BANK' });
    eq(res.status, 302, 'seller web manual diterima');
    let row = agentRows()[agentRows().length - 1];
    let p = JSON.parse(row.payment_payload || '{}');
    eq(row.payment_gateway, 'manual', 'seller web manual tetap jalur manual');
    ok(!p.qr_string, 'seller web manual QRIS nonaktif tanpa QR statis di payload');

    // ===== 8. voucherPaymentService: gateway pemanggil wajib terkonfigurasi =====
    const voucherPaymentSvc = require(path.join(root, 'services/voucherPaymentService.js'));
    setSettings({ default_gateway: 'tripay', ...TRIPAY_ON,
      ...MIDTRANS_ON, midtrans_enabled: false });
    callsBefore = gatewayCalls.length;
    await assert.rejects(
      () => voucherPaymentSvc.createVoucherPayment(
        { id: 9, price: 10000, profile_name: '1hari', buyer_phone: '0812' },
        { gateway: 'midtrans', code: 'QRIS' }, 'https://x.example'),
      /belum aktif/, 'voucher service gateway nonaktif ditolak');
    n++; console.log('ok - voucher service gateway midtrans nonaktif dari pemanggil ditolak');
    await assert.rejects(
      () => voucherPaymentSvc.createVoucherPayment(
        { id: 9, price: 10000, profile_name: '1hari', buyer_phone: '0812' },
        { gateway: 'asing', code: 'QRIS' }, 'https://x.example'),
      /belum aktif/, 'voucher service gateway asing ditolak');
    n++; console.log('ok - voucher service gateway asing ditolak, tidak jatuh tripay');
    eq(gatewayCalls.length, callsBefore, 'voucher service ditolak tanpa order');
    const vres = await voucherPaymentSvc.createVoucherPayment(
      { id: 9, price: 10000, profile_name: '1hari', buyer_phone: '0812' },
      { gateway: 'tripay', code: 'QRIS' }, 'https://x.example');
    eq(vres.gateway, 'tripay', 'voucher service gateway terkonfigurasi tetap jalan');

    // ===== 9. Sapuan sumber: tidak ada lagi pemaksaan klien/fallback karangan =====
    const apiSrc = read('routes/customerAPI.js');
    ok(!/req\.body\.gateway\s*\?/.test(apiSrc) &&
       !apiSrc.includes("const { gateway"),
      'sumber API: req.body.gateway tidak dibaca sebagai pilihan');
    ok(!/resolveConfiguredGatewayForAmount\([^)]*\)\s*\|\|/.test(apiSrc),
      'sumber API: hasil resolver tidak diberi fallback gateway karangan');
    const portalSrc = read('routes/customerPortal.js');
    ok(!portalSrc.includes("method === 'QRIS_STATIC'") &&
       !portalSrc.includes("selectedMethod === 'QRIS_STATIC'"),
      'sumber portal: method QRIS_STATIC klien tidak memaksa jalur statis');
    const appSrc = read('app-customer.js');
    ok(!appSrc.includes("resolveConfiguredGatewayForAmount(settings, sampleAmount) || 'qris_static'") &&
       !appSrc.includes("activeGateway: 'qris_static'"),
      'sumber isolated: activeGateway tanpa fallback qris_static');
    ok(read('routes/agentPortal.js').includes("isGatewayConfigured(settings, 'qris_static')"),
      'sumber seller web: QR statis diguard isGatewayConfigured');
    ok(read('services/paymentService.js').includes("isGatewayConfigured(settings, 'tripay')"),
      'sumber paymentService: create diguard gateway terkonfigurasi');
  } finally {
    server.close();
  }
  console.log(`\n${n} pemeriksaan audit18 uang lulus.`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
