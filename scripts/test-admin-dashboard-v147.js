'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0; const ok = (v, m) => { assert.ok(v, m); n++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++; };

const raw = new DatabaseSync(':memory:');
// NOW_LOCAL terdaftar di config/database.js pada DB asli; fixture wajib sama,
// kalau tidak query keuangan gagal diam-diam (one() menelan error) jadi 0.
raw.function('NOW_LOCAL', () => {
  const d = new Date(); const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
});
const db = { exec: sql => raw.exec(sql), prepare: sql => raw.prepare(sql), close: () => raw.close() };
db.exec(`
CREATE TABLE invoices(customer_id INTEGER,amount INTEGER,status TEXT,paid_at TEXT,period_month INTEGER,period_year INTEGER);
CREATE TABLE agent_transactions(type TEXT,amount_buy INTEGER,amount_sell INTEGER,created_at TEXT);
CREATE TABLE public_voucher_orders(price INTEGER,status TEXT,paid_at TEXT,fulfilled_at TEXT,created_at TEXT);
-- Periode berjalan: lunas dibayar hari ini, 2 hari lalu, dan bulan
-- lalu (500rb: masuk periodBill, TIDAK masuk diterima bulan ini).
-- Periode bulan lalu lunas dibayar hari ini (700rb: masuk diterima,
-- TIDAK masuk periodBill). Akar beda web vs APK.
INSERT INTO invoices VALUES
 (1,180000,'paid',datetime('now','localtime'),
   CAST(strftime('%m','now','localtime') AS INTEGER),CAST(strftime('%Y','now','localtime') AS INTEGER)),
 (2,215000,'lunas',datetime('now','localtime','-2 days'),
   CAST(strftime('%m','now','localtime') AS INTEGER),CAST(strftime('%Y','now','localtime') AS INTEGER)),
 (3,500000,'paid',datetime('now','localtime','start of month','-1 day'),
   CAST(strftime('%m','now','localtime') AS INTEGER),CAST(strftime('%Y','now','localtime') AS INTEGER)),
 (4,700000,'paid',datetime('now','localtime'),
   CAST(strftime('%m','now','localtime','-1 month') AS INTEGER),CAST(strftime('%Y','now','localtime','-1 month') AS INTEGER)),
 (5,999000,'unpaid',NULL,
   CAST(strftime('%m','now','localtime') AS INTEGER),CAST(strftime('%Y','now','localtime') AS INTEGER)),
 (5,111000,'unpaid',NULL,
   CAST(strftime('%m','now','localtime','-1 month') AS INTEGER),CAST(strftime('%Y','now','localtime','-1 month') AS INTEGER)),
 (6,222000,'unpaid',NULL,
   CAST(strftime('%m','now','localtime','+1 month') AS INTEGER),CAST(strftime('%Y','now','localtime','+1 month') AS INTEGER));
INSERT INTO agent_transactions VALUES
 ('topup',1000000,1000000,datetime('now','localtime')),
 ('voucher_sale',4000,5000,datetime('now','localtime')),
 ('voucher_sale',8000,10000,datetime('now','localtime','-2 days')),
 ('invoice_payment',180000,180000,datetime('now','localtime'));
INSERT INTO public_voucher_orders VALUES
 (3000,'fulfilled',datetime('now','localtime'),datetime('now','localtime'),datetime('now','localtime')),
 (7000,'paid',datetime('now','localtime','-2 days'),NULL,datetime('now','localtime','-2 days')),
 (9999,'pending',NULL,NULL,datetime('now','localtime'));
`);
const { getAdminDashboardFinance } = require('../utils/adminDashboardFinance');
const f = getAdminDashboardFinance(db);
// Diterima hari ini (paid_at): PPPoE 180rb+700rb + voucher 8rb.
// Topup 1jt tidak dobel.
eq(f.received.pppoe.today.amount, 880000, 'Diterima PPPoE hari ini');
eq(f.received.voucher.today.amount, 8000, 'Diterima voucher hari ini seller+publik');
eq(f.received.total.today.amount, 888000, 'Diterima total hari ini tanpa topup');
eq(f.received.total.today.count, 4, 'Transaksi diterima hari ini');
eq(f.received.pppoe.month.amount, 1095000, 'Diterima PPPoE bulan ini (paid_at)');
eq(f.received.voucher.month.amount, 25000, 'Voucher penjualan bulan ini');
eq(f.received.total.month.amount, 1120000, 'Diterima total bulan ini');
eq(f.todayRevenue, 888000, 'Kompatibilitas diterima hari ini');
eq(f.thisMonth, 1120000, 'Kompatibilitas thisMonth = diterima bulan ini');
// Tagihan bulan ini lunas (periode): 180+215+500=895rb, 3/4 tagihan,
// + voucher penjualan bulan 25rb = 920rb. Beda dari diterima.
eq(f.periodBill.pppoe.amount, 895000, 'Tagihan periode ini lunas PPPoE');
eq(f.periodBill.pppoe.count, 3, 'Tagihan periode ini lunas jumlah');
eq(f.periodBill.pppoe.totalCount, 4, 'Total tagihan periode ini');
eq(f.periodBill.voucher.amount, 25000, 'Voucher penjualan bulan di periodBill');
eq(f.periodBill.total.amount, 920000, 'PeriodBill total berlabel');
ok(f.periodBill.total.amount !== f.received.total.month.amount, 'period vs received memang beda definisi');
// Tampilan tiga kolom keputusan Imam: kiri hari diterima + bulan
// periode lunas, tengah voucher, kanan total bulan = kiri bulan +
// tengah bulan (895rb + 25rb = 920rb), bukan diterima bulan 1,12jt.
eq(f.omzet.pppoe.today.amount, 880000, 'Omzet kiri hari ini diterima');
eq(f.omzet.pppoe.month.amount, 895000, 'Omzet kiri bulan ini tagihan periode lunas');
eq(f.omzet.voucher.month.amount, 25000, 'Omzet tengah voucher bulan');
eq(f.omzet.totalMonth.amount, 920000, 'Omzet kanan total 1 bulan');
eq(f.omzet.pppoe.month.amount + f.omzet.voucher.month.amount, f.omzet.totalMonth.amount, 'kiri bulan + tengah bulan = kanan total');
ok(Array.isArray(f.omzet.sellerRankingMonth.rows), 'ranking seller bulan ada');
eq(f.omzet.sellerRankingMonth.partial, true, 'tanpa laporan Mikhmon ranking berlabel sebagian');
const fRank = getAdminDashboardFinance(db, {
  reportAvailable: true, partial: false,
  today: { amount: 8000, count: 2 }, month: { amount: 25000, count: 4 },
  bySeller: { month: [
    { agentId: 2, name: 'EKA', amount: 7500, count: 2 },
    { agentId: 1, name: 'ADHAR', amount: 17500, count: 4 },
    { agentId: 3, name: 'SUHEM', amount: 17500, count: 3 }
  ] }
});
eq(fRank.omzet.sellerRankingMonth.rows[0].name, 'ADHAR', 'rank seller pendapatan terbesar');
eq(fRank.omzet.sellerRankingMonth.rows[0].amount, 17500, 'rank seller jumlah pendapatan');
eq(fRank.omzet.sellerRankingMonth.rows[1].name, 'SUHEM', 'rank seller seri nominal urut transaksi');
eq(fRank.omzet.sellerRankingMonth.partial, false, 'ranking laporan lengkap tidak sebagian');
// Belum bayar: pelanggan unik per kelompok.
eq(f.unpaid.period.count, 1, 'Belum bayar periode ini jumlah');
eq(f.unpaid.period.customers, 1, 'Belum bayar periode ini pelanggan unik');
eq(f.unpaid.due.count, 2, 'Belum bayar tertagih jumlah');
eq(f.unpaid.due.customers, 1, 'Belum bayar tertagih pelanggan unik (bukan semua)');
eq(f.unpaid.future.count, 1, 'Periode depan jumlah');
eq(f.unpaid.future.customers, 1, 'Periode depan pelanggan unik');
eq(f.unpaid.all.count, 3, 'Semua belum bayar jumlah');
eq(f.unpaid.all.customers, 2, 'Semua belum bayar pelanggan unik');
const { getMonthlyFinance } = require('../utils/adminDashboardFinance');
const nowD = new Date();
const mf = getMonthlyFinance(db, nowD.getMonth() + 1, nowD.getFullYear());
eq(mf.received.total.amount, mf.income, 'Laporan received = income lama');
eq(mf.periodBill.pppoe.amount, 895000, 'Laporan periodBill sama dashboard');
db.close();

