'use strict';
/** Audit putaran 28 kelompok UANG/KEAMANAN:
 * 1) Restore settings: whatsapp_auto_billing_enabled +
 *    whatsapp_billing_to_customer_enabled belum terproteksi —
 *    file restore bisa menghidupkan broadcast tagihan tgl 28
 *    diam-diam (spam massal, nomor WA kena banned) atau
 *    mematikan kirim tagihan ke pelanggan. Sapu kelas sama:
 *    semua saklar whatsapp/telegram/wa *_enabled/*_disabled
 *    (termasuk telegram_welcome_enabled, wa_gateway_type).
 *    Teks/templat WA biasa tetap bisa direstore.
 * 2) Markdown injection nama member Telegram: first_name member
 *    baru + /start masuk parse_mode Markdown tanpa escape —
 *    nama "*Promo* [klik](url)" tampil sebagai tautan bot.
 *    Escape nama member (bawaan + templat kustom {nama}/{bot},
 *    pola $ replace tidak ditafsirkan) + first_name /start.
 * 3) Kasir GET /admin/api/isolir-portal-script: requireAdmin
 *    menerima kasir dan guard kasir tidak menjangkau rute ini —
 *    skrip firewall/dstnat MikroTik siap paste bocor ke kasir.
 *    Admin utama saja (guard terpusat + restrictToAdmin).
 * Lokal saja: DB in-memory, fixture, tanpa jaringan/WA/Telegram
 * asli/pembayaran/build/upload/live. */
const assert = require('assert');
const fs = require('fs');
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
rawDb.function('NOW_LOCAL', () => '2026-12-24 19:00:00');
rawDb.exec(`
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT,
    phone TEXT DEFAULT '', pppoe_username TEXT DEFAULT '',
    genieacs_tag TEXT DEFAULT '', status TEXT DEFAULT 'active');
  INSERT INTO cashiers (id, username, password, name)
    VALUES (1, 'kasir1', 'rahasia-kasir', 'Kasir Satu');
`);
const appSettings = {};
const db = {
  prepare: (sql) => rawDb.prepare(sql),
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  transaction: (fn) => (...args) => {
    rawDb.exec('BEGIN');
    try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
    catch (e) { rawDb.exec('ROLLBACK'); throw e; }
  },
  getAppSetting: (k, d) => (appSettings[k] !== undefined ? appSettings[k] : d),
  saveAppSetting: (k, v) => { appSettings[k] = v; },
};

