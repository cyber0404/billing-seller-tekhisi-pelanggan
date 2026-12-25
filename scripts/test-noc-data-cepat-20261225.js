'use strict';
/* Akar NOC live 144222: speedometer SSE jalan tetapi header
   TIDAK TERHUBUNG + panel Memuat/Belum terbaca karena
   /api/noc/data menunggu bundle MikroTik penuh (13 menu
   berurutan/router, timeout 12 dtk/menu) + snapshot 8 dtk.
   Perbaikan: menu inti dulu, menu statis cache 60 dtk,
   deadline bundle, snapshot cache-saja, stale-while-revalidate.
   Jalankan: node scripts/test-noc-data-cepat-20261225.js */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const noc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
const snap = fs.readFileSync(
  path.join(root, 'services/dashboardSnapshotService.js'), 'utf8');
const view = fs.readFileSync(
  path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };

// Bundle: inti dulu, statis dicache, deadline + timeout menu kecil
ok(noc.includes("const MENU_PRIORITY = ['resource', 'interfaces', 'pppActive'"),
  'menu inti dibaca dulu');
ok(noc.includes('routes: 60000') && noc.includes('bridgePorts: 60000') &&
   noc.includes('vlans: 60000'), 'menu bukti uplink cache 60 detik');
ok(noc.includes('const BUNDLE_DEADLINE_MS = 10000'), 'deadline bundle 10 detik');
ok(!noc.includes('}, 12000)'), 'tidak ada timeout menu 12 detik');
ok(noc.includes('stale: true, fetchedAt: hit.at'),
  'query gagal memakai cache menu terakhir berlabel stale');

// Snapshot tidak menahan poll NOC
ok(snap.includes('function getCachedDashboardSnapshot()'),
  'snapshot cache-saja tersedia');
ok(noc.includes('svc.getCachedDashboardSnapshot()'),
  'NOC jatuh ke snapshot cache sesudah tunggu singkat');

// Stale-while-revalidate payload NOC
ok(noc.includes('Stale-while-revalidate'), 'payload terakhir tampil dulu');
ok(noc.includes('stale: true, ageMs'), 'umur payload jujur dikirim');
ok(noc.includes('stale: toBool(d.stale)'), 'publik ikut stale/ageMs');
ok(view.includes("pulseText.textContent = 'DATA BASI'"),
  'header DATA BASI, panel tetap terisi');

// Tunggu ACS/live dipersingkat, lanjut latar
ok(!noc.includes('setTimeout(resolve, 1500)'),
  'tunggu ACS pertama tidak 1,5 detik');
ok(noc.includes('getLiveTrafficSample(false),\n      new Promise(resolve => setTimeout(() => resolve(null), 700))'),
  'tunggu sampel live 700ms');

ok(noc.includes('const acsPromise = getAggregatedAcsStats()') &&
   noc.includes('const snapshotPromise = dashboardSnapshotForNoc()') &&
   noc.includes('const oltPonPromise = getOltPonHealth()'),
  'ACS/snapshot/OLT sejajar bundle MikroTik');
ok(noc.includes("reject(new Error('Timeout koneksi MikroTik'))"),
  'koneksi MikroTik dibatasi 6 detik');

ok(view.includes('abort 15 detik mencakup res.json()'),
  'abort frontend mencakup body JSON');
ok(view.includes("'MEMUAT — DATA LAMBAT'"),
  'watchdog tidak memalsukan TIDAK TERHUBUNG');
ok(view.includes('loadRetryDelayMs = Math.min(10000'),
  'retry frontend backoff');
ok(view.includes('x && x.role === role'),
  'entri null sources tidak memutus render');

console.log(`noc-data-cepat: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
