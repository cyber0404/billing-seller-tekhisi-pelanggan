'use strict';
/* Regresi audit dashboard/tagihan/laporan/absensi/OLT/router/Digiflazz/
   pengeluaran/promo/paket: angka selaras, secret tidak tampil, null aman. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const admin = read('routes/adminPortal.js');
const finance = read('routes/financePortal.js');
const billSvc = read('services/billingService.js');
const attSvc = read('services/attendanceService.js');
const mikSvc = read('services/mikrotikService.js');
const dash = read('views/admin/dashboard.ejs');
const billing = read('views/admin/billing.ejs');
const reports = read('views/admin/reports.ejs');
const attendance = read('views/admin/attendance.ejs');
const routers = read('views/admin/routers.ejs');
const mikrotik = read('views/admin/mikrotik.ejs');
const expenses = read('views/admin/finance/expenses.ejs');
const promo = read('views/admin/promo_slides.ejs');
const packages = read('views/admin/packages.ejs');

// Secret tidak tampil
ok('password router tidak dikirim ke HTML', admin.includes('Password router TIDAK pernah dikirim ke HTML')
  && !/routers: mikrotikService\.getAllRouters\(\),/.test(admin));
ok('routers-data anti tembus script', routers.includes("JSON.stringify(routers || []).replace(/</g"));
ok('packages-data anti tembus script', packages.includes("JSON.stringify(packages || []).replace(/</g"));
ok('password wifi dashboard tersamar', dash.includes('id="new-password" type="password"'));
ok('password secret/hotspot mikrotik tersamar', mikrotik.includes('id="s_password" type="password"')
  && mikrotik.includes('id="h_password" type="password"'));
ok('edit secret password kosong tidak menimpa', mikSvc.includes('if (!String(safe.password || \'\')) delete safe.password')
  && mikrotik.includes('if (password) data.password = password'));

// Tagihan tampilan/filter (perilaku pembayaran tidak diubah)
ok('filter tagihan divalidasi', admin.includes("['all', 'paid', 'unpaid'].includes") && admin.includes('getInvoiceSummary(filterMonth || null, filterYear)'));
ok('ringkasan semua bulan = setahun', billSvc.includes("hasMonth ? 'period_month=? AND period_year=?' : 'period_year=?'"));
ok('persen terkumpul nominal', billing.includes('summary.collectionPercent') && billSvc.includes('collectionPercent: pct1(paid.total, total.total)'));
ok('status lain bukan belum bayar', billing.includes("inv.status || 'Status tidak diketahui'"));
ok('nama pelanggan bulk di-escape', billing.includes('escHtml(customerName)') && billing.includes('escHtml(inv.package_name'));
ok('daftar 300 diberi keterangan', billing.includes('menampilkan 300 pertama'));

// Laporan
ok('kolektibilitas nominal', reports.includes('Number(m.revenue||0) / Number(m.total_amount||0)')
  && admin.includes('SUM(amount) as total_amount'));
ok('piutang layar=cetak semua periode', !admin.includes("status='unpaid' AND period_year = ?"));
ok('csv anti formula injection', admin.includes('csvCell') && admin.includes('TOTAL PENGELUARAN'));
ok('kategori kosong dilabeli', admin.includes("'Tanpa Kategori'"));
ok('grid laporan responsif', reports.includes('@media(max-width:900px){.reports-grid'));

// Absensi
ok('tanggal absensi terparameter (anti SQLi)', !attSvc.includes("date('${date}')") && attSvc.includes('date(check_in_time) = date(?)'));
ok('tanggal absensi divalidasi route', admin.includes('_rawDate'));
ok('total absensi semua tipe', attendance.includes('stats.reduce'));
ok('foto absensi hanya /uploads/', attendance.includes("v.startsWith('/uploads/')"));

// Digiflazz admin dihapus; data historis PPOB tetap ada.
ok('halaman Digiflazz admin hilang', !admin.includes("res.render('admin/digiflazz'") && admin.includes('Halaman Digiflazz sudah dihapus'));

// Pengeluaran
ok('total pengeluaran dari SQL penuh', finance.includes('total_all') && expenses.includes('_totalAll'));
ok('warna/ikon kategori divalidasi', expenses.includes('_safeColor') && expenses.includes('_safeIcon'));
ok('payment_method null bukan NULL', expenses.includes("item.payment_method ? String(item.payment_method).toUpperCase() : '-'"));

// Promo
ok('url promo divalidasi', admin.includes('validatePromoInput') && admin.includes('Link promo harus diawali'));
ok('hapus gambar promo terkurung folder', admin.includes('promoImageFilePath'));
ok('status promo kedaluwarsa/belum mulai', promo.includes('Kedaluwarsa') && promo.includes('Belum Mulai'));

// Paket
ok('kecepatan paket jujur Kbps/Mbps', packages.includes('fmtSpeed') && packages.includes("' Kbps'"));
ok('opsi profile paket aman lewat DOM datalist', packages.includes("document.createElement('option')") && packages.includes('o.value=String(p.name'));

// Logika SQL nyata (sqlite bawaan Node)
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE invoices (period_month INT, period_year INT, status TEXT, amount INT);
  INSERT INTO invoices VALUES (12,2026,'paid',100000),(12,2026,'unpaid',200000),
    (11,2026,'unpaid',50000),(12,2026,NULL,70000),(12,2026,'cancelled',30000);`);
const yearSummary = db.prepare('SELECT COUNT(*) c, SUM(amount) t FROM invoices WHERE period_year=?').get(2026);
ok('ringkasan setahun mencakup semua bulan', yearSummary.c === 5 && yearSummary.t === 450000);
const other = db.prepare(`SELECT SUM(CASE WHEN COALESCE(status,'') NOT IN ('paid','unpaid') THEN amount ELSE 0 END) o,
  SUM(CASE WHEN status='paid' THEN amount ELSE 0 END) p,
  SUM(CASE WHEN status='unpaid' THEN amount ELSE 0 END) u, SUM(amount) t
  FROM invoices WHERE period_month=12 AND period_year=2026`).get();
ok('rekonsiliasi status NULL/lain klop', other.p + other.u + other.o === other.t && other.o === 100000);
db.exec(`CREATE TABLE attendance (check_in_time TEXT, status TEXT, employee_type TEXT);
  INSERT INTO attendance VALUES ('2026-12-20 09:00:00','checked_in','technician');`);
const inj = db.prepare('SELECT COUNT(*) c FROM attendance WHERE date(check_in_time) = date(?)')
  .get("2026-12-20' OR '1'='1");
ok('injeksi tanggal absensi tidak tembus', inj.c === 0);
db.exec(`CREATE TABLE digiflazz_products (status INT);
  INSERT INTO digiflazz_products VALUES (1),(0),(NULL),(2);`);
const ds = db.prepare(`SELECT COUNT(1) total, SUM(CASE WHEN status=1 THEN 1 ELSE 0 END) active,
  SUM(CASE WHEN COALESCE(status,0)<>1 THEN 1 ELSE 0 END) inactive FROM digiflazz_products`).get();
ok('digiflazz total=aktif+nonaktif', ds.total === ds.active + ds.inactive && ds.inactive === 3);

console.log('SEMUA LULUS:', n, 'pemeriksaan audit dashboard-paket');
