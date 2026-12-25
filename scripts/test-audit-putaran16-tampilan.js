'use strict';
/**
 * Audit putaran 16 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Kontras dihitung (WCAG), sapuan hex APK, status asing, cetak,
 * tema antarperan, GPS/desimal Indonesia. Bukan bukti HP fisik.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);
const walkFiles = (dir, ext) => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
  .flatMap(e => e.isDirectory() ? walkFiles(path.join(dir, e.name), ext)
    : e.name.endsWith(ext) ? [path.join(dir, e.name)] : []);

// ── Kontras WCAG ────────────────────────────────────────────────────
function lum(hex) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [la, lb] = [lum(a), lum(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};
const pairs = [
  ['#1E293B', '#EDE8DA', 'teks ketik Terang di bg_input_field terpetakan bg3'],
  ['#52637A', '#EDE8DA', 'hint Terang di kolom ketik'],
  ['#FFFFFF', '#15803D', 'putih di hijau jenuh digelapkan'],
  ['#FFFFFF', '#B45309', 'putih di oranye jenuh digelapkan'],
  ['#FFFFFF', '#0369A1', 'putih di biru jenuh digelapkan'],
  ['#FFFFFF', '#1E40AF', 'putih di ujung gelap gradien tab/chat'],
  ['#166534', '#FFFDF7', 'token sukses Terang'],
  ['#92400E', '#FFFDF7', 'token peringatan Terang'],
  ['#991B1B', '#FFFDF7', 'token bahaya Terang'],
  ['#075985', '#FFFDF7', 'token info Terang'],
  ['#86EFAC', '#24334D', 'token sukses Redup'],
  ['#FDE68A', '#24334D', 'token peringatan Redup'],
  ['#FECACA', '#24334D', 'token bahaya Redup'],
  ['#4ADE80', '#111A2E', 'token sukses Gelap'],
  ['#1E293B', '#E0F2FE', 'teks gelap di kartu notifikasi tint Terang'],
  ['#166534', '#DCFCE7', 'teks di kartu gateway tint Terang'],
  ['#92400E', '#FEF3C7', 'teks riwayat seller menunggu tint Terang'],
  ['#991B1B', '#FEE2E2', 'teks riwayat seller gagal tint Terang'],
  ['#164E63', '#CFFAFE', 'teks filter monitor tint Terang'],
  ['#1D4ED8', '#EDE8DA', 'teks ODP aksen Terang di bg3'],
  ['#FFFFFF', '#475569', 'lencana ODP belum terbaca'],
  ['#FFFFFF', '#B91C1C', 'lencana ODP penuh'],
  ['#1E293B', '#FFFDF7', 'panel peta Clean'],
  ['#52637A', '#EDE8DA', 'muted panel peta Clean'],
  ['#F8FAFC', '#0F172A', 'panel peta Gelap/Hybrid'],
  ['#1E293B', '#F4F1E8', 'portal peran Terang'],
  ['#EEF4FB', '#1C2739', 'portal peran Redup'],
];
for (const [fg, bg, label] of pairs) {
  ok(contrast(fg, bg) >= 4.5, `kontras ${label} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
}

// ── 1+3 ThemeManager: petakan, stroke, latar induk ─────────────────
const tm = kt('util/ThemeManager.kt');
for (const hex of ['#1A2639', '#0C2D3D', '#14532D', '#854D0E', '#991B1B',
  '#164E63', '#132034', '#102A1E', '#27272A']) {
  ok(tm.includes(`c("${hex}") to`), `1/3 bgMap memetakan ${hex}`);
}
// Audit34: walk rekursif menjadi stack iteratif; warisan latar
// efektif ke anak tetap wajib sama.
ok(tm.includes('val (v, inheritedBg) = stack.pop()') &&
   tm.includes('stack.push(v.getChildAt(i) to effectiveBg)'),
  '3 ThemeManager sadar latar induk (warisan latar efektif)');
ok(tm.includes('readableText') && tm.includes('contrast(candidate, bg) >= 4.5'),
  '3 teks anak dicek kontras ke latar efektif');
ok(tm.includes('remapStroke') && tm.includes('mStrokeColors'),
  '1 stroke GradientDrawable ikut dipetakan, lebar asli dipertahankan');
ok(tm.includes('d.colors') && tm.includes('mappedGrad'),
  '3 gradien GradientDrawable ikut dipetakan');
ok(tm.includes('saturatedButtonBg'),
  '3 tint tombol jenuh gelap tidak jadi tint pucat');
const inputDrawable = read('android-app/app/src/main/res/drawable/bg_input_field.xml');
ok(inputDrawable.includes('#1A2639') && inputDrawable.includes('<stroke'),
  '1 bg_input_field tetap sumber warna yang kini terpetakan + stroke');
// Sapuan hex sistematis: semua hex UI/layout/drawable bg terpetakan.
const bgKeys = new Set([...tm.slice(tm.indexOf('private fun bgMap'),
  tm.indexOf('private fun textMap')).matchAll(/c\("(#(?:[0-9A-Fa-f]{6}))"\)\s*to/g)]
  .map(m => m[1].toUpperCase()));
const txKeys = new Set([...tm.slice(tm.indexOf('private fun textMap'),
  tm.indexOf('fun applyToViewTree')).matchAll(/c\("(#(?:[0-9A-Fa-f]{6}))"\)\s*to/g)]
  .map(m => m[1].toUpperCase()));
const hexFiles = [
  ...walkFiles('android-app/app/src/main/java/net/gobes/billing/ui', '.kt'),
  ...walkFiles('android-app/app/src/main/res/layout', '.xml'),
  'android-app/app/src/main/res/drawable/bg_input_field.xml',
  'android-app/app/src/main/res/drawable/bg_badge_pill.xml',
];
const unmapped = new Set();
for (const f of hexFiles) {
  for (const m of read(f).matchAll(/#(?:[0-9A-Fa-f]{6})\b/g)) {
    const h = m[0].toUpperCase();
    if (!bgKeys.has(h) && !txKeys.has(h)) unmapped.add(h + ' di ' + f);
  }
}
ok(unmapped.size === 0,
  '3 sapuan hex tak terpetakan kosong' +
  (unmapped.size ? ': ' + [...unmapped].join(', ') : ''));

// ── 2 Dialog satu jalur ThemeManager terakhir ──────────────────────
ok(tm.includes('dialog.window?.setBackgroundDrawable(GradientDrawable()') &&
   tm.includes('setColor(p.bg2)'),
  '2 latar dialog dari palet ThemeManager');
const uiFiles = walkFiles('android-app/app/src/main/java/net/gobes/billing/ui', '.kt');
ok(!uiFiles.some(f => read(f).includes('window?.setBackgroundDrawable')),
  '2 tidak ada fragment menimpa latar dialog sesudah ThemeManager');
const vouchers = kt('ui/admin/AdminVouchersFragment.kt');
ok(vouchers.indexOf('private fun styleDialog(') <
   vouchers.lastIndexOf('ThemeManager.styleDialog(dialog)'),
  '2 AdminVouchers styleDialog lokal berakhir ThemeManager');
const agentHome = kt('ui/agent/AgentHomeFragment.kt');
ok(agentHome.indexOf('BUTTON_POSITIVE)?.setTextColor') <
   agentHome.indexOf('ThemeManager.styleDialog(sellDialog)'),
  '2 AgentHome warna tombol dulu, ThemeManager terakhir');

// ── 4+5 Web Terang token + tab/chat ────────────────────────────────
const css = read('public/css/admin.css');
for (const token of ['--success-text:#166534', '--warning-text:#92400e',
  '--danger-text:#991b1b', '--info-text:#075985']) {
  ok(css.includes(token), `4 token Terang ${token}`);
}
const namedWeb = ['views/admin/monitoring.ejs', 'views/admin/whatsapp.ejs',
  'views/admin/onu_provision.ejs', 'views/admin/routers.ejs',
  'views/admin/sidebar_settings.ejs', 'views/admin/collectors.ejs'];
const lightHard = /(?<![-\w])color\s*:\s*(#f8fafc|#e2e8f0|#f1f5f9|#cbd5e1|#94a3b8|#38bdf8|#fca5a5|#4ade80|#fbbf24|#fde68a|#bbf7d0|#818cf8|#a5b4fc)\b/i;
for (const f of namedWeb) {
  ok(!lightHard.test(read(f)), `4 ${path.basename(f)} tanpa teks terang keras`);
  ok(!read(f).includes('text-white'), `4 ${path.basename(f)} tanpa text-white`);
}
ok(read('views/admin/routers.ejs').includes('isolir-script-meta') &&
   read('views/admin/routers.ejs').includes('color:var(--violet-text)'),
  '4 meta skrip isolir router pakai token');
ok(read('views/admin/sidebar_settings.ejs').includes('prefers-color-scheme: light'),
  '4 meta theme-color sidebar_settings ikut skema');
ok(css.includes('.wa-tab.active,.mtab.active,.tab.active,.bind-tag.active') &&
   css.includes('.msg-bubble.outbound'),
  '5 tab aktif + chat keluar gradien gelap di admin.css');
const allViews = walkFiles('views', '.ejs');
ok(!allViews.some(f => /\.active[^{]*\{[^}]*background:\s*var\(--primary\)[^}]*color:\s*(white|#fff)/i.test(read(f))),
  '5 tidak ada tab aktif putih di aksen terang var(--primary)');

// ── 6 Cetak ─────────────────────────────────────────────────────────
ok(!css.includes('th:last-child:not(.print-keep)') &&
   !css.includes('td:last-child:not(.print-keep)'),
  '6 cetak tidak membuang kolom terakhir');
ok(css.includes('th.action-col') && css.includes('td[colspan]'),
  '6 cetak hanya .action-col sembunyi, empty-state colspan tampil');

// ── 7 Status eksplisit + tanggal WIB (fixture dievaluasi) ──────────
function statusMap(file, varName) {
  const s = read(file);
  const i = s.indexOf('const ' + varName + ' = {');
  const j = s.indexOf('}[String(', i);
  return eval('(' + s.slice(s.indexOf('{', i), j + 1) + ')');
}
const ticket = statusMap('views/dashboard.ejs', '_ticketStatus');
ok(ticket.pending[0] === 'MENUNGGU' && ticket.resolved[0] === 'SELESAI' &&
   !ticket.asing,
  '7 tiket pending=MENUNGGU, asing tidak jadi SELESAI');
ok(read('views/dashboard.ejs').includes("['STATUS BELUM TERBACA', 'bg-secondary']"),
  '7 tiket asing = STATUS BELUM TERBACA');
const topup = statusMap('views/customer/topup.ejs', '_topupStatus');
ok(topup.pending[0] === 'MENUNGGU PEMBAYARAN' && topup.failed[0] === 'GAGAL' &&
   topup.expired[0] === 'KEDALUWARSA' && !topup.asing,
  '7 topup non-paid dipetakan Indonesia, bukan PENDING');
const transfer = statusMap('views/admin/inventory.ejs', '_transferStatus');
ok(transfer.cancelled[0] === 'dibatalkan' && transfer.rejected[0] === 'ditolak' &&
   !transfer.asing,
  '7 serah terima asing tidak jadi dibatalkan');
ok(read('views/admin/inventory.ejs').includes("'status belum terbaca'"),
  '7 serah terima asing = status belum terbaca');
function dateFormatter(file) {
  const s = read(file);
  const i = s.indexOf('const formatTanggalWib');
  const j = s.indexOf('}; %>', i);
  return eval('(' + s.slice(i, j + 2).replace('const formatTanggalWib =', '').replace(/;$/, '') + ')');
}
const fmtWib = dateFormatter('views/dashboard.ejs');
ok(fmtWib('2026-12-24 10:05:00').includes('24 Desember 2026') &&
   fmtWib('2026-12-24 10:05:00').includes('WIB'),
  '7 tanggal polos server tampil Indonesia WIB: ' + fmtWib('2026-12-24 10:05:00'));
ok(fmtWib('2026-12-24T03:05:00Z').includes('10.05'),
  '7 tanggal Z dikonversi ke WIB: ' + fmtWib('2026-12-24T03:05:00Z'));
ok(fmtWib('rusak') === 'tanggal belum terbaca' &&
   fmtWib(null) === 'tanggal belum terbaca',
  '7 tanggal rusak = belum terbaca, bukan mentah');
ok(!read('views/admin/inventory.ejs').includes('<%= tr.created_at %>'),
  '7 inventory tidak menampilkan tanggal mentah');

// ── 8 Angka pelanggan/RX ────────────────────────────────────────────
const svc = read('services/customerDeviceService.js');
ok(svc.includes('totalAssociations = null;') &&
   svc.includes('totalAssociations: null') &&
   !svc.includes('totalAssociations = 0;'),
  '8 totalAssociations belum terbaca = null, bukan 0/-');
ok(svc.includes('rxPower: null,') && svc.includes("? null : rxPower"),
  '8 rxPower belum terbaca = null');
const dash = read('views/dashboard.ejs');
ok(dash.includes("' dBm'") && dash.includes('LOS (sinyal hilang)') &&
   dash.includes("' Pengguna'") && !dash.includes('totalAssociations || 0'),
  '8 dashboard RX ber-dBm, pengguna belum terbaca bukan 0 User');

// ── 9 Mode fokus ────────────────────────────────────────────────────
const gobesUi = read('public/js/gobes-ui.js');
ok(gobesUi.includes('gobes-focus-exit') &&
   gobesUi.includes('Keluar Mode Fokus') &&
   gobesUi.includes("applyDisplayMode('focus',false)"),
  '9 tombol keluar mode fokus selalu dibuat saat mode fokus');
ok(css.includes('html.gobes-focus-mode .gobes-focus-exit{display:inline-flex'),
  '9 tombol keluar terlihat selama mode fokus (CSS)');
new vm.Script(gobesUi);
ok(true, '9 gobes-ui.js sintaks sah');

// ── 10 Tema antarperan + peta basemap ──────────────────────────────
const partial = read('views/partials/theme_bootstrap.ejs');
ok(partial.includes("localStorage.getItem('app-theme')") &&
   partial.includes("gobes-theme-mode") && partial.includes('Asia/Jakarta'),
  '10 satu kunci app-theme + otomatis WIB bersama');
for (const f of ['views/dashboard.ejs', 'views/customer/topup.ejs',
  'views/collector/dashboard.ejs', 'views/agent/dashboard.ejs']) {
  ok(read(f).includes('theme_bootstrap'), `10 ${f} ikut tema bersama`);
}
const mapMobile = read('views/admin/map_mobile.ejs');
// Audit21 menggantikan aturan lama: basemap tetap pilihan tersimpan,
// panel peta ikut tema aplikasi (app-theme), bukan basemap.
ok(mapMobile.includes('gobes-map-basemap') &&
   mapMobile.includes('baselayerchange') &&
   mapMobile.includes('html[data-app-theme="light"]{--map-panel:') &&
   !mapMobile.includes('html[data-basemap="clean"]{--map-panel'),
  '10 basemap peta mobile tersimpan, panel ikut app-theme (audit21)');

// ── 11 Mic padding + nama ISP ───────────────────────────────────────
const main = kt('ui/main/MainActivity.kt');
ok(main.includes('private fun setMicVisible') &&
   (main.match(/binding\.fabVoiceAi\.visibility/g) || []).length === 1,
  '11 visibilitas mic satu jalur setMicVisible + padding');
ok(main.includes('reserveSpace = true'),
  '11 sembunyi sesaat scroll tidak mengosongkan padding (anti lompat)');
const mainLayout = read('android-app/app/src/main/res/layout/activity_main.xml');
ok(/tv_top_isp_name"[^>]*android:ellipsize="end"[^>]*android:maxLines="1"/s.test(mainLayout),
  '11 nama ISP ellipsis 1 baris di layout');

// ── 12 Toast ────────────────────────────────────────────────────────
const adminDash = read('views/admin/dashboard.ejs');
ok(adminDash.includes('max-width:min(420px,calc(100vw - 24px))') &&
   adminDash.includes('bottom:calc(92px + env(safe-area-inset-bottom))') &&
   !adminDash.includes('min-width:300px'),
  '12 toast dashboard HP tidak meluber/menutupi nav');
ok(css.includes('.toast-notif{left:12px!important'),
  '12 toast HP dibatasi CSS admin.css');

// ── 13 Warna status basi ────────────────────────────────────────────
const home = kt('ui/home/HomeFragment.kt');
ok(home.includes('!billingConsistent -> "#94A3B8"') &&
   home.includes('(unpaidCount ?: 0) > 0 -> "#F87171"'),
  '13 total HomeFragment warna tiap cabang');
const adminTickets = kt('ui/admin/AdminTicketsFragment.kt');
ok(adminTickets.includes('openCount == null -> colorMuted') &&
   adminTickets.includes('openCount == null -> Color.parseColor("#27272A")'),
  '13 lencana tiket belum terbaca abu-abu, bukan hijau');
const odp = kt('ui/tech/TechOdpFragment.kt');
ok(odp.includes('tvOdpStatusBadge.setTextColor(android.graphics.Color.WHITE)') &&
   odp.includes('"#475569"') && odp.includes('"#B91C1C"') &&
   odp.includes('"#15803D"'),
  '13 ODP teks putih + latar tiap cabang');

// ── 14 Label Indonesia/toast null/spinner ──────────────────────────
const labelFiles = [
  'ui/admin/AdminAllMenusFragment.kt', 'ui/admin/AdminCollectorPaymentsFragment.kt',
  'ui/collector/CollectorHistoryFragment.kt', 'ui/home/HomeFragment.kt',
];
for (const f of labelFiles) {
  ok(!/"[^"]*(Server Health|Backup DB|Approval|Latency)[^"]*"/.test(kt(f)),
    `14 ${path.basename(f)} tanpa label Inggris lama`);
}
ok(kt('ui/admin/AdminAllMenusFragment.kt').includes('Kesehatan Server') &&
   kt('ui/admin/AdminAllMenusFragment.kt').includes('Cadangan Basis Data') &&
   kt('ui/admin/AdminAllMenusFragment.kt').includes('Persetujuan Kolektor'),
  '14 label menu Indonesia');
for (const f of ['ui/admin/AdminPaidHistoryFragment.kt',
  'ui/collector/CollectorHomeFragment.kt', 'ui/server/ServerConfigActivity.kt']) {
  ok(!kt(f).includes('exceptionOrNull()?.message'),
    `14 ${path.basename(f)} toast tanpa pesan exception/null mentah`);
}
const printer = kt('util/BluetoothPrinterHelper.kt');
ok(printer.includes('"Nama pengguna : ') && printer.includes('"Kata sandi : ') &&
   !printer.includes('"Username : ') && !printer.includes('"Password : '),
  '14 cetak Bluetooth label Indonesia');
const serverCfg = kt('ui/server/ServerConfigActivity.kt');
ok(serverCfg.includes('maxLines = 2') && serverCfg.includes('getDropDownView'),
  '14 spinner printer membungkus 2 baris, tidak terpotong');
ok(!uiFiles.some(f => /"[^"]*\b\d+k\b[^"]*"/.test(read(f))) &&
   kt('ui/home/CustomerTopupFragment.kt').includes('fmt.format(amt)'),
  '14 tidak ada label nominal 50k; preset rupiah penuh');

// ── 15 GPS + desimal Indonesia ──────────────────────────────────────
for (const f of ['ui/tech/TechAttendanceFragment.kt',
  'ui/collector/CollectorAttendanceFragment.kt',
  'ui/admin/CashierAttendanceFragment.kt']) {
  ok(kt(f).includes('GPS terkunci') && !kt(f).includes('%.5f'),
    `15 ${path.basename(f)} koordinat mentah tidak ditampilkan`);
}
ok(!kt('ui/tech/TechOpsFragment.kt').includes('%.6f'),
  '15 TechOps koordinat mentah tidak ditampilkan');
const localeLeft = uiFiles.filter(f =>
  /String\.format\((?:java\.util\.)?Locale\.US, "%\.[0-9]f/.test(read(f)));
ok(localeLeft.every(f => /AttendanceFragment|AdminPackagesFragment/.test(f)),
  '15 Locale.US desimal hanya data koordinat/konversi paket: ' +
  localeLeft.map(f => path.basename(f)).join(', '));
ok(tm.includes('fun formatDesimalId') &&
   kt('ui/tech/TechMonitorFragment.kt').includes('Locale("id", "ID")') &&
   kt('ui/admin/AdminBackupFragment.kt').includes('Locale("id", "ID")'),
  '15 formatter desimal Indonesia kecepatan/ukuran');

// ── Sintaks EJS berkas berubah + kurung Kotlin ─────────────────────
let ejs = null;
try { ejs = require('ejs'); } catch (e) { /* dependensi belum terpasang */ }
if (ejs) {
  for (const f of [...namedWeb, 'views/dashboard.ejs', 'views/customer/topup.ejs',
    'views/admin/inventory.ejs', 'views/admin/dashboard.ejs',
    'views/collector/dashboard.ejs', 'views/agent/dashboard.ejs',
    'views/admin/map_mobile.ejs', 'views/partials/theme_bootstrap.ejs']) {
    let compiled = true;
    try { ejs.compile(read(f), { filename: path.join(root, f) }); }
    catch (e) { compiled = false; console.error(e.message); }
    ok(compiled, `sintaks EJS ${f}`);
  }
} else {
  console.log('lewati sintaks EJS: modul ejs tidak tersedia');
}
function stripKotlin(s) {
  let out = '', i = 0;
  while (i < s.length) {
    const c = s[i], d = s[i + 1] || '';
    if (c === '/' && d === '/') { while (i < s.length && s[i] !== '\n') i++; }
    else if (c === '/' && d === '*') {
      i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i += 2;
    } else if (c === '"' && s.startsWith('"""', i)) {
      i += 3; while (i < s.length && !s.startsWith('"""', i)) i++; i += 3;
    } else if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
      i++;
    } else { out += c; i++; }
  }
  return out;
}
for (const f of ['util/ThemeManager.kt', 'ui/admin/AdminVouchersFragment.kt',
  'ui/agent/AgentHomeFragment.kt', 'ui/main/MainActivity.kt',
  'ui/home/HomeFragment.kt', 'ui/admin/AdminTicketsFragment.kt',
  'ui/tech/TechOdpFragment.kt', 'ui/server/ServerConfigActivity.kt',
  'ui/tech/TechAttendanceFragment.kt', 'ui/tech/TechOpsFragment.kt']) {
  const s = stripKotlin(kt(f));
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const stack = []; let balanced = true;
  for (const c of s) {
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === '}' || c === ')' || c === ']') {
      if (stack.pop() !== c) { balanced = false; break; }
    }
  }
  ok(balanced && stack.length === 0, `kurung ${path.basename(f)} seimbang`);
}

console.log(`\n${n} pemeriksaan audit16 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
