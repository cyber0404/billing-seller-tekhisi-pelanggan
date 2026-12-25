'use strict';
/** Audit putaran 27 kelompok UANG/KEAMANAN:
 * Kasir API POST /app/admin/whatsapp/send teks bebas manual lolos
 * anti-spam (kategori manual waGuard: tanpa jam tenang/pause/
 * dedupe/batas). Perbaikan:
 * - Kasir HANYA {customerId, templateKey billing|isolir|success,
 *   idempotency_key}; nomor dari DB, isi dirender server,
 *   kategori notification/payment, dedupe+batas per kasir/nomor
 *   persisten, audit aktor. Teks/nomor bebas kasir ditolak 403.
 * - Teks bebas Admin utama saja (API + live-chat web), tetap
 *   dedupe/batas/audit/idempotency.
 * - Sapu kelas sama: kasir web POST /admin/api/whatsapp/send-direct
 *   + riwayat live-chat + kendali broadcast (guard /api/whatsapp
 *   + restrictToAdmin), template/broadcast/auto-billing Admin.
 * - APK AdminCustomersFragment kasir kirim customerId+templateKey
 *   (tanpa opsi kustom, pratinjau tak bisa diedit, kunci stabil).
 * Lokal saja: DB in-memory, WA fixture, tanpa jaringan/WA asli/
 * pembayaran/build/upload/live. */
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
rawDb.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
rawDb.exec(`
  CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER DEFAULT 0);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
    email TEXT DEFAULT '', pppoe_username TEXT DEFAULT '',
    pppoe_password TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
    mac_address TEXT DEFAULT '', area TEXT DEFAULT '',
    status TEXT DEFAULT 'active', balance INTEGER DEFAULT 0,
    router_id INTEGER, package_id INTEGER, isolate_day INTEGER DEFAULT 2);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
    status TEXT DEFAULT 'unpaid', amount INTEGER DEFAULT 0,
    period_month INTEGER DEFAULT 12, period_year INTEGER DEFAULT 2026,
    qris_amount_unique INTEGER DEFAULT 0, qris_unique_code INTEGER DEFAULT 0,
    paid_at TEXT);
  CREATE TABLE cashiers (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, name TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
  CREATE TABLE technicians (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE agents (id INTEGER PRIMARY KEY, username TEXT,
    password TEXT, is_active INTEGER DEFAULT 1);
  INSERT INTO packages VALUES (1, 'Paket-20Mbps', 150000);
  INSERT INTO customers (id, name, phone, pppoe_username, status, package_id)
    VALUES (1, 'Pelanggan Satu', '081111111111', 'user-satu', 'active', 1),
           (2, 'Pelanggan Dua', '082222222222', 'user-dua', 'suspended', 1);
  INSERT INTO invoices (id, customer_id, status, amount)
    VALUES (1, 1, 'unpaid', 150000), (2, 2, 'unpaid', 150000);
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
  session_secret: 'fixture-secret-audit27',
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
  getNowLocal: () => '2026-12-24 10:00:00',
  getNowLocalISO: () => '2026-12-24T10:00:00',
  getCurrentDateInTimezone: () => new Date('2026-12-24T10:00:00'),
  getCurrentTimeInfo: () => ({ year: 2026, month: 12 }),
  parseDateInTimezone: (v) => new Date(v),
  normalizeBroadcastDelaySeconds: (v) => v,
  getBroadcastDelaySeconds: () => 15, saveBroadcastDelaySeconds: () => {},
  ensureDefaultSettings: () => {},
};
const waCalls = [];
let waBehavior = async () => ({ sent: true, success: true });
const whatsappStub = {
  DEFAULT_ISOLIR_TEMPLATE:
    'Halo {{nama}}, layanan {{paket}} terisolir. Tagihan Rp {{tagihan}} periode {{periode}}.',
  normalizeReminderTemplate: (t) => String(t || ''),
  normalizeIsolirTemplate: (t) => String(t || ''),
  normalizePaymentSuccessTemplate: (t) => String(t || ''),
  sendWhatsAppMessage: async (phone, text, options = {}) => {
    waCalls.push({ phone, text, category: options.category,
      dedupeKey: options.dedupeKey, recipientRole: options.recipientRole });
    return waBehavior(phone, text, options);
  },
  getRecentConversations: () => [],
  getChatHistory: () => [],
};
const auditCalls = [];
const auditStub = { logAuditTrail: (d) => { auditCalls.push(d); } };
const customerSvcStub = {
  strictPositiveId: (value) => {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
      const v = Number(value.trim());
      return Number.isSafeInteger(v) ? v : null;
    }
    return null;
  },
  getCustomerById: (id) => {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    return c ? { ...c, package_name: 'Paket-20Mbps', package_price: 150000 } : null;
  },
  getAllCustomers: () => db.prepare('SELECT * FROM customers').all(),
  getAllPackages: () => db.prepare('SELECT * FROM packages').all(),
};
const billingSvcStub = {
  getLatestInvoiceForCustomer: (cid) =>
    db.prepare(`SELECT * FROM invoices WHERE customer_id = ?
      ORDER BY period_year DESC, period_month DESC, id DESC LIMIT 1`)
      .get(cid) || null,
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
  if (/services\/auditTrailService$/.test(request)) return auditStub;
  if (/services\/customerService$/.test(request)) return customerSvcStub;
  if (/services\/billingService$/.test(request)) return billingSvcStub;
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

// Token API persis format server (HMAC + sidik kredensial pwdv).
function b64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function signToken(payload, role, id, secret) {
  const pwdv = b64url(crypto.createHmac('sha256', settings.session_secret)
    .update(`pwdv:${role}:${id}:${secret}`).digest()).slice(0, 32);
  const body = b64url(JSON.stringify({
    ...payload, pwdv, iat: Date.now(), exp: Date.now() + 3600e3 }));
  const sig = b64url(crypto.createHmac('sha256', settings.session_secret)
    .update(body).digest());
  return body + '.' + sig;
}
const cashierToken = signToken(
  { role: 'cashier', cashierId: 1, id: 1, username: 'kasir1', name: 'Kasir Satu' },
  'cashier', 1, 'rahasia-kasir');
const adminToken = signToken(
  { role: 'admin', id: 1, username: 'admin', name: 'Admin' },
  'admin', 1, 'rahasia-admin');

(async () => {
  const customerAPI = require('../routes/customerAPI');
  const sendWa = (token, body) => invoke(customerAPI, 'post',
    '/app/admin/whatsapp/send',
    mockReq({ method: 'POST', path: '/app/admin/whatsapp/send', body,
      headers: { authorization: 'Bearer ' + token } }));
  const waTpl = (token, id) => invoke(customerAPI, 'get',
    '/app/admin/customer/:id/wa-templates',
    mockReq({ params: { id: String(id) },
      path: '/app/admin/customer/' + id + '/wa-templates',
      headers: { authorization: 'Bearer ' + token } }));

  // ===== Kasir teks bebas ditolak, tanpa kiriman =====
  let res = await sendWa(cashierToken, { customerId: 1,
    message: 'Promo bebas dari kasir, klik tautan ini',
    idempotency_key: 'kasir-bebas-0001' });
  eq(res.statusCode, 403, 'wa27: kasir teks bebas 403');
  eq(res.jsonBody.code, 'CASHIER_WA_TEMPLATE_ONLY', 'wa27: kode template-only kasir');
  eq(waCalls.length, 0, 'wa27: teks bebas kasir tidak terkirim');

  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing',
    phone: '089999999999', idempotency_key: 'kasir-nomor-0001' });
  eq(res.statusCode, 403, 'wa27: kasir template + nomor bebas 403');
  eq(waCalls.length, 0, 'wa27: nomor bebas kasir tidak terkirim');

  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'custom',
    idempotency_key: 'kasir-custom-001' });
  eq(res.statusCode, 400, 'wa27: kasir template custom 400');
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing' });
  eq(res.statusCode, 400, 'wa27: kasir tanpa idempotency_key 400');
  eq(res.jsonBody.code, 'IDEMPOTENCY_KEY_REQUIRED', 'wa27: kode kunci wajib kasir');
  res = await sendWa(cashierToken, { templateKey: 'billing',
    idempotency_key: 'kasir-tanpa-cust' });
  eq(res.statusCode, 400, 'wa27: kasir tanpa customerId 400');
  eq(waCalls.length, 0, 'wa27: semua penolakan kasir tanpa kiriman');

  // ===== Template kasir hidup: server render =====
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing',
    idempotency_key: 'kasir-billing-01' });
  eq(res.jsonBody.success, true, 'wa27: template billing kasir terkirim');
  eq(res.jsonBody.waSent, true, 'wa27: waSent billing true');
  eq(waCalls.length, 1, 'wa27: satu kiriman billing');
  eq(waCalls[0].phone, '6281111111111', 'wa27: nomor dari DB pelanggan');
  ok(waCalls[0].text.includes('Pelanggan Satu') &&
     waCalls[0].text.includes('150.000') &&
     waCalls[0].text.includes('Paket-20Mbps'),
    'wa27: isi billing dirender server (nama/nominal/paket)');
  ok(!waCalls[0].text.includes('{{'), 'wa27: placeholder billing terisi semua');
  eq(waCalls[0].category, 'notification',
    'wa27: billing kategori notification (jam tenang/pause berlaku)');
  ok(auditCalls.some((a) => a.action === 'WA_MANUAL_SEND' &&
    a.actor_type === 'cashier' && a.actor_id === '1' &&
    a.details.templateKey === 'billing' && a.details.result === 'sent' &&
    a.details.customerId === 1),
    'wa27: audit aktor kasir template billing sent');
  ok(!JSON.stringify(auditCalls).includes('6281111111111'),
    'wa27: nomor penuh tidak masuk audit (tersamar)');

  // Idempotency kunci sama + dedupe kunci beda teks sama.
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing',
    idempotency_key: 'kasir-billing-01' });
  eq(res.jsonBody.duplicate, true, 'wa27: retry kunci sama duplicate');
  eq(waCalls.length, 1, 'wa27: retry kunci sama tidak kirim ulang');
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing',
    idempotency_key: 'kasir-billing-02' });
  eq(res.jsonBody.duplicate, true, 'wa27: template sama kunci beda dedupe');
  eq(waCalls.length, 1, 'wa27: dedupe tidak kirim ulang');

  // Audit32 lebih ketat: template isolir hanya pelanggan
  // suspended/isolated + tunggakan; pelanggan aktif ditolak 409
  // tanpa kiriman. Sesudah status suspended, template sah.
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'isolir',
    idempotency_key: 'kasir-isolir-aktif' });
  eq(res.statusCode, 409, 'wa27: isolir pelanggan aktif 409');
  eq(res.jsonBody.code, 'WA_TEMPLATE_NOT_VALID',
    'wa27: kode template isolir tidak valid');
  eq(waCalls.length, 1, 'wa27: isolir pelanggan aktif tanpa kiriman');
  rawDb.prepare("UPDATE customers SET status = 'suspended' WHERE id = 1").run();
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'isolir',
    idempotency_key: 'kasir-isolir-001' });
  eq(res.jsonBody.success, true, 'wa27: template isolir kasir terkirim');
  eq(waCalls[1].category, 'notification', 'wa27: isolir kategori notification');
  // Template lunas hanya bila ada tagihan lunas.
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'success',
    idempotency_key: 'kasir-success-belum' });
  eq(res.statusCode, 409, 'wa27: success tanpa tagihan lunas 409');
  eq(res.jsonBody.code, 'WA_TEMPLATE_NOT_VALID',
    'wa27: kode template success tidak valid');
  eq(waCalls.length, 2, 'wa27: success belum lunas tanpa kiriman');
  rawDb.prepare(`INSERT INTO invoices (id, customer_id, status, amount)
    VALUES (3, 1, 'paid', 150000)`).run();
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'success',
    idempotency_key: 'kasir-success-01' });
  eq(res.jsonBody.success, true, 'wa27: template success kasir terkirim');
  eq(waCalls[2].category, 'payment', 'wa27: success kategori payment');
  ok(waCalls[2].text.includes('LUNAS'), 'wa27: isi success template lunas');

  // Batas per kasir+nomor: 3/10 menit sudah tercapai; teks berubah
  // (nominal tagihan berubah) tetap kena batas, bukan dedupe.
  rawDb.prepare('UPDATE invoices SET amount = 175000 WHERE id = 1').run();
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing',
    idempotency_key: 'kasir-billing-03' });
  eq(res.statusCode, 429, 'wa27: kiriman ke-4 kasir ke nomor sama 429');
  eq(res.jsonBody.code, 'WA_SEND_RATE_LIMITED', 'wa27: kode batas kasir/nomor');
  ok(Number(res.headers['Retry-After']) > 0, 'wa27: Retry-After batas kasir');
  eq(waCalls.length, 3, 'wa27: batas menghentikan kiriman');
  ok(auditCalls.some((a) => a.actor_type === 'cashier' &&
    a.details.result === 'rate_limited'), 'wa27: audit rate_limited kasir');
  // Kunci yang kena batas dilepas: retry kunci sama bukan conflict.
  res = await sendWa(cashierToken, { customerId: 1, templateKey: 'billing',
    idempotency_key: 'kasir-billing-03' });
  eq(res.statusCode, 429, 'wa27: retry kunci kena batas tetap 429 bukan conflict');

  // ===== Held terbukti belum berangkat: retry kunci sama bisa =====
  waBehavior = async () => {
    const e = new Error('WA_GUARD_HELD: jam tenang');
    e.code = 'WA_GUARD_HELD'; e.heldReason = 'jam tenang 21.00-06.00 WIB';
    throw e;
  };
  res = await sendWa(cashierToken, { customerId: 2, templateKey: 'billing',
    idempotency_key: 'kasir-held-00001' });
  eq(res.statusCode, 429, 'wa27: billing kasir jam tenang ditahan 429');
  ok(String(res.jsonBody.message).includes('jam tenang'),
    'wa27: alasan held jujur ke kasir');
  waBehavior = async () => ({ sent: true, success: true });
  const beforeHeldRetry = waCalls.length;
  res = await sendWa(cashierToken, { customerId: 2, templateKey: 'billing',
    idempotency_key: 'kasir-held-00001' });
  eq(res.jsonBody.success, true, 'wa27: retry sesudah held terkirim');
  eq(waCalls.length, beforeHeldRetry + 1,
    'wa27: retry sesudah held satu kiriman');

  // ===== Uncertain: tidak boleh kirim ulang =====
  waBehavior = async () => {
    const e = new Error('WA_SEND_UNCERTAIN: timeout');
    e.code = 'WA_SEND_UNCERTAIN'; e.uncertain = true;
    throw e;
  };
  res = await sendWa(cashierToken, { customerId: 2, templateKey: 'isolir',
    idempotency_key: 'kasir-uncertain1' });
  eq(res.statusCode, 502, 'wa27: uncertain kasir 502');
  eq(res.jsonBody.uncertain, true, 'wa27: penanda uncertain kasir');
  waBehavior = async () => ({ sent: true, success: true });
  const beforeUncertainRetry = waCalls.length;
  res = await sendWa(cashierToken, { customerId: 2, templateKey: 'isolir',
    idempotency_key: 'kasir-uncertain1' });
  eq(res.jsonBody.duplicate, true, 'wa27: retry kunci uncertain duplicate');
  res = await sendWa(cashierToken, { customerId: 2, templateKey: 'isolir',
    idempotency_key: 'kasir-uncertain2' });
  eq(res.jsonBody.duplicate, true, 'wa27: kunci beda sesudah uncertain dedupe');
  eq(waCalls.length, beforeUncertainRetry,
    'wa27: uncertain tidak pernah dikirim ulang');

  // ===== Admin teks bebas + template tetap hidup =====
  const beforeAdmin = waCalls.length;
  res = await sendWa(adminToken, { phone: '083333333333',
    message: 'Halo, ini Admin Gobes Net.',
    idempotency_key: 'admin-bebas-0001' });
  eq(res.jsonBody.success, true, 'wa27: teks bebas Admin terkirim');
  eq(waCalls[beforeAdmin].category, 'manual', 'wa27: teks bebas Admin kategori manual');
  eq(waCalls[beforeAdmin].phone, '6283333333333', 'wa27: nomor bebas Admin ternormalisasi');
  res = await sendWa(adminToken, { phone: '083333333333',
    message: 'Halo, ini Admin Gobes Net.',
    idempotency_key: 'admin-bebas-0001' });
  eq(res.jsonBody.duplicate, true, 'wa27: retry teks bebas Admin duplicate');
  res = await sendWa(adminToken, { phone: '083333333333',
    message: 'Halo, ini Admin Gobes Net.',
    idempotency_key: 'admin-bebas-0002' });
  eq(res.jsonBody.duplicate, true, 'wa27: teks sama Admin dedupe 30 detik');
  eq(waCalls.length, beforeAdmin + 1, 'wa27: teks bebas Admin hanya terkirim sekali');
  ok(auditCalls.some((a) => a.actor_type === 'admin' &&
    a.details.result === 'sent'), 'wa27: audit aktor Admin teks bebas');
  rawDb.prepare(`INSERT INTO invoices (id, customer_id, status, amount)
    VALUES (4, 2, 'paid', 150000)`).run();
  res = await sendWa(adminToken, { customerId: 2, templateKey: 'success',
    idempotency_key: 'admin-success-01' });
  eq(res.jsonBody.success, true, 'wa27: template success Admin terkirim');

  // ===== Pratinjau template per peran =====
  res = await waTpl(cashierToken, 1);
  eq(res.jsonBody.data.freeTextAllowed, false, 'wa27: pratinjau kasir freeTextAllowed false');
  ok(!('custom' in res.jsonBody.data.templates),
    'wa27: pratinjau kasir tanpa template custom');
  eq(res.jsonBody.data.templateKeys, ['billing', 'isolir', 'success'],
    'wa27: templateKeys kasir tiga template');
  eq(res.jsonBody.data.templateValidity.billing.valid, true,
    'wa27: pratinjau billing valid (ada tunggakan)');
  eq(res.jsonBody.data.templateValidity.isolir.valid, true,
    'wa27: pratinjau isolir valid (suspended + tunggakan)');
  eq(res.jsonBody.data.templateValidity.success.valid, true,
    'wa27: pratinjau success valid (ada tagihan lunas)');
  ok(res.jsonBody.data.templates.isolir.length > 0,
    'wa27: pratinjau isolir valid berisi teks server');
  res = await waTpl(adminToken, 1);
  eq(res.jsonBody.data.freeTextAllowed, true, 'wa27: pratinjau Admin freeTextAllowed true');
  ok('custom' in res.jsonBody.data.templates, 'wa27: pratinjau Admin ada custom');

  // ===== Unit guard: batas aktor/nomor + settle =====
  const guard = require('../utils/waManualSendGuard');
  const claim = (extra) => guard.claimWaManualSend(db, {
    actorKey: 'cashier:99', actorRole: 'cashier', actorId: '99',
    phone: '6284444444444', dedupeKey: 'unit-' + Math.random(),
    limits: { actorPerHour: 2, phonePerHour: 10, actorPhonePer10Min: 10 },
    ...extra });
  const c1 = claim({ dedupeKey: 'unit-a' });
  ok(c1.ok, 'guard27: klaim pertama ok');
  eq(claim({ dedupeKey: 'unit-a' }).duplicate, true,
    'guard27: dedupe pending menahan klaim sama');
  guard.settleWaManualSend(db, c1.id, 'failed');
  const c2 = claim({ dedupeKey: 'unit-a' });
  ok(c2.ok, 'guard27: gagal terbukti melepas dedupe');
  guard.settleWaManualSend(db, c2.id, 'sent');
  const c3 = claim({ dedupeKey: 'unit-b' });
  ok(c3.ok, 'guard27: klaim kedua dalam batas aktor');
  guard.settleWaManualSend(db, c3.id, 'uncertain');
  eq(claim({ dedupeKey: 'unit-c' }).rateLimited, true,
    'guard27: batas per aktor/jam (sent+uncertain terhitung)');

  // ===== Web admin: live-chat teks bebas Admin saja =====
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
  const beforeWeb = waCalls.length;
  res = await invoke(adminPortal, 'post', '/api/whatsapp/send-direct',
    mockReq({ session: cashierSession(), method: 'POST',
      path: '/api/whatsapp/send-direct',
      body: { phone: '085555555555', message: 'bebas dari kasir web' } }));
  eq(res.redirected, '/admin', 'web27: kasir send-direct ditolak restrictToAdmin');
  eq(waCalls.length, beforeWeb, 'web27: teks bebas kasir web tidak terkirim');
  res = await invoke(adminPortal, 'post', '/api/whatsapp/send-direct',
    mockReq({ session: adminSession(), method: 'POST',
      path: '/api/whatsapp/send-direct',
      body: { phone: '085555555555', message: 'Halo dari live chat Admin',
        idempotency_key: 'web-live-chat-01' } }));
  eq(res.jsonBody.success, true, 'web27: live-chat Admin terkirim');
  eq(waCalls.length, beforeWeb + 1, 'web27: satu kiriman live-chat Admin');
  res = await invoke(adminPortal, 'post', '/api/whatsapp/send-direct',
    mockReq({ session: adminSession(), method: 'POST',
      path: '/api/whatsapp/send-direct',
      body: { phone: '085555555555', message: 'Halo dari live chat Admin',
        idempotency_key: 'web-live-chat-01' } }));
  eq(res.jsonBody.duplicate, true, 'web27: retry live-chat duplicate');
  eq(waCalls.length, beforeWeb + 1, 'web27: live-chat tidak dobel');
  ok(auditCalls.some((a) => a.actor_type === 'admin' &&
    a.details.source === 'live_chat_web' && a.details.result === 'sent'),
    'web27: audit aktor live-chat web');

  // ===== Sapu sumber kelas sama =====
  const adminSrc = read('routes/adminPortal.js');
  ok(adminSrc.includes('api\\/whatsapp\\/(send-direct|conversations|messages|broadcast-status'),
    'sapu27: guard kasir menjangkau /api/whatsapp kirim/riwayat/broadcast');
  for (const route of ['/whatsapp/live-chat', '/api/whatsapp/conversations',
    '/api/whatsapp/messages', '/api/whatsapp/send-direct',
    '/whatsapp/templates', '/whatsapp/broadcast',
    '/api/whatsapp/broadcast-pause', '/whatsapp/auto-billing']) {
    const line = adminSrc.split('\n').find((l) =>
      l.includes(`'${route}'`) && l.includes('router.'));
    ok(line && line.includes('restrictToAdmin'),
      `sapu27: ${route} restrictToAdmin`);
  }
  ok(/router\.post\('\/whatsapp\/test-fonnte'.*restrictToAdmin/.test(adminSrc),
    'sapu27: test-fonnte teks bebas Admin saja');
  for (const f of ['routes/agentPortal.js', 'routes/collectorPortal.js',
    'routes/techPortal.js']) {
    ok(!read(f).includes("category: 'manual'"),
      `sapu27: ${f} tanpa WA manual teks bebas`);
  }
  const apiSrc = read('routes/customerAPI.js');
  ok(apiSrc.includes('CASHIER_WA_TEMPLATE_ONLY') &&
     apiSrc.includes("category = templateKey === 'success' ? 'payment' : 'notification'"),
    'sapu27: API kasir template-only kategori notification/payment');

  // ===== APK AdminCustomersFragment =====
  const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt');
  ok(apk.includes('val cashierWa = isCashier()') &&
     apk.includes('keyListener = null'),
    'apk27: kasir pratinjau template tidak bisa diedit');
  ok(apk.includes('put("customerId", customerId)') &&
     apk.includes('put("templateKey", templateKey)'),
    'apk27: kirim customerId+templateKey');
  ok(apk.includes('PendingSubmit.keyFor(') &&
     apk.includes('put("idempotency_key", idempotencyKey)'),
    'apk27: kunci idempotency stabil dialog WA');
  const cashierOptions = apk.slice(apk.indexOf('val baseOptions = listOf('),
    apk.indexOf('val layout = LinearLayout', apk.indexOf('val baseOptions = listOf(')));
  ok(cashierOptions.includes('Konfirmasi Pembayaran Lunas') &&
     cashierOptions.includes('val templateOptions = if (cashierWa) baseOptions') &&
     cashierOptions.indexOf('Pesan Kustom') >
       cashierOptions.indexOf('else baseOptions +'),
    'apk27: opsi kustom hanya cabang Admin');
  const waFragment = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminWhatsAppFragment.kt');
  ok(waFragment.includes('apk-wa-test-'),
    'apk27: tes WA Admin berkunci idempotency');
  ok(read('views/admin/whatsapp_live_chat.ejs').includes('web-live-chat-'),
    'web27: live-chat web mengirim idempotency_key');

  console.log(`\nSEMUA LULUS audit putaran27 uang (${n} pemeriksaan)`);
})().catch((e) => { console.error(e); process.exit(1); });
