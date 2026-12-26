'use strict';
/* Portal pelanggan HP rapi 26 Des 2026 (screenshot Imam 23.09):
   navbar dua baris seimbang, alert tidak ditimpa tombol tutup,
   grid aksi sama lebar, nav bawah lima item sama lebar tidak
   keluar tepi 360px. Hanya tampilan: ACS/payment tidak disentuh.
   Bukti viewport 360/390 di fixture lokal (screenshot + ukur
   overflow 0) dicatat di laporan rilis. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };

const dash = read('views/dashboard.ejs');
const nav = read('views/partials/customer_bottom_nav.ejs');

/* Nav bawah: akar label besar = font:inherit menimpa font-size. */
ok(!/\.nav-item \{[^}]*font: inherit;/.test(nav),
  'nav bawah tidak ada font:inherit penimpa ukuran label');
ok(nav.includes('flex: 1 1 0;') && nav.includes('min-width: 0;'),
  'nav bawah lima item sama lebar basis 0');
ok(nav.includes('.customer-bottom-nav .nav-item span') &&
   nav.includes('text-overflow: ellipsis;'),
  'label nav bawah tidak keluar tepi');
ok(nav.includes('.customer-bottom-nav .nav-item.active::after { display: none; }'),
  'titik aktif nav tidak menimpa label Beranda');

/* Navbar HP: grid eksplisit mengalahkan .d-flex Bootstrap. */
ok(dash.includes('display:grid!important;grid-template-columns:minmax(0,1fr) auto;'),
  'navbar HP grid dua baris');
ok(dash.includes('.navbar .gobes-role-theme-btn{\n        grid-column:2;grid-row:1;'),
  'tombol tema baris 1 kanan, bukan baris ketiga');
ok(dash.includes('.navbar-actions form[action="/customer/reconnect"]{flex:1 1 auto;'),
  'Sambung Ulang melebar mengisi baris 2');

/* Alert + kartu + grid aksi + tagihan. */
ok(dash.includes('#notif-alert{padding-right:52px}'),
  'alert ruang kanan tombol tutup, teks tidak tertimpa X');
ok(dash.includes('.action-item:nth-child(4){grid-column:2/span 2}') &&
   dash.includes('.action-item:nth-child(5){grid-column:4/span 2}'),
  'grid aksi 3+2 sama lebar di tengah');
ok(dash.includes('#deviceSyncPanel{width:100%}') &&
   dash.includes('#btnDeviceRefresh{width:100%;min-height:48px;'),
  'Poll ONU selebar kartu');
ok(dash.includes('.mobile-invoice-card .d-flex.gap-2.flex-wrap{') &&
   dash.includes('grid-template-columns:repeat(3,1fr)'),
  'tombol Struk/Faktur/PDF tiga sama lebar');
ok(dash.includes('.bill-hero-card .badge{') &&
   dash.includes('white-space:normal;text-align:left;'),
  'badge belum bayar membungkus, tidak terpotong tepi');

/* Batas lingkup: blok HP hanya di media query, fungsi utuh. */
const hpBlock = dash.slice(dash.indexOf('Portal HP rapi (26 Des 2026'));
ok(hpBlock.includes('@media (max-width:767px){'),
  'rapi HP hanya layar <=767px, desktop tidak berubah');
ok(dash.includes('data-dash-action="pay"') &&
   dash.includes('id="btnDeviceRefresh"') &&
   dash.includes("include('partials/customer_bottom_nav'"),
  'tombol bayar/Poll ONU/nav bawah tetap ada, fungsi tidak dihapus');

console.log(n + ' pemeriksaan lulus');
