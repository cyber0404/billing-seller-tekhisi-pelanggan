'use strict';
/* Render DOM nyata: ekstrak formatSpeed+renderLiveSpeed dari EJS,
   jalankan dengan stub document, beri nilai counter asli audit. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const noc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
let passed = 0;
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } passed++; };

const start = ejs.indexOf('    // Format Speed');
const end = ejs.indexOf('    let liveSpeedSource = null;');
ok(start > 0 && end > start, 'blok renderLiveSpeed ditemukan');
const code = ejs.slice(start, end)
  .replace(/setInterval\([\s\S]*?\}, 250\);/, '');

const els = new Map();
const makeEl = (id) => {
  if (!els.has(id)) els.set(id, { id, textContent: '--', innerHTML: '', style: {}, title: '' });
  return els.get(id);
};
const sandbox = {
  console,
  document: { getElementById: makeEl },
  speedoPeakMbps: {
    combined: { download: 0, upload: 0 },
    pppoe: { download: 0, upload: 0 },
    voucher: { download: 0, upload: 0 }
  },
  wibTimeLabel: () => '19.00.00',
  setInterval: () => 0
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
ok(typeof sandbox.renderLiveSpeed === 'function', 'renderLiveSpeed terdefinisi');

const now = Date.now();
// Nilai nyata audit: PPPoE 493,81/54,90 + Voucher 102,95/12,24 Mbps.
sandbox.renderLiveSpeed({
  rateKnown: true, complete: true, knownSourceCount: 2,
  rxBps: 596760000, txBps: 67140000,
  partialRxBps: 596760000, partialTxBps: 67140000,
  sources: [
    { role: 'pppoe', interface: 'ether1-HIMNET', rxBps: 493810000, txBps: 54900000, rateKnown: true },
    { role: 'voucher', interface: 'ether1', rxBps: 102950000, txBps: 12240000, rateKnown: true }
  ]
}, now,
{ interface: 'ether1-HIMNET', rxBps: 493810000, txBps: 54900000, rateKnown: true },
{ interface: 'ether1', rxBps: 102950000, txBps: 12240000, rateKnown: true });

ok(makeEl('pppoe-download').textContent.includes('493.81'), 'speedometer PPPoE angka nyata bukan --');
ok(makeEl('voucher-download').textContent.includes('102.95'), 'speedometer Voucher angka nyata bukan --');
ok(makeEl('pppoe-upload').textContent.includes('54.90'), 'upload PPPoE nyata');
ok(makeEl('voucher-upload').textContent.includes('12.24'), 'upload Voucher nyata');
ok(makeEl('kpi-rx-val').textContent === '596.76', 'kartu total gabungan Download nyata');
ok(makeEl('kpi-tx-val').textContent === '67.14', 'kartu total gabungan Upload nyata');
ok(makeEl('kpi-total-bandwidth').innerHTML.includes('663.90'), 'total gabungan RX+TX nyata');
ok(makeEl('speedo-pppoe-needle').style.transform !== 'rotate(-90deg)', 'jarum PPPoE bergerak');
ok(makeEl('speedo-voucher-needle').style.transform !== 'rotate(-90deg)', 'jarum Voucher bergerak');

// Flag rateKnown hilang di proyeksi tetapi nilai counter ada: tetap tampil.
sandbox.renderLiveSpeed({
  rateKnown: true, complete: true, knownSourceCount: 2,
  rxBps: 500000000, txBps: 60000000, partialRxBps: 500000000, partialTxBps: 60000000,
  sources: []
}, now + 1000,
{ interface: 'ether1-HIMNET', rxBps: 400000000, txBps: 50000000 },
{ interface: 'ether1', rxBps: 100000000, txBps: 10000000 });
ok(makeEl('pppoe-download').textContent.includes('400.00'), 'nilai nyata tanpa flag tetap tampil PPPoE');
ok(makeEl('voucher-download').textContent.includes('100.00'), 'nilai nyata tanpa flag tetap tampil Voucher');

// Sampel SSE null/gagal sesaat tidak menghapus angka bagus jadi --.
sandbox.renderLiveSpeed(null, now + 2000, null, null);
ok(makeEl('pppoe-download').textContent.includes('400.00'), 'sampel null mempertahankan speedometer PPPoE');
ok(makeEl('kpi-rx-val').textContent === '500.00', 'sampel null mempertahankan kartu gabungan');
// Flag complete/knownSourceCount hilang tetapi nilai sumber nyata ada.
sandbox.renderLiveSpeed({
  rateKnown: false, complete: false, rxBps: 600000000, txBps: 70000000,
  sources: [
    { role: 'pppoe', interface: 'ether1-HIMNET', rxBps: 500000000, txBps: 60000000, rateKnown: false },
    { role: 'voucher', interface: 'ether1', rxBps: 100000000, txBps: 10000000, rateKnown: false }
  ]
}, now + 3000, null, null);
ok(makeEl('kpi-rx-val').textContent === '600.00', 'nilai gabungan nyata tanpa flag tetap tampil');
ok(makeEl('voucher-download').textContent.includes('100.00'), 'sumber Voucher nyata tanpa flag tetap tampil');
ok(ejs.includes('Grafik tidak boleh memblokir panel kanan'), 'render grafik terisolasi dari panel kanan');
ok(ejs.includes('overflow-y: auto; overflow-x: hidden;'), 'kolom kanan bisa scroll tanpa overlap');
ok(noc.includes('function observeWanCounter(') && !noc.includes('liveWanPrevCounter'),
  'satu rantai counter WAN bersama bundle+live, tanpa baseline kedua');
ok(noc.includes('sampleCombinedPending'), 'sampler gabungan didedupe global');

// Server: delta poll lambat + sampel live + total user satu snapshot.
ok(noc.includes('deltaSec > 20'), 'jendela delta counter pola upstream 0,3-20 detik');
ok(noc.includes('function counterRate('), 'satu inti delta counter bundle+live');
ok(/module\.exports = \{[\s\S]*?getLiveTrafficSample,/.test(noc),
  'getLiveTrafficSample diekspor untuk route SSE (akar speedometer --)');
ok(noc.includes('await sampleCombinedTrafficOnly();'),
  'sampler latar layar aktif ringan counter saja pola upstream');
ok(!noc.includes('recordCombinedTraffic(combined, settings, sampledAt, true)'),
  'statistik tidak menulis berkas sinkron tiap detik SSE');
ok(noc.includes('getLiveTrafficSample(false)') && noc.includes('knownSourceCount'),
  'poll penuh memakai sampel counter WAN live');
ok(noc.includes("hotspotClients.totalSource = 'stok-voucher'"),
  'total user satu snapshot stok (5075 vs 5076)');
ok(ejs.includes('Kartu atas SELALU total gabungan'), 'KPI tidak ditimpa pilihan grafik');
ok(ejs.includes('max-height: 38%') && ejs.includes('.ont-alert-title {\n      display: none;'),
  'panel kanan anti-overlap judul dobel hilang');
ok(ejs.includes('Data NOC terbaca'), 'ticker tidak stuck Memuat sesudah poll sukses');
// Sampel pertama sesudah restart: WAN teridentifikasi, nilai 0,
// rateKnown false -> tampil 0 menunggu sampel, bukan --.
sandbox.renderLiveSpeed({
  rateKnown: false, complete: true, knownSourceCount: 0,
  rxBps: 0, txBps: 0, partialRxBps: 0, partialTxBps: 0,
  sources: [
    { role: 'pppoe', interface: 'ether1-HIMNET', rxBps: 0, txBps: 0, rateKnown: false, wanSource: 'port' },
    { role: 'voucher', interface: 'ether1', rxBps: 0, txBps: 0, rateKnown: false, wanSource: 'port' }
  ]
}, now + 4000,
{ interface: 'ether1-HIMNET', rxBps: 0, txBps: 0, rateKnown: false, wanSource: 'port' },
{ interface: 'ether1', rxBps: 0, txBps: 0, rateKnown: false, wanSource: 'port' });
ok(makeEl('pppoe-download').textContent.includes('500.00'), 'sampel 0 belum-sah tidak menimpa PPPoE bagus');
ok(makeEl('voucher-download').textContent.includes('100.00'), 'sampel 0 belum-sah tidak menimpa Voucher bagus (anti jatuh 0)');
ok(makeEl('kpi-rx-val').textContent === '0', 'kartu gabungan sampel pertama tampil 0 bukan --');
ok(makeEl('pppoe-detail').textContent.includes('PPPoE saja'), 'detail PPPoE saja bukan gabungan');
ok(makeEl('voucher-detail').textContent.includes('Voucher saja'), 'detail Voucher saja');

console.log(`test-audit-185903-noc-dom: ${passed} lulus`);
