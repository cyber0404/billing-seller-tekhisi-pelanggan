'use strict';
/* Tes anti blank putih saat refresh (laporan Imam 2026-12-20 malam):
   - tiap view ber-<head> punya background kritis inline + color-scheme SEBELUM
     stylesheet eksternal pertama, jadi canvas langsung gelap (print: terang)
   - halaman admin: tema dibaca dari localStorage di head (data-theme/dock)
   - admin.css berversi langsung di head; sidebar tidak mengganti href CSS
     sesudah tampil (akar blank putih lama)
   - admin.css tanpa @import font; font Inter non-blocking dari head
   - aset berversi (?v=) di-cache immutable oleh server */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; };

const PRINT = new Set([
  'views/admin/print_invoice.ejs', 'views/admin/print_payslip.ejs',
  'views/admin/print_vouchers.ejs', 'views/admin/reports_print.ejs',
  'views/agent/print_thermal_invoice.ejs', 'views/agent/print_thermal_voucher.ejs',
  'views/collector/print_thermal.ejs'
]);
const views = [];
(function walk(dir) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir + '/' + e.name;
    if (e.isDirectory()) walk(rel);
    else if (e.name.endsWith('.ejs')) views.push(rel);
  }
})('views');

let headViews = 0, adminTheme = 0, versionedCss = 0;
for (const rel of views) {
  const s = read(rel);
  if (!/(^|\n)<head[\s>]/.test(s)) continue;
  headViews++;
  const crit = s.indexOf('id="gobes-critical-bg"');
  ok(rel + ' punya background kritis inline', crit > 0);
  ok(rel + ' punya meta color-scheme', s.includes('<meta name="color-scheme"'));
  const firstCss = s.search(/<link[^>]+rel="stylesheet"/);
  ok(rel + ' background kritis sebelum stylesheet eksternal',
    firstCss === -1 || crit < firstCss);
  const m = s.match(/<style id="gobes-critical-bg">html\{background:(#[0-9a-fA-F]{6})/);
  ok(rel + ' background kritis html terdefinisi', !!m);
  if (PRINT.has(rel)) {
    ok(rel + ' print tetap terang + color-scheme light',
      s.includes('content="light"') && parseInt(m[1].slice(1, 3), 16) > 0xd0);
  } else if (rel === 'views/otp.ejs') {
    ok(rel + ' latar navy OTP selaras portal', m[1].toLowerCase() === '#0f172a');
  } else {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(m[1].slice(i, i + 2), 16));
    ok(rel + ' canvas awal gelap bukan putih', r < 0x60 && g < 0x70 && b < 0x90);
  }
  if (s.includes("localStorage.getItem('app-theme')") && crit < s.indexOf("localStorage.getItem('app-theme')")) {
    adminTheme++;
    ok(rel + ' tema admin dibaca di head sebelum CSS',
      firstCss === -1 || s.indexOf("localStorage.getItem('app-theme')") < firstCss);
    ok(rel + ' font Inter non-blocking',
      s.includes('family=Inter') && s.includes('media="print"'));
  }
  if (s.includes('/css/admin.css')) {
    versionedCss++;
    ok(rel + ' admin.css berversi langsung di head',
      s.includes('/css/admin.css<%=') && s.includes('assetVersion'));
    ok(rel + ' tidak ada admin.css tanpa versi', !s.includes('href="/css/admin.css"'));
  }
}
ok('83 view ber-head tersapu', headViews === 83);
ok('halaman tema admin >= 45', adminTheme >= 45);
ok('admin.css berversi di >= 46 halaman', versionedCss >= 46);

const sidebar = read('views/admin/partials/sidebar.ejs');
ok('sidebar tidak mengganti href stylesheet sesudah tampil',
  !/querySelectorAll\('link\[rel="stylesheet"\]/.test(sidebar) &&
  !/\.href\s*=\s*'\/css\/admin\.css/.test(sidebar));

const css = read('public/css/admin.css');
ok('admin.css tanpa @import font yang menahan tampil', !/^@import/m.test(css));
ok('admin.css html gelap + color-scheme sejak awal',
  css.includes('html{background:#1c2739;color-scheme:dark}'));
ok('admin.css tema terang tetap krem',
  css.includes('html[data-theme="light"]{background:#f4f1e8;color-scheme:light}'));

const portal = read('views/login.ejs');
ok('portal pelanggan tema dibaca sebelum CSS',
  portal.indexOf('gobesnet_portal_theme') < portal.search(/<link[^>]+rel="stylesheet"/));

const app = read('app-customer.js');
ok('aset berversi di-cache immutable',
  app.includes('max-age=31536000, immutable') && app.includes('[?&]v='));

console.log('no-white-flash: ' + n + ' pemeriksaan lulus (' + headViews +
  ' view, ' + adminTheme + ' tema admin, ' + versionedCss + ' admin.css berversi)');
