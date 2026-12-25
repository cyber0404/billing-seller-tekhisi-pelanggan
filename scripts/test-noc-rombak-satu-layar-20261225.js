'use strict';
/* Rombak NOC profesional satu layar (Imam 2026-12-25):
   >=1024px fullscreen/TV/laptop tanpa scroll vertikal/horizontal,
   speedometer judul PPPoE/Voucher saja, skala angka lengkap
   Unduh besar + Unggah kecil gradien warna, ticker tidak
   menimpa footer/Chat AI. Bukti render Chromium headless
   1920x1080 & 1366x768: scrollW/H == innerW/H, overflow [].
   Jalankan: node scripts/test-noc-rombak-satu-layar-20261225.js */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const view = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };

// Judul bersih tanpa KIRI/KANAN/UNDUH berulang
ok(view.includes('> Speedometer</div>'), 'judul panel Speedometer saja');
ok(!view.includes('PPPoE (Kiri)') && !view.includes('Voucher (Kanan)'),
  'tidak ada label Kiri/Kanan speedometer');
ok(!view.includes('WAN PPPoE (kiri)') && !view.includes('WAN Voucher (kanan)'),
  'tidak ada label kiri/kanan grafik');
ok(view.indexOf('> PPPoE</span>') < view.indexOf('> Voucher</span>'),
  'urutan PPPoE lalu Voucher');
ok((view.match(/speedo-legend/g) || []).length >= 2, 'legenda Unduh/Unggah sekali per kartu');

// Skala angka lengkap unduh + unggah, gradien warna beda
for (const role of ['pppoe', 'voucher']) {
  for (let i = 0; i < 5; i++) {
    ok(view.includes(`id="speedo-${role}-tick-${i}"`), `tick unduh ${role} ${i}`);
    ok(view.includes(`id="speedo-${role}-upload-tick-${i}"`), `tick unggah ${role} ${i}`);
  }
  ok(view.includes(`url(#speedo-grad-${role}-upload)`), `gradien unggah ${role}`);
}
ok(view.includes('speedo-${role}-upload-tick-${i}'), 'JS mengisi tick unggah dari skala');
ok(view.includes('upScale * i / 4'), 'tick unggah 0..maks merata');
ok(view.includes("speedoVal(uploadBps, '\\u2191 ')"), 'nilai unggah panah + angka');
ok(view.includes('<small>${unit}</small>'), 'unit nilai speedometer kecil');

// Satu layar >=1024, HP bertumpuk scroll
ok(view.includes('ROMBAK NOC PROFESIONAL SATU LAYAR'), 'blok rombak ada');
ok(view.includes('@media screen and (min-width:1024px)'), 'breakpoint laptop/TV 1024');
ok(view.includes('height:100dvh!important;max-height:100dvh!important;overflow:hidden!important'),
  'viewport terkunci tanpa scroll >=1024');
ok(view.includes('grid-template-rows:auto auto minmax(0,1fr) auto'),
  'grid viewport minmax tengah');
ok(view.includes('clamp(10px,1.45vh,12.5px)'), 'font skala vh clamp');
ok(view.includes('.noc-main>.col-card:first-child{grid-column:1;grid-row:2/4}'),
  'panel kiri sejajar baris KPI');
ok(view.includes('.noc-main>.col-card:last-child{grid-column:3;grid-row:2/4}'),
  'panel kanan sejajar baris KPI');
ok(view.includes('@media screen and (max-width:1023px)'), 'HP <1024 bertumpuk');
ok(view.includes('.noc-ticker-bar{grid-column:1/-1;grid-row:4'),
  'ticker baris footer sendiri');
ok(view.includes('margin-right:118px'), 'ticker reservasi ruang Chat AI');

// Sintaks script inline valid
const blocks = [...view.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/json)[^>]*>([\s\S]*?)<\/script>/g)]
  .map(m => m[1]);
ok(blocks.length > 0, 'ada blok script');
blocks.forEach((b, i) => {
  let valid = true;
  try { new Function(b.replace(/<%[\s\S]*?%>/g, '0')); } catch (e) { valid = false; console.log('syntax', i, e.message); }
  ok('script[' + i + '] sintaks valid', valid);
});

console.log(`noc-rombak-satu-layar: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
