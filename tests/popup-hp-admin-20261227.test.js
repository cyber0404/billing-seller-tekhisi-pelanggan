'use strict';
/* Popup notifikasi web admin HP 27 Des 2026 (screenshot Imam
   11.44): tiga popup besar menutup separuh layar HP. HP kini
   maks 2 popup ringkas + tombol tutup + hilang lebih cepat;
   desktop tidak diubah. Pembayaran tidak disentuh.
   Bukti viewport fixture headless: 360/390px 2 toast tinggi
   147px, celah ke nav bawah 9px, overflowX 0; 1366px tetap
   3 toast desktop. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const wn = read('public/js/web-notifications.js');
const sb = read('public/js/soundbox.js');
const css = read('public/css/admin.css');

ok(wn.includes('@media (max-width:767px)') &&
   wn.includes("'#gobesNotifToasts{left:10px;right:10px;width:auto;gap:6px;'"),
  'HP popup selebar layar minus tepi, ringkas');
ok(wn.includes('bottom:calc(76px + env(safe-area-inset-bottom))'),
  'HP popup di atas nav bawah, tidak menimpanya');
ok(wn.includes('-webkit-line-clamp:2'),
  'isi popup HP maks dua baris');
ok(wn.includes('gobes-notif-close') && wn.includes('Tutup notifikasi'),
  'popup HP ada tombol tutup');
ok(wn.includes("window.matchMedia('(max-width:767px)').matches") &&
   wn.includes('mobile ? 2 : 3'),
  'HP maks 2 popup, desktop tetap 3');
ok(wn.includes('mobile ? (kritis ? 15000 : 8000) : (kritis ? 30000 : 12000)'),
  'HP popup hilang lebih cepat, desktop tetap');
ok(wn.includes("'width:min(92vw,360px);pointer-events:none}'"),
  'ukuran popup desktop tidak diubah');

ok(sb.includes('gobesSoundboxMobileStyle') &&
   sb.includes('#soundboxToastContainer{left:10px!important;right:10px!important;'),
  'toast soundbox HP ringkas di atas nav bawah');
ok(sb.includes("window.matchMedia('(max-width:767px)').matches ? 2 : 3"),
  'toast soundbox HP maks 2, desktop tetap 3');

ok(css.includes('@media(max-width:480px)') &&
   css.includes('.bn-item{font-size:9px;letter-spacing:0;'),
  'label nav bawah HP kecil satu baris tidak terpotong');

console.log(n + ' pemeriksaan lulus');
