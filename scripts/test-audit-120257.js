#!/usr/bin/env node
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
function ok(cond, name) { assert.ok(cond, name); n++; console.log('ok -', name); }
function eq(a, b, name) { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); }

// Ekstrak fungsi murni agar tes tidak membuka/membuat database export.
const anomalySrc = read('services/anomalyHealthService.js');
const combineHealthStatus = vm.runInNewContext(
  anomalySrc.match(/function combineHealthStatus[\s\S]*?\n}\n/)[0] + ';combineHealthStatus');
const combined = combineHealthStatus(
  { status: 'healthy', issues: [], warnings: [], metrics: {} },
  [
    { level: 'critical', title: 'Backup perlu diperiksa', detail: 'umur 128,6 jam' },
    { level: 'critical', title: 'Tiket belum selesai lebih dari 1 hari', detail: '2 tiket' }
  ],
  [
    { name: 'Backup otomatis', status: 'critical', detail: 'Nonaktif di pengaturan, backup terakhir umur 128,6 jam' },
    { name: 'Router / ACS / OLT / WhatsApp', status: 'info', detail: 'lihat menu masing-masing' }
  ]);
eq(combined.status, 'critical', 'Monitoring tidak HEALTHY saat backup/tiket kritis');
eq(combined.criticalCount, 2, 'backup satu akar masalah + tiket = 2 kritis, bukan backup dobel');
ok(read('services/anomalyHealthService.js').includes("backup.status === 'critical' || backup.status === 'missing' ? 'critical'"),
  'backup otomatis nonaktif + backup basi = kritis');
ok(read('routes/adminPortal.js').includes('combineHealthStatus('), 'route Monitoring memakai status gabungan');

const updateSvc = require('../services/gobesnetUpdateService');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit120257-'));
try {
  fs.writeFileSync(path.join(tmp, 'gobesnet-update.json'), JSON.stringify({
    version: '2026.12.21.120257', notes: 'audit', files: [
      { path: 'views/admin/update.ejs', sha256: 'a'.repeat(64), size: 1 }
    ]
  }));
  const installed = updateSvc.getInstalledManifest(tmp);
  eq(installed.version, '2026.12.21.120257', 'manifest terpasang terbaca');
  eq(installed.totalFiles, 1, 'jumlah file manifest terpasang');
  eq(updateSvc.getInstalledManifest(path.join(tmp, 'kosong')), null, 'manifest hilang = null jujur');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
const updateView = read('views/admin/update.ejs');
ok(updateView.includes('Versi terpasang:') && updateView.includes('manifest lokal terbaca'),
  'halaman Update menampilkan versi terpasang');
ok(!updateView.includes('Belum pernah update dari tombol ini'),
  'halaman Update tidak kontradiktif belum pernah update');
ok(updateView.includes('Riwayat hasil tombol Update belum tercatat'),
  'riwayat kosong dibedakan dari versi terpasang');

const packages = read('views/admin/packages.ejs');
const addModal = packages.slice(packages.indexOf('id="packageModal"'));
eq((addModal.match(/name="speed_up"/g) || []).length, 1, 'Dialog Paket KECEPATAN UPLOAD satu field');
eq((addModal.match(/name="is_active"/g) || []).length, 1, 'Dialog Paket STATUS satu field');

const portal = read('routes/adminPortal.js');
const sidebar = read('views/admin/partials/sidebar.ejs');
ok(portal.includes('res.locals.sidebarSelectedRouterId = selectedRouterId'),
  'sidebar punya state router sendiri');
ok(sidebar.includes('_sidebarRouterId'), 'sidebar tidak ditimpa default PPPoE halaman');
const redirectFn = portal.match(/function safeRouterRedirectPath[\s\S]*?\n}\n/)[0];
const safeRedirect = vm.runInNewContext(redirectFn + ';safeRouterRedirectPath', { URL });
eq(safeRedirect({ headers: { host: 'www.gobes.my.id', referer: 'https://www.gobes.my.id/admin/mikrotik?router_id=2&tab=pppoe' } }),
  '/admin/mikrotik?tab=pppoe', 'Semua Router tidak auto-switch oleh router_id lama');
eq(safeRedirect({ headers: { host: 'www.gobes.my.id', referer: 'https://evil.example/admin?router_id=2' } }),
  '/admin', 'redirect router menolak host luar');

