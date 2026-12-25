'use strict';
/* Audit final v162 UANG/KASIR/SELLER/ADMIN: fixture fiktif lokal.
 * Tanpa live, pembayaran/gateway/QRIS/OTP, WA, MikroTik, rahasia. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };

const db = new DatabaseSync(':memory:');
db.function('NOW_LOCAL', () => '2026-12-25 10:00:00');
let depth = 0;
db.transaction = (fn) => (...args) => {
  const sp = 'sp' + (++depth);
  db.exec('SAVEPOINT ' + sp);
  try { const r = fn(...args); db.exec('RELEASE ' + sp); return r; }
  catch (e) { try { db.exec('ROLLBACK TO ' + sp); db.exec('RELEASE ' + sp); } catch (_) {} throw e; }
};
db.exec(`
CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price INTEGER,
 billing_type TEXT DEFAULT 'postpaid', duration_days INTEGER DEFAULT 30,
 is_active INTEGER DEFAULT 1);
CREATE TABLE customers (id INTEGER PRIMARY KEY, nik TEXT DEFAULT '', name TEXT,
 phone TEXT DEFAULT '', email TEXT DEFAULT '', birth_date TEXT DEFAULT '',
 address TEXT DEFAULT '', area TEXT DEFAULT '', package_id INTEGER,
 router_id INTEGER, olt_id INTEGER, odp_id INTEGER, pon_port TEXT DEFAULT '',
 lat TEXT DEFAULT '', lng TEXT DEFAULT '', genieacs_tag TEXT DEFAULT '',
 pppoe_username TEXT DEFAULT '', pppoe_password TEXT DEFAULT '',
 pppoe_remote_address TEXT DEFAULT '', isolir_profile TEXT DEFAULT 'isolir',
 status TEXT DEFAULT 'active', install_date TEXT, expired_at TEXT,
 notes TEXT DEFAULT '', auto_isolate TEXT DEFAULT '1',
 isolate_day INTEGER DEFAULT 2, cable_path TEXT,
 connection_type TEXT DEFAULT 'pppoe', static_ip TEXT DEFAULT '',
 mac_address TEXT DEFAULT '', hotspot_username TEXT DEFAULT '',
 hotspot_password TEXT DEFAULT '', hotspot_profile TEXT DEFAULT '',
 collector_id INTEGER, is_radius INTEGER DEFAULT 0,
 balance INTEGER DEFAULT 0, promo_cycles_used INTEGER DEFAULT 0);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INTEGER,
 period_month INTEGER, period_year INTEGER, amount INTEGER,
 status TEXT DEFAULT 'unpaid', paid_at TEXT, paid_by_name TEXT DEFAULT '',
 notes TEXT DEFAULT '', created_at TEXT DEFAULT '2026-12-01 09:00:00');
CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', is_active INTEGER DEFAULT 1);
CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT DEFAULT '');
CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT DEFAULT '', node_kind TEXT DEFAULT 'odp');
CREATE TABLE collectors (id INTEGER PRIMARY KEY, username TEXT DEFAULT '', name TEXT DEFAULT '');
INSERT INTO routers (id,name) VALUES (1,'Router Fiktif');
INSERT INTO packages (id,name,price) VALUES (1,'Paket A',50000),(2,'Paket B',100000);
INSERT INTO customers (id,name,package_id,status,pppoe_username,router_id,auto_isolate,isolate_day,isolir_profile,connection_type)
 VALUES (1,'Ani Fiktif',1,'suspended','ani-fiktif',1,'0',14,'isolir-1mbps','pppoe'),
        (2,'Budi Fiktif',1,'active','budi-fiktif',1,'mungkin',5,'isolir','pppoe');
INSERT INTO invoices (id,customer_id,period_month,period_year,amount,status) VALUES
 (101,1,11,2026,50000,''),(102,1,12,2026,50000,'unpaid'),
 (103,1,10,2026,50000,'paid'),(104,1,12,2026,10000,'unpaid');
`);
const origLoad = Module._load;
Module._load = function (request) {
  if (request.endsWith('config/database')) return db;
  if (request.endsWith('config/logger'))
    return { logger: { info() {}, warn() {}, error() {} } };
  if (request.endsWith('config/settingsManager')) return {
    getSetting: (k, d) => d, getSettings: () => ({}),
    getSettingsWithCache: () => ({}),
    getCurrentDateInTimezone: () => new Date('2026-12-25T12:00:00+07:00'),
    getNowLocal: () => '2026-12-25 10:00:00', formatDateLocal: () => '25-12-2026' };
  if (request.endsWith('mikrotikService')) return {
    setPppoeProfile: async () => {}, manageStaticIp: async () => {},
    upsertHotspotUser: async () => {}, setHotspotUserDisabled: async () => {},
    ensurePppProfileIsolirAddressListHook: async () => {},
    getHotspotUserByName: async () => null, removeStaticIp: async () => {} };
  if (request === 'axios') return { get: async () => ({ data: {} }),
    post: async () => ({ data: {} }),
    create: () => ({ get: async () => ({ data: {} }), post: async () => ({ data: {} }) }) };
  return origLoad.apply(this, arguments);
};
const mp = require('../utils/moneyRolePolicy');
const imp = require('../utils/customerImport');
const customerSvc = require('../services/customerService');
const billingSvc = require('../services/billingService');

/* 1. Impor kolom kosong tidak menimpa status/tgl custom/auto/profil */
const refs = { packages: [{ id: 1, name: 'Paket A' }], routers: [{ id: 1, name: 'Router Fiktif' }],
  odps: [{ id: 11, name: 'ODP 2', node_kind: 'odp' }] };
