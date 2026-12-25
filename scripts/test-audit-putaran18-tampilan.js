'use strict';
/**
 * Audit putaran 18 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Kontras dihitung (WCAG), sapuan token/hex, tema halaman publik,
 * err.message lewat gobesErrorText, EJS compile semua views,
 * sintaks JS inline, regresi putaran 17. Bukan bukti HP fisik.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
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
const pairs = [];
// Token per tema di panel/panel2: pink (7), violet seller (9),
// aksen dashboard (3), info-text expense (4).
for (const [theme, panel, panel2, pink, violet, accent, info] of [
  ['Terang', '#fffdf7', '#ede8da', '#be185d', '#5b21b6', '#1d4ed8', '#075985'],
  ['Redup', '#24334d', '#2d405f', '#f9a8d4', '#ddd6fe', '#7dd3fc', '#bae6fd'],
  ['Gelap', '#111a2e', '#1a2742', '#f472b6', '#c4b5fd', '#7dd3fc', '#7dd3fc'],
]) {
  for (const [fg, name] of [[pink, 'pink'], [violet, 'ungu seller'],
    [accent, 'aksen'], [info, 'info']]) {
    pairs.push([fg, panel, `${name} ${theme} di panel`]);
    pairs.push([fg, panel2, `${name} ${theme} di panel2`]);
  }
}
// Putih di latar gelap: tombol inventory/voice/customers (8),
// progress bar monitoring (6), tombol publik/bootstrap (5),
// bind-tag aktif teknisi (2), popup peta teknisi (1).
for (const bg of ['#047857', '#065f46', '#064e3b', '#b91c1c', '#991b1b',
  '#7f1d1d', '#15803d', '#b45309', '#1d4ed8', '#1e40af', '#075e54']) {
  pairs.push(['#ffffff', bg, `putih di latar gelap ${bg}`]);
}
for (const [fg, bg, label] of pairs) {
  ok(contrast(fg, bg) >= 4.5, `kontras ${label} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
}

// ── 1 Peta teknisi: map-info/tsc/lc token tema ──────────────────────
const techMap = read('views/tech/map.ejs');
for (const rule of ['.map-info { background: var(--role-panel); color: var(--role-text);',
  '.tsc { background: var(--role-panel); border: 1px solid var(--role-border);',
  '.tsc .val { display: block; font-size: 16px; font-weight: 700; color: var(--role-text); }',
  '.tsc .lbl { display: block; font-size: 9px; color: var(--role-muted);',
  '.lc { background: var(--role-panel); border: 1px solid var(--role-border);',
  '.lc span { font-size: 11px; font-weight: 700; color: var(--role-text); }',
  'color:var(--role-accent)">━ VLAN 100', 'color:var(--role-success)">━ VLAN 200',
  'color:var(--role-muted)">Teknisi hanya melihat']) {
  ok(techMap.includes(rule), `1 tech/map token ${rule.slice(0, 48)}`);
}
ok(!/\.map-info \{ background: #1e293b|\.tsc \{ background: #1e293b|\.lc \{ background: #1e293b/.test(techMap),
  '1 tech/map tanpa latar gelap keras map-info/tsc/lc');
ok(techMap.includes('GPS Siap') && !techMap.includes('GPS Ready'),
  '1/10 lencana GPS Siap (Indonesia)');

// ── 2 Monitoring teknisi: bind-tag token ────────────────────────────
const techMon = read('views/tech/monitoring.ejs');
ok(techMon.includes('.bind-tag {') && techMon.includes('border: 1px solid var(--role-border)') &&
   techMon.includes('background: var(--role-panel2)') && techMon.includes('color: var(--role-text); }'),
  '2 bind-tag teknisi token tema');
ok(techMon.includes('.bind-tag:hover { border-color: var(--role-success);') &&
   techMon.includes('.bind-tag.active { background: #047857 !important; color: white !important;'),
  '2 bind-tag hover token sukses, aktif hijau gelap teks putih');
ok(!techMon.includes('color: #ced4da'), '2 bind-tag tanpa teks pucat keras');

// ── 3 Dashboard pelanggan: alert gauge token ────────────────────────
const dash = read('views/dashboard.ejs');
ok(!dash.includes('#a5f3fc') && dash.includes('color:var(--role-accent); font-weight:500;'),
  '3 alert gauge dashboard token aksen, tanpa #a5f3fc');

// ── 4 Kategori pengeluaran: info-text ───────────────────────────────
const expense = read('views/admin/finance/expense_categories.ejs');
ok(!expense.includes('#bfdbfe') && expense.includes('color:var(--info-text);'),
  '4 expense_categories token info-text, tanpa #bfdbfe');
for (const f of ['views/collector/attendance.ejs', 'views/tech/attendance.ejs']) {
  const s = read(f);
  ok(s.includes("getAttribute('data-theme') === 'light'") && s.includes("'#1d4ed8'"),
    `4 palet status foto ${path.basename(path.dirname(f))} ikut tema Terang`);
}

// ── 5 Login admin + halaman publik: bootstrap app-theme + tombol ────
const boot = read('views/partials/theme_bootstrap.ejs');
ok(boot.includes("localStorage.getItem('app-theme')") &&
   boot.includes('gobes-role-theme-btn') && boot.includes('gobesToggleRoleTheme') &&
   boot.includes('DEFAULT_THEME') && boot.includes('defaultTheme'),
  '5 bootstrap satu kunci app-theme + tombol tema + default per halaman');
ok(boot.includes('<script src="/js/gobes-error-text.js"></script>'),
  '5 bootstrap memuat helper gobesErrorText');
for (const host of ['.head .justify-content-between', '.hero-section',
  '.register-header', '.otp-header', '.donate-header', '.error-card',
  '.app-connect-card', '.login-card']) {
  ok(boot.includes(host), `5 tombol tema ditempatkan di ${host}`);
}
for (const cls of ['.register-card', '.otp-card', '.content-card',
  '.donate-card', '.error-card', '.activation-card', '.head',
  '.hero-section', '.register-header', '.otp-header', '.donate-header',
  '.alert-info', '.alert-warning', '.btn-primary', '.btn-success',
  '.btn-register', '.btn-verify', '.login-title', '.company-title']) {
  ok(boot.includes(cls), `5 bootstrap override publik ${cls}`);
}
ok(boot.includes('background:linear-gradient(135deg,#1d4ed8,#1e40af)!important') &&
   boot.includes('background:linear-gradient(135deg,#047857,#065f46)!important'),
  '5 tombol utama/sukses publik gradien gelap teks putih');
const publicPages = [
  ['views/admin/login.ejs', "../partials/theme_bootstrap", 'dim'],
  ['views/register.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/public_check_billing.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/public_voucher.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/qris_static.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/otp.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/login_otp.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/about.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/contact.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/privacy.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/tos.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/donate.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/error.ejs', 'partials/theme_bootstrap', 'dark'],
  ['views/app_connect.ejs', 'partials/theme_bootstrap', 'dark'],
];
for (const [f, inc, def] of publicPages) {
  const s = read(f);
  ok(s.includes(`include('${inc}', { defaultTheme: '${def}' })`),
    `5 ${f} bootstrap tema default ${def} seperti login/isolated`);
  ok(s.includes('html[data-theme="light"]{background:#f4f1e8;color-scheme:light}'),
    `5 ${f} critical-bg ikut tema Terang`);
}
for (const f of ['views/login.ejs', 'views/isolated.ejs']) {
  ok(read(f).includes("setItem('app-theme'") && read(f).includes('themeToggle'),
    `5 ${f} patokan tombol tema app-theme tetap`);
}

// ── 6 Monitoring admin: progress bar latar gelap semua tema ─────────
const mon = read('views/admin/monitoring.ejs');
ok(mon.includes('.bg-success { background-color: #15803d; }') &&
   mon.includes('.bg-warning { background-color: #b45309; }') &&
   mon.includes('.bg-danger { background-color: #b91c1c; }') &&
   !/\.bg-(success|warning|danger) \{ background-color: var\(--/.test(mon),
  '6 progress bar monitoring latar gelap semua tema');

// ── 7 Pink token gelap di Terang ────────────────────────────────────
const adminCss = read('public/css/admin.css');
ok(adminCss.includes('--pink-text:#f472b6') &&
   adminCss.includes('--pink-text:#be185d') &&
   adminCss.includes('--pink-text:#f9a8d4'),
  '7 token --pink-text Gelap/Terang/Redup di admin.css');
for (const f of ['views/admin/customers.ejs', 'views/admin/voice_assistant.ejs']) {
  const s = read(f);
  ok(!s.includes('#f472b6') && s.includes('var(--pink-text)'),
    `7 ${path.basename(f)} pink lewat token, tanpa #f472b6 keras`);
}

// ── 8 Tombol jenuh terang versi gelap + label OUT Indonesia ─────────
// Tombol = latar jenuh terang berteks putih/border sama; titik status
// dekoratif tanpa teks (dot Aktif Siaga) bukan tombol.
const brightBtn = /background\s*:\s*(#10b981|#ef4444|#16a34a|#d97706|#f59e0b|#3b82f6)\s*;\s*(color\s*:\s*#fff|border-color\s*:\s*#)|linear-gradient\(135deg, #(10b981|059669|ef4444|dc2626|3b82f6)\b/i;
for (const f of ['views/admin/inventory.ejs', 'views/admin/voice_assistant.ejs',
  'views/admin/customers.ejs']) {
  ok(!brightBtn.test(read(f)), `8 ${path.basename(f)} tanpa tombol jenuh terang teks putih`);
}
const inv = read('views/admin/inventory.ejs');
ok(!/\bOUT\b/.test(inv) && inv.includes('Stok Keluar') &&
   inv.includes('Pengeluaran Barang') && inv.includes('value="out"'),
  '8 label stok keluar Indonesia tanpa OUT (nilai data out tetap)');
ok(read('views/admin/voice_assistant.ejs').includes('background: var(--primary-strong);'),
  '8 pill avatar voice gradien gelap primary-strong');

// ── 9 Seller brand icon role-violet ─────────────────────────────────
const seller = read('views/agent/dashboard.ejs');
ok(!seller.includes('#c7d2fe') && seller.includes('color: var(--role-violet);'),
  '9 seller tanpa #c7d2fe keras, ikon merek token role-violet');
const brandIcon = seller.slice(seller.indexOf('.brand .icon{'),
  seller.indexOf('.brand .title{'));
ok(brandIcon.includes('color: var(--role-violet);'),
  '9 .brand .icon seller memakai role-violet');

// ── 10 err.message lewat gobesErrorText, sapu tampil pengguna ───────
const viewFiles = walkFiles('views', '.ejs');
const whitelist = [
  "console.warn('[StartRec Warn]:', e.message)",
  "console.log('GPS Error:', error.message)",
  '/Sesi admin habis/.test(e.message',
  '/token/i.test(e.message',
  "const m = String(err?.message || '');",
];
const rawBad = [];
let gobesCount = 0;
for (const f of viewFiles) {
  const s = read(f);
  gobesCount += (s.match(/gobesErrorText\(/g) || []).length;
  for (const line of s.split('\n')) {
    if (/\b(err|e|error)\??\.message\b/.test(line) &&
        !whitelist.some(w => line.includes(w))) {
      rawBad.push(`${f}: ${line.trim().slice(0, 90)}`);
    }
  }
}
ok(rawBad.length === 0,
  '10 sapuan err/e/error.message tampil pengguna kosong (sisa console/klasifikasi)' +
  (rawBad.length ? ': ' + rawBad.join(' | ') : ''));
ok(gobesCount >= 130, `10 gobesErrorText dipakai ${gobesCount} titik views (>= 130)`);
const gpsBad = viewFiles.filter(f => read(f).includes('GPS Ready'));
ok(gpsBad.length === 0, '10 tanpa label GPS Ready di views');
// Helper tersedia di setiap halaman pemakai: sidebar admin (gobes-ui),
// bootstrap peran/publik, header teknisi, atau skrip helper mandiri.
const noHelper = viewFiles.filter(f => {
  const s = read(f);
  return s.includes('gobesErrorText(') &&
    !/partials\/sidebar|theme_bootstrap|gobes-error-text\.js|include\('partials\/header'\)/.test(s);
});
ok(noHelper.length === 0,
  '10 helper gobesErrorText termuat di semua halaman pemakai' +
  (noHelper.length ? ': ' + noHelper.join(', ') : ''));
for (const f of ['views/admin/map_mobile.ejs', 'views/admin/mikrotik_display.ejs',
  'views/admin/print_invoice.ejs', 'views/isolated.ejs']) {
  ok(read(f).includes('<script src="/js/gobes-error-text.js"></script>'),
    `10 ${f} memuat helper galat mandiri`);
}
// Fixture pemetaan helper (berkas mandiri + salinan gobes-ui).
for (const f of ['public/js/gobes-error-text.js', 'public/js/gobes-ui.js']) {
  const sandbox = {
    console, setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: {}, location: { pathname: '/' },
    document: {
      documentElement: { dataset: {}, style: {}, classList: { toggle() {} },
        setAttribute() {}, getAttribute: () => 'dim' },
      addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
      createElement: () => ({ style: {}, classList: { add() {} }, setAttribute() {} }),
      head: { appendChild() {} }, body: null, readyState: 'complete',
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} },
    requestAnimationFrame: fn => fn(),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(f), sandbox);
  const t = sandbox.gobesErrorText;
  ok(typeof t === 'function', `10 fixture ${f} mendefinisikan gobesErrorText`);
  ok(t(new Error('Failed to fetch')).includes('Koneksi ke server gagal'),
    `10 fixture ${f} Failed to fetch -> Indonesia`);
  ok(t(new Error('User denied Geolocation')).includes('izin lokasi ditolak'),
    `10 fixture ${f} GPS ditolak -> Indonesia`);
  ok(t(new Error('Timeout expired')).includes('terlalu lama'),
    `10 fixture ${f} timeout -> Indonesia`);
  ok(t(new Error("Unexpected token '<', \"<html>\" is not valid JSON"))
      .includes('Jawaban server belum terbaca'),
    `10 fixture ${f} JSON rusak -> Indonesia`);
  ok(t(new Error('Saldo tidak cukup')) === 'Saldo tidak cukup',
    `10 fixture ${f} pesan server Indonesia dipertahankan`);
  ok(t(null, 'Gagal memuat') === 'Gagal memuat' &&
     t(new Error('')) === 'Terjadi kesalahan — coba lagi.',
    `10 fixture ${f} fallback galat kosong`);
}

// ── EJS compile semua views + sintaks JS inline ─────────────────────
let ejs = null;
try { ejs = require('ejs'); } catch (e) {
  try { ejs = require(path.join(root, '../../local-test/node_modules/ejs')); }
  catch (e2) { /* dicatat gagal di bawah */ }
}
ok(!!ejs, 'modul ejs tersedia untuk compile views');
if (ejs) {
  const bad = [];
  for (const f of viewFiles) {
    try { ejs.compile(read(f), { filename: path.join(root, f) }); }
    catch (e) { bad.push(`${f}: ${e.message}`); }
  }
  ok(bad.length === 0, `EJS compile ${viewFiles.length} views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
{
  const bad = [];
  let blocks = 0;
  for (const f of viewFiles) {
    const s = read(f);
    const re = /<script(?![^>]*\bsrc=)(?![^>]*type="(?:application\/json|text\/template)")[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(s))) {
      const code = m[1].replace(/<%[-=]?[\s\S]*?%>/g, '0')
        .replace(/<%#[\s\S]*?%>/g, '');
      if (!code.trim()) continue;
      blocks++;
      try { new vm.Script(code); } catch (e) { bad.push(`${f}: ${e.message}`); }
    }
  }
  ok(bad.length === 0, `sintaks JS inline ${blocks} blok views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
for (const f of ['public/js/gobes-error-text.js', 'public/js/gobes-ui.js']) {
  let good = true;
  try { new vm.Script(read(f)); } catch (e) { good = false; console.error(e.message); }
  ok(good, `sintaks JS ${f}`);
}

// ── Regresi putaran 17 tampilan ─────────────────────────────────────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran17-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit17 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit17 tampilan semua lulus');
}

console.log(`\n${n} pemeriksaan audit18 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
