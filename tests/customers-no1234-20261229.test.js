'use strict';
/* Imam 29 Des 2026 no.1-4: retry isolir Bebas/sudah bayar tidak
   kena, Nonaktif offline putus layanan, WA dulu baru isolir,
   default isolir tanggal 2 kecuali request. Fixture lokal:
   tanpa live/WA asli/MikroTik/pembayaran. */
const assert = require('assert');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-29 12:00:00');
let depth = 0;
db.transaction = (fn) => (...args) => {
  const sp = 'sp' + (++depth);
  db.exec('SAVEPOINT ' + sp);
  try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
  catch (e) { try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {} throw e; }
};
db.exec(`
CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, node_kind TEXT DEFAULT '');
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
  promo_price INTEGER, promo_cycles INTEGER DEFAULT 0,
  prorate_first_invoice INTEGER DEFAULT 0, use_ppn INTEGER DEFAULT 0,
  ppn_percentage INTEGER DEFAULT 0, use_uso INTEGER DEFAULT 0,
  uso_percentage INTEGER DEFAULT 0,
  speed_down INTEGER DEFAULT 0, speed_up INTEGER DEFAULT 0);
CREATE TABLE customers (id INTEGER PRIMARY KEY, nik TEXT DEFAULT '', name TEXT,
  phone TEXT DEFAULT '', email TEXT DEFAULT '', birth_date TEXT DEFAULT '',
  address TEXT DEFAULT '', area TEXT DEFAULT '', package_id INTEGER,
  router_id INTEGER, olt_id INTEGER, odp_id INTEGER, pon_port TEXT DEFAULT '',
  lat TEXT DEFAULT '', lng TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
  pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
  pppoe_remote_address TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
  status TEXT DEFAULT 'active', install_date TEXT, expired_at TEXT,
  notes TEXT DEFAULT '', auto_isolate INTEGER DEFAULT 1,
  isolate_day INTEGER DEFAULT 2, cable_path TEXT,
  connection_type TEXT DEFAULT 'pppoe', static_ip TEXT DEFAULT '',
  mac_address TEXT DEFAULT '', hotspot_username TEXT DEFAULT '',
  hotspot_password TEXT DEFAULT '', hotspot_profile TEXT DEFAULT '',
  collector_id INTEGER, is_radius INTEGER DEFAULT 0,
  balance INTEGER DEFAULT 0, promo_cycles_used INTEGER DEFAULT 0,
  no_broadcast_tagihan INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
  period_month INTEGER, period_year INTEGER, amount INTEGER,
  notes TEXT DEFAULT '', status TEXT DEFAULT 'unpaid', paid_at TEXT,
  paid_by_name TEXT DEFAULT '', qris_unique_code INTEGER,
  qris_amount_unique INTEGER, qris_assigned_at TEXT,
  qris_snapshot_ids TEXT, qris_snapshot_total INTEGER,
  payment_expires_at TEXT, created_at TEXT DEFAULT '2026-12-01 09:00:00');
INSERT INTO routers (id, name) VALUES (1, 'Router Fixture');
INSERT INTO packages (id, name, price) VALUES (1, 'Paket Fixture', 150000);
INSERT INTO customers (id,name,phone,package_id,router_id,pppoe_username,pppoe_password,status,auto_isolate,isolate_day,connection_type,hotspot_username,static_ip) VALUES
 (1,'WA Dulu','081200000001',1,1,'wadulu','x','active',1,2,'pppoe','',''),
 (2,'Retry Bebas','081200000002',1,1,'retrybebas','x','suspended',0,2,'pppoe','',''),
 (3,'Retry Lunas','081200000003',1,1,'retrylunas','x','suspended',1,2,'pppoe','',''),
 (4,'Retry Manual Bebas','081200000004',1,1,'retrymanual','x','suspended',0,2,'pppoe','',''),
 (5,'Nonaktif PPPoE','081200000005',1,1,'nonaktifpppoe','x','active',1,2,'pppoe','',''),
 (6,'Nonaktif Hotspot','081200000006',1,1,'','','active',1,2,'hotspot','nonaktifhs',''),
 (7,'Nonaktif Static','081200000007',1,1,'','','active',1,2,'static','','192.168.99.7'),
 (8,'Nonaktif Gagal','081200000008',1,1,'nonaktifgagal','x','active',1,2,'pppoe','','');
INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status) VALUES
 (101,1,12,2026,150000,'unpaid'),(102,2,12,2026,150000,'unpaid'),
 (103,3,12,2026,150000,'paid'),(104,4,12,2026,150000,'unpaid');
`);
db.getAppSetting = (key, def = null) => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row ? row.value : def;
};
db.saveAppSetting = (key, value) => {
  db.prepare('INSERT OR REPLACE INTO app_settings (key,value,updated_at) VALUES (?,?,(NOW_LOCAL()))')
    .run(key, typeof value === 'string' ? value : JSON.stringify(value));
};