const row = imp.normalizeImportRow({ Nama: 'Ani Fiktif', 'PPPoE Username': 'ani-fiktif' }, refs);
ok(row.ok && row.data.status === null && row.data.isolate_day === null &&
  row.data.auto_isolate === null && row.data.connection_type === null &&
  row.data.isolir_profile === null && row.data.package_id === null,
  'impor kosong = tidak dikirim, bukan default active/tgl2/auto aktif');
const existing = db.prepare('SELECT * FROM customers WHERE id=1').get();
const merged = imp.mergeImportWithExisting(row.data, existing);
eq(merged.status, 'suspended', 'impor kosong: status isolir lama tetap');
eq(merged.isolate_day, 14, 'impor kosong: tgl isolir custom 14 tetap');
eq(String(merged.auto_isolate), '0', 'impor kosong: auto isolir mati tetap');
eq(merged.isolir_profile, 'isolir-1mbps', 'impor kosong: profil isolir custom tetap');
eq(merged.package_id, 1, 'impor kosong: paket lama tetap');
ok(!imp.normalizeImportRow({ Nama: 'X', Paket: 'TidakAda' }, refs).ok, 'impor paket tak dikenal dilewati beralasan');
ok(!imp.normalizeImportRow({ Nama: 'X', Router: 'TidakAda' }, refs).ok, 'impor router tak dikenal dilewati');
ok(!imp.normalizeImportRow({ Nama: 'X', ODP: 'TidakAda' }, refs).ok, 'impor ODP tak dikenal dilewati');
ok(!imp.normalizeImportRow({ Nama: 'X', 'Tgl Isolir': '14abc' }, refs).ok, 'impor tgl 14abc ditolak');
ok(!imp.normalizeImportRow({ Nama: 'X', 'Tgl Isolir': 14.9 }, refs).ok, 'impor tgl 14.9 ditolak');
ok(!imp.normalizeImportRow({ Nama: 'X', ID: '1.5' }, refs).ok, 'impor ID pecahan ditolak');

/* 2. Edit pelanggan: profil kosong tetap, auto tak terbaca wajib pilih */
customerSvc.updateCustomer(1, { name: 'Ani Fiktif Baru', isolir_profile: '' });
let c1 = db.prepare('SELECT * FROM customers WHERE id=1').get();
eq(c1.isolir_profile, 'isolir-1mbps', 'edit profil isolir kosong = profil custom tetap');
eq(c1.isolate_day, 14, 'edit tanpa tgl isolir = custom 14 tetap');
eq(c1.package_id, 1, 'edit tanpa paket = paket lama tetap');
let err = null;
try { customerSvc.updateCustomer(2, { name: 'Budi Baru' }); } catch (e) { err = e; }
ok(err && /belum terbaca/.test(err.message), 'auto_isolate lama tak terbaca tidak dianggap Aktif');
eq(db.prepare('SELECT name FROM customers WHERE id=2').get().name, 'Budi Fiktif',
  'edit ditolak utuh saat auto belum terbaca');
customerSvc.updateCustomer(2, { name: 'Budi Baru', auto_isolate: 0,
  _requireMoneyConfirm: true, confirm_money_settings: '1' });