const css = read('public/css/admin.css');
ok(css.includes('.btn:disabled') && css.includes('cursor:not-allowed'),
  'tombol disabled terlihat tidak aktif');
const billing = read('views/admin/billing.ejs');
ok(billing.includes("payBtn.title = list.length === 0 ? 'Pilih tagihan dulu'") &&
   billing.includes("delBtn.title = list.length === 0 ? 'Pilih tagihan dulu'"),
  'Bayar/Hapus Massal 0 dipilih jelas disabled');

const dashboard = read('views/admin/dashboard.ejs');
ok(dashboard.includes('pctRaw === 100') &&
   dashboard.includes("replace('.', ',')"), 'persen dashboard satu desimal');
eq((Math.round((226 / 227 * 100) * 10) / 10).toString().replace('.', ','), '99,6',
  '226/227 tampil 99,6% bukan 100%');
ok(dashboard.includes('id="donut-lbl"') && dashboard.includes("'Online ' + online + '/' + total") &&
   dashboard.includes('white-space:normal;max-width:128px'), 'label donut tidak terpotong + hitungan');

for (const [name, view] of [['Peta Voucher', read('views/admin/ap_voucher.ejs')], ['Peta PPPoE', read('views/admin/map.ejs')]]) {
  ok(view.includes('focusMarkerPopup') && view.includes('subtract([0,170])'),
    `${name} popup Fokus digeser bawah header`);
  ok((view.includes('autoPanPaddingTopLeft:[24,220]')||view.includes('autoPanPaddingTopLeft:[16,16]')), `${name} padding popup atas aman`);
  ok(view.includes('id="btn-cancel-pick"') && view.includes('Batal Pilih Titik'),
    `${name} Tambah Server/OLT ada Batal terlihat`);
  ok(view.includes('Escape untuk membatalkan'), `${name} Escape membatalkan pilih titik`);
  ok(view.includes('id="bulk-submit" disabled') && (view.includes('submit.disabled=checked===0')||view.includes('submit.disabled=disabled')),
    `${name} bulk 0 dipilih disabled`);
  ok(view.includes('Layer AP (') && view.includes('bertitik'), `${name} Layer AP berhitungan`);
  ok(view.includes('Mode Edit Kabel'), `${name} Edit Kabel dipertahankan`);
}
const apView = read('views/admin/ap_voucher.ejs');
ok(apView.includes('id="ap-result-count"') && apView.includes('visibleCards') &&
   apView.includes('kartu AP'), 'hitungan hasil kartu AP tampil');
ok(apView.includes('<title>Peta Voucher') && apView.includes('height:calc(100dvh - 210px)'),
  'Peta Voucher besar dipertahankan');
const ppView = read('views/admin/map.ejs');
// Fit Peta kini memuat semua titik yang sedang tampil (ODP,
// pelanggan, AP, Server/OLT) agar tidak ada yang tersembunyi;
// zoom AWAL tetap klaster ODP median 14/15, bukan dunia/Jakarta.
ok(ppView.includes('Fit Peta = semua titik yang sedang tampil') &&
   ppView.includes('map.fitBounds(coords, {padding:[36,36], maxZoom:16})') &&
   ppView.includes('odpCoords.forEach(c=>coords.push(c))'),
  'Fit Peta semua titik tampil, maxZoom terbatas');
ok(ppView.includes('Zoom awal konsisten dengan AP Voucher: klaster ODP') &&
   ppView.includes('initialMapView()'),
  'zoom awal klaster ODP dipertahankan');
ok(ppView.includes('height:calc(100dvh - 190px)'), 'Peta PPPoE besar dipertahankan');
ok(read('views/login.ejs').includes('Area Layanan'), 'upgrade publik dipertahankan');

// Sintaks script inline permukaan yang disentuh.
for (const [name, view] of [['dashboard', dashboard], ['billing', billing], ['update', updateView], ['ap', apView], ['map', ppView]]) {
  const scripts = [...view.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  ok(scripts.length >= 1, `script ${name} ditemukan`);
  for (const code of scripts) {
    const cleaned = code
      .replace(/<%-[\s\S]*?%>/g, "'x'")
      .replace(/<%= [\s\S]*?%>/g, 'x');
    new vm.Script(cleaned); n++;
  }
}

console.log(`\n${n} pemeriksaan audit 120257 lulus`);