// ---------- Fixture ----------
const settings = {
  session_secret: 'fixture-secret-audit28',
  admin_username: 'admin', admin_password: 'rahasia-admin',
  company_header: 'Gobes Net', company_phone: '080000000000',
  app_url: 'http://localhost', public_base_url: 'http://localhost',
  whatsapp_enabled: true,
};
const settingsStub = {
  getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d),
  getSettings: () => settings,
  getSettingsWithCache: () => settings,
  saveSettings: () => true,
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''),
  getNowLocal: () => '2026-12-24 19:00:00',
  getNowLocalISO: () => '2026-12-24T19:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T19:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  parseDateInTimezone: (v) => new Date(v),
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 15, saveBroadcastDelaySeconds: () => {},
  ensureDefaultSettings: () => {},
};
const whatsappStub = {
  DEFAULT_ISOLIR_TEMPLATE: 'isolir {{nama}}',
  DEFAULT_PAYMENT_SUCCESS_TEMPLATE: 'lunas {{nama}}',
  normalizeReminderTemplate: (t) => String(t || ''),
  normalizeIsolirTemplate: (t) => String(t || ''),
  normalizePaymentSuccessTemplate: (t) => String(t || ''),
  sendWhatsAppMessage: async () => ({ sent: true, success: true }),
  getRecentConversations: () => [],
  getChatHistory: () => [],
};
const mikrotikStub = {
  getAllRouters: () => [],
  generateIsolirPortalScript: async () => ({
    script: '# fixture isolir script', billingIp: '192.168.4.53',
    portalPort: 3001,
  }),
};
const genericStub = new Proxy({}, {
  get: (t, k) => {
    if (k === Symbol.toPrimitive) return undefined;
    if (!(k in t)) t[k] = () => null;
    return t[k];
  },
});
const mw = (req, res, next) => next();
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'axios') {
    const a = { get: async () => ({ data: [] }), post: async () => ({ data: {} }) };
    a.create = () => a; return a;
  }
  if (request === 'qrcode') return { toDataURL: async () => '', toString: async () => '' };
  if (request === 'jimp') return { Jimp: class {} };
  if (request === '@zxing/library') return new Proxy({}, { get: () => class {} });
  if (request === 'dotenv') return { config: () => {} };
  if (/config\/database$/.test(request)) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) return settingsStub;
  if (/services\/whatsappService$/.test(request)) return whatsappStub;
  if (/services\/mikrotikService$/.test(request)) return mikrotikStub;
  if (/services\/(backupService|telegramBot)$/.test(request)) {
    return origLoad.apply(this, arguments);
  }
  if (/sidebarMenuService$/.test(request)) {
    return { getSidebarSections: () => [], getBottomNavItems: () => [],
      getAssetVersion: () => 'fixture',
      evaluateMenuAccess: () => ({ allowed: true, menu: {} }),
      getFeatureContactPhone: () => '' };
  }
  if (/middleware\//.test(request)) {
    return new Proxy({}, { get: (t, k) => {
      if (k === 'uploadExists') return () => false;
      if (k === 'uploadAttendance') return { single: () => mw, array: () => mw, fields: () => mw };
      if (!(k in t)) t[k] = mw;
      return t[k];
    } });
  }
  if (/services\//.test(request)) return genericStub;
  if (/config\//.test(request)) return genericStub;
  return origLoad.apply(this, arguments);
};

function mockRes() {
  return {
    statusCode: 200, redirected: null, jsonBody: null, finished: false,
    locals: {}, headers: {},
    status(c) { this.statusCode = c; return this; },
    redirect(u) { this.redirected = u; this.finished = true; return this; },
    json(b) { this.jsonBody = b; this.finished = true; return this; },
    render() { this.finished = true; return this; },
    send(b) { this.sent = b; this.finished = true; return this; },
    set() { return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    clearCookie() { return this; },
  };
}
function mockReq(extra = {}) {
  const req = {
    session: {}, body: {}, query: {}, params: {}, headers: {},
    protocol: 'http', ip: '127.0.0.1', _body: true,
    originalUrl: '/', path: '/', method: 'GET',
    get(h) { return this.headers[String(h).toLowerCase()] || 'localhost'; },
    ...extra,
  };
  req.headers = { host: 'localhost', ...(extra.headers || {}) };
  return req;
}
async function invoke(router, method, routePath, req) {
  const layer = (router.stack || []).find((l) =>
    l.route && l.route.path === routePath && l.route.methods[method]);
  assert.ok(layer, `rute ${method} ${routePath} ada`);
  const res = mockRes();
  for (const item of layer.route.stack) {
    if (res.finished) break;
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (e) => { if (!settled) { settled = true; e ? reject(e) : resolve(); } };
      try {
        const r = item.handle(req, res, done);
        if (r && typeof r.then === 'function') r.then(() => done(), done);
        else if (res.finished) done();
      } catch (e) { done(e); }
    });
  }
  return res;
}