eq(Number(db.prepare('SELECT auto_isolate FROM customers WHERE id=2').get().auto_isolate), 0,
  'auto eksplisit 0 tersimpan sesudah konfirmasi');
const form = read('views/admin/customers.ejs');
ok(form.includes('Saklar isolir belum terbaca') && !form.includes("autoIsolateValue46(c.auto_isolate) ?? 1"),
  'form edit auto belum terbaca tidak jadi Aktif');
ok(form.includes("(profil saat ini)"), 'form edit profil isolir custom jadi opsi terpilih');

/* 3. Angka hilang bukan 0/aman */
for (const v of ['', ' ', null, undefined, true, [], [5000], '50.000', 'abc'])
  eq(mp.moneyLabel(v), 'belum terbaca', 'moneyLabel hilang/asing ' + JSON.stringify(v));
eq(mp.moneyLabel(0), 'Rp0', 'moneyLabel Rp0 asli tetap Rp0');
eq(mp.sellerSearchSafe({ amount: '' }).amount, null, 'pencarian seller amount kosong = null bukan 0');
eq(mp.sellerSearchSafe({ amount: true }).amount, null, 'pencarian seller amount boolean = null');
eq(mp.sellerTxDelta({ balance_before: true, balance_after: [] }).delta, null,
  'delta seller boolean/array = belum terbaca');
const safe = mp.sellerSearchSafe({ id: 9, customer_name: 'Ani', amount: 50000,
  phone: '0812', address: 'Rahasia', pppoe_password: 'x', static_ip: '1.2.3.4' });
ok(!('phone' in safe) && !('address' in safe) && !('pppoe_password' in safe) && !('static_ip' in safe),
  'pencarian seller tanpa WA/alamat/password/IP');

/* 4. Kasir: voucher atas nama seller + qty ketat; saldo batas */
ok(mp.validateCashierVoucherRequest({ sellerId: 0, qty: 1 }).ok, 'kasir sellerId 0 = tanpa seller boleh');
ok(!mp.validateCashierVoucherRequest({ sellerId: 5 }).ok, 'kasir voucher atas nama seller ditolak');
ok(!mp.validateCashierVoucherRequest({ price: 0 }).ok, 'kasir harga Rp0 sendiri ditolak');
ok(!mp.validateCashierVoucherRequest({ qty: true }).ok, 'kasir qty boolean ditolak');
ok(!mp.validateCustomerBalanceAction({ role: 'cashier', action: 'add', amount: 500001 }).ok,
  'kasir saldo pelanggan di atas batas per transaksi ditolak');
ok(!mp.validateCustomerBalanceAction({ role: 'cashier', action: 'deduct', amount: 1000 }).ok,
  'kasir potong saldo ditolak');

/* 5. Bayar kasir tertua: seperiode + status tak jelas memblokir */
eq(mp.oldestFirstViolation(
  [{ id: 1, period_month: 12, period_year: 2026 }, { id: 2, period_month: 12, period_year: 2026 }], [2]).id,
  1, 'tertua seperiode tidak boleh dilompati');
const blocking = billingSvc.getCashierBlockingInvoicesByCustomerId(1);
eq(blocking.map((i) => i.id).join(','), '101,102,104',
  'pemblokir kasir: status kosong ikut, lunas tidak');
eq(mp.oldestFirstViolation(blocking, [102]).id, 101,
  'kasir bayar Des melompati Nov status kosong ditolak');
ok(read('routes/adminPortal.js').includes('getCashierBlockingInvoicesByCustomerId(customerId)') &&
   read('routes/customerAPI.js').includes('getCashierBlockingInvoicesByCustomerId(customerId)'),
  'pagar tertua web+API memakai daftar pemblokir');

/* 6. Cetak batch: harga hilang ditolak, no-store, kasir tertolak */
const admin = read('routes/adminPortal.js');
ok(admin.includes("Harga batch belum terbaca atau Rp0; cetak ditolak"),
  'cetak batch harga hilang/Rp0 ditolak');
ok((admin.match(/Cache-Control', 'private, no-store'/g) || []).length >= 3,
  'cetak/export/detail batch no-store');
ok(admin.includes('print|detail|export\\.csv'), 'guard kasir mencakup export.csv batch');
ok(!/batches\/\$\{b\.id\}\/print\?[^`]*token/i.test(read('views/admin/vouchers.ejs')),
  'URL cetak batch tanpa token');

console.log('\nAudit final uang v162: ' + n + ' pemeriksaan lulus.');
