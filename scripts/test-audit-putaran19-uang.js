'use strict';
/** Audit putaran 19 kelompok UANG:
 * 1) Paket voucher Nonaktif (voucher_packages router+profile
 *    is_active=0) tidak boleh dibeli publik: create ditolak
 *    eksplisit, fallback batch hanya profile yang belum pernah
 *    dikonfigurasi, fulfillment order lunas tidak membuat voucher.
 * 2) Sesi web admin/kasir/seller/kolektor/teknisi dicabut per
 *    peran bila password/username berubah atau akun nonaktif;
 *    sesi lama sebelum update (tanpa sidik kredensial) wajib
 *    login ulang sekali.
 * Lokal saja: DB in-memory, gateway/WA/MikroTik di-stub, sesi
 * cookie asli (express-session), tanpa build/upload, tanpa
 * mengubah matching gateway. */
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

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'unpaid', period_month INTEGER,
    period_year INTEGER, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00',
    updated_at TEXT);
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER, profile_name TEXT, price INTEGER DEFAULT 0,
    validity TEXT DEFAULT '', prefix TEXT DEFAULT '',
    code_length INTEGER DEFAULT 8, charset TEXT DEFAULT 'mixed',
    is_active INTEGER DEFAULT 1, updated_at TEXT);
  CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER, profile_name TEXT, price INTEGER DEFAULT 0,
    validity TEXT DEFAULT '');
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER, profile_name TEXT, validity TEXT DEFAULT '',
    price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT, proof_url TEXT DEFAULT '',
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    voucher_code TEXT, voucher_password TEXT, voucher_comment TEXT,
    wa_sent INTEGER DEFAULT 0, wa_sent_at TEXT, wa_error TEXT DEFAULT '',
    paid_at TEXT, fulfilled_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER, amount INTEGER, status TEXT DEFAULT 'pending',
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
    status TEXT DEFAULT 'pending', qris_amount_unique INTEGER,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, amount INTEGER, payment_gateway TEXT DEFAULT '',
    payment_payload TEXT, status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agent_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, type TEXT, amount_buy INTEGER, amount_sell INTEGER,
    fee INTEGER, balance_before INTEGER, balance_after INTEGER, note TEXT,
    created_at TEXT DEFAULT '2026-12-24 10:00:00');
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1);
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
seed("INSERT INTO customers VALUES (1,'Pelanggan Satu','081200000001','cust1','pw-cust','active',0)");
seed("INSERT INTO agents VALUES (1,'seller1','pw-seller','Seller Satu','081300000001',100000,1)");
seed("INSERT INTO cashiers VALUES (1,'kasir1','pw-kasir','Kasir Satu','',1)");
seed("INSERT INTO collectors VALUES (1,'kolektor1','pw-kolektor','Kolektor Satu','','Area A',1)");
seed("INSERT INTO technicians VALUES (1,'teknisi1','pw-teknisi','Teknisi Satu','','',1)");
// Paket: Mati nonaktif di router 2 (+batch), Hidup aktif router 2,
// HargaNol aktif harga 0 (+batch), LegacyMati nonaktif router NULL
// (+batch NULL), BatchSaja hanya batch router 2 (belum konfigurasi).
seed("INSERT INTO voucher_packages (router_id,profile_name,price,validity,is_active) VALUES (2,'Mati',5000,'1d',0)");
seed("INSERT INTO voucher_packages (router_id,profile_name,price,validity,is_active) VALUES (2,'Hidup',6000,'1d',1)");
seed("INSERT INTO voucher_packages (router_id,profile_name,price,validity,is_active) VALUES (2,'HargaNol',0,'1d',1)");
seed("INSERT INTO voucher_packages (router_id,profile_name,price,validity,is_active) VALUES (NULL,'LegacyMati',3000,'1d',0)");
seed("INSERT INTO voucher_batches (router_id,profile_name,price,validity) VALUES (2,'Mati',5000,'1d')");
seed("INSERT INTO voucher_batches (router_id,profile_name,price,validity) VALUES (2,'HargaNol',9000,'1d')");
seed("INSERT INTO voucher_batches (router_id,profile_name,price,validity) VALUES (NULL,'LegacyMati',3000,'1d')");
seed("INSERT INTO voucher_batches (router_id,profile_name,price,validity) VALUES (2,'BatchSaja',4000,'1d')");

