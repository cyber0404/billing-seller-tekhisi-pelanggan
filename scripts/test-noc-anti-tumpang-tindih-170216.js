// Audit 170216: NOC 1366x543 satu layar tanpa scroll/tumpang tindih.
// Anggaran: 543 = padding10+gap15+header32+KPI46+main420+ticker20.
const fs = require('fs'); const path = require('path');
const view = fs.readFileSync(path.join(__dirname, '..', 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
ok(10 + 15 + 32 + 46 + 420 + 20 === 543, 'anggaran tinggi 543 pas');
ok(view.includes('AUDIT 170216 (1366x543): ANTI TUMPANG TINDIH'), 'blok audit ada');
ok(view.includes('grid-template-rows: 32px 46px minmax(0, 1fr) 20px;'), 'container grid tetap');
ok(view.includes('grid-template-columns: 245px minmax(0, 1fr) 300px;'), 'main 3 kolom');
ok(view.includes('grid-template-rows: 74px 132px minmax(0, 1fr);'), 'tengah grafik/speedo/Ringkasan');
ok(view.includes('grid-template-rows: repeat(2, minmax(0, 1fr));'), 'hardware 2 panel sama');
ok(view.includes('grid-template-rows: auto auto auto minmax(0, 1fr);'), 'kanan PON+ringkasan sisa');
ok(view.includes('-webkit-line-clamp: 2;'), 'nilai ringkasan maks 2 baris');
ok(view.includes('.noc-ticker-bar {\n        height: 20px;'), 'ticker 20px');
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','Pengguna Voucher Terhubung','Stok Voucher','RX Terlemah','Modem Terputus Terlama','Tiket Terbuka','Cadangan Terakhir','Akun PPPoE (pelanggan+AP)','Blokir Serangan Login','Kesehatan PON / OLT','5 Bandwidth PPPoE Terbanyak Hari Ini','5 PPPoE Sering Terputus Hari Ini','Speedometer','Grafik Trafik Langsung','Ringkasan Hari Ini']) {
  ok(view.includes(label), 'isi tetap: ' + label);
}
console.log(`test-noc-anti-tumpang-tindih-170216: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