const events = [];
let failUpsert = false;
const mikrotikStub = {
  setPppoeProfile: async (u, profile) => { events.push(['profile', u, profile]); return true; },
  ensurePppProfileIsolirAddressListHook: async () => true,
  upsertPppoeSecret: async (routerId, data) => {
    events.push(['upsert', data.name, data.disabled, data.profile]);
    if (failUpsert) throw new Error('MikroTik fixture mati');
    return { action: 'update', name: data.name };
  },
  kickPppoeUser: async (u) => { events.push(['kick-pppoe', u]); return true; },
  setHotspotUserDisabled: async (u, disabled) => { events.push(['hotspot-disabled', u, disabled]); return true; },
  kickHotspotUser: async (u) => { events.push(['kick-hotspot', u]); return true; },
  manageStaticIp: async (data) => { events.push(['static', data.ip, data.isolate]); return true; },
  deletePppoeSecretVerified: async () => true,
};
const whatsappStub = {
  DEFAULT_ISOLIR_TEMPLATE: 'tpl',
  normalizeIsolirTemplate: (t) => t,
  renderIsolirTemplate: (t, v) => `Assalamualaikum Kak ${v.nama}, layanan terisolir. Tagihan Rp ${v.tagihan}.`,
  formatUnpaidInvoicesSummary: (invs) => {
    const total = (invs || []).reduce((s, i) => s + Number(i.amount || 0), 0);
    return { totalAmount: total, totalAmountStr: total.toLocaleString('id-ID'),
      periodText: 'Desember 2026', isMultiple: false, breakdownText: '' };
  },
  sendWhatsAppMessage: async (phone) => { events.push(['wa', phone]); return { sent: true, success: true }; },
};
const settingsStub = {
  getSetting: (key, def) => {
    if (key === 'whatsapp_enabled') return true;
    if (key === 'auto_isolate_enabled') return true;
    if (key === 'wa_guard_quiet_disabled') return true;
    if (key === 'isolir_day') return 2;
    if (key === 'public_base_url') return 'https://www.gobes.my.id';
    if (key === 'qris_static_payload') return '';
    if (key === 'company_header') return 'GOBESNET';
    if (key === 'multi_router_mode') return 'disabled';
    return def;
  },
  getSettingsWithCache: () => ({}),
  getWibNow: () => new Date(2026, 11, 29, 12, 0, 0),
  getCurrentDateInTimezone: () => new Date(2026, 11, 29, 12, 0, 0),
  getWibDateString: () => '2026-12-29',
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return db;
  if (/(^|\/)config\/settingsManager$/.test(request)) return settingsStub;
  if (/(^|\/)config\/logger$/.test(request)) return { logger: { info() {}, warn() {}, error() {} } };
  if (/whatsappService$/.test(request)) return whatsappStub;
  if (/mikrotikService$/.test(request)) return mikrotikStub;
  return origLoad.apply(this, arguments);
};
const customerSvc = require('../services/customerService');
const waGuard = require('../utils/waGuard');
const isolirSchedule = require('../utils/isolirSchedule');
const statusOf = (id) => db.prepare('SELECT status FROM customers WHERE id=?').get(id).status;
const marker = (kind, id) => db.prepare('SELECT key FROM app_settings WHERE key=?')
  .get(kind + '_mikrotik_retry:' + id);

