'use strict';
/* Uji AP Voucher: secret tidak diinput Billing = AP, bukan pelanggan. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ap = require('../services/apVoucherService');
let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; };
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const customers = [
  { id: 1, name: 'Pelanggan Satu', status: 'active', pppoe_username: 'pelanggan1' },
  { id: 2, name: 'Pelanggan Isolir', status: 'suspended', pppoe_username: 'pelanggan2' }
];
const secrets = [
  { name: 'pelanggan1', service: 'pppoe', profile: '10M' },
  { name: 'PELANGGAN2', service: 'pppoe', profile: 'isolir' },
  { name: 'AP-WARUNG', service: 'pppoe', profile: 'voucher' },
  { name: 'AP-SEKOLAH', service: 'pppoe', profile: 'voucher' },
  { name: 'AP-MATI', service: 'pppoe', disabled: 'true' },
  { name: 'bukan-pppoe', service: 'pptp' }
];
const active = [
  { name: 'pelanggan1', service: 'pppoe', address: '10.0.0.2' },
  { name: 'AP-WARUNG', service: 'pppoe', address: '10.0.0.3', uptime: '1d' }
];
const profiles = [{
  secret_name: 'AP-WARUNG', location_name: 'Warung Bu Sari',
  seller_agent_id: 7, agent_name: 'Seller Sari', latitude: -7.7, longitude: 108.5,
  ap_mode: 'mixed', ssid_pppoe: 'Gobes-PPPoE', ssid_voucher: 'gobes.net.wifi.id',
  vlan_pppoe: 100, vlan_voucher: 200
}, {
  secret_name: 'AP-SEKOLAH', ap_mode: 'voucher', ssid_voucher: 'gobes.net.wifi.id', vlan_voucher: 200
}];
const sales = new Map([[7, { todayCount: 3, todayAmount: 15000, monthCount: 20, monthAmount: 100000, basis: 'seller_ap' }]]);
const interfaces = [{
  name: '<pppoe-AP-WARUNG>', type: 'pppoe-in', rateKnown: true,
  rxSpeedBps: 2000000, txSpeedBps: 10000000, bytesIn: 100, bytesOut: 500
}];
const now = 1700000000000;
const summary = ap.classify({
  secrets, active, customers, profiles, interfaces, salesBySeller: sales,
  routerKey: 1, now, available: true
});
ok(summary.total === 3 && summary.enabled === 2, 'AP hanya secret tidak diinput Billing');
ok(summary.online === 1 && summary.offline === 1 && summary.disabled === 1, 'status AP online/offline/nonaktif');
ok(summary.secretTotal === 5 && summary.secretOnline === 2, 'secret PPPoE total pelanggan+AP');
ok(summary.billingSecretTotal === 2 && summary.billingSecretOnline === 1, 'secret pelanggan tagihan terpisah');
const warung = summary.items.find(i => i.secretName === 'AP-WARUNG');
ok(warung.locationName === 'Warung Bu Sari' && warung.sellerName === 'Seller Sari', 'lokasi dan seller tampil');
ok(warung.traffic.downloadMbps === 10 && warung.traffic.uploadMbps === 2, 'traffic AP arah download/upload benar');
ok(warung.apMode === 'mixed' && warung.ssidPppoe === 'Gobes-PPPoE' && warung.vlanVoucher === 200, 'AP campuran SSID/VLAN tampil');
ok(summary.modes.mixed === 1 && summary.total === 3, 'AP campuran tetap satu AP tidak dobel');
ok(warung.voucherUsersOnline === null, 'user voucher per AP tidak dikarang tanpa identitas unik');
ok(warung.traffic.scope === 'total_jalur_ap' && /tidak dipisah/.test(warung.traffic.scopeNote), 'traffic label total jalur AP');
// VLAN voucher unik + server hotspot menunjuk interface VLAN = boleh dipetakan.
{
  const unique = ap.classify({ secrets, active, customers, interfaces, salesBySeller: sales, now,
    profiles: [
      { secret_name: 'AP-WARUNG', ap_mode: 'mixed', ssid_voucher: 'wifi-warung', vlan_voucher: 210 },
      { secret_name: 'AP-SEKOLAH', ap_mode: 'voucher', ssid_voucher: 'wifi-sekolah', vlan_voucher: 200 },
      { secret_name: 'AP-MATI', ap_mode: 'voucher', ssid_voucher: 'wifi-mati', vlan_voucher: 220 }],
    voucherActive: [
      { user: 'v1', server: 'hotspot-warung' }, { user: 'v2', server: 'hotspot-warung' },
      { user: 'v3', server: 'hotspot-lain' }],
    voucherInterfaces: [{ name: 'vlan210', vlanId: 210 }, { name: 'vlan200', vlanId: 200 }],
    hotspotServers: [{ name: 'hotspot-warung', interface: 'vlan210' }, { name: 'hotspot-lain', interface: 'vlan200' }]
  });
  const item = unique.items.find(i => i.secretName === 'AP-WARUNG');
  ok(item.voucherUsersOnline === 2 && /VLAN voucher unik 210/.test(item.voucherUsersNote), 'user voucher dipetakan VLAN unik');
  const shared = ap.classify({ secrets, active, customers, interfaces, salesBySeller: sales, now,
    profiles, voucherActive: [{ user: 'v1', interface: 'vlan200' }],
    voucherInterfaces: [{ name: 'vlan200', vlanId: 200 }] });
  ok(shared.items.find(i => i.secretName === 'AP-WARUNG').voucherUsersOnline === null,
    'VLAN sama banyak AP tidak dikarang per AP');
  const called = ap.classify({ secrets, active, customers, interfaces, salesBySeller: sales, now,
    profiles: [
      { secret_name: 'AP-WARUNG', ap_mode: 'mixed', ssid_voucher: 'wifi-warung' },
      { secret_name: 'AP-SEKOLAH', ap_mode: 'voucher', ssid_voucher: 'wifi-sekolah' },
      { secret_name: 'AP-MATI', ap_mode: 'voucher', ssid_voucher: 'wifi-mati' }],
    voucherActive: [{ user: 'v1', 'called-station-id': 'AA:BB:wifi-warung' }, { user: 'v2', 'called-station-id': 'AA:BB:lain' }] });
  ok(called.items.find(i => i.secretName === 'AP-WARUNG').voucherUsersOnline === 1,
    'user voucher dipetakan Called-Station-Id SSID unik');
  // Regresi audit 2026-12-23 (AP IDIL): hanya satu AP berprofil
  // SSID/VLAN voucher, AP lain belum berprofil. Itu BUKAN bukti
  // unik: AP tersebut tidak boleh menampung total user hotspot.
  const oneProfiled = ap.classify({ secrets, active, customers, interfaces, salesBySeller: sales, now,
    profiles: [{ secret_name: 'AP-WARUNG', ap_mode: 'mixed', ssid_voucher: 'gobes.net.wifi.id', vlan_voucher: 200 }],
    voucherActive: [
      { user: 'v1', interface: 'vlan200', 'called-station-id': 'AA:BB:gobes.net.wifi.id' },
      { user: 'v2', interface: 'vlan200', 'called-station-id': 'CC:DD:gobes.net.wifi.id' }],
    voucherInterfaces: [{ name: 'vlan200', vlanId: 200 }] });
  ok(oneProfiled.items.every(i => i.voucherUsersOnline === null),
    'satu AP berprofil tidak menampung total hotspot (null semua)');
  // Audit akhir v162: identitas parsial (1 sesi beridentitas AP lain,
  // sesi lain tanpa identitas) bukan bukti 0/1 per AP = null semua,
  // untuk metode VLAN maupun SSID.
  const partialProfiles = [
    { secret_name: 'AP-WARUNG', ap_mode: 'mixed', ssid_voucher: 'wifi-warung', vlan_voucher: 210 },
    { secret_name: 'AP-SEKOLAH', ap_mode: 'voucher', ssid_voucher: 'wifi-sekolah', vlan_voucher: 200 },
    { secret_name: 'AP-MATI', ap_mode: 'voucher', ssid_voucher: 'wifi-mati', vlan_voucher: 220 }];
  const partialVlan = ap.classify({ secrets, active, customers, interfaces, salesBySeller: sales, now,
    profiles: partialProfiles,
    voucherActive: [{ user: 'v1', interface: 'vlan200' }, { user: 'v2' }, { user: 'v3' }],
    voucherInterfaces: [{ name: 'vlan210', vlanId: 210 }, { name: 'vlan200', vlanId: 200 }] });
  ok(partialVlan.items.every(i => i.voucherUsersOnline === null),
    'identitas VLAN parsial tidak dikarang jadi 0/1 per AP');
  const partialSsid = ap.classify({ secrets, active, customers, interfaces, salesBySeller: sales, now,
    profiles: partialProfiles,
    voucherActive: [
      { user: 'v1', 'called-station-id': 'AA:BB:CC:DD:EE:FF:wifi-sekolah' },
      { user: 'v2' }, { user: 'v3', 'called-station-id': 'AA:BB:CC:DD:EE:FF' }] });
  ok(partialSsid.items.every(i => i.voucherUsersOnline === null),
    'identitas SSID parsial/MAC saja tidak dikarang jadi 0/1 per AP');
}
ok(warung.sales.monthAmount === 100000 && /seller/.test(warung.salesNote), 'penjualan berlabel berdasarkan seller AP');
const stripped = ap.stripSales(summary);
ok(stripped.items.every(i => i.sales === null), 'nominal penjualan dibuang untuk teknisi');
ok(ap.publicSummary(summary).items === undefined, 'ringkasan publik tanpa daftar secret');

// Presence: baseline diam, offline 15 menit bunyi, cooldown, pulih sekali.
{
  const routerKey = 'test-ap-' + Date.now();
  const mk = (online, t) => ap.classify({
    secrets: [{ name: 'AP-UJI', service: 'pppoe' }],
    active: online ? [{ name: 'AP-UJI', service: 'pppoe' }] : [],
    customers: [], profiles: [], interfaces: [], salesBySeller: new Map(),
    routerKey, now: t, available: true
  });
  ok(ap.processPresence(mk(true, now), { now }).length === 0, 'baseline AP diam');
  ok(ap.processPresence(mk(false, now + 60000), { now: now + 60000 }).length === 0, 'AP baru offline belum bunyi');
  const ev = ap.processPresence(mk(false, now + 16 * 60000), { now: now + 16 * 60000 });
  ok(ev.length === 1 && ev[0].type === 'ap_voucher_offline', 'AP offline lama bunyi khusus AP');
  ok(ap.processPresence(mk(false, now + 17 * 60000), { now: now + 17 * 60000 }).length === 0, 'AP offline tidak spam');
  const back = ap.processPresence(mk(true, now + 30 * 60000), { now: now + 30 * 60000 });
  ok(back.length === 1 && back[0].type === 'ap_voucher_online', 'AP pulih bunyi sekali');
  ok(ap.processPresence(mk(true, now + 31 * 60000), { now: now + 31 * 60000 }).length === 0, 'AP pulih tidak dobel');
}

// Simpan profil campuran + validasi (database uji sementara dari runner).
{
  const saved = ap.saveProfile({ routerKey: 'test-mixed', secretName: 'AP-CAMPURAN',
    locationName: 'AP Campuran', apMode: 'mixed', ssidPppoe: 'PPPoE-SSID',
    ssidVoucher: 'Voucher-SSID', vlanPppoe: 100, vlanVoucher: 200 });
  ok(saved.ap_mode === 'mixed' && saved.vlan_pppoe === 100 && saved.vlan_voucher === 200,
    'profil AP campuran tersimpan');
  ok(ap.AP_MIXED_PRESET.vlanPppoe === 100 && ap.AP_MIXED_PRESET.vlanVoucher === 200 &&
     ap.AP_MIXED_PRESET.ssidVoucher === 'gobes.net.wifi.id' && ap.AP_MIXED_PRESET.ssidPppoe === '',
    'preset AP campuran GobesNet persis');
  const preset = ap.saveProfile({ routerKey: 'test-mixed', secretName: 'AP-PRESET-' + Date.now(),
    apMode: 'mixed', ssidPppoe: '', ssidVoucher: '', vlanPppoe: '', vlanVoucher: '' });
  ok(preset.ssid_pppoe === '' && preset.vlan_pppoe === 100 &&
     preset.ssid_voucher === 'gobes.net.wifi.id' && preset.vlan_voucher === 200,
    'form AP campuran kosong memakai preset, SSID PPPoE tetap kosong');
  const oldSecret = 'AP-LAMA-' + Date.now();
  ap.saveProfile({ routerKey: 'test-mixed', secretName: oldSecret, locationName: 'Lama',
    apMode: 'mixed', ssidPppoe: 'SSID-Konsumen', ssidVoucher: 'wifi-custom',
    vlanPppoe: 110, vlanVoucher: 210 });
  const preserved = ap.saveProfile({ routerKey: 'test-mixed', secretName: oldSecret,
    locationName: 'Lama Diperbarui' });
  ok(preserved.location_name === 'Lama Diperbarui' && preserved.ap_mode === 'mixed' &&
     preserved.ssid_pppoe === 'SSID-Konsumen' && preserved.ssid_voucher === 'wifi-custom' &&
     preserved.vlan_pppoe === 110 && preserved.vlan_voucher === 210,
    'profil lama custom tidak ditimpa preset');
  let rejected = false;
  try { ap.saveProfile({ routerKey: 'test-mixed', secretName: 'AP-CAMPURAN', apMode: 'mixed', vlanPppoe: 200, vlanVoucher: 200 }); }
  catch (_) { rejected = true; }
  ok(rejected, 'VLAN PPPoE sama Voucher ditolak');
  rejected = false;
  try { ap.saveProfile({ routerKey: 'test-mixed', secretName: 'AP-CAMPURAN', vlanVoucher: 5000 }); }
  catch (_) { rejected = true; }
  ok(rejected, 'VLAN di luar 1-4094 ditolak');
  const svc = read('services/apVoucherService.js');
  ok(svc.includes('PRAGMA table_info(ap_voucher_profiles)') && svc.includes('ADD COLUMN ap_mode'),
    'migrasi tabel lama aman tambah kolom');
}

// Permukaan dan role.
const noc = read('services/nocService.js');
ok(noc.includes('apVoucherService.summarizeFromNoc'), 'NOC memakai service AP satu sumber');
ok(noc.includes('secret tidak diinput Billing = AP voucher'), 'suara pelanggan menyaring AP');
ok(read('views/admin/ap_voucher.ejs').includes('Pilih Titik di Peta'), 'menu AP ada peta pilih titik');
ok(read('views/admin/ap_voucher.ejs').includes('Campuran PPPoE+Voucher') &&
   read('views/admin/ap_voucher.ejs').includes('name="ssid_pppoe"') &&
   read('views/admin/ap_voucher.ejs').includes('name="vlan_voucher"'), 'form AP campuran SSID/VLAN');
const apView = read('views/admin/ap_voucher.ejs');
ok(apView.includes("vlanPppoe.value = '100'") && apView.includes("vlanVoucher.value = '200'") &&
   apView.includes("ssidVoucher.value = 'gobes.net.wifi.id'") &&
   apView.includes('Bebas sesuai keinginan konsumen') &&
   apView.includes('Nilai lama tidak ditimpa') &&
   apView.includes('user voucher per AP belum bisa dipetakan'),
  'form preset campuran hanya kolom kosong dan jujur soal pemetaan');
ok(read('views/admin/dashboard.ejs').includes('Kategori Jaringan'), 'Dashboard kategori terpisah');
ok(read('views/admin/mikrotik_display.ejs').includes('AP Voucher'), 'NOC kategori AP tampil');
const sidebar = read('services/sidebarMenuService.js');
ok(/ap_voucher.*roles: \['admin'\]/.test(sidebar), 'menu AP khusus admin, kasir tidak');
const adminPortal = read('routes/adminPortal.js');
ok(adminPortal.includes("router.get('/ap-voucher'") && adminPortal.includes('restrictToAdmin'), 'route AP admin saja');
ok(adminPortal.includes('req.body.ap_mode') && adminPortal.includes('req.body.vlan_voucher'), 'route simpan mode/VLAN AP');
const briefing = read('services/morningBriefingService.js');
ok(briefing.includes('AP Voucher:') && briefing.includes('User Voucher Online:') &&
   briefing.includes('Pelanggan Tagihan:'), 'briefing kategori terpisah');
ok(!/AP Voucher:[^\n]*Rp/.test(briefing), 'briefing AP tanpa nominal');
const techMon = read('services/techMonitoringService.js');
ok(techMon.includes('counts.apVoucher') && techMon.includes('stripSales'), 'API teknisi AP tanpa nominal');
ok(read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt').includes('AP Voucher:'), 'APK teknisi tampil AP');
ok(read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt').includes('AP Voucher:'), 'APK admin tampil AP');
const notify = read('services/adminNotifyService.js');
ok(notify.includes("cashierOnly ? \"AND type = 'payment'\""), 'kasir hanya notifikasi pembayaran');
ok(!read('services/apVoucherService.js').includes('enqueueAdminsAndTechnicians') &&
   !read('services/apVoucherService.js').includes('techWaNotifyService'),
   'AP offline/pulih hanya aplikasi, tidak antre WA');
ok(read('services/gobesnetUpdateService.js').includes("'services/apVoucherService.js'") &&
   read('services/gobesnetUpdateService.js').includes("'views/admin/ap_voucher.ejs'"), 'file AP permanen sesudah update');


// ODP master yang sama Peta PPPoE + AP Voucher.
{
  const odpSvc = require('../services/odpService');
  const db = require('../config/database');
  const stamp = Date.now();
  const created = odpSvc.createOdp({ name: 'ODP-UJI-' + stamp, pon_port: 'PON 1',
    port_capacity: 8, lat: -7.700000, lng: 108.500000, description: 'uji' });
  const odpId = Number(created.lastInsertRowid);
  ok(odpId > 0 && odpSvc.getAllOdps().some(o => o.id === odpId), 'ODP master tampil satu sumber');
  const linked = ap.saveProfile({ routerKey: 'test-odp', secretName: 'AP-ODP-' + stamp,
    locationName: 'AP dekat ODP', latitude: -7.701000, longitude: 108.500000,
    apMode: 'mixed', odpId });
  ok(Number(linked.odp_id) === odpId, 'AP dikaitkan ke ODP master');
  const withOdp = ap.classify({ secrets: [{ name: 'AP-ODP-' + stamp, service: 'pppoe' }],
    active: [], customers: [], profiles: ap.profiles('test-odp'), odps: odpSvc.getAllOdps(),
    interfaces: [], salesBySeller: new Map(), now, available: true });
  const linkedItem = withOdp.items[0];
  ok(linkedItem.odpName === 'ODP-UJI-' + stamp && linkedItem.odpDistanceMeters > 80 &&
     linkedItem.odpDistanceMeters < 140, 'popup AP nama ODP + jarak koordinat');
  const usage = odpSvc.getOdpById(odpId);
  ok(usage.ap_count === 1 && usage.used_count >= 1 && usage.remaining_ports === 8 - usage.used_count,
    'kapasitas ODP hitung pelanggan+AP dan sisa');
  let rejected = false;
  try { odpSvc.deleteOdp(odpId); } catch (e) { rejected = /masih dipakai/.test(e.message); }
  ok(rejected && odpSvc.getOdpById(odpId), 'hapus ODP masih dipakai AP ditolak');
  rejected = false;
  try { ap.saveProfile({ routerKey: 'test-odp', secretName: 'AP-ODP-' + stamp, odpId: 999999999 }); }
  catch (_) { rejected = true; }
  ok(rejected, 'ODP tidak ada ditolak saat simpan AP');
  ap.saveProfile({ routerKey: 'test-odp', secretName: 'AP-ODP-' + stamp, odpId: '' });
  odpSvc.deleteOdp(odpId);
  ok(!odpSvc.getOdpById(odpId), 'ODP kosong bisa dihapus');
  const view = read('views/admin/ap_voucher.ejs');
  ok(view.includes('id="btn-add-odp"') && view.includes('id="btn-mark-ap"') &&
     view.includes('id="toggle-odp"') && view.includes('id="toggle-ap"') &&
     view.includes('data-edit-odp') && view.includes('data-delete-odp') &&
     view.includes('Pilih ODP Terdekat') && view.includes('Belum dikaitkan ODP') &&
     view.includes('value="no_point"') && view.includes('value="no_odp"') &&
     view.includes('action="/admin/odps"') && view.includes('name="return_to" value="/admin/ap-voucher"'),
    'peta AP layer ODP/AP tambah tandai edit hapus filter');
  const mapView = read('views/admin/map.ejs');
  ok(mapView.includes('name="olt_id"') && mapView.includes('name="pon_port"') &&
     mapView.includes('name="port_capacity"') && mapView.includes('e_odp_olt_id'),
    'form ODP Peta PPPoE tidak menghapus OLT/PON/kapasitas saat edit');
  ok(view.includes('toggle-customer') && view.includes('Layer Pelanggan PPPoE/ONU') &&
     view.includes('/admin/ap-voucher/export.csv') && view.includes('name="photo"') &&
     view.includes('ODP PENUH') && view.includes('Hampir penuh') && view.includes('Terkait:'),
    'layer pelanggan ONU kapasitas foto ekspor daftar terkait');
  ok(adminPortal.includes("router.get('/ap-voucher/export.csv'") && adminPortal.includes('odpUpload.single') &&
     adminPortal.includes('mapCustomers:'), 'ekspor foto ODP admin dan data pelanggan tanpa nominal');
  ok(adminPortal.includes('odpReturnTo') && adminPortal.includes('odps: odpSvc.getAllOdps()') &&
     adminPortal.includes('req.body.odp_id'), 'route ODP/AP satu master dan kembali ke peta asal');
  const svcText = read('services/apVoucherService.js');
  ok(svcText.includes('ADD COLUMN odp_id') && svcText.includes('REFERENCES odps(id)'),
    'migrasi AP odp_id aman');
}

{
  const view = read('views/admin/ap_voucher.ejs');
  ok(view.includes("lat===null") && view.includes("!(lat===0&&lng===0)"),
    'koordinat null/kosong/0,0 tidak jadi marker dan tidak merusak bounds peta');
  ok(view.includes('ap-items-data') && view.includes('ap-odps-data') && view.includes('readJson'),
    'data peta JSON terpisah, satu data rusak tidak menjatuhkan peta');
  ok(view.includes('invalidateSize') && view.includes('requestAnimationFrame(refreshMapSize)'),
    'ukuran container peta disegarkan sesudah layout');
  ok(view.includes('World_Imagery') && view.includes("tileerror") && !view.includes('tile.openstreetmap.org'),
    'tile satelit fallback Esri dan OSM 403 dihapus');
  ok(view.includes('function resetPick()') && view.includes('closeModals(); resetPick') === false &&
     view.includes("querySelectorAll('.ap-modal-close')"),
    'batal modal membersihkan prompt pilih titik');
  ok(view.includes('popupOptions') && view.includes('keepInView:true') &&
     read('views/admin/map.ejs').includes('keepInView:true'),
    'popup AP dan PPPoE tidak terpotong tepi peta');
}
console.log(`AP VOUCHER OK (${checks} pemeriksaan)`);
