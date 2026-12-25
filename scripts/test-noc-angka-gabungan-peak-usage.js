'use strict';
/**
 * Regresi angka NOC: puncak 1.722 Mbps > kapasitas 750, pemakaian
 * satu pelanggan 14,9 TB/hari, gabungan 389 != PPPoE 298 + Voucher 117.
 * Tanpa jaringan/DB live/WA/pembayaran.
 * Jalankan: node scripts/test-noc-angka-gabungan-peak-usage.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, b, msg) => { checks++; assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); };
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };

// ─── Pemakaian per pelanggan: reset tidak menambah counter utuh ────────────
const { createTopPanelsTracker, wibDayKey } = require('../utils/nocTopPanels');
const t0 = Date.parse('2026-12-25T10:00:00+07:00');
const roster = [{ username: 'budi', label: 'Budi', category: 'pelanggan' }];
const tracker = createTopPanelsTracker({});
const feed = (down, up, at) => tracker.observe(roster,
  new Map([['budi', { downBytes: down, upBytes: up }]]), at);
feed(5e11, 1e10, t0);                       // acuan sesi lama
feed(5.001e11, 1.0001e10, t0 + 60000);      // +100 MB sah
// Satu sesi berakhir: jumlah interface turun. Dulu +500 GB utuh.
feed(2e11, 4e9, t0 + 120000);
feed(2.001e11, 4.001e9, t0 + 180000);       // +100 MB sah
feed(1e11, 2e9, t0 + 240000);               // turun lagi, dulu +100 GB
let p = tracker.panels(t0 + 240000);
eq(p.topBandwidth[0].totalBytes, 202000000,
  'counter turun hanya acuan baru, bukan menambah byte kumulatif');
// Delta mustahil (>1 Gbps per pelanggan) ditolak.
feed(1e11 + 5e11, 2e9, t0 + 300000);
p = tracker.panels(t0 + 300000);
eq(p.topBandwidth[0].totalBytes, 202000000, 'delta artefak 500 GB/60 dtk ditolak');

// State lama mustahil 14,9 TB dibuang, bukan ditampilkan.
const tmp = fs.mkdtempSync(path.join(root, '.noc-top-test-'));
const stateFile = path.join(tmp, 'top.json');
fs.writeFileSync(stateFile, JSON.stringify({
  lastObservedAt: t0,
  users: { budi: { label: 'Budi', secret: 'budi', category: 'pelanggan',
    online: true, offlineSince: null, offlineCount: 0,
    day: wibDayKey(t0), downBytes: 14.9e12, upBytes: 0,
    lastDown: 5e11, lastUp: 1e10 } }
}));
const legacy = createTopPanelsTracker({ filePath: stateFile });
p = legacy.panels(t0);
eq(p.topBandwidth.length, 0, 'total tersimpan 14,9 TB mustahil tidak tampil');
// Delta pertama state lama (tanpa waktu counter) hanya acuan.
legacy.observe(roster, new Map([['budi',
  { downBytes: 9e11, upBytes: 1e10 }]]), t0 + 60000);
eq(legacy.panels(t0 + 60000).topBandwidth.length, 0,
  'delta tanpa jeda terverifikasi tidak diklaim');
legacy.observe(roster, new Map([['budi',
  { downBytes: 9.001e11, upBytes: 1e10 }]]), t0 + 120000);
eq(legacy.panels(t0 + 120000).topBandwidth[0].totalBytes, 100000000,
  'delta sah sesudah acuan baru terhitung');
fs.rmSync(tmp, { recursive: true, force: true });

// ─── Store statistik: peak di atas kapasitas ditolak/disaring ─────────────
const { createTrafficStatsStore } = require('../utils/nocTrafficStats');
const cap = { rxMbps: 750, txMbps: 750 };
const store = createTrafficStatsStore({ filePath: null });
let s = store.record({ at: t0, sources: [{ key: '1|ether1', rxBytes: 0, txBytes: 0 }],
  rxBps: 1722e6, txBps: 10e6, peakRxBps: 1722e6, peakTxBps: 10e6, peakAt: t0,
  peakConfirmed: true, rateKnown: true, complete: true, capacity: cap });
eq(s.peakToday, null, 'peak unduh 1.722 > kapasitas 750 tidak dicatat');
s = store.record({ at: t0 + 1000, sources: [{ key: '1|ether1', rxBytes: 1000, txBytes: 1000 }],
  rxBps: 415e6, txBps: 40e6, peakRxBps: 415e6, peakTxBps: 40e6, peakAt: t0 + 1000,
  peakConfirmed: true, rateKnown: true, complete: true, capacity: cap });
eq(s.peakToday.rxMbps, 415, 'peak sah di bawah kapasitas tercatat');
// Delta counter artefak tidak masuk total hari/bulan.
const before = s.today.totalBytes;
s = store.record({ at: t0 + 2000,
  sources: [{ key: '1|ether1', rxBytes: 5e11, txBytes: 1000 }],
  rxBps: 100e6, txBps: 10e6, peakConfirmed: false,
  rateKnown: true, complete: true, capacity: cap });
eq(s.today.totalBytes, before, 'delta counter >2,5 Gbps tidak masuk total');
// Peak artefak lama di file disaring summary + diganti peak sah.
const store2 = createTrafficStatsStore({ filePath: null });
store2.record({ at: t0, sources: [], rxBps: 1722e6, txBps: 10e6,
  peakRxBps: 1722e6, peakTxBps: 10e6, peakAt: t0,
  peakConfirmed: true, rateKnown: true, complete: true, capacity: {} });
eq(store2.summary(t0, cap, {}).peakToday, null,
  'peak lama 1.722 disaring saat kapasitas diketahui');
s = store2.record({ at: t0 + 1000, sources: [], rxBps: 415e6, txBps: 40e6,
  peakRxBps: 415e6, peakTxBps: 40e6, peakAt: t0 + 1000,
  peakConfirmed: true, rateKnown: true, complete: true, capacity: cap });
eq(s.peakToday.rxMbps, 415, 'peak sah mengganti artefak lama yang lebih besar');

// ─── Service: gabungan = jumlah dua router, satu sumber ───────────────────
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

const iface = (name, rx, tx) => ({ name, rxSpeedBps: rx, txSpeedBps: tx,
  rateKnown: true, bytesIn: 1e9, bytesOut: 5e8, snapshotAt: t0 });
const combined = I.combinedTraffic([
  { role: 'pppoe', routerId: 1, iface: iface('ether1', 298e6, 30e6) },
  { role: 'voucher', routerId: 2, iface: iface('ether1', 117e6, 12e6) }
]);
eq(combined.rxBps, 415e6, 'gabungan unduh = 298 + 117');
eq(combined.txBps, 42e6, 'gabungan unggah = 30 + 12');
eq(I.wanShapeFromCombined(combined, 'pppoe').rxBps, 298e6, 'WAN PPPoE dari sampel gabungan');
eq(I.wanShapeFromCombined(combined, 'voucher').rxBps, 117e6, 'WAN Voucher dari sampel gabungan');
eq(I.wanShapeFromCombined(combined, 'lain'), null, 'peran absen = null, bukan snapshot lain');
// Dual-role satu interface fisik tidak dihitung dobel.
const dual = I.combinedTraffic([
  { role: 'pppoe', routerId: 1, dualRole: true, iface: iface('ether1', 298e6, 30e6) },
  { role: 'voucher', routerId: 1, dualRole: true, iface: iface('ether1', 298e6, 30e6) }
]);
eq(dual.rxBps, 298e6, 'interface fisik sama tidak dobel di gabungan');

// Peak service: duplikat SSE+poll (now berbeda, counter sama) dan
// artefak di atas kapasitas yang berulang tidak jadi peak hari.
const settings = { noc_capacity_rx_mbps: 750, noc_capacity_tx_mbps: 750 };
const sampleAt = (at, rx, tx, base) => ({
  rxBps: rx, txBps: tx, rateKnown: true, complete: true,
  knownSourceCount: 2, sourceCount: 2, sampledAt: at,
  sources: [
    { role: 'pppoe', routerId: 'p1', interface: 'ether1', rxBps: rx * 0.7,
      txBps: tx * 0.7, rateKnown: true, rxBytes: base, txBytes: base / 2, sampledAt: at },
    { role: 'voucher', routerId: 'v1', interface: 'ether1', rxBps: rx * 0.3,
      txBps: tx * 0.3, rateKnown: true, rxBytes: base / 2, txBytes: base / 4, sampledAt: at }
  ]
});
const now0 = Date.now();
let stats = I.recordCombinedTraffic(sampleAt(now0, 1722e6, 10e6, 1e9), settings, now0, true);
ok(!stats.peakToday || stats.peakToday.rxMbps <= 825, 'artefak 1.722 bukan peak (1)');
stats = I.recordCombinedTraffic(sampleAt(now0, 1722e6, 10e6, 1e9), settings, now0 + 5000, true);
ok(!stats.peakToday || stats.peakToday.rxMbps <= 825,
  'duplikat counter sama via poll tidak mengonfirmasi peak');
stats = I.recordCombinedTraffic(sampleAt(now0 + 1000, 1722e6, 10e6, 1.2e9), settings, now0 + 1000, true);
ok(!stats.peakToday || stats.peakToday.rxMbps <= 825,
  'artefak berulang di atas kapasitas tetap bukan peak');
stats = I.recordCombinedTraffic(sampleAt(now0 + 2000, 415e6, 42e6, 1.3e9), settings, now0 + 2000, true);
stats = I.recordCombinedTraffic(sampleAt(now0 + 3000, 415e6, 42e6, 1.4e9), settings, now0 + 3000, true);
ok(stats.peakToday && stats.peakToday.rxMbps === 415,
  'peak sah 415 tercatat sesudah sampel berbeda mengonfirmasi');

// ─── DOM: KPI dihitung dari sumber, fallback snapshot lain ditolak ────────
const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const start = ejs.indexOf('    // Format Speed');
const end = ejs.indexOf('    let liveSpeedSource = null;');
ok(start > 0 && end > start, 'blok renderLiveSpeed ditemukan');
const code = ejs.slice(start, end).replace(/setInterval\([\s\S]*?\}, 250\);/, '');
const els = new Map();
const makeEl = (id) => {
  if (!els.has(id)) els.set(id, { id, textContent: '--', innerHTML: '', style: {}, title: '',
    classList: { toggle() {} } });
  return els.get(id);
};
const sandbox = {
  console,
  document: { getElementById: makeEl, querySelectorAll: () => [] },
  speedoPeakMbps: { combined: { download: 0, upload: 0 },
    pppoe: { download: 0, upload: 0 }, voucher: { download: 0, upload: 0 } },
  wibTimeLabel: () => '19.00.00',
  nocNumberOrNull: (v) => (v === null || v === undefined || v === '' ||
    !Number.isFinite(Number(v)) ? null : Number(v)),
  fmtIdPercent: (v) => `${Number(v).toFixed(1).replace('.', ',')}%`,
  fmtIdTrim: (v) => String(Math.round(Number(v) || 0)),
  setInterval: () => 0
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const src = (role, rx, tx, known = true) => ({ role, interface: 'ether1',
  rxBps: rx, txBps: tx, rateKnown: known });
// Field gabungan basi 389 + wan snapshot lain: KPI wajib 298+117=415.
sandbox.renderLiveSpeed({
  rateKnown: true, complete: true, knownSourceCount: 2, sourceCount: 2,
  rxBps: 389e6, txBps: 40e6,
  sources: [src('pppoe', 298e6, 30e6), src('voucher', 117e6, 12e6)]
}, now0,
{ interface: 'ether1', rxBps: 999e6, txBps: 99e6, rateKnown: true },
{ interface: 'ether1', rxBps: 888e6, txBps: 88e6, rateKnown: true },
{ rxMbps: 750, txMbps: 750, configured: true, percent: 55.3, status: 'normal' });
eq(makeEl('kpi-rx-val').textContent, '415,00', 'KPI gabungan = PPPoE + Voucher sampel sama');
ok(makeEl('pppoe-download').innerHTML.includes('298,0'), 'speedometer PPPoE 298');
ok(makeEl('voucher-download').innerHTML.includes('117,0'), 'speedometer Voucher 117');
// Sumber 0 re-baseline tidak diganti wan snapshot lain.
sandbox.renderLiveSpeed({
  rateKnown: false, complete: true, knownSourceCount: 1, sourceCount: 2,
  rxBps: 298e6, txBps: 30e6,
  sources: [src('pppoe', 298e6, 30e6), src('voucher', 0, 0, false)]
}, now0 + 1000, null,
{ interface: 'ether1', rxBps: 117e6, txBps: 12e6, rateKnown: true },
{ rxMbps: 750, txMbps: 750, configured: true, percent: null, status: 'unknown' });
eq(makeEl('kpi-rx-val').textContent, '298,00', 'KPI tetap jumlah sumber sampel ini');
ok(makeEl('voucher-download').innerHTML.includes('0,0'),
  'Voucher 0 dari sampel gabungan, bukan 117 snapshot lain');
// Artefak di atas kapasitas tidak jadi puncak sesi.
sandbox.renderLiveSpeed({
  rateKnown: true, complete: true, knownSourceCount: 2, sourceCount: 2,
  rxBps: 1722e6, txBps: 10e6,
  sources: [src('pppoe', 1600e6, 8e6), src('voucher', 122e6, 2e6)]
}, now0 + 2000, null, null,
{ rxMbps: 750, txMbps: 750, configured: true, percent: 229.6, status: 'critical' });
ok(makeEl('kpi-rx-peak').textContent.includes('415,0'),
  'puncak sesi gabungan tetap 415, bukan 1.722');
ok(makeEl('speedo-pppoe-peak').textContent.includes('298,0'),
  'puncak sesi PPPoE tetap 298, bukan 1.600');

console.log(`OK test-noc-angka-gabungan-peak-usage: ${checks} checks`);
