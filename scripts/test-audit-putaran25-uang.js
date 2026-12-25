'use strict';
/** Audit putaran 25 kelompok UANG/KEAMANAN:
 * 1) Stored XSS data-confirm-msg tanpa kutip (26 titik/17 views):
 *    atribut berkutip + escape &quot;, handler JSON.parse, pesan
 *    utuh; sapu atribut JSON mentah sekelas di semua views.
 * 2) Sesi pelanggan web terikat customerId + sidik kredensial
 *    (nomor/PPPoE/tag), diverifikasi tiap request: nomor ganti/
 *    dipakai ulang pelanggan lain = sesi lama dicabut, login
 *    ulang; peran lain di browser sama tetap login. OTP ke nomor
 *    lama tidak jadi sesi sesudah nomor berubah.
 * 3) Seller WA: cocok persis ternormalisasi, akhiran ditolak,
 *    ambigu (2 seller aktif nomor sama) ditolak; create/update
 *    validasi format + unik nomor seller aktif.
 * 4) Topup yatim customer+seller web: gateway gagal TERBUKTI
 *    tanpa transaksi = pending expired + idempotency dilepas,
 *    retry kunci sama bisa; gagal belum pasti (timeout) pending
 *    + kunci dipertahankan, retry tidak membuat baris baru.
 * 5) Kasir API inventaris (/api/inventory) Admin saja: harga
 *    beli/supplier/serial tidak bocor ke kasir.
 * Lokal saja: DB in-memory, axios fixture, tanpa jaringan/WA/
 * pembayaran/build/upload/live. */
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

function walkEjs(dir, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir + '/' + e.name;
    if (e.isDirectory()) walkEjs(rel, out);
    else if (e.name.endsWith('.ejs')) out.push(rel);
  }
  return out;
}

// ---------- DB in-memory ----------
const rawDb = new DatabaseSync(':memory:');
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT,
    email TEXT DEFAULT '', pppoe_username TEXT DEFAULT '',
    genieacs_tag TEXT DEFAULT '', mac_address TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0,
    router_id INTEGER, package_id INTEGER, wifi_ssid TEXT DEFAULT '');
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT, password TEXT,
    name TEXT, phone TEXT DEFAULT '', balance INTEGER DEFAULT 0,
    billing_fee INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
    router_id INTEGER, created_at TEXT DEFAULT '2026-12-24 09:00:00');
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE customer_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER, amount INTEGER, status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, qris_unique_code INTEGER,
    qris_amount_unique INTEGER, qris_assigned_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 10:00:00', updated_at TEXT,
    paid_at TEXT);
  CREATE TABLE agent_topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER, amount INTEGER, status TEXT DEFAULT 'pending',
    payment_gateway TEXT DEFAULT '', payment_order_id TEXT DEFAULT '',
    payment_link TEXT DEFAULT '', payment_reference TEXT DEFAULT '',
    payment_payload TEXT, payment_expires_at TEXT,
    created_at TEXT DEFAULT '2026-12-24 10:00:00', updated_at TEXT);
  INSERT INTO customers (id, name, phone, pppoe_username, genieacs_tag)
    VALUES (1, 'Pelanggan Satu', '081234567890', 'pppoe-satu', 'TAG-SATU'),
           (2, 'Pelanggan Dua', '089876543210', 'pppoe-dua', 'TAG-DUA');
  INSERT INTO cashiers (id, username, password) VALUES (1, 'kasir1', 'rahasia-kasir');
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

