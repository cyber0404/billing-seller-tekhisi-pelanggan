// Audit 164750: NOC satu layar tanpa scroll (ukur Chromium headless
// 1366x543/768, 1920x1080). Tes statis menjaga aturan ukur nyata.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const view = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; } else { fail++; console.log('FAIL', name); } };

ok(view.includes('AUDIT 164750 (1366x543) UKUR NYATA'), 'blok audit 164750 ada');
// Kiri: hardware muat (Voltase tidak terpotong)
ok(view.includes('.hardware-gauge-wrap { width: 22px; height: 22px; }'), 'gauge pendek 22px');
ok(view.includes('.hardware-vitals { grid-template-columns: repeat(3, minmax(0, 1fr)); }'), 'vital hardware 3 kolom');
ok(view.includes('.hardware-head-badges .badge-pill:last-child { display: none; }'), 'badge uptime pendek disembunyikan');
ok(view.includes('.hardware-name { display: none; }'), 'nama dobel pendek disembunyikan');
// Kanan: PON sebaris + ringkasan meregang
ok(view.includes('PON ${escapeHtml(String(r.ponPort))} ${escapeHtml(capText)}'), 'label PON ringkas');
ok(view.includes('grid-template-rows: repeat(6, minmax(0, 1fr));'), 'ringkasan 6 baris meregang');
ok(view.includes('#pon-health-list .pon-row { grid-template-columns: minmax(0, 1fr);'), 'badge PON bawah label layar tinggi');
// Tengah: Ringkasan Hari Ini meregang, catatan tidak memotong baris 5
ok(view.includes('.top-panels-grid {\n        grid-template-rows: minmax(0, 1fr);'), 'panel Ringkasan meregang');
ok(view.includes('.interfaces-box > div:last-child { display: none; }'), 'catatan Ringkasan tidak memotong');
// Chat AI setinggi ticker mode pendek
ok(view.includes('right: 8px; bottom: 5px; height: 20px;'), 'Chat AI setinggi ticker');
// Layar tinggi: tengah menyusut mengikuti tinggi
ok(view.includes('@media (min-height: 621px) and (min-width: 981px)'), 'blok layar tinggi ada');
ok(view.includes('.chart-box { flex: 1 1 0; min-height: 0; }'), 'grafik menyusut');
ok(view.includes('.interfaces-box { flex: 1 1 0; min-height: 0; }'), 'Ringkasan menyusut');
// Isi wajib tetap
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','User Voucher Online','Stok Voucher','RX Terlemah','ONT Offline Terlama','Tiket Terbuka','Backup Terakhir','Secret PPPoE','Brute Force Block','Kesehatan PON / OLT','5 Bandwidth PPPoE Terbanyak Hari Ini','5 PPPoE Sering Terputus Hari Ini']) {
  ok(view.includes(label), 'isi tetap: ' + label);
}
ok(!view.includes('RX TERBURUK'), 'RX Terburuk tetap hilang');
console.log(`test-noc-satu-layar-164750: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
