'use strict';
/* Fixture: menu 3 seksi, dashboard lipatan, token warna, ODC/skematik,
   sinkron PPPoE, impor, password admin tampil penuh, konfirmasi nama target.
   Tidak menyentuh DB live/MikroTik/WA/pembayaran. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok', n, '-', msg); }

// 1 Menu
const menuSvc = require('../services/sidebarMenuService');
const secIds = menuSvc.getSidebarSections({ isAdmin: true }).map(s => s.key);
ok(JSON.stringify(secIds) === JSON.stringify(['utama', 'administrasi', 'monitoring']), 'menu tepat 3 seksi Utama/Administrasi/Monitoring');
const items = menuSvc.MENU_DEFINITIONS || [];
ok(items.length === 47, '47 menu tetap ada (tidak ada fitur hilang)');
ok(new Set(items.map(i => i.key)).size === 47, 'key menu tidak dobel');
ok(items.every(i => i.href && i.section && ['utama', 'administrasi', 'monitoring'].includes(i.section)), 'semua menu punya href + seksi baru');
const counts = {}; items.forEach(i => counts[i.section] = (counts[i.section] || 0) + 1);
ok(counts.utama === 10 && counts.administrasi === 26 && counts.monitoring === 11, 'pembagian 10/26/11');

// 2 Sidebar ringkas
const sidebar = read('views/admin/partials/sidebar.ejs');
ok(sidebar.includes('sb-more') && sidebar.includes('Router, bahasa'), 'sidebar: router/bahasa/soundbox/palet di lipatan');
ok(/Cari menu|search/i.test(sidebar), 'sidebar: cari menu tetap terlihat');

// 3 Dashboard lipatan
const dash = read('views/admin/dashboard.ejs');
for (const id of ['dash-fold-omzet', 'dash-fold-jaringan', 'dash-fold-monitoring-ringkas']) {
  ok(dash.includes(id), 'dashboard lipatan ' + id);
}

// 4 Token warna
const css = read('public/css/admin.css');
for (const t of ['--gobes-bg', '--gobes-surface', '--gobes-text', '--gobes-border', '--gobes-primary']) {
  ok(css.includes(t), 'token ' + t);
}
for (const theme of ['light', 'dim', 'dark']) {
  ok(new RegExp('data-theme=.?' + theme).test(css), 'tema ' + theme + ' terdefinisi');
}
const map = read('views/admin/map.ejs');
ok(!/\.msc \{ background: white/.test(map) && !/\.map-toolbar \{ background: white/.test(map), 'panel peta tidak putih keras');
ok(css.includes('@media print'), 'cetak tetap ada (putih kertas pengecualian)');

// 5 ODC + skematik satu sumber
const topo = require('../services/topologyService');
ok(typeof topo.buildSchematic === 'function', 'buildSchematic diekspor');
const nodes = [{ id: 1, node_type: 'olt', name: 'OLT 1' }];
const odps = [
  { id: 10, name: 'ODC-01', node_kind: 'odc', parent_type: 'node', parent_id: 1 },
  { id: 11, name: 'ODP 2', node_kind: 'odp', parent_type: 'odc', parent_id: 10 },
  { id: 12, name: 'ODP 10', parent_type: 'node', parent_id: 1 }, // data lama tanpa kind
  { id: 13, name: 'ODP yatim', parent_type: '', parent_id: null },
];
const aps = [{ id: 21, name: 'AP A', odp_id: 11 }, { id: 22, name: 'AP salah ODC', odp_id: 10 }];
const customers = [{ id: 31, name: 'Budi', odp_id: 11 }, { id: 32, name: 'Siti', odp_id: 12 }];
const sch = topo.buildSchematic({ nodes, odps, aps, customers });
ok(sch.counts.odc === 1 && sch.counts.odp === 3, 'counts ODC/ODP terpisah, data lama = ODP');
const olt = sch.roots.find(r => r.name === 'OLT 1');
ok(olt && olt.children.some(c => c.kind === 'odc' && c.children.some(d => d.name === 'ODP 2')), 'pohon OLT→ODC→ODP');
ok(olt.children.some(c => c.name === 'ODP 10'), 'ODP lama langsung OLT tetap tampil');
const odp2 = olt.children.find(c => c.kind === 'odc').children[0];
ok(odp2.children.some(c => c.name === 'Budi') && odp2.children.some(c => c.name === 'AP A'), 'ODP→pelanggan/AP');
ok(sch.unconnected.some(u => u.name === 'ODP yatim'), 'tanpa induk masuk belum tersambung');
ok(sch.unconnected.some(u => u.name === 'AP salah ODC'), 'AP menunjuk ODC tidak dipasangkan menebak');
const links = topo.buildLinks({ nodes, odps, aps, customers });
ok(links.schematic && links.schematic.counts.odc === 1, 'buildLinks menyertakan skematik sumber sama');
ok(links.counts.odc === 1 && links.counts.distribution === 4, 'counts links ODC + distribusi');
const schematicPartial = read('views/admin/partials/topology_schematic.ejs');
ok(schematicPartial.includes('gobesOpenSchematic') && /fullscreen/i.test(schematicPartial), 'skematik zoom/fullscreen');
ok(map.includes('topology_schematic') && read('views/admin/ap_voucher.ejs').includes('topology_schematic'), 'skematik di kedua peta');
ok(map.includes('Tambah ODC') && read('views/admin/ap_voucher.ejs').includes('Tambah ODC'), 'Tambah ODC di kedua peta');
const custView = read('views/admin/customers.ejs');
ok(custView.includes("o.node_kind !== 'odc'"), 'dropdown ODP pelanggan menyaring ODC');

// 6 Sinkron PPPoE baca-saja
const { checkPppoeSync } = require('../utils/pppoeSyncCheck');
const sync = checkPppoeSync(
  [{ name: 'Budi', pppoe_username: 'budi', status: 'active' },
   { name: 'Siti', pppoe_username: 'siti', status: 'active' },
   { name: 'Joko', pppoe_username: 'joko', status: 'isolated' }],
  [{ name: 'budi', profile: '10M', disabled: 'no' },
   { name: 'joko', profile: '10M', disabled: 'no' },
   { name: 'ap-voucher-1', profile: 'voucher', disabled: 'no' }],
  { readable: true });
ok(sync.counts.matched === 1 && sync.counts.missing === 1, 'sinkron: cocok + belum ada secret');
ok(sync.counts.extra === 1 && /AP voucher/.test(sync.extra[0].note), 'secret ekstra jujur bisa AP voucher');
ok(sync.counts.disabledDiff === 1, 'isolir tapi secret enabled terdeteksi');
ok(!JSON.stringify(sync).includes('password'), 'hasil sinkron tanpa password');
const unread = checkPppoeSync([{ name: 'Budi', pppoe_username: 'budi' }], [], { readable: false });
ok(unread.readable === false && unread.counts.missing === 0, 'belum terbaca tidak disimpulkan hilang');

// 7 Impor/ekspor
const imp = require('../utils/customerImport');
const refs = { packages: [{ id: 1, name: '10M' }], routers: [{ id: 2, name: 'PPPoE' }],
  odps: [{ id: 11, name: 'ODP 2', node_kind: 'odp' }, { id: 10, name: 'ODC-01', node_kind: 'odc' }] };
const row = imp.normalizeImportRow({ Nama: 'Budi', 'PPPoE Username': 'budi', Router: 'PPPoE', ODP: 'ODP 2' }, refs);
ok(row.ok && row.data.pppoe_password === '', 'impor tanpa kolom password diterima');
const merged = imp.mergeImportWithExisting(row.data,
  { id: 5, name: 'Budi', pppoe_username: 'budi', pppoe_password: 'rahasia-lama', cable_path: '[[1,2]]', collector_id: 7 });
ok(merged.pppoe_password === 'rahasia-lama', 'impor update tidak mengosongkan password lama');
ok(merged.cable_path === '[[1,2]]' && merged.collector_id === 7, 'field internal lama utuh');
const withPw = imp.normalizeImportRow({ Nama: 'Budi', 'PPPoE Username': 'budi', 'PPPoE Password': 'baru' }, refs);
ok(withPw.data.pppoe_password === 'baru', 'kolom password opsional diterima');
ok(!imp.normalizeImportRow({ Nama: 'X', ODP: 'ODC-01' }, refs).ok, 'ODC ditolak sebagai ODP pelanggan');
ok(!imp.normalizeImportRow({ Nama: 'X', Status: 'aneh' }, refs).ok, 'status tidak dikenal dilewati');
ok(!imp.normalizeImportRow({ Nama: 'X', 'Tgl Isolir': 99 }, refs).ok, 'tanggal isolir 1-31 divalidasi');
const existing = imp.findExistingCustomer(null, { pppoe_username: 'BUDI', router_id: 2 },
  [{ id: 5, pppoe_username: 'budi', router_id: 2 }]);
ok(existing && existing.id === 5, 'dedupe username PPPoE router sama');
const portal = read('routes/adminPortal.js');
const exportBlock = portal.slice(portal.indexOf("router.get('/customers/export'"), portal.indexOf("router.post('/customers/import'"));
ok(!/Password/.test(exportBlock), 'ekspor pelanggan tetap tanpa password');
ok(portal.includes('/api/customers/pppoe-sync-check'), 'endpoint cek sinkron ada');

// 8 Password/kode operasional tampil PENUH khusus admin (Imam
// 2026-12-23, koreksi paket ini): tanpa sensor/klik mata di admin;
// non-admin/publik/export tidak menerima nilainya.
const ui = read('public/js/gobes-ui.js');
ok(ui.includes('gobesPasswordFullHtml') && !ui.includes('••••••') &&
   !ui.includes('data-gobes-password'), 'komponen password penuh tanpa mata/sensor');
ok(custView.includes('partials/password_full'), 'password pelanggan tampil penuh admin');
const agents = read('views/admin/agents.ejs');
ok(agents.includes("partials/password_full', { value: a.password_display") &&
   !agents.includes('toggleSellerPassword'), 'seller tampil penuh di daftar, tanpa mata');
ok(!portal.includes('delete safe.password_display') &&
   portal.includes('const isAdmin = Boolean(req && req.session && req.session.isAdmin)'),
  'password_display hanya sesi admin, tidak dihapus untuk admin');
ok(portal.includes('reveal-seller-password'), 'salin seller tetap endpoint teraudit');
for (const f of ['technicians', 'cashiers', 'collectors', 'routers', 'olts',
  'acs', 'acs_device', 'radius-settings', 'agent_reports']) {
  const v = read('views/admin/' + f + '.ejs');
  ok(v.includes('password_full') && !v.includes('password_masked'),
    'password tampil penuh di ' + f);
}
ok(read('views/admin/mikrotik.ejs').includes('gobesPasswordFullHtml(s.password)') &&
   read('views/admin/mikrotik.ejs').includes('gobesPasswordFullHtml(h.password)'),
  'secret/hotspot MikroTik tampil penuh admin');
ok(!fs.existsSync(path.join(root, 'views/admin/partials/password_masked.ejs')),
  'partial password_masked dihapus');

// 9 Kick/hapus nama target
ok(custView.includes('Hapus pelanggan') && custView.includes('c.name'), 'hapus pelanggan menyebut nama');
ok(custView.includes('Putus (kick) koneksi aktif pelanggan'), 'kick menyebut nama pelanggan');
ok(read('views/admin/mikrotik.ejs').includes('Hapus secret PPPoE'), 'hapus secret menyebut username');
for (const [f, label] of [['agents', 'Hapus seller'], ['cashiers', 'Hapus kasir'],
  ['technicians', 'Hapus teknisi'], ['collectors', 'Hapus kolektor'],
  ['routers', 'Hapus router'], ['olts', 'Hapus OLT'], ['packages', 'Hapus paket'],
  ['areas', 'Hapus area'], ['tickets', 'Hapus tiket'], ['promo_slides', 'Hapus slide promo']]) {
  ok(read('views/admin/' + f + '.ejs').includes(label), 'konfirmasi bernama: ' + label);
}
ok(read('views/admin/vouchers.ejs').includes('this.dataset.label'), 'hapus batch menyebut label batch');

// 10 EJS compile semua view admin
let ejs = null;
try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const views = walk(path.join(root, 'views')).filter(f => f.endsWith('.ejs'));
  for (const v of views) ejs.compile(fs.readFileSync(v, 'utf8'), { filename: v });
  ok(true, views.length + ' EJS compile');
} else {
  console.log('skip EJS compile: modul ejs tidak ada di fixture');
}
console.log('\nLULUS', n, 'pemeriksaan fixture simpel-maps');
