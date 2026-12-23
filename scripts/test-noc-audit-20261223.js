// Audit 20261223: NOC 1366x543 + full screen 1920x1080 + 1366x768.
// Fixture Chromium data realistis: clipped [] di 543 & 1080,
// KPI suhu satu baris, speedometer utuh, PON meta utuh,
// ringkasan 11 utuh, Chat AI tidak menimpa ticker,
// ikon Layar Penuh sinkron fullscreenchange (Esc).
const fs = require('fs');
const path = require('path');
const view = fs.readFileSync(path.join(__dirname, '..', 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };
ok(view.includes('AUDIT 20261223 NOC 1366x543 + FULL SCREEN'), 'blok audit ada');
ok(view.includes('.center-section { grid-template-rows: 104px 158px minmax(0, 1fr); }'), 'grafik 104 speedometer 158');
ok(view.includes('#kpi-temp-val, #kpi-volt-val { font-size: 11px !important;'), 'KPI suhu satu baris');
ok(view.includes('@media (min-height: 900px) and (min-width: 981px)'), 'full screen layar tinggi');
ok(view.includes('@media (min-height: 621px) and (max-height: 899px) and (min-width: 981px)'), 'layar menengah 768');
ok(view.includes("document.addEventListener('fullscreenchange', syncFullscreenButton)"), 'fullscreen sinkron Esc');
ok(view.includes("text.textContent = active ? 'Keluar Layar Penuh' : 'Layar Penuh'"), 'label layar penuh konsisten');
for (const label of ['Pelanggan Tagihan Aktif','Terisolir','AP Voucher','User Voucher Online','Stok Voucher','RX Terlemah','ONT Offline Terlama','Tiket Terbuka','Backup Terakhir','Akun PPPoE (pelanggan+AP)','Brute Force Block','Kesehatan PON / OLT','5 Bandwidth PPPoE Terbanyak Hari Ini','5 PPPoE Sering Terputus Hari Ini','Speedometer MikroTik','Chat AI']) {
  ok(view.includes(label), 'isi tetap: ' + label);
}
console.log(`test-noc-audit-20261223: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
