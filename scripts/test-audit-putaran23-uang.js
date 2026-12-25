'use strict';
/** Audit putaran 23 kelompok UANG/KEAMANAN:
 * 1) Restore timezone tidak menggeser jam tenang/jadwal:
 *    timezone protected di restore + jam tenang WA/Telegram
 *    dikunci Asia/Jakarta.
 * 2) Telegram /ping /dns wajib admin + anti-SSRF internal:
 *    host privat/loopback/link-local ditolak (literal, nama,
 *    hasil resolve), tanpa redirect, DNS name/type di-encode.
 * 3) Kasir web voucher orders hanya ringkasan tersamar tanpa
 *    kode/password/buyer_phone/total_revenue; resend WA admin
 *    saja; admin tetap penuh.
 * 4) ACS builtin: Inform palsu perangkat dikenal dari IP beda
 *    tidak mencuri task sensitif; IP sama / sesi connection-
 *    request (NAT berubah wajar) tetap jalan.
 * 5) CSV audit settings memakai csvCell anti-formula sama
 *    ekspor lain.
 * Lokal saja: DB in-memory, axios/DNS fixture, tanpa
 * jaringan/WA/pembayaran/build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const dns = require('dns');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (cond, label) => { assert.ok(cond, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; console.log('ok -', label); };

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT, phone TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1);
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT,
    is_active INTEGER DEFAULT 1);
  CREATE TABLE public_voucher_orders (id INTEGER PRIMARY KEY,
    router_id INTEGER, profile_name TEXT, validity TEXT DEFAULT '',
    price INTEGER, buyer_phone TEXT DEFAULT '',
    status TEXT DEFAULT 'pending', paid_at TEXT, fulfilled_at TEXT,
    voucher_code TEXT DEFAULT '', voucher_password TEXT DEFAULT '',
    voucher_comment TEXT DEFAULT '', wa_sent INTEGER DEFAULT 0,
    wa_sent_at TEXT, wa_error TEXT DEFAULT '',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT,
    qris_unique_code INTEGER, qris_amount_unique INTEGER,
    created_at TEXT DEFAULT '2026-12-24 09:00:00', updated_at TEXT);
  CREATE TABLE acs_devices (id TEXT PRIMARY KEY, serial_number TEXT,
    manufacturer TEXT, product_class TEXT, oui TEXT,
    software_version TEXT, hardware_version TEXT, ip_address TEXT,
    connection_request_url TEXT, connection_request_user TEXT,
    connection_request_pass TEXT, tags TEXT DEFAULT '[]',
    params TEXT DEFAULT '{}', last_inform TEXT,
    created_at TEXT, updated_at TEXT);
  CREATE TABLE acs_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL, name TEXT NOT NULL,
    payload TEXT DEFAULT '{}', status TEXT DEFAULT 'pending',
    result TEXT, retry_count INTEGER DEFAULT 0,
    created_at TEXT, updated_at TEXT);
`);
const db = {
  prepare(sql) {
    const st = rawDb.prepare(sql);
    return { get: (...a) => st.get(...a), all: (...a) => st.all(...a),
      run: (...a) => st.run(...a) };
  },
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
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
seed("INSERT INTO cashiers VALUES (1,'kasir1','pw-kasir','Kasir Satu','',1)");
seed("INSERT INTO routers VALUES (1,'Router Voucher',1)");
seed(`INSERT INTO public_voucher_orders
  (id,router_id,profile_name,validity,price,buyer_phone,status,paid_at,
   fulfilled_at,voucher_code,voucher_password,voucher_comment,wa_sent,
   payment_gateway,payment_order_id,payment_link,payment_reference,
   qris_amount_unique,created_at,updated_at)
  VALUES (7,1,'7-Jam','7h',5000,'081299988877','fulfilled',
   '2026-12-24 09:00:00','2026-12-24 09:01:00','KODE-RAHASIA-7',
   'PASS-RAHASIA-7','komentar-rahasia',1,'QRIS','ORDER-RAHASIA',
   'https://pay.example/rahasia','REF-RAHASIA',5123,
   '2026-12-24 08:59:00','2026-12-24 09:01:00')`);
seed(`INSERT INTO acs_devices (id,serial_number,manufacturer,product_class,
   oui,ip_address,connection_request_url,connection_request_user,
   connection_request_pass,tags,params,last_inform,created_at,updated_at)
  VALUES ('001122-ONT-SN-KNOWN','SN-KNOWN','Fixture','ONT','001122',
   '192.168.4.20','http://192.168.4.20:58000/','cr-user','cr-pass',
   '["bootstrapped"]','{}','2026-12-24T09:00:00.000Z',
   '2026-12-24T09:00:00.000Z','2026-12-24T09:00:00.000Z')`);

// ---------- Settings + stub modul ----------
let currentSettings = {
  timezone: 'America/New_York', // sengaja digeser: jam tenang tetap WIB
  use_builtin_acs: true,
  admin_username: 'admin', admin_password: 'pw-admin',
  session_secret: 'fixture-secret-putaran23',
  company_header: 'GobesNet', whatsapp_enabled: false,
  wa_guard_quiet_disabled: false, telegram_guard_quiet_disabled: false,
  wa_guard_quiet_start: 21, wa_guard_quiet_end: 6,
};
const settingsStub = {
  getSetting: (k, d) => (k in currentSettings ? currentSettings[k] : d),
  getSettings: () => currentSettings,
  getSettingsWithCache: () => currentSettings,
  saveSettings: (obj) => { Object.assign(currentSettings, obj || {}); return true; },
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 15, saveBroadcastDelaySeconds: () => {},
  getNowLocal: () => '2026-12-24 10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  getNowLocalISO: () => '2026-12-24T10:00:00',
  formatDateLocal: (v) => String(v || ''),
  formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''),
  parseDateInTimezone: (v) => new Date(String(v).replace(' ', 'T')),
};
const axiosCalls = [];
let axiosHeadStatus = 200;
const axiosStub = {
  get: async (url, cfg) => {
    axiosCalls.push({ method: 'get', url, cfg });
    return { status: 200, data: { Answer: [{ data: '93.184.216.34', TTL: 60 }] } };
  },
  head: async (url, cfg) => {
    axiosCalls.push({ method: 'head', url, cfg });
    return { status: axiosHeadStatus };
  },
  post: async () => ({ status: 200, data: {} }),
  create: () => axiosStub,
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') return axiosStub;
  if (request === 'dotenv') return { config: () => {} };
  if (/config\/database$/.test(request) ||
      (request === './database' && /\/config\//.test(parent.filename))) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) return settingsStub;
  if (/services\/adminAiTools$/.test(request)) {
    return { adminToolDeclarations: [], executeAdminTool: async () => null,
      confirmPendingAdminTool: async () => null,
      extractConfirmationCode: () => null };
  }
  if (/services\/customerService$/.test(request)) {
    return {
      getAllCustomers: () => [], getAllPackages: () => [],
      findCustomerByAny: () => null, getCustomerById: () => null,
      strictPositiveId: (v) => (/^[1-9]\d*$/.test(String(v)) ? Number(v) : null),
      getCollectorCustomerWhere: () => ({ where: '1=1', params: [] }),
    };
  }
  if (/middleware\/rateLimiter$/.test(request)) {
    const mw = (req, res, next) => next();
    return { loginRateLimiter: mw, otpResendRateLimiter: mw,
      otpVerifyRateLimiter: mw, publicRateLimiter: mw,
      registerRateLimiter: mw };
  }
  if (/middleware\/attendanceUpload$/.test(request)) {
    const mw = (req, res, next) => next();
    return { uploadExists: () => false,
      uploadAttendance: { single: () => mw, array: () => mw, fields: () => mw },
      verifyAttendanceImageFile: () => {}, removeAttendanceFile: () => {},
      annotateAttendancePhotos: (v) => v };
  }
  if (/services\//.test(request) &&
      !/(backupService|acsServerService|telegramAiService)$/.test(request)) {
    return genericStub;
  }
  if (request === 'jimp') return { Jimp: class {} };
  if (request === 'qrcode') return { toDataURL: async () => '', toString: async () => '' };
  if (request === '@zxing/library') {
    return { BinaryBitmap: class {}, HybridBinarizer: class {},
      RGBLuminanceSource: class {}, MultiFormatReader: class {},
      BarcodeFormat: {}, DecodeHintType: {} };
  }
  return origLoad.apply(this, arguments);
};

(async () => {
  // ===== 1. Restore timezone + jam tenang kunci Jakarta =====
  const backupSvc = require('../services/backupService');
  const merged = backupSvc.mergeRestoredSettings(
    { timezone: 'Asia/Jakarta', footer_info: 'Lama' },
    { timezone: 'America/New_York', time_zone: 'UTC', tz: 'UTC',
      timezone_name: 'UTC', footer_info: 'Baru' });
  ok(merged.ok, 'restore23: merge sah');
  eq(merged.settings.timezone, 'Asia/Jakarta',
    'restore23: timezone aktif dipertahankan, tidak digeser backup');
  for (const k of ['timezone', 'time_zone', 'tz', 'timezone_name']) {
    ok(merged.droppedProtected.includes(k),
      'restore23: ' + k + ' dilaporkan droppedProtected');
    ok(k === 'timezone' || !(k in merged.settings),
      'restore23: varian ' + k + ' tidak masuk settings');
  }
  eq(merged.changed, ['footer_info'],
    'restore23: changed hanya field aman');
  const mergedEmpty = backupSvc.mergeRestoredSettings({},
    { timezone: 'America/New_York', footer_info: 'Baru' });
  eq(mergedEmpty.settings, { footer_info: 'Baru' },
    'restore23: settings aktif kosong, timezone backup tetap tidak masuk');

  const waGuard = require('../utils/waGuard');
  const telegramGuard = require('../utils/telegramGuard');
  // Setting timezone sengaja America/New_York di fixture.
  eq(currentSettings.timezone, 'America/New_York',
    'fixture: setting timezone memang digeser');
  eq(waGuard.isQuietHours(new Date('2026-12-24T14:00:00Z')), true,
    'jam tenang WA: 21.00 Jakarta tetap tenang walau timezone setting lain');
  eq(waGuard.isQuietHours(new Date('2026-12-24T05:00:00Z')), false,
    'jam tenang WA: 12.00 Jakarta tidak tenang');
  eq(waGuard.isQuietHours(new Date('2026-12-24T23:00:00Z')), false,
    'jam tenang WA: 06.00 Jakarta selesai');
  eq(telegramGuard.isQuietHours(new Date('2026-12-24T14:00:00Z')), true,
    'jam tenang Telegram: 21.00 Jakarta tetap tenang');
  eq(telegramGuard.isQuietHours(new Date('2026-12-24T05:00:00Z')), false,
    'jam tenang Telegram: 12.00 Jakarta tidak tenang');
  for (const f of ['utils/waGuard.js', 'utils/telegramGuard.js']) {
    ok(read(f).includes("timeZone: 'Asia/Jakarta'") &&
       !read(f).includes("setting('timezone'"),
      'statis: ' + f + ' jam tenang kunci Asia/Jakarta');
  }

  // ===== 2. Telegram /ping /dns admin + SSRF =====
  const telegramAi = require('../services/telegramAiService');
  const I = telegramAi._internals;
  for (const bad of ['127.0.0.1', '127.5.0.1', '10.0.0.5', '172.16.0.5',
    '172.31.255.1', '192.168.4.53', '169.254.169.254', '100.64.1.5',
    '0.0.0.0', '224.0.0.1', '2130706433', '0x7f000001', '0177.0.0.1',
    '127.1', 'localhost', 'x.localhost', 'router.local',
    'metadata.google.internal', 'host.internal',
    '[::1]', '[fe80::1]', '[fd00::5]', '[::ffff:127.0.0.1]',
    'https://user:pass@8.8.8.8/', 'http://8.8.8.8:3001/',
    'http://8.8.8.8:22/', 'ftp://8.8.8.8/', '', '  ', 'a b']) {
    eq(I.validatePingUrl(bad), null, 'ping ditolak: ' + JSON.stringify(bad));
  }
  for (const good of ['8.8.8.8', '1.1.1.1', 'google.com',
    'https://example.com/path', 'http://example.com:80/',
    'https://example.com:443/']) {
    ok(I.validatePingUrl(good), 'ping publik sah: ' + good);
  }
  axiosCalls.length = 0;
  const pingBad = await telegramAi.checkPing('192.168.4.53');
  ok(pingBad.includes('ditolak') && axiosCalls.length === 0,
    'checkPing host privat: ditolak tanpa koneksi keluar');
  axiosHeadStatus = 302;
  const pingRedirect = await telegramAi.checkPing('example.com');
  eq(axiosCalls.length, 1, 'checkPing publik: satu HEAD fixture');
  eq(axiosCalls[0].cfg.maxRedirects, 0,
    'checkPing: redirect tidak diikuti (maxRedirects 0)');
  ok(axiosCalls[0].cfg.httpAgent && axiosCalls[0].cfg.httpsAgent,
    'checkPing: agent lookup publik terpasang');
  ok(pingRedirect.includes('HTTP 302'),
    'checkPing: status redirect dilaporkan apa adanya');
  axiosHeadStatus = 200;

  // Lookup hasil resolve: rebinding ke privat ditolak di koneksi sama.
  const lookup = (host) => new Promise((resolve) => {
    I.publicOnlyLookup(host, {}, (err, address) =>
      resolve({ err: err && err.message, address }));
  });
  const origDnsLookup = dns.lookup;
  try {
    dns.lookup = (host, opts, cb) => cb(null, [{ address: '10.0.0.5', family: 4 }]);
    ok((await lookup('rebind.example.com')).err,
      'lookup rebinding ke 10.x ditolak');
    dns.lookup = (host, opts, cb) => cb(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 }]);
    ok((await lookup('campur.example.com')).err,
      'lookup campuran publik+metadata ditolak seluruhnya');
    dns.lookup = (host, opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);
    eq((await lookup('publik.example.com')).address, '93.184.216.34',
      'lookup publik sah diteruskan');
  } finally { dns.lookup = origDnsLookup; }
  ok((await lookup('127.0.0.1')).err, 'lookup literal loopback ditolak');
  eq((await lookup('8.8.8.8')).address, '8.8.8.8',
    'lookup literal publik sah');

  axiosCalls.length = 0;
  for (const [domain, type] of [['localhost', 'A'], ['192.168.1.1', 'A'],
    ['router.local', 'A'], ['a b.com', 'A'], ['user@example.com', 'A'],
    ['example.com', 'A&name=evil'], ['example.com', 'ANY'],
    ['', 'A']]) {
    const out = await telegramAi.checkDns(domain, type);
    ok(out.includes('ditolak') || out.includes('tidak dikenal'),
      'dns ditolak: ' + JSON.stringify([domain, type]));
  }
  eq(axiosCalls.length, 0, 'dns ditolak: tanpa panggilan DoH');
  const dnsOk = await telegramAi.checkDns('_dmarc.example.com', 'mx');
  eq(axiosCalls.length, 1, 'dns sah: satu panggilan DoH fixture');
  eq(axiosCalls[0].url,
    'https://cloudflare-dns.com/dns-query?name=' +
    encodeURIComponent('_dmarc.example.com') + '&type=' +
    encodeURIComponent('MX'),
    'dns sah: name + type ter-encode di URL DoH');
  eq(axiosCalls[0].cfg.maxRedirects, 0, 'dns: redirect tidak diikuti');
  ok(dnsOk.includes('93.184.216.34'), 'dns sah: jawaban tampil');

  const botSrc = read('services/telegramBot.js');
  ok(/onText\(\/\\\/dns[\s\S]{0,120}if \(!isAdmin\(msg\)\) return;/.test(botSrc),
    'statis: /dns wajib admin');
  ok(/onText\(\/\\\/ping[\s\S]{0,120}if \(!isAdmin\(msg\)\) return;/.test(botSrc),
    'statis: /ping wajib admin');

  // ===== 3. Kasir voucher orders tersamar + resend admin =====
  const moneyPolicy = require('../utils/moneyRolePolicy');
  const maskedRow = moneyPolicy.cashierVoucherOrderRow({
    id: 7, profile_name: '7-Jam', price: 5000, status: 'fulfilled',
    voucher_code: 'KODE', voucher_password: 'PASS',
    buyer_phone: '0812', payment_link: 'x', total_revenue: 9 });
  eq(Object.keys(maskedRow).sort(), ['id', 'price', 'profile_name', 'status'],
    'masking kasir: allowlist saja, kode/password/nomor dibuang');
  ok(!('total_revenue' in moneyPolicy.cashierVoucherOrderStats(
    { total_orders: 1, total_revenue: 5000 })),
    'masking kasir: stats tanpa total_revenue');

  const express = require('express');
  const adminPortal = require('../routes/adminPortal');
  const roleSession = require('../utils/roleSession');
  const app = express();
  app.set('views', path.join(root, 'views'));
  app.engine('ejs', (file, opts, cb) => cb(null, 'view'));
  app.set('view engine', 'ejs');
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    if (req.headers['x-test-role'] === 'cashier') {
      req.session = { isCashier: true, cashierId: 1,
        cashierName: 'Kasir Satu', cashierUsername: 'kasir1' };
      roleSession.stampSessionCredential(req.session, 'cashier', 1);
    } else {
      req.session = { isAdmin: true, adminUsername: 'admin' };
      roleSession.stampSessionCredential(req.session, 'admin', 'admin');
    }
    next();
  });
  app.use('/admin', adminPortal);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const callAdmin = async (method, urlPath, role) => {
    const res = await fetch(base + urlPath, {
      method, redirect: 'manual',
      headers: { 'x-test-role': role, accept: 'application/json' } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, text, json };
  };
  try {
    let r = await callAdmin('GET', '/admin/api/vouchers/orders', 'cashier');
    eq(r.status, 200, 'kasir orders: ringkasan tetap bisa dibuka');
    eq(r.json.rows.length, 1, 'kasir orders: satu baris ringkasan');
    for (const k of ['voucher_code', 'voucher_password', 'buyer_phone',
      'voucher_comment', 'payment_link', 'payment_order_id',
      'payment_reference', 'qris_amount_unique', 'wa_error']) {
      ok(!(k in r.json.rows[0]), 'kasir orders: tanpa field ' + k);
    }
    ok(!('total_revenue' in r.json.stats),
      'kasir orders: stats tanpa total_revenue');
    for (const secret of ['KODE-RAHASIA-7', 'PASS-RAHASIA-7',
      '081299988877', 'ORDER-RAHASIA', 'REF-RAHASIA']) {
      ok(!r.text.includes(secret),
        'kasir orders: badan respons tanpa ' + secret);
    }
    eq([r.json.rows[0].profile_name, r.json.rows[0].status,
      r.json.stats.total_orders], ['7-Jam', 'fulfilled', 1],
      'kasir orders: ringkasan paket/status/jumlah tetap ada');
    r = await callAdmin('GET',
      '/admin/api/vouchers/orders?q=KODE-RAHASIA-7', 'cashier');
    eq(r.json.rows.length, 0,
      'kasir orders: pencarian kode bukan oracle (0 baris)');
    r = await callAdmin('GET',
      '/admin/api/vouchers/orders?q=081299988877', 'cashier');
    eq(r.json.rows.length, 0,
      'kasir orders: pencarian nomor pembeli bukan oracle');
    r = await callAdmin('GET',
      '/admin/api/vouchers/orders?q=7-Jam', 'cashier');
    eq(r.json.rows.length, 1, 'kasir orders: pencarian paket tetap jalan');

    r = await callAdmin('GET', '/admin/api/vouchers/orders', 'admin');
    eq(r.status, 200, 'admin orders: tetap dibuka');
    eq([r.json.rows[0].voucher_code, r.json.rows[0].voucher_password,
      r.json.rows[0].buyer_phone, r.json.stats.total_revenue],
      ['KODE-RAHASIA-7', 'PASS-RAHASIA-7', '081299988877', 5000],
      'admin orders: kode/password/nomor/omzet tetap penuh');

    r = await callAdmin('POST', '/admin/api/vouchers/orders/7/resend-wa',
      'cashier');
    eq(r.status, 403, 'kasir resend WA: ditolak 403');
    ok(!r.text.includes('KODE-RAHASIA-7'),
      'kasir resend WA: respons tanpa kode voucher');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const adminSrc = read('routes/adminPortal.js');
  ok(adminSrc.includes('cashierVoucherOrderRow') &&
     adminSrc.includes('cashierVoucherOrderStats') &&
     /resend-wa[\s\S]{0,400}isCashierOnlySession/.test(adminSrc),
    'statis: route orders masking kasir + resend admin saja');
  ok(read('views/admin/vouchers_orders.ejs')
      .includes("'total_revenue' in json.stats"),
    'statis: tampilan omzet kasir Rp -- bukan Rp0 palsu');

  // ===== 4. ACS Inform palsu perangkat dikenal =====
  const acsSvc = require('../services/acsServerService');
  const AI = acsSvc._internals;
  AI._resetInformTrustForTest();
  AI._resetAcsRateLimitForTest();
  const knownRow = { ip_address: '192.168.4.20',
    connection_request_url: 'http://192.168.4.20:58000/' };
  eq(AI.decideInformTrust('dev', '192.168.4.20', knownRow).trusted, true,
    'acs trust: IP sama dengan Inform terakhir sah');
  eq(AI.decideInformTrust('dev', '10.9.9.9', knownRow),
    { trusted: false, reason: 'ip-beda', peer: '10.9.9.9' },
    'acs trust: IP beda tanpa CR tidak dipercaya');
  eq(AI.decideInformTrust('dev', '10.9.9.9',
    { ip_address: '', connection_request_url: '' }).reason,
    'tanpa-jangkar-ip', 'acs trust: tanpa jangkar IP gagal tertutup');
  AI.markConnectionRequestSession('dev', 1000000);
  eq(AI.decideInformTrust('dev', '100.64.1.9', knownRow, 1001000).reason,
    'connection-request', 'acs trust: sesi CR sah walau IP/NAT berubah');
  eq(AI.decideInformTrust('dev', '100.64.1.9', knownRow,
    1000000 + AI.CR_SESSION_WINDOW_MS + 1).trusted, false,
    'acs trust: jendela CR kedaluwarsa tidak dipercaya');
  AI._resetInformTrustForTest();

  const secretTask = seed(
    `INSERT INTO acs_tasks (device_id,name,payload,status,created_at,updated_at)
     VALUES ('001122-ONT-SN-KNOWN','setParameterValues',?,'pending',?,?)`,
    JSON.stringify({ parameterValues: [[
      'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase',
      'RAHASIA-WIFI-23']] }),
    new Date().toISOString(), new Date().toISOString());
  const secretTaskId = Number(secretTask.lastInsertRowid);
  const resetTask = () => seed(
    "UPDATE acs_tasks SET status='pending' WHERE id=?", secretTaskId);
  const taskStatus = () => db.prepare(
    'SELECT status FROM acs_tasks WHERE id=?').get(secretTaskId).status;
  const informXml = (crUrl) => `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"
 xmlns:cwmp="urn:dslforum-org:cwmp-1-0">
 <soap:Header><cwmp:ID>1</cwmp:ID></soap:Header>
 <soap:Body><cwmp:Inform>
  <DeviceId><Manufacturer>Fixture</Manufacturer><OUI>001122</OUI>
  <ProductClass>ONT</ProductClass><SerialNumber>SN-KNOWN</SerialNumber></DeviceId>
  <ParameterList>
   <ParameterValueStruct><Name>InternetGatewayDevice.ManagementServer.ConnectionRequestURL</Name>
   <Value>${crUrl}</Value></ParameterValueStruct>
  </ParameterList>
 </cwmp:Inform></soap:Body></soap:Envelope>`;
  const acsPost = async (body, peerIp, cookie) => {
    const out = { status: 0, text: '', headers: {} };
    const req = { body, headers: cookie ? { cookie } : {},
      socket: { remoteAddress: peerIp } };
    const res = {
      status(code) { out.status = code; return this; },
      set(k, v) { out.headers[String(k).toLowerCase()] = v; return this; },
      setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; },
      send(text) { out.text = String(text || ''); return this; },
    };
    await acsSvc.handleCwmpRequest(req, res);
    out.cookie = String(out.headers['set-cookie'] || '').split(';')[0];
    return out;
  };

  // Penyerang meniru serial perangkat dikenal dari IP lain.
  resetTask();
  let r = await acsPost(informXml('http://10.9.9.9:58000/'), '10.9.9.9');
  eq(r.status, 200, 'acs: Inform palsu tetap dijawab InformResponse');
  const attackerCookie = r.cookie;
  r = await acsPost('', '10.9.9.9', attackerCookie);
  eq(r.status, 204, 'acs: task sensitif ditahan dari IP beda (204)');
  ok(!r.text.includes('RAHASIA-WIFI-23'),
    'acs: rahasia WiFi tidak diserahkan ke Inform palsu');
  eq(taskStatus(), 'pending', 'acs: task sensitif tetap pending');
  const devAfterAttack = db.prepare(
    "SELECT ip_address, connection_request_url FROM acs_devices WHERE id='001122-ONT-SN-KNOWN'").get();
  eq([devAfterAttack.ip_address, devAfterAttack.connection_request_url],
    ['192.168.4.20', 'http://192.168.4.20:58000/'],
    'acs: IP/CR tersimpan tidak ditimpa Inform palsu');

  // Modem sah IP sama: tidak putus.
  resetTask();
  r = await acsPost(informXml('http://192.168.4.20:58000/'), '192.168.4.20');
  const legitCookie = r.cookie;
  r = await acsPost('', '192.168.4.20', legitCookie);
  ok(r.status === 200 && r.text.includes('RAHASIA-WIFI-23'),
    'acs: modem sah IP sama tetap menerima task sensitif');

  // Cookie sesi sah dipakai dari IP lain: sensitif ditahan.
  resetTask();
  r = await acsPost(informXml('http://192.168.4.20:58000/'), '192.168.4.20');
  r = await acsPost('', '10.9.9.9', r.cookie);
  // Task baca/bootstrap boleh jalan; yang wajib ditahan adalah
  // task sensitif berisi rahasia WiFi.
  ok(!r.text.includes('RAHASIA-WIFI-23'),
    'acs: cookie sesi dari IP lain, rahasia tidak bocor');
  eq(taskStatus(), 'pending', 'acs: task tetap pending sesudah cookie IP lain');

  // NAT berubah wajar lewat sesi connection-request.
  resetTask();
  AI.markConnectionRequestSession('001122-ONT-SN-KNOWN');
  r = await acsPost(informXml('http://100.64.1.9:58000/'), '100.64.1.9');
  r = await acsPost('', '100.64.1.9', r.cookie);
  ok(r.status === 200 && r.text.includes('RAHASIA-WIFI-23'),
    'acs: IP/NAT berubah lewat sesi CR tetap menerima task');
  // IP baru kini jangkar: Inform berikutnya tanpa CR tetap sah.
  resetTask();
  r = await acsPost(informXml('http://100.64.1.9:58000/'), '100.64.1.9');
  r = await acsPost('', '100.64.1.9', r.cookie);
  ok(r.status === 200 && r.text.includes('RAHASIA-WIFI-23'),
    'acs: IP baru hasil sesi CR menjadi jangkar berikutnya');

  // ===== 5. CSV audit settings anti-formula =====
  const settingsAudit = require('../config/settingsAudit');
  const csvCell = settingsAudit.csvCell;
  eq(csvCell('=2+5'), '"\'=2+5"', 'csv audit: formula = dinetralkan');
  eq(csvCell('+SUM(A1:A2)'), '"\'+SUM(A1:A2)"', 'csv audit: formula + dinetralkan');
  eq(csvCell('-2+5'), '"\'-2+5"', 'csv audit: formula - dinetralkan');
  eq(csvCell('@SUM(A1)'), '"\'@SUM(A1)"', 'csv audit: formula @ dinetralkan');
  eq(csvCell('  =cmd'), '"\'  =cmd"', 'csv audit: spasi awal + formula dinetralkan');
  eq(csvCell('\t=cmd'), '"\'\t=cmd"', 'csv audit: tab awal + formula dinetralkan');
  eq(csvCell('-5000'), '"-5000"', 'csv audit: angka negatif murni tetap angka');
  eq(csvCell(5000), '"5000"', 'csv audit: angka tetap angka');
  eq(csvCell('a,"b"\nc'), '"a,""b""\nc"',
    'csv audit: koma/kutip/newline ter-escape dalam satu sel');
  eq(csvCell(null), '""', 'csv audit: null jadi sel kosong');
  // Sama persis csvCell ekspor adminPortal.
  for (const v of ['=x', '+x', '-x', '@x', '  =x', '-12.5', 'biasa',
    'a,b', 'a"b', '', null, 0, -3]) {
    eq(csvCell(v), adminPortal._csvCell(v),
      'csv audit sama ekspor lain: ' + JSON.stringify(v));
  }
  ok(read('config/settingsAudit.js')
      .includes('row.map(csvCell).join'),
    'statis: exportAuditLog CSV memakai csvCell, bukan join mentah');

  console.log(`\nLULUS audit putaran 23 uang: ${n} pemeriksaan`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
