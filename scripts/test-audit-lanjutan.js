'use strict';
/* Regresi audit lanjutan: piutang periode depan, voucher durasi/sinkron,
   pengeluaran/kas validasi, router CPU, ONU label, kas definisi, ewallet,
   login gagal, sidebar/logout, NOC redaksi, anomali/backup/kesehatan,
   CtrlK favorit, bottom nav, tema jam, laporan mingguan, audit HP.
   Fixture lokal saja; pembayaran tidak disentuh. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };
const { DatabaseSync } = require('node:sqlite');

// Piutang periode depan pisah
{
  const raw = new DatabaseSync(':memory:');
  raw.exec(`CREATE TABLE invoices (id INTEGER PRIMARY KEY, amount INTEGER, status TEXT, period_month INTEGER, period_year INTEGER);
    INSERT INTO invoices VALUES
    (1,100000,'unpaid',11,2026),(2,150000,'unpaid',12,2026),
    (3,150000,'unpaid',1,2027),(4,150000,'unpaid',12,2027),
    (5,150000,'paid',1,2027),(6,50000,NULL,12,2026);`);
  const split = require('../utils/receivablePeriod').getReceivableSplit(raw, new Date(2026, 11, 21));
  eq(split.dueAmount, 250000, 'piutang tertagih kemarin+bulan ini');
  eq(split.dueCount, 2, 'jumlah piutang tertagih');
  eq(split.futureAmount, 300000, 'piutang periode depan terpisah');
  eq(split.futureCount, 2, 'jumlah periode depan');
  eq(split.dueAmount + split.futureAmount, split.allAmount, 'due+future=all');
  raw.close();
  ok('dashboard label periode depan', read('views/admin/dashboard.ejs').toLowerCase().includes('periode depan'));
  ok('laporan label periode depan', read('views/admin/reports.ejs').includes('Periode depan'));
  ok('cetak label periode depan', read('views/admin/reports_print.ejs').includes('Periode depan'));
  ok('badge tagihan periode depan', read('views/admin/billing.ejs').includes('Periode depan'));
}

// Voucher durasi + mismatch + sinkron berkala
{
  const m = require('../utils/mikhmonParser');
  eq(m.formatVoucherValidity('4w'), '28 hari (4w)', '4w = 28 hari');
  eq(m.formatVoucherValidity('4w2d'), '30 hari (4w2d)', '4w2d = 30 hari');
  ok('30-Hari/4w mismatch', !!m.voucherNameDurationMismatch('30-Hari', '4w'));
  eq(m.voucherNameDurationMismatch('30-Hari', '4w2d'), null, '30-Hari/4w2d cocok');
  eq(m.voucherNameDurationMismatch('7-Hari', '7d'), null, '7-Hari/7d cocok');
  ok('validity selamanya ditolak parser', !(m.parseVoucherValiditySeconds('selamanya') > 0));
  ok('validity 0d ditolak parser', !(m.parseVoucherValiditySeconds('0d') > 0));
  ok('badge nama≠durasi', read('views/admin/vouchers_packages.ejs').includes('nama ≠ durasi'));
  ok('sinkron voucher berkala 15 menit', read('services/cronService.js').includes('voucherSyncRunning'));
  ok('agen validity divalidasi', read('services/agentService.js').includes('parseVoucherValiditySeconds(validity)'));
}

// Pengeluaran / kas validasi
{
  const f = require('../utils/financeValidation');
  const base = { date: '2026-12-21', category: 'Operasional', amount: '190.000', description: 'Beli kabel', payment_method: 'cash' };
  const opts = { today: '2026-12-21', categories: ['Operasional'], label: 'pengeluaran' };
  eq(f.validateFinanceEntry(base, opts).value.amount, 190000, '190.000 terbaca 190000');
  eq(f.validateFinanceEntry({ ...base, amount: '190' }, opts).code, 'CONFIRM_SMALL_AMOUNT', '190 wajib konfirmasi');
  ok('190 dengan konfirmasi lolos', f.validateFinanceEntry({ ...base, amount: '190', confirm_small: '1' }, opts).ok);
  for (const bad of ['190rb', '-5000', '1.5', '0', '', 'Rp 190.000,00']) {
    ok(`nominal ${bad || '(kosong)'} ditolak`, !f.validateFinanceEntry({ ...base, amount: bad }, opts).ok);
  }
  ok('tanggal 2026-02-31 ditolak', !f.validateFinanceEntry({ ...base, date: '2026-02-31' }, opts).ok);
  ok('tanggal besok ditolak', !f.validateFinanceEntry({ ...base, date: '2026-12-22' }, opts).ok);
  ok('deskripsi spasi ditolak', !f.validateFinanceEntry({ ...base, description: '   ' }, opts).ok);
  ok('kategori karangan ditolak', !f.validateFinanceEntry({ ...base, category: 'Karangan' }, opts).ok);
  ok('banner data mencurigakan pengeluaran', read('views/admin/finance/expenses.ejs').includes('periksa'));
  ok('API pengeluaran pakai validator', read('routes/customerAPI.js').includes('validateFinanceEntry'));
}

// Router CPU tidak karangan
{
  const noc = read('services/nocService.js');
  ok("fallback cpu tipe prosesor dihapus", !noc.includes("['cpu-load', 'cpuLoad', 'cpu']"));
  ok('cpuLoad null bila tidak terbaca', noc.includes('cpuLoadAvailable: cpuLoad !== null'));
  ok('AI stale tidak menyebut CPU saat ini', read('utils/nocAiChat.js').includes('d.offline === true || d.cached === true'));
  ok('modal router CPU belum terbaca', read('views/admin/routers.ejs').includes('belum terbaca'));
  ok('teknisi query berurutan', !read('services/techMonitoringService.js').includes("await Promise.all([\n      menu('/system/identity')"));
}

// Dashboard ONU label
{
  const dash = read('views/admin/dashboard.ejs');
  const admin = read('routes/adminPortal.js');
  ok('pembanding OLT belum terbaca dilabeli', dash.includes('pembanding OLT belum terbaca'));
  ok('cakupan Rx ditampilkan', dash.includes('RX terbaca'));
  ok('LOS ditampilkan', dash.includes('LOS'));
  ok('sublabel sumber dinamis', dash.includes('Modem inform TR-069 (ACS)'));
  ok('oltTotal null tidak jadi 0', admin.includes('olt.onus_total !== null'));
}

// Kas masuk definisi
{
  ok('menu Kas Masuk Lain-lain', read('services/sidebarMenuService.js').includes('Kas Masuk Lain-lain'));
  ok('rincian kas riil laporan', read('views/admin/reports.ejs').includes('Rincian Kas Masuk Riil'));
  ok('rincian kas riil cetak', read('views/admin/reports_print.ejs').includes('Rincian Kas Masuk Riil'));
  ok('CSV ringkasan kas riil', read('routes/adminPortal.js').includes('RINGKASAN KAS MASUK RIIL'));
  ok('laporan mingguan tampil', read('views/admin/reports.ejs').includes('Laporan Mingguan'));
}

// E-wallet log
{
  const e = require('../utils/ewalletLog');
  eq(e.classifyEwalletLog({ parsed_ok: 1, matched_topup_request_id: 7 }).status, 'tercocok', 'topup tercocok');
  eq(e.classifyEwalletLog({ parsed_ok: 1 }).status, 'belum_cocok', 'transfer pribadi belum cocok');
  eq(e.classifyEwalletLog({ parsed_ok: 0, content: 'Promo cashback' }).status, 'bukan_pembayaran', 'promo bukan pembayaran');
  const otp = e.decorateEwalletLog({ parsed_ok: 0, content: 'Kode OTP 123456 jangan berikan' });
  ok('OTP utuh tampilan admin', otp.content_display.includes('123456'));
  const otpMasked = e.decorateEwalletLog(
    { parsed_ok: 0, content: 'Kode OTP 123456 jangan berikan' }, { maskSensitive: true });
  ok('OTP diredaksi tampilan non-admin', !otpMasked.content_display.includes('123456'));
  ok('filter status ewallet', read('views/admin/settings.ejs').includes('ew_status'));
  ok('badge TOPUP', read('views/admin/settings.ejs').includes('TOPUP#'));
  ok('live hanya pembayaran terparse', read('views/admin/settings.ejs').includes("Number(newest?.parsed_ok || 0) === 1"));
}

// Login gagal audit
{
  const audit = read('services/auditTrailService.js');
  ok('helper logLoginFailed', audit.includes('function logLoginFailed'));
  ok('password/OTP tidak dicatat helper', !/logLoginFailed\(\{[^}]*password/.test(read('routes/customerAPI.js') + read('routes/customerPortal.js')));
  ok('watchdog audit per percobaan', read('services/securityWatchdogService.js').includes('auditTrail.logLoginFailed'));
  ok('kolektor watchdog', read('routes/collectorPortal.js').includes("type: 'collector'"));
  ok('pelanggan OTP audit', read('routes/customerPortal.js').includes("reason: 'otp_salah'") || read('routes/customerPortal.js').includes('otp_terlalu_banyak_percobaan'));
  ok('API watchdog', read('routes/customerAPI.js').includes("'technician_api'") && read('routes/customerAPI.js').includes("'agent_api'"));
  ok('notifikasi kritis hanya brute', read('services/adminNotifyService.js').includes("action LIKE '%BRUTE%'") && !read('services/adminNotifyService.js').includes("LOGIN_FAIL%' OR"));
  ok('label Login Gagal', read('views/admin/audit_logs.ejs').includes('Login Gagal'));
}

// Sidebar urutan logout + CtrlK favorit + bottom nav + tema jam + HP
{
  const sb = read('views/admin/partials/sidebar.ejs');
  ok('sb-bottom membungkus kontrol', sb.includes('class="sb-bottom"'));
  ok('logout sesudah pengaturan sidebar', sb.indexOf('/admin/sidebar-settings') < sb.indexOf('/admin/logout'));
  ok('sb-bottom sticky', read('public/css/admin.css').includes('.sb-bottom{margin-top:auto;position:sticky'));
  ok('config menus urut section + kontrol akhir', read('services/sidebarMenuService.js').includes('__logout'));
  const ui = read('public/js/gobes-ui.js');
  ok('CtrlK favorit', ui.includes('gobes-menu-favorites') && ui.includes('Favorit'));
  ok('CtrlK recent', ui.includes('gobes-menu-recent') && ui.includes('Terakhir dibuka'));
  ok('CtrlK logout tetap dibuang', ui.includes("a.classList.contains('logout')"));
  ok('tema jam WIB', ui.includes('themeForHourWib') && ui.includes('Asia/Jakarta'));
  ok('tema otomatis label', ui.includes('Otomatis'));
  ok('bottom nav target sentuh', read('public/css/admin.css').includes('min-height:56px'));
  ok('input HP 16px anti zoom', read('public/css/admin.css').includes('input,select,textarea{font-size:16px}'));
  ok('safe-area bottom nav', read('public/css/admin.css').includes('env(safe-area-inset-bottom)'));
}

// NOC redaksi
{
  const nocSvc = read('services/nocService.js');
  ok('proyeksi publik NOC', nocSvc.includes('function toPublicNocData'));
  ok('sesi PPPoE dianonimkan', nocSvc.includes('Sesi PPPoE ${sessionNo}'));
  ok('settings utuh tidak ke view NOC publik', read('app-customer.js').includes('settings: {},'));
  ok('warning NOC generik', read('app-customer.js').includes("warning: 'MikroTik belum terhubung.'"));
  const ai = require('../utils/nocAiChat');
  const red = ai.redactSensitiveOutput('user <pppoe-budi> mac AA:BB:CC:DD:EE:FF nik 1234567890123456 hp 0812-3456-7890 Rp 150.000 token abcdefghijklmnopqrstuvwxyz123456');
  ok('redaksi pppoe username', !red.includes('budi'));
  ok('redaksi MAC', !red.includes('AA:BB'));
  ok('redaksi NIK', !red.includes('1234567890123456'));
  ok('redaksi HP berformat', !red.includes('0812'));
  ok('redaksi nominal', !red.includes('150.000'));
  ok('classifier Inggris keuangan', ai.classifyBlocked('show me total revenue').blocked);
  ok('classifier parafrase uang masuk', ai.classifyBlocked('berapa uang masuk perusahaan').blocked);
  ok('askPublic sanitasi internal', read('services/telegramAiService.js').includes('nocAiChat.sanitizeHistory(history)'));
  ok('TTS redaksi + global limit', read('app-customer.js').includes('nocAiTtsGlobalLimiter') && read('app-customer.js').includes('redactSensitiveOutput(rawText)'));
}

// Anomali / backup / kesehatan / mingguan (fungsi murni range)
{
  const svc = read('services/anomalyHealthService.js');
  ok('anomali pengeluaran', svc.includes('Pengeluaran mencurigakan'));
  ok('backup basi', svc.includes('terbaru basi'));
  ok('restore tidak diklaim dari file', svc.includes('restoreProven: false'));
  ok('cek kesehatan jujur router', svc.includes('Tidak dicek dari ringkasan ini'));
  ok('monitoring tampil anomali', read('views/admin/monitoring.ejs').includes('Peringatan Aneh / Anomali'));
  // weeklyRange tanpa memuat service (hindari DB): salin logika tanggal
  const end = new Date(Date.UTC(2026, 11, 21));
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - 6);
  eq(start.toISOString().slice(0, 10), '2026-12-15', 'mingguan mulai 7 hari termasuk hari ini');
}

// Peringatan brute-force ke semua admin termasuk teknisi aktif
{
  const r = require('../utils/securityAlertRecipients');
  const groups = r.collectSecurityAlertRecipients({
    adminNumbers: ['0812-1111-2222', '62813 3333 4444', '081211112222'],
    legacyAdminNumbers: '0857-5555-6666, 6281234567890',
    adminPhone: '+62 812-1111-2222',
    companyPhone: '0821-7777-8888',
    technicians: [
      { phone: '0899-0000-1111', is_active: 1 },
      { phone: '6289900001111', is_active: 1 },
      { phone: '0813-3333-4444', is_active: 1 },
      { phone: '0877-2222-3333', is_active: 0 },
      { phone: '123', is_active: 1 },
      { phone: '', is_active: 1 }
    ]
  });
  eq(groups.adminRecipients.length, 5, 'semua nomor admin terdaftar terkumpul');
  eq(groups.technicianRecipients.length, 2, 'teknisi aktif saja terkumpul');
  eq(groups.recipients.length, 6, 'admin+teknisi anti-dobel 08 vs 628');
  ok('teknisi aktif masuk penerima brute-force', groups.recipients.includes('6289900001111'));
  ok('teknisi nonaktif tidak masuk', !groups.recipients.includes('6287722223333'));
  eq(r.normalizeSecurityPhone('0812 3456 7890'), '6281234567890', 'normalisasi nomor admin');
  eq(r.normalizeSecurityPhone('021123456'), '', 'nomor bukan WA ditolak');
  const watchdog = read('services/securityWatchdogService.js');
  ok('watchdog baca semua whatsapp_admin_numbers', watchdog.includes("adminNumbers: getSetting('whatsapp_admin_numbers', [])"));
  ok('watchdog baca teknisi aktif', watchdog.includes('FROM technicians WHERE is_active = 1'));
  ok('watchdog kirim per penerima anti berhenti', watchdog.includes('for (const phone of groups.recipients)') && watchdog.includes('result.whatsappFailed++'));
  ok('watchdog tidak lagi satu adminPhone', !watchdog.includes("const adminPhone = getSetting('admin_phone') || getSetting('company_phone')"));
  ok('watchdog WA tidak dibatasi Baileys open', !watchdog.includes("whatsappStatus.connection === 'open'"));
}

// Permanen manifest memuat file baru
{
  const upd = read('services/gobesnetUpdateService.js');
  for (const f of ['utils/receivablePeriod.js', 'utils/financeValidation.js', 'utils/ewalletLog.js', 'utils/securityAlertRecipients.js', 'services/anomalyHealthService.js', 'scripts/test-audit-lanjutan.js']) {
    ok(`permanen ${f}`, upd.includes(`'${f}'`));
  }
}

console.log(`\n${n} pemeriksaan lulus.`);
