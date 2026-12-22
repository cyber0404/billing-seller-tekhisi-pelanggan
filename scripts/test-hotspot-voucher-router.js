'use strict';
/* Regresi Fokus A: Hotspot Users 5100 (pagination server, sel tanpa
   undefined), Paket Voucher sinkron profile (7-Hari 7d, 30-Hari 4w
   tampil), Manajemen Voucher filter batch, label sumber router
   PPPoE Rumahan vs Voucher. Tanpa menyentuh pembayaran. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };

// ── Hotspot: normalisasi + pagination 5100 ──────────────────────────────
const { normalizeHotspotUser, normalizeHotspotActive, paginateHotspotUsers } =
  require('../utils/hotspotUserList');
const bare = normalizeHotspotUser({ '.id': '*1', name: 'abc' });
eq(bare.id, '*1', 'id dari .id');
eq(bare.profile, '', 'profile kosong bukan undefined');
eq(bare.address, '', 'address kosong bukan undefined');
eq(bare.limitUptime, '', 'limitUptime kosong bukan undefined');
eq(bare.comment, '', 'comment kosong bukan undefined');
eq(bare.uptime, '', 'uptime kosong bukan undefined');
eq(normalizeHotspotUser({ name: 'undefined', profile: null }).name, '', 'string undefined dibersihkan');
eq(normalizeHotspotActive({}).user, '', 'active user kosong bukan undefined');
eq(normalizeHotspotActive({ user: 'u1' }).address, '', 'active address kosong bukan undefined');

const users5100 = Array.from({ length: 5100 }, (_, i) => ({
  '.id': '*' + i, name: 'vc' + String(i).padStart(5, '0'),
  profile: i % 2 ? '7-Hari' : '1-Hari', comment: i === 5099 ? 'khusus-akhir' : ''
}));
let page = paginateHotspotUsers(users5100, { page: 1, pageSize: 25 });
eq(page.rows.length, 25, '5100 halaman 1 hanya 25 baris');
eq(page.total, 5100, 'total 5100');
eq(page.pages, 204, '204 halaman @25');
page = paginateHotspotUsers(users5100, { page: 204, pageSize: 25 });
eq(page.rows.length, 25, 'halaman terakhir 204 penuh (5100/25)');
eq(page.rows[24].name, 'vc05099', 'baris terakhir benar');
page = paginateHotspotUsers(users5100, { page: 9999, pageSize: 50 });
eq(page.page, 102, 'page dijepit ke halaman terakhir @50');
eq(page.rows.length, 50, '50/halaman');
page = paginateHotspotUsers(users5100, { page: 1, pageSize: 25, q: 'khusus-akhir' });
eq(page.total, 1, 'cari server-side ketemu 1');
eq(page.totalAll, 5100, 'totalAll tetap 5100 saat tersaring');
page = paginateHotspotUsers(users5100, { q: '7-hari', pageSize: 100 });
eq(page.total, 2550, 'cari profile 7-Hari 2550');
ok(page.rows.every(u => u.profile === '7-Hari'), 'hasil saring hanya 7-Hari');
ok(!JSON.stringify(paginateHotspotUsers([{}], {})).includes('undefined'),
  'payload halaman tanpa undefined');

// ── Paket Voucher sinkron dari profile ──────────────────────────────────
const { syncVoucherPackagesFromProfiles } = require('../utils/voucherPackageSync');
const { formatVoucherValidity } = require('../utils/mikhmonParser');
const { DatabaseSync } = require('node:sqlite');
const raw = new DatabaseSync(':memory:');
raw.function('NOW_LOCAL', () => '2026-12-21 01:00:00');
raw.exec(`
  CREATE TABLE voucher_packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, router_id INTEGER,
    profile_name TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0,
    validity TEXT DEFAULT '', prefix TEXT DEFAULT '',
    code_length INTEGER NOT NULL DEFAULT 6, charset TEXT DEFAULT 'mixed',
    is_active INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT,
    UNIQUE(router_id, profile_name));
  INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active)
  VALUES (2, '7-Hari', 99999, '4w', 'GN-', 8, 'numbers', 1),
         (2, 'Paket-Lama', 5000, '1d', '', 6, 'mixed', 1);
`);
const db = { prepare: (sql) => raw.prepare(sql) };
const profiles = [
  { name: '7-Hari', onLogin: ':put (",rem,15000,7d,20000,,Disable,");' },
  { name: '30-Hari', onLogin: ':put (",rem,40000,4w,50000,,Disable,");' },
  { name: 'default', onLogin: '' }
];
const sync = syncVoucherPackagesFromProfiles(db, 2, profiles);
eq(sync.updated, 0, '7-Hari lama tidak diubah otomatis');
eq(sync.conflicts, 1, '7-Hari konflik harga/durasi ditandai');
eq(sync.inserted, 1, '30-Hari ditambahkan');
eq(sync.skipped, 1, 'profile default tanpa metadata dilewati');
eq(sync.stale, 1, 'paket lama tanpa profile dihitung stale, tidak dihapus');
const rows = raw.prepare('SELECT * FROM voucher_packages WHERE router_id=2 ORDER BY price').all();
const seven = rows.find(r => r.profile_name === '7-Hari');
const thirty = rows.find(r => r.profile_name === '30-Hari');
eq(seven.validity, '4w', '7-Hari paket lama tetap 28 hari sampai keputusan Imam');
eq(seven.price, 99999, '7-Hari harga lama tidak diubah otomatis');
eq(seven.prefix, 'GN-', 'prefix admin dipertahankan');
eq(seven.code_length, 8, 'panjang kode admin dipertahankan');
eq(seven.is_active, 1, 'status aktif admin dipertahankan');
eq(formatVoucherValidity(seven.validity), '28 hari (4w)', 'label paket lama jujur 28 hari');
eq(sync.conflictRows[0].mikrotik_validity, '7d', 'konflik menyebut durasi MikroTik 7d');
ok(thirty, '30-Hari tampil sesudah sinkron');
eq(thirty.validity, '4w', '30-Hari validity profile 4w');
eq(formatVoucherValidity(thirty.validity), '28 hari (4w)', 'label 30-Hari jujur 28 hari (4w)');
eq(thirty.is_active, 0, 'paket baru Nonaktif sampai diaktifkan admin');
const sync2 = syncVoucherPackagesFromProfiles(db, 2, profiles);
eq(sync2.inserted + sync2.updated, 0, 'sinkron kedua idempotent');
raw.close();

// ── Filter router per halaman: all sungguhan, default peran ─────────────
const portal = read('routes/adminPortal.js');
const fnSrc = portal.match(/function pageRouterSelection[\s\S]*?\n}\n/)[0];
const pageRouterSelection = vm.runInNewContext(
  'const defaultRoleRouterId = (role) => role === "voucher" ? 2 : 1;\n' +
  fnSrc + ';pageRouterSelection');
const routers = [{ id: 1, name: 'Rumahan' }, { id: 2, name: 'Voucher' }];
let sel = pageRouterSelection({ query: {} }, routers, 'voucher');
eq(sel.selectedRouterId, 2, 'Manajemen/Paket default router Voucher');
sel = pageRouterSelection({ query: { router_id: 'all' } }, routers, 'voucher');
eq(sel.explicitAll, true, 'router_id=all = semua router');
eq(sel.selectedRouterId, null, 'all tanpa filter router');
sel = pageRouterSelection({ query: {} }, routers, 'pppoe');
eq(sel.selectedRouterId, 1, 'Monitoring default PPPoE Rumahan');
sel = pageRouterSelection({ query: { router_id: '2' } }, routers, 'pppoe');
eq(sel.selectedRouterId, 2, 'pilihan eksplisit dihormati');
ok(!portal.includes("req.selectedRouterId || (req.query.router_id ? Number(req.query.router_id) : null);\n  const routers = db.prepare('SELECT id, name FROM routers WHERE is_active = 1').all();\n  res.render('admin/vouchers_packages'"),
  'Paket Voucher tidak lagi disaring sesi router halaman lain');
ok(portal.includes('syncVoucherPackagesForRouter') && portal.includes("req.query.sync"),
  'API paket sinkron + tombol paksa sinkron');
ok(portal.includes('paginateHotspotUsers(users'), 'API hotspot-users pagination server');
ok(portal.includes("roleRouterIdOrDefault(req.query.routerId, 'pppoe')"),
  'endpoint PPPoE kosong ke router PPPoE nyata');
ok(portal.includes('batchesLegacy') && portal.includes('batchesAll'),
  'batch legacy NULL dihitung terpisah + total keseluruhan jujur');
ok(portal.includes('routerId = voucherDestinationRouterId(')
  && portal.includes('confirmPppoeRouter'),
  'buat batch ke MikroTik Voucher terpilih, PPPoE butuh konfirmasi');

// ── Query batch: 2 batch / 20 voucher tidak hilang karena filter ───────
const raw2 = new DatabaseSync(':memory:');
raw2.exec(`
  CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE voucher_batches (id INTEGER PRIMARY KEY, router_id INTEGER, profile_name TEXT);
  CREATE TABLE vouchers (id INTEGER PRIMARY KEY, batch_id INTEGER, used_at TEXT);
  INSERT INTO routers VALUES (1,'Rumahan'),(2,'Voucher');
  INSERT INTO voucher_batches VALUES (1,NULL,'7-Hari'),(2,2,'30-Hari');
`);
for (let i = 1; i <= 20; i++) {
  raw2.prepare('INSERT INTO vouchers VALUES (?,?,NULL)').run(i, i <= 10 ? 1 : 2);
}
const batchSql = `SELECT b.*, r.name AS router_name,
  (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id) AS vouchers_count
  FROM voucher_batches b LEFT JOIN routers r ON r.id = b.router_id
  WHERE (? IS NULL OR b.router_id = ? OR b.router_id IS NULL) ORDER BY b.id DESC`;
eq(raw2.prepare(batchSql.replace(' OR b.router_id IS NULL','')).all(2, 2).length, 1, 'filter Voucher: legacy tidak masuk router tertentu');
eq(raw2.prepare(batchSql).all(null, null)
  .reduce((a, b) => a + b.vouchers_count, 0), 20, 'semua router: 20 voucher');
raw2.close();

// ── Tampilan: pager sungguhan + label sumber ────────────────────────────
const mik = read('views/admin/mikrotik.ejs');
ok(!mik.includes('data-gobes-pager="hotspot user"'), 'hotspot tanpa pager DOM 5100 baris');
ok(mik.includes('id="hotspot-pager-info"') && mik.includes('changeHotspotPage'),
  'pager hotspot server-side tampil');
ok(mik.includes('/admin/api/mikrotik/hotspot-summary?routerId=') && mik.includes('id="total-hotspot-count">--'), 'statistik kartu ringkasan Voucher, bukan 0 palsu');
ok(mik.includes('Router PPPoE:') && mik.includes('pppoeSourceLabel') && mik.includes('voucherSourceLabel'),
  'label sumber PPPoE/Voucher di Monitoring');
ok(!mik.includes('-- Default / Semua Router --'), 'tanpa pilihan Default/Semua yang menyesatkan');
const pkgView = read('views/admin/vouchers_packages.ejs');
ok(pkgView.includes('Sinkron dari MikroTik') && pkgView.includes('id="syncStatus"'),
  'Paket Voucher tombol + status sinkron');
ok(pkgView.includes("/admin/vouchers/packages?router_id=") && !pkgView.includes('set-active-router'),
  'filter Paket eksplisit per halaman, bukan sesi global');
const vchView = read('views/admin/vouchers.ejs');
ok(vchView.includes('value="all"') && vchView.includes('batchFilterHint') &&
   vchView.includes('Router tidak tercatat'),
  'Manajemen Voucher Semua Router + hint filter + label legacy jujur');
const nocView = read('views/admin/mikrotik_display.ejs');
ok(nocView.includes('id="kpi-hotspot-title"') && !nocView.includes('id="voucher-box-title"') &&
   nocView.includes('Router tampilan utama'),
  'NOC judul Voucher ikut nama router, panel dobel kanan hilang + selector berlabel');
const mtSvc = read('services/mikrotikService.js');
ok(mtSvc.includes('hotspotUsersPending') && mtSvc.includes('normalizeHotspotUser') &&
   mtSvc.includes('limit-uptime,mac-address,disabled,comment,uptime'),
  'service hotspot cache/dedupe + kolom lengkap ternormalisasi');
ok(!mtSvc.includes('getHotspotUsers-fallback'), 'tanpa fallback query penuh yang memberatkan');

// ── Compile + render view yang diubah ───────────────────────────────────
let ejs;
try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const t = (k, fb) => fb || k;
  const base = { lang: 'id', t, company: 'Gobes Net', session: {}, msg: null,
    sidebarSections: [], sidebarBottomNavItems: [], multiRouterMode: false, assetVersion: 'x' };
  const mikHtml = ejs.render(mik, { ...base, routers,
    activeRouterId: 1, selectedRouterId: 1,
    pppoeRouter: { id: 1, name: 'Rumahan' }, voucherRouter: { id: 2, name: 'Voucher' } },
    { filename: path.join(root, 'views/admin/mikrotik.ejs') });
  ok(mikHtml.includes('PPPoE (Rumahan)'), 'render Monitoring label PPPoE (Rumahan)');
  ok(mikHtml.includes('Hotspot Online — Voucher'), 'render Monitoring label Hotspot Voucher');
  ok(mikHtml.includes('id="hotspot-pager-info"'), 'render pager hotspot');
  const pkgHtml = ejs.render(pkgView, { ...base, routers,
    selectedRouterId: 2, explicitAll: false, voucherRouter: { id: 2, name: 'Voucher' } },
    { filename: path.join(root, 'views/admin/vouchers_packages.ejs') });
  ok(pkgHtml.includes('Sinkron dari MikroTik'), 'render Paket tombol sinkron');
  const vchHtml = ejs.render(vchView, { ...base, routers,
    selectedRouterId: null, explicitAll: true, voucherRouter: { id: 2, name: 'Voucher' },
    settings: {} },
    { filename: path.join(root, 'views/admin/vouchers.ejs') });
  ok(vchHtml.includes('Semua Router'), 'render Manajemen opsi Semua Router');
  ejs.compile(nocView, { filename: path.join(root, 'views/admin/mikrotik_display.ejs') });
  ok(true, 'compile NOC display');
} else console.log('skip - ejs tidak tersedia');

console.log('\n' + n + ' tes lulus');
