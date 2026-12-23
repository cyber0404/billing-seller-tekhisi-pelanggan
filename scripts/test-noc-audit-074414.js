'use strict';
/**
 * Audit 074414 NOC: judul berulang, suhu/voltase terpotong,
 * ringkasan menimpa, Chat AI menimpa ticker, speedometer 0 padahal
 * trafik ada, port kosong tapi aktif, ONT beda dashboard.
 * Fixture Chromium 1366x543/768 + 1920x1080 diukur terpisah;
 * tes ini menjaga aturan statis + logika ONT/port di nocService.
 * Tidak menyentuh pembayaran/WA/generate/hapus/isolir/MikroTik live.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..');
const view = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const svc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
const eq = (a, b, n) => ok(a === b, `${n}: ${a} !== ${b}`);

// Judul berulang: satu judul PON, judul grafik tetap, badge ringkasan
eq((view.match(/<div class="ont-alert-section-title">Kesehatan PON \/ OLT<\/div>/g) || []).length, 0,
  'judul seksi PON ganda hilang');
ok(view.includes("chartTitle.innerHTML = '<i class=\"bi bi-activity\"></i> Grafik Trafik Langsung'"),
  'judul grafik tidak mengulang nama WAN selector/panel');
ok(view.includes(": 'Terbaru';"), 'badge Ringkasan tidak mengulang Hari Ini');
ok(view.includes('Kesehatan PON / OLT') && view.includes('Ringkasan Hari Ini'),
  'judul panel utama tetap ada');

// Suhu + voltase dua router tampil, bukan tooltip saja
ok(view.includes("'Suhu & Voltase 2 MikroTik'"), 'judul KPI suhu+voltase');
ok(view.includes('hwKpiText') && view.includes('voltText(hw)'),
  'KPI menampilkan voltase dua router');
ok(view.includes('#kpi-temp-val, #kpi-volt-val { font-size: 10.5px !important; }'),
  'KPI suhu+voltase muat 1366x543');

// Ringkasan kanan padat + clamp 2 baris (tidak menimpa)
ok(view.includes('-webkit-line-clamp: 2'), 'nilai ringkasan clamp 2 baris');
ok(view.includes('aktif • ${fmtIdTrim(categories.pppoeSecrets.offline, 0)} putus'),
  'secret PPPoE padat, rincian di title');
ok(!view.includes('nonaktif (total ${fmtIdTrim(categories.pppoeSecrets.total, 0)})'),
  'teks secret panjang yang terpotong hilang');
ok(view.includes('Kritis ≤-27:'), 'baris kritis ONT padat');
ok(view.includes('AUDIT 074414 NOC'), 'blok CSS audit 074414 ada');

// Chat AI setinggi ticker di semua tinggi desktop
ok(view.includes('.noc-chat-fab { height: 20px; bottom: 4px;'), 'Chat AI 543 setinggi ticker');
ok(view.includes('.noc-chat-fab { height: 25px; bottom: 7px;'), 'Chat AI 768 setinggi ticker');
ok(view.includes('.noc-chat-fab { height: 28px; bottom: 12px;'), 'Chat AI fullscreen setinggi ticker');
ok(view.includes('.noc-ticker-bar { margin-right: 104px; }'), 'ticker reservasi ruang Chat AI 543');

// Speedometer 0 padahal trafik ada
ok(view.includes('fromCombined.rxBps === 0 && fromCombined.txBps === 0'),
  'sampel gabungan 0 tidak menimpa WAN bertrafik');
ok(view.includes('Math.min(peak * 1.02, mbps * 2 + 10)') && view.includes('stableSpeedoScale'),
  'skala speedometer tidak digelembungkan puncak sesi');

// Port kosong tapi aktif: peringatan hanya bila terbukti dipakai
ok(svc.includes('(iface.trafficMeasured || iface.recommendedUplink)'),
  'port kosong link idle tanpa traffic tidak diperingatkan tiap poll');
ok(svc.includes('needsMonitorPrompt'), 'prompt Pengaturan port kosong tetap ada');

// ONT beda dashboard: definisi online sama (inform segar / PPPoE aktif)
ok(svc.includes('function applyPppoeOnlineToAcs'), 'penyesuaian online ONT ada');
ok(svc.includes('freshActivePppoeNames()'), 'dashboard memakai definisi online yang sama');
ok(view.includes('ONT ACS') && view.includes('ONU di OLT:'),
  'label sumber ACS vs OLT eksplisit di NOC');
ok(view.includes('onlineViaPppoe'), 'NOC menyebut ONT online via PPPoE aktif');

// Logika applyPppoeOnlineToAcs (stub DB/MikroTik, tanpa jaringan)
const dbStub = { prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 1 }) }) };
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: async () => ({ data: [] }) };
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('services/mikrotikService') || request === './mikrotikService') {
    return { getAllRouters: () => [], getConnection: async () => null };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => d, getSettings: () => ({}), saveSettings: () => true };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.call(this, request, ...args);
};
try {
  const noc = require(path.join(root, 'services/nocService.js'));
  const apply = noc._internals.applyPppoeOnlineToAcs;
  const stats = {
    total: 3, online: 1, onlinePercent: 33.3, longestOfflineTotal: 2,
    devices: [
      { label: 'A', pppoeUsername: 'user-a', online: true },
      { label: 'B', pppoeUsername: 'user-b', online: false, offlineMs: 3600e3 },
      { label: 'C', pppoeUsername: 'user-c', online: false, offlineMs: 7200e3 }
    ],
    longestOffline: [
      { label: 'C', pppoeUsername: 'user-c' },
      { label: 'B', pppoeUsername: 'user-b' }
    ]
  };
  const out = apply(stats, new Set(['user-b']));
  eq(out.online, 2, 'ONT inform basi + PPPoE aktif = online seperti dashboard');
  eq(out.onlineViaPppoe, 1, 'onlineViaPppoe terhitung');
  eq(out.onlinePercent, 66.7, 'persen online ikut definisi dashboard');
  eq(out.longestOffline.length, 1, 'ONT online via PPPoE keluar dari offline terlama');
  eq(out.longestOffline[0].label, 'C', 'offline terlama tersisa yang benar-benar offline');
  eq(apply(stats, new Set()).online, 1, 'tanpa sesi aktif angka tidak berubah');
  eq(apply(stats, new Set(['user-a'])).onlineViaPppoe, 0,
    'ONT sudah online tidak dihitung dobel');
  const pub = noc.toPublicNocData({ acs: out, traffic: {}, clients: {} });
  eq(pub.acs.onlineViaPppoe, 1, 'proyeksi publik membawa onlineViaPppoe agregat');
} catch (e) {
  fail++; console.log('FAIL require nocService:', e && e.stack || e);
} finally {
  Module._load = origLoad;
}

console.log(`test-noc-audit-074414: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
