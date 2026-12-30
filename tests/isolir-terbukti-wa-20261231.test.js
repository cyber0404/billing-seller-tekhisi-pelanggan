'use strict';
/* Isolir manual/auto wajib terbukti reconnect + WA isolir
   (laporan Imam 31 Des 03.14: profil pindah isolir, user
   tidak reconnect, WA isolir tidak ada). Patokan AliJaya +
   WA dulu. Fixture palsu, tanpa isolir/WA/MikroTik asli.
   node tests/isolir-terbukti-wa-20261231.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };

/* ---------- MikroTik palsu (state secret + sesi) ---------- */
const mt = {
  secrets: new Map(), sessions: [], failKick: false, failSet: false,
  profiles: [{ '.id': '*p1', name: 'isolir', 'on-up': '', 'on-down': '' },
    { '.id': '*p2', name: 'Paket20', 'on-up': '', 'on-down': '' }],
  order: [], reconnectOnKick: false,
  reset() { this.secrets.clear(); this.sessions = []; this.failKick = false;
    this.failSet = false; this.order = []; this.reconnectOnKick = false;
    this.profiles[0]['on-up'] = ''; this.profiles[0]['on-down'] = ''; },
  addSecret(name, profile, disabled) {
    this.secrets.set(name, { '.id': '*1', name, profile, disabled: disabled ? 'true' : 'false' });
  },
  addSession(name) { this.sessions.push({ '.id': '*s' + (this.sessions.length + 1), name }); },
};
class FakeRouterOSClient {
  constructor() {
    this.rosApi = { write: async (words) => this.handle(words) };
  }
  on() {}
  async connect() {}
  async close() {}
  handle(words) {
    const cmd = words[0];
    const kv = {};
    for (const w of words.slice(1)) {
      const m = w.match(/^([?=])([^=]+)=(.*)$/);
      if (m) kv[m[2]] = m[3];
    }
    if (cmd === '/ppp/secret/print') {
      const rows = [...mt.secrets.values()]
        .filter((s) => !kv.name || s.name === kv.name);
      return rows.map((s) => ({ ...s }));
    }
    if (cmd === '/ppp/secret/set') {
      if (mt.failSet) throw new Error('fixture: set secret gagal');
      const s = [...mt.secrets.values()].find((x) => x['.id'] === kv['.id']);
      if (!s) throw new Error('fixture: secret tidak ada');
      if (kv.profile !== undefined) mt.order.push('profile:' + kv.profile);
      if (kv.profile !== undefined) {
        if (kv.profile === 'PaketTidakAda') throw new Error('fixture: profil tidak ada di MikroTik');
        s.profile = kv.profile;
      }
      if (kv.disabled !== undefined) s.disabled = kv.disabled;
      return [];
    }
    if (cmd === '/ppp/profile/print') return mt.profiles.map((x) => ({ ...x }));
    if (cmd === '/ppp/profile/set') {
      const pr = mt.profiles.find((x) => x['.id'] === kv['.id']);
      if (!pr) throw new Error('fixture: profil tidak ada');
      if (kv['on-up'] !== undefined) pr['on-up'] = kv['on-up'];
      if (kv['on-down'] !== undefined) pr['on-down'] = kv['on-down'];
      mt.order.push('hook');
      return [];
    }
    if (cmd === '/ppp/active/print') {
      return mt.sessions.filter((s) => !kv.name || s.name === kv.name)
        .map((s) => ({ ...s }));
    }
    if (cmd === '/ppp/active/remove') {
      if (mt.failKick) throw new Error('fixture: kick gagal');
      const gone = mt.sessions.find((s) => s['.id'] === kv['.id']);
      mt.sessions = mt.sessions.filter((s) => s['.id'] !== kv['.id']);
      mt.order.push('kick');
      if (mt.reconnectOnKick && gone) {
        mt.sessions.push({ '.id': '*baru' + Date.now(), name: gone.name });
      }
      return [];
    }
    throw new Error('fixture: perintah tidak dikenal ' + cmd);
  }
}