// ---------- Stub modul ----------
const settings = {
  session_secret: 'fixture-secret-putaran25',
  admin_username: 'admin', admin_password: 'rahasia-admin',
  company_header: 'Gobes Net', app_url: 'http://localhost',
  login_otp_enabled: false, whatsapp_enabled: true,
  default_gateway: 'tripay', tripay_enabled: true,
  tripay_api_key: 'fixture-key', tripay_private_key: 'fixture-private',
  tripay_merchant_code: 'FIXTURE', tripay_mode: 'sandbox',
};
const settingsStub = {
  getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d),
  getSettings: () => settings,
  getSettingsWithCache: () => settings,
  saveSettings: () => true,
  formatDateLocal: (v) => String(v || ''), formatDateWib: (v) => String(v || ''),
  formatTimeLocal: (v) => String(v || ''),
  getNowLocal: () => '2026-12-24 10:00:00',
  getNowLocalISO: () => '2026-12-24T10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  parseDateInTimezone: (v) => new Date(v),
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 15, saveBroadcastDelaySeconds: () => {},
  ensureDefaultSettings: () => {},
};
let axiosPostBehavior = async () => ({ data: { success: true, data: {
  checkout_url: 'https://gateway.example/checkout', reference: 'REF-1' } } });
const axiosStub = {
  get: async () => ({ data: { success: true, data: [
    { code: 'QRIS', active: true, min_amount: 1000, max_amount: 10000000 }] } }),
  post: (...args) => axiosPostBehavior(...args),
  head: async () => ({ status: 200 }),
};
axiosStub.create = () => axiosStub;
const customerSvcStub = {
  getCustomerById: (id) => db.prepare('SELECT * FROM customers WHERE id = ?').get(id) || null,
  getAllCustomers: () => db.prepare('SELECT * FROM customers').all(),
  getAllPackages: () => [],
  findCustomerByAny: (val) => {
    const v = String(val || '').trim();
    const digits = v.replace(/\D/g, '');
    return db.prepare('SELECT * FROM customers').all().find((c) =>
      String(c.phone || '').replace(/\D/g, '') === digits ||
      c.pppoe_username === v || c.genieacs_tag === v) || null;
  },
};
const customerDeviceStub = {
  resolveDeviceToken: async () => null,
  findDeviceWithTagVariants: async () => null,
  findDeviceByTag: async () => null, findDeviceByPppoe: async () => null,
  getCustomerDeviceData: async () => null,
  fallbackCustomer: () => ({}),
  updateSSID: async () => false, updatePassword: async () => false,
  requestReboot: async () => ({ ok: false, message: 'tidak ada' }),
  requestRefresh: async () => ({ ok: false }),
  updateCustomerTag: async () => ({ ok: true }),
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
Module._load = function (request, parent, isMain) {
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
  if (/services\/customerService$/.test(request)) return customerSvcStub;
  if (/services\/customerDeviceService$/.test(request)) return customerDeviceStub;
  if (/services\/(paymentService|agentService)$/.test(request)) {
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
    sent: null, finished: false, locals: {},
    status(c) { this.statusCode = c; return this; },
    redirect(u) { this.redirected = u; this.finished = true; return this; },
    json(b) { this.jsonBody = b; this.finished = true; return this; },
    render(view, locals) { this.rendered = { view, locals }; this.finished = true; return this; },
    send(b) { this.sent = b; this.finished = true; return this; },
    set() { return this; }, setHeader() { return this; },
    clearCookie() { return this; },
  };
}
function mockReq(extra = {}) {
  const req = {
    session: {}, body: {}, query: {}, params: {}, headers: {},
    protocol: 'http', ip: '127.0.0.1', _body: true,
    originalUrl: '/', path: '/',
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
  // ===== 1. XSS data-confirm-msg =====
  const viewFiles = walkEjs('views');
  let confirmPoints = 0; const confirmFiles = new Set();
  for (const f of viewFiles) {
    const s = read(f);
    ok(!/data-[a-z-]+=<%[-=]/.test(s),
      `xss25: ${f} tanpa atribut data-* tanpa kutip`);
    for (const m of s.matchAll(/[a-zA-Z-]+="<%- JSON/g)) {
      const tail = s.slice(m.index, m.index + 600);
      const end = tail.indexOf('%>');
      ok(end > 0 && tail.slice(0, end).includes('&quot;'),
        `xss25: ${f} JSON di atribut berkutip wajib escape &quot;`);
    }
    ok(!/[a-zA-Z-]+='<%- JSON/.test(s),
      `xss25: ${f} tanpa JSON mentah di atribut kutip tunggal`);
    for (const m of s.matchAll(/data-(?:confirm-msg|delete-label)="<%- JSON\.stringify\(/g)) {
      confirmPoints++; confirmFiles.add(f);
      const tail = s.slice(m.index, m.index + 600);
      const end = tail.indexOf('%>');
      ok(end > 0 && tail.slice(0, end).includes('.replace(/"/g,"&quot;")'),
        `xss25: ${f} data-confirm-msg berkutip + escape &quot;`);
    }
    const handlers = [...s.matchAll(/confirm\(this\.dataset\.confirmMsg\)/g)];
    eq(handlers.length, 0, `xss25: ${f} handler confirm wajib JSON.parse`);
  }
  eq(confirmPoints, 26, 'xss25: tepat 26 titik data-confirm-msg/delete-label tersapu');
  eq(confirmFiles.size, 17, 'xss25: tersebar di 17 views');
  // Fungsional: nama jahat tidak menembus atribut, pesan utuh.
  const ejs = require('ejs');
  const evilName = 'x" onmouseover="alert(1) & <svg onload=alert(2)> \'';
  const msg = 'Hapus seller \u201c' + evilName + '\u201d?';
  const html = ejs.render(
    '<form data-confirm-msg="<%- JSON.stringify(msg).replace(/</g,"\\\\u003c")' +
    '.replace(/&/g,"&amp;").replace(/"/g,"&quot;") %>" ' +
    'onsubmit="return confirm(JSON.parse(this.dataset.confirmMsg))"></form>',
    { msg });
  ok(!html.includes('onmouseover="alert'),
    'xss25: payload tidak menjadi atribut onmouseover');
  const attr = html.match(/data-confirm-msg="([^"]*)"/)[1];
  const dataset = attr.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  eq(JSON.parse(dataset), msg, 'xss25: pesan konfirmasi utuh sesudah JSON.parse');

  // ===== 3. Seller WA persis/ambigu + validasi =====
  const agentSvc = require('../services/agentService');
  db.prepare(`INSERT INTO agents (id, username, password, name, phone, is_active)
    VALUES (1,'seller1','pw','Seller Satu','081111222333',1),
           (2,'seller2','pw','Seller Dua','+62 822-3334-4455',1),
           (3,'seller3','pw','Seller Tiga','6282233344455',1),
           (4,'seller4','pw','Seller Empat','083333444555',0),
           (5,'seller5','pw','Seller Lima','444555',1)`).run();
  eq(agentSvc.getAgentByPhone('6281111222333')?.id, 1,
    'seller25: nomor persis ternormalisasi dikenali');
  eq(agentSvc.getAgentByPhone('081111222333')?.id, 1,
    'seller25: bentuk 08 dikenali sama');
  eq(agentSvc.getAgentByPhone('6282233344455'), null,
    'seller25: ambigu dua seller aktif nomor sama ditolak');
  eq(agentSvc.getAgentByPhone('6283333444555'), null,
    'seller25: seller nonaktif tidak dikenali');
  eq(agentSvc.getAgentByPhone('628999444555'), null,
    'seller25: akhiran sama nomor terpotong tidak dikenali');
  eq(agentSvc.getAgentByPhone('1111222333'), null,
    'seller25: potongan nomor pengirim tidak dikenali');
  assert.throws(() => agentSvc.createAgent(
    { username: 'baru1', password: 'pw', name: 'Baru', phone: '12345' }),
    /tidak valid/, 'seller25: create format nomor salah ditolak'); n++;
  console.log('ok - seller25: create format nomor salah ditolak');
  assert.throws(() => agentSvc.createAgent(
    { username: 'baru2', password: 'pw', name: 'Baru', phone: '+6281111222333' }),
    /sudah dipakai seller aktif lain/,
    'seller25: create nomor seller aktif lain ditolak'); n++;
  console.log('ok - seller25: create nomor seller aktif lain ditolak');
  agentSvc.createAgent(
    { username: 'baru3', password: 'pw', name: 'Baru', phone: '084444555666' });
  ok(db.prepare("SELECT id FROM agents WHERE username='baru3'").get(),
    'seller25: create nomor sah unik berhasil');
  agentSvc.createAgent(
    { username: 'baru4', password: 'pw', name: 'Tanpa WA', phone: '' });
  ok(db.prepare("SELECT id FROM agents WHERE username='baru4'").get(),
    'seller25: create tanpa nomor WA tetap boleh');
  const baru3 = db.prepare("SELECT id FROM agents WHERE username='baru3'").get();
  assert.throws(() => agentSvc.updateAgent(baru3.id,
    { phone: '081111222333' }), /sudah dipakai seller aktif lain/,
    'seller25: update ke nomor seller aktif lain ditolak'); n++;
  console.log('ok - seller25: update ke nomor seller aktif lain ditolak');
  agentSvc.updateAgent(baru3.id, { phone: '084444555666', name: 'Baru 3' });
  ok(true, 'seller25: update nomor sendiri tetap boleh');
  // Update sebagian tidak disentuh nomor lama ambigu/terpotong.
  agentSvc.updateAgent(5, { billing_fee: 1000 });
  eq(db.prepare('SELECT billing_fee FROM agents WHERE id=5').get().billing_fee, 1000,
    'seller25: update billing_fee saja tidak ditolak nomor lama');
  assert.throws(() => agentSvc.updateAgent(4,
    { is_active: '1', phone: '081111222333' }),
    /sudah dipakai seller aktif lain/,
    'seller25: aktifkan kembali nomor dobel ditolak'); n++;
  console.log('ok - seller25: aktifkan kembali nomor dobel ditolak');
  ok(read('routes/customerAPI.js').includes('agentSvc.validateAgentPhone('),
    'seller25: jalur APK admin entity ikut validasi nomor seller');

  // ===== 2. Sesi pelanggan terikat ID + sidik =====
  const roleSession = require('../utils/roleSession');
  const customerPortal = require('../routes/customerPortal');
  // Login langsung (OTP mati).
  settings.login_otp_enabled = false;
  let req = mockReq({ body: { phone: '081234567890' } });
  let res = await invoke(customerPortal, 'post', '/login', req);
  eq(res.redirected, '/customer/dashboard', 'sesi25: login langsung ke dashboard');
  eq(req.session.customerId, 1, 'sesi25: customerId tersimpan di sesi');
  ok(req.session.customerCredV, 'sesi25: sidik kredensial tersimpan di sesi');
  ok(roleSession.sessionCredentialOk(req.session, 'customer'),
    'sesi25: sidik cocok baris pelanggan sekarang');
  // Peran lain di browser sama + nomor dipakai ulang pelanggan lain.
  req.session.isAdmin = true;
  roleSession.stampSessionCredential(req.session, 'admin', 'admin');
  db.prepare("UPDATE customers SET phone='085555666777' WHERE id=1").run();
  db.prepare("UPDATE customers SET phone='081234567890' WHERE id=2").run();
  const revoked = roleSession.revokeStaleSessionRoles(req.session);
  eq(revoked, ['customer'], 'sesi25: nomor ganti/dipakai ulang sesi lama dicabut');
  ok(!req.session.phone && !req.session.customerId,
    'sesi25: kunci pelanggan dibersihkan');
  ok(req.session.isAdmin, 'sesi25: peran admin browser sama tetap login');
  // Sesi lama tanpa cap (sebelum update) juga wajib login ulang.
  const legacy = { phone: '085555666777' };
  eq(roleSession.revokeStaleSessionRoles(legacy, ['customer']), ['customer'],
    'sesi25: sesi lama tanpa customerId/sidik dicabut');
  // pending_login OTP tidak dicabut guard global.
  const pendingOnly = { pending_login: { phone: '085555666777' } };
  eq(roleSession.revokeStaleSessionRoles(pendingOnly), [],
    'sesi25: pending OTP tidak dianggap sesi basi');
  ok(pendingOnly.pending_login, 'sesi25: pending OTP utuh');
  // Pulihkan nomor, login OTP normal.
  db.prepare("UPDATE customers SET phone='081234567890' WHERE id=1").run();
  db.prepare("UPDATE customers SET phone='089876543210' WHERE id=2").run();
  settings.login_otp_enabled = true;
  let otpSent = null;
  customerPortal.__setLoginOtpSenderForTest(async (phone, otp) => { otpSent = otp; });
  customerPortal.__resetLoginOtpGuardForTest();
  req = mockReq({ body: { phone: '081234567890' } });
  res = await invoke(customerPortal, 'post', '/login', req);
  eq(res.redirected, '/customer/login-otp', 'sesi25: login OTP ke halaman OTP');
  ok(otpSent, 'sesi25: OTP terkirim fixture');
  res = await invoke(customerPortal, 'post', '/login-otp',
    mockReq({ session: req.session, body: { otp: otpSent } }));
  eq(res.redirected, '/customer/dashboard', 'sesi25: OTP benar ke dashboard');
  eq(req.session.customerId, 1, 'sesi25: sesi OTP terikat customerId');
  ok(req.session.customerCredV, 'sesi25: sesi OTP ber-sidik');
  const customerSession = req.session;
  // OTP ke nomor lama sesudah nomor berubah tidak jadi sesi.
  customerPortal.__resetLoginOtpGuardForTest();
  req = mockReq({ body: { phone: '081234567890' } });
  await invoke(customerPortal, 'post', '/login', req);
  const otpOld = otpSent;
  db.prepare("UPDATE customers SET phone='086666777888' WHERE id=1").run();
  res = await invoke(customerPortal, 'post', '/login-otp',
    mockReq({ session: req.session, body: { otp: otpOld } }));
  ok(!req.session.customerId && res.rendered && res.rendered.view === 'login',
    'sesi25: OTP nomor lama ditolak sesudah nomor berubah');
  db.prepare("UPDATE customers SET phone='081234567890' WHERE id=1").run();
  // Ganti tag sendiri: sesi ini dicap ulang, salinan sesi lama tercabut.
  const staleCopy = { ...customerSession };
  res = await invoke(customerPortal, 'post', '/change-tag',
    mockReq({ session: customerSession, body: { newTag: 'TAG-BARU-25' } }));
  eq(customerSession.phone, 'TAG-BARU-25', 'sesi25: change-tag mengganti tag sesi');
  ok(roleSession.sessionCredentialOk(customerSession, 'customer'),
    'sesi25: change-tag mencap ulang sidik sesi ini');
  eq(roleSession.revokeStaleSessionRoles(staleCopy, ['customer']), ['customer'],
    'sesi25: salinan sesi sebelum change-tag tercabut');
  db.prepare("UPDATE customers SET genieacs_tag='TAG-SATU' WHERE id=1").run();
  customerSession.phone = '081234567890';
  roleSession.stampSessionCredential(customerSession, 'customer', 1);

  // ===== 4a. Topup pelanggan yatim =====
  settings.login_otp_enabled = false;
  const topupReq = (key) => mockReq({
    session: customerSession,
    body: { amount: '50000', method: 'QRIS', idempotency_key: key },
  });
  axiosPostBehavior = async () => {
    const e = new Error('Request failed with status code 400');
    e.response = { status: 400, data: { message: 'Payment channel is not enabled' } };
    throw e;
  };
  res = await invoke(customerPortal, 'post', '/topup/create', topupReq('kunci-topup-25a'));
  ok(String(res.redirected).includes('/customer/topup?err='),
    'topup25: gateway menolak 400 tampil error');
  let rows = db.prepare('SELECT * FROM customer_topup_requests ORDER BY id').all();
  eq(rows.length, 1, 'topup25: satu baris topup gagal');
  eq(rows[0].status, 'expired', 'topup25: pending yatim pelanggan di-expire');
  eq(db.prepare("SELECT COUNT(*) c FROM money_idempotency_keys WHERE scope_key LIKE 'web-customer-topup:%'").get().c, 0,
    'topup25: idempotency gagal terbukti dilepas');
  // Retry kunci sama berhasil.
  axiosPostBehavior = async () => ({ data: { success: true, data: {
    checkout_url: 'https://gateway.example/checkout', reference: 'REF-2' } } });
  res = await invoke(customerPortal, 'post', '/topup/create', topupReq('kunci-topup-25a'));
  eq(res.redirected, 'https://gateway.example/checkout',
    'topup25: retry kunci sama sesudah gagal terbukti berhasil');
  rows = db.prepare('SELECT * FROM customer_topup_requests ORDER BY id').all();
  eq(rows.length, 2, 'topup25: retry membuat baris baru');
  eq(rows[1].status, 'pending', 'topup25: baris retry pending berlink');
  ok(rows[1].payment_link, 'topup25: link retry tersimpan');
  // Gagal belum pasti: timeout mempertahankan pending + kunci.
  axiosPostBehavior = async () => {
    const e = new Error('timeout of 0ms exceeded'); e.code = 'ECONNABORTED';
    throw e;
  };
  res = await invoke(customerPortal, 'post', '/topup/create', topupReq('kunci-topup-25b'));
  ok(decodeURIComponent(String(res.redirected)).includes('Status belum pasti'),
    'topup25: timeout dilaporkan belum pasti');
  rows = db.prepare('SELECT * FROM customer_topup_requests ORDER BY id').all();
  eq(rows.length, 3, 'topup25: baris timeout tercatat');
  eq(rows[2].status, 'pending', 'topup25: pending timeout dipertahankan');
  res = await invoke(customerPortal, 'post', '/topup/create', topupReq('kunci-topup-25b'));
  ok(decodeURIComponent(String(res.redirected)).includes('sudah pernah dibuat'),
    'topup25: retry kunci timeout tidak membuat ulang');
  eq(db.prepare('SELECT COUNT(*) c FROM customer_topup_requests').get().c, 3,
    'topup25: tidak ada baris dobel sesudah timeout');

  // ===== 4b. Topup seller yatim =====
  const agentPortal = require('../routes/agentPortal');
  const agentSession = { isAgent: true, agentId: 1, agentName: 'Seller Satu' };
  roleSession.stampSessionCredential(agentSession, 'agent', 1);
  const agentTopupReq = () => mockReq({
    session: agentSession, body: { amount: '50000', method: 'QRIS' },
  });
  axiosPostBehavior = async () => {
    const e = new Error('Request failed with status code 400');
    e.response = { status: 400, data: { message: 'Payment channel is not enabled' } };
    throw e;
  };
  res = await invoke(agentPortal, 'post', '/topup/create', agentTopupReq());
  eq(res.redirected, '/agent', 'topup25: seller gateway gagal kembali dashboard');
  ok(String(agentSession._msg.text).includes('Silakan coba lagi'),
    'topup25: seller gagal terbukti boleh coba lagi');
  let arows = db.prepare('SELECT * FROM agent_topup_requests ORDER BY id').all();
  eq(arows.length, 1, 'topup25: satu baris topup seller gagal');
  eq(arows[0].status, 'expired', 'topup25: pending yatim seller di-expire');
  axiosPostBehavior = async () => ({ data: { success: true, data: {
    checkout_url: 'https://gateway.example/agent', reference: 'REF-3' } } });
  res = await invoke(agentPortal, 'post', '/topup/create', agentTopupReq());
  arows = db.prepare('SELECT * FROM agent_topup_requests ORDER BY id').all();
  eq(arows.length, 2, 'topup25: retry seller membuat baris baru');
  eq(arows[1].status, 'pending', 'topup25: retry seller pending berlink');
  ok(String(res.redirected).includes('topup_id=' + arows[1].id),
    'topup25: retry seller ke topup baru');
  // Timeout seller: pending dipertahankan.
  db.prepare("UPDATE agent_topup_requests SET status='expired' WHERE id=?")
    .run(arows[1].id);
  axiosPostBehavior = async () => {
    const e = new Error('timeout'); e.code = 'ECONNABORTED'; throw e;
  };
  res = await invoke(agentPortal, 'post', '/topup/create', agentTopupReq());
  arows = db.prepare('SELECT * FROM agent_topup_requests ORDER BY id').all();
  eq(arows[arows.length - 1].status, 'pending',
    'topup25: pending seller timeout dipertahankan');
  ok(String(agentSession._msg.text).includes('Status belum pasti'),
    'topup25: timeout seller dilaporkan belum pasti');

  // ===== 5. Kasir API inventaris Admin saja =====
  const adminPortal = require('../routes/adminPortal');
  const cashierSession = { isCashier: true, cashierId: 1 };
  roleSession.stampSessionCredential(cashierSession, 'cashier', 1);
  // Guard terpusat kasir (router.use) menolak /api/inventory.
  const useLayers = (adminPortal.stack || []).filter((l) => !l.route);
  async function runUseLayers(session, reqPath) {
    const r = mockReq({ session, path: reqPath, method: 'GET',
      headers: { accept: 'application/json' } });
    const out = mockRes();
    for (const layer of useLayers) {
      if (out.finished) break;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        try {
          const v = layer.handle(r, out, done);
          if (v && typeof v.then === 'function') v.then(done, done);
          else if (out.finished) done();
        } catch (_) { done(); }
      });
    }
    return out;
  }
  res = await runUseLayers(cashierSession, '/api/inventory/item/1');
  eq(res.statusCode, 403, 'inventaris25: kasir GET /api/inventory/item 403');
  res = await runUseLayers(cashierSession, '/api/inventory/serials/1');
  eq(res.statusCode, 403, 'inventaris25: kasir GET /api/inventory/serials 403');
  const adminSession = { isAdmin: true, adminUsername: 'admin' };
  roleSession.stampSessionCredential(adminSession, 'admin', 'admin');
  res = await runUseLayers(adminSession, '/api/inventory/item/1');
  ok(!res.finished, 'inventaris25: admin lolos guard inventaris');
  // Pertahanan kedua: restrictToAdmin di rute API itu sendiri.
  res = await invoke(adminPortal, 'get', '/api/inventory/item/:id',
    mockReq({ session: cashierSession, params: { id: '1' }, path: '/api/inventory/item/1' }));
  eq(res.redirected, '/admin', 'inventaris25: rute item menolak kasir');
  res = await invoke(adminPortal, 'get', '/api/inventory/serials/:itemId',
    mockReq({ session: cashierSession, params: { itemId: '1' }, path: '/api/inventory/serials/1' }));
  eq(res.redirected, '/admin', 'inventaris25: rute serials menolak kasir');
  res = await invoke(adminPortal, 'get', '/api/inventory/serials/:itemId',
    mockReq({ session: adminSession, params: { itemId: '1' }, path: '/api/inventory/serials/1' }));
  ok(res.jsonBody && res.jsonBody.success === true,
    'inventaris25: admin tetap bisa API serials');

  console.log(`\nSEMUA LULUS audit putaran25 uang (${n} pemeriksaan)`);
})().catch((e) => { console.error(e); process.exit(1); });
