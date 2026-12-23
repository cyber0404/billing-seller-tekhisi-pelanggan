'use strict';
/* Audit menu 2026-12-20: tema terang/redup/gelap, dock, HP, avatar, APK, aset. */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const css = read('public/css/admin.css');
const sb = read('views/admin/partials/sidebar.ejs');
const voice = read('views/admin/voice_assistant.ejs');
const cust = read('views/admin/customers.ejs');
const app = read('app-customer.js');
const perm = read('services/gobesnetUpdateService.js');
const brand = read('gobesnet-branding.sh');
const menuSvc = read('services/sidebarMenuService.js');

// Tema: terang krem tidak ditimpa putih menyilaukan di blok light
const lightBlk = css.slice(css.indexOf('LIGHT THEME COMPREHENSIVE'), css.indexOf('UNIVERSAL PRINT'));
ok('terang krem bukan putih silau', lightBlk.includes('#f4f1e8') && !lightBlk.includes('#ffffff') && !lightBlk.includes('#f8fafc'));
for (const t of ['light', 'dim', 'dark']) ok('tema ' + t + ' ada', css.includes('html[data-theme="' + t + '"]'));
ok('kontras muted terang cukup', css.includes('--muted:#5b6b7f'));

// Dock: tombol undock tetap terlihat saat dock aktif
ok('dock bisa dibuka lagi', css.includes('html.gobes-dock .gobes-dock-btn') && css.includes('width:44px!important;height:44px') && sb.includes('gobes-dock-v2'));

// HP: sentuh, tabel, modal, bottom nav
ok('HP target sentuh 42px', css.includes('@media(max-width:768px)') && css.includes('.btn{min-height:42px}'));
ok('HP tabel geser di kartu', css.includes('.card-bd{overflow-x:auto'));
ok('HP modal tidak meluber', css.includes('.mb{width:calc(100vw - 20px)'));
ok('HP sidebar maks 86vw', css.includes('.sidebar{width:min(86vw,280px)}'));
ok('bottom nav label tidak meluber', css.includes('.bn-item span{max-width:100%'));

// Sidebar: satu sumber tema 3 mode, cache-bust, ikut tema
ok('sidebar tanpa theme.js 2-mode', !sb.includes('/js/theme.js'));
ok('sidebar init tema dim default', sb.includes("['light','dim','dark']") && sb.includes("t = 'dim'"));
ok('admin.css berversi di head, sidebar tidak ganti href sesudah tampil (anti blank putih)',
  read('views/admin/dashboard.ejs').includes("/css/admin.css<%=") &&
  !sb.includes("/css/admin.css?v=") && !sb.includes('20261220-audit'));
ok('gobes-ui cache-bust dinamis', sb.includes('/js/gobes-ui.js?v=<%= _assetVersion %>'));
ok('badge Kunci kelas tema', sb.includes('sb-locked-badge') && css.includes('html[data-theme="light"] .sb-locked-badge'));
ok('modal terkunci ikut tema', sb.includes('background:var(--bg2);color:var(--text)') && !sb.includes('rgba(15,23,42,.98)'));
ok('filter router ikut tema', sb.includes('sb-router-filter') && css.includes('.sb-router-filter{padding:8px;background:var(--bg3)') && !sb.includes('rgba(255,255,255,0.06)'));
ok('footer sidebar ikut tema', sb.includes('class="sb-footer"') && css.includes('.sb-footer a{color:var(--muted);font-size:11px'));