const roles = require('../utils/mikrotikInterfaceRoles');
const settings = { mikrotik_interface_roles: { '1': { '200-Voucher': 'uplink' } } };
eq(roles.chooseUplink([
  { name: '200-Voucher', disabled: true, running: false },
  { name: 'ether1-HIMNET', disabled: false, running: true }
], settings, 1, 'ether1-HIMNET'), 'ether1-HIMNET', 'uplink nonaktif kalah bukti rute ether1');
eq(roles.chooseUplink([
  { name: 'ether1', disabled: false, running: true }
], { mikrotik_interface_roles: { '2': { ether1: 'uplink' } } }, 2, 'vlan200'),
'ether1', 'uplink manual aktif tetap menang');

const api = read('routes/customerAPI.js');
ok(api.includes('adminDashboardSnapshot()') && api.includes('contract.finance'), 'API memakai omzet snapshot bersama');
ok(api.includes("req.admin?.role === 'admin'"), 'nominal hanya Admin utama');
ok(api.includes("position: 'Teknisi'"), 'teknisi ada jabatan');
ok(api.includes('statusLabel'), 'status teknisi/backup manusia');
ok(!api.includes('fileName: lastBackup.fileName'), 'API dashboard tidak kirim nama file backup');
const tech = read('services/techMonitoringService.js');
ok(tech.includes('detectUplinkEvidence'), 'traffic bukti rute lengkap');
ok(tech.includes('setTimeout(resolve, 1100)'), 'sampel traffic kedua');
ok(tech.includes('trafficUnknown'), 'traffic belum terbaca ditangani');
const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminHomeFragment.kt');
// moneyText: nominal belum terbaca tampil jujur, bukan Rp0 palsu
// (pola lama fmt.format langsung diganti perilaku ini).
for (const text of ['Omzet PPPoE & Voucher', 'OMZET PPPoE', 'OMZET VOUCHER', 'TOTAL 1 BULAN',
  'PPPoE hari ini diterima', 'Voucher hari ini', 'Hari ini diterima', 'Bulan ini — tagihan periode lunas', 'kapan pun dibayarnya',
  'Belum bayar tertagih s.d. bulan ini', 'Periode depan (belum tertagih)',
  'fun moneyText(v: Double?): String = v?.let { fmt.format(it) } ?: "belum terbaca"',
  'Lalu lintas PPPoE', 'Lalu lintas Voucher', 'snapshot NOC cache',
  'cleanName', 'Cadangan terakhir: $whenText', 'Nominal khusus Admin']) {
  ok(apk.includes(text), `APK ${text}`);
}
ok(!apk.includes('backup.optString("fileName")'), 'APK tidak tampil nama file backup');
ok(read('android-app/app/src/main/res/layout/fragment_admin_home.xml').includes('paddingBottom="192dp"'), 'padding bawah dashboard cukup, stok tidak tertutup mic');
ok(read('android-app/app/src/main/res/layout/fragment_admin_home.xml').includes('Total Omzet 1 Bulan'), 'label kartu total omzet APK');
ok(read('android-app/app/build.gradle.kts').includes('versionCode = 49'), 'versionCode 49');
ok(read('android-app/app/build.gradle.kts').includes('versionName = "1.6.7"'), 'versionName 1.6.7');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'utils/adminDashboardFinance.js'"), 'util permanen updater');
ok(updater.includes("'utils/nocCacheFallback.js'"), 'util fallback permanen updater');
ok(updater.includes("'scripts/test-admin-dashboard-v147.js'"), 'tes permanen updater');

