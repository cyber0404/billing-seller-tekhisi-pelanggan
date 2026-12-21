'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert');
const root=path.join(__dirname,'..');const read=f=>fs.readFileSync(path.join(root,f),'utf8');
let n=0;const ok=(c,m)=>{assert(c,m);n++;console.log('ok -',m)};
const ui=read('public/js/gobes-ui.js');
ok(ui.includes('gobesToggleFocus')&&ui.includes('gobesToggleDataSaver')&&ui.includes('gobesQuickHelp'),'fokus hemat bantuan');
ok(ui.includes("k==='f'")&&ui.includes("k==='1'"),'pintasan Alt');
ok(ui.includes('/admin/api/global-search'),'cari pelanggan global palette');
const admin=read('routes/adminPortal.js');
ok(admin.includes("router.get('/api/global-search'"),'endpoint global search');
ok(!admin.includes('SELECT id, name, phone, pppoe_username, area, status FROM customers\n      WHERE name LIKE ? ESCAPE')===false,'select sempit');
ok(admin.includes('filterMonth')&&admin.includes('substr(date, 1, ?)'),'ekspor ikut bulan');
ok(admin.includes('if (newSettings.auto_backup_enabled !== undefined)'),'auto backup tidak tertimpa');
ok(admin.indexOf('oldCustForSecret = oldCustomer')>admin.indexOf("router.post('/customers/:id/update'"),'password kosong hanya di edit');
const createBlock=admin.slice(admin.indexOf("router.post('/customers'"),admin.indexOf("router.post('/customers/:id/update'"));
ok(!createBlock.includes('customerId'),'tambah pelanggan tanpa customerId liar');
ok(read('config/settingsManager.js').includes("whatsapp_ai_enabled: 'admin_only'"),'AI WA default admin');
ok(read('services/anomalyHealthService.js').includes('Stok kritis'),'stok kritis anomali');
ok(!read('services/anomalyHealthService.js').includes('is_stale'),'query is_stale mati hilang');
ok(read('services/anomalyHealthService.js').includes('Sertifikat domain publik'),'cek sertifikat');
ok(read('views/admin/dashboard.ejs').includes('Mode TV'),'tombol Mode TV dashboard');
ok(read('views/admin/customers.ejs').includes('u003c'),'JSON pelanggan anti script');
ok(read('services/radiusServerService.js').includes('secret NAS'),'RADIUS fail closed secret kosong');
ok(read('routes/customerPortal.js').includes('bd.getDate()!==Number'),'tanggal lahir mustahil ditolak');
ok(read('app-customer.js').includes('X-Content-Type-Options'),'header keamanan');