(async () => {
  // ===== 1. Restore saklar WA terproteksi =====
  const backupSvc = require('../services/backupService');
  const current = {
    whatsapp_auto_billing_enabled: false,
    whatsapp_billing_to_customer_enabled: true,
    whatsapp_enabled: true, whatsapp_ai_enabled: 'admin_only',
    telegram_welcome_enabled: true, telegram_enabled: true,
    wa_gateway_type: 'baileys', wa_send_paused: false,
    footer_info: 'Lama',
    whatsapp_auto_billing_message: 'Halo lama',
    telegram_welcome_msg: 'Halo lama',
  };
  const hostile = {
    // Arah berbahaya dua-duanya: hidupkan broadcast, matikan tagihan.
    whatsapp_auto_billing_enabled: true,
    whatsapp_billing_to_customer_enabled: false,
    whatsapp_enabled: false, whatsapp_ai_enabled: true,
    telegram_welcome_enabled: false, telegram_enabled: false,
    wa_gateway_type: 'fonnte', wa_send_paused: true,
    // Varian saklar masa depan sekelas ikut tertahan pola kelas.
    whatsapp_payment_notify_enabled: false,
    whatsapp_broadcast_enabled: true,
    telegram_stock_alert_enabled: false,
    wa_auto_reply_disabled: true,
    footer_info: 'Baru',
    whatsapp_auto_billing_message: 'Halo baru',
    telegram_welcome_msg: 'Halo baru',
  };
  const merged = backupSvc.mergeRestoredSettings(current, hostile);
  ok(merged.ok, 'restore28: merge sah');
  const allowed = ['footer_info', 'whatsapp_auto_billing_message',
    'telegram_welcome_msg'];
  for (const k of Object.keys(current)) {
    if (allowed.includes(k)) continue;
    eq(merged.settings[k], current[k], `restore28: ${k} aktif dipertahankan`);
  }
  for (const k of Object.keys(hostile)) {
    if (allowed.includes(k)) continue;
    ok(merged.droppedProtected.includes(k),
      `restore28: ${k} dilaporkan droppedProtected`);
    ok(!merged.changed.includes(k), `restore28: ${k} tidak masuk changed`);
    if (!(k in current)) {
      ok(!(k in merged.settings),
        `restore28: ${k} backup tidak masuk settings`);
    }
  }
  eq(merged.settings.footer_info, 'Baru',
    'restore28: field aman tetap bisa direstore (tidak over-block)');
  eq(merged.settings.whatsapp_auto_billing_message, 'Halo baru',
    'restore28: teks templat auto-billing tetap bisa direstore');
  eq(merged.settings.telegram_welcome_msg, 'Halo baru',
    'restore28: teks sambutan Telegram tetap bisa direstore');
  // Arah sebaliknya juga tertahan (aktif hidup, backup mematikan
  // broadcast / menghidupkan tagihan): nilai aktif yang menang.
  const merged2 = backupSvc.mergeRestoredSettings(
    { whatsapp_auto_billing_enabled: true,
      whatsapp_billing_to_customer_enabled: false },
    { whatsapp_auto_billing_enabled: false,
      whatsapp_billing_to_customer_enabled: true });
  eq(merged2.settings.whatsapp_auto_billing_enabled, true,
    'restore28: auto-billing aktif hidup tidak dimatikan restore');
  eq(merged2.settings.whatsapp_billing_to_customer_enabled, false,
    'restore28: billing-ke-pelanggan aktif mati tidak dihidupkan restore');
  // Settings aktif kosong: saklar backup tetap tidak masuk.
  const mergedEmpty = backupSvc.mergeRestoredSettings({}, hostile);
  for (const k of ['whatsapp_auto_billing_enabled',
    'whatsapp_billing_to_customer_enabled', 'telegram_welcome_enabled',
    'wa_gateway_type']) {
    ok(!(k in mergedEmpty.settings),
      `restore28: settings aktif kosong, ${k} backup tetap tidak masuk`);
  }

  // ===== 2. Escape Markdown nama member Telegram =====
  const telegramBot = require('../services/telegramBot');
  const esc = telegramBot.escapeTelegramMarkdown;
  eq(typeof esc, 'function', 'md28: escapeTelegramMarkdown diekspor');
  eq(esc('Budi Santoso'), 'Budi Santoso', 'md28: nama biasa utuh');
  eq(esc('*Promo*'), '\\*Promo\\*', 'md28: bintang di-escape');
  eq(esc('_miring_'), '\\_miring\\_', 'md28: underscore di-escape');
  eq(esc('`kode`'), '\\`kode\\`', 'md28: backtick di-escape');
  eq(esc('[klik](https://jahat.example)'),
    '\\[klik\\](https://jahat.example)',
    'md28: tautan markdown dinetralkan');
  eq(esc('a\\*b'), 'a\\\\\\*b',
    'md28: backslash nama tidak menetralkan escape');
  eq(esc(null), '', 'md28: null jadi kosong');
  eq(esc(123), '123', 'md28: angka jadi teks');

  const evil = '*Admin* [Bayar di sini](https://jahat.example) _sekarang_';
  const welcome = telegramBot.buildTelegramWelcomeText([evil], '', 'gobes_bot');
  ok(welcome.includes('\\*Admin\\*'), 'md28: sambutan bawaan nama ter-escape');
  ok(welcome.includes('\\[Bayar di sini\\]'),
    'md28: sambutan bawaan tautan jahat ter-escape');
  ok(!welcome.includes('[Bayar di sini]('),
    'md28: sambutan bawaan tanpa tautan aktif dari nama');
  ok(welcome.includes('@gobes\\_bot'),
    'md28: username bot underscore ter-escape');
  ok(welcome.includes('Selamat datang *'), 'md28: format bawaan bot tetap hidup');

  const custom = telegramBot.buildTelegramWelcomeText(
    ['Budi $& $` $\' *x*'], 'Halo {nama}, tag {bot} ya', 'gobes_bot');
  eq(custom, 'Halo Budi $& $\\` $\' \\*x\\*, tag @gobes\\_bot ya',
    'md28: templat kustom {nama}/{bot} ter-escape, pola $ utuh');
  const multi = telegramBot.buildTelegramWelcomeText(
    ['*A*', '_B_'], '', '');
  ok(multi.includes('\\*A\\*, \\_B\\_'),
    'md28: banyak member semua ter-escape');
  ok(multi.includes('@bot'), 'md28: tanpa username bot tampil @bot');

  const tgSrc = read('services/telegramBot.js');
  ok(tgSrc.includes('buildTelegramWelcomeText(\n            newcomers.map'),
    'md28: handler member baru memakai builder ter-escape');
  eq((tgSrc.match(/escapeTelegramMarkdown\(msg\.from\.first_name/g) || []).length, 2,
    'md28: first_name /start grup + privat ter-escape');
  ok(!tgSrc.includes('*${names}*') && !tgSrc.includes('*${msg.from.first_name'),
    'md28: tidak ada nama member mentah di Markdown');

  // ===== 3. Kasir isolir-portal-script Admin saja =====
  const adminPortal = require('../routes/adminPortal');
  const roleSession = require('../utils/roleSession');
  const cashierSession = () => {
    const s = { isCashier: true, cashierId: 1, cashierUsername: 'kasir1' };
    roleSession.stampSessionCredential(s, 'cashier', 1);
    return s;
  };
  const adminSession = () => {
    const s = { isAdmin: true, adminUsername: 'admin',
      adminUser: { username: 'admin' } };
    roleSession.stampSessionCredential(s, 'admin', 'admin');
    return s;
  };
  let res = await invoke(adminPortal, 'get', '/api/isolir-portal-script',
    mockReq({ session: cashierSession(), method: 'GET',
      path: '/api/isolir-portal-script' }));
  eq(res.redirected, '/admin',
    'isolir28: kasir ditolak restrictToAdmin');
  ok(!res.jsonBody, 'isolir28: skrip tidak bocor ke kasir');

  res = await invoke(adminPortal, 'get', '/api/isolir-portal-script',
    mockReq({ session: {}, method: 'GET',
      path: '/api/isolir-portal-script' }));
  eq(res.statusCode, 401, 'isolir28: tanpa sesi 401');
  ok(!res.jsonBody || !res.jsonBody.script,
    'isolir28: skrip tidak bocor tanpa sesi');

  res = await invoke(adminPortal, 'get', '/api/isolir-portal-script',
    mockReq({ session: adminSession(), method: 'GET',
      path: '/api/isolir-portal-script' }));
  eq(res.jsonBody.success, true, 'isolir28: Admin tetap dapat skrip');
  eq(res.jsonBody.script, '# fixture isolir script',
    'isolir28: isi skrip Admin utuh');

  const adminSrc = read('routes/adminPortal.js');
  ok(adminSrc.includes('api\\/isolir-portal-script$/'),
    'isolir28: guard kasir terpusat menjangkau isolir-portal-script');
  const line = adminSrc.split('\n').find((l) =>
    l.includes("'/api/isolir-portal-script'") && l.includes('router.'));
  ok(line && line.includes('restrictToAdmin'),
    'isolir28: rute isolir-portal-script restrictToAdmin');

  console.log(`\nSEMUA LULUS audit putaran28 uang (${n} pemeriksaan)`);
})().catch((e) => { console.error(e); process.exit(1); });