// Menu lengkap
const menus = [...menuSvc.matchAll(/href: '([^']+)'/g)].map(m => m[1]);
ok('47 menu + 2 kontrol sidebar terdaftar', menus.length === 49 && menus[menus.length-1] === '/admin/logout');
for (const href of ['/admin/vouchers','/admin/vouchers/orders','/admin/whatsapp/templates','/admin/routers','/admin/olts']) ok('menu ada '+href, menus.includes(href));
ok('menu OLT premium terkunci instalasi baru, lama tetap tampil', menuSvc.includes('olts: STATE_LOCKED') && menuSvc.includes("profile === 'existing' ? STATE_VISIBLE : STATE_LOCKED"));
const adminPortal = read('routes/adminPortal.js');
const financePortal = read('routes/financePortal.js');
for (const key of ['olts','onu_provision','radius_server','whatsapp_live_chat','promo_slides','ewallet_logs','whatsapp_templates','routers','vouchers','voucher_orders']) {
  ok('guard menu sendiri '+key, adminPortal.includes("requireSidebarMenuAccess('"+key+"')"));
}
ok('guard finance per menu', financePortal.includes("requireSidebarMenuAccess('expense_categories')") && financePortal.includes("requireSidebarMenuAccess('expenses')") && financePortal.includes("requireSidebarMenuAccess('cash_in')"));
ok('kategori pengeluaran khusus admin', financePortal.includes("'/expense-categories', restrictToAdmin"));
ok('live chat bukan kunci whatsapp', !adminPortal.includes("'/whatsapp/live-chat', requireAdminSession, requireSidebarMenuAccess('whatsapp')"));
ok('promo/ewallet bukan kunci settings', !adminPortal.includes("requireSidebarMenuAccess('settings'), (req, res) => {\n  try {\n    const slides") && adminPortal.includes("requireSidebarMenuAccess('ewallet_logs')"));
ok('assetVersion dari manifest+mtime', menuSvc.includes('getAssetVersion') && menuSvc.includes('gobesnet-update.json') && menuSvc.includes('mtimeMs'));
ok('menu Update GobesNet ada', menus.includes('/admin/update'));
ok('Peta PPPoE tepat di atas Peta Voucher satu grup Monitoring',
  menus.indexOf('/admin/map') + 1 === menus.indexOf('/admin/ap-voucher') &&
  menuSvc.includes("labelDefault: 'Peta PPPoE'") && menuSvc.includes("labelDefault: 'Peta Voucher'") && menuSvc.includes("labelKey: 'admin.nav.voucher_map'") &&
  /key: 'ap_voucher', section: 'monitoring'/.test(menuSvc));
ok('nama Peta Jaringan lama hilang dari menu/locale/judul',
  !menuSvc.includes('Peta Jaringan') &&
  !read('locales/id.json').includes('Peta Jaringan') &&
  adminPortal.includes("title: 'Peta PPPoE'") &&
  read('routes/techPortal.js').includes("title: 'Peta PPPoE'"));
ok('Digiflazz hilang dari menu/Ctrl+K dan URL admin 404',
  !menus.includes('/admin/digiflazz') && !menuSvc.includes("key: 'digiflazz'") &&
  adminPortal.includes("router.all(['/digiflazz', '/digiflazz/*']") &&
  adminPortal.includes('Halaman Digiflazz sudah dihapus'));
ok('URL lama Peta PPPoE dan Peta Voucher tidak putus',
  menus.includes('/admin/map') && menus.includes('/admin/ap-voucher') &&
  adminPortal.includes("router.get('/map'") && adminPortal.includes("router.get('/ap-voucher'"));
ok('tanpa update AliJaya di menu', !menus.some(m => m.includes('alijaya')));

// Avatar Voice: gambar hilang -> robot, bukan hitam kosong
ok('avatar fallback robot', voice.includes('avatarImgGagal') && voice.includes('onerror="avatarImgGagal(this)"'));
ok('avatar gender menyesatkan disembunyikan', !voice.includes('Asisten Wanita') && !voice.includes('Asisten Pria') && voice.includes('Logo GobesNet') && voice.includes('Foto Cindy manusia belum tersedia'));
ok('voice panel ikut tema', voice.includes('background: linear-gradient(145deg, var(--bg2), var(--bg3))') && !voice.includes('rgba(15, 23, 42, 0.95)'));

// Pelanggan ikut tema
ok('badge pelanggan ikut tema', !cust.includes('color:#94a3b8') && cust.includes('background:var(--bg3)'));

// APK unduh versi tertinggi + permanen
ok('APK versi tertinggi dipilih', app.includes('GobesNet-Billing-v') && app.includes('versioned'));
ok('app-customer permanen updater', perm.includes("'app-customer.js'"));
ok('app-customer permanen branding', brand.includes('"app-customer.js"'));

// Aset lokal yang dirujuk view harus ada (kecuali avatar berfallback & APK route)
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const missing = [];
for (const f of walk(path.join(root, 'views')).filter(f => f.endsWith('.ejs'))) {
  const s = fs.readFileSync(f, 'utf8');
  for (const m of s.matchAll(/(?:src|href)="(\/(?:css|js|img|manifest)[^"<%?]+)/g)) {
    if (!fs.existsSync(path.join(root, 'public', m[1]))) missing.push(m[1] + ' di ' + path.relative(root, f));
  }
}
ok('aset css/js/img/manifest semua ada' + (missing.length ? ': ' + missing.join(', ') : ''), missing.length === 0);

// Compile semua EJS bila tersedia
let ejs; try { ejs = require('ejs'); } catch (_) { try { ejs = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {} }
if (ejs) {
  const files = walk(path.join(root, 'views')).filter(f => f.endsWith('.ejs'));
  files.forEach(f => ejs.compile(fs.readFileSync(f, 'utf8'), { filename: f }));
  ok('compile semua EJS (' + files.length + ' file)', files.length >= 90);
} else console.log('skip - ejs tidak tersedia');

console.log('SEMUA LULUS:', n, 'pemeriksaan audit menu');
