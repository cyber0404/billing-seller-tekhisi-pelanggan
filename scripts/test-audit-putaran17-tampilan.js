'use strict';
/**
 * Audit putaran 17 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Kontras dihitung (WCAG), sapuan hex/token, tema antarhalaman,
 * cetak, grafik, pesan galat + desimal Indonesia, regresi putaran 16.
 * Bukan bukti HP fisik.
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
function mixBlack(hex, keep) { // color-mix(in srgb, hex keep%, #000)
  const h = hex.replace('#', '');
  return '#' + [0, 2, 4].map(i =>
    Math.round(parseInt(h.slice(i, i + 2), 16) * keep)
      .toString(16).padStart(2, '0')).join('');
}
const pairs = [];
for (const [theme, bg, panel, panel2, text, muted, accent, success, warning, danger, violet] of [
  ['Terang', '#f4f1e8', '#fffdf7', '#ede8da', '#1e293b', '#52637a', '#1d4ed8', '#166534', '#92400e', '#991b1b', '#5b21b6'],
  ['Redup', '#1c2739', '#24334d', '#2d405f', '#eef4fb', '#b8c7da', '#7dd3fc', '#86efac', '#fde68a', '#fecaca', '#ddd6fe'],
  ['Gelap', '#0b1220', '#111a2e', '#1a2742', '#e8eef7', '#a7b8cc', '#7dd3fc', '#4ade80', '#fbbf24', '#fca5a5', '#c4b5fd'],
]) {
  for (const [fg, name] of [[text, 'teks'], [muted, 'muted'], [accent, 'aksen'],
    [success, 'sukses'], [warning, 'peringatan'], [danger, 'bahaya'], [violet, 'ungu']]) {
    pairs.push([fg, panel, `${name} ${theme} di panel`]);
    pairs.push([fg, panel2, `${name} ${theme} di panel2`]);
  }
  pairs.push([text, bg, `teks ${theme} di latar`]);
}
for (const accent2 of ['#2563eb', '#0f766e', '#15803d', '#c2410c', '#7e22ce']) {
  pairs.push(['#ffffff', accent2, `putih di primary-strong awal ${accent2}`]);
  pairs.push(['#ffffff', mixBlack(accent2, 0.68), `putih di primary-strong akhir ${accent2}`]);
}
for (const bg of ['#b45309', '#9a3412', '#0369a1', '#075985', '#1d4ed8', '#92400e', '#b91c1c', '#15803d']) {
  pairs.push(['#ffffff', bg, `putih di tombol/lencana ${bg}`]);
}
pairs.push(['#1d4ed8', '#dbeafe', 'nav aktif Terang']);
pairs.push(['#c7d2fe', '#2a3350', 'nav aktif Gelap/Redup di tint indigo']);
for (const [fg, bg, label] of pairs) {
  ok(contrast(fg, bg) >= 4.5, `kontras ${label} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
}

// ── 1+2+3 theme_bootstrap: hero/kartu/stat/gauge/saldo, variabel lama,
//    nav aktif, dialog ───────────────────────────────────────────────
const boot = read('views/partials/theme_bootstrap.ejs');
for (const cls of ['.hero-banner', '.bill-hero-card', '.stat-card', '.stat-value',
  '.traffic-gauge-value', '.balance-card', '.balance-info h2', '.history-card',
  '.invoice-table tbody td', '.action-label', '.modal-content', '.customer-bottom-nav']) {
  ok(boot.includes(cls), `1 bootstrap override ${cls}`);
}
for (const v of ['--bg:var(--role-bg)', '--panel:var(--role-panel)',
  '--panel2:var(--role-panel2)', '--text:var(--role-text)',
  '--muted:var(--role-muted)', '--border:var(--role-border)']) {
  ok(boot.includes(v), `2 variabel lama didefinisi ulang ${v}`);
}
ok(boot.includes('html[data-theme="light"]') && boot.includes('html[data-theme="dim"]'),
  '2 variabel per tema Terang/Redup/Gelap');
ok(boot.includes('.bn-item.active') && boot.includes('.bni.active') &&
   boot.includes('html[data-theme="light"] .bn-item.active'),
  '2 nav aktif seller/kolektor terbaca semua tema');
ok(boot.includes('html[data-theme="light"] .btn-close-white{filter:none'),
  '3 btn-close-white tidak hilang di Terang');
const adminCss = read('public/css/admin.css');
ok(adminCss.includes('html[data-theme="light"] .btn-close-white{filter:none'),
  '3 btn-close-white admin Terang');
ok(boot.includes('.modal-content') && boot.includes('background-color:var(--role-panel)!important'),
  '3 modal teknisi/pelanggan ikut panel tema (bukan gelap-di-gelap)');

// ── 4 Admin Terang: teks cerah keras bernama + sapuan hex ke token ──
const bright = /(?<![-\w])color\s*:\s*(#38bdf8|#7dd3fc|#60a5fa|#93c5fd|#3b82f6|#0ea5e9|#0284c7|#4ade80|#22c55e|#10b981|#16a34a|#34d399|#86efac|#bbf7d0|#ef4444|#f87171|#fca5a5|#fecaca|#f59e0b|#d97706|#fbbf24|#fde68a|#818cf8|#a5b4fc|#c4b5fd|#a78bfa|#a855f7|#94a3b8|#cbd5e1|#f8fafc|#e2e8f0|#f1f5f9)\b/i;
for (const f of ['customers', 'olts', 'agents', 'vouchers_orders', 'mikrotik', 'acs']) {
  ok(!bright.test(read(`views/admin/${f}.ejs`)), `4 ${f} tanpa teks cerah keras`);
}
const sweepScope = walkFiles('views/admin', '.ejs').filter(f =>
  !/print_|_print\.ejs|onu_stickers|mikrotik_display|\/map\.ejs|map_mobile/.test(f));
const sweepBad = sweepScope.filter(f => bright.test(read(f)));
ok(sweepBad.length === 0,
  '4 sapuan hex teks cerah views/admin (kecuali cetak/NOC/peta) kosong' +
  (sweepBad.length ? ': ' + sweepBad.join(', ') : ''));

// ── 5 Putih di var(--primary) Gelap/Redup ───────────────────────────
for (const f of ['voice_assistant', 'acs', 'dashboard', 'acs_device', 'whatsapp_live_chat']) {
  const s = read(`views/admin/${f}.ejs`);
  ok(!/background\s*:\s*var\(--primary\)/.test(s), `5 ${f} latar bukan var(--primary) terang`);
  ok(s.includes('var(--primary-strong)'), `5 ${f} memakai gradien gelap primary-strong`);
}
ok(adminCss.includes('--primary-strong:linear-gradient(135deg,var(--gobes-accent2'),
  '5 token --primary-strong gradien gelap di admin.css');

// ── 6 Tema antarhalaman: satu kunci + migrasi + tombol + otomatis ──
ok(boot.includes("localStorage.getItem('app-theme')") &&
   boot.includes("localStorage.getItem('gobesnet_portal_theme')") &&
   boot.includes("localStorage.removeItem('gobesnet_portal_theme')") &&
   boot.includes("localStorage.setItem('app-theme',t)"),
  '6 bootstrap satu kunci app-theme, kunci lama dimigrasi lalu dihapus');
for (const f of ['views/login.ejs', 'views/isolated.ejs']) {
  const s = read(f);
  ok(!/setItem\('gobesnet_portal_theme'/.test(s) && s.includes("setItem('app-theme'"),
    `6 ${f} hanya menulis app-theme`);
}
ok(boot.includes('gobes-role-theme-btn') && boot.includes('gobesToggleRoleTheme') &&
   boot.includes('Asia/Jakarta') && boot.includes('AUTO_DEFAULT'),
  '6 tombol tema portal peran + otomatis jam WIB');
for (const f of ['views/dashboard.ejs', 'views/customer/topup.ejs',
  'views/customer/ticket_chat.ejs', 'views/agent/dashboard.ejs', 'views/agent/login.ejs']) {
  ok(read(f).includes('theme_bootstrap'), `6 ${f} ikut tema bersama + tombol`);
}
for (const f of ['views/collector/dashboard.ejs', 'views/collector/attendance.ejs',
  'views/collector/login.ejs', 'views/tech/login.ejs', 'views/tech/partials/header.ejs']) {
  ok(/theme_bootstrap[^%]*autoDefault: true/.test(read(f)),
    `6 ${f} teknisi/kolektor otomatis jam WIB`);
}
const chat = read('views/customer/ticket_chat.ejs');
ok(chat.includes("pending:'Menunggu'") && chat.includes('Status belum terbaca') &&
   !chat.includes('<%= ticket.status %>'),
  '6 ticket_chat status Indonesia, asing bukan mentah');
ok(chat.includes("'Pengirim belum terbaca'") &&
   chat.includes("m.senderRole === 'admin' ? 'Admin'"),
  '6 ticket_chat pengirim tak dikenal bukan Admin');
ok(chat.includes('var(--role-panel)') && chat.includes('theme_bootstrap'),
  '6 ticket_chat ikut tema');

// ── 7 Status tiket teknisi web ──────────────────────────────────────
const badge = read('views/tech/partials/ticket_status_badge.ejs');
ok(badge.includes("pending:'Menunggu — bisa dilanjutkan'") &&
   badge.includes('Status belum terbaca') && !badge.includes('(pending)'),
  '7 lencana pending Indonesia, asing belum terbaca');
for (const f of ['views/tech/dashboard.ejs', 'views/tech/pool.ejs', 'views/tech/history.ejs']) {
  ok(read(f).includes('ticket_status_badge'), `7 ${f} memakai lencana status bersama`);
}
const techHeader = read('views/tech/partials/header.ejs');
for (const cls of ['.badge-pending', '.badge-unknown', '.badge-closed', '.badge-cancelled']) {
  ok(techHeader.includes(cls) && techHeader.includes('var(--role-'),
    `7 gaya lencana ${cls} token tema (tidak pudar)`);
}

// ── 8 HP kecil nav + zoom ───────────────────────────────────────────
ok(boot.includes('@media(max-width:480px)') &&
   boot.includes('.bn-item{flex-direction:column!important'),
  '8 nav seller HP kecil ikon di atas label');
const custNav = read('views/partials/customer_bottom_nav.ejs');
ok(custNav.includes('var(--role-panel') && custNav.includes('var(--role-accent') &&
   !custNav.includes('rgba(15, 23, 42, 0.95)'),
  '8 customer-bottom-nav ikut tema');
const zoomBad = walkFiles('views', '.ejs').filter(f =>
  /user-scalable\s*=\s*no/.test(read(f)) &&
  !/map_mobile|mikrotik_display/.test(f));
ok(zoomBad.length === 0,
  '8 user-scalable=no hanya peta/NOC' + (zoomBad.length ? ': ' + zoomBad.join(', ') : ''));

// ── 9 Cetak ─────────────────────────────────────────────────────────
const agentPrint = read('views/admin/agent_reports_print.ejs');
ok(agentPrint.includes('@page{size:A4 landscape') &&
   agentPrint.includes('overflow-wrap:anywhere') &&
   agentPrint.includes('tfoot{display:table-row-group}'),
  '9 agent_reports_print landscape + overflow-wrap + tfoot row-group');
for (const f of ['views/agent/print_thermal_invoice.ejs', 'views/agent/print_thermal_voucher.ejs']) {
  const s = read(f);
  ok(s.includes('.row > div { min-width: 0;') && s.includes('word-break: break-word') &&
     s.includes('@media screen { body { padding-top: 52px; }'),
    `9 struk ${path.basename(f)} row min-width0/word-break, tombol tak menimpa`);
}

// ── 10 Grafik tema + sumbu rb/jt + APK ──────────────────────────────
const gobesUi = read('public/js/gobes-ui.js');
ok(gobesUi.includes('gobesChartTheme') && gobesUi.includes('gobesRupiahAxis') &&
   gobesUi.includes("unit=' jt'") && gobesUi.includes("unit=' rb'"),
  '10 helper token grafik + sumbu rb/jt');
for (const f of ['views/admin/reports.ejs', 'views/admin/monitoring.ejs']) {
  const s = read(f);
  ok(s.includes('gobesChartTheme') && s.includes('_ct.muted') && s.includes('_ct.grid'),
    `10 ${path.basename(f)} Chart.js warna token tema`);
}
ok(read('views/admin/reports.ejs').includes('gobesRupiahAxis(v)') &&
   !read('views/admin/reports.ejs').includes("+'k'"),
  '10 sumbu reports rb/jt, bukan k');
const monitor = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
ok(monitor.includes('ThemeManager.palette(context)') &&
   monitor.includes('palette.primary') && monitor.includes('palette.muted'),
  '10 APK TechMonitor grafik warna palet tema');
ok(monitor.includes('scaledDensity') && monitor.includes('measureText(nowLabel)') &&
   !monitor.includes('textSize = 26f') && !monitor.includes('w - 130f'),
  '10 APK label grafik dp/sp terukur, tidak terpotong');

// ── 11 Galat Indonesia + desimal koma ───────────────────────────────
for (const f of ['views/admin/acs.ejs', 'views/admin/agents.ejs', 'views/admin/olts.ejs']) {
  const s = read(f);
  ok(!/\b(err|e)\.message\b/.test(s) && s.includes('gobesErrorText('),
    `11 ${path.basename(f)} err.message mentah dipetakan Indonesia`);
}
const soundbox = read('public/js/soundbox.js');
ok(!soundbox.includes("alert('Error: ' + e.message)") &&
   soundbox.includes("alert('Gagal tes soundbox: ' + gobesErrorText(e,"),
  '11 soundbox.js Failed to fetch dipetakan Indonesia');
ok(gobesUi.includes('gobesErrorText') && gobesUi.includes('Koneksi ke server gagal'),
  '11 helper gobesErrorText memetakan Failed to fetch');
const loc = read('android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt');
ok(loc.includes('Locale("id", "ID"), "%.1f km"') && !loc.includes('Locale.US'),
  '11 TechLocationService desimal jarak koma (Locale id)');
ok(read('views/admin/customers.ejs').includes(".toFixed(1).replace('.', ',')") &&
   read('views/admin/customers.ejs').includes(".toFixed(2).replace('.', ',')"),
  '11 customers ukuran berkas desimal koma');
ok(read('views/admin/reports_print.ejs').includes(".toFixed(1).replace('.', ',')"),
  '11 reports_print persen desimal koma');
ok(read('views/dashboard.ejs').includes("value.toFixed(2).replace('.', ',')"),
  '11 dashboard gauge desimal koma');

// Fixture helper gobes-ui dievaluasi (sumbu/galat/desimal).
{
  const store = {};
  const sandbox = {
    console, setTimeout, clearTimeout,
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    },
    navigator: {},
    location: { pathname: '/admin/reports' },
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
  vm.runInContext(gobesUi, sandbox);
  ok(sandbox.gobesRupiahAxis(1500) === 'Rp 1,5 rb', 'fixture sumbu 1500 = Rp 1,5 rb');
  ok(sandbox.gobesRupiahAxis(2500000) === 'Rp 2,5 jt', 'fixture sumbu 2,5jt = Rp 2,5 jt');
  ok(sandbox.gobesRupiahAxis(500) === 'Rp 500', 'fixture sumbu 500 = Rp 500');
  ok(sandbox.gobesErrorText(new Error('Failed to fetch')).includes('Koneksi ke server gagal'),
    'fixture Failed to fetch -> Indonesia');
  ok(sandbox.gobesErrorText(new Error('Saldo tidak cukup')) === 'Saldo tidak cukup',
    'fixture pesan server Indonesia dipertahankan');
  ok(sandbox.gobesDesimalId(1.5, 1) === '1,5', 'fixture desimal 1,5');
  const ct = sandbox.gobesChartTheme();
  ok(!!ct.muted && !!ct.grid && !!ct.accent, 'fixture token grafik tersedia');
}

// ── Sintaks JS/EJS/Kotlin berkas berubah ────────────────────────────
for (const f of ['public/js/gobes-ui.js', 'public/js/soundbox.js']) {
  let good = true;
  try { new vm.Script(read(f)); } catch (e) { good = false; console.error(e.message); }
  ok(good, `sintaks JS ${f}`);
}
let ejs = null;
try { ejs = require('ejs'); } catch (e) { /* dependensi belum terpasang */ }
const changedViews = [
  'views/partials/theme_bootstrap.ejs', 'views/partials/customer_bottom_nav.ejs',
  'views/dashboard.ejs', 'views/customer/topup.ejs', 'views/customer/ticket_chat.ejs',
  'views/agent/dashboard.ejs', 'views/agent/login.ejs',
  'views/collector/dashboard.ejs', 'views/collector/attendance.ejs', 'views/collector/login.ejs',
  'views/tech/partials/header.ejs', 'views/tech/partials/ticket_status_badge.ejs',
  'views/tech/dashboard.ejs', 'views/tech/pool.ejs', 'views/tech/history.ejs', 'views/tech/login.ejs',
  'views/login.ejs', 'views/isolated.ejs',
  'views/admin/customers.ejs', 'views/admin/olts.ejs', 'views/admin/agents.ejs',
  'views/admin/vouchers_orders.ejs', 'views/admin/mikrotik.ejs', 'views/admin/acs.ejs',
  'views/admin/voice_assistant.ejs', 'views/admin/dashboard.ejs',
  'views/admin/acs_device.ejs', 'views/admin/whatsapp_live_chat.ejs',
  'views/admin/reports.ejs', 'views/admin/monitoring.ejs',
  'views/admin/agent_reports_print.ejs', 'views/admin/reports_print.ejs',
  'views/agent/print_thermal_invoice.ejs', 'views/agent/print_thermal_voucher.ejs',
];
if (ejs) {
  for (const f of changedViews) {
    let compiled = true;
    try { ejs.compile(read(f), { filename: path.join(root, f) }); }
    catch (e) { compiled = false; console.error(f, e.message); }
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
for (const f of [
  'android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt',
  'android-app/app/src/main/java/net/gobes/billing/service/TechLocationService.kt',
]) {
  const s = stripKotlin(read(f));
  const pairsMap = { '{': '}', '(': ')', '[': ']' };
  const stack = []; let balanced = true;
  for (const c of s) {
    if (pairsMap[c]) stack.push(pairsMap[c]);
    else if (c === '}' || c === ')' || c === ']') {
      if (stack.pop() !== c) { balanced = false; break; }
    }
  }
  ok(balanced && stack.length === 0, `kurung ${path.basename(f)} seimbang`);
}

// ── Regresi putaran 16 tampilan ─────────────────────────────────────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran16-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit16 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit16 tampilan semua lulus');
}

console.log(`\n${n} pemeriksaan audit17 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
