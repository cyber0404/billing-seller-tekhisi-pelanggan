'use strict';
/**
 * Regresi subset 2026-12-21:
 * 1) traffic AP (interface sesi statis, sesi ganda, sebagian, nama mirip)
 * 2) interface ditandai kosong ternyata aktif (link saja cukup)
 * 3) sertifikat Monitoring tidak macet "Memeriksa"
 * 4) AP/secret offline: penyebut online+offline=enabled, total=+nonaktif
 * Murni lokal: modul DB/logger/settings distub, tanpa jaringan/pembayaran.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); };

const settingsStub = { public_base_url: 'https://contoh.invalid', auto_backup_enabled: true };
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const req = String(request || '');
  if (req.endsWith('config/database')) {
    return { prepare: () => ({ get: () => ({ ok: 1 }), all: () => [] }), exec: () => {} };
  }
  if (req.endsWith('config/logger')) {
    return { logger: { warn() {}, error() {}, info() {}, debug() {} } };
  }
  if (req.endsWith('config/settingsManager')) {
    return {
      getCurrentDateInTimezone: () => new Date(),
      getSetting: (k, d) => (k in settingsStub ? settingsStub[k] : d),
      getSettings: () => ({ ...settingsStub }),
      saveSettings: () => true
    };
  }
  return originalLoad.apply(this, arguments);
};
let ap; let anomaly;
try {
  ap = require('../services/apVoucherService');
  anomaly = require('../services/anomalyHealthService');
} finally {
  Module._load = originalLoad;
}
const roles = require('../utils/mikrotikInterfaceRoles');

// --- 1) Traffic AP Remote: interface sesi statis bukan <pppoe-secret>. ---
{
  const summary = ap.classify({
    secrets: [{ name: 'AP-REMOTE', service: 'pppoe' }],
    active: [{ name: 'AP-REMOTE', service: 'pppoe', interface: 'AP-Remote-Static' }],
    customers: [], profiles: [], salesBySeller: new Map(),
    interfaces: [{
      name: 'AP-Remote-Static', type: 'pppoe-in', rateKnown: true,
      rxSpeedBps: 2e6, txSpeedBps: 10e6, bytesIn: 100, bytesOut: 500
    }],
    now: 1700000000000, available: true
  });
  const item = summary.items[0];
  eq(item.status, 'online', 'AP Remote online');
  eq(item.traffic.interface, 'AP-Remote-Static', 'traffic dari interface sesi aktif persis');
  eq(item.traffic.downloadMbps, 10, 'download AP Remote terukur');
  eq(item.traffic.uploadMbps, 2, 'upload AP Remote terukur');
  eq(item.traffic.rateKnown, true, 'rate AP Remote diketahui');
}

// Sesi ganda satu secret dijumlah; sebagian belum terukur berlabel partial.
{
  const summary = ap.classify({
    secrets: [{ name: 'AP-REMOTE', service: 'pppoe' }],
    active: [
      { name: 'AP-REMOTE', service: 'pppoe', interface: '<pppoe-AP-REMOTE>' },
      { name: 'AP-REMOTE', service: 'pppoe', interface: 'sesi-remote-2' }
    ],
    customers: [], profiles: [], salesBySeller: new Map(),
    interfaces: [
      { name: '<pppoe-AP-REMOTE>', rateKnown: true, rxSpeedBps: 1e6, txSpeedBps: 4e6, bytesIn: 10, bytesOut: 40 },
      { name: 'sesi-remote-2', rateKnown: false, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 5, bytesOut: 5 }
    ],
    now: 1700000000000, available: true
  });
  const tr = summary.items[0].traffic;
  eq(tr.sessions, 2, 'dua sesi AP dihitung');
  eq(tr.downloadMbps, 4, 'traffic sesi terukur tetap tampil');
  eq(tr.rateKnown, false, 'belum semua sesi terukur tidak diklaim lengkap');
  eq(tr.partial, true, 'traffic sebagian berlabel partial');
  ok(/sebagian/.test(tr.scopeNote), 'catatan traffic sebagian jelas');
}

// Nama mirip beda kapital: kecocokan persis menang, tidak saling ambil.
{
  const ifaces = [
    { name: '<pppoe-ap-remote>', rateKnown: true, rxSpeedBps: 1, txSpeedBps: 1 },
    { name: '<pppoe-AP-REMOTE>', rateKnown: true, rxSpeedBps: 2, txSpeedBps: 2 }
  ];
  eq(ap._internals.interfaceForSecret(ifaces, 'AP-REMOTE').name,
    '<pppoe-AP-REMOTE>', 'secret kapital mengambil interface persisnya');
  eq(ap._internals.interfaceForSecret(ifaces, 'ap-remote').name,
    '<pppoe-ap-remote>', 'secret kecil mengambil interface persisnya');
  eq(ap._internals.interfaceForSecret(ifaces, 'Ap-Remote'), null,
    'varian kapital ambigu tidak ditebak');
}

// AP online tanpa interface sesi: alasan eksplisit, bukan 0.
{
  const summary = ap.classify({
    secrets: [{ name: 'AP-REMOTE', service: 'pppoe' }],
    active: [{ name: 'AP-REMOTE', service: 'pppoe', interface: 'tidak-ada' }],
    customers: [], profiles: [], salesBySeller: new Map(), interfaces: [],
    now: 1700000000000, available: true
  });
  const tr = summary.items[0].traffic;
  eq(tr.rateKnown, false, 'interface hilang rate tidak diketahui');
  eq(tr.downloadBps, null, 'interface hilang bukan 0 bps');
  ok(/belum ditemukan/.test(tr.scopeNote), 'alasan interface hilang disebut');
}

// --- 4) Denominator AP/secret dengan nama mirip + nonaktif online. ---
{
  const summary = ap.classify({
    secrets: [
      { name: 'AP-REMOTE', service: 'pppoe' },
      { name: 'ap-remote', service: 'pppoe' },
      { name: 'AP-OFFLINE', service: 'pppoe' },
      { name: 'AP-NONAKTIF', service: 'pppoe', disabled: 'true' },
      { name: 'pelanggan1', service: 'pppoe' },
      { name: '', service: 'pppoe' }
    ],
    active: [
      { name: 'ap-remote', service: 'pppoe', interface: '<pppoe-ap-remote>' },
      { name: 'AP-NONAKTIF', service: 'pppoe' }
    ],
    customers: [{ id: 1, name: 'Pelanggan', pppoe_username: 'PELANGGAN1' }],
    profiles: [], salesBySeller: new Map(),
    interfaces: [{ name: '<pppoe-ap-remote>', rateKnown: true, rxSpeedBps: 1e6, txSpeedBps: 1e6 }],
    now: 1700000000000, available: true
  });
  eq(summary.online + summary.offline, summary.enabled,
    'AP online + offline = AP enabled');
  eq(summary.enabled + summary.disabled, summary.total,
    'AP enabled + nonaktif = total AP');
  eq(summary.secretOnline + summary.secretOffline, summary.secretEnabled,
    'secret online + offline = secret enabled');
  eq(summary.secretEnabled + summary.disabledSecretTotal, summary.secretTotal,
    'secret enabled + nonaktif = total secret');
  eq(summary.secretDisabledOnline, 1, 'sesi secret nonaktif dicatat terpisah');
  eq(summary.offline, 1, 'AP offline satu, bukan dobel nama mirip');
}

// --- 2) Ditandai kosong ternyata aktif: link saja cukup. ---
{
  const settings = { mikrotik_interface_roles: { '1': {
    ether2: 'unused', ether3: 'unused', ether4: 'unused', ether5: 'unused'
  } } };
  const applied = roles.applyRoles([
    // Sampel pertama: rate belum diketahui, link menyala.
    { name: 'ether2', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: false, rxSpeedBps: 0, txSpeedBps: 0 },
    // Traffic sesaat di bawah 1 Kbps.
    { name: 'ether3', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 100, txSpeedBps: 100 },
    // Benar-benar mati: tetap Port Kosong tanpa prompt.
    { name: 'ether4', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0 },
    // Nonaktif di MikroTik: bukan prompt kosong-aktif.
    { name: 'ether5', type: 'ether', running: true, disabled: true, status: 'disabled', statusLabel: 'Nonaktif', rateKnown: true, rxSpeedBps: 5e6, txSpeedBps: 5e6 }
  ], settings, 1, null);
  const byName = Object.fromEntries(applied.map(i => [i.name, i]));
  eq(byName.ether2.needsMonitorPrompt, true, 'kosong+link aktif+rate belum terbaca memicu prompt');
  eq(byName.ether2.trafficMeasured, false, 'traffic ether2 belum terukur diakui');
  eq(byName.ether2.statusLabel, 'Ditandai kosong — ternyata aktif, perlu dicek',
    'label kosong-aktif ether2 jelas');
  eq(byName.ether3.needsMonitorPrompt, true, 'kosong+traffic kecil memicu prompt');
  eq(byName.ether4.needsMonitorPrompt, false, 'port mati tetap Port Kosong');
  eq(byName.ether4.statusLabel, 'Port Kosong (tidak dimonitor)', 'label port mati tetap');
  eq(byName.ether5.needsMonitorPrompt, false, 'port nonaktif tidak diprompt');
  // Interface logis aktif bukan false positive port kosong.
  const logical = roles.applyRoles([
    { name: '100-PPPoE', type: 'vlan', vlanId: 100, running: true, rateKnown: true, rxSpeedBps: 1e6, txSpeedBps: 1e6 },
    { name: 'lo', type: 'loopback', running: true, rateKnown: true, rxSpeedBps: 1000, txSpeedBps: 1000 },
    { name: 'wg1', type: 'wireguard', running: true, rateKnown: false },
    { name: 'ether6', type: 'ether', running: true, rateKnown: false }
  ], { mikrotik_interface_roles: { '1': {
    '100-PPPoE': 'unused', lo: 'unused', wg1: 'unused', ether6: 'unused' } } }, 1, null);
  const lb = Object.fromEntries(logical.map(i => [i.name, i]));
  eq(lb['100-PPPoE'].needsMonitorPrompt, false, 'VLAN aktif tidak prompt port kosong');
  eq(lb['100-PPPoE'].effectiveRole, 'used', 'VLAN aktif tampil Jalur Layanan');
  eq(lb.lo.needsMonitorPrompt, false, 'loopback tidak prompt');
  eq(lb.wg1.needsMonitorPrompt, false, 'WireGuard aktif tidak prompt');
  eq(lb.ether6.needsMonitorPrompt, true, 'port fisik ether aktif tetap prompt');
}

// --- 3) Sertifikat: checking eksplisit + halaman memuat ulang sekali. ---
{
  const checksList = anomaly.getHealthChecks(null);
  const cert = checksList.find(c => c.name === 'Sertifikat domain publik');
  ok(cert, 'cek sertifikat ada');
  eq(typeof cert.checking, 'boolean', 'status checking sertifikat eksplisit');
  ok(cert.checking === false || /Memeriksa sertifikat/.test(cert.detail),
    'checking hanya saat detail Memeriksa');
  const src = read('services/anomalyHealthService.js');
  ok(src.includes('certGeneration') && src.includes('generation !== certGeneration'),
    'hasil cek sertifikat basi tidak menimpa cache baru');
  ok(!src.includes('certCache.status === \'warning\' && now - certCache.at < 60000'),
    'retry sertifikat tidak ditahan 60 detik');
  const monitoring = read('views/admin/monitoring.ejs');
  ok(monitoring.includes('gobes-cert-reload') && monitoring.includes('location.reload()'),
    'Monitoring memuat ulang otomatis sesudah cek sertifikat');
  ok(monitoring.includes('dimuat ulang otomatis sesudah cek selesai'),
    'Monitoring menjelaskan muat ulang otomatis');
}

// Permukaan lain selaras.
{
  const settingsEjs = read('views/admin/settings.ejs');
  ok(settingsEjs.includes('tetapi sekarang aktif (link menyala)'),
    'Pengaturan prompt kosong-aktif tanpa traffic terukur');
  ok(settingsEjs.includes('!i.disabled'), 'tandai massal melewati port nonaktif');
  const noc = read('services/nocService.js');
  ok(noc.includes('tidak ditandai kosong secara massal'),
    'server menolak tandai massal port aktif');
  ok(noc.includes('active + offline = enabled'),
    'ringkasan PPPoE penyebut konsisten');
  const apView = read('views/admin/ap_voucher.ejs');
  ok(apView.includes('baru sebagian sesi terukur') && apView.includes('Kbps'),
    'kartu AP traffic sebagian/kecil tampil jujur');
  ok(apView.includes('total AP'), 'kartu AP total penyebut jelas');
  const dash = read('views/admin/dashboard.ejs');
  ok(dash.includes("' aktif')") && dash.includes('Nonaktif '),
    'Dashboard AP penyebut enabled + nonaktif + total');
  ok(dash.includes('sec.enabled') && dash.includes('total secret'),
    'Dashboard secret penyebut enabled + total terpisah');
  const display = read('views/admin/mikrotik_display.ejs');
  ok(display.includes('pppoe.enabled') && display.includes('categories.pppoeSecrets.enabled'),
    'NOC KPI/secret penyebut enabled');
  const briefing = read('services/morningBriefingService.js');
  ok(briefing.includes('cat.apVoucher.enabled} aktif online') &&
     briefing.includes('cat.pppoeSecrets.enabled} aktif online'),
    'briefing AP/secret penyebut enabled');
  ok(read('services/techMonitoringService.js').includes('enabled: apVoucher.secretEnabled'),
    'teknisi secret enabled sama definisi');
  ok(read('utils/nocCacheFallback.js').includes('nocAp.secretEnabled'),
    'fallback cache secret enabled sama definisi');
}

console.log(`SEMUA LULUS: ${checks} pemeriksaan subset AP/interface/sertifikat/denominator`);
