'use strict';
/**
 * Regresi speedometer PPPoE/Voucher bergantian 0/gabungan + Peak.
 * Satu sumber counter delta (observeWanCounter) dipakai bundle poll
 * dan sampler live; DOM membaca sumber per-peran dari sampel yang
 * sama dengan KPI gabungan. Tanpa jaringan/DB live/WA/pembayaran.
 * Jalankan: node scripts/test-noc-speedometer-satu-counter.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (actual, expected, msg) => {
  checks++; assert.strictEqual(actual, expected, `${msg}: ${actual} !== ${expected}`);
};
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };

// ─── Stub modul server (pola test-noc-display) ──────────────────────────────
const dbStub = { prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 1 }) }) };
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: async () => ({ data: [] }) };
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('services/mikrotikService') || request === './mikrotikService') {
    return { getAllRouters: () => [], getConnection: async () => null };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => d, getSettings: () => ({}) };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.call(this, request, ...args);
};
const noc = require(path.join(root, 'services/nocService.js'));
const I = noc._internals;
Module._load = origLoad;

// ─── Satu rantai counter: live dan bundle bergantian ───────────────────────
let r = I.observeWanCounter('uji-1', 'ether1', 1_000_000, 500_000, 100_000);
eq(r.rateKnown, false, 'sampel pertama belum diketahui');
eq(r.rxBps, 0, 'belum pernah ada rate sah tampil 0 menunggu delta');

r = I.observeWanCounter('uji-1', 'ether1', 2_000_000, 750_000, 101_000); // live 1 dtk
eq(r.rateKnown, true, 'delta live sah');
eq(r.rxBps, 8_000_000, 'delta live RX 8 Mbps');
eq(r.txBps, 2_000_000, 'delta live TX 2 Mbps');

// Bundle snapshot lebih tua selesai diproses belakangan: tidak mundur, tidak 0.
r = I.observeWanCounter('uji-1', 'ether1', 1_500_000, 625_000, 100_500);
eq(r.staleObservation, true, 'snapshot bundle lama dikenali basi');
eq(r.rxBps, 8_000_000, 'snapshot lama mempertahankan rate sah, bukan 0');
eq(r.bytesIn, 2_000_000, 'byte baseline tidak mundur (statistik bulan aman)');
eq(r.sampledAt, 101_000, 'waktu sampel tetap sampel live terbaru');

// Bundle lebih baru memajukan rantai yang sama; live berikutnya lanjut darinya.
r = I.observeWanCounter('uji-1', 'ether1', 3_500_000, 1_125_000, 102_500); // bundle
eq(r.rateKnown, true, 'delta bundle sah dari baseline live');
eq(r.rxBps, 8_000_000, 'delta bundle RX konsisten 8 Mbps');
r = I.observeWanCounter('uji-1', 'ether1', 4_500_000, 1_375_000, 103_500); // live
eq(r.rxBps, 8_000_000, 'delta live sesudah bundle tetap 8 Mbps, tidak bergantian');

// Counter reset: rateKnown false tetapi nilai tampil rate sah terakhir.
r = I.observeWanCounter('uji-1', 'ether1', 10, 10, 104_500);
eq(r.rateKnown, false, 'reset belum diketahui');
eq(r.rxBps, 8_000_000, 'reset tidak menjatuhkan speedometer ke 0');
r = I.observeWanCounter('uji-1', 'ether1', 1_000_010, 260_010, 105_500);
eq(r.rateKnown, true, 'delta sesudah reset sah lagi');
eq(r.rxBps, 8_000_000, 'rate sesudah reset benar');

// Jeda sangat pendek tidak menggeser baseline.
r = I.observeWanCounter('uji-1', 'ether1', 1_100_010, 270_010, 105_600);
eq(r.sampledAt, 105_500, 'jeda <0,3 detik baseline tidak digeser');
eq(r.rxBps, 8_000_000, 'jeda pendek tampil rate terakhir');

// Jeda panjang: re-baseline, nilai tampil tetap rate terakhir.
r = I.observeWanCounter('uji-1', 'ether1', 50_000_000, 10_000_000, 140_000);
eq(r.rateKnown, false, 'jeda >20 detik basi');
eq(r.rxBps, 8_000_000, 'jeda panjang tidak jatuh 0');

// Router lain rantai sendiri, tidak dicampur.
r = I.observeWanCounter('uji-2', 'ether1', 700_000, 650_000, 101_000);
eq(r.rateKnown, false, 'router voucher baseline sendiri');
r = I.observeWanCounter('uji-2', 'ether1', 1_950_000, 962_500, 102_000);
eq(r.rxBps, 10_000_000, 'rate voucher sendiri 10 Mbps');

// ─── Peak: sampel duplikat tidak mengonfirmasi dirinya ─────────────────────
const combinedAt = (at, rxBps, txBps, byteBase) => ({
  rxBps, txBps, rateKnown: true, complete: true, knownSourceCount: 2,
  sourceCount: 2, sampledAt: at,
  sources: [
    { role: 'pppoe', routerId: 'uji-1', interface: 'ether1', rxBps: rxBps * 0.8,
      txBps: txBps * 0.8, rateKnown: true, rxBytes: byteBase, txBytes: byteBase / 2, sampledAt: at },
    { role: 'voucher', routerId: 'uji-2', interface: 'ether1', rxBps: rxBps * 0.2,
      txBps: txBps * 0.2, rateKnown: true, rxBytes: byteBase / 2, txBytes: byteBase / 4, sampledAt: at }
  ]
});
const t0 = Date.now();
let stats = I.recordCombinedTraffic(combinedAt(t0, 80e6, 20e6, 1e9), {}, t0, true);
eq(stats.peakToday, null, 'sampel pertama belum jadi puncak hari');
// Sampel yang sama dicatat lagi (SSE + poll): tidak boleh terkonfirmasi.
stats = I.recordCombinedTraffic(combinedAt(t0, 80e6, 20e6, 1e9), {}, t0, true);
eq(stats.peakToday, null, 'sampel duplikat tidak mengonfirmasi Peak dirinya');
stats = I.recordCombinedTraffic(combinedAt(t0 + 1000, 80e6, 20e6, 1.01e9), {}, t0 + 1000, true);
ok(stats.peakToday && stats.peakToday.totalMbps === 100,
  'sampel kedua berbeda mengonfirmasi puncak 100 Mbps');
// Lonjakan artefak lalu duplikatnya: puncak tidak naik.
stats = I.recordCombinedTraffic(combinedAt(t0 + 2000, 1600e6, 400e6, 1.02e9), {}, t0 + 2000, true);
eq(stats.peakToday.totalMbps, 100, 'lonjakan belum terkonfirmasi tidak jadi Peak');
stats = I.recordCombinedTraffic(combinedAt(t0 + 2000, 1600e6, 400e6, 1.02e9), {}, t0 + 2000, true);
eq(stats.peakToday.totalMbps, 100, 'duplikat lonjakan tidak mengonfirmasi artefak');
stats = I.recordCombinedTraffic(combinedAt(t0 + 3000, 80e6, 20e6, 1.03e9), {}, t0 + 3000, true);
eq(stats.peakToday.totalMbps, 100, 'kembali normal, Peak tetap 100 Mbps');

// Store: Peak sebagian (satu MikroTik) ditolak.
const { createTrafficStatsStore } = require('../utils/nocTrafficStats');
const store = createTrafficStatsStore({ filePath: null });
let s = store.record({ at: t0, sources: [{ key: '1|ether1', rxBytes: 0, txBytes: 0 }],
  rxBps: 500e6, txBps: 50e6, peakRxBps: 500e6, peakTxBps: 50e6, peakAt: t0,
  peakConfirmed: true, rateKnown: true, complete: false });
eq(s.peakToday, null, 'puncak sebagian tidak dicatat sebagai puncak gabungan');
s = store.record({ at: t0 + 1000, sources: [{ key: '1|ether1', rxBytes: 1000, txBytes: 1000 }],
  rxBps: 500e6, txBps: 50e6, peakRxBps: 500e6, peakTxBps: 50e6, peakAt: t0 + 1000,
  peakConfirmed: true, rateKnown: true, complete: true });
ok(s.peakToday && s.peakToday.totalMbps === 550, 'puncak gabungan lengkap tercatat');

// ─── DOM: sumber per-peran, anti 0/gabungan, Peak sesi ─────────────────────
const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const start = ejs.indexOf('    // Format Speed');
const end = ejs.indexOf('    let liveSpeedSource = null;');
ok(start > 0 && end > start, 'blok renderLiveSpeed ditemukan');
const code = ejs.slice(start, end).replace(/setInterval\([\s\S]*?\}, 250\);/, '');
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
  nocNumberOrNull: (v) => (v === null || v === undefined || v === '' ||
    !Number.isFinite(Number(v)) ? null : Number(v)),
  fmtIdPercent: (v) => `${Number(v).toFixed(1).replace('.', ',')}%`,
  fmtIdTrim: (v) => String(Math.round(Number(v) || 0)),
  setInterval: () => 0
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const now = Date.now();
const src = (role, rx, tx, known) => ({
  role, interface: role === 'pppoe' ? 'ether1-HIMNET' : 'ether1',
  rxBps: rx, txBps: tx, rateKnown: known
});

// wan sengaja bentuk gabungan: speedometer wajib angka routernya sendiri.
sandbox.renderLiveSpeed({
  rateKnown: true, complete: true, knownSourceCount: 2, sourceCount: 2,
  rxBps: 500e6, txBps: 60e6, partialRxBps: 500e6, partialTxBps: 60e6,
  sources: [src('pppoe', 400e6, 50e6, true), src('voucher', 100e6, 10e6, true)]
}, now,
{ interface: 'ether1-HIMNET + ether1', rxBps: 500e6, txBps: 60e6, rateKnown: true },
{ interface: 'ether1-HIMNET + ether1', rxBps: 500e6, txBps: 60e6, rateKnown: true });
ok(makeEl('pppoe-download').innerHTML.includes('400,0'), 'PPPoE angka sendiri, bukan gabungan');
ok(makeEl('voucher-download').innerHTML.includes('100,0'), 'Voucher angka sendiri, bukan gabungan');
eq(makeEl('kpi-rx-val').textContent, '500,00', 'KPI gabungan 500');
ok(makeEl('speedo-pppoe-peak').textContent.includes('400,0'), 'puncak sesi PPPoE 400');
ok(makeEl('kpi-rx-peak').textContent.includes('500,0'), 'puncak gabungan sesi 500');

// Re-baseline: nilai rate sah terakhir, bukan 0 bergantian.
sandbox.renderLiveSpeed({
  rateKnown: false, complete: true, knownSourceCount: 0, sourceCount: 2,
  rxBps: 500e6, txBps: 60e6, partialRxBps: 0, partialTxBps: 0,
  sources: [src('pppoe', 400e6, 50e6, false), src('voucher', 100e6, 10e6, false)]
}, now + 1000, null, null);
ok(makeEl('pppoe-download').innerHTML.includes('400,0'), 're-baseline PPPoE tidak jatuh 0');
ok(makeEl('voucher-download').innerHTML.includes('100,0'), 're-baseline Voucher tidak jatuh 0');
eq(makeEl('kpi-rx-val').textContent, '500,00', 're-baseline KPI tidak jatuh 0');

// Sebagian: KPI jumlah sampel ini, Peak gabungan tidak naik dari sebagian.
sandbox.renderLiveSpeed({
  rateKnown: false, complete: false, knownSourceCount: 1, sourceCount: 2,
  rxBps: 550e6, txBps: 66e6, partialRxBps: 450e6, partialTxBps: 56e6,
  sources: [src('pppoe', 450e6, 56e6, true), src('voucher', 100e6, 10e6, false)]
}, now + 2000, null, null);
eq(makeEl('kpi-rx-val').textContent, '550,00', 'KPI sebagian tetap jumlah sampel, bukan satu router');
ok(makeEl('voucher-download').innerHTML.includes('100,0'), 'Voucher sebagian tidak jatuh 0');
ok(makeEl('kpi-rx-peak').textContent.includes('500,0'), 'Peak gabungan tidak naik dari sampel sebagian');
ok(makeEl('speedo-pppoe-peak').textContent.includes('450,0'), 'puncak PPPoE naik dari delta sahnya');
ok(makeEl('speedo-voucher-peak').textContent.includes('100,0'), 'puncak Voucher tidak naik dari nilai basi');

// Artefak >2.500 Mbps tidak mengunci Peak sesi/skala.
sandbox.renderLiveSpeed({
  rateKnown: true, complete: true, knownSourceCount: 2, sourceCount: 2,
  rxBps: 6000e6, txBps: 60e6, partialRxBps: 6000e6, partialTxBps: 60e6,
  sources: [src('pppoe', 5900e6, 50e6, true), src('voucher', 100e6, 10e6, true)]
}, now + 3000, null, null);
ok(makeEl('kpi-rx-peak').textContent.includes('500,0'), 'artefak tidak jadi puncak gabungan sesi');
ok(makeEl('speedo-pppoe-peak').textContent.includes('450,0'), 'artefak tidak jadi puncak PPPoE sesi');

console.log(`OK test-noc-speedometer-satu-counter: ${checks} checks`);
