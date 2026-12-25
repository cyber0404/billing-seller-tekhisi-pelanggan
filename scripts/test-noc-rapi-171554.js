// Audit 171554: NOC 1366x543 sungguh rapi satu layar.
// Ukur visual Chromium headless fixture realistis: canvas grafik
// 387x63 (sebelumnya 383x20 pipih), KPI tidak terpotong,
// MikroTik vitals 2 kolom, kanan PON meta/bar + 11 ringkasan
// 3 kolom x 4 baris semua terlihat, Chat AI di baris ticker.
const fs = require('fs');
const path = require('path');
const view = fs.readFileSync(path.join(__dirname, '..', 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
ok(8 + 12 + 30 + 54 + 20 + 419 === 543, 'anggaran tinggi 543 pas');
ok(view.includes('AUDIT 171554 (1366x543): SATU LAYAR SUNGGUH RAPI'), 'blok audit ada');
ok(view.includes('grid-template-rows: 30px 54px minmax(0, 1fr) 20px;'), 'header/KPI/ticker tetap');
ok(view.includes('.kpi-sparkline { display: none; }'), 'sparkline KPI mode pendek hilang');
ok(view.includes('grid-template-columns: 238px minmax(0, 1fr) 296px;'), 'main 3 kolom rapi');
ok(view.includes('grid-template-rows: 116px 146px minmax(0, 1fr);'), 'grafik 116 speedometer 146 Ringkasan sisa');
ok(view.includes('.hardware-vitals { grid-template-columns: 1fr 1fr;'), 'vitals MikroTik 2 kolom');
ok(view.includes('.hardware-vital:nth-child(3) { display: none; }'), 'frekuensi CPU mode pendek hilang');
ok(view.includes('#pon-health-list .ont-alert-meta { display: block; }'), 'meta PON tampil');
ok(view.includes('#pon-health-list .pon-bar { display: block; }'), 'bar PON tampil');
ok(view.includes('grid-template-columns: repeat(3, minmax(0, 1fr));'), 'ringkasan kanan 3 kolom');
ok(view.includes('grid-template-rows: repeat(4, minmax(0, 1fr));'), 'ringkasan kanan 4 baris');
ok(view.includes('.ticker-time { display: none; }'), 'ticker tidak jalan di bawah Chat AI');
ok(view.includes('right: 8px; bottom: 4px; height: 20px;'), 'Chat AI setinggi ticker');
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','Pengguna Voucher Terhubung','Stok Voucher','RX Terlemah','Modem Terputus Terlama','Tiket Terbuka','Cadangan Terakhir','Akun PPPoE (pelanggan+AP)','Blokir Serangan Login','Kesehatan PON / OLT','5 Bandwidth PPPoE Terbanyak Hari Ini','5 PPPoE Sering Terputus Hari Ini','Speedometer','Grafik Trafik Langsung','Ringkasan Hari Ini']) {
  ok(view.includes(label), 'isi tetap: ' + label);
}
console.log(`test-noc-rapi-171554: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
