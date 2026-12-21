'use strict';
/**
 * Uji fokus ACS/ONT + layout panel kanan NOC web.
 * Service di-stub (DB/MikroTik/ACS): tidak menyentuh server live,
 * WhatsApp, pembayaran, APK, atau manifest update.
 * Jalankan: node scripts/test-noc-acs-ont-layout.js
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

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
let settings = {
  use_builtin_acs: false,
  genieacs_url: 'http://acs-satu.local:7557'
};
const extraAcsServers = [
  { id: 7, name: 'ACS Dua', url: 'http://acs-dua.local:7557', status: 'active' }
];
const dbStub = {
  prepare(sql) {
    const q = String(sql);
    return {
      all() {
        if (q.includes('FROM genieacs_servers')) return extraAcsServers;
        return [];
      },
      get() { return undefined; },
      run() { return { changes: 1 }; }
    };
  }
};
// ACS Satu menjawab lambat, ACS Dua cepat: urutan chip harus tetap
// urutan konfigurasi, bukan urutan siapa menjawab duluan.
async function axiosBehavior(url) {
  if (String(url).startsWith('http://acs-satu.local')) {
    await new Promise(r => setTimeout(r, 30));
    return { data: [
      // Baris dobel serial sama: inform terbaru (RX -28) yang menang.
      { _id: 'a1', _lastInform: iso(now - 60_000),
        _deviceId: { _SerialNumber: 'SN-A' }, VirtualParameters: { RXPower: { _value: -28 } } },
      { _id: 'a2', _lastInform: iso(now - 3600_000),
        _deviceId: { _SerialNumber: 'sn-a' }, VirtualParameters: { RXPower: { _value: -31 } } },
      // Tanpa _lastInform: Events.Inform (jalur Dashboard) harus terbaca.
      { _id: 'dev-b', Events: { Inform: iso(now - 60_000) },
        VirtualParameters: { RXPower: { _value: -20 } } },
      // Tanpa serial/id sama sekali: dua ONT anonim tidak melebur jadi satu.
      { _lastInform: iso(now - 60_000), VirtualParameters: { RXPower: { _value: -22 } } },
      { _lastInform: iso(now - 60_000), VirtualParameters: { RXPower: { _value: -23 } } }
    ] };
  }
  return { data: [
    // ONT yang sama dari server lain, inform lebih lama + RX lebih buruk:
    // tidak boleh menjadi alarm segar / hitungan dobel.
    { _id: 'a-lain', _lastInform: iso(now - 7200_000),
      _deviceId: { _SerialNumber: 'SN-A' }, VirtualParameters: { RXPower: { _value: -32 } } },
    // dev-b dikenali lewat deviceId walau server ini mengirim serial.
    { _id: 'dev-b', _lastInform: iso(now - 7200_000),
      _deviceId: { _SerialNumber: 'SN-B' }, VirtualParameters: { RXPower: { _value: -30 } } }
  ] };
}

const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'axios') return { get: (...a) => axiosBehavior(...a) };
  if (request.endsWith('config/database')) return dbStub;
  if (request.endsWith('services/mikrotikService') || request === './mikrotikService') {
    return { getAllRouters: () => [], getConnection: async () => { throw new Error('stub'); } };
  }
  if (request.endsWith('config/settingsManager')) {
    return { getSetting: (k, d) => (settings[k] !== undefined ? settings[k] : d), getSettings: () => settings };
  }
  if (request.endsWith('config/logger')) {
    return { logger: { info() {}, warn() {}, error() {}, debug() {} } };
  }
  return origLoad.call(this, request, ...args);
};

async function main() {
  const noc = require(path.join(root, 'services/nocService.js'));
  const I = noc._internals;

  // --- Definisi online tunggal: flag lama tidak menimpa inform basi ---
  let tally = I.tallyOntDevices([
    { label: 'ONT-BASI', rx: -29, lastInformMs: now - 3600_000, online: true }
  ], now);
  eq(tally.online, 0, 'inform basi tidak terhitung online walau flag online');
  eq(tally.critical, 0, 'RX kritis basi bukan alarm segar');
  eq(tally.staleCritical, 1, 'RX kritis basi terpisah');
  eq(tally.longestOffline.length, 1, 'ONT basi masuk daftar offline');
  eq(tally.worstRx[0].fresh, false, 'RX terburuk basi ditandai tidak segar');

  // Inform masa depan: umur belum terbaca, bukan offline 0 menit.
  tally = I.tallyOntDevices([
    { label: 'ONT-FUTURE', rx: -20, lastInformMs: now + 3600_000, online: false }
  ], now);
  eq(tally.online, 0, 'inform masa depan jauh tidak online');
  eq(tally.longestOffline[0].offlineMs, null, 'umur inform masa depan belum terbaca');

  // --- Dedupe identitas ---
  const deduped = I.dedupeOntDevices([
    { label: 'SN-A', identity: { serial: 'SN-A', deviceId: 'a1' }, lastInformMs: now - 60_000, rx: -28 },
    { label: 'sn-a', identity: { serial: ' sn-a ', deviceId: 'a2' }, lastInformMs: now - 3600_000, rx: -31 },
    { label: 'dev-b', identity: { serial: '', deviceId: 'dev-b' }, lastInformMs: now - 60_000, rx: -20 },
    { label: 'SN-B', identity: { serial: 'SN-B', deviceId: 'dev-b' }, lastInformMs: now - 7200_000, rx: -30 },
    { label: 'ONT', identity: { serial: '', deviceId: '' }, lastInformMs: now - 60_000, rx: -22 },
    { label: 'ONT', identity: { serial: '', deviceId: '' }, lastInformMs: now - 60_000, rx: -23 }
  ]);
  eq(deduped.length, 4, 'dedupe serial/deviceId, ONT anonim tidak melebur');
  eq(deduped[0].rx, -28, 'baris inform terbaru menang utuh');

  const map = new Map();
  I.mergeOntDevice(map, 'sn-a', { lastInformMs: now - 3600_000, online: true, rx: -31 });
  I.mergeOntDevice(map, 'sn-a', { lastInformMs: now - 60_000, online: false, rx: -28 });
  eq(map.get('sn-a').online, false, 'merge tidak meng-OR flag online baris lama');
  eq(map.get('sn-a').rx, -28, 'merge memakai baris terbaru');

  eq(I.ontInformMs({ Events: { Inform: iso(now - 1000) } }), now - 1000,
    'Events.Inform terbaca seperti Dashboard');
  ok(Number.isNaN(I.ontInformMs({})), 'tanpa inform = NaN, bukan 0');

  // --- Fetch multi-server: total per-server = unik, urutan stabil ---
  const acs = await noc.getAcsStatsFresh();
  eq(acs.configured, true, 'ACS terkonfigurasi');
  eq(acs.available, true, 'ACS tersedia');
  eq(acs.servers.map(s => s.name).join(','), 'ACS Eksternal (NBI),ACS Dua',
    'urutan server ACS mengikuti konfigurasi, bukan kecepatan jawab');
  eq(acs.servers[0].total, 4, 'total server satu = ONT unik (dedupe baris dobel)');
  eq(acs.servers[1].total, 2, 'total server dua = ONT unik');
  eq(acs.total, 4, 'total gabungan dedupe antar-server serial+deviceId');
  eq(acs.online, 4, 'online dari inform terbaru tiap ONT');
  eq(acs.critical, 1, 'kritis segar saja');
  eq(acs.staleCritical, 0, 'RX buruk basi dari server lain tidak ikut');
  eq(acs.onlinePercent, 100, 'persen online selaras total unik');

  // --- Layout/teks panel kanan di EJS ---
  const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
  ok(ejs.includes('class="ratio-labels ont-ratio-labels"'), 'label rasio ONT bertumpuk');
  ok(ejs.includes('class="ont-server-chip"'), 'chip server ACS memakai class membungkus');
  ok(!ejs.includes('white-space:nowrap" title="${label}'), 'chip server ACS tidak nowrap inline');
  ok(ejs.includes('@media (min-width: 981px) {\n      .noc-main > .col-card:last-child'),
    'grid zero-scroll panel kanan hanya layar lebar');
  ok(ejs.includes('@media (max-width: 980px) {\n      .noc-container { padding-bottom: 76px; }'),
    'layar sempit memberi ruang tombol Chat AI');
  ok(ejs.includes('.ont-alert-label, .ont-alert-meta {'), 'label/meta peringatan ONT membungkus');
  ok(ejs.includes('id="ont-worst-section"') && ejs.includes('id="ont-offline-section"'),
    'seksi peringatan ONT punya id untuk ruang mengikuti isi');
  ok(ejs.includes("classList.toggle('is-empty', !worstRx.length)"),
    'seksi RX kosong setinggi isi (bukan flexGrow yang memperas judul)');
  ok(!ejs.includes('style.flexGrow'), 'tidak ada flexGrow memperas seksi ONT');
  ok(ejs.includes('const worstRx = Array.isArray(acs.worstRx)'),
    'worstRx terdefinisi (akar daftar belum terbaca padahal ACS terbaca)');
  ok(ejs.includes('const ontEmptyText'), 'pesan kosong ONT membedakan memuat/belum diatur/belum terbaca');
  ok(ejs.includes("'ACS belum diatur'"), 'badge kanan membedakan belum diatur vs offline');
  ok(ejs.includes('const freshWorstRx'), 'ticker RX terburuk hanya yang segar');
  ok(ejs.includes('const acsHasCounts'), 'bar/persen ONT selaras angka data terakhir');
  ok(ejs.includes('kurang dari 1 menit'), 'durasi <1 menit tidak tampil 0 menit');

  // Sintaks script utama EJS sah (placeholder EJS diganti nilai aman).
  const scriptStart = ejs.lastIndexOf('<script>');
  const scriptEnd = ejs.lastIndexOf('</script>');
  ok(scriptStart > 0 && scriptEnd > scriptStart, 'script utama NOC ditemukan');
  const code = ejs.slice(scriptStart + '<script>'.length, scriptEnd)
    .replace(/<%- JSON\.stringify\([\s\S]*?\) %>/, "'/api/noc/data'");
  new vm.Script(code); checks++;
  ok(true, 'sintaks script NOC sah');

  console.log(`OK test-noc-acs-ont-layout: ${checks} pemeriksaan lulus`);
}

main().catch((err) => { console.error(err); process.exit(1); });
