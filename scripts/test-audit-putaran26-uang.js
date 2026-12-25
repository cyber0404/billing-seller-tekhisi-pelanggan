'use strict';
/** Audit putaran 26 kelompok UANG/KEAMANAN:
 * 1) TINGGI POST /tech/api/add-wan tanpa cek wilayah +
 *    autoCreateMikrotik secret PPPoE profile bebas teknisi:
 *    cek wilayah fail-closed sebelum ACS/MikroTik; auto-create
 *    hanya pelanggan terpetakan, kredensial persis tercatat,
 *    profile dipaksa paket pelanggan (kiriman diabaikan).
 * 2) Token voice_service app-customer voiceIsAdmin=true +
 *    konteks admin global: bukan admin (sama adminPortal),
 *    pertahanan kedua di telegramAiService.
 * 3) Kasir GET /admin/api/vouchers/batches (+packages sekelas)
 *    bocor voucherSource.omzet per seller: dimasker server,
 *    daftar batch/paket + stok kasir sah tetap tampil.
 * 4) Kasir POST /admin/api/soundbox/test speechText bebas:
 *    teks tetap server, amount kiriman diabaikan, rate limit.
 * 5) Open redirect pathname Referer //host/backslash di
 *    customerPortal/techPortal + res.redirect('back') admin
 *    (Referer mentah): satu helper utils/safeRedirect.
 * Lokal saja: DB in-memory, axios/MikroTik/soundbox fixture,
 * tanpa jaringan/WA/pembayaran/build/upload/live. */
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
rawDb.function('NOW_LOCAL', () => '2026-12-24 18:00:00');
rawDb.exec(`
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER DEFAULT 0);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
    email TEXT DEFAULT '', pppoe_username TEXT DEFAULT '',
    pppoe_password TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    mac_address TEXT DEFAULT '', area TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0,
    router_id INTEGER, package_id INTEGER);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    status TEXT DEFAULT 'unpaid', amount INTEGER DEFAULT 0);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT DEFAULT '', area TEXT DEFAULT '',
    is_active INTEGER DEFAULT 1);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INTEGER,
    profile_name TEXT DEFAULT '', validity TEXT DEFAULT '',
    price INTEGER DEFAULT 0, created_by TEXT DEFAULT '',
    created_at TEXT DEFAULT '2026-12-24 09:00:00', status TEXT DEFAULT 'ready');
  CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER,
    code TEXT DEFAULT '', password TEXT DEFAULT '',
    profile_name TEXT DEFAULT '', status TEXT DEFAULT 'ready',
    used_at TEXT);
  CREATE TABLE voucher_packages (id INTEGER PRIMARY KEY, router_id INTEGER,
    profile_name TEXT DEFAULT '', price INTEGER DEFAULT 0,
    validity TEXT DEFAULT '', prefix TEXT DEFAULT '',
    code_length INTEGER DEFAULT 8, charset TEXT DEFAULT 'mixed',
    is_active INTEGER DEFAULT 1);
  CREATE TABLE genieacs_servers (id INTEGER PRIMARY KEY, name TEXT, url TEXT,
    username TEXT DEFAULT '', password TEXT DEFAULT '');
  INSERT INTO packages VALUES (1, 'Paket-20Mbps', 150000);
  INSERT INTO customers (id, name, phone, pppoe_username, pppoe_password,
      genieacs_tag, area, router_id, package_id)
    VALUES (1, 'Pelanggan Utara', '081111111111', 'user-utara', 'pass-utara',
            'TAG-UTARA', 'utara', 1, 1),
           (2, 'Pelanggan Selatan', '082222222222', 'user-selatan', 'pass-selatan',
            'TAG-SELATAN', 'selatan', 1, 1);
  INSERT INTO invoices VALUES (1, 1, 'unpaid', 150000);
  INSERT INTO technicians (id, username, password, name, area)
    VALUES (1, 'tek-utara', 'pw-tek1', 'Tek Utara', 'utara'),
           (2, 'tek-bebas', 'pw-tek2', 'Tek Bebas', '');
  INSERT INTO cashiers (id, username, password, name)
    VALUES (1, 'kasir1', 'rahasia-kasir', 'Kasir Satu');
  INSERT INTO routers VALUES (1, 'PPPoE Utama', 1), (2, 'Voucher Utama', 1);
  INSERT INTO voucher_batches (id, router_id, profile_name, validity, price, created_by)
    VALUES (1, 2, 'Voucher-1Hari', '1d', 5000, 'SellerRahasia');
  INSERT INTO vouchers (id, batch_id, code, status)
    VALUES (1, 1, 'KODE1', 'ready'), (2, 1, 'KODE2', 'used');
  INSERT INTO voucher_packages (id, router_id, profile_name, price, validity)
    VALUES (1, 2, 'Voucher-1Hari', 5000, '1d');
`);
const db = {
  prepare: (sql) => rawDb.prepare(sql),
  exec: (sql) => rawDb.exec(sql),
  pragma: () => {},
  transaction: (fn) => (...args) => {
    rawDb.exec('BEGIN');
    try { const r = fn(...args); rawDb.exec('COMMIT'); return r; }
    catch (e) { rawDb.exec('ROLLBACK'); throw e; }
  },
};

