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
const db = { exec: sql => raw.exec(sql), prepare: sql => raw.prepare(sql), close: () => raw.close() };
db.exec(`
CREATE TABLE invoices(amount INTEGER,status TEXT,paid_at TEXT);
CREATE TABLE agent_transactions(type TEXT,amount_buy INTEGER,amount_sell INTEGER,created_at TEXT);
CREATE TABLE public_voucher_orders(price INTEGER,status TEXT,paid_at TEXT,fulfilled_at TEXT,created_at TEXT);
INSERT INTO invoices VALUES
 (180000,'paid',datetime('now','localtime')),
 (215000,'lunas',datetime('now','localtime','-2 days')),
 (999000,'unpaid',datetime('now','localtime'));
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
// Hari: PPPoE 180rb + voucher seller 5rb + publik 3rb. Topup 1jt tidak dobel.
eq(f.pppoe.today.amount, 180000, 'PPPoE hari');
eq(f.voucher.today.amount, 8000, 'Voucher hari seller+publik');
eq(f.total.today.amount, 188000, 'Total hari tanpa topup');
eq(f.total.today.count, 3, 'Transaksi hari');
eq(f.pppoe.month.amount, 395000, 'PPPoE bulan');
eq(f.voucher.month.amount, 25000, 'Voucher bulan');
eq(f.total.month.amount, 420000, 'Total bulan');
eq(f.todayRevenue, 188000, 'Kompatibilitas total hari');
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
ok(api.includes('getAdminDashboardFinance(db)'), 'API memakai omzet terpisah');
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
for (const text of ['PPPoE ${moneyText(pppoeToday.first)}', 'Voucher ${moneyText(voucherToday.first)}',
  'fun moneyText(v: Double?): String = v?.let { fmt.format(it) } ?: "belum terbaca"',
  'Traffic gabungan uplink belum terbaca', 'traffic uplink belum terbaca',
  'cleanName', 'Backup terakhir: $whenText', 'Nominal khusus Admin']) {
  ok(apk.includes(text), `APK ${text}`);
}
ok(!apk.includes('backup.optString("fileName")'), 'APK tidak tampil nama file backup');
ok(read('android-app/app/src/main/res/layout/fragment_admin_home.xml').includes('paddingBottom="112dp"'), 'konten tidak tertutup mic');
ok(read('android-app/app/build.gradle.kts').includes('versionCode = 29'), 'versionCode 29');
ok(read('android-app/app/build.gradle.kts').includes('versionName = "1.4.7"'), 'versionName 1.4.7');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'utils/adminDashboardFinance.js'"), 'util permanen updater');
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
ok(techHome.includes('trim().trim')&&techHome.includes('belum diatur'),'nama teknisi bersih area belum diatur');
const techOps=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const techHomeXml=read('android-app/app/src/main/res/layout/fragment_tech_home.xml');
ok(!techOps.includes('Scan QR Kamera')&&!techOps.includes('qrLauncher'),'scan QR teknisi hilang');
ok(techOps.includes('"in_progress", "proses" -> "Sedang Dikerjakan"'),'status in_progress manusia');
ok((techHomeXml.match(/android:layout_height="72dp"/g)||[]).length>=3&&techHomeXml.includes('android:textSize="16sp"'),'tiga tombol utama teknisi 72dp');
ok(techOps.includes('(144 * resources.displayMetrics.density)'),'padding bawah teknisi anti mic');
const custApi=read('routes/customerAPI.js');const techMonSvc=read('services/techMonitoringService.js');const techMt=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMikrotikFragment.kt');const techMon=read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
ok(custApi.includes('activeInfo?.ip')&&custApi.includes("'remote-address'")&&techMt.includes('remoteAddress'),'IP PPPoE active mapping');
ok(techMt.includes('tvPppoePassword.visibility')&&techMt.includes('belum terbaca'),'pass kosong/IP belum terbaca');
ok(techMonSvc.includes('displayLabel')&&techMonSvc.includes('Belum cocok secret')&&techMon.includes('displayLabel'),'RX nama secret bukan null');
ok(techMonSvc.includes('Number(a.ponPort)')&&techMon.includes('ponList'),'PON urut 1-4');
ok(techMon.includes('Belum terbaca')&&!techMon.includes('optString("customerName", w.optString("name"))'),'N/A/null RX bersih');
const techHomeXml2=read('android-app/app/src/main/res/layout/fragment_tech_home.xml');const mainKt=read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
ok(techMon.includes('userVisibleLimit = 20')&&techMon.includes('Tampilkan Berikutnya')&&techMon.includes('Menampilkan $shown dari'),'daftar user 20 berikutnya hitungan');
ok(!techHomeXml2.includes('Pasang Baru')&&!mainKt.includes('Pasang Baru')&&mainKt.includes('navText2.text = "Monitoring"'),'pasang baru teknisi hilang');
ok(techHomeXml2.includes('hsv_tech_task_tabs')&&techHomeXml2.includes('paddingBottom="144dp"')&&techHomeXml2.includes('520dp'),'tab tugas scroll padding mic');
// Blocker server 2026-12-21: laporan satu definisi, pagination
// pelanggan, secret tanpa password, token peta tanpa query.
ok(api.includes('getMonthlyFinance(db, month, year)')&&api.includes('pppoeIncome: finance.pppoeIncome')&&api.includes('voucherIncome: finance.voucherIncome'),'endpoint laporan kirim pppoeIncome+voucherIncome getMonthlyFinance');
ok(api.includes("Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 150))")&&api.includes('LIMIT ? OFFSET ?')&&api.includes('hasMore:'),'pagination pelanggan limit/offset terbatas + hasMore');
ok(api.includes('hasPassword: !!String(u.password')&&!api.includes('password: u.password'),'secret Teknisi tanpa password, hanya hasPassword');
const bridge=read('views/admin/partials/app_map_bridge.ejs');
ok(!bridge.includes('?token=')&&!bridge.includes('appToken')&&bridge.includes("credentials: 'same-origin'"),'bridge peta POST cookie, token tidak di query/HTML');
ok(api.includes("cookieToken(req, 'gobes_app_map')")&&api.includes('appMapRedirect')&&!api.includes('appToken: token'),'token header peta ditukar cookie HttpOnly, redirect tanpa token');
const techPortal=read('routes/techPortal.js');const adminPortal=read('routes/adminPortal.js');
ok(techPortal.includes('delete safe.password')&&(adminPortal.match(/delete safe\.password/g)||[]).length>=3,'pppoe-users Teknisi + users Admin tanpa password secret');
console.log(`test-admin-dashboard-v147: ${n} lulus`);

// Peta APK + Seller Voucher (assertions tambahan, counter manual)
