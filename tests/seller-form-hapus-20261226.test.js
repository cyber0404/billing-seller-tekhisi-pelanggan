'use strict';
/* Seller jual voucher tertahan + form PPPoE kosong + hapus pelanggan
   hilang (Imam 2026-12-26 malam). Fixture saja: tidak jual/bayar/
   BC/isolir/WA live.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/seller-form-hapus-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const policy = require('../utils/moneyRolePolicy');
const { formatVoucherValidity } = require('../utils/mikhmonParser');

test('nomor pembeli 08/+62/spasi/strip satu sidik isian', () => {
  const forms = ['081234567890', '+62 812-3456-7890', '6281234567890',
    '81234567890', '0812 3456 7890'];
  const norm = forms.map((f) => policy.normalizePhoneId(f));
  assert.ok(norm.every((n) => n === '6281234567890'), norm.join(','));
  const fp = norm.map((n) => '7-Jam:' + n);
  assert.ok(fp.every((f) => f === fp[0]));
});

test('validity mentah 7h label 7 jam (7h) tidak mengunci struk', () => {
  assert.equal(formatVoucherValidity('7h'), '7 jam (7h)');
  const api = read('routes/customerAPI.js');
  assert.match(api, /validity_label: val \? require\('\.\.\/utils\/voucherWaImage'\)\.humanValidityLabel\(val\) : null/);
  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt');
  // Struk server tidak lagi dibandingkan label dialog persis.
  assert.doesNotMatch(kt, /valStr\.equals\(validity\.trim\(\), true\)/);
  assert.doesNotMatch(kt, /prof\.equals\(profile\.trim\(\), true\)/);
  assert.doesNotMatch(kt, /dataSellPrice == sellPrice/);
  assert.match(kt, /showReceiptFromServerJson/);
  assert.match(kt, /validity_label/);
});

test('idempotency: done tampil hasil sama, cancelled menolak kiriman lama', () => {
  const store = policy.createIdempotencyStore();
  const scope = 'api-agent-buy:9:kunci-1';
  assert.equal(store.lookup(scope), null);
  assert.equal(store.claim(scope, '7-Jam:6281234567890').state, 'new');
  store.beginEffect(scope);
  assert.equal(store.lookup(scope).state, 'uncertain');
  const payload = { success: true, data: { voucherCode: '12345678',
    voucherPass: '12345678', profile: '7-Jam', validity: '7h',
    validity_label: '7 jam (7h)', sellPrice: 2500, status: 'Berhasil' } };
  store.complete(scope, payload);
  const done = store.lookup(scope);
  assert.equal(done.state, 'done');
  assert.deepEqual(done.result, payload);
  // Retry kunci+isian sama: hasil sama, efek tidak jalan lagi.
  const retry = store.claim(scope, '7-Jam:6281234567890');
  assert.equal(retry.state, 'done');
  assert.deepEqual(retry.result, payload);

  // Belum sampai server: batu nisan cancelled, kiriman lama
  // terlambat konflik dan tidak berefek (saldo tidak dobel).
  const scope2 = 'api-agent-buy:9:kunci-2';
  const tomb = store.cancelIfAbsent(scope2);
  assert.equal(tomb.state, 'cancelled');
  assert.equal(store.claim(scope2, '7-Jam:6281234567890').state, 'conflict');
  assert.equal(store.lookup(scope2).state, 'cancelled');
});

test('idempotency DB: lookup/cancelIfAbsent atomik', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE money_idempotency_keys (
    scope_key TEXT PRIMARY KEY, fingerprint TEXT, state TEXT,
    result_json TEXT, created_at INTEGER, updated_at INTEGER)`);
  const store = policy.createDbIdempotencyStore(db);
  const scope = 'api-agent-buy:9:kunci-db';
  assert.equal(store.lookup(scope), null);
  assert.equal(store.cancelIfAbsent(scope).state, 'cancelled');
  assert.equal(store.claim(scope, '7-Jam:6281234567890').state, 'conflict');
  const scope2 = 'api-agent-buy:9:kunci-db-2';
  assert.equal(store.claim(scope2, '7-Jam:6281234567890').state, 'new');
  store.beginEffect(scope2);
  assert.equal(store.lookup(scope2).state, 'uncertain');
  store.complete(scope2, { success: true, data: { voucherCode: '87654321' } });
  assert.equal(store.lookup(scope2).state, 'done');
  assert.equal(store.lookup(scope2).result.data.voucherCode, '87654321');
});

test('endpoint status seller + APK cek otomatis, bukan periksa riwayat', () => {
  const api = read('routes/customerAPI.js');
  assert.match(api, /router\.post\('\/agent\/buy-voucher\/status', requireAgentApiAuth/);
  assert.match(api, /cancelIfAbsent\(idemScope\)/);
  assert.match(api, /idempotency_state: 'done'/);
  // Nomor pembeli dinormalisasi server, sidik sama APK.
  assert.match(api, /validateBuyerPhoneId\(\s*\(req\.body \|\| \{\}\)\.buyer_phone/);
  assert.match(api, /claim\(idemScope, pId \+ ':' \+ String\(buyer_phone/);
  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/agent/AgentHomeFragment.kt');
  assert.match(kt, /buy-voucher\/status/);
  assert.match(kt, /resolvePendingSellVoucherOnOpen/);
  assert.match(kt, /val fingerprint = "\$priceId:\$buyerPhone"/);
  assert.doesNotMatch(kt, /Kiriman sebelumnya hasilnya belum pasti dan isiannya berbeda/);
  const submit = read('android-app/app/src/main/java/net/gobes/billing/util/SubmitOutcome.kt');
  assert.match(submit, /fun peek\(scope: String\)/);
  assert.match(submit, /fun clearProven\(scope: String\)/);
});

test('daftar pelanggan: sesi MikroTik tidak menimpa sesi login', () => {
  const ejs = read('views/admin/customers.ejs');
  assert.doesNotMatch(ejs, /const session = username/);
  assert.match(ejs, /const _mtSession = username/);
  assert.match(ejs, /const _isAdminLogin = typeof session !== 'undefined' && session && session\.isAdmin/);
  assert.match(ejs, /if \(_isAdminLogin\) \{ %><button type="button" aria-label="Hapus permanen pelanggan"[^>]*>.*Hapus Permanen<\/button>/s);
  assert.match(ejs, /<% if \(_isAdminLogin\) \{ %>\s*<!-- Modal Hapus Permanen/);
});

test('render daftar: Admin online+offline lihat Hapus Permanen, Kasir tidak', async () => {
  const ejs = require('ejs');
  const file = path.join(ROOT, 'views/admin/customers.ejs');
  const cust = (id, username) => ({
    id, name: 'Pelanggan ' + id, phone: '08120000000' + id,
    pppoe_username: username, hotspot_username: '', connection_type: 'pppoe',
    package_id: 1, package_name: '004', package_price: 10000,
    router_id: 2, router_name: 'PPPoE', address: 'Panaragan',
    status: 'active', area: '', genieacs_tag: '', balance: 0,
    unpaid_count: 0, due_unpaid_count: 0, unpaid_amount: 0,
    pppoe_password_display: 'tersimpan', pppoe_password_hashed: false,
    hotspot_password_display: '', hotspot_password_hashed: false,
    install_date: '2026-12-19', isolate_day: 2, auto_isolate: 1,
    no_broadcast_tagihan: 0, is_radius: 0, isolir_profile: 'isolir',
    bytes_in: 0, bytes_out: 0,
  });
  const base = {
    lang: 'id', company: 'Gobes Net', msg: null,
    t: (k, d) => d || k, getNowLocal: () => '2026-12-26 20:00',
    stats: { total: 2, active: 2, suspended: 0, inactive: 0, ditangguhkan: 0 },
    customers: [cust(1, 'online-user'), cust(2, 'offline-user')],
    packages: [{ id: 1, name: '004', price: 10000 }],
    routers: [{ id: 2, name: 'PPPoE', host: '192.168.33.1', is_active: 1 }],
    olts: [], odps: [], collectors: [], areas: [], masterAreas: [],
    search: '', filterStatus: '', filterArea: '', selectedRouterId: null,
    settings: { radius_enabled: '0' },
    sidebarSections: [], sidebarBottomNavItems: [], assetVersion: 'test',
    sidebarSelectedRouterId: null, sidebarRouterPage: '/admin/customers',
    activeSessionsMap: new Map([['online-user',
      { uptime: '1h', ip: '10.0.0.2', type: 'pppoe', bytesIn: 1, bytesOut: 2 }]]),
  };
  const admin = await ejs.renderFile(file,
    { ...base, session: { isAdmin: true, isCashier: false } });
  assert.equal((admin.match(/openDeletePermanent\(\+this\.dataset\.idx\)/g) || []).length, 2,
    'admin online+offline dua tombol');
  assert.match(admin, /id="deletePermanentModal"/);
  assert.match(admin, /data-pppoe-username="online-user"/);
  assert.match(admin, /data-pppoe-username="offline-user"/);
  const kasir = await ejs.renderFile(file,
    { ...base, session: { isAdmin: false, isCashier: true } });
  assert.doesNotMatch(kasir, /Hapus Permanen<\/button>/);
  assert.doesNotMatch(kasir, /id="deletePermanentModal"/);
});

test('form edit PPPoE: nama tersimpan tampil, kosong tidak menghapus', () => {
  const ejs = read('views/admin/customers.ejs');
  assert.match(ejs, /function editCust\(idx, btn\)/);
  assert.match(ejs, /c\.pppoe_username \|\| \(btn && btn\.dataset \? btn\.dataset\.pppoeUsername/);
  assert.match(ejs, /buildEditPppoeOptions\(\[\], _storedPppoe, _storedPppoe\)/);
  assert.match(ejs, /belum terisi di database\. Pilih persis secret MikroTik/);
  assert.match(ejs, /penulisan harus persis sama agar isolir tidak tertukar/);
  const route = read('routes/adminPortal.js');
  assert.match(route, /prevCust\.pppoe_username/);
  assert.match(route, /tidak boleh menghapus\/menukar secret/);
});

test('penolakan seller sebelum efek = definiteNoEffect, bukan uncertain', () => {
  const svc = read('services/agentService.js');
  const seg = svc.slice(svc.indexOf('async function sellVoucherAsAgent'),
    svc.indexOf('  let created = null;'));
  assert.doesNotMatch(seg, /throw new Error\(/);
  assert.match(seg, /noEffectError\('Saldo agent tidak cukup'\)/);
  assert.match(seg, /noEffectError\('Akun agent tidak aktif'\)/);
  const api = read('routes/customerAPI.js');
  assert.match(api, /definiteNoEffectError\(svcErr\)/);
});

test('ganti tipe koneksi tidak menghapus username PPPoE tersimpan', () => {
  const route = read('routes/adminPortal.js');
  assert.match(route, /delete req\.body\.pppoe_username;\s+delete req\.body\.pppoe_password;/);
  assert.doesNotMatch(route, /if \(connectionType !== 'pppoe'\) req\.body\.pppoe_username = '';/);
  const imp = read('utils/customerImport.js');
  assert.match(imp, /Username PPPoE/);
  assert.match(imp, /tidak tersimpan setengah-jadi/);
  const svc = read('services/customerService.js');
  assert.match(svc, /tidak dibuat setengah-jadi/);
});
