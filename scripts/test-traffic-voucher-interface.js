'use strict';
/** Uji traffic Voucher, penandaan interface, peta, puncak, ONU Dashboard. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let checks = 0;
const ok = (cond, msg) => { checks++; assert.ok(cond, msg); };
const eq = (a, b, msg) => { checks++; assert.strictEqual(a, b, `${msg}: ${a} !== ${b}`); };

const roles = require('../utils/mikrotikInterfaceRoles');
const { createTrafficStatsStore, capacityStatus } = require('../utils/nocTrafficStats');

// Rekomendasi: vlan200 traffic nyata menang; ether8 payment tidak diasumsikan.
let ifaces = roles.applyRoles([
  { name: 'ether1', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 20e6, txSpeedBps: 5e6, bytesIn: 9e9, bytesOut: 2e9 },
  { name: 'vlan200', type: 'vlan', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 180e6, txSpeedBps: 30e6, bytesIn: 8e10, bytesOut: 9e9 },
  { name: 'ether8-Ke Payment', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', alarm: true, rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 100, bytesOut: 100 },
  { name: 'bridge-hotspot', type: 'bridge', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 10e6, txSpeedBps: 90e6, bytesIn: 1e9, bytesOut: 9e9 }
], {}, 2, null);
eq(ifaces.find(i => i.recommendedUplink).name, 'vlan200', 'rekomendasi uplink dari traffic nyata');
eq(ifaces.find(i => i.name.startsWith('ether8')).recommendedUplink, false, 'ether8 payment tidak diasumsikan');
eq(roles.chooseUplink(ifaces, {}, 2, null), null, 'tanpa pilihan/deteksi uplink belum dikarang');

// Pilihan manual permanen di settings, satu uplink per router.
let settings = { mikrotik_interface_roles: roles.setRole({}, 2, 'vlan200', 'uplink') };
settings.mikrotik_interface_roles = roles.setRole(settings, 2, 'ether1', 'uplink');
eq(settings.mikrotik_interface_roles['2'].vlan200, 'used', 'uplink lama turun jadi Dipakai');
eq(settings.mikrotik_interface_roles['2'].ether1, 'uplink', 'uplink baru tersimpan');
settings.mikrotik_interface_roles = roles.setRole(settings, 2, 'vlan200', 'uplink');
eq(roles.chooseUplink(ifaces, settings, 2, 'ether1'), 'vlan200', 'pilihan manual mengalahkan deteksi');

// Tidak Dipakai: tidak alarm; bila aktif+traffic muncul prompt Ya Monitor.
settings.mikrotik_interface_roles = roles.setRole(settings, 1, 'ether2', 'unused');
settings.mikrotik_interface_roles = roles.setRole(settings, 1, 'ether3', 'unused');
settings.mikrotik_interface_roles = roles.setRole(settings, 1, 'ether5-OLT', 'used');
ifaces = roles.applyRoles([
  { name: 'ether2', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', alarm: true, rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 10, bytesOut: 10 },
  { name: 'ether3', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 2e6, txSpeedBps: 1e6, bytesIn: 10, bytesOut: 10 },
  { name: 'ether5-OLT', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', alarm: false, rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 10, bytesOut: 10 }
], settings, 1, null);
eq(ifaces.find(i => i.name === 'ether2').alarm, false, 'Tidak Dipakai tidak alarm LINK DOWN');
eq(ifaces.find(i => i.name === 'ether3').needsMonitorPrompt, true, 'port Tidak Dipakai aktif+traffic memicu prompt');
eq(ifaces.find(i => i.name === 'ether5-OLT').alarm, true, 'Dipakai yang down tetap alarm');

// Puncak: legacy/artefak tidak tampil, puncak terkonfirmasi RX+TX satu sampel.
const store = createTrafficStatsStore({ filePath: null });
const t0 = Date.UTC(2026, 11, 21, 0, 0, 0); // 07.00 WIB
store.record({ at: t0, sources: [{ key: '1|ether1', rxBytes: 0, txBytes: 0 }],
  rxBps: 2097e6, txBps: 0, peakRxBps: 2097e6, peakTxBps: 0, peakAt: t0,
  rateKnown: true, complete: true });
eq(store.summary(t0, {}).peakToday, null, 'puncak tanpa konfirmasi tidak tampil');
store.record({ at: t0 + 10000, sources: [{ key: '1|ether1', rxBytes: 125000000, txBytes: 12500000 }],
  rxBps: 100e6, txBps: 10e6, peakRxBps: 100e6, peakTxBps: 10e6, peakAt: t0 + 10000,
  peakConfirmed: true, rateKnown: true, complete: true });
let sum = store.summary(t0 + 10000, {});
eq(sum.peakToday.totalMbps, 110, 'puncak terkonfirmasi total benar');
eq(sum.today.totalBytes, 137500000, 'total hari dari delta counter benar');
store.record({ at: t0 + 20000, sources: [{ key: '1|ether1', rxBytes: 10, txBytes: 10 }],
  rxBps: 0, txBps: 0, rateKnown: false, complete: false });
sum = store.summary(t0 + 20000, {});
eq(sum.today.resets, 1, 'counter reset dicatat');
eq(sum.today.partial, true, 'periode parsial berlabel');
eq(sum.monthComplete, false, 'bulan parsial/reset tidak diklaim lengkap');

// Kapasitas 80/95 hanya bila admin mengisi.
eq(capacityStatus(79e6, 0, { rxMbps: 100 }).status, 'normal', 'kapasitas <80 normal');
eq(capacityStatus(80e6, 0, { rxMbps: 100 }).status, 'warning', 'kapasitas 80 warning');
eq(capacityStatus(95e6, 0, { rxMbps: 100 }).status, 'critical', 'kapasitas 95 critical');
eq(capacityStatus(500e6, 0, {}).status, 'unconfigured', 'kapasitas kosong tidak dikarang');

// Peta: default Google hybrid semua permukaan, OSM tetap pilihan.
for (const f of ['views/admin/ap_voucher.ejs', 'views/admin/map.ejs', 'views/admin/map_mobile.ejs', 'views/tech/map.ejs']) {
  const src = read(f);
  ok(src.includes("lyrs=y") && src.includes('googleHybrid.addTo(map)'), `${f} default Google hybrid`);
  ok(src.includes('tile.openstreetmap.org') && src.includes('© OpenStreetMap'), `${f} OSM tetap pilihan + atribusi`);
  ok(!/osm\.addTo\(map\)/.test(src), `${f} OSM bukan default 403`);
}
ok(read('views/admin/ap_voucher.ejs').includes("attribution: '© Google Satellite'"), 'atribusi Google AP benar');

// Settings UI + endpoint admin.
const settingsEjs = read('views/admin/settings.ejs');
for (const text of ['Interface MikroTik PPPoE &amp; Voucher', 'Uplink Utama', 'Tidak Dipakai',
  'Pakai Ini — Uplink Utama', 'Ya, Monitor', 'Port ini sekarang aktif',
  'tidak mengubah port MikroTik', '/admin/api/settings/mikrotik-interfaces']) {
  ok(settingsEjs.includes(text), `settings memuat ${text}`);
}
const admin = read('routes/adminPortal.js');
ok(admin.includes("router.get('/api/settings/mikrotik-interfaces', requireAdminSession, restrictToAdmin"), 'GET interface admin saja');
ok(admin.includes("router.post('/api/settings/mikrotik-interface-role', requireAdminSession, restrictToAdmin"), 'POST role admin saja');
ok(admin.includes('getAcsStatsCached') && admin.includes('ACS yang sama dengan NOC/Monitoring'), 'Dashboard ONU sumber sama NOC');
ok(admin.includes("warning: null") && admin.includes('critical: nocAcs.critical'), 'kritis NOC tidak dilabeli sinyal lemah');

// NOC service: manual uplink, prompt, peak guard, combined complete.
const noc = read('services/nocService.js');
for (const text of ['mikrotikInterfaceRoles', 'chooseUplink', 'needsMonitorPrompt',
  'Pakai Ini', 'Ya, Monitor', 'Sampel pertama sesudah restart',
  'peakConfirmed', 'getMikrotikInterfaceSetup', 'setMikrotikInterfaceRole']) {
  ok(noc.includes(text), `nocService memuat ${text}`);
}
ok(read('views/admin/mikrotik_display.ejs').includes('combined.rateKnown && combined.complete'),
  'gabungan hanya lengkap bila dua uplink terbaca');

// Tech/APK: arah klien, manual uplink, label parsial, kasir tidak ikut.
const tech = read('services/techMonitoringService.js');
ok(tech.includes('clientDirection(sumRates(pppoeIfaces'), 'arah PPPoE APK benar');
ok(tech.includes('clientDirection(sumRates(voucherIfaces'), 'arah Voucher APK benar');
ok(tech.includes('Jangan menebak ether1'), 'uplink voucher tidak ditebak ether1');
ok(tech.includes('trafficTotal:') && tech.includes('partial: Boolean(totalWan.partial)'), 'traffic total parsial berlabel');
const adminHome = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt');
const techMonitor = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
ok(adminHome.includes('Traffic gabungan uplink') && adminHome.includes('sebagian'), 'APK admin ringkasan gabungan parsial');
ok(techMonitor.includes('Gabungan Uplink') && techMonitor.includes('Pengaturan → MikroTik'), 'APK teknisi ringkasan gabungan');
const cashierFiles = [
  'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt'
].map(read).join('\n');
ok(!cashierFiles.includes('Gabungan Uplink'), 'kasir tidak diberi ringkasan traffic uplink');

// Menu: Peta PPPoE tepat di atas AP Voucher, URL lama tetap.
const sidebarSvc = read('services/sidebarMenuService.js');
ok(sidebarSvc.indexOf("href: '/admin/map'") < sidebarSvc.indexOf("href: '/admin/ap-voucher'") &&
   sidebarSvc.indexOf("href: '/admin/ap-voucher'") < sidebarSvc.indexOf("href: '/admin/acs'"),
  'AP Voucher tepat di bawah Peta PPPoE');
ok(sidebarSvc.includes("labelDefault: 'Peta PPPoE'") && !sidebarSvc.includes('Peta Jaringan'),
  'nama menu Peta PPPoE konsisten');

// Updater permanen.
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'utils/mikrotikInterfaceRoles.js'"), 'util role permanen updater');
ok(updater.includes("'scripts/test-traffic-voucher-interface.js'"), 'tes traffic permanen updater');

console.log(`SEMUA LULUS: ${checks} pemeriksaan traffic voucher/interface/peta`);