/* ---------- DB fixture ---------- */
const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-31 03:00:00');
let depth = 0;
db.transaction = (fn) => (...args) => {
  const sp = 'sp' + (++depth);
  db.exec('SAVEPOINT ' + sp);
  try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
  catch (e) {
    try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {}
    throw e;
  }
};
db.exec(`
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, host TEXT, port INTEGER,
  user TEXT, password TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT DEFAULT '');
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
  promo_cycles INTEGER DEFAULT 0, prorate_first_invoice INTEGER DEFAULT 0,
  speed_down INTEGER DEFAULT 0, speed_up INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT DEFAULT '',
  package_id INTEGER, router_id INTEGER, olt_id INTEGER, odp_id INTEGER,
  pppoe_username TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
  status TEXT DEFAULT 'active', expired_at TEXT, auto_isolate INTEGER DEFAULT 1,
  isolate_day INTEGER DEFAULT 2, connection_type TEXT DEFAULT 'pppoe',
  static_ip TEXT DEFAULT '', mac_address TEXT DEFAULT '',
  hotspot_username TEXT DEFAULT '', hotspot_password TEXT DEFAULT '',
  hotspot_profile TEXT DEFAULT '', balance INTEGER DEFAULT 0,
  no_broadcast_tagihan INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  status TEXT DEFAULT 'unpaid', paid_at TEXT, paid_by_name TEXT, notes TEXT,
  qris_unique_code INTEGER, qris_amount_unique INTEGER,
  created_at TEXT DEFAULT '2026-12-01 09:00:00');
INSERT INTO routers (id, name, host, port, user, password)
  VALUES (1, 'Router Fixture', '10.0.0.1', 8728, 'fixture', 'fixture');
INSERT INTO packages (id, name, price) VALUES (1, 'Paket20', 150000);
`);
db.getAppSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : def;
};
db.saveAppSetting = (key, value) => {
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, (NOW_LOCAL()))')
    .run(key, typeof value === 'string' ? value : JSON.stringify(value));
};
const addCustomer = (id, status, username, autoIsolate = 1, phone = '') => {
  db.prepare(`INSERT INTO customers (id, name, phone, package_id, router_id,
    pppoe_username, status, auto_isolate) VALUES (?, ?, ?, 1, 1, ?, ?, ?)`)
    .run(id, 'Pelanggan ' + id, phone, username, status, autoIsolate);
};
const addInvoice = (id, customerId, month, year, status = 'unpaid') => {
  db.prepare(`INSERT INTO invoices (id, customer_id, period_month,
    period_year, amount, status) VALUES (?, ?, ?, ?, 150000, ?)`)
    .run(id, customerId, month, year, status);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let quietForced = false;
const waSent = [];
const whatsappStub = {
  DEFAULT_ISOLIR_TEMPLATE: 'template-isolir-fixture',
  normalizeIsolirTemplate: (t) => t,
  renderIsolirTemplate: (t, v) =>
    `Kak ${v.nama}, layanan terisolir. Tagihan Rp ${v.tagihan} periode ${v.periode}.`,
  formatUnpaidInvoicesSummary: (invs) => {
    const total = (invs || []).reduce((s, i) => s + Number(i.amount || 0), 0);
    return { totalAmount: total, totalAmountStr: total.toLocaleString('id-ID'),
      periodText: (invs || []).map((i) => i.period_month + '/' + i.period_year).join(', '),
      isMultiple: (invs || []).length > 1, breakdownText: '' };
  },
  sendWhatsAppMessage: async (phone, text, options) => {
    waSent.push({ phone, text, options, order: [...mt.order] });
    mt.order.push('wa');
    return { sent: true, success: true };
  },
};
const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'multi_router_mode') return 'disabled';
    if (key === 'isolir_day') return 2;
    if (key === 'whatsapp_enabled') return true;
    if (key === 'wa_guard_quiet_disabled') return !quietForced;
    if (key === 'wa_guard_quiet_start') return 0;
    if (key === 'wa_guard_quiet_end') return '23:59';
    if (key === 'public_base_url') return 'https://www.gobes.my.id';
    if (key === 'qris_static_payload') return '';
    if (key === 'company_header') return 'GOBESNET';
    return def;
  },
  getSettingsWithCache: () => ({}),
  getCurrentDateInTimezone: () => new Date(2026, 11, 31, 3, 0, 0),
  getWibNow: () => new Date(2026, 11, 31, 3, 0, 0),
  getWibDateString: () => '2026-12-31',
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'routeros-client') return { RouterOSClient: FakeRouterOSClient };
  if (request === 'net') {
    return { connect: () => {
      const s = new EventEmitter();
      s.setTimeout = () => {}; s.destroy = () => {};
      process.nextTick(() => s.emit('connect'));
      return s;
    } };
  }
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  if (/soundboxService$/.test(request)) return { queueSoundboxEvent() {} };
  if (/services\/whatsappService$/.test(request) ||
      request === './whatsappService') return whatsappStub;
  if (/paymentNotifyService$/.test(request)) {
    return { notifyPaymentAdmin() {}, rupiah: (v) => 'Rp' + v };
  }
  if (/auditTrailService$/.test(request)) return { logAuditTrail() {} };
  if (/metaWhatsappService$|fonnteWhatsappService$/.test(request)) return {};
  return origLoad.apply(this, arguments);
};

