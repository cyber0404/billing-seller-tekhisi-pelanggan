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

// Pola live 2026-12-21: ether1 RX besar (uplink), vlan200/ether4
// TX besar (distribusi). Tanpa bukti rute tidak ada rekomendasi pasti;
// kandidat teratas ether1, vlan200 tidak boleh menang karena nama VLAN.
const liveIfaces = [
  { name: 'ether1', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 58.08e6, txSpeedBps: 9.24e6, bytesIn: 9e9, bytesOut: 2e9 },
  { name: 'vlan200', type: 'vlan', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 8.97e6, txSpeedBps: 57.27e6, bytesIn: 8e9, bytesOut: 9e9, vlanParent: 'ether4' },
  { name: 'ether4', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 9.27e6, txSpeedBps: 57.73e6, bytesIn: 8e9, bytesOut: 9e9 },
  { name: 'ether8-Ke Payment', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', alarm: true, rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 100, bytesOut: 100 },
  { name: 'bridge-hotspot', type: 'bridge', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 10e6, txSpeedBps: 90e6, bytesIn: 1e9, bytesOut: 9e9 }
];
let ifaces = roles.applyRoles(liveIfaces, {}, 2, null);
eq(ifaces.some(i => i.recommendedUplink), false, 'tanpa bukti rute tidak ada rekomendasi pasti');
eq(ifaces.find(i => i.candidateUplink).name, 'ether1', 'kandidat pola RX besar ether1, bukan vlan200');
eq(ifaces.find(i => i.name === 'vlan200').candidateUplink, false, 'vlan200 TX besar mirip distribusi');
eq(ifaces.find(i => i.name.startsWith('ether8')).candidateUplink, false, 'ether8 payment tidak diasumsikan');
eq(roles.chooseUplink(ifaces, {}, 2, null), 'ether1',
  'tanpa bukti rute fallback pola upstream ether1, bukan --');
eq(roles.chooseUplinkWithSource(ifaces, {}, 2, null).source, 'port',
  'fallback ether1 berlabel perkiraan port, bukan bukti rute');

// Bukti rute mengalahkan pola traffic: route ether1 -> rekomendasi ether1.
let ev = roles.detectUplinkEvidence({
  routes: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1', 'immediate-gw': '192.168.1.1%ether1', active: 'true', distance: '1' }],
  interfaces: liveIfaces
});
eq(ev.name, 'ether1', 'rute default ether1 terbaca');
eq(ev.source, 'default-route', 'sumber bukti rute default');
ifaces = roles.applyRoles(liveIfaces, {}, 2, ev);
eq(ifaces.find(i => i.recommendedUplink).name, 'ether1', 'rekomendasi dari rute ether1');
eq(ifaces.some(i => i.candidateUplink), false, 'ada bukti rute, kandidat disembunyikan');
eq(roles.chooseUplink(ifaces, {}, 2, ev.name), 'ether1', 'uplink terdeteksi rute dipakai');

// Route vlan200 sungguhan tetap menang walau pola traffic mirip distribusi
// (mis. topologi dibalik): bukti rute utama, traffic hanya pembanding.
ev = roles.detectUplinkEvidence({
  routes: [{ 'dst-address': '0.0.0.0/0', gateway: '10.0.0.1', 'gateway-status': '10.0.0.1 reachable via vlan200', active: 'true' }],
  interfaces: liveIfaces
});
eq(ev.name, 'vlan200', 'rute default vlan200 RouterOS6 terbaca');
ifaces = roles.applyRoles(liveIfaces, {}, 2, ev);
eq(ifaces.find(i => i.recommendedUplink).name, 'vlan200', 'rute vlan200 mengalahkan pola traffic');

// Gateway IP tanpa immediate-gw: resolusi subnet alamat lokal router.
ev = roles.detectUplinkEvidence({
  routes: [{ 'dst-address': '0.0.0.0/0', gateway: '192.168.1.1', active: 'true' }],
  interfaces: liveIfaces,
  ipAddresses: [{ address: '192.168.1.2/24', interface: 'ether1' },
    { address: '10.10.0.1/24', interface: 'vlan200' }]
});
eq(ev.name, 'ether1', 'gateway IP satu subnet ether1');

// Route tidak terbaca: DHCP/PPPoE client/NAT jadi bukti berikutnya.
ev = roles.detectUplinkEvidence({ routes: null, interfaces: liveIfaces,
  dhcpClients: [{ interface: 'ether1', status: 'bound', 'add-default-route': 'yes', gateway: '192.168.1.1' }] });
eq(ev.name, 'ether1', 'DHCP client ether1 bukti uplink');
eq(ev.source, 'dhcp-client', 'sumber DHCP');
ev = roles.detectUplinkEvidence({ routes: null,
  interfaces: [...liveIfaces, { name: 'pppoe-out1', type: 'pppoe-out', running: true }],
  pppoeClients: [{ name: 'pppoe-out1', interface: 'ether1', running: 'true', 'add-default-route': 'yes' }] });
eq(ev.name, 'pppoe-out1', 'PPPoE client bukti uplink');
ev = roles.detectUplinkEvidence({ routes: [], interfaces: liveIfaces,
  natRules: [{ chain: 'srcnat', action: 'masquerade', 'out-interface': 'ether1' }] });
eq(ev.name, 'ether1', 'NAT keluar ether1 bukti uplink');
ev = roles.detectUplinkEvidence({ routes: null, interfaces: liveIfaces });
eq(ev.name, null, 'route tidak terbaca tanpa bukti lain = belum pasti');
eq(ev.routeReadable, false, 'route tidak terbaca ditandai jujur');

// Pilihan manual permanen di settings, satu uplink per router.
let settings = { mikrotik_interface_roles: roles.setRole({}, 2, 'vlan200', 'uplink') };
settings.mikrotik_interface_roles = roles.setRole(settings, 2, 'ether1', 'uplink');
eq(settings.mikrotik_interface_roles['2'].vlan200, 'used', 'uplink lama turun jadi Dipakai');
eq(settings.mikrotik_interface_roles['2'].ether1, 'uplink', 'uplink baru tersimpan');
settings.mikrotik_interface_roles = roles.setRole(settings, 2, 'vlan200', 'uplink');
eq(roles.chooseUplink(ifaces, settings, 2, 'ether1'), 'ether1', 'internet masuk LAN1: manual VLAN tidak mengalahkan ether1');

// Tidak Dipakai: tidak alarm; bila aktif+traffic muncul prompt Ya Monitor.
settings.mikrotik_interface_roles = roles.setRole(settings, 1, 'ether2', 'unused');
settings.mikrotik_interface_roles = roles.setRole(settings, 1, 'ether3', 'unused');
settings.mikrotik_interface_roles = roles.setRole(settings, 1, 'ether5-OLT', 'used');
ifaces = roles.applyRoles([
  { name: 'ether2', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', alarm: true, rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 10, bytesOut: 10 },
  { name: 'ether3', type: 'ether', running: true, status: 'up', statusLabel: 'UP', rateKnown: true, rxSpeedBps: 2e6, txSpeedBps: 1e6, bytesIn: 10, bytesOut: 10 },
  { name: 'ether5-OLT', type: 'ether', running: false, status: 'down', statusLabel: 'LINK DOWN', alarm: false, rateKnown: true, rxSpeedBps: 0, txSpeedBps: 0, bytesIn: 10, bytesOut: 10 }
], settings, 1, null);
eq(ifaces.find(i => i.name === 'ether2').alarm, false, 'Port Kosong tidak alarm LINK DOWN');
eq(ifaces.find(i => i.name === 'ether3').needsMonitorPrompt, true, 'port kosong aktif+traffic memicu prompt');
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

// Peta: default Google hybrid semua permukaan, tile OSM 403 dihapus.
for (const f of ['views/admin/ap_voucher.ejs', 'views/admin/map.ejs', 'views/admin/map_mobile.ejs', 'views/tech/map.ejs']) {
  const src = read(f);
  ok(src.includes("lyrs=y") && src.includes('googleHybrid.addTo(map)'), `${f} default Google hybrid`);
  ok(!src.includes('tile.openstreetmap.org') && src.includes('lyrs=m'), `${f} tanpa tile OSM 403, jalan Google tersedia`);
  ok(!/osm\.addTo\(map\)/.test(src), `${f} layer jalan bukan default`);
}
ok(read('views/admin/ap_voucher.ejs').includes("attribution:'© Google Satellite'"), 'atribusi Google AP benar');

// Settings UI + endpoint admin.
const settingsEjs = read('views/admin/settings.ejs');
for (const text of ['Jalur Internet MikroTik', 'Jalur Internet', 'Jalur Layanan', 'Port Kosong',
  'Pakai Jalur Ini', 'Lihat Semua Port', 'Tandai Port Mati sebagai Kosong', 'Cari port',
  'Traffic belum terbaca', 'ether1', 'VLAN 100', 'VLAN 200', 'assignments',
  'Ya, Monitor', 'ditandai kosong, tetapi sekarang aktif', 'Ditandai kosong — ternyata aktif',
  'tidak mengubah port MikroTik', '/admin/api/settings/mikrotik-interfaces',
  'Rekomendasi Jalur Internet — terbukti rute', 'Kandidat — belum pasti',
  'kabel internet masuk', 'RX masuk router', 'TX keluar router',
  'Pilihan manual', 'Status aplikasi', 'belum dikunci manual',
  'Jalur Internet pilihan Imam', 'Jalur Internet terdeteksi dari rute',
  'Pengaturan Cadangan Lama', 'Manajemen Router']) {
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
  'Ya, Monitor', 'Sampel pertama sesudah restart',
  'peakConfirmed', 'getMikrotikInterfaceSetup', 'setMikrotikInterfaceRole',
  'detectUplinkEvidence', 'dhcpClients', 'pppoeClients', 'natRules',
  'bridgePorts', 'vlans', 'candidateUplink', 'jangan asal pencet kandidat']) {
  ok(noc.includes(text), `nocService memuat ${text}`);
}
ok(read('views/admin/mikrotik_display.ejs').includes('combined.rateKnown && combined.complete'),
  'gabungan hanya lengkap bila dua uplink terbaca');

// Tech/APK: arah klien, manual uplink, label parsial, kasir tidak ikut.
const tech = read('services/techMonitoringService.js');
ok(tech.includes('clientDirection(sumRates(pppoeIfaces'), 'arah PPPoE APK benar');
ok(tech.includes('clientDirection(sumRates(voucherIfaces'), 'arah Voucher APK benar');
ok(tech.includes('detectUplinkEvidence') && tech.includes('chooseUplinkWithSource') && tech.includes('wanSource'), 'uplink voucher bukti rute utama, fallback berlabel sumber');
ok(tech.includes('trafficTotal:') && tech.includes('partial: Boolean(totalWan.partial)'), 'traffic total parsial berlabel');
const adminHome = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt');
const techMonitor = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
ok(adminHome.includes('Traffic gabungan uplink') && adminHome.includes('sebagian'), 'APK admin ringkasan gabungan parsial');
ok(techMonitor.includes('Gabungan Uplink') && techMonitor.includes('Pengaturan → MikroTik'), 'APK teknisi ringkasan gabungan');
const cashierFiles = [
  'android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt'
].map(read).join('\n');
ok(!cashierFiles.includes('Gabungan Uplink'), 'kasir tidak diberi ringkasan traffic uplink');

// Menu: Peta PPPoE tepat di atas Peta Voucher, URL lama tetap.
const sidebarSvc = read('services/sidebarMenuService.js');
ok(sidebarSvc.indexOf("href: '/admin/map'") < sidebarSvc.indexOf("href: '/admin/ap-voucher'") &&
   sidebarSvc.indexOf("href: '/admin/ap-voucher'") < sidebarSvc.indexOf("href: '/admin/acs'"),
  'Peta Voucher tepat di bawah Peta PPPoE');
ok(sidebarSvc.includes("labelDefault: 'Peta PPPoE'") && !sidebarSvc.includes('Peta Jaringan'),
  'nama menu Peta PPPoE konsisten');

// Updater permanen.
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'utils/mikrotikInterfaceRoles.js'"), 'util role permanen updater');
ok(updater.includes("'scripts/test-traffic-voucher-interface.js'"), 'tes traffic permanen updater');

console.log(`SEMUA LULUS: ${checks} pemeriksaan traffic voucher/interface/peta`);
