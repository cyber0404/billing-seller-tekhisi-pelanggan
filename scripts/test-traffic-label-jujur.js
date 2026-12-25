'use strict';
/**
 * Uji label/status jujur traffic gabungan Voucher, uplink, Port Kosong,
 * kapasitas, celah pencatatan, dan progres topologi Server/OLT/AP.
 * Tidak menyentuh pembayaran, manifest, atau data Imam.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); };

const roles = require('../utils/mikrotikInterfaceRoles');
const { createTrafficStatsStore, capacityStatus, formatGapId } =
  require('../utils/nocTrafficStats');
const nocAi = require('../utils/nocAiChat');

const ifaces = [
  { name: 'ether1', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 50e6, txSpeedBps: 5e6, bytesIn: 9e9, bytesOut: 1e9 },
  { name: 'ether8-Ke Payment', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 1e6, txSpeedBps: 1e6, bytesIn: 1e8, bytesOut: 1e8 },
  { name: 'vlan200', type: 'vlan', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 5e6, txSpeedBps: 50e6, bytesIn: 8e9, bytesOut: 9e9, vlanParent: 'ether4' }
];

// Nama interface berspasi terbaca utuh dari immediate-gw/gateway-status.
let ev = roles.detectUplinkEvidence({
  routes: [{ 'dst-address': '0.0.0.0/0', gateway: '10.0.0.1',
    'immediate-gw': '10.0.0.1%ether8-Ke Payment', active: 'true' }],
  interfaces: ifaces
});
eq(ev.name, 'ether8-Ke Payment', 'immediate-gw nama berspasi utuh');
ev = roles.detectUplinkEvidence({
  routes: [{ 'dst-address': '0.0.0.0/0', gateway: '10.0.0.1',
    'gateway-status': '10.0.0.1 reachable via ether8-Ke Payment', active: 'true' }],
  interfaces: ifaces
});
eq(ev.name, 'ether8-Ke Payment', 'gateway-status nama berspasi utuh');

// Rute tabel utama mengalahkan rute policy routing-mark.
ev = roles.detectUplinkEvidence({
  routes: [
    { 'dst-address': '0.0.0.0/0', gateway: 'vlan200', active: 'true', distance: '1', 'routing-mark': 'voucher' },
    { 'dst-address': '0.0.0.0/0', gateway: 'ether1', active: 'true', distance: '2' }
  ],
  interfaces: ifaces
});
eq(ev.name, 'ether1', 'rute utama tanpa routing-mark didahulukan');

// NAT out-interface-list: anggota daftar jadi bukti, bukan tebakan.
ev = roles.detectUplinkEvidence({
  routes: [], interfaces: ifaces,
  natRules: [{ chain: 'srcnat', action: 'masquerade', 'out-interface-list': 'WAN' }],
  interfaceListMembers: [
    { list: 'WAN', interface: 'ether1' },
    { list: 'LAN', interface: 'vlan200' },
    { list: 'WAN', interface: 'ether8-Ke Payment', disabled: 'true' }
  ]
});
eq(ev.name, 'ether1', 'NAT out-interface-list WAN terbaca');
eq(ev.source, 'nat', 'sumber bukti NAT interface-list');

// Tanda manual lama kosong/layanan tidak mematikan bukti rute:
// traffic gabungan Voucher tetap memakai uplink terbukti.
let settings = { mikrotik_interface_roles: { '2': { ether1: 'unused' } } };
eq(roles.chooseUplink(ifaces, settings, 2, 'ether1'), 'ether1',
  'bukti rute menang atas tanda kosong lama');
settings = { mikrotik_interface_roles: { '2': { ether1: 'used' } } };
eq(roles.chooseUplink(ifaces, settings, 2, 'ether1'), 'ether1',
  'bukti rute menang atas tanda layanan lama');
// Internet masuk LAN1 (keputusan Imam): manual VLAN tidak mengalahkan ether1.
settings = { mikrotik_interface_roles: { '2': { vlan200: 'uplink', ether1: 'unused' } } };
eq(roles.chooseUplink(ifaces, settings, 2, 'ether1'), 'ether1',
  'LAN1 tetap dibaca, manual VLAN tidak menggelembungkan speedometer');
eq(roles.chooseUplink(ifaces, {}, 2, null), 'ether1',
  'tanpa bukti/pilihan fallback ether1 pola upstream berlabel port');
eq(roles.chooseUplinkWithSource(ifaces, {}, 2, null).source, 'port',
  'fallback tidak diklaim bukti rute');
eq(roles.chooseUplink(ifaces, {}, 2, 'tidak-ada'), 'ether1',
  'uplink terdeteksi yang tidak ada di daftar jatuh ke fallback ether1');

// Label Port Kosong aktif tidak lagi kontradiktif.
settings = { mikrotik_interface_roles: { '2': { ether1: 'unused' } } };
const applied = roles.applyRoles(ifaces, settings, 2,
  { name: 'ether1', definite: true, source: 'default-route', reason: 'rute keluar ether1' });
const ether1 = applied.find(i => i.name === 'ether1');
eq(ether1.statusLabel, 'Ditandai kosong — ternyata aktif, perlu dicek',
  'label kosong-aktif jelas');
eq(ether1.needsMonitorPrompt, true, 'kosong-aktif memicu prompt luruskan tanda');
eq(ether1.recommendedUplink, true, 'kosong-aktif yang terbukti rute ditandai rekomendasi');
ok(!applied.some(i => /Port Kosong \(sekarang aktif\)/.test(i.statusLabel || '')),
  'label lama Port Kosong (sekarang aktif) hilang');

// Celah dua sumber pada jeda yang sama tidak dobel: 155 menit, bukan 310.
const store = createTrafficStatsStore({ filePath: null });
const t0 = Date.UTC(2026, 11, 21, 0, 0, 0);
store.record({ at: t0, complete: true, rateKnown: true, sources: [
  { key: '1|ether1', rxBytes: 1000, txBytes: 1000 },
  { key: '2|ether1', rxBytes: 2000, txBytes: 2000 }
] });
const t1 = t0 + 155 * 60 * 1000;
store.record({ at: t1, complete: true, rateKnown: true, sources: [
  { key: '1|ether1', rxBytes: 5000, txBytes: 5000 },
  { key: '2|ether1', rxBytes: 6000, txBytes: 6000 }
] });
const sum = store.summary(t1, {});
eq(sum.month.gapSeconds, 155 * 60, 'celah dua sumber tidak dihitung dobel');
eq(formatGapId(310 * 60), '5 jam 10 menit', '310 menit tampil manusiawi');
eq(formatGapId(155 * 60), '2 jam 35 menit', '155 menit tampil manusiawi');
eq(formatGapId(45 * 60), '45 menit', 'celah di bawah sejam tetap menit');

// Kapasitas: belum diisi, sebagian satu arah, dan persen belum terbaca.
eq(capacityStatus(10e6, 1e6, {}).status, 'unconfigured', 'kapasitas kosong belum diatur');
eq(capacityStatus(10e6, 1e6, {}).percent, null, 'kapasitas kosong tanpa persen karangan');
eq(capacityStatus(10e6, 1e6, { rxMbps: 100 }).partial, true, 'kapasitas satu arah sebagian');
eq(capacityStatus(10e6, 1e6, { rxMbps: 100, txMbps: 100 }).partial, false,
  'kapasitas dua arah lengkap');
eq(capacityStatus(null, null, { rxMbps: 100, txMbps: 100 }).status, 'unknown',
  'kapasitas terisi tetapi traffic belum terbaca = unknown, bukan aman');

// AI NOC: gabungan satu sumber dibaca sebagian + sebut yang belum masuk,
// celah/kapasitas jujur, tanpa status Inggris mentah.
const live = {
  warning: null,
  routers: {},
  hardware: {},
  clients: { pppoe: {}, hotspot: {}, billing: {} },
  acs: {},
  traffic: {
    combined: {
      rateKnown: true, complete: false, knownSourceCount: 1,
      partialRxBps: 40e6, partialTxBps: 4e6, rxMbps: 40, txMbps: 4,
      sources: [{ role: 'pppoe', rateKnown: true }]
    },
    stats: {
      peakToday: null, monthComplete: false,
      month: { totalBytes: 2e9, gapSeconds: 310 * 60, partial: true },
      capacity: { status: 'unknown', percent: null, rxMbps: 500, txMbps: null, partial: true }
    }
  }
};
const answer = nocAi.localFallbackAnswer(
  'berapa RX TX gabungan dua MikroTik, puncak dan total bulan?', live);
ok(/baru sebagian/.test(answer), 'AI menyebut gabungan baru sebagian');
ok(/MikroTik Voucher/.test(answer) && /belum terhitung/.test(answer),
  'AI menyebut Voucher belum terhitung');
ok(/celah pencatatan 5 jam 10 menit/.test(answer), 'AI celah manusiawi');
ok(/persen belum bisa dihitung/.test(answer), 'AI kapasitas unknown jujur');
ok(!/status unknown|unconfigured/.test(answer), 'AI tanpa status Inggris mentah');

// Permukaan UI/service memuat label baru dan tidak memuat label lama.
const display = read('views/admin/mikrotik_display.ejs');
for (const text of ['Baru sebagian', 'belum masuk gabungan',
  'Jalur Internet Voucher belum pasti', 'Pengaturan → MikroTik',
  'Angka di atas baru sebagian', 'belum termasuk celah pencatatan',
  'Kapasitas belum diisi', 'persen belum bisa dihitung',
  'baru satu MikroTik yang terhitung', 'Gabungan baru sebagian']) {
  ok(display.includes(text) || display.includes(text.replace('Voucher', '${label}')),
    `NOC display memuat: ${text}`);
}
ok(!display.includes('Sebagian terbaca (satu router belum terhitung)'),
  'badge sebagian lama hilang');
ok(!display.includes('Kapasitas aman. RX maks ${capacity.rxMbps || \'--\'}'),
  'kapasitas unknown tidak lagi diklaim aman');

const settingsEjs = read('views/admin/settings.ejs');
for (const text of ['Ditandai kosong — ternyata aktif, perlu dicek',
  'Tandai Port Mati sebagai Kosong', 'Port aktif/layanan/kandidat tidak disentuh',
  'Kosong = belum diatur', 'tanda manualnya masih',
  'Ya, Jadikan Jalur Internet']) {
  ok(settingsEjs.includes(text), `Pengaturan memuat: ${text}`);
}
ok(!settingsEjs.includes('>Semua Port Kosong</button>'),
  'tombol tandai semua port kosong hilang');

const noc = read('services/nocService.js');
ok(noc.includes("interfaceListMembers: '/interface/list/member'"),
  'NOC mengambil anggota interface-list untuk bukti NAT');
ok(noc.includes('routing-mark') && noc.includes('out-interface-list'),
  'proplist rute/NAT lengkap untuk bukti uplink');
ok(!noc.includes('sebagai Uplink Utama'), 'istilah Uplink Utama yang tidak ada di UI hilang');

const tech = read('services/techMonitoringService.js');
ok(tech.includes("menu('/interface/list/member')"), 'teknisi mengambil interface-list');
ok(!/const guess =/.test(tech), 'teknisi tidak menebak uplink dari nama WAN');
ok(tech.includes('Jalur Internet belum teridentifikasi — pilih di Pengaturan → MikroTik'),
  'teknisi label uplink belum teridentifikasi jelas');

// Progres topologi: awal bukan 0 palsu, AP bertitik/total, Server/OLT 0
// dijelaskan sebagai titik belum ditambah Imam (data tidak dikarang).
for (const f of ['views/admin/map.ejs', 'views/admin/ap_voucher.ejs']) {
  const src = read(f);
  ok(src.includes('Server (titik)') && src.includes('id="sum-server">memuat…'),
    `${f} ringkasan Server awal memuat, bukan 0 palsu`);
  ok(src.includes('OLT (titik)') && src.includes('id="sum-olt">memuat…'),
    `${f} ringkasan OLT awal memuat, bukan 0 palsu`);
  ok(src.includes('belum ada titiknya (0 titik ditambah Imam)'),
    `${f} Server/OLT 0 dijelaskan jujur`);
  ok(src.includes('AP bertitik') && src.includes('belum bertitik'),
    `${f} progres AP bertitik/total jelas`);
  ok(src.includes('dari data titik Imam, tidak dikarang'),
    `${f} progres tidak mengarang titik`);
  ok(!src.includes('☑ Progres mapping'), `${f} progres belum selesai tanpa centang`);
}

console.log(`SEMUA LULUS: ${checks} pemeriksaan label traffic/uplink/topologi jujur`);
