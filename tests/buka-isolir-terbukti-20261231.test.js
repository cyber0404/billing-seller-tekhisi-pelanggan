'use strict';
/* Buka isolir sesudah lunas wajib terbukti di MikroTik
   (laporan Imam 31 Des: lunas WA terkirim, MikroTik tidak
   reconnect). Fixture MikroTik palsu + service asli, tanpa
   bayar/isolir/WA/MikroTik asli.
   node tests/buka-isolir-terbukti-20261231.test.js */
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
  reset() { this.secrets.clear(); this.sessions = []; this.failKick = false; this.failSet = false; },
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
      if (kv.profile !== undefined) {
        if (kv.profile === 'PaketTidakAda') throw new Error('fixture: profil tidak ada di MikroTik');
        s.profile = kv.profile;
      }
      if (kv.disabled !== undefined) s.disabled = kv.disabled;
      return [];
    }
    if (cmd === '/ppp/active/print') {
      return mt.sessions.filter((s) => !kv.name || s.name === kv.name)
        .map((s) => ({ ...s }));
    }
    if (cmd === '/ppp/active/remove') {
      if (mt.failKick) throw new Error('fixture: kick gagal');
      mt.sessions = mt.sessions.filter((s) => s['.id'] !== kv['.id']);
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
const addCustomer = (id, status, username, autoIsolate = 1) => {
  db.prepare(`INSERT INTO customers (id, name, package_id, router_id,
    pppoe_username, status, auto_isolate) VALUES (?, ?, 1, 1, ?, ?, ?)`)
    .run(id, 'Pelanggan ' + id, username, status, autoIsolate);
};
const addInvoice = (id, customerId, month, year, status = 'unpaid') => {
  db.prepare(`INSERT INTO invoices (id, customer_id, period_month,
    period_year, amount, status) VALUES (?, ?, ?, ?, 150000, ?)`)
    .run(id, customerId, month, year, status);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'multi_router_mode') return 'disabled';
    if (key === 'isolir_day') return 2;
    if (key === 'whatsapp_enabled') return false;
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
  /* 1. DB aktif, MikroTik masih profil isolir -> diperbaiki+kick */
  mt.reset(); addCustomer(1, 'active', 'user1');
  mt.addSecret('user1', 'isolir', false); mt.addSession('user1');
  const r1 = await customerSvc.activateCustomer(1);
  eq(r1.activated, true, '1 DB aktif profil isolir: aktivasi terbukti');
  eq(mt.secrets.get('user1').profile, 'Paket20', '1 profil kembali ke paket');
  eq(mt.sessions.length, 0, '1 sesi isolir diputus (reconnect)');

  /* 2. DB terisolir, profil sudah benar, sesi isolir jalan -> kick */
  mt.reset(); addCustomer(2, 'suspended', 'user2');
  mt.addSecret('user2', 'Paket20', false); mt.addSession('user2');
  const r2 = await customerSvc.activateCustomer(2);
  eq(r2.activated, true, '2 terisolir profil benar: aktivasi terbukti');
  eq(mt.sessions.length, 0, '2 sesi isolir tetap diputus walau profil benar');

  /* 3. Kick gagal -> belum berhasil + penanda retry, lalu pulih */
  mt.reset(); addCustomer(3, 'suspended', 'user3');
  mt.addSecret('user3', 'isolir', false); mt.addSession('user3');
  mt.failKick = true;
  const r3 = await customerSvc.activateCustomer(3);
  eq(r3.activated, false, '3 kick gagal tidak dinyatakan berhasil');
  eq(r3.mikrotikOk, false, '3 mikrotikOk jujur false');
  eq(customerSvc.hasMikrotikRetry('aktivasi', 3), true, '3 penanda retry tercatat');
  mt.failKick = false;
  const r3b = await customerSvc.retryActivateMikrotik(3);
  eq(r3b.activated, true, '3 retry sesudah pulih berhasil');
  eq(mt.sessions.length, 0, '3 sesi terputus pada retry');
  eq(customerSvc.hasMikrotikRetry('aktivasi', 3), false, '3 penanda bersih');

  /* 4. Secret disabled (bekas Nonaktif) -> dihidupkan lagi */
  mt.reset(); addCustomer(4, 'suspended', 'user4');
  mt.addSecret('user4', 'isolir', true);
  const r4 = await customerSvc.activateCustomer(4);
  eq(r4.activated, true, '4 secret disabled: aktivasi terbukti');
  eq(mt.secrets.get('user4').disabled, 'false', '4 disabled=no terbukti');
  eq(mt.secrets.get('user4').profile, 'Paket20', '4 profil paket terbukti');

  /* 5. Profil paket tidak ada di MikroTik -> gagal jujur+retry */
  mt.reset(); addCustomer(5, 'active', 'user5');
  db.prepare("UPDATE packages SET name='PaketTidakAda' WHERE id=1").run();
  mt.addSecret('user5', 'isolir', false); mt.addSession('user5');
  const r5 = await customerSvc.activateCustomer(5);
  eq(r5.activated, false, '5 profil paket tidak ada: tidak sukses palsu');
  eq(customerSvc.hasMikrotikRetry('aktivasi', 5), true, '5 penanda retry tercatat');
  db.prepare("UPDATE packages SET name='Paket20' WHERE id=1").run();
  customerSvc.clearMikrotikRetry
    ? customerSvc.clearMikrotikRetry('aktivasi', 5)
    : db.prepare("DELETE FROM app_settings WHERE key='aktivasi_mikrotik_retry:5'").run();

  /* 6a. Lunas jalur pusat: DB aktif + profil isolir -> reconnect */
  mt.reset(); addCustomer(6, 'active', 'user6');
  mt.addSecret('user6', 'isolir', false); mt.addSession('user6');
  addInvoice(61, 6, 12, 2026);
  const p6 = billingSvc.markAsPaid(61, 'Kasir Fixture', 'cash');
  eq(p6.changes, 1, '6a cash lunas tercatat');
  await sleep(300);
  eq(mt.secrets.get('user6').profile, 'Paket20', '6a sesudah lunas profil paket');
  eq(mt.sessions.length, 0, '6a sesudah lunas sesi isolir diputus');

  /* 6b. Lunas normal aktif: sesi normal TIDAK diputus */
  mt.reset(); addCustomer(7, 'active', 'user7');
  mt.addSecret('user7', 'Paket20', false); mt.addSession('user7');
  addInvoice(71, 7, 1, 2027);
  billingSvc.markAsPaid(71, 'Barcode Fixture', 'qr');
  await sleep(300);
  eq(mt.sessions.length, 1, '6b bayar bulan depan sesi normal tidak diputus');

  /* 6c. Nonaktif bayar: tidak dibuka pembayaran */
  mt.reset(); addCustomer(8, 'inactive', 'user8');
  mt.addSecret('user8', 'isolir', true);
  addInvoice(81, 8, 12, 2026);
  billingSvc.markAsPaid(81, 'Kasir Fixture', 'cash');
  await sleep(300);
  eq(mt.secrets.get('user8').disabled, 'true', '6c Nonaktif tidak dibuka pembayaran');
  eq(db.prepare('SELECT status FROM customers WHERE id=8').get().status,
    'inactive', '6c status Nonaktif tetap');

  /* 6d. Tunggakan jatuh tempo lain menahan buka isolir */
  mt.reset(); addCustomer(9, 'suspended', 'user9');
  mt.addSecret('user9', 'isolir', false); mt.addSession('user9');
  addInvoice(91, 9, 11, 2026); addInvoice(92, 9, 12, 2026);
  billingSvc.markAsPaid(92, 'Kasir Fixture', 'cash');
  await sleep(300);
  eq(mt.secrets.get('user9').profile, 'isolir',
    '6d tunggakan jatuh tempo lain menahan buka isolir');

  /* 6e. Bebas Isolir terisolir manual, lunas -> dibuka */
  mt.reset(); addCustomer(10, 'suspended', 'user10', 0);
  mt.addSecret('user10', 'isolir', false); mt.addSession('user10');
  addInvoice(101, 10, 12, 2026);
  billingSvc.markAsPaid(101, 'Seller Fixture', 'seller');
  await sleep(300);
  eq(mt.secrets.get('user10').profile, 'Paket20', '6e Bebas manual dibuka sesudah lunas');
  eq(mt.sessions.length, 0, '6e sesi isolir diputus');

  /* ensurePppoeActive langsung: secret tidak ada -> throw */
  mt.reset();
  let threw = false;
  try { await mikrotikSvc.ensurePppoeActive('tidakada', 'Paket20', 1); }
  catch (_) { threw = true; }
  ok(threw, 'secret tidak ada di MikroTik = gagal jujur');

  /* Statik: retry menit + pintu pusat */
  const cron = fs.readFileSync(path.join(root, 'services/cronService.js'), 'utf8');
  ok(cron.includes("scheduleJob('2-59/5 * * * *', runActivateRetry)"),
    'cron retry buka isolir tiap 5 menit');
  ok(cron.includes("scheduleJob('15 * * * *', () => runAutoIsolate('catchup'))"),
    'cron catchup per jam tidak berkurang');

  console.log(`\n${n} pemeriksaan buka isolir terbukti lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
