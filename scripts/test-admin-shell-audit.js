'use strict';
/* Audit shell semua menu admin 2026-12-21: render/compile, tema, overflow,
   label, footer, favicon, anti blank putih, tanpa bau AliJaya/GenieACS Pro.
   Atribusi lisensi LICENSE/NOTICE wajib tetap. Pembayaran/QRIS tidak disentuh. */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; };

function walk(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walk(dir + '/' + e.name) : [dir + '/' + e.name]);
}
const adminViews = walk('views/admin').filter(f => f.endsWith('.ejs'));
ok('57 view admin + partial', adminViews.length === 57);

for (const rel of adminViews) {
  const s = read(rel);
  ok(rel + ' tanpa AliJaya', !/alijaya|ali[ _-]?jaya/i.test(s));
  ok(rel + ' tanpa GenieACS Pro', !s.includes('GenieACS Pro'));
  if (rel.includes('partials')) continue;
  ok(rel + ' favicon logo GN', s.includes('/favicon.ico?v=gn20261220') && s.includes('/img/logo-gn.png?v=gn20261220'));
  ok(rel + ' apple-touch-icon', s.includes('apple-touch-icon'));
  ok(rel + ' background kritis anti blank putih', s.includes('id="gobes-critical-bg"'));
  ok(rel + ' viewport', s.includes('name="viewport"'));
  ok(rel + ' tutup body/html', s.includes('</body>') && s.includes('</html>'));
  if (s.includes('partials/sidebar')) {
    ok(rel + ' shell mw/topbar/page', s.includes('class="mw"') && s.includes('class="topbar"') && s.includes('class="page"'));
    ok(rel + ' admin.css berversi', /\/css\/admin\.css<%/.test(s));
  }
}
/* Footer sidebar (semua halaman shell) + footer ACS */
const sb = read('views/admin/partials/sidebar.ejs');
ok('footer sidebar GobesNet Created by Cyber 004', sb.includes('sb-footer') && sb.includes('Created by Cyber 004'));
ok('footer ACS Modem', read('views/admin/acs.ejs').includes('- ACS Modem') && read('views/admin/acs_device.ejs').includes('- ACS Modem'));

/* Highlight menu aktif sesuai menu sendiri */
for (const [file, page] of [['routers', 'routers'], ['vouchers', 'vouchers'],
  ['vouchers_orders', 'voucher_orders'], ['whatsapp_templates', 'whatsapp_templates']]) {
  ok(file + ' activePage ' + page, read('views/admin/' + file + '.ejs').includes("activePage: '" + page + "'"));
}

/* Label menu ACS Modem (kunci acs_pro tetap) */
ok('label menu ACS Modem', read('services/sidebarMenuService.js').includes("labelDefault: 'ACS Modem'"));
ok('locale id ACS Modem', JSON.parse(read('locales/id.json')).admin.mikrotik.nav.acs_pro === 'ACS Modem');
ok('locale en ACS Modem', JSON.parse(read('locales/en.json')).admin.mikrotik.nav.acs_pro === 'ACS Modem');

/* Variabel + utilitas CSS yang dipakai halaman admin terdefinisi */
const css = read('public/css/admin.css');
for (const v of ['--card-bg', '--sub-bg', '--hover-bg', '--sidebar-bg', '--overlay-bg', '--shadow', '--brand', '--accent']) {
  ok('var ' + v + ' terdefinisi', css.includes(v + ':'));
}
for (const c of ['.hint{', '.mono,', '.spin{', '.table-responsive{', '.badge-s{', '.spinner-border{', '.mb12{']) {
  ok('utilitas ' + c, css.includes(c));
}

/* Tema Peta + Promo ikut var tema, bukan putih keras */
const map = read('views/admin/map.ejs');
ok('peta panel ikut tema', map.includes('.msc,.map-toolbar,.map-search-dropdown,.data-tabs-panel{background:var(--bg2)'));
ok('peta popup ikut tema', map.includes('.leaflet-popup-content-wrapper{background:var(--bg2)'));
ok('peta HP search tidak meluber', map.includes('@media(max-width:640px){.map-search-box{min-width:0'));
const promo = read('views/admin/promo_slides.ejs');
ok('promo modal ikut tema', promo.includes('background: var(--bg2);') && !promo.includes('background: white;'));
ok('promo label terbaca di gelap', !promo.includes('color: #333;') && !promo.includes('color:#888;'));

/* Chart.js lokal anti blank CDN */
for (const f of ['dashboard', 'reports', 'monitoring']) {
  const s = read('views/admin/' + f + '.ejs');
  ok(f + ' chart lokal', s.includes('/js/chart.umd.js') && !s.includes('cdn.jsdelivr.net/npm/chart.js'));
}
ok('chart.umd.js lokal ada', fs.existsSync(path.join(root, 'public/js/chart.umd.js')));

/* Spinner detail ACS memakai Bootstrap Icons yang dimuat */
const dev = read('views/admin/acs_device.ejs');
ok('spinner ACS ikon tampil', dev.includes('bi bi-arrow-repeat spin') && !dev.includes('fa-spinner'));

/* Atribusi lisensi tetap utuh */
ok('LICENSE copyright upstream tetap', read('LICENSE').includes('Copyright (c) 2026, Alijaya Net'));
ok('NOTICE atribusi tetap', read('NOTICE').includes('Alijaya Net') && read('NOTICE').includes('ISC License'));

/* Compile semua view admin bila ejs tersedia */
let ejs; try { ejs = require('ejs'); } catch (_) {
  try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejs) {
  for (const rel of adminViews) ejs.compile(read(rel), { filename: path.join(root, rel) });
  ok('compile semua view admin (' + adminViews.length + ')', true);
} else console.log('skip - ejs tidak tersedia');

console.log('SEMUA LULUS:', n, 'pemeriksaan audit shell admin');
