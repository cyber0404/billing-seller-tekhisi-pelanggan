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
  seller_agent_id: 7, agent_name: 'Seller Sari', latitude: -7.7, longitude: 108.5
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
ok(warung.voucherUsersOnline === null, 'user voucher per AP tidak dikarang');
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

// Permukaan dan role.
const noc = read('services/nocService.js');
ok(noc.includes('apVoucherService.summarizeFromNoc'), 'NOC memakai service AP satu sumber');
ok(noc.includes('secret tidak diinput Billing = AP voucher'), 'suara pelanggan menyaring AP');
ok(read('views/admin/ap_voucher.ejs').includes('Pilih Titik di Peta'), 'menu AP ada peta pilih titik');
ok(read('views/admin/dashboard.ejs').includes('Kategori Jaringan'), 'Dashboard kategori terpisah');
ok(read('views/admin/mikrotik_display.ejs').includes('AP Voucher'), 'NOC kategori AP tampil');
const sidebar = read('services/sidebarMenuService.js');
ok(/ap_voucher.*roles: \['admin'\]/.test(sidebar), 'menu AP khusus admin, kasir tidak');
const adminPortal = read('routes/adminPortal.js');
ok(adminPortal.includes("router.get('/ap-voucher'") && adminPortal.includes('restrictToAdmin'), 'route AP admin saja');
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
ok(read('services/techWaNotifyService.js').includes('enqueueAdminsAndTechnicians'), 'WA AP admin+teknisi');
ok(read('services/gobesnetUpdateService.js').includes("'services/apVoucherService.js'") &&
   read('services/gobesnetUpdateService.js').includes("'views/admin/ap_voucher.ejs'"), 'file AP permanen sesudah update');

console.log(`AP VOUCHER OK (${checks} pemeriksaan)`);