const mikrotikSvc = require('../services/mikrotikService');
const customerSvc = require('../services/customerService');
const billingSvc = require('../services/billingService');

(async () => {
  const statusOf = (id) => db.prepare(
    'SELECT status FROM customers WHERE id=?').get(id).status;

  /* 1. Manual, ada tunggakan, di luar jam tenang: WA dulu,
        hook, profil isolir, sesi diputus. */
  mt.reset(); waSent.length = 0; quietForced = false;
  addCustomer(1, 'active', 'user1', 1, '081200000001');
  addInvoice(11, 1, 12, 2026);
  mt.addSecret('user1', 'Paket20', false); mt.addSession('user1');
  const r1 = await customerSvc.suspendCustomer(1, { manual: true });
  eq(r1.isolated, true, '1 manual isolir terbukti');
  eq(mt.secrets.get('user1').profile, 'isolir', '1 profil isolir');
  eq(mt.sessions.length, 0, '1 sesi lama diputus reconnect');
  eq(waSent.length, 1, '1 WA isolir terkirim');
  ok(mt.order.indexOf('wa') < mt.order.indexOf('profile:isolir'),
    '1 WA dulu baru profil isolir');
  ok(mt.order.indexOf('hook') < mt.order.indexOf('profile:isolir'),
    '1 hook address-list sebelum profil/kick');
  ok(/WA isolir terkirim/.test(r1.message), '1 pesan hasil menyebut WA terkirim');

  /* 2. Manual TANPA tunggakan (tes Imam): WA tetap ada,
        pesan jujur tanpa klaim tunggakan. */
  mt.reset(); waSent.length = 0;
  addCustomer(2, 'active', 'user2', 1, '081200000002');
  mt.addSecret('user2', 'Paket20', false); mt.addSession('user2');
  const r2 = await customerSvc.suspendCustomer(2, { manual: true });
  eq(r2.isolated, true, '2 manual tanpa tunggakan isolir terbukti');
  eq(waSent.length, 1, '2 WA isolir manual tetap terkirim');
  ok(!/Tagihan Rp 0/.test(waSent[0].text), '2 WA manual tanpa klaim tunggakan Rp0');
  eq(mt.sessions.length, 0, '2 sesi diputus');

  /* 3. Manual jam tenang: kategori manual lolos, WA+isolir jalan. */
  mt.reset(); waSent.length = 0; quietForced = true;
  addCustomer(3, 'active', 'user3', 1, '081200000003');
  mt.addSecret('user3', 'Paket20', false); mt.addSession('user3');
  const r3 = await customerSvc.suspendCustomer(3, { manual: true });
  eq(r3.isolated, true, '3 manual jam tenang isolir jalan');
  eq(waSent.length, 1, '3 WA manual lolos jam tenang');
  quietForced = false;

  /* 4. Auto jam tenang: WA ditahan, isolir DITAHAN, profil utuh. */
  mt.reset(); waSent.length = 0; quietForced = true;
  addCustomer(4, 'active', 'user4', 1, '081200000004');
  addInvoice(41, 4, 12, 2026);
  mt.addSecret('user4', 'Paket20', false); mt.addSession('user4');
  const r4 = await customerSvc.suspendCustomer(4);
  eq(r4.isolated, false, '4 auto jam tenang isolir ditahan');
  eq(mt.secrets.get('user4').profile, 'Paket20', '4 profil tidak diubah sebelum WA');
  eq(mt.sessions.length, 1, '4 sesi tidak diputus sebelum WA');
  eq(waSent.length, 0, '4 WA auto tidak terkirim jam tenang');
  quietForced = false;

  /* 5. Profil SUDAH isolir, sesi normal jalan (retry/manual
        kedua): sesi tetap diputus, bukan klaim palsu. */
  mt.reset(); waSent.length = 0;
  addCustomer(5, 'suspended', 'user5', 1, '081200000005');
  addInvoice(51, 5, 12, 2026);
  mt.addSecret('user5', 'isolir', false); mt.addSession('user5');
  const r5 = await customerSvc.suspendCustomer(5, { manual: true });
  eq(r5.isolated, true, '5 manual ulang isolir terbukti');
  eq(mt.sessions.length, 0, '5 sesi normal diputus walau profil sudah isolir');
  eq(waSent.length, 1, '5 WA manual ulang terkirim');

  /* 6. Kick gagal: belum terisolir, penanda retry, lalu pulih
        dan retry benar-benar memutus sesi. */
  mt.reset(); waSent.length = 0;
  addCustomer(6, 'active', 'user6', 1, '081200000006');
  addInvoice(61, 6, 12, 2026);
  mt.addSecret('user6', 'Paket20', false); mt.addSession('user6');
  mt.failKick = true;
  const r6 = await customerSvc.suspendCustomer(6, { manual: true });
  eq(r6.isolated, false, '6 kick gagal tidak diklaim terisolir');
  eq(customerSvc.hasMikrotikRetry('isolir', 6), true, '6 penanda retry isolir');
  eq(mt.sessions.length, 1, '6 sesi masih jalan saat kick gagal');
  mt.failKick = false;
  const r6b = await customerSvc.retrySuspendMikrotik(6);
  eq(r6b.isolated, true, '6 retry isolir berhasil');
  eq(mt.sessions.length, 0, '6 retry memutus sesi walau profil sudah isolir');
  eq(customerSvc.hasMikrotikRetry('isolir', 6), false, '6 penanda bersih');

  /* 7. Sesi banyak + reconnect seketika id baru = berhasil. */
  mt.reset();
  mt.addSecret('user7', 'Paket20', false);
  mt.addSession('user7'); mt.addSession('user7'); mt.addSession('lain');
  mt.reconnectOnKick = true;
  const r7 = await mikrotikSvc.ensurePppoeIsolated('user7', 'isolir', 1);
  eq(r7.kicked, 2, '7 dua sesi user7 diputus');
  ok(mt.sessions.some((s) => s.name === 'lain'), '7 sesi user lain tidak disentuh');
  ok(mt.sessions.filter((s) => s.name === 'user7').length >= 1,
    '7 reconnect sesi baru profil isolir diterima');

  /* 8. Secret tidak ada / router salah: gagal jujur. */
  mt.reset();
  let threw = false;
  try { await mikrotikSvc.ensurePppoeIsolated('tidakada', 'isolir', 1); }
  catch (_) { threw = true; }
  ok(threw, '8 secret tidak ada = gagal jujur');

  /* 9. Bebas Isolir auto tidak kena; sudah bayar auto tidak kena. */
  mt.reset(); waSent.length = 0;
  addCustomer(9, 'active', 'user9', 0, '081200000009');
  addInvoice(91, 9, 12, 2026);
  mt.addSecret('user9', 'Paket20', false); mt.addSession('user9');
  const r9 = await customerSvc.suspendCustomer(9);
  eq(r9.isolated, false, '9 Bebas tidak kena auto isolir');
  eq(mt.secrets.get('user9').profile, 'Paket20', '9 profil Bebas utuh');
  addCustomer(10, 'active', 'user10', 1, '081200000010');
  mt.addSecret('user10', 'Paket20', false); mt.addSession('user10');
  const r10 = await customerSvc.suspendCustomer(10);
  eq(r10.isolated, false, '10 sudah bayar tidak kena auto isolir');
  eq(mt.sessions.filter((s) => s.name === 'user10').length, 1,
    '10 sesi sudah bayar tidak diputus');

  /* 10. Nomor WA kosong manual: isolir ditahan jujur. */
  mt.reset(); waSent.length = 0;
  addCustomer(11, 'active', 'user11', 1, '');
  mt.addSecret('user11', 'Paket20', false); mt.addSession('user11');
  const r11 = await customerSvc.suspendCustomer(11, { manual: true });
  eq(r11.isolated, false, '11 nomor kosong isolir ditahan');
  eq(mt.secrets.get('user11').profile, 'Paket20', '11 profil utuh tanpa WA');
  ok(/WA isolir belum terkirim/.test(r11.message), '11 pesan jujur WA belum terkirim');

  /* Statik: retry 5 menit isolir, cron tanggal 2 utuh. */
  const cron = fs.readFileSync(path.join(root, 'services/cronService.js'), 'utf8');
  ok(cron.includes("listMikrotikRetryIds('isolir')") &&
     cron.includes("scheduleJob('2-59/5 * * * *', runActivateRetry)"),
    'cron retry isolir tiap 5 menit');
  ok(cron.includes("scheduleJob('0 12 * * *', () => runAutoIsolate('postpaid'))"),
    'cron auto isolir 12.00 tidak berkurang');
  const sh = fs.readFileSync(path.join(root, 'services/selfHealingService.js'), 'utf8');
  ok(!sh.includes('isolateCustomerPppoe(') && sh.includes('ensurePppoeIsolated'),
    'self-healing isolir fungsi nyata terbukti');

  console.log(`\n${n} pemeriksaan isolir terbukti + WA lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
