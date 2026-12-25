'use strict';
/** Audit putaran 22 kelompok UANG/KEAMANAN:
 * 1) Login portal pelanggan: enumerasi ID numerik mentah ditutup.
 *    Login hanya nomor WhatsApp / tag / username PPPoE persis
 *    seperti cek tagihan publik (publicLogin); MAC dan perangkat
 *    ACS tanpa pelanggan tidak menjadi sesi. OTP aktif: respons
 *    generik tidak membedakan ada/tidak (umpan), OTP hanya ke
 *    nomor sah dengan jeda 60 detik + maks 5/jam/nomor, kode
 *    sekali pakai dan percobaan salah dihitung lintas sesi.
 *    Pemanggil findCustomerByAny lama (teraute­ntikasi) tetap bisa
 *    ID numerik/MAC. Desain sesi/PIN pelanggan tidak diubah.
 * 2) Restore settings: attendance_radius + keamanan absensi dan
 *    telegram/wa guard quiet (+ pola sekelas anti-spam) tidak
 *    diambil dari file backup; radius absensi server dibatasi
 *    rentang UI 10-1000 meter, di luar itu gagal tertutup.
 * Lokal saja: DB in-memory, pengirim OTP fixture, tanpa
 * jaringan/WA/pembayaran/build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');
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
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
    billing_type TEXT, duration_days INTEGER, promo_cycles INTEGER,
    prorate_first_invoice INTEGER, speed_down INTEGER, speed_up INTEGER,
    router_id INTEGER, is_active INTEGER DEFAULT 1);
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    pppoe_username TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    mac_address TEXT DEFAULT '', status TEXT DEFAULT 'active',
    balance INTEGER DEFAULT 0, package_id INTEGER, router_id INTEGER,
    olt_id INTEGER, odp_id INTEGER);
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
`);
const db = {
  prepare(sql) {
    const st = rawDb.prepare(sql);
    return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => st.run(...a) };
  },
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  getAppSetting: (k, d) => d,
  saveAppSetting: () => {},
};
const seed = (sql, ...a) => rawDb.prepare(sql).run(...a);
seed("INSERT INTO packages (id,name,price,is_active) VALUES (1,'Paket Uji',50000,1)");
const cust = (id, name, phone, pppoe, tag, mac, status) =>
  seed('INSERT INTO customers (id,name,phone,pppoe_username,genieacs_tag,mac_address,status,package_id) VALUES (?,?,?,?,?,?,?,1)',
    id, name, phone, pppoe, tag, mac, status || 'active');
cust(1, 'Satu', '081200000001', 'cust-satu', 'TAG-SATU-01', 'AA:BB:CC:DD:EE:01');
cust(2, 'Dua Isolir', '081200000002', 'cust-dua', 'TAG-DUA-02', '', 'suspended');
cust(3, 'Tiga Numerik', '081299988877', '123456', '654321', '');
cust(6, 'Enam', '0813111222333', 'cust-enam', 'TAG-ENAM-06', '');
cust(7, 'Tujuh', '0857111222333', 'cust-tujuh', 'TAG-TUJUH-07', '');
cust(8, 'Delapan', '081400000008', 'cust-delapan', 'TAG-DUP', '');
cust(9, 'Sembilan', '081400000009', 'tag-dup', 'TAG-SEMBILAN-09', '');

// ---------- Settings + stub modul ----------
let currentSettings = {
  company_header: 'GobesNet', company_phone: '081200000099',
  login_otp_enabled: false, whatsapp_enabled: false,
  office_lat: '-7.100000', office_lng: '109.200000',
  attendance_geofencing: 'true', attendance_radius: '100',
};
const settingsStub = {
  getSetting: (k, d) => (k in currentSettings ? currentSettings[k] : d),
  getSettings: () => currentSettings,
  getSettingsWithCache: () => currentSettings,
  saveSettings: (obj) => { Object.assign(currentSettings, obj || {}); return true; },
  getNowLocal: () => '2026-12-24 10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  getNowLocalISO: () => '2026-12-24T10:00:00',
  formatDateLocal: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''),
  parseDateInTimezone: (v) => new Date(v),
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
let deviceCalls = 0;
const deviceStub = {
  resolveDeviceToken: async () => { deviceCalls++; return null; },
  findDeviceWithTagVariants: async () => { deviceCalls++; return null; },
  findDeviceByTag: async () => null, findDeviceByPppoe: async () => null,
  getCustomerDeviceData: async () => null, fallbackCustomer: () => null,
  updateSSID: async () => null, updatePassword: async () => null,
  requestReboot: async () => null, updateCustomerTag: async () => null,
};
const paymentStub = {
  resolvePublicTokenSecret: () => 'fixture-secret',
  signPublicToken: (payload) => Buffer.from(JSON.stringify(payload)).toString('base64url'),
  verifyPublicToken: (token) => {
    try { return JSON.parse(Buffer.from(String(token), 'base64url').toString()); }
    catch (_) { return null; }
  },
  getTripayChannels: async () => [],
};
const REAL_SERVICES = /(customerService|backupService|attendanceService)$/;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'axios') return { get: async () => ({ data: {} }), post: async () => ({ data: {} }) };
  if (request === 'dotenv') return { config: () => {} };
  if (/config\/database$/.test(request)) return db;
  if (/config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/config\/settingsManager$/.test(request)) return settingsStub;
  if (/middleware\/rateLimiter$/.test(request)) {
    const mw = (req, res, next) => next();
    return { loginRateLimiter: mw, otpResendRateLimiter: mw,
      otpVerifyRateLimiter: mw, publicRateLimiter: mw, registerRateLimiter: mw };
  }
  if (/services\/customerDeviceService$/.test(request)) return deviceStub;
  if (/services\/paymentService$/.test(request)) return paymentStub;
  if (/services\//.test(request) && !REAL_SERVICES.test(request)) return genericStub;
  if (request === 'jimp') return { Jimp: class {} };
  if (request === 'qrcode') return { toDataURL: async () => '', toString: async () => '' };
  if (request === '@zxing/library') {
    return { BinaryBitmap: class {}, HybridBinarizer: class {},
      RGBLuminanceSource: class {}, MultiFormatReader: class {},
      BarcodeFormat: {}, DecodeHintType: {} };
  }
  return origLoad.apply(this, arguments);
};

const customerSvc = require('../services/customerService');
const backupSvc = require('../services/backupService');
const attendanceSvc = require('../services/attendanceService');
const customerPortal = require('../routes/customerPortal');

(async () => {
  // ===== 1a. findCustomerByAny: pemanggil lama tidak rusak =====
  eq(customerSvc.findCustomerByAny('1')?.id, 1,
    'lama: ID numerik tetap untuk pemanggil terautentikasi');
  eq(customerSvc.findCustomerByAny('AA:BB:CC:DD:EE:01')?.id, 1,
    'lama: MAC tetap untuk pemanggil terautentikasi');
  eq(customerSvc.findCustomerByAny('TAG-SATU-01')?.id, 1, 'lama: tag persis');
  eq(customerSvc.findCustomerByAny('081200000001')?.id, 1, 'lama: nomor persis');
  eq(customerSvc.findCustomerByAny('1', { allowNumericId: false }), null,
    'opsi allowNumericId=false menutup ID saja');
  eq(customerSvc.findCustomerByAny('TAG-SATU-01', { allowNumericId: false })?.id, 1,
    'opsi allowNumericId=false tag tetap jalan');
  eq(customerSvc.findCustomerByAny('AA:BB:CC:DD:EE:01', { allowMac: false }), null,
    'opsi allowMac=false menutup MAC saja');

  // ===== 1b. publicLogin: hanya WA/tag/PPPoE seperti cek tagihan =====
  const pub = (v) => customerSvc.findCustomerByAny(v, { publicLogin: true });
  for (const bad of ['1', '2', '3', '42', '123456', '654321', '1234567', '12345678',
    '00000001', 'AA:BB:CC:DD:EE:01', 'AABBCC-DD-EE-01', 'ab', 'TAG SATU',
    'tidak-ada', '081299999999', '200000099', '', '   ', null, undefined]) {
    eq(pub(bad), null, 'publicLogin ditolak: ' + JSON.stringify(bad));
  }
  eq(pub('081200000001')?.id, 1, 'publicLogin: nomor WA penuh 08..');
  eq(pub('+6281200000001')?.id, 1, 'publicLogin: nomor WA +62..');
  eq(pub('6281200000001')?.id, 1, 'publicLogin: nomor WA 62..');
  eq(pub('81200000001')?.id, 1, 'publicLogin: nomor WA 8..');
  eq(pub('200000001')?.id, 1, 'publicLogin: potongan 9 digit tunggal seperti cek tagihan');
  eq(pub('0812-0000-0001')?.id, 1, 'publicLogin: nomor berstrip');
  eq(pub('tag-satu-01')?.id, 1, 'publicLogin: tag persis tanpa peduli huruf');
  eq(pub('CUST-SATU')?.id, 1, 'publicLogin: PPPoE persis tanpa peduli huruf');
  eq(pub('111222333'), null, 'publicLogin: potongan nomor ambigu (2 pelanggan) ditolak');
  eq(pub('TAG-DUP'), null, 'publicLogin: tag/PPPoE ambigu (2 pelanggan) ditolak');

  // ===== HTTP harness =====
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(root, 'views'));
  app.locals.t = (k, f) => f || k;
  app.locals.lang = 'id';
  const sessions = new Map();
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => {
    const sid = String(req.headers['x-test-session'] || 'default');
    if (!sessions.has(sid)) {
      const sess = {};
      Object.defineProperty(sess, 'regenerate', {
        enumerable: false, value: (cb) => cb && cb(),
      });
      sessions.set(sid, sess);
    }
    req.session = sessions.get(sid);
    next();
  });
  app.use('/customer', customerPortal);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const reqHttp = (method, urlPath, sid, body) => new Promise((resolve, reject) => {
    const data = body ? new URLSearchParams(body).toString() : '';
    const r = http.request({
      host: '127.0.0.1', port, path: urlPath, method,
      headers: {
        'x-test-session': sid,
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': Buffer.byteLength(data),
      },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    r.end(data);
  });
  const GENERIC = 'belum dapat diverifikasi';
  try {
    // ===== 1c. OTP mati: ID numerik tidak jadi sesi, generik =====
    currentSettings = { ...currentSettings, login_otp_enabled: false, whatsapp_enabled: false };
    const failBodies = [];
    for (const [sid, input] of [['f1', '1'], ['f2', '999999'], ['f3', 'tidak-ada'],
      ['f4', '081299999999'], ['f5', 'AA:BB:CC:DD:EE:01'], ['f6', '123456']]) {
      deviceCalls = 0;
      const r = await reqHttp('POST', '/customer/login', sid, { phone: input });
      eq(r.status, 200, 'OTP mati ditolak generik (status): ' + input);
      ok(r.body.includes(GENERIC), 'OTP mati pesan generik: ' + input);
      ok(!sessions.get(sid).phone, 'OTP mati tanpa sesi: ' + input);
      eq(deviceCalls, 0, 'OTP mati input tak sah tidak dicari ke ACS: ' + input);
      failBodies.push(r.body);
    }
    ok(failBodies.every((b) => b === failBodies[0]),
      'OTP mati: badan respons ID ada/tidak/tag/nomor/MAC identik');
    for (const [sid, input, wantPhone, wantLoc] of [
      ['ok1', '081200000001', '081200000001', '/customer/dashboard'],
      ['ok2', 'TAG-SATU-01', '081200000001', '/customer/dashboard'],
      ['ok3', 'cust-satu', '081200000001', '/customer/dashboard'],
      ['ok4', '200000001', '081200000001', '/customer/dashboard'],
      ['ok5', '081200000002', '081200000002', '/isolated'],
    ]) {
      const r = await reqHttp('POST', '/customer/login', sid, { phone: input });
      eq(r.status, 302, 'OTP mati login sah redirect: ' + input);
      eq(r.headers.location, wantLoc, 'OTP mati tujuan sah: ' + input);
      eq(sessions.get(sid).phone, wantPhone, 'OTP mati sesi nomor pelanggan: ' + input);
    }

    // ===== 1d. OTP aktif: generik + anti-spam + sekali pakai =====
    currentSettings = { ...currentSettings, login_otp_enabled: true, whatsapp_enabled: true };
    const sent = [];
    customerPortal.__resetLoginOtpGuardForTest();
    customerPortal.__setLoginOtpSenderForTest(async (phone, otp) => { sent.push({ phone, otp }); });
    for (const [sid, input] of [['d1', '1'], ['d2', 'tidak-ada'], ['d3', '081299999999']]) {
      const r = await reqHttp('POST', '/customer/login', sid, { phone: input });
      eq(r.status, 302, 'OTP aktif umpan redirect sama: ' + input);
      eq(r.headers.location, '/customer/login-otp', 'OTP aktif umpan tujuan sama: ' + input);
      eq(sessions.get(sid).pending_login.decoy, true, 'OTP aktif umpan ditandai: ' + input);
      ok(!sessions.get(sid).phone, 'OTP aktif umpan tanpa sesi: ' + input);
    }
    eq(sent.length, 0, 'OTP aktif: ID/tidak ditemukan tidak mengirim WA');
    const rReal = await reqHttp('POST', '/customer/login', 'r1', { phone: 'TAG-SATU-01' });
    eq(rReal.headers.location, '/customer/login-otp', 'OTP aktif asli tujuan sama dengan umpan');
    eq(sent.length, 1, 'OTP aktif: satu WA ke pelanggan sah');
    eq(sent[0].phone, '081200000001', 'OTP aktif: WA ke nomor terdaftar');
    eq(sessions.get('r1').pending_login.decoy, false, 'OTP aktif asli bukan umpan');
    const realOtp = sent[0].otp;
    // Halaman OTP asli vs umpan: generik, nomor terdaftar tidak bocor.
    const pageReal = await reqHttp('GET', '/customer/login-otp', 'r1');
    const pageDecoy = await reqHttp('GET', '/customer/login-otp', 'd1');
    for (const [label, page] of [['asli', pageReal], ['umpan', pageDecoy]]) {
      ok(page.body.includes('Jika data terdaftar'), 'halaman OTP generik: ' + label);
      ok(page.body.includes('nomor WhatsApp terdaftar'), 'halaman OTP samaran generik: ' + label);
      ok(!page.body.includes('081200000001') && !page.body.includes('0812••••001'),
        'halaman OTP tidak membocorkan nomor terdaftar: ' + label);
    }
    // Spam: sesi berganti-ganti tetap satu kiriman selama jeda.
    for (let i = 0; i < 10; i++) {
      const r = await reqHttp('POST', '/customer/login', 'spam' + i, { phone: '081200000001' });
      eq(r.headers.location, '/customer/login-otp', 'spam OTP respons generik #' + i);
    }
    eq(sent.length, 1, 'spam OTP: jeda per nomor menahan kiriman berulang');
    eq(sessions.get('spam0').pending_login.otp, realOtp,
      'spam OTP: sesi berikut memakai kode yang sudah terkirim');
    // Umpan tidak sah walau tebakan sama dengan kode umpannya.
    const decoyOtp = sessions.get('d1').pending_login.otp;
    const rDecoyVerify = await reqHttp('POST', '/customer/login-otp', 'd1', { otp: decoyOtp });
    ok(rDecoyVerify.status !== 302 && !sessions.get('d1').phone,
      'OTP umpan tidak pernah sah diverifikasi');
    // Kirim ulang umpan: generik, tanpa WA.
    sessions.get('d2').pending_login.lastSentAt = Date.now() - 61000;
    const rResendDecoy = await reqHttp('POST', '/customer/login-otp/resend', 'd2', {});
    ok(rResendDecoy.body.includes('Jika data terdaftar, kode OTP baru dikirim'),
      'kirim ulang umpan generik');
    eq(sent.length, 1, 'kirim ulang umpan tidak mengirim WA');
    // Kirim ulang asli dalam jeda penjaga: generik, tanpa WA baru,
    // kode lama tetap berlaku.
    sessions.get('r1').pending_login.lastSentAt = Date.now() - 61000;
    const rResendReal = await reqHttp('POST', '/customer/login-otp/resend', 'r1', {});
    ok(rResendReal.body.includes('Jika data terdaftar, kode OTP baru dikirim'),
      'kirim ulang asli generik sama dengan umpan');
    eq(sent.length, 1, 'kirim ulang asli dalam jeda tidak spam WA');
    eq(sessions.get('r1').pending_login.otp, realOtp, 'kode lama tetap berlaku selama jeda');
    // Verifikasi asli berhasil sekali; salinan kode di sesi lain hangus.
    const rVerify = await reqHttp('POST', '/customer/login-otp', 'r1', { otp: realOtp });
    eq(rVerify.headers.location, '/customer/dashboard', 'OTP asli terverifikasi ke dashboard');
    eq(sessions.get('r1').phone, '081200000001', 'OTP asli sesi nomor pelanggan');
    const rReuse = await reqHttp('POST', '/customer/login-otp', 'spam0', { otp: realOtp });
    ok(rReuse.headers.location !== '/customer/dashboard' && !sessions.get('spam0').phone,
      'OTP sekali pakai: salinan kode sesi lain ditolak');

    // Percobaan salah lintas sesi menghanguskan kode.
    customerPortal.__resetLoginOtpGuardForTest();
    sent.length = 0;
    await reqHttp('POST', '/customer/login', 'a0', { phone: '081200000001' });
    eq(sent.length, 1, 'percobaan: OTP baru terkirim sesudah reset penjaga');
    const otp2 = sent[0].otp;
    const wrong = otp2 === '0000' ? '1111' : '0000';
    for (let i = 0; i < 5; i++) {
      await reqHttp('POST', '/customer/login', 'a' + i, { phone: '081200000001' });
      await reqHttp('POST', '/customer/login-otp', 'a' + i, { otp: wrong });
    }
    eq(sent.length, 1, 'percobaan salah lintas sesi tanpa kiriman tambahan');
    await reqHttp('POST', '/customer/login', 'a9', { phone: '081200000001' });
    const rLocked = await reqHttp('POST', '/customer/login-otp', 'a9', { otp: otp2 });
    ok(rLocked.headers.location !== '/customer/dashboard' && !sessions.get('a9').phone,
      '5x salah lintas sesi menghanguskan kode asli');

    // Batas 5 kiriman/jam/nomor.
    customerPortal.__resetLoginOtpGuardForTest();
    sent.length = 0;
    await reqHttp('POST', '/customer/login', 'h0', { phone: '081200000001' });
    const guardRec = [...customerPortal.__loginOtpGuardForTest.values()][0];
    guardRec.sentTimes = [1, 2, 3, 4, 5].map((i) => Date.now() - i * 1000);
    guardRec.lastSentAt = Date.now() - 61000;
    guardRec.otp = null; guardRec.expiry = 0;
    const rHour = await reqHttp('POST', '/customer/login', 'h1', { phone: '081200000001' });
    eq(rHour.headers.location, '/customer/login-otp', 'batas jam respons generik');
    eq(sessions.get('h1').pending_login.decoy, true, 'batas jam menjadi umpan');
    eq(sent.length, 1, 'batas 5/jam menahan kiriman berikutnya');

    // Gagal kirim WA: generik, jeda tetap dicatat.
    customerPortal.__resetLoginOtpGuardForTest();
    let attempts = 0;
    customerPortal.__setLoginOtpSenderForTest(async () => { attempts++; throw new Error('WA mati fixture'); });
    const rFail = await reqHttp('POST', '/customer/login', 'g1', { phone: '081200000001' });
    eq(rFail.headers.location, '/customer/login-otp', 'gagal kirim OTP respons generik');
    eq(sessions.get('g1').pending_login.decoy, true, 'gagal kirim OTP menjadi umpan');
    await reqHttp('POST', '/customer/login', 'g2', { phone: '081200000001' });
    eq(attempts, 1, 'gagal kirim OTP tidak dihantam ulang dalam jeda');

    // WA mati global: pesan sama untuk ada/tidak.
    currentSettings = { ...currentSettings, whatsapp_enabled: false };
    for (const [sid, input] of [['w1', '081200000001'], ['w2', '1'], ['w3', 'tidak-ada']]) {
      const r = await reqHttp('POST', '/customer/login', sid, { phone: input });
      eq(r.status, 200, 'WA mati status sama: ' + input);
      ok(r.body.includes('OTP WhatsApp sedang tidak tersedia'), 'WA mati pesan sama: ' + input);
    }
    customerPortal.__setLoginOtpSenderForTest(null);
    customerPortal.__resetLoginOtpGuardForTest();
  } finally {
    server.close();
  }

  // ===== 2a. Restore: radius absensi + guard quiet tertahan =====
  const current = {
    attendance_radius: '100', attendance_geofencing: 'true',
    office_lat: '-7.1', office_lng: '109.2',
    telegram_guard_quiet_disabled: false, wa_guard_quiet_disabled: false,
    wa_guard_quiet_start: 21, wa_guard_quiet_end: 6,
    wa_guard_paused: true, wa_guard_min_gap_ms: 4000,
    whatsapp_broadcast_delay: 15,
    footer_info: 'Footer lama', portal_banner_text: 'Banner lama',
    whatsapp_enabled: false,
  };
  const hostile = {
    attendance_radius: '100000', attendance_geofencing: 'false',
    attendance_geofence_radius_m: 100000, attendance_gps_required: false,
    attendance_selfie_verification_enabled: false,
    attendance_location_strict: false, office_lat: '0', office_lng: '0',
    telegram_guard_quiet_disabled: true, wa_guard_quiet_disabled: true,
    whatsapp_guard_quiet_disabled: true, notification_quiet_disabled: true,
    telegram_quiet_hours_disabled: true,
    wa_guard_quiet_start: 0, wa_guard_quiet_end: 0,
    wa_guard_paused: false, wa_guard_min_gap_ms: 0,
    wa_anti_spam_enabled: false, whatsapp_broadcast_delay: 0,
    telegram_send_rate_limit: 0, wa_send_daily_limit: 999999,
    footer_info: 'Footer baru', portal_banner_text: 'Banner baru',
    whatsapp_enabled: true,
  };
  const merged = backupSvc.mergeRestoredSettings(current, hostile);
  ok(merged.ok, 'restore22: merge sah');
  for (const k of Object.keys(current)) {
    // whatsapp_enabled kini protected juga (audit putaran 24).
    if (['footer_info', 'portal_banner_text'].includes(k)) continue;
    eq(merged.settings[k], current[k], 'restore22: nilai aktif dipertahankan ' + k);
  }
  for (const k of ['attendance_geofence_radius_m', 'attendance_gps_required',
    'attendance_selfie_verification_enabled', 'attendance_location_strict',
    'whatsapp_guard_quiet_disabled', 'notification_quiet_disabled',
    'telegram_quiet_hours_disabled', 'wa_anti_spam_enabled',
    'telegram_send_rate_limit', 'wa_send_daily_limit']) {
    ok(!(k in merged.settings), 'restore22: varian sekelas tanpa nilai aktif dibuang ' + k);
  }
  const protectedKeys = Object.keys(hostile).filter((k) =>
    !['footer_info', 'portal_banner_text'].includes(k));
  ok(protectedKeys.every((k) => merged.droppedProtected.includes(k)),
    'restore22: radius/guard quiet/sekelas dilaporkan droppedProtected');
  eq([...merged.changed].sort(), ['footer_info', 'portal_banner_text'],
    'restore22: changed hanya field aman yang berubah');
  const mergedEmpty = backupSvc.mergeRestoredSettings({}, {
    attendance_radius: '100000', telegram_guard_quiet_disabled: true,
    wa_guard_quiet_disabled: true, footer_info: 'Baru',
  });
  eq(mergedEmpty.settings, { footer_info: 'Baru' },
    'restore22: settings aktif kosong, radius/guard tetap tidak masuk');

  // ===== 2b. Radius absensi server 10-1000 =====
  eq(attendanceSvc.parseAttendanceRadius('9'), null, 'radius 9 ditolak');
  eq(attendanceSvc.parseAttendanceRadius('10'), 10, 'radius 10 sah');
  eq(attendanceSvc.parseAttendanceRadius('100'), 100, 'radius 100 sah');
  eq(attendanceSvc.parseAttendanceRadius(1000), 1000, 'radius 1000 sah');
  eq(attendanceSvc.parseAttendanceRadius('1001'), null, 'radius 1001 ditolak');
  eq(attendanceSvc.parseAttendanceRadius('100000'), null, 'radius 100000 ditolak');
  eq(attendanceSvc.parseAttendanceRadius('0'), null, 'radius 0 ditolak');
  eq(attendanceSvc.parseAttendanceRadius('-5'), null, 'radius negatif ditolak');
  eq(attendanceSvc.parseAttendanceRadius('abc'), null, 'radius bukan angka ditolak');
  eq(attendanceSvc.parseAttendanceRadius(''), null, 'radius kosong ditolak');
  currentSettings = { ...currentSettings, attendance_geofencing: 'true',
    office_lat: '-7.100000', office_lng: '109.200000', attendance_radius: '100' };
  ok(attendanceSvc.validateLocation('-7.100000', '109.200000').valid,
    'radius 100: di kantor sah');
  ok(!attendanceSvc.validateLocation('-7.109000', '109.200000').valid,
    'radius 100: ±1km ditolak');
  currentSettings = { ...currentSettings, attendance_radius: '100000' };
  const farBad = attendanceSvc.validateLocation('-7.109000', '109.200000');
  ok(!farBad.valid, 'radius 100000: ±1km tidak dilonggarkan');
  ok(!attendanceSvc.validateLocation('-7.100000', '109.200000').valid,
    'radius 100000: gagal tertutup sampai admin membetulkan');
  eq(attendanceSvc.getGeofencingSettings().radius, 100,
    'getGeofencingSettings tidak meneruskan 100000');
  eq(attendanceSvc.getGeofencingSettings().radiusValid, false,
    'getGeofencingSettings menandai radius tidak sah');
  currentSettings = { ...currentSettings, attendance_radius: '1000' };
  ok(attendanceSvc.validateLocation('-7.104500', '109.200000').valid,
    'radius 1000: ±500m sah');
  eq(attendanceSvc.getGeofencingSettings().radiusValid, true,
    'radius 1000 ditandai sah');

  // ===== Statis tampilan login =====
  const loginView = read('views/login.ejs');
  ok(!loginView.includes('ID pada invoice') && loginView.includes('Tag/Username PPPoE'),
    'tampilan login tidak lagi mengajak ID angka');
  ok(read('views/login_otp.ejs').includes('Jika data terdaftar'),
    'tampilan OTP generik');
  ok(read('routes/customerPortal.js').includes('{ publicLogin: true }'),
    'login memakai publicLogin');
  console.log(`\nLULUS audit putaran 22 uang: ${n} pemeriksaan`);
})().catch((e) => { console.error(e); process.exit(1); });