const allMenus = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt');
const homeXml = read('android-app/app/src/main/res/layout/fragment_admin_home.xml');
const techXml = read('android-app/app/src/main/res/layout/fragment_tech_home.xml');
const mapFrag = read('android-app/app/src/main/java/net/gobes/billing/ui/map/NetworkMapFragment.kt');
for (const text of ['Peta PPPoE','Peta Voucher','Seller Voucher','Daftar Router','ic_menu_map_pppoe','ic_menu_map_voucher','ic_menu_router','ic_menu_seller']) {
  ok(allMenus.includes(text) || homeXml.includes(text), `menu ${text}`);
}
ok(homeXml.includes('btn_menu_map_pppoe') && homeXml.includes('btn_menu_map_voucher'), 'dua tombol peta Admin');
ok(techXml.includes('btn_tech_map_pppoe') && techXml.includes('btn_tech_map_voucher'), 'dua tombol peta Teknisi');
ok(mapFrag.includes('"/api/customer/app/map?type=" + mapType')&&!mapFrag.includes('token='), 'fragment peta type tanpa token query');
ok(!allMenus.includes('Mitra Agen') && !homeXml.includes('Mitra Agen'), 'Mitra Agen hilang APK');
ok(api.includes("['admin', 'root', 'tech']"), 'peta Admin/Teknisi');
ok(api.includes('Peta hanya untuk Admin dan Teknisi'), 'Kasir ditolak peta');
ok(api.includes("/app/map/topology/connect") && api.includes("/app/map/topology/path"), 'Edit Kabel APK');
ok(read('views/admin/partials/app_map_bridge.ejs').includes('/api/customer/app/map/topology/'), 'bridge Edit Kabel');
const techTr069=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechTr069Fragment.kt');
const techTr069Xml=read('android-app/app/src/main/res/layout/fragment_tech_tr069.xml');
const techHome=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechHomeFragment.kt');
ok(techTr069Xml.includes('Peta PPPoE')&&techTr069Xml.includes('Peta Voucher')&&!techTr069Xml.includes('Peta ONU')&&techTr069.includes('btnOpenVoucherMap'),'teknisi TR069 dua peta');
ok(techHome.includes('cleanDisplayName')&&techHome.includes('Nama teknisi belum terbaca'),'nama teknisi bersih area belum diatur');
const techOps=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const techHomeXml=read('android-app/app/src/main/res/layout/fragment_tech_home.xml');
ok(!techOps.includes('Scan QR Kamera')&&!techOps.includes('qrLauncher'),'scan QR teknisi hilang');
ok(techOps.includes('"in_progress", "proses" -> "Sedang Dikerjakan"'),'status in_progress manusia');
ok(((techHomeXml.match(/android:minHeight="54dp"/g)||[]).length>=3 || (techHomeXml.match(/android:minHeight="72dp"/g)||[]).length>=3),'tiga tombol utama teknisi proporsional');
ok(techOps.includes('(144 * resources.displayMetrics.density)'),'padding bawah teknisi anti mic');
const custApi=read('routes/customerAPI.js');const techMonSvc=read('services/techMonitoringService.js');const techMt=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMikrotikFragment.kt');const techMon=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
ok(custApi.includes('activeInfo?.ip')&&custApi.includes("'remote-address'")&&techMt.includes('remoteAddress'),'IP PPPoE active mapping');
ok(techMt.includes('tvPppoePassword.visibility')&&techMt.includes('belum terbaca'),'pass kosong/IP belum terbaca');
ok(techMonSvc.includes('displayLabel')&&techMonSvc.includes('Belum cocok akun PPPoE')&&techMon.includes('displayLabel'),'RX nama secret bukan null');
ok(techMonSvc.includes('Number(a.ponPort)')&&techMon.includes('ponList'),'PON urut 1-4');
ok(techMon.includes('belum terbaca')&&!techMon.includes('optString("customerName", w.optString("name"))'),'N/A/null RX bersih');
const techHomeXml2=read('android-app/app/src/main/res/layout/fragment_tech_home.xml');const mainKt=read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
ok(techMon.includes('userVisibleLimit = 20')&&techMon.includes('Tampilkan Berikutnya')&&techMon.includes('Menampilkan $shown dari'),'daftar user 20 berikutnya hitungan');
ok(!techHomeXml2.includes('Pasang Baru')&&!mainKt.includes('Pasang Baru')&&mainKt.includes('navText2.text = "Pemantauan"'),'pasang baru teknisi hilang');
ok(techHomeXml2.includes('hsv_tech_task_tabs')&&techHomeXml2.includes('paddingBottom="96dp"')&&techHomeXml2.includes('220dp'),'tab tugas scroll padding mic');
// Blocker server 2026-12-21: laporan satu definisi, pagination
// pelanggan, secret tanpa password, token peta tanpa query.
ok(api.includes('getMonthlyFinance(db, month, year)')&&api.includes('pppoeIncome: finance.pppoeIncome')&&api.includes('voucherIncome: finance.voucherIncome'),'endpoint laporan kirim pppoeIncome+voucherIncome getMonthlyFinance');
ok(api.includes("Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 150))")&&api.includes('LIMIT ? OFFSET ?')&&api.includes('hasMore:'),'pagination pelanggan limit/offset terbatas + hasMore');
ok(api.includes('hasPassword: !!String(u.password')&&!api.includes('password: u.password'),'secret Teknisi tanpa password, hanya hasPassword');
const bridge=read('views/admin/partials/app_map_bridge.ejs');
ok(!bridge.includes('?token=')&&!bridge.includes('appToken')&&bridge.includes("credentials: 'same-origin'"),'bridge peta POST cookie, token tidak di query/HTML');
ok(api.includes("cookieToken(req, appMapCookie.APP_MAP_COOKIE)")&&api.includes('appMapRedirect')&&!api.includes('appToken: token'),'token header peta ditukar cookie HttpOnly, redirect tanpa token');
const techPortal=read('routes/techPortal.js');const adminPortal=read('routes/adminPortal.js');
ok(techPortal.includes('filterTechAvailablePppoeSecrets(')&&adminPortal.includes("if (!req.session?.isAdmin) delete safe.password"),'pppoe-users Teknisi allowlist secret bebas tanpa password (audit 24); Admin penuh hanya sesi admin');
// ── Fallback NOC cache: counts 0 palsu -> snapshot NOC segar ──
const { mergeNocCacheFallback } = require('../utils/nocCacheFallback');
const NOW = 1766000000000;
const nocPayload = (ts) => ({
  timestamp: ts,
  routers: { pppoe: { id: 1, name: 'PPPoE' }, voucher: { id: 2, name: 'Voucher' } },
  clients: {
    pppoe: { active: 228, total: 304 },
    hotspot: { activeUsers: 186, activeSessions: 190 },
    billing: { active: 150, total: 157, suspended: 7 },
    apVoucher: { available: true, total: 76, enabled: 76, online: 74, offline: 2, disabled: 0,
      secretTotal: 304, secretOnline: 228, billingSecretTotal: 228, billingSecretOnline: 154, items: [] },
    categories: {
      billingCustomers: { active: 150 },
      apVoucher: { available: true, total: 76, enabled: 76, online: 74, offline: 2, disabled: 0 },
      voucherUsersOnline: 186, voucherSessionsOnline: 190,
      pppoeSecrets: { total: 304, online: 228, billingSecretTotal: 228, billingSecretOnline: 154 }
    }
  },
  traffic: {
    pppoe: { rxBps: 50000000, txBps: 5000000, rateKnown: true, interface: 'pppoe-in' },
    voucher: { rxBps: 30000000, txBps: 3000000, rateKnown: true, interface: 'bridge-voucher' },
    combined: { rxBps: 80000000, txBps: 8000000, rateKnown: true, complete: true, partial: false }
  }
});
const zeroMon = () => ({
  serverTime: NOW, anyRouterUp: true,
  counts: { total: 157, online: 0, offline: 150, isolated: 7, unknown: 0,
    pppoeActive: 0, voucherActive: 0, voucherUsersOnline: 0,
    billingCustomers: { total: 157, active: 150, isolated: 7, online: 0, offline: 150 },
    apVoucher: { available: true, total: 76, enabled: 76, online: 0, offline: 76, disabled: 0 },
    source: 'techMonitoring', ageMs: 0 },
  apVoucher: { available: true, total: 76, enabled: 76, online: 0, offline: 76, disabled: 0, items: [] },
  routers: [
    { id: 1, name: 'PPPoE', role: 'pppoe', connected: true, pppoeActive: 0, hotspotActive: 0,
      traffic: { wan: { rxBps: 0, txBps: 0, rateKnown: true }, pppoe: { rxBps: 0, txBps: 0, rateKnown: true }, voucher: { rxBps: null, txBps: null, rateKnown: false } } },
    { id: 2, name: 'Voucher', role: 'voucher', connected: true, pppoeActive: 0, hotspotActive: 0,
      traffic: { wan: { rxBps: 0, txBps: 0, rateKnown: true }, pppoe: { rxBps: null, txBps: null, rateKnown: false }, voucher: { rxBps: 0, txBps: 0, rateKnown: true } } }
  ],
  trafficTotal: {
    wan: { rxBps: 0, txBps: 0, rateKnown: true }, combined: { rxBps: 0, txBps: 0, rateKnown: true },
    pppoe: { rxBps: 0, txBps: 0, rateKnown: true }, voucher: { rxBps: 0, txBps: 0, rateKnown: true },
    complete: true, partial: false }
});
const merged = mergeNocCacheFallback(zeroMon(), { payload: nocPayload(NOW - 42000), cachedAt: NOW - 42000, ageMs: 42000 }, NOW);
eq(merged.counts.online, 150, 'fallback pelanggan online dibatasi pelanggan aktif (sesi isolir tidak dobel)');
eq(merged.counts.offline, 0, 'fallback offline rekonsiliasi aktif-online');
eq(merged.counts.pppoeActive, 228, 'fallback sesi PPPoE 228');
eq(merged.apVoucher.online, 74, 'fallback AP online 74/76');
eq(merged.counts.apVoucher.online, 74, 'fallback counts AP online');
eq(merged.counts.voucherUsersOnline, 186, 'fallback user voucher 186');
eq(merged.counts.voucherActive, 190, 'fallback sesi voucher');
eq(merged.trafficTotal.pppoe.rxBps, 50000000, 'fallback traffic PPPoE bukan 0');
eq(merged.trafficTotal.voucher.rxBps, 30000000, 'fallback traffic voucher bukan 0');
eq(merged.monitoringMeta.fallback, true, 'meta fallback true');
eq(merged.monitoringMeta.source, 'NOC cache', 'meta sumber NOC cache');
eq(merged.monitoringMeta.nocAgeMs, 42000, 'meta umur cache');
ok(merged.monitoringMeta.label.includes('42 detik'), 'label umur cache');
eq(merged.routers[0].pppoeActive, 228, 'router PPPoE sesi fallback');
eq(merged.routers[1].hotspotActive, 190, 'router voucher sesi fallback');
// Cache terlalu lama: counts 0 terverifikasi query TIDAK ditimpa,
// traffic lama tidak dipakai.
const staleMerged = mergeNocCacheFallback(zeroMon(), { payload: nocPayload(NOW - 3600000), ageMs: 3600000 }, NOW);
eq(staleMerged.monitoringMeta.fallback, false, 'cache basi tidak dipakai');
eq(staleMerged.counts.online, 0, 'cache basi: angka langsung dipertahankan');
// Unknown (null) tanpa cache: tetap null, bukan 0.
const unknownMon = zeroMon();
unknownMon.counts.online = null; unknownMon.counts.offline = null;
unknownMon.counts.pppoeActive = null; unknownMon.counts.voucherUsersOnline = null;
unknownMon.apVoucher = { available: false, total: null, enabled: null, online: null, offline: null, disabled: null, items: [] };
const unknownMerged = mergeNocCacheFallback(unknownMon, null, NOW);
eq(unknownMerged.counts.online, null, 'unknown tanpa cache tetap null');
const unknownCached = mergeNocCacheFallback(unknownMon, { payload: nocPayload(NOW - 10000), ageMs: 10000 }, NOW);
eq(unknownCached.counts.online, 150, 'unknown + cache segar online terisi');
eq(unknownCached.apVoucher.online, 74, 'unknown + cache segar AP terisi');
eq(unknownMerged.apVoucher.online, null, 'AP unknown tetap null');
// Monitoring sehat tidak ditimpa cache.
const healthy = zeroMon();
healthy.counts.online = 140; healthy.counts.offline = 10; healthy.counts.pppoeActive = 220;
healthy.counts.voucherUsersOnline = 180; healthy.counts.voucherActive = 185;
healthy.apVoucher.online = 70; healthy.apVoucher.offline = 6;
healthy.counts.apVoucher.online = 70;
healthy.trafficTotal.pppoe = { rxBps: 40000000, txBps: 4000000, rateKnown: true };
healthy.trafficTotal.voucher = { rxBps: 20000000, txBps: 2000000, rateKnown: true };
healthy.trafficTotal.wan = { rxBps: 60000000, txBps: 6000000, rateKnown: true };
healthy.trafficTotal.combined = healthy.trafficTotal.wan;
const healthyMerged = mergeNocCacheFallback(healthy, { payload: nocPayload(NOW - 5000), ageMs: 5000 }, NOW);
eq(healthyMerged.monitoringMeta.fallback, false, 'monitoring sehat tidak fallback');
eq(healthyMerged.counts.online, 140, 'monitoring sehat dipertahankan');
// Sumber API/web/APK memakai definisi & fallback yang sama.
ok(api.includes('mergeNocCacheFallback(monitoringRaw, nocSnapshot)'), 'dashboard/full fallback NOC cache');
ok(api.includes('getCachedNocSnapshot()'), 'dashboard/full ambil snapshot NOC cache');
ok(read('services/dashboardSnapshotService.js').includes('unpaidCustomers: Number(finance.unpaid.due.customers)'), 'unpaidCustomers = pelanggan unik due');
ok(!api.includes('unpaidCustomers: Number(unpaid.customers'), 'unpaidCustomers bukan semua periode');
const webDash = read('views/admin/dashboard.ejs');
ok(webDash.indexOf('OMZET PPPoE') < webDash.indexOf('OMZET VOUCHER') && webDash.indexOf('OMZET VOUCHER') < webDash.indexOf('TOTAL 1 BULAN') && webDash.indexOf('TOTAL 1 BULAN') < webDash.indexOf('SELLER TERLARIS BULAN INI') && webDash.includes('_om.pppoe.today') && webDash.includes('_om.pppoe.month') && webDash.includes('_om.voucher.month') && webDash.includes('_om.totalMonth') && webDash.includes('_om.sellerRankingMonth') && webDash.includes('Hari ini diterima') && webDash.includes('Hari ini terjual') && webDash.includes('tagihan <%= _pb.periodLabel %> lunas'), 'web omzet 4 kotak PPPoE Voucher Total Rank Seller');
ok(!webDash.includes('PPPoE hari ini = uang masuk hari ini') && !webDash.includes('Topup saldo seller tidak dihitung lagi agar tidak dobel'), 'catatan kaki omzet lama dihapus');
ok(webDash.includes('grid-template-columns:repeat(4,minmax(0,1fr))') && webDash.includes('@media (max-width:1279px)') && webDash.includes('@media (max-width:640px)'), 'omzet 4 kotak desktop tablet HP rapi');
ok(webDash.includes('/admin/agents/reports/seller/') && webDash.includes('transaksi</small>'), 'rank seller tautan laporan + jumlah transaksi');
ok(webDash.includes('<a class="omzet-col" href="<%= _pppoeHref %>"') && webDash.includes("'/admin/billing?status=paid&month='") && webDash.includes('<a class="omzet-col" href="<%= _voucherHref %>"') && webDash.includes("'/admin/agents/reports?month='") && webDash.includes('<a class="omzet-col omzet-col-total" href="<%= _totalHref %>"') && webDash.includes("'/admin/reports?month='") && (webDash.match(/Lihat detail/g) || []).length >= 3, 'kotak PPPoE Voucher Total klik detail periode sama');
ok(webDash.includes('<a class="omzet-rank-row" href="/admin/agents/reports/seller/') && webDash.includes('min-height:44px') && webDash.includes('min-height:44px') && !webDash.includes('<a class="omzet-rank-name"'), 'rank seller seluruh baris klik target HP besar');
ok(webDash.includes("'Rp\\u00a0'") && !/Rp(?!&nbsp;|\\u00a0|\()/.test(webDash.replace(/Rupiah/g,'')), 'format Rp dashboard konsisten spasi non-breaking');
ok(read('services/dashboardSnapshotService.js').includes('getAdminDashboardFinance(db, omzet || null)'), 'web dashboard finance sama API');
const reportsApk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminReportsFragment.kt');
ok(reportsApk.includes('Diterima Bulan Terpilih (Tgl Bayar)') && reportsApk.includes('periodBill'), 'laporan APK label diterima vs periode');
ok(tech.includes('pppoeActive: null, hotspotActive: null'), 'query gagal sesi null bukan 0');
ok(tech.includes('counts.voucherUsersOnline = hotspot.voucherUsersOnline') && tech.includes('voucherUsersOnline: hotspotVerified'), 'user voucher null bila belum terbaca');

console.log(`test-admin-dashboard-v147: ${n} lulus`);

// Peta APK + Seller Voucher (assertions tambahan, counter manual)
