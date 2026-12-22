'use strict';
const fs = require('fs');
const path = require('path');
const { createTopPanelsTracker, wibDayKey } = require('../utils/nocTopPanels');

let passed = 0;
function ok(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1); }
  passed++;
}

const t0 = Date.parse('2026-12-21T10:00:00+07:00');
const tracker = createTopPanelsTracker({});
const roster = [
  { username: 'budi', label: 'Budi Santoso', category: 'pelanggan' },
  { username: 'AP-01', label: 'AP Voucher AP-01', category: 'ap' },
  { username: 'sari', label: 'Sari', category: 'pelanggan' }
];
// Baseline: byte kumulatif sesi lama tidak diklaim hari ini.
tracker.observe(roster, new Map([
  ['budi', { downBytes: 1000000000, upBytes: 100000000 }],
  ['AP-01', { downBytes: 500000000, upBytes: 50000000 }]
]), t0);
let p = tracker.panels(t0);
ok(p.available && p.tracked === 2, 'panel PPPoE pelanggan 2 secret, AP terpisah');
ok(p.topBandwidth.length === 0, 'baseline byte tidak dikarang');
ok(p.longestOffline.length === 1 && p.longestOffline[0].secret === 'sari', 'offline baseline tampil');
ok(p.frequentOffline.length === 0, 'baseline offline tidak dihitung sering');

// Delta teramati + budi offline 2x, sari online.
tracker.observe(roster, new Map([
  ['budi', { downBytes: 1600000000, upBytes: 160000000 }],
  ['AP-01', { downBytes: 900000000, upBytes: 90000000 }],
  ['sari', { downBytes: 1000, upBytes: 100 }]
]), t0 + 60000);
tracker.observe(roster, new Map([
  ['AP-01', { downBytes: 950000000, upBytes: 95000000 }],
  ['sari', { downBytes: 2000, upBytes: 200 }]
]), t0 + 120000);
tracker.observe(roster, new Map([
  ['budi', { downBytes: 10000000, upBytes: 1000000 }],
  ['AP-01', { downBytes: 960000000, upBytes: 96000000 }],
  ['sari', { downBytes: 3000, upBytes: 300 }]
]), t0 + 180000);
tracker.observe(roster, new Map([
  ['AP-01', { downBytes: 970000000, upBytes: 97000000 }],
  ['sari', { downBytes: 4000, upBytes: 400 }]
]), t0 + 240000);
p = tracker.panels(t0 + 360000);
ok(p.topBandwidth[0].secret === 'budi' && p.topBandwidth[0].totalBytes === 660000000,
  'bandwidth terbanyak budi delta teramati');
ok(!p.topBandwidth.some(r => r.category === 'ap') &&
  !p.longestOffline.some(r => r.category === 'ap') &&
  !p.frequentOffline.some(r => r.category === 'ap'),
  'AP voucher tidak masuk daftar PPPoE pelanggan');
ok(p.frequentOffline[0].secret === 'budi' && p.frequentOffline[0].offlineCount === 2,
  'sering offline 2 kali');
ok(p.longestOffline[0].secret === 'budi' && p.longestOffline[0].offlineMs === 120000,
  'offline terlama dari transisi terakhir');
ok(wibDayKey(t0) === '2026-12-21', 'hari WIB benar');

// Hari berganti: hitungan harian reset.
const t1 = Date.parse('2026-12-22T00:01:00+07:00');
tracker.observe(roster, new Map([
  ['AP-01', { downBytes: 980000000, upBytes: 98000000 }],
  ['sari', { downBytes: 5000, upBytes: 500 }]
]), t1);
p = tracker.panels(t1);
ok(p.frequentOffline.length === 0, 'sering offline reset hari baru');
ok(p.topBandwidth.every(r => r.totalBytes < 20000000), 'bandwidth reset hari baru');

// Sumber UI/service: tabel interface hilang, 4 panel ada, seller tanpa nominal.
const root = path.join(__dirname, '..');
const read2 = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
ok(!ejs.includes('interfaces-tbody') && !ejs.includes('Physical & VLAN'),
  'tabel Interface dibuang');
for (const id of ['top-bandwidth-list', 'top-frequent-list']) {
  ok(ejs.includes(id), `panel ${id} ada`);
}
// Imam 2026-12-22: panel Terputus Terlama + Seller Terbanyak dihapus dari NOC.
for (const gone of ['top-offline-list', 'top-seller-list', '5 PPPoE Terputus Terlama', '5 Seller Penjualan Terbanyak']) {
  ok(!ejs.includes(gone), `panel dihapus Imam: ${gone}`);
}
ok(!ejs.includes('options: trafficChart.options'), 'options grafik tidak dipakai bersama');
ok(ejs.includes('voucherChart.options.scales.y.suggestedMax'), 'skala sama grafik voucher');
ok(ejs.includes("'DATA BASI'"), 'poll gagal sesudah data tampil bukan DISCONNECTED');
const noc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
ok(noc.includes('topPanels') && noc.includes("type = 'voucher_sale'"), 'payload topPanels + seller');
ok(!/topSellerSales[\s\S]{0,600}amount_sell/.test(noc), 'seller tanpa amount_sell');
ok(noc.includes('operations: operationsSummary()'), 'operations payload utama ada');
const mt = fs.readFileSync(path.join(root, 'services/mikrotikService.js'), 'utf8');
ok(mt.includes('?owner=${variant}') && !mt.includes("'?#&'"),
  'Mikhmon query owner saja tanpa query majemuk');

ok(ejs.includes('startLiveSpeedStream') && ejs.includes('renderLiveSpeed') &&
  ejs.includes('live-speed-age'), 'speed live SSE + umur data');
ok(read2('app-customer.js').includes('/api/noc/traffic-stream') &&
  read2('routes/adminPortal.js').includes('/api/mikrotik/traffic-stream'),
  'endpoint SSE publik + admin');
ok(noc.includes('getLiveTrafficSample') && noc.includes("['interfaces', 'routes']"),
  'sampler live bersama ringan');
ok(noc.includes('sampleLiveWanCounter') &&
  noc.includes("=.proplist=name,rx-byte,tx-byte,running,disabled") &&
  noc.includes('liveWanConnections') && noc.includes('intervalMs'),
  'sampler 1 detik counter WAN satu baris delta byte persisten');
ok(ejs.includes('lastLiveSpeedAt - 250'),
  'poll lama tidak menimpa sampel SSE real-time');

ok(ejs.includes('speedo-grad-pppoe') && ejs.includes('#00e5ff') &&
  ejs.includes('#ffd600') && ejs.includes('speedo-voucher-tick-4') &&
  !/alamy/i.test(ejs), 'speedometer SVG glow gradasi buatan sendiri tanpa watermark');

ok(ejs.includes('Share Tech Mono') && ejs.includes('text-shadow: 0 0 6px'),
  'font angka digital menyala glow');
console.log(`test-noc-top-panels: ${passed} lulus`);