// Regresi audit web 2026-12-21: kasir, auth staf, traffic, backup,
// paket, tiket, Seller Voucher, sidebar, monitoring, omzet, briefing.
{
  const adminPortal=read('routes/adminPortal.js');
  ok(adminPortal.includes('CASHIER_ADMIN_ONLY')&&adminPortal.includes('cashierAdminOnlyGuard'),'guard kasir terpusat');
  ok(!adminPortal.includes("req.query.key"),'admin API key query ditolak');
  ok(adminPortal.includes('downloadMbps: (Number(txBps)')&&adminPortal.includes('uploadMbps: (Number(rxBps)'),'traffic admin download=TX upload=RX');
  ok(adminPortal.includes('revenueComponents'),'komponen omzet diteruskan laporan');
  const api=read('routes/customerAPI.js');
  ok(api.includes('extractHeaderToken')&&api.includes('validateStaffPayload'),'auth staf header saja + validasi');
  ok(api.includes('gobes_app_map')&&api.includes('gobes_app_print'),'token query APK ditukar cookie sekali');
  ok(!read('views/admin/partials/app_map_bridge.ejs').includes("?token="),'bridge peta tanpa token query');
  const portal=read('routes/customerPortal.js');
  ok(portal.includes('downloadMbps: null')&&portal.includes('trafficScaleDownKnown'),'traffic portal offline null + skala jujur');
  const dashCust=read('views/dashboard.ejs');
  ok(dashCust.includes('data.downloadMbps')&&dashCust.includes('Belum terbaca')&&dashCust.includes('Perangkat'),'UI traffic portal + label Perangkat');
  const backup=read('services/backupService.js');
  ok(backup.includes('updateFolders')&&backup.includes('lastDatabaseBackup')&&backup.includes('telegramConfigured'),'backup rekonsiliasi + status Telegram');
  const backupUi=read('views/admin/backup.ejs');
  ok(backupUi.includes('Status Backup Otomatis')&&backupUi.includes('tidak disentuh retensi'),'halaman backup status + folder update aman');
  const custSvc=read('services/customerService.js');
  ok(custSvc.includes('validPackageRouterId')&&custSvc.includes('packageIsActive'),'paket router_id + is_active ketat');
  const pkgUi=read('views/admin/packages.ejs');
  ok(pkgUi.includes('name="router_id"')&&pkgUi.includes('Harga Paket')&&pkgUi.includes('Semua router'),'UI paket router + label durasi');
  const vpUi=read('views/admin/vouchers_packages.ejs');
  ok(vpUi.includes("id: document.getElementById('packageId')")&&vpUi.includes('opt.textContent'),'paket voucher edit ID + escape profile');
  ok(adminPortal.includes('clash')&&adminPortal.includes('Paket voucher tidak ditemukan'),'upsert paket voucher by ID 404/409');
  const mon=read('views/admin/monitoring.ejs');
  ok(!mon.includes('genieacsSettingsForm')&&mon.includes('Info Database')&&mon.includes('Pemakaian Memori'),'monitoring kode mati hilang + label Indonesia');
  const tickets=read('views/admin/tickets.ejs');
  ok(tickets.includes("stats.pending")&&tickets.includes("stats.closed")&&tickets.includes('Status tidak dikenal'),'tiket pending/closed/unknown');
  const sidebar=read('services/sidebarMenuService.js');
  ok(sidebar.includes("labelDefault: 'Seller Voucher'")&&sidebar.includes("labelDefault: 'Laporan Seller Voucher'"),'menu Seller Voucher');
  for(const key of ['mikrotik','noc_wallboard','map','routers','onu_stickers','attendance']){
    const line=sidebar.split('\n').find(l=>l.includes("key: '"+key+"'"))||'';
    ok(line.includes("roles: ['admin']"),'sidebar '+key+' admin saja');
  }
  const css=read('public/css/admin.css');
  ok(css.includes('Satu scroll saja')&&css.includes('.sb-brand{flex:0 0 auto;overflow:visible}'),'sidebar satu scroll');
  const dash=read('views/admin/dashboard.ejs');
  ok(dash.includes('Lihat Pelanggan')&&dash.includes('Bayar Tagihan')&&dash.includes('Omzet Tagihan PPPoE Periode Ini'),'quick action kasir + label omzet dashboard');
  const reports=read('views/admin/reports.ejs');
  ok(reports.includes('Omzet Tahun')&&reports.includes('Omzet Tagihan per Bulan')&&reports.includes('Seller Voucher'),'label omzet laporan + Seller Voucher');
  const briefing=read('services/morningBriefingService.js');
  ok(briefing.includes('normalizeWaNumber')&&briefing.includes('briefing_sent_v1')&&briefing.includes('criticalOptical'),'briefing dedupe + RX kritis');
  const fnSrc=briefing.match(/function normalizeWaNumber[\s\S]*?\n}/)[0];
  const normalizeWaNumber=eval('('+fnSrc.replace('function normalizeWaNumber','function')+')');
  ok(normalizeWaNumber('0812-345')==='62812345'&&normalizeWaNumber('+62 812 345')==='62812345'&&normalizeWaNumber('812345')==='62812345','normalisasi nomor WA briefing');
  const ticketSvc=require('../services/ticketService');
  ok(ticketSvc.ticketStatusLabel('pending')==='Menunggu'&&ticketSvc.ticketStatusLabel('closed')==='Ditutup'&&ticketSvc.ticketStatusLabel('aneh')==='Status tidak dikenal','label tiket service');
}

console.log(`test-antrean-20261221: ${n} lulus`);