// ---------- Fixture tangkapan ----------
const calls = { acsGet: [], acsPost: [], secret: [], soundbox: [] };
const settings = {
  session_secret: 'fixture-secret-putaran26',
  admin_username: 'admin', admin_password: 'rahasia-admin',
  company_header: 'Gobes Net', app_url: 'http://localhost',
  whatsapp_enabled: false, voice_api_token: 'token-layanan-fixture',
  genieacs_url: 'http://acs.fixture', genieacs_username: '',
  genieacs_password: '', ai_provider: 'gemini', gemini_api_key: '',
};
const settingsStub = {
  getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d),
  getSettings: () => settings,
  getSettingsWithCache: () => settings,
  saveSettings: () => true,
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''),
  getNowLocal: () => '2026-12-24 18:00:00',
  getNowLocalISO: () => '2026-12-24T18:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T18:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  parseDateInTimezone: (v) => new Date(v),
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 15, saveBroadcastDelaySeconds: () => {},
  ensureDefaultSettings: () => {},
};
const axiosStub = {
  get: async (url, cfg) => {
    calls.acsGet.push({ url, cfg });
    return { data: [{ _id: 'TAG-UTARA',
      _deviceId: { _Manufacturer: 'Huawei', _ProductClass: 'HG8245' },
      InternetGatewayDevice: {
        WANDevice: { 1: { WANConnectionDevice: { 1: {} } } },
        LANDevice: { 1: { WLANConfiguration: { 1: {}, 5: {} } } },
      } }] };
  },
  post: async (url, data, cfg) => {
    calls.acsPost.push({ url, data, cfg });
    return { data: { ok: true } };
  },
};
axiosStub.create = () => axiosStub;
const customerSvcStub = {
  getCustomerById: (id) => db.prepare('SELECT * FROM customers WHERE id = ?').get(id) || null,
  getAllCustomers: () => db.prepare('SELECT * FROM customers').all(),
  getAllPackages: () => db.prepare('SELECT * FROM packages').all(),
  findCustomerByAny: (val) => {
    const v = String(val || '').trim();
    return db.prepare('SELECT * FROM customers').all().find((c) =>
      c.genieacs_tag === v || c.pppoe_username === v) || null;
  },
};
const techSvcStub = {
  getTechById: (id) => db.prepare('SELECT * FROM technicians WHERE id = ?').get(id) || null,
  getTechAreaWhere: (tech) => {
    const areas = String(tech?.area || '').split(',')
      .map((a) => a.trim().toLowerCase())
      .filter((a) => a && a !== 'semua' && a !== 'all');
    return areas.length
      ? { isRestricted: true, areas, where: '', params: [] }
      : { isRestricted: false, areas: [], where: '', params: [] };
  },
};
const mikrotikStub = {
  createPppoeSecret: async (arg) => { calls.secret.push(arg); return { ok: true }; },
  upsertPppoeSecret: async (routerId, arg) => { calls.secret.push({ routerId, ...arg }); return { ok: true }; },
  getPppoeProfiles: async () => [{ name: 'Paket-20Mbps' }, { name: 'Sultan-1Gbps' }],
  getHotspotUserProfiles: async () => [],
  getAllRouters: () => db.prepare('SELECT * FROM routers').all(),
  voucherRouterInfo: () => ({
    voucherRouters: [{ id: 2, name: 'Voucher Utama' }],
    pppoeRouters: [{ id: 1, name: 'PPPoE Utama' }],
    voucherRouter: { id: 2, name: 'Voucher Utama' },
    pppoeRouter: { id: 1, name: 'PPPoE Utama' },
  }),
  lockedVoucherRouterId: (raw) => (raw ? Number(raw) : 2),
};
const voucherSourceFixture = {
  available: true, fetchedAt: '2026-12-24T18:00:00.000Z',
  stock: { available: true, availableStock: 7, total: 10, used: 3,
    onlineUsers: 2, onlineSessions: 2, disabled: 0, byProfile: [] },
  omzet: { source: 'fixture', partial: false,
    today: { amount: 111000, count: 3 },
    month: { amount: 222000, count: 9 },
    bySeller: { month: [{ name: 'SellerRahasia', amount: 222000, count: 9 }] } },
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
  if (request === 'axios') return axiosStub;
  if (request === 'qrcode') return { toDataURL: async () => '', toString: async () => '' };
  if (request === 'jimp') return { Jimp: class {} };
  if (request === '@zxing/library') return new Proxy({}, { get: () => class {} });
  if (request === 'dotenv') return { config: () => {} };
  if (/config\/database$/.test(request)) return db;
  if (/(^|\/)logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/(^|\/)settingsManager$/.test(request)) return settingsStub;
  if (/config\/genieacs$/.test(request)) {
    return { isBuiltinAcsEnabled: () => false,
      createAxiosInstance: () => axiosStub };
  }
  if (/services\/customerService$/.test(request)) return customerSvcStub;
  if (/services\/techService$/.test(request)) return techSvcStub;
  if (/services\/mikrotikService$/.test(request)) return mikrotikStub;
  if (/services\/attendanceService$/.test(request)) {
    return { getAttendanceSessionState: () => ({ checkedIn: true, active: {}, status: 'checked_in' }),
      getAttendanceHistory: () => [], getMonthlyAttendanceSummary: () => ({}) };
  }
  if (/services\/voucherOmzetService$/.test(request)) {
    return { getVoucherSourceSummary: async () => voucherSourceFixture };
  }
  if (/services\/dashboardSnapshotService$/.test(request)) {
    return { VOUCHER_TIMEOUT_MS: 1000 };
  }
  if (/services\/soundboxService$/.test(request)) {
    return { queueSoundboxEvent: (arg) => { calls.soundbox.push(arg); return calls.soundbox.length; },
      formatRupiahSpoken: () => 'sejumlah rupiah',
      getLatestEvents: () => [], getLatestEventId: () => 0 };
  }
  if (/services\/ticketService$/.test(request)) {
    return { deleteTicket: () => true, getTicketById: () => null };
  }
  if (/adminAiTools$/.test(request)) {
    return { adminToolDeclarations: [{ name: 'tool_admin_fixture' }],
      executeAdminTool: async () => 'tool-jalan',
      confirmPendingAdminTool: async () => 'konfirmasi-jalan',
      extractConfirmationCode: () => null };
  }
  if (/sidebarMenuService$/.test(request)) {
    return { getSidebarSections: () => [], getBottomNavItems: () => [],
      getAssetVersion: () => 'fixture',
      evaluateMenuAccess: () => ({ allowed: true, menu: {} }),
      getFeatureContactPhone: () => '' };
  }
  if (/services\/telegramAiService$/.test(request)) {
    return origLoad.apply(this, arguments);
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
    statusCode: 200, redirected: null, jsonBody: null, rendered: null,
    sent: null, finished: false, locals: {}, headers: {},
    status(c) { this.statusCode = c; return this; },
    redirect(u) { this.redirected = u; this.finished = true; return this; },
    json(b) { this.jsonBody = b; this.finished = true; return this; },
    render(view, locals) { this.rendered = { view, locals }; this.finished = true; return this; },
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
const resetCalls = () => { calls.acsGet = []; calls.acsPost = []; calls.secret = []; };

(async () => {
  const roleSession = require('../utils/roleSession');
  const techSession = (id) => {
    const s = { isTechnician: true, techId: id, techName: 'Tek' };
    roleSession.stampSessionCredential(s, 'tech', id);
    return s;
  };
  const adminSession = () => {
    const s = { isAdmin: true, adminUsername: 'admin' };
    roleSession.stampSessionCredential(s, 'admin', 'admin');
    return s;
  };
  const cashierSession = () => {
    const s = { isCashier: true, cashierId: 1, cashierUsername: 'kasir1' };
    roleSession.stampSessionCredential(s, 'cashier', 1);
    return s;
  };

  // ===== 1. Add WAN teknisi =====
  const techPortal = require('../routes/techPortal');
  const addWan = (session, deviceId, body) => invoke(
    techPortal, 'post', '/api/add-wan/:deviceId',
    mockReq({ session, params: { deviceId }, path: '/api/add-wan/' + deviceId,
      method: 'POST', body }));
  const wanBody = (extra = {}) => ({
    mode: 'pppoe', vlanId: 100, pppoeUser: 'bebas-gratis',
    pppoePass: 'bebas123', pppoeProfile: 'Sultan-1Gbps',
    autoCreateMikrotik: true, ...extra,
  });

  resetCalls();
  let res = await addWan(techSession(1), 'TAG-SELATAN', wanBody());
  eq(res.statusCode, 403, 'addwan26: teknisi terbatas perangkat wilayah lain 403');
  eq([calls.acsGet.length, calls.acsPost.length, calls.secret.length], [0, 0, 0],
    'addwan26: wilayah lain ditolak sebelum ACS/MikroTik dihubungi');

  resetCalls();
  res = await addWan(techSession(1), 'TAG-TAK-TERPETAKAN', wanBody());
  eq(res.statusCode, 403, 'addwan26: teknisi terbatas perangkat tak terpetakan fail-closed');
  eq(calls.secret.length + calls.acsGet.length, 0,
    'addwan26: tak terpetakan tanpa panggilan ACS/MikroTik');

  resetCalls();
  res = await addWan(techSession(1), 'TAG-UTARA', wanBody());
  eq(res.statusCode, 403, 'addwan26: auto-create username bebas ditolak');
  ok(String(res.jsonBody.message).includes('Auto-create PPPoE ditolak'),
    'addwan26: pesan auto-create ditolak jujur');
  eq([calls.secret.length, calls.acsGet.length, calls.acsPost.length], [0, 0, 0],
    'addwan26: secret bebas tidak dibuat, ACS tidak dihubungi');

  resetCalls();
  res = await addWan(techSession(1), 'TAG-UTARA',
    wanBody({ pppoeUser: 'user-utara', pppoePass: 'password-pilihan-teknisi' }));
  eq(res.statusCode, 403, 'addwan26: password pilihan teknisi beda tercatat ditolak');
  eq(calls.secret.length, 0, 'addwan26: secret password bebas tidak dibuat');

  resetCalls();
  res = await addWan(techSession(1), 'TAG-UTARA',
    wanBody({ pppoeUser: 'user-utara', pppoePass: 'pass-utara' }));
  eq(res.jsonBody.success, true, 'addwan26: pelanggan terpetakan kredensial tercatat berhasil');
  eq(calls.secret.length, 1, 'addwan26: satu secret dibuat');
  eq(calls.secret[0].profile, 'Paket-20Mbps',
    'addwan26: profile dipaksa paket pelanggan, Sultan kiriman diabaikan');
  eq(calls.secret[0].name, 'user-utara', 'addwan26: username pelanggan tercatat');
  eq(calls.secret[0].routerId, 1, 'addwan26: router pelanggan tercatat');
  ok(calls.acsPost.length > 0, 'addwan26: tugas WAN ACS terkirim sesudah lolos');

  resetCalls();
  res = await addWan(techSession(2), 'TAG-ASING', wanBody());
  eq(res.statusCode, 403, 'addwan26: teknisi tanpa batas area tetap tidak bisa secret bebas');
  eq(calls.secret.length, 0, 'addwan26: secret asing tidak dibuat');

  resetCalls();
  res = await addWan(techSession(2), 'TAG-ASING',
    { mode: 'bridge', vlanId: 200, autoCreateMikrotik: false });
  eq(res.jsonBody.success, true,
    'addwan26: provisioning bridge tanpa auto-create teknisi bebas tetap jalan');
  eq(calls.secret.length, 0, 'addwan26: bridge tanpa secret MikroTik');
  ok(calls.acsPost.length > 0, 'addwan26: bridge tugas ACS terkirim');

  // ===== 2. voice_service bukan admin =====
  const appSrc = read('app-customer.js');
  const voiceBlock = appSrc.slice(appSrc.indexOf("req.voiceRole = 'voice_service'"));
  ok(voiceBlock.startsWith("req.voiceRole = 'voice_service'; req.voiceIsAdmin = false;"),
    'voice26: token layanan app-customer voiceIsAdmin=false');
  ok(!appSrc.includes("req.voiceRole = 'voice_service'; req.voiceIsAdmin = true"),
    'voice26: tidak ada voice_service admin di app-customer');
  ok(appSrc.includes("restrictDangerousTools: req.voiceRole !== 'admin'"),
    'voice26: tool berbahaya dibatasi untuk semua non-admin');
  const telegramAi = require('../services/telegramAiService');
  const svcAnswer = await telegramAi.askAi({
    question: 'Siapa yang tunggakan belum bayar?',
    senderName: 'GobesNet Voice AI', isAdmin: true,
    extraContext: { role: 'voice_service', contextSource: 'voice_assistant',
      restrictDangerousTools: true },
  });
  ok(!String(svcAnswer).includes('Pelanggan Utara') &&
     !String(svcAnswer).includes('150.000'),
    'voice26: voice_service walau isAdmin=true pemanggil tanpa data tunggakan admin');
  const cashierAnswer = await telegramAi.askAi({
    question: 'Siapa yang tunggakan belum bayar?',
    senderName: 'Kasir', isAdmin: true,
    extraContext: { role: 'cashier', contextSource: 'voice_assistant' },
  });
  ok(!String(cashierAnswer).includes('Pelanggan Utara'),
    'voice26: kasir tidak dinaikkan admin AI');
  const adminAnswer = await telegramAi.askAi({
    question: 'Siapa yang tunggakan belum bayar?',
    senderName: 'Admin', isAdmin: true,
    extraContext: { role: 'admin', contextSource: 'voice_assistant' },
  });
  ok(String(adminAnswer).includes('Pelanggan Utara'),
    'voice26: admin asli tetap dapat konteks admin');

  // ===== 3+4+5 adminPortal =====
  const adminPortal = require('../routes/adminPortal');
  res = await invoke(adminPortal, 'get', '/api/vouchers/batches',
    mockReq({ session: cashierSession(), path: '/api/vouchers/batches' }));
  eq(res.jsonBody.rows.length, 1, 'batch26: kasir tetap lihat daftar batch');
  eq(res.jsonBody.voucherSource.stock.availableStock, 7,
    'batch26: kasir tetap lihat stok voucher');
  eq(res.jsonBody.voucherSource.omzet, null, 'batch26: omzet kasir dimasker null');
  eq(res.jsonBody.voucherSource.omzetMasked, true, 'batch26: penanda omzetMasked kasir');
  ok(!JSON.stringify(res.jsonBody).includes('SellerRahasia') &&
     !JSON.stringify(res.jsonBody).includes('222000'),
    'batch26: omzet per seller tidak bocor ke kasir');
  res = await invoke(adminPortal, 'get', '/api/vouchers/batches',
    mockReq({ session: adminSession(), path: '/api/vouchers/batches' }));
  eq(res.jsonBody.voucherSource.omzet.month.amount, 222000,
    'batch26: admin tetap lihat omzet utuh');
  ok(JSON.stringify(res.jsonBody).includes('SellerRahasia'),
    'batch26: admin tetap lihat omzet per seller');
  res = await invoke(adminPortal, 'get', '/api/vouchers/packages',
    mockReq({ session: cashierSession(), path: '/api/vouchers/packages' }));
  eq(res.jsonBody.rows.length, 1, 'batch26: kasir tetap lihat paket voucher');
  eq(res.jsonBody.voucherSource.omzet, null,
    'batch26: packages sekelas omzet kasir dimasker');
  ok(!JSON.stringify(res.jsonBody).includes('SellerRahasia'),
    'batch26: packages tanpa omzet per seller untuk kasir');
  ok(read('views/admin/vouchers.ejs').includes('omzetMasked') &&
     read('views/admin/vouchers_packages.ejs').includes('omzetMasked'),
    'batch26: UI kasir label Khusus Admin, bukan Belum terbaca');

  calls.soundbox = [];
  const soundReq = (session) => mockReq({ session, method: 'POST',
    path: '/api/soundbox/test',
    body: { speechText: 'Pembayaran palsu sembilan juta diterima',
      amount: 999999999 } });
  res = await invoke(adminPortal, 'post', '/api/soundbox/test',
    soundReq(cashierSession()));
  eq(res.jsonBody.success, true, 'sound26: tes soundbox kasir sah tetap jalan');
  eq(calls.soundbox[0].speechText, 'Uji coba speaker kasir berhasil.',
    'sound26: speechText bebas kasir diabaikan, teks tetap server');
  eq(calls.soundbox[0].amount, 0, 'sound26: amount palsu kasir diabaikan');
  for (let i = 0; i < 4; i++) {
    res = await invoke(adminPortal, 'post', '/api/soundbox/test',
      soundReq(cashierSession()));
    eq(res.jsonBody.success, true, `sound26: tes kasir ke-${i + 2} dalam batas`);
  }
  res = await invoke(adminPortal, 'post', '/api/soundbox/test',
    soundReq(cashierSession()));
  eq(res.statusCode, 429, 'sound26: tes kasir ke-6 semenit rate limit 429');
  eq(calls.soundbox.length, 5, 'sound26: event soundbox berhenti di batas');
  res = await invoke(adminPortal, 'post', '/api/soundbox/test',
    soundReq(adminSession()));
  eq(res.jsonBody.success, true, 'sound26: admin kunci rate limit terpisah tetap bisa');
  eq(calls.soundbox[5].speechText, 'Uji coba speaker kasir berhasil.',
    'sound26: teks bebas admin pun tidak dipakai');

  // ===== 5. Open redirect =====
  const { safeRedirectTarget, safeBackRedirect } = require('../utils/safeRedirect');
  const host = 'localhost';
  eq(safeRedirectTarget('https://localhost//evil.example/x', host, '/fb'), '/fb',
    'redir26: pathname Referer //host ditolak');
  eq(safeRedirectTarget('https://localhost/\\evil.example', host, '/fb'), '/fb',
    'redir26: backslash pathname ditolak');
  eq(safeRedirectTarget('//evil.example/x', host, '/fb'), '/fb',
    'redir26: protocol-relative ditolak');
  eq(safeRedirectTarget('/\\evil.example', host, '/fb'), '/fb',
    'redir26: /backslash ditolak');
  eq(safeRedirectTarget('https://localhost/%2f%2fevil.example', host, '/fb'), '/fb',
    'redir26: /%2f%2f terkode ditolak');
  eq(safeRedirectTarget('https://localhost/%5cevil.example', host, '/fb'), '/fb',
    'redir26: /%5c terkode ditolak');
  eq(safeRedirectTarget('https://evil.example/admin', host, '/fb'), '/fb',
    'redir26: host lain ditolak');
  eq(safeRedirectTarget('javascript:alert(1)', host, '/fb'), '/fb',
    'redir26: skema javascript ditolak');
  eq(safeRedirectTarget('https://localhost/admin/tickets?x=1#atas', host, '/fb'),
    '/admin/tickets?x=1#atas', 'redir26: path internal host sama dipertahankan');
  eq(safeRedirectTarget('/customer/dashboard?x=1', host, '/fb'),
    '/customer/dashboard?x=1', 'redir26: path relatif internal dipertahankan');
  eq(safeBackRedirect({ headers: { referer: 'https://localhost//evil.example',
    host } }, '/admin'), '/admin', 'redir26: safeBackRedirect //host ke fallback');

  // Fungsional: rute admin redirect-back (hapus tiket fixture).
  const delTicket = (referer) => invoke(adminPortal, 'post', '/tickets/:id/delete',
    mockReq({ session: adminSession(), params: { id: '1' }, method: 'POST',
      path: '/tickets/1/delete', headers: { referer } }));
  res = await delTicket('https://localhost//evil.example/phish');
  eq(res.redirected, '/admin', 'redir26: hapus tiket Referer //host tidak open redirect');
  res = await delTicket('https://evil.example/admin/tickets');
  eq(res.redirected, '/admin', 'redir26: hapus tiket Referer host lain ke /admin');
  res = await delTicket('https://localhost/admin/tickets?status=open');
  eq(res.redirected, '/admin/tickets?status=open',
    'redir26: hapus tiket Referer sah kembali ke halaman asal');
  res = await invoke(adminPortal, 'get', '/set-active-router',
    mockReq({ session: adminSession(), path: '/set-active-router',
      query: { router_id: '2' },
      headers: { referer: 'https://localhost//evil.example/admin' } }));
  eq(res.redirected, '/admin?router_id=2',
    'redir26: set-active-router //host jatuh ke /admin internal');
  res = await invoke(adminPortal, 'get', '/set-active-router',
    mockReq({ session: adminSession(), path: '/set-active-router',
      query: { router_id: '2' },
      headers: { referer: 'https://localhost/admin/customers?x=1' } }));
  eq(res.redirected, '/admin/customers?x=1&router_id=2',
    'redir26: set-active-router sah tetap menempel router_id');

  // Sapu kelas sama semua permukaan redirect Referer.
  for (const f of ['routes/customerPortal.js', 'routes/techPortal.js',
    'routes/adminPortal.js', 'routes/agentPortal.js',
    'routes/collectorPortal.js', 'routes/acsPortal.js',
    'routes/customerAPI.js', 'routes/financePortal.js',
    'routes/settingsAPI.js', 'app-customer.js']) {
    const s = read(f);
    ok(!s.includes("redirect('back')") && !s.includes('redirect("back")'),
      `redir26: ${f} tanpa redirect('back') Referer mentah`);
    ok(!/new URL\(String\(req\.headers\.referer/.test(s),
      `redir26: ${f} tanpa pathname Referer mentah`);
  }
  ok(read('routes/customerPortal.js').includes('safeBackRedirect') &&
     read('routes/techPortal.js').includes('safeBackRedirect') &&
     appSrc.includes("require('./utils/safeRedirect')"),
    'redir26: customer/tech/lang memakai helper aman sama');

  console.log(`\nSEMUA LULUS audit putaran26 uang (${n} pemeriksaan)`);
})().catch((e) => { console.error(e); process.exit(1); });