(async () => {
  // No.3 WA dulu baru isolir
  waGuard._state.lastSentAt = 0; events.length = 0;
  const iso = await customerSvc.suspendCustomer(1);
  eq(iso.isolated, true, 'isolir otomatis due berhasil');
  eq(events[0][0], 'wa', 'WA isolir dikirim sebelum MikroTik diubah');
  ok(events.findIndex((e) => e[0] === 'profile' && e[2] === 'isolir') > 0,
    'profil isolir MikroTik sesudah WA');
  eq(statusOf(1), 'suspended', 'status suspended sesudah WA+MikroTik');

  // No.1 retry Bebas / sudah bayar tidak kena
  customerSvc.markMikrotikRetry('isolir', 2, 'fixture gagal');
  events.length = 0;
  const rb = await customerSvc.retrySuspendMikrotik(2);
  eq(rb.reason, 'bebas-isolir', 'retry cron pelanggan Bebas Isolir dibatalkan');
  eq(statusOf(2), 'active', 'retry Bebas: status dibuka kembali aktif');
  ok(!events.some((e) => e[0] === 'profile' && e[2] === 'isolir'),
    'retry Bebas: profil isolir tidak dipasang');
  ok(!marker('isolir', 2), 'retry Bebas: penanda dibersihkan');

  customerSvc.markMikrotikRetry('isolir', 3, 'fixture gagal');
  events.length = 0;
  const rp = await customerSvc.retrySuspendMikrotik(3);
  eq(rp.reason, 'sudah-tidak-menunggak', 'retry cron sudah bayar dibatalkan');
  eq(statusOf(3), 'active', 'retry lunas: status dibuka kembali aktif');
  ok(!events.some((e) => e[0] === 'profile' && e[2] === 'isolir'),
    'retry lunas: profil isolir tidak dipasang');

  // Klik manual eksplisit saat ini tetap boleh (Bebas)
  customerSvc.markMikrotikRetry('isolir', 4, 'fixture gagal');
  events.length = 0;
  const rm = await customerSvc.retrySuspendMikrotik(4, { manual: true });
  eq(rm.isolated, true, 'klik manual eksplisit Bebas tetap bisa isolir');
  ok(events.some((e) => e[0] === 'profile' && e[2] === 'isolir'),
    'manual Bebas: profil isolir dipasang');

  // No.2 Nonaktif offline
  events.length = 0;
  const d5 = await customerSvc.deactivateCustomer(5).syncPromise;
  eq(statusOf(5), 'inactive', 'nonaktif PPPoE status inactive');
  eq(d5.mikrotikOk, true, 'nonaktif PPPoE MikroTik ok');
  ok(events.some((e) => e[0] === 'upsert' && e[1] === 'nonaktifpppoe' && e[2] === true),
    'nonaktif PPPoE secret disabled');
  ok(events.some((e) => e[0] === 'kick-pppoe' && e[1] === 'nonaktifpppoe'),
    'nonaktif PPPoE sesi diputus');

  events.length = 0;
  const bulk = await customerSvc.bulkDeactivateCustomers([6, 7]).syncPromise;
  eq(bulk.mikrotikOk, true, 'nonaktif massal hotspot+static MikroTik ok');
  ok(events.some((e) => e[0] === 'hotspot-disabled' && e[2] === true),
    'nonaktif hotspot user disabled');
  ok(events.some((e) => e[0] === 'kick-hotspot'), 'nonaktif hotspot sesi diputus');
  ok(events.some((e) => e[0] === 'static' && e[2] === true),
    'nonaktif static IP ditutup');

  failUpsert = true;
  const d8 = await customerSvc.deactivateCustomer(8).syncPromise;
  eq(d8.mikrotikOk, false, 'nonaktif MikroTik gagal dilaporkan jujur');
  ok(d8.syncError, 'nonaktif gagal ada syncError');
  ok(marker('nonaktif', 8), 'nonaktif gagal penanda retry persisten');
  failUpsert = false;
  const r8 = await customerSvc.retryDeactivateMikrotik(8);
  eq(r8.deactivated, true, 'retry nonaktif berhasil sesudah MikroTik pulih');
  ok(!marker('nonaktif', 8), 'retry nonaktif penanda dibersihkan');

  // No.4 default tanggal 2 kecuali request
  eq(isolirSchedule.effectiveIsolateDay(null, 2, 2027, 1), 2, 'tanggal kosong default 2');
  eq(isolirSchedule.effectiveIsolateDay(32, 2, 2027, 1), 2, 'tanggal rusak 32 default 2, bukan 31');
  eq(isolirSchedule.effectiveIsolateDay(15, 2, 2027, 1), 15, 'request tanggal 15 dipertahankan');
  eq(isolirSchedule.effectiveIsolateDay(31, 2, 2027, 2), 28, 'tanggal 31 bulan pendek hari terakhir');
  const cNew = customerSvc.createCustomer({ name: 'Baru Default', phone: '081200000010',
    package_id: 1, router_id: 1, pppoe_username: 'barudefault', pppoe_password: 'x',
    _syncMikrotik: false });
  eq(db.prepare('SELECT isolate_day FROM customers WHERE id=?')
    .get(cNew.lastInsertRowid).isolate_day, 2, 'pelanggan baru default isolir tanggal 2');
  const cReq = customerSvc.createCustomer({ name: 'Baru Request', phone: '081200000011',
    package_id: 1, router_id: 1, pppoe_username: 'barurequest', pppoe_password: 'x',
    isolate_day: 15, _syncMikrotik: false });
  const reqId = cReq.lastInsertRowid;
  eq(db.prepare('SELECT isolate_day FROM customers WHERE id=?').get(reqId).isolate_day,
    15, 'pelanggan baru request tanggal 15 tersimpan');
  customerSvc.updateCustomer(reqId, { name: 'Baru Request Edit', _syncMikrotik: false });
  eq(db.prepare('SELECT isolate_day FROM customers WHERE id=?').get(reqId).isolate_day,
    15, 'edit kosong tidak mereset tanggal request');
  db.prepare('UPDATE customers SET isolate_day=32 WHERE id=?').run(reqId);
  customerSvc.updateCustomer(reqId, { name: 'Baru Request Edit 2', _syncMikrotik: false,
    confirm_money_settings: 1 });
  eq(db.prepare('SELECT isolate_day FROM customers WHERE id=?').get(reqId).isolate_day,
    2, 'tanggal lama rusak + edit kosong jadi default 2');

  console.log(`\n${n} pemeriksaan customers no.1-4 lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
