'use strict';
/* Centang per pelanggan "Jangan kirim Broadcast Tagihan (tgl 28)".
   Fixture fiktif lokal saja: tanpa live, WA asli, MikroTik, atau
   pembayaran. Jalankan: node --test tests/no-broadcast-tagihan.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const count = (hay, needle) => hay.split(needle).length - 1;

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-26 09:00:00');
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
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
  billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
  promo_cycles INTEGER DEFAULT 0, prorate_first_invoice INTEGER DEFAULT 0);
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT DEFAULT '');
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', node_kind TEXT DEFAULT 'odp');
CREATE TABLE collectors (id INTEGER PRIMARY KEY, name TEXT DEFAULT '');
CREATE TABLE audit_trail (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT,
  entity_type TEXT, entity_id TEXT, actor_type TEXT, actor_id TEXT,
  actor_name TEXT, details TEXT, ip_address TEXT, user_agent TEXT,
  created_at TEXT);
-- Skema pelanggan LAMA (belum ada kolom centang) untuk membuktikan
-- migrasi aditif: baris lama harus terisi 0 = tetap menerima BC28.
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
  balance INTEGER DEFAULT 0, promo_cycles_used INTEGER DEFAULT 0);
INSERT INTO packages (id,name,price) VALUES (1,'Paket Fiktif',50000);
INSERT INTO customers (id,name,phone,pppoe_username,status,package_id)
  VALUES (1,'Pelanggan Lama','081200000001','lama-fiktif','active',1);
`);

const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger'))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return {
    getSetting: (k, d) => d,
    getCurrentDateInTimezone: () => new Date('2026-12-26T09:00:00+07:00'),
  };
  return origLoad.apply(this, arguments);
};
const customerSvc = require('../services/customerService');
const isolirSchedule = require('../utils/isolirSchedule');
// Mock DB dipertahankan selama tes: auditTrailService di-require
// malas di dalam updateCustomer dan harus memakai fixture ini,
// bukan database asli.

const flagOf = (id) =>
  db.prepare('SELECT no_broadcast_tagihan AS v FROM customers WHERE id=?').get(id).v;

test('migrasi aditif: baris lama 0, ALTER ulang aman (sudah ada)', () => {
  // SQL yang sama persis dengan config/database.js.
  const alter = 'ALTER TABLE customers ADD COLUMN no_broadcast_tagihan INTEGER NOT NULL DEFAULT 0';
  assert.ok(read('config/database.js').includes(alter),
    'database.js memuat ALTER migrasi');
  assert.ok(read('config/database.js').includes(
    'no_broadcast_tagihan INTEGER NOT NULL DEFAULT 0,\n    created_at'),
    'CREATE TABLE instal baru memuat kolom');
  db.exec(alter);
  assert.equal(flagOf(1), 0, 'pelanggan lama tetap menerima BC28');
  assert.throws(() => db.exec(alter), /duplicate column/i,
    'ALTER kedua gagal duplicate column (ditangkap try/catch di database.js)');
  assert.equal(flagOf(1), 0, 'data lama tidak berubah');
});

test('BC28: yang dicentang dilewati, nomor sama pelanggan lain tetap dapat', () => {
  const customers = [
    { id: 11, name: 'Baperan', status: 'active', pppoe_username: 'a', phone: '081234567890', no_broadcast_tagihan: 1 },
    { id: 12, name: 'Senomor', status: 'active', pppoe_username: 'b', phone: '+6281234567890', no_broadcast_tagihan: 0 },
    { id: 13, name: 'Biasa', status: 'aktif', pppoe_username: 'c', phone: '081234567891' },
    { id: 14, name: 'Legacy Ya', status: 'active', pppoe_username: 'd', phone: '081234567892', no_broadcast_tagihan: 'ya' },
    { id: 15, name: 'Null', status: 'active', pppoe_username: 'e', phone: '081234567893', no_broadcast_tagihan: null },
  ];
  const targets = isolirSchedule.broadcastTargets(customers);
  assert.deepEqual(targets.map((c) => c.id), [12, 13, 15],
    'hanya pelanggan dicentang yang keluar dari target');
  const grouped = isolirSchedule.groupBroadcastRecipients(targets, new Set());
  const shared = grouped.targets.find((g) => g.ids.includes(12));
  assert.deepEqual(shared.ids, [12],
    'grup nomor bersama hanya berisi pelanggan tidak dicentang (rincian baperan tidak ikut)');
  assert.equal(shared.customer.name, 'Senomor');
  // Sudah terkirim ke senomor: yang dicentang tidak hidup lagi di hari kejar.
  const regrouped = isolirSchedule.groupBroadcastRecipients(targets, new Set([12]));
  assert.ok(!regrouped.targets.some((g) => g.ids.includes(11) || g.ids.includes(12)),
    'hari kejar tidak mengirim ke nomor yang sudah menerima / yang dicentang');
});

test('create/update service: default 0, eksplisit 1/0, absen tetap, asing ditolak', () => {
  const a = customerSvc.createCustomer({
    name: 'Tanpa Centang', phone: '081200000002', pppoe_username: 'tanpa-centang',
    package_id: 1, status: 'active' });
  assert.equal(flagOf(Number(a.lastInsertRowid)), 0, 'create tanpa field = 0');

  const b = customerSvc.createCustomer({
    name: 'Dicentang', phone: '081200000003', pppoe_username: 'dicentang',
    package_id: 1, status: 'active', no_broadcast_tagihan: 1 });
  const bId = Number(b.lastInsertRowid);
  assert.equal(flagOf(bId), 1, 'create eksplisit 1 tersimpan');

  assert.throws(() => customerSvc.createCustomer({
    name: 'Asing', phone: '081200000004', pppoe_username: 'asing',
    package_id: 1, status: 'active', no_broadcast_tagihan: 'mungkin' }),
    /no_broadcast_tagihan wajib 0 atau 1/, 'nilai asing ditolak, tidak ditebak');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM customers WHERE pppoe_username='asing'").get().c, 0,
    'pelanggan asing tidak terbuat');

  // Edit jalur lain tanpa field (teknisi/import/API lama): centang tetap.
  customerSvc.updateCustomer(bId, { name: 'Dicentang Baru' });
  assert.equal(flagOf(bId), 1, 'update tanpa field tidak mereset centang');

  // Lepas centang eksplisit 0, dengan _requireMoneyConfirm web/APK
  // tetapi tanpa confirm_money_settings: bukan perubahan uang.
  customerSvc.updateCustomer(bId, {
    no_broadcast_tagihan: 0, _requireMoneyConfirm: true,
    _actor_type: 'admin', _actor_name: 'Admin Fiktif' });
  assert.equal(flagOf(bId), 0, 'eksplisit 0 melepas centang');

  customerSvc.updateCustomer(bId, {
    no_broadcast_tagihan: '1', _requireMoneyConfirm: true,
    _actor_type: 'admin', _actor_name: 'Admin Fiktif' });
  assert.equal(flagOf(bId), 1, 'eksplisit "1" mencentang lagi');

  assert.throws(() => customerSvc.updateCustomer(bId, { no_broadcast_tagihan: 2 }),
    /no_broadcast_tagihan wajib 0 atau 1/, 'update asing ditolak');
  assert.equal(flagOf(bId), 1, 'nilai lama utuh sesudah penolakan');

  const audit = db.prepare(
    "SELECT details FROM audit_trail WHERE entity_id=? ORDER BY id").all(String(bId));
  assert.ok(audit.some((r) => String(r.details).includes('no_broadcast_tagihan')),
    'perubahan centang tercatat audit lama->baru');
});

test('kontrak web admin + API + APK + cron tidak diutak-atik', () => {
  const ejs = read('views/admin/customers.ejs');
  assert.equal(count(ejs, 'Jangan kirim Broadcast Tagihan (tgl 28)'), 2,
    'label centang persis di form tambah + edit web');
  assert.equal(count(ejs, 'name="no_broadcast_tagihan_present"'), 2,
    'penanda form agar tidak dicentang = eksplisit 0');
  assert.ok(ejs.includes("getElementById('e_no_broadcast_tagihan').checked"),
    'edit web mengisi centang dari data tersimpan');
  assert.ok(ejs.includes('Broadcast Tagihan tgl 28: <strong>TIDAK DIKIRIM</strong>'),
    'daftar web menandai pelanggan dicentang');

  const adminPortal = read('routes/adminPortal.js');
  assert.equal(count(adminPortal, 'no_broadcast_tagihan_present !== undefined'), 2,
    'route tambah + edit web menerjemahkan tidak dicentang jadi 0');

  const api = read('routes/customerAPI.js');
  assert.ok(api.includes('c.no_broadcast_tagihan'), 'API daftar admin membawa centang');
  assert.ok(count(api, 'no_broadcast_tagihan') >= 8,
    'API create+update menerima dan mengembalikan centang');
  assert.ok(api.includes("router.post('/app/admin/customers/create', requireAdminApiAuth, requireAdminOnlyApiAuth"),
    'API create tetap admin-only');
  assert.ok(api.includes("router.post('/app/admin/customers/update', requireAdminApiAuth, requireAdminOnlyApiAuth"),
    'API update tetap admin-only');

  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt');
  assert.equal(count(kt, 'Jangan kirim Broadcast Tagihan (tgl 28)'), 3,
    'label centang APK tambah + edit + pesan verifikasi');
  assert.ok(kt.includes('put("no_broadcast_tagihan", noBroadcastTagihan)'),
    'APK create+update mengirim centang');
  assert.ok(kt.includes('strictCountInt(data, "no_broadcast_tagihan") == noBroadcastTagihan'),
    'APK edit memverifikasi centang tersimpan cocok');

  const cron = read('services/cronService.js');
  assert.ok(cron.includes('isolirSchedule.broadcastTargets(list, { includeSuspended: true })'),
    'BC28 cron target termasuk terisolir sejak hari pertama (QR Januari tetap sampai)');
  assert.ok(cron.includes('parseMoneyBoolean(f.no_broadcast_tagihan)'),
    'cek ulang centang Jangan-di-BC sebelum kirim');

  const gradle = read('android-app/app/build.gradle.kts');
  assert.ok(gradle.includes('versionCode = 55') && gradle.includes('versionName = "1.7.3"'),
    'versi APK naik 55 / 1.7.3');
});