// ---------- Settings + stub modul ----------
let currentSettings = {
  session_secret: 'audit19-session-secret-0123456789',
  admin_username: 'admin', admin_password: 'pw-admin-lama',
  company_header: 'GobesNet', whatsapp_enabled: false,
  default_gateway: 'qris_static',
  qris_static_enabled: true, qris_static_payload: QRIS_PAYLOAD,
  tripay_enabled: true, tripay_api_key: 'k', tripay_private_key: 'p',
  tripay_merchant_code: 'm',
};
const settingsStub = {
  getSetting: (k, d) => (k in currentSettings ? currentSettings[k] : d),
  getSettings: () => currentSettings,
  getSettingsWithCache: () => currentSettings,
  saveSettings: (obj) => { Object.assign(currentSettings, obj || {}); return true; },
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 0, saveBroadcastDelaySeconds: () => {},
  getNowLocal: () => '2026-12-24 10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  getNowLocalISO: () => '2026-12-24T10:00:00',
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''), parseDateInTimezone: (v) => new Date(v),
};
const gatewayCalls = [];
const hotspotUsers = [];
const notifyEvents = [];
const paymentSvcStub = {
  getTripayChannels: async () => [{ code: 'QRIS', min_amount: 1000 }],
  createTripayTransaction: async (inv) => {
    gatewayCalls.push({ gateway: 'tripay', amount: inv.amount });
    return { success: true, link: 'https://pay.example/' + inv.id,
      order_id: 'VOUCHER-' + inv.id, reference: 'VOUCHER-' + inv.id, payload: {} };
  },
  createMidtransTransaction: async () => { throw new Error('tidak dipakai'); },
  createXenditTransaction: async () => { throw new Error('tidak dipakai'); },
  createDuitkuTransaction: async () => { throw new Error('tidak dipakai'); },
  isGatewayConfigured: (settings, g) => {
    if (!settings) return false;
    const on = settings[g + '_enabled'] === true || settings[g + '_enabled'] === 'true' ||
      settings[g + '_enabled'] === 1 || settings[g + '_enabled'] === '1';
    if (!on) return false;
    if (g === 'qris_static') return Boolean(settings.qris_static_payload || settings.qris_static_qr_url);
    if (g === 'tripay') return Boolean(settings.tripay_api_key && settings.tripay_private_key && settings.tripay_merchant_code);
    return true;
  },
  resolvePaymentExpiresAt: () => null,
  gatewayDefaultExpiresAtIso: () => null,
  gatewayNoTransactionError: (m) => Object.assign(new Error(m), { code: 'GATEWAY_NO_TRANSACTION' }),
  isGatewayNoTransactionError: (e) => Boolean(e && e.code === 'GATEWAY_NO_TRANSACTION'),
  verifyTripayWebhook: () => true,
  verifyMidtransWebhook: () => true,
  verifyDuitkuWebhook: () => true,
  resolvePublicTokenSecret: (s) => String((s && s.session_secret) || 'test-secret'),
  signPublicToken: (payload, secret) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return body + '.' + sig;
  },
  verifyPublicToken: (token, secret) => {
    try {
      const [body, sig] = String(token || '').split('.');
      const want = crypto.createHmac('sha256', secret).update(body).digest('base64url');
      if (sig !== want) return null;
      return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch (_) { return null; }
  },
};
const profilesByRouter = {
  2: ['Mati', 'Hidup', 'HargaNol', 'BatchSaja'].map((name) => ({ name, onLogin: '' })),
  3: ['Mati', 'BatchSaja'].map((name) => ({ name, onLogin: '' })),
};
const mikrotikStub = {
  getAllRouters: () => [{ id: 2, is_active: 1 }, { id: 3, is_active: 1 }],
  getHotspotUserProfiles: async (routerId) => profilesByRouter[routerId] || [],
  lockedVoucherRouterId: (id) => (id === 3 ? 3 : 2),
  addHotspotUser: async (userData, routerId) => {
    hotspotUsers.push({ ...userData, routerId });
    return { ok: true };
  },
};
const authRow = (table, username, password) =>
  db.prepare(`SELECT * FROM ${table} WHERE username=? AND password=? AND is_active=1`)
    .get(String(username || ''), String(password || '')) || null;
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) return settingsStub;
  // Audit33 integrasi: service uang asli (bukan generic stub)
  // agar offset hutang/konfirmasi secret teruji perilaku nyata.
  if (/services\/moneyAudit3[234]Service(\.js)?$/.test(request) ||
      /services\/moneyReversalService(\.js)?$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/config\/genieacs$/.test(request)) {
    return { isBuiltinAcsEnabled: () => false, createAxiosInstance: () => ({}) };
  }
  if (request === './acsPortal') return require('express').Router();
  if (/middleware\/rateLimiter$/.test(request)) {
    const mw = (req, res, next) => next();
    return { loginRateLimiter: mw, otpResendRateLimiter: mw,
      otpVerifyRateLimiter: mw, publicRateLimiter: mw, registerRateLimiter: mw };
  }
  if (/services\/paymentService$/.test(request)) return paymentSvcStub;
  if (/services\/mikrotikService$/.test(request)) return mikrotikStub;
  if (/services\/paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin: (ev) => { notifyEvents.push(ev); } };
  }
  if (/services\/techWaNotifyService$/.test(request)) {
    return { enqueuePaymentCustomer: () => ({ queued: 0 }),
      notifyAttendance: () => {}, notifyTicket: () => {} };
  }
  if (/services\/securityWatchdogService$/.test(request)) {
    return { isIpBlocked: () => false, recordAppLoginAttempt: async () => {} };
  }
  if (/services\/sidebarMenuService$/.test(request)) {
    return { evaluateMenuAccess: () => ({ allowed: true, menu: { labelDefault: 'Menu' } }),
      getSidebarSections: () => [], getBottomNavItems: () => [],
      getAssetVersion: () => '1', getFeatureContactPhone: () => '' };
  }
  if (/services\/backupService$/.test(request)) {
    return { parseBooleanSetting: (v, d) => (v === undefined ? d : Boolean(v)),
      scheduleAutoBackup: () => {}, DEFAULT_AUTO_BACKUP_SCHEDULE: '0 2 * * *',
      isValidCronSchedule: () => true, describeCronSchedule: () => '' };
  }
  if (/services\/agentService$/.test(request)) {
    return {
      authenticate: (u, p) => authRow('agents', u, p),
      getAgentById: (id) => db.prepare('SELECT * FROM agents WHERE id=?').get(id) || null,
      getAgentPrices: () => [], listAgentTransactions: () => [],
    };
  }
  if (/services\/adminService$/.test(request)) {
    return {
      authenticateCollector: (u, p) => authRow('collectors', u, p),
      authenticateCashier: (u, p) => authRow('cashiers', u, p),
    };
  }
  if (/services\/techService$/.test(request)) {
    return {
      authenticate: (u, p) => authRow('technicians', u, p),
      getTechStats: () => ({}), getAssignedTickets: () => [],
    };
  }
  if (/services\/attendanceService$/.test(request)) {
    return { getTodayAttendance: () => null, getAttendanceHistory: () => [],
      getMonthlyAttendanceSummary: () => ({}),
      getAttendanceSessionState: () => ({ active: null, today: null, current: null,
        todayDate: '2026-12-24', sessionDate: null, checkedIn: false,
        tasksLocked: true, previousDaySession: false, status: 'none' }) };
  }
  if (/services\/billingService$/.test(request)) {
    return { getInvoiceById: () => null, getInvoicesByAny: () => [],
      getInvoicesByCustomerId: () => [], getUnpaidInvoicesByCustomerId: () => [] };
  }
  if (/services\/customerService$/.test(request)) {
    return {
      getAllCustomers: () => db.prepare('SELECT * FROM customers').all(),
      findCustomerByAny: () => db.prepare('SELECT * FROM customers WHERE id=1').get(),
      getCustomerById: (id) => db.prepare('SELECT * FROM customers WHERE id=?').get(id) || null,
      getAllPackages: () => [],
      strictPositiveId: (v) => (/^[1-9]\d*$/.test(String(v)) ? Number(v) : null),
      getCollectorCustomerWhere: () => ({ where: '1=1', params: [] }),
    };
  }
  if (/services\/uniqueCodeService(\.js)?$/.test(request)) {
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

(async () => {
  // ===== Unit: status paket publik =====
  const { publicVoucherPackageState } =
    require(path.join(root, 'utils/voucherPackageSync.js'));
  eq(publicVoucherPackageState(db, 2, 'Mati').inactive, true,
    'unit: baris router2 Mati is_active=0 = inactive');
  eq(publicVoucherPackageState(db, 3, 'Mati').configured, false,
    'unit: Mati di router3 belum pernah dikonfigurasi');
  eq(publicVoucherPackageState(db, 2, 'Hidup').active, true,
    'unit: Hidup router2 aktif');
  eq(publicVoucherPackageState(db, null, 'LegacyMati').inactive, true,
    'unit: LegacyMati router NULL nonaktif');

  // ===== HTTP harness + sesi cookie asli =====
  const express = require('express');
  const session = require('express-session');
  const app = express();
  app.set('trust proxy', true);
  app.set('views', path.join(root, 'views'));
  app.engine('ejs', (file, opts, cb) => cb(null, JSON.stringify({
    profiles: (opts.profiles || []).map((p) => p.name),
    error: opts.error || null,
  })));
  app.set('view engine', 'ejs');
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(session({ secret: 'audit19-test', resave: false,
    saveUninitialized: false, name: 'customer.sid' }));
  // Fixture sesi lama sebelum update: kunci peran tanpa sidik.
  app.post('/__seed-legacy', (req, res) => {
    Object.assign(req.session, req.body || {});
    res.json({ ok: true });
  });
  app.get('/__whoami', (req, res) => {
    const s = req.session || {};
    res.json({ isAdmin: Boolean(s.isAdmin), isCashier: Boolean(s.isCashier),
      isAgent: Boolean(s.isAgent), isCollector: Boolean(s.isCollector),
      isTechnician: Boolean(s.isTechnician), phone: s.phone || null });
  });
  app.use('/customer', require(path.join(root, 'routes/customerPortal.js')));
  app.use('/admin', require(path.join(root, 'routes/adminPortal.js')));
  app.use('/agent', require(path.join(root, 'routes/agentPortal.js')));
  app.use('/collector', require(path.join(root, 'routes/collectorPortal.js')));
  app.use('/tech', require(path.join(root, 'routes/techPortal.js')));
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  function makeClient() {
    let cookie = '';
    const call = async (method, urlPath, fields, json) => {
      const res = await fetch(base + urlPath, {
        method, redirect: 'manual',
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(json ? { 'content-type': 'application/json' }
            : fields ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: json ? JSON.stringify(json)
          : fields ? new URLSearchParams(fields).toString() : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch (_) {}
      return { status: res.status, location: res.headers.get('location') || '', body, text };
    };
    return {
      get: (p) => call('GET', p),
      post: (p, fields) => call('POST', p, fields),
      postJson: (p, json) => call('POST', p, null, json),
    };
  }
  const orders = () => db.prepare('SELECT * FROM public_voucher_orders ORDER BY id').all();
  const buy = (profile) => makeClient().post('/customer/public/voucher/create-payment',
    { buyer_phone: '081200000099', profile_name: profile, tos: 'on', method: 'QRIS' });

  try {
    // ===== 1. Listing publik =====
    let res = await makeClient().get('/customer/voucher');
    eq(res.body.profiles, ['Hidup'],
      'listing: hanya paket Aktif tampil, Nonaktif tidak');
    seed("UPDATE voucher_packages SET is_active=0 WHERE profile_name='Hidup'");
    res = await makeClient().get('/customer/voucher');
    eq(res.body.profiles, ['BatchSaja'],
      'listing fallback batch: hanya belum-pernah-konfigurasi, Nonaktif/HargaNol/LegacyMati disaring');
    seed("UPDATE voucher_packages SET is_active=1 WHERE profile_name='Hidup'");

    // ===== 2. Create publik =====
    let before = orders().length;
    res = await buy('Mati');
    ok(decodeURIComponent(res.location).includes('sedang tidak aktif'),
      'create Mati (Nonaktif router2 + batch): ditolak eksplisit tidak aktif');
    eq(orders().length, before, 'create Mati tanpa baris order');
    eq(gatewayCalls.length, 0, 'create Mati tanpa order gateway');

    res = await buy('LegacyMati');
    ok(decodeURIComponent(res.location).includes('sedang tidak aktif'),
      'create LegacyMati (Nonaktif router NULL + batch NULL): ditolak eksplisit');
    eq(orders().length, before, 'create LegacyMati tanpa baris order');

    res = await buy('HargaNol');
    ok(!res.location.includes('/customer/voucher/qris/'),
      'create HargaNol aktif harga 0: batch tidak menghidupkan harga');
    eq(orders().length, before, 'create HargaNol tanpa baris order');

    res = await buy('BatchSaja');
    ok(res.location.includes('/customer/voucher/qris/'),
      'create BatchSaja belum pernah konfigurasi: fallback batch tetap jalan');
    eq(orders().length, before + 1, 'create BatchSaja membuat satu order');
    eq([orders()[orders().length - 1].router_id, orders()[orders().length - 1].price],
      [2, 4000], 'order BatchSaja router2 harga batch 4000');

    res = await buy('Hidup');
    ok(res.location.includes('/customer/voucher/qris/'),
      'create Hidup aktif tetap jalan');
    eq(orders()[orders().length - 1].price, 6000, 'order Hidup harga paket 6000');

    // Audit32 lebih ketat: Nonaktif di router fulfillment
    // (router2), Aktif di router3 TIDAK dijual dari router lain;
    // paket router lain tidak menggantikan router fulfillment.
    seed("INSERT INTO voucher_packages (router_id,profile_name,price,validity,is_active) VALUES (3,'Mati',7000,'1d',1)");
    const ordersBeforeRouterLain = orders().length;
    const gatewayBeforeRouterLain = gatewayCalls.length;
    res = await buy('Mati');
    ok(!res.location.includes('/customer/voucher/qris/'),
      'create Mati aktif di router3 tidak dijual dari router fulfillment lain');
    eq(orders().length, ordersBeforeRouterLain,
      'create Mati router lain tanpa baris order');
    eq(gatewayCalls.length, gatewayBeforeRouterLain,
      'create Mati router lain tanpa order gateway');
    seed("DELETE FROM voucher_packages WHERE router_id=3 AND profile_name='Mati'");

    // ===== 3. Fulfillment webhook gateway =====
    const callback = (orderId) => makeClient().postJson('/customer/payment/callback',
      { merchant_ref: 'VOUCHER-' + orderId, status: 'PAID' });
    // Header signature wajib agar jalur Tripay terdeteksi.
    const callbackSigned = async (orderId) => {
      const r = await fetch(base + '/customer/payment/callback', {
        method: 'POST', headers: { 'content-type': 'application/json',
          'x-callback-signature': 'sig-test' },
        body: JSON.stringify({ merchant_ref: 'VOUCHER-' + orderId, status: 'PAID', total_amount: 5000 }),
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    void callback;
    const insMati = seed(`INSERT INTO public_voucher_orders
      (router_id,profile_name,validity,price,buyer_phone,status,payment_order_id)
      VALUES (2,'Mati','1d',5000,'081200000099','pending',?)`, 'VOUCHER-X');
    const matiId = Number(insMati.lastInsertRowid);
    seed('UPDATE public_voucher_orders SET payment_order_id=? WHERE id=?',
      'VOUCHER-' + matiId, matiId);
    let usersBefore = hotspotUsers.length;
    let notifyBefore = notifyEvents.length;
    res = await callbackSigned(matiId);
    eq(res.status, 200, 'callback lunas paket Nonaktif tetap dijawab gateway');
    eq(db.prepare('SELECT status FROM public_voucher_orders WHERE id=?').get(matiId).status,
      'paid', 'fulfillment Nonaktif: order kembali paid, bukan fulfilled');
    eq(hotspotUsers.length, usersBefore,
      'fulfillment Nonaktif: user MikroTik tidak dibuat');
    ok(notifyEvents.slice(notifyBefore).some((e) =>
      String(e.dedupeKey || '').includes('payment-failed:voucher-fulfill')),
      'fulfillment Nonaktif: admin diberi tahu untuk tindak lanjut');
    // Admin mengaktifkan lagi: callback ulang membuat voucher.
    seed("UPDATE voucher_packages SET is_active=1 WHERE router_id=2 AND profile_name='Mati'");
    res = await callbackSigned(matiId);
    eq(db.prepare('SELECT status FROM public_voucher_orders WHERE id=?').get(matiId).status,
      'fulfilled', 'sesudah diaktifkan lagi fulfillment jalan');
    eq(hotspotUsers.length, usersBefore + 1, 'voucher MikroTik dibuat tepat sekali');
    seed("UPDATE voucher_packages SET is_active=0 WHERE router_id=2 AND profile_name='Mati'");

    // ===== 4. Sesi admin: ganti password mencabut sesi lain =====
    const adminA = makeClient();
    const adminB = makeClient();
    res = await adminA.post('/admin/login', { username: 'admin', password: 'pw-admin-lama' });
    eq(res.location, '/admin', 'login admin A berhasil');
    res = await adminB.post('/admin/login', { username: 'admin', password: 'pw-admin-lama' });
    eq(res.location, '/admin', 'login admin B berhasil');
    res = await adminB.get('/admin/set-active-router');
    eq(res.location, '/admin?router_id=all', 'sesi admin B valid sebelum ganti password');
    res = await adminA.post('/admin/settings', { admin_password: 'pw-admin-baru' });
    eq(res.location, '/admin/settings', 'admin A ganti password lewat Pengaturan');
    res = await adminA.get('/admin/set-active-router');
    eq(res.location, '/admin?router_id=all', 'sesi admin yang mengganti password tetap login');
    res = await adminB.get('/admin/set-active-router');
    eq(res.location, '/admin/login', 'sesi admin lain tercabut sesudah password diganti');
    res = await adminB.post('/admin/login', { username: 'admin', password: 'pw-admin-lama' });
    ok(res.location !== '/admin', 'password admin lama tidak bisa login lagi');
    res = await adminB.post('/admin/login', { username: 'admin', password: 'pw-admin-baru' });
    eq(res.location, '/admin', 'login admin password baru berhasil');
    // Username diganti di settings: sesi lama tercabut juga.
    currentSettings.admin_username = 'adminbaru';
    res = await adminB.get('/admin/set-active-router');
    eq(res.location, '/admin/login', 'sesi admin tercabut sesudah username diganti');
    currentSettings.admin_username = 'admin';

    // ===== 5. Sesi kasir =====
    const kasir = makeClient();
    res = await kasir.post('/admin/login', { username: 'kasir1', password: 'pw-kasir' });
    eq(res.location, '/admin', 'login kasir berhasil');
    res = await kasir.get('/admin/set-active-router');
    eq(res.location, '/admin?router_id=all', 'sesi kasir valid');
    seed("UPDATE cashiers SET password='pw-kasir-baru' WHERE id=1");
    res = await kasir.get('/admin/set-active-router');
    eq(res.location, '/admin/login', 'sesi kasir tercabut sesudah password diganti');
    res = await kasir.post('/admin/login', { username: 'kasir1', password: 'pw-kasir-baru' });
    eq(res.location, '/admin', 'login kasir password baru berhasil');
    seed('UPDATE cashiers SET is_active=0 WHERE id=1');
    res = await kasir.get('/admin/set-active-router');
    eq(res.location, '/admin/login', 'sesi kasir tercabut sesudah akun dinonaktifkan');
    seed('UPDATE cashiers SET is_active=1 WHERE id=1');
    res = await kasir.post('/admin/login', { username: 'kasir1', password: 'pw-kasir-baru' });
    eq(res.location, '/admin', 'login kasir sesudah diaktifkan lagi berhasil');
    seed("UPDATE cashiers SET username='kasir-baru' WHERE id=1");
    res = await kasir.get('/admin/set-active-router');
    eq(res.location, '/admin/login', 'sesi kasir tercabut sesudah username diganti');
    seed("UPDATE cashiers SET username='kasir1' WHERE id=1");

    // ===== 6. Seller + kolektor + teknisi satu browser =====
    const multi = makeClient();
    res = await multi.post('/agent/login', { username: 'seller1', password: 'pw-seller' });
    eq(res.location, '/agent', 'login seller berhasil');
    res = await multi.post('/collector/login', { username: 'kolektor1', password: 'pw-kolektor' });
    eq(res.location, '/collector', 'login kolektor berhasil');
    res = await multi.post('/tech/login', { username: 'teknisi1', password: 'pw-teknisi' });
    eq(res.location, '/tech', 'login teknisi berhasil');
    res = await multi.get('/__whoami');
    eq([res.body.isAgent, res.body.isCollector, res.body.isTechnician],
      [true, true, true], 'login peran berikutnya tidak menendang peran lain');
    res = await multi.get('/agent/');
    eq(res.status, 200, 'dashboard seller valid');
    res = await multi.get('/collector/attendance');
    eq(res.status, 200, 'halaman kolektor valid');
    res = await multi.get('/tech/');
    eq(res.location, '/tech/attendance', 'sesi teknisi valid, gerbang absensi mengarahkan ke absensi');
    res = await multi.get('/tech/attendance');
    eq(res.status, 200, 'halaman absensi teknisi valid');

    seed("UPDATE agents SET password='pw-seller-baru' WHERE id=1");
    res = await multi.get('/agent/');
    eq(res.location, '/agent/login', 'sesi seller tercabut sesudah password diganti');
    res = await multi.get('/collector/attendance');
    eq(res.status, 200, 'sesi kolektor tidak ikut tercabut');
    res = await multi.get('/tech/');
    eq(res.location, '/tech/attendance', 'sesi teknisi tidak ikut tercabut (gerbang absensi)');

    seed('UPDATE collectors SET is_active=0 WHERE id=1');
    res = await multi.get('/collector/attendance');
    eq(res.location, '/collector/login', 'sesi kolektor tercabut sesudah dinonaktifkan');
    res = await multi.get('/tech/');
    eq(res.location, '/tech/attendance', 'sesi teknisi tetap sesudah kolektor tercabut (gerbang absensi)');
    seed('UPDATE collectors SET is_active=1 WHERE id=1');

    seed("UPDATE technicians SET password='pw-teknisi-baru' WHERE id=1");
    res = await multi.get('/tech/');
    eq(res.location, '/tech/login', 'sesi teknisi tercabut sesudah password diganti');
    res = await multi.post('/tech/login', { username: 'teknisi1', password: 'pw-teknisi-baru' });
    eq(res.location, '/tech', 'login teknisi password baru berhasil');
    seed('DELETE FROM technicians WHERE id=1');
    res = await multi.get('/tech/');
    eq(res.location, '/tech/login', 'sesi teknisi tercabut sesudah akun dihapus');
    seed("INSERT INTO technicians VALUES (1,'teknisi1','pw-teknisi-baru','Teknisi Satu','','',1)");

    // Seller nonaktif + login ulang password baru.
    res = await multi.post('/agent/login', { username: 'seller1', password: 'pw-seller-baru' });
    eq(res.location, '/agent', 'login seller password baru berhasil');
    seed('UPDATE agents SET is_active=0 WHERE id=1');
    res = await multi.get('/agent/');
    eq(res.location, '/agent/login', 'sesi seller tercabut sesudah dinonaktifkan');
    seed('UPDATE agents SET is_active=1 WHERE id=1');

    // ===== 7. Sesi lama sebelum update: login ulang sekali =====
    const legacy = makeClient();
    await legacy.postJson('/__seed-legacy',
      { isAdmin: true, adminUser: 'admin', isAgent: true, agentId: 1,
        phone: '081200000001' });
    res = await legacy.get('/admin/set-active-router');
    eq(res.location, '/admin/login',
      'sesi admin lama tanpa sidik ditolak, wajib login ulang');
    res = await legacy.get('/agent/');
    eq(res.location, '/agent/login',
      'sesi seller lama tanpa sidik ditolak, wajib login ulang');
    res = await legacy.get('/__whoami');
    eq([res.body.isAdmin, res.body.isAgent, res.body.phone],
      [false, false, '081200000001'],
      'pencabutan sesi lama hanya peran staf, sesi pelanggan tetap');
    res = await legacy.post('/admin/login', { username: 'admin', password: 'pw-admin-baru' });
    eq(res.location, '/admin', 'login ulang admin sesudah update berhasil');
    res = await legacy.get('/admin/set-active-router');
    eq(res.location, '/admin?router_id=all', 'sesi admin hasil login ulang valid');

    // ===== 8. Sapuan sumber permukaan lain =====
    const appSrc = read('app-customer.js');
    ok(appSrc.includes('publicVoucherPackageState') &&
       appSrc.includes('sedang tidak aktif; voucher tidak dibuat'),
      'sumber app-customer: fulfillment payment-notif menolak paket Nonaktif');
    ok(appSrc.includes('revokeStaleSessionRoles(req.session)'),
      'sumber app-customer: sesi basi dicabut global sebelum route');
    for (const f of ['routes/financePortal.js', 'routes/acsPortal.js',
      'middleware/settingsMiddleware.js']) {
      ok(read(f).includes('revokeStaleSessionRoles'),
        `sumber ${f}: guard ikut mencabut sesi basi`);
    }
    const roleSrc = read('utils/roleSession.js');
    ok(roleSrc.includes('sesi sebelum update: login ulang sekali'),
      'sumber roleSession: sesi lama jujur wajib login ulang sekali');
  } finally {
    server.close();
  }
  console.log(`\n${n} pemeriksaan audit19 uang lulus.`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
