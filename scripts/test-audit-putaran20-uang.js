'use strict';
/** Audit putaran 20 kelompok UANG/KEAMANAN:
 * 1) whatsapp_auth_folder dari restore tidak boleh mengarahkan
 *    rmSync rekursif ke database/aplikasi; pagar folder sesi di
 *    reset admin, bot WA, dan arsip backup.
 * 2) Token staf Voice root + token pelanggan invoice publik
 *    wajib pwdv sama validator utama; akun hilang ditolak.
 * 3) Midtrans settlement/capture hanya lunas bila status_code
 *    200 + fraud_status accept; challenge/deny/kode lain tidak.
 * 4) CWMP /acs mati total bila use_builtin_acs mati; bila aktif
 *    rate limit + pagar CR URL anti-SSRF + task sensitif tidak
 *    ke Inform pertama perangkat tak dikenal.
 * 5) TV NOC data penuh hanya allowlist noc_tv_ips (preset
 *    192.168.4.14) + loopback; IP privat lain publik tersaring.
 * Lokal saja: DB in-memory, signature gateway fixture sah,
 * tanpa jaringan/WA/pembayaran asli/build/upload. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };
const SESSION_SECRET = 'audit20-session-secret-fixture';
const MIDTRANS_KEY = 'midtrans-server-key-fixture';

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0,
    package_id INTEGER);
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    amount INTEGER, status TEXT DEFAULT 'unpaid', period_month INTEGER,
    period_year INTEGER, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, payment_gateway TEXT DEFAULT '',
    payment_order_id TEXT DEFAULT '', payment_link TEXT DEFAULT '',
    paid_at TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER, profile_name TEXT, validity TEXT DEFAULT '',
    price INTEGER, buyer_phone TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, proof_url TEXT DEFAULT '', voucher_code TEXT,
    voucher_password TEXT, voucher_comment TEXT, wa_sent INTEGER DEFAULT 0,
    wa_sent_at TEXT, wa_error TEXT DEFAULT '', paid_at TEXT, fulfilled_at TEXT,
    qris_unique_code INTEGER, qris_amount_unique INTEGER, qris_assigned_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER, amount INTEGER, status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, qris_unique_code INTEGER, qris_amount_unique INTEGER,
    qris_assigned_at TEXT, paid_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, amount INTEGER, status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_payload TEXT, created_at TEXT DEFAULT '2026-12-24 09:00:00',
    updated_at TEXT);
  CREATE TABLE public_donation_orders (id INTEGER PRIMARY KEY, amount INTEGER,
    status TEXT DEFAULT 'pending', qris_amount_unique INTEGER,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1);
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY AUTOINCREMENT,
    router_id INTEGER, profile_name TEXT, price INTEGER DEFAULT 0,
    validity TEXT DEFAULT '', prefix TEXT DEFAULT '',
    code_length INTEGER DEFAULT 8, charset TEXT DEFAULT 'mixed',
    is_active INTEGER DEFAULT 1, updated_at TEXT);
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE acs_devices (id TEXT PRIMARY KEY, serial_number TEXT,
    manufacturer TEXT, product_class TEXT, oui TEXT, software_version TEXT,
    hardware_version TEXT, ip_address TEXT, connection_request_url TEXT,
    connection_request_user TEXT, connection_request_pass TEXT,
    tags TEXT DEFAULT '[]', params TEXT DEFAULT '{}', last_inform TEXT,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE acs_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL, name TEXT NOT NULL, payload TEXT DEFAULT '{}',
    status TEXT DEFAULT 'pending', result TEXT,
    retry_count INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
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
  getAppSetting: (k, d) => d,
  saveAppSetting: () => {},
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);
seed("INSERT INTO packages VALUES (1,'Paket 50rb',50000)");
seed("INSERT INTO customers VALUES (1,'Pelanggan Satu','081200000001','cust1','pw-cust','active',1000,1)");
seed("INSERT INTO invoices (id,customer_id,amount,status,period_month,period_year) VALUES (1,1,50000,'unpaid',12,2026)");
seed("INSERT INTO agents VALUES (1,'seller1','pw-seller','Seller Satu','081300000001',0,1)");
seed("INSERT INTO cashiers VALUES (1,'kasir1','pw-kasir','Kasir Satu','',1)");
seed("INSERT INTO technicians VALUES (1,'teknisi1','pw-teknisi','Teknisi Satu','','',1)");
seed("INSERT INTO collectors VALUES (1,'kolektor1','pw-kolektor','Kolektor Satu','','Area A',1)");

// ---------- Settings + stub modul ----------
let currentSettings = {
  session_secret: SESSION_SECRET,
  admin_username: 'admin', admin_password: 'pw-admin',
  company_header: 'GobesNet', whatsapp_enabled: false,
  midtrans_enabled: true, midtrans_server_key: MIDTRANS_KEY,
  use_builtin_acs: false,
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
const notifyEvents = [];
const customerWaEvents = [];
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
let realPaymentSvc = null;
let loadingReal = false;
const paymentSvcStub = new Proxy({}, {
  get: (t, k) => {
    if (realPaymentSvc && typeof realPaymentSvc[k] === 'function') {
      return (...a) => realPaymentSvc[k](...a);
    }
    return async () => ({ success: false });
  },
});
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') {
    return { post: async () => ({ data: {} }), get: async () => ({ data: {} }) };
  }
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
  if (/config\/genieacs$/.test(request)) {
    return { isBuiltinAcsEnabled: () => currentSettings.use_builtin_acs === true,
      createAxiosInstance: () => ({}) };
  }
  if (request === './acsPortal') return require('express').Router();
  if (/middleware\/rateLimiter$/.test(request)) {
    const mw = (req, res, next) => next();
    return { loginRateLimiter: mw, otpResendRateLimiter: mw,
      otpVerifyRateLimiter: mw, publicRateLimiter: mw, registerRateLimiter: mw };
  }
  if (/services\/(paymentService|backupService|acsServerService)(\.js)?$/.test(request)) {
    return loadingReal ? origLoad.apply(this, arguments) : paymentSvcStub;
  }
  if (/services\/paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin: (ev) => { notifyEvents.push(ev); } };
  }
  if (/services\/techWaNotifyService$/.test(request)) {
    return { enqueuePaymentCustomer: (ev) => { customerWaEvents.push(ev); return { queued: 1 }; },
      notifyAttendance: () => {}, notifyTicket: () => {} };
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
  if (/services\/billingService$/.test(request)) {
    return {
      getInvoiceById: (id) => db.prepare('SELECT * FROM invoices WHERE id=?').get(id) || null,
      getInvoicesByAny: () => [], getInvoicesByCustomerId: () => [],
      getUnpaidInvoicesByCustomerId: () => [], updatePaymentInfo: () => {},
      ensureCurrentInvoice: () => null,
    };
  }
  if (/services\/agentService$/.test(request)) {
    return { getAgentById: (id) => db.prepare('SELECT * FROM agents WHERE id=?').get(id) || null,
      getAgentPrices: () => [], listAgentTransactions: () => [], authenticate: () => null };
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
loadingReal = true;
realPaymentSvc = require(path.join(root, 'services/paymentService.js'));
const backupSvc = require(path.join(root, 'services/backupService.js'));
const acsSvc = require(path.join(root, 'services/acsServerService.js'));
loadingReal = false;

// Token API format server; pwdv bisa dihilangkan/dipalsukan tes.
const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
function fingerprint(role, id, credSecret) {
  return b64url(crypto.createHmac('sha256', SESSION_SECRET)
    .update(`pwdv:${role}:${id}:${credSecret}`).digest()).slice(0, 32);
}
function apiToken(payload, credSecret, opts = {}) {
  const id = payload.customerId || payload.cashierId || payload.techId ||
    payload.adminId || payload.id || 1;
  const bodyObj = { ...payload, iat: Date.now(), exp: Date.now() + 3600000 };
  if (!opts.omitPwdv) bodyObj.pwdv = opts.pwdv || fingerprint(payload.role, id, credSecret);
  const body = b64url(JSON.stringify(bodyObj));
  const sig = b64url(crypto.createHmac('sha256', SESSION_SECRET).update(body).digest());
  return body + '.' + sig;
}

(async () => {
  // ===== 1. Pagar folder sesi WA =====
  const { resolveWaAuthFolder, waAuthFolderOrDefault,
    resolveWaLidMapFile, waLidMapFileOrDefault } =
    require(path.join(root, 'utils/waSessionPath.js'));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'audit20-wa-'));
  try {
    for (const d of ['database', 'data', 'auth_info_baileys']) {
      fs.mkdirSync(path.join(tmpRoot, d));
    }
    fs.writeFileSync(path.join(tmpRoot, 'settings.json'), '{}');
    fs.writeFileSync(path.join(tmpRoot, 'app-customer.js'), '//x');
    fs.symlinkSync(path.join(tmpRoot, 'database'),
      path.join(tmpRoot, 'auth_link'), 'dir');
    fs.symlinkSync(path.join(tmpRoot, 'auth_info_baileys'),
      path.join(tmpRoot, 'wa-session-link'), 'dir');
    for (const bad of ['.', './', 'database', 'data', 'config', '../x',
      '/etc', '', '   ', null, undefined, 123, {}, 'settings.json',
      'app-customer.js', 'randomfolder', 'auth_link',
      'auth_info_baileys/../../database', 'auth_info_baileys/../data',
      path.join(tmpRoot, 'database'), path.join(tmpRoot, 'settings.json')]) {
      eq(resolveWaAuthFolder(tmpRoot, bad), null,
        'folder sesi ditolak: ' + JSON.stringify(bad));
    }
    ok(resolveWaAuthFolder(tmpRoot, 'auth_info_baileys') ===
      fs.realpathSync(path.join(tmpRoot, 'auth_info_baileys')),
      'folder bawaan auth_info_baileys sah');
    ok(resolveWaAuthFolder(tmpRoot, './auth_info_baileys'),
      './auth_info_baileys sah');
    ok(resolveWaAuthFolder(tmpRoot, 'wa-session-2'),
      'folder sesi bernama sah (belum ada) diterima');
    ok(resolveWaAuthFolder(tmpRoot, 'wa-session-link'),
      'symlink ke folder sesi sah diterima');
    ok(resolveWaAuthFolder(tmpRoot, path.join(tmpRoot, 'auth_info_baileys')),
      'path absolut folder sesi di dalam aplikasi sah');
    eq(waAuthFolderOrDefault(tmpRoot, 'database'),
      path.join(tmpRoot, 'auth_info_baileys'),
      'nilai berbahaya jatuh ke bawaan untuk bot, bukan database');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  for (const bad of ['settings.json', 'package.json', '../wa-lid.json',
    'database/wa-lid.json', 'config/wa-lid.json', 'data/evil.txt', '']) {
    eq(resolveWaLidMapFile(root, bad), null,
      'lid map ditolak: ' + JSON.stringify(bad));
  }
  ok(resolveWaLidMapFile(root, 'data/wa-lid-map.json'),
    'lid map bawaan data/wa-lid-map.json sah');
  eq(waLidMapFileOrDefault(root, 'settings.json'),
    path.join(root, 'data/wa-lid-map.json'),
    'lid map berbahaya jatuh ke bawaan, settings tidak ditimpa');
  const merged = backupSvc.mergeRestoredSettings(
    { whatsapp_auth_folder: 'auth_info_baileys',
      whatsapp_lid_map_file: 'data/wa-lid-map.json',
      noc_tv_ips: '192.168.4.14', company_header: 'GobesNet' },
    { whatsapp_auth_folder: 'database',
      whatsapp_lid_map_file: 'settings.json',
      noc_tv_ips: '10.0.0.9', whatsapp_enabled: true, footer_info: 'baru' });
  ok(merged.ok && merged.settings.whatsapp_auth_folder === 'auth_info_baileys' &&
    merged.settings.whatsapp_lid_map_file === 'data/wa-lid-map.json' &&
    merged.settings.noc_tv_ips === '192.168.4.14' &&
    merged.settings.whatsapp_enabled === undefined && merged.settings.footer_info === 'baru',
    'restore: auth_folder/lid_map/noc_tv_ips aktif dipertahankan, setting aman lain jalan');
  ok(['whatsapp_auth_folder', 'whatsapp_lid_map_file', 'noc_tv_ips']
    .every((k) => merged.droppedProtected.includes(k)),
    'restore: ketiga kunci path/allowlist dilaporkan droppedProtected');
  const adminSrc = read('routes/adminPortal.js');
  ok(adminSrc.includes('resolveWaAuthFolder(path.join(__dirname') &&
    !adminSrc.includes("path.resolve(__dirname, '..', authFolder)"),
    'statis: Reset Sesi WA admin lewat pagar, tanpa resolve mentah');
  const waSrc = read('services/whatsappBot.mjs');
  ok(waSrc.includes('resolveWaAuthFolder(projectRoot, authFolder)') &&
    waSrc.includes('fs.rmSync(safeAuthFolder') &&
    !waSrc.includes('fs.rmSync(authFolder'),
    'statis: rmSync bot WA hanya folder tervalidasi ulang');
  ok(read('services/backupService.js').includes('resolveWaAuthFolder(projectRoot,'),
    'statis: arsip backup hanya folder sesi sah');

  // ===== 2a. Voice root pwdv (ekstrak validator asli) =====
  const appSrc = read('app-customer.js');
  const voiceSrc = appSrc.slice(appSrc.indexOf('// Sidik versi token'),
    appSrc.indexOf('function requireVoiceApiAuth'));
  const voiceDb = {
    prepare(sql) {
      const table = /FROM technicians/.test(sql) ? 'technicians' : 'cashiers';
      return { get: (id) => db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) };
    },
  };
  const verifyVoiceStaffToken = new Function(
    'crypto', 'db', 'getSetting', 'voiceApiSecret',
    voiceSrc + '; return verifyVoiceStaffToken;')(
    crypto, voiceDb, settingsStub.getSetting, () => SESSION_SECRET);
  ok(verifyVoiceStaffToken(apiToken(
    { role: 'admin', username: 'admin', adminId: 1 }, 'pw-admin')),
    'voice: token admin pwdv sah diterima');
  eq(verifyVoiceStaffToken(apiToken(
    { role: 'admin', username: 'admin', adminId: 1 }, 'pw-admin',
    { omitPwdv: true })), null,
    'voice: token admin lama tanpa pwdv ditolak');
  eq(verifyVoiceStaffToken(apiToken(
    { role: 'admin', username: 'admin', adminId: 1 }, 'pw-admin-lama')), null,
    'voice: token admin sesudah password diganti ditolak');
  ok(verifyVoiceStaffToken(apiToken(
    { role: 'tech', techId: 1, name: 'Teknisi Satu' }, 'pw-teknisi')),
    'voice: token teknisi pwdv sah diterima');
  eq(verifyVoiceStaffToken(apiToken(
    { role: 'tech', techId: 1 }, 'pw-teknisi-lama')), null,
    'voice: token teknisi password lama ditolak');
  eq(verifyVoiceStaffToken(apiToken(
    { role: 'cashier', cashierId: 1 }, 'pw-kasir', { omitPwdv: true })), null,
    'voice: token kasir tanpa pwdv ditolak');
  eq(verifyVoiceStaffToken(apiToken(
    { role: 'tech', techId: 999 }, 'pw-teknisi')), null,
    'voice: token teknisi akun hilang ditolak');

  // ===== HTTP harness: customerAPI + customerPortal + /acs =====
  const express = require('express');
  const app = express();
  app.use((req, res, next) => { req.session = {}; next(); });
  app.use('/api/customer', require(path.join(root, 'routes/customerAPI.js')));
  app.use('/customer', require(path.join(root, 'routes/customerPortal.js')));
  app.post('/acs', express.raw({
    type: ['text/xml', 'application/soap+xml', 'application/xml', 'text/plain'],
    limit: '2mb' }), acsSvc.handleCwmpRequest);
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, urlPath, { json, raw, headers } = {}) => {
    const res = await fetch(base + urlPath, {
      method, redirect: 'manual',
      headers: { ...(json ? { 'content-type': 'application/json' } : {}),
        ...(headers || {}) },
      body: json ? JSON.stringify(json) : raw,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) {}
    return { status: res.status, body, text,
      setCookie: res.headers.get('set-cookie') || '' };
  };
  const balance = () =>
    db.prepare('SELECT balance FROM customers WHERE id=1').get().balance;
  const topupStatus = (id) =>
    db.prepare('SELECT status FROM customer_topup_requests WHERE id=?').get(id).status;

  try {
    // ===== 2b. Token pelanggan invoice publik =====
    const custCred = 'pw-cust|081200000001';
    let res = await call('GET', '/api/customer/invoices/1', {
      headers: { authorization: 'Bearer ' +
        apiToken({ customerId: 1, role: 'customer' }, custCred) } });
    eq(res.status, 200, 'invoice: token pelanggan pwdv sah diterima');
    res = await call('GET', '/api/customer/invoices/1', {
      headers: { authorization: 'Bearer ' +
        apiToken({ customerId: 1, role: 'customer' }, custCred,
          { omitPwdv: true }) } });
    eq(res.status, 401, 'invoice: token pelanggan tanpa pwdv ditolak');
    res = await call('GET', '/api/customer/invoices/1/check-status', {
      headers: { authorization: 'Bearer ' +
        apiToken({ customerId: 1, role: 'customer' }, 'pw-lama|081200000001') } });
    eq(res.status, 401, 'check-status: token password lama ditolak');
    res = await call('GET', '/api/customer/invoices/1', {
      headers: { authorization: 'Bearer ' +
        apiToken({ customerId: 999, role: 'customer' }, custCred) } });
    eq(res.status, 401, 'invoice: token pelanggan sudah dihapus ditolak');

    // ===== 3. Midtrans fixture signature sah =====
    const midtransCall = (topupId, tx, code, fraud, amount = 50000) => {
      const orderId = 'TOPUP-' + topupId;
      const gross = amount.toFixed(2);
      const signature = crypto.createHash('sha512')
        .update(orderId + code + gross + MIDTRANS_KEY).digest('hex');
      const body = { order_id: orderId, transaction_status: tx,
        status_code: code, gross_amount: gross, signature_key: signature };
      if (fraud !== undefined) body.fraud_status = fraud;
      return call('POST', '/customer/payment/callback', { json: body });
    };
    const newTopup = (amount = 50000) => Number(seed(
      'INSERT INTO customer_topup_requests (customer_id, amount, status) VALUES (1, ?, ?)',
      amount, 'pending').lastInsertRowid);
    let balBefore = balance();
    let tid = newTopup();
    res = await midtransCall(tid, 'capture', '200', 'challenge');
    eq([res.status, topupStatus(tid), balance()], [200, 'pending', balBefore],
      'midtrans capture challenge: tidak lunas, saldo utuh');
    ok(notifyEvents.some((e) => e.type === 'payment_review' &&
      String(e.dedupeKey).includes('TOPUP-' + tid)),
      'midtrans challenge: admin diberi tahu pending review');
    tid = newTopup();
    res = await midtransCall(tid, 'capture', '202', 'deny');
    eq([topupStatus(tid), balance()], ['pending', balBefore],
      'midtrans capture deny: tidak lunas, saldo utuh');
    ok(notifyEvents.some((e) => e.type === 'payment_failed' &&
      String(e.dedupeKey).includes('TOPUP-' + tid)),
      'midtrans deny: notifikasi gagal terminal');
    tid = newTopup();
    await midtransCall(tid, 'settlement', '201', 'accept');
    eq([topupStatus(tid), balance()], ['pending', balBefore],
      'midtrans settlement kode 201: tidak lunas');
    tid = newTopup();
    await midtransCall(tid, 'settlement', '200', undefined);
    eq([topupStatus(tid), balance()], ['pending', balBefore],
      'midtrans settlement tanpa fraud accept: tidak lunas');
    tid = newTopup();
    res = await call('POST', '/customer/payment/callback', { json: {
      order_id: 'TOPUP-' + tid, transaction_status: 'settlement',
      status_code: '200', gross_amount: '50000.00',
      fraud_status: 'accept', signature_key: 'salah' } });
    eq([res.status, topupStatus(tid), balance()], [401, 'pending', balBefore],
      'midtrans signature salah: 401, tidak lunas');
    tid = newTopup();
    await midtransCall(tid, 'capture', '200', 'accept');
    eq([topupStatus(tid), balance()], ['paid', balBefore + 50000],
      'midtrans capture 200 accept: lunas, saldo masuk sekali');
    balBefore = balance();
    tid = newTopup(60000);
    await midtransCall(tid, 'settlement', '200', 'accept', 60000);
    eq([topupStatus(tid), balance()], ['paid', balBefore + 60000],
      'midtrans settlement 200 accept: lunas');

    // ===== 4. ACS bawaan =====
    const informXml = (sn, crUrl) => `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"
 xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
 <soap:Header><cwmp:ID>1</cwmp:ID></soap:Header>
 <soap:Body><cwmp:Inform>
  <DeviceId><Manufacturer>Fixture</Manufacturer><OUI>001122</OUI>
  <ProductClass>ONT</ProductClass><SerialNumber>${sn}</SerialNumber></DeviceId>
  <ParameterList>
   <ParameterValueStruct><Name>InternetGatewayDevice.ManagementServer.ConnectionRequestURL</Name>
   <Value>${crUrl}</Value></ParameterValueStruct>
   <ParameterValueStruct><Name>InternetGatewayDevice.DeviceInfo.SoftwareVersion</Name>
   <Value>1.0</Value></ParameterValueStruct>
  </ParameterList>
 </cwmp:Inform></soap:Body></soap:Envelope>`;
    const acsPost = (raw, cookie) => call('POST', '/acs', {
      raw, headers: { 'content-type': 'text/xml',
        ...(cookie ? { cookie } : {}) } });
    currentSettings.use_builtin_acs = false;
    res = await acsPost(informXml('SN-OFF', 'http://192.168.4.20:58000/'));
    eq(res.status, 404, 'acs mati: POST /acs 404');
    eq(db.prepare('SELECT COUNT(*) c FROM acs_devices').get().c, 0,
      'acs mati: Inform tidak membuat perangkat');
    eq(acsSvc.createBuiltinTask('x', 'reboot', {}).success, false,
      'acs mati: createBuiltinTask ditolak');
    eq((await acsSvc.triggerConnectionRequest('x')).success, false,
      'acs mati: connection request ditolak');

    const I = acsSvc._internals;
    for (const badUrl of ['http://127.0.0.1:3001/', 'http://127.5.0.1/',
      'http://169.254.169.254/latest/meta-data/', 'http://[::1]/',
      'http://[fe80::1]/', 'ftp://192.168.4.20/', 'http://localhost/',
      'http://metadata.google.internal/', 'http://modem.example.com/',
      'http://0.0.0.0/', 'http://224.0.0.1/', 'http://192.168.4.1:8728/',
      'http://user:pass@192.168.4.20/', 'bukan-url']) {
      eq(I.isSafeConnectionRequestUrl(badUrl), false,
        'CR URL ditolak: ' + badUrl);
    }
    for (const goodUrl of ['http://192.168.4.20:58000/',
      'http://10.10.0.5:7547/', 'https://172.16.0.9/',
      'http://100.64.1.5:58000/', 'http://203.0.114.9:58000/',
      'http://[fd00::5]:58000/']) {
      eq(I.isSafeConnectionRequestUrl(goodUrl), true,
        'CR URL LAN/modem sah: ' + goodUrl);
    }
    I._resetAcsRateLimitForTest();
    let allowed = 0;
    for (let i = 0; i < 301; i++) {
      if (I.acsRateLimitAllow('192.168.4.20', 1000000)) allowed++;
    }
    eq(allowed, 300, 'acs rate limit: 300/menit per IP, berikutnya ditolak');
    I._resetAcsRateLimitForTest();

    currentSettings.use_builtin_acs = true;
    // Task sensitif sudah menunggu sebelum Inform pertama.
    const secretTask = seed(
      `INSERT INTO acs_tasks (device_id, name, payload, status, created_at, updated_at)
       VALUES ('001122-ONT-SN-BARU', 'setParameterValues', ?, 'pending', 'x', 'x')`,
      JSON.stringify({ parameterValues: [[
        'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',
        'RAHASIA-WIFI-FIXTURE']] }));
    res = await acsPost(informXml('SN-BARU', 'http://169.254.169.254/'));
    eq(res.status, 200, 'acs aktif: Inform perangkat baru diterima');
    ok(res.text.includes('InformResponse'), 'acs aktif: InformResponse');
    const devRow = db.prepare(
      "SELECT * FROM acs_devices WHERE id='001122-ONT-SN-BARU'").get();
    eq(devRow.connection_request_url || '', '',
      'acs: CR URL metadata dari Inform tidak disimpan');
    const cookie = res.setCookie.split(';')[0];
    // Buang bootstrap agar empty-post langsung menghadapi task sensitif.
    seed(`DELETE FROM acs_tasks WHERE device_id='001122-ONT-SN-BARU'
      AND id != ?`, Number(secretTask.lastInsertRowid));
    res = await acsPost('', cookie);
    eq(res.status, 204, 'acs: task sensitif ditahan pada Inform pertama');
    ok(!res.text.includes('RAHASIA-WIFI-FIXTURE'),
      'acs: rahasia WiFi tidak diserahkan ke Inform tak dikenal');
    eq(db.prepare('SELECT status FROM acs_tasks WHERE id=?')
      .get(Number(secretTask.lastInsertRowid)).status, 'pending',
      'acs: task sensitif tetap pending, tidak hilang');
    // Inform kedua (perangkat kini dikenal) -> task boleh jalan.
    seed(`DELETE FROM acs_tasks WHERE device_id='001122-ONT-SN-BARU'
      AND id != ? AND status='pending'`, Number(secretTask.lastInsertRowid));
    res = await acsPost(informXml('SN-BARU', 'http://192.168.4.20:58000/'));
    const cookie2 = res.setCookie.split(';')[0] || cookie;
    seed(`DELETE FROM acs_tasks WHERE device_id='001122-ONT-SN-BARU'
      AND id != ? AND status='pending'`, Number(secretTask.lastInsertRowid));
    res = await acsPost('', cookie2);
    ok(res.status === 200 && res.text.includes('SetParameterValues') &&
      res.text.includes('RAHASIA-WIFI-FIXTURE'),
      'acs: sesudah dikenal, task admin tetap diserahkan (modem sah tidak putus)');
    eq(db.prepare(
      "SELECT connection_request_url FROM acs_devices WHERE id='001122-ONT-SN-BARU'")
      .get().connection_request_url, 'http://192.168.4.20:58000/',
      'acs: CR URL LAN sah tersimpan');
    currentSettings.use_builtin_acs = false;

    // ===== 5. TV NOC allowlist =====
    const nocSrc = read('services/nocService.js');
    const fnSrc = nocSrc.slice(nocSrc.indexOf('function isLanTvRequest'),
      nocSrc.indexOf('let pendingTrafficPeak'));
    let nocSetting = null;
    const isLanTvRequest = new Function('getSetting',
      fnSrc + '; return isLanTvRequest;')(
      (k, d) => (k === 'noc_tv_ips' ? nocSetting : d));
    ok(isLanTvRequest('192.168.4.14', {}), 'tv preset 192.168.4.14 boleh');
    ok(isLanTvRequest('::ffff:192.168.4.14', {}), 'tv IPv4-mapped boleh');
    ok(isLanTvRequest('127.0.0.1', {}), 'loopback boleh');
    ok(isLanTvRequest('::1', {}), 'loopback IPv6 boleh');
    eq(isLanTvRequest('192.168.4.15', {}), false, 'tetangga LAN bukan TV');
    eq(isLanTvRequest('10.0.0.5', {}), false, 'IP privat 10.x bukan TV');
    eq(isLanTvRequest('172.16.0.5', {}), false, 'IP privat 172.16 bukan TV');
    eq(isLanTvRequest('192.168.4.14', { 'cf-connecting-ip': '1.2.3.4' }),
      false, 'TV lewat Cloudflare tetap tersaring');
    eq(isLanTvRequest('192.168.4.14', { 'x-forwarded-for': '1.2.3.4' }),
      false, 'XFF ditolak');
    eq(isLanTvRequest('8.8.8.8', {}), false, 'IP publik bukan TV');
    nocSetting = '192.168.4.99, 10.0.0.7';
    ok(isLanTvRequest('192.168.4.99', {}) && isLanTvRequest('10.0.0.7', {}),
      'allowlist setting string koma berlaku');
    eq(isLanTvRequest('192.168.4.14', {}), false,
      'allowlist setting menggantikan preset');
    nocSetting = ['192.168.4.14'];
    ok(isLanTvRequest('192.168.4.14', {}), 'allowlist setting array berlaku');
    nocSetting = 'bukan-ip';
    ok(isLanTvRequest('192.168.4.14', {}),
      'setting tidak sah kembali preset, TV Imam tidak putus');
    ok(appSrc.includes("nocService.isLanTvRequest(req.ip, req.headers)"),
      'statis: data+voice NOC memakai pagar TV yang sama');
    ok(read('android-tv-noc/app/src/main/java/net/gobes/nocdisplay/net/NocServerLogic.kt')
      .includes('http://192.168.4.53:3001/noc?tv=1'),
      'statis: APK NOC TV tetap akses LAN langsung existing');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\ntest-audit-putaran20-uang: ${n} lulus, 0 gagal`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
