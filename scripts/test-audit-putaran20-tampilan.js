'use strict';
/**
 * Audit putaran 20 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Token tema donasi/admin/publik (kontras WCAG dihitung), angka
 * belum terbaca bukan 0 palsu (helper dijalankan di DOM tiruan),
 * grid HP kecil, Created by Cyber 004 semua permukaan termasuk
 * cetak (geometri MKS/stiker tetap), tombol cetak faktur HP,
 * label stiker Indonesia, navbar pelanggan, EJS compile semua
 * views, sintaks JS inline, regresi putaran 19 (menjalankan 18).
 * Bukan bukti HP/printer fisik.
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

// ── Kontras WCAG token yang dipakai perbaikan ini ───────────────────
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
const mix = (fg, bg, pct) => '#' + [0, 2, 4].map(i => {
  const a = parseInt(fg.slice(1 + i, 3 + i), 16);
  const b = parseInt(bg.slice(1 + i, 3 + i), 16);
  return Math.round(a * pct + b * (1 - pct)).toString(16).padStart(2, '0');
}).join('');
// role-* (theme_bootstrap) di panel/panel2/bg: donasi accent/warning/
// violet, pub-foot violet, code accent, placeholder muted, saldo success.
for (const [theme, bg, panel, panel2, accent, warning, violet, muted, success] of [
  ['Terang', '#f4f1e8', '#fffdf7', '#ede8da', '#1d4ed8', '#92400e', '#5b21b6', '#52637a', '#166534'],
  ['Redup', '#1c2739', '#24334d', '#2d405f', '#7dd3fc', '#fde68a', '#ddd6fe', '#b8c7da', '#86efac'],
  ['Gelap', '#0b1220', '#111a2e', '#1a2742', '#7dd3fc', '#fbbf24', '#c4b5fd', '#a7b8cc', '#4ade80'],
]) {
  for (const [fg, name] of [[accent, 'role-accent'], [warning, 'role-warning'],
    [violet, 'role-violet'], [muted, 'role-muted'], [success, 'role-success']]) {
    for (const [surface, sName] of [[bg, 'bg'], [panel, 'panel'], [panel2, 'panel2']]) {
      ok(contrast(fg, surface) >= 4.5,
        `kontras ${name} ${theme} di ${sName} ${contrast(fg, surface).toFixed(2)} >= 4,5`);
    }
  }
  // step-num: violet di color-mix violet 16% panel.
  ok(contrast(violet, mix(violet, panel, 0.16)) >= 4.5,
    `kontras step-num ${theme} ${contrast(violet, mix(violet, panel, 0.16)).toFixed(2)} >= 4,5`);
}
// *-text admin (admin.css) di bg2/bg3 + ikon peta color-mix 14% bg2.
for (const [theme, bg2, bg3, text, danger, warning, accent, success] of [
  ['Terang', '#fffdf7', '#ede8da', '#1e293b', '#991b1b', '#92400e', '#1d4ed8', '#166534'],
  ['Redup', '#24334d', '#2d405f', '#eef4fb', '#fecaca', '#fde68a', '#7dd3fc', '#86efac'],
  ['Gelap', '#111a2e', '#1a2742', '#e8eef7', '#fca5a5', '#fbbf24', '#7dd3fc', '#4ade80'],
]) {
  for (const [fg, name] of [[text, 'text'], [danger, 'danger-text'],
    [warning, 'warning-text'], [accent, 'accent-text'], [success, 'success-text']]) {
    for (const [surface, sName] of [[bg2, 'bg2'], [bg3, 'bg3'],
      [mix(fg, bg2, 0.14), 'mix14-bg2']]) {
      ok(contrast(fg, surface) >= 4.5,
        `kontras ${name} ${theme} di ${sName} ${contrast(fg, surface).toFixed(2)} >= 4,5`);
    }
  }
}
// Cetak putih: st-notice, footer kredit laporan/stiker.
for (const [fg, bg, name] of [['#475569', '#ffffff', 'st-notice di stiker putih'],
  ['#475569', '#f8fafc', 'label stiker'], ['#64748b', '#f8fafc', 'qr-sub stiker']]) {
  ok(contrast(fg, bg) >= 4.5, `kontras ${name} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
}

// ── 1 donasi token + bootstrap varian spasi ─────────────────────────
const donate = read('views/donate.ejs');
ok(donate.includes('color: var(--role-accent);') &&
   donate.includes('color: var(--role-warning); font-weight: 800;') &&
   donate.includes('background: var(--role-panel2);\n      border: 2px dashed var(--role-warning);') &&
   donate.includes('color: var(--role-warning);\n      letter-spacing: 2px;') &&
   donate.includes('color: var(--role-violet);\n      font-weight: 800;') &&
   !donate.includes('color: #93c5fd') && !donate.includes('color: #fbbf24') &&
   !donate.includes('      color: #818cf8') && !donate.includes('color:#a5b4fc'),
  '1 donasi status/kode/step/footer token, tanpa teks pucat keras');
const boot = read('views/partials/theme_bootstrap.ejs');
for (const hex of ['#93c5fd', '#fbbf24', '#818cf8', '#a5b4fc', '#7dd3fc',
  '#34d399', '#fca5a5', '#fde047']) {
  ok(boot.includes(`[style*="color:${hex}"]`) && boot.includes(`[style*="color: ${hex}"]`),
    `1 bootstrap override Terang ${hex} tanpa + dengan spasi`);
}
ok(boot.includes('.pub-foot a{color:var(--role-violet)!important}') &&
   boot.includes('code{color:var(--role-accent)}'),
  '6/7 bootstrap jaring pengaman pub-foot a + code token');

// ── 2 admin onu_provision RX/TX + peta token ────────────────────────
const onuProv = read('views/admin/onu_provision.ejs');
ok(onuProv.includes("parseFloat(onu.rx) < -27 ? 'var(--danger-text)' : 'var(--text)'") &&
   !onuProv.includes("'#fca5a5'") && !onuProv.includes("'#e2e8f0'"),
  '2 RX/TX onu_provision danger-text/text, bukan putih di Terang');
const map = read('views/admin/map.ejs');
ok(map.includes('color: var(--danger-text); font-weight: 700;') &&
   map.includes('color:var(--danger-text); font-size:10px') &&
   map.includes('.msc-d { background: color-mix(in srgb, var(--danger-text) 14%, var(--bg2)); color: var(--danger-text); }') &&
   map.includes('.map-search-clear:hover { color: var(--danger-text); }') &&
   map.includes('color: var(--warning-text); font-weight: 700;') &&
   !/color:\s*#ef4444/.test(map),
  '2 peta tanpa teks #ef4444 kecil, token danger/warning-text');
ok(read('views/admin/map_mobile.ejs').includes('.sc-iso .val { color: #FCA5A5; }'),
  '2 peta HP nilai isolir merah muda terbaca di panel gelap');

// ── 3 placeholder dashboard token ───────────────────────────────────
const dash = read('views/dashboard.ejs');
ok(dash.includes('color: var(--role-muted, #cbd5e1) !important; /* Placeholder ikut tema') &&
   !dash.includes('color: #cbd5e1 !important; /* Ultra-clear') &&
   dash.includes('color: var(--role-text, #ffffff) !important;') &&
   dash.includes('background: var(--role-panel2, rgba(30, 41, 59, 0.95)) !important;'),
  '3 placeholder/form dashboard token tema, tidak menang atas bootstrap Terang');

// ── 4 angka belum terbaca bukan 0 palsu ─────────────────────────────
const mikrotik = read('views/admin/mikrotik.ejs');
ok(['pppoe-online-count', 'pppoe-offline-count', 'total-secrets-count',
  'hotspot-online-count', 'total-hotspot-count']
  .every(id => new RegExp(`id="${id}"[^>]*>--</div>`).test(mikrotik)) &&
   !mikrotik.includes("innerText = '0'") &&
   mikrotik.includes('markPppoeUnread(msg);') &&
   mikrotik.includes('markPppoeUnread(gobesErrorText(err, I18N.loadFailed));') &&
   mikrotik.includes("pppoeStatsLoaded ? '0' : '--'") &&
   mikrotik.includes("hotspotStatsLoaded ? '0' : '--'"),
  '4 kartu PPPoE/Hotspot awal + gagal --/belum terbaca, modal ikut jujur');
const orders = read('views/admin/vouchers_orders.ejs');
ok(orders.includes('id="stat-total" title="Statistik belum terbaca">--</div>') &&
   orders.includes('id="stat-revenue" title="Statistik belum terbaca">Rp --</div>') &&
   orders.includes('id="pagination-info">Memuat data transaksi…</div>') &&
   orders.includes('markStatsUnread(json.error') &&
   orders.includes("markStatsUnread('Statistik tidak dikirim server')") &&
   orders.includes('markStatsUnread(gobesErrorText(err));'),
  '4 statistik voucher online awal + gagal --/Rp --, bukan 0/Rp0');
// Helper dijalankan di DOM tiruan: gagal menulis -- + alasan.
function runHelper(src, name, ids) {
  const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n  \\}`));
  if (!m) return null;
  const els = {};
  for (const id of ids) els[id] = { innerText: '0', title: '' };
  const sandbox = { document: { getElementById: id => els[id] || null } };
  vm.createContext(sandbox);
  vm.runInContext(m[0] + `\n${name}('router tidak menjawab');`, sandbox);
  return els;
}
{
  const els = runHelper(mikrotik, 'markPppoeUnread',
    ['pppoe-online-count', 'pppoe-offline-count', 'total-secrets-count']);
  ok(!!els && Object.values(els).every(e => e.innerText === '--' &&
    e.title === 'PPPoE belum terbaca: router tidak menjawab'),
    '4 markPppoeUnread DOM tiruan: -- + alasan');
  const els2 = runHelper(orders, 'markStatsUnread',
    ['stat-total', 'stat-revenue', 'stat-fulfilled', 'stat-pending', 'pagination-info']);
  ok(!!els2 && els2['stat-total'].innerText === '--' &&
    els2['stat-revenue'].innerText === 'Rp --' &&
    els2['pagination-info'].innerText === 'Data belum terbaca',
    '4 markStatsUnread DOM tiruan: --/Rp -- + data belum terbaca');
}
for (const f of walkFiles('views', '.ejs')) {
  ok(!/sc-val"[^>]*>(0|Rp 0)<\/div>/.test(read(f)),
    `4 ${f} tanpa kartu statistik awal 0 palsu`);
}

// ── 5 grid HP kecil responsif ───────────────────────────────────────
ok(read('views/admin/routers.ejs').includes('minmax(min(100%,360px), 1fr)') &&
   read('views/admin/acs_device.ejs').includes('minmax(min(100%,320px), 1fr)') &&
   read('views/admin/ap_voucher.ejs').includes('minmax(min(100%,320px),1fr)'),
  '5 routers/acs_device/ap_voucher grid min(100%,...) tidak terpotong HP kecil');
for (const f of walkFiles('views', '.ejs')) {
  const bad = [...read(f).matchAll(/minmax\((\d+)px,/g)]
    .filter(m => Number(m[1]) >= 240);
  ok(bad.length === 0, `5 ${f} tanpa minmax >=240px tanpa min(100%,...)`);
}

// ── 6/7 footer publik + code token sumber ───────────────────────────
for (const f of ['views/public_check_billing.ejs', 'views/public_voucher.ejs',
  'views/qris_static.ejs']) {
  const s = read(f);
  ok(s.includes('.pub-foot{color:var(--role-muted);') &&
     s.includes('.pub-foot a{color:var(--role-violet);') &&
     !s.includes('#a5b4fc'),
    `6 ${path.basename(f)} pub-foot muted/violet token`);
}
for (const f of ['views/privacy.ejs', 'views/about.ejs', 'views/contact.ejs',
  'views/tos.ejs']) {
  const s = read(f);
  ok(s.includes('code { color: var(--role-accent);') && !s.includes('code { color: #7dd3fc;'),
    `7 ${path.basename(f)} code token role-accent`);
}

// ── 8 Created by Cyber 004 semua permukaan ──────────────────────────
for (const f of ['views/dashboard.ejs', 'views/customer/topup.ejs',
  'views/agent/dashboard.ejs', 'views/collector/dashboard.ejs',
  'views/tech/partials/bottom_nav.ejs', 'views/agent/login.ejs',
  'views/collector/login.ejs', 'views/collector/attendance.ejs',
  'views/tech/login.ejs', 'views/admin/print_invoice.ejs',
  'views/admin/print_payslip.ejs', 'views/admin/print_vouchers.ejs',
  'views/admin/reports_print.ejs', 'views/agent/print_thermal_invoice.ejs',
  'views/agent/print_thermal_voucher.ejs', 'views/collector/print_thermal.ejs',
  'views/admin/onu_stickers.ejs']) {
  ok(read(f).includes('Created by Cyber 004'), `8 ${f} ada Created by Cyber 004`);
}
ok(read('views/tech/dashboard.ejs').includes("include('partials/bottom_nav')") &&
   read('views/tech/partials/bottom_nav.ejs').includes('Created by Cyber 004'),
  '8 dashboard teknisi dapat kredit lewat nav bawah bersama');
// Cetak voucher: bawaan kartu + builtin simple/minimal + preset editor.
ok(read('views/admin/print_vouchers.ejs').includes('• Created by Cyber 004</div>') &&
   (read('routes/adminPortal.js').match(/Created by Cyber 004/g) || []).length >= 4 &&
   (read('views/admin/vouchers.ejs').match(/Created by Cyber 004/g) || []).length >= 4,
  '8 cetak voucher kartu/builtin/preset ada kredit kecil');
// MKS: 32 kartu, geometri tetap, kredit di bar footer yang sama.
{
  const { renderMikhmonPrint } = require(path.join(root, 'utils/mikhmonPrintTemplate'));
  const html = renderMikhmonPrint({
    batch: { price: 2500, validity: '7h' },
    vouchers: Array.from({ length: 32 }, (_, i) => ({ code: 'c' + i, password: 'c' + i })),
    qrByCode: {},
  });
  ok((html.match(/class="mks-card"/g) || []).length === 32 &&
     (html.match(/Created by Cyber 004/g) || []).length === 32 &&
     html.includes('grid-template-columns:repeat(4,49.25mm)') &&
     html.includes('grid-auto-rows:35mm') &&
     html.includes('.mks-card{width:49.25mm;height:35mm') &&
     html.includes('.mks-footer{height:4mm'),
    '8 MKS 32 voucher kredit per kartu, geometri A4 49,25x35mm tetap');
  ok(4 * 49.25 + 3 === 200 && 8 * 35 + 7 === 287,
    '8 geometri MKS 200x287mm dalam area cetak margin 5mm');
}

// ── 9 tombol cetak faktur HP 2 kolom ────────────────────────────────
const invoice = read('views/admin/print_invoice.ejs');
ok(invoice.includes('.print-controls { left: 12px; right: 12px;') &&
   invoice.includes('display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px;') &&
   invoice.includes('.btn-action { flex: 1; min-height: 48px;') &&
   invoice.includes('.btn-action:last-child { grid-column: 1 / -1; }') &&
   invoice.includes('.invoice-wrapper { margin: 10px 10px calc(188px + env(safe-area-inset-bottom));'),
  '9 print_invoice HP tombol 2 kolom >=44px, isi tidak tertutup bar');
ok((invoice.match(/class="btn-action/g) || []).length === 5,
  '9 print_invoice tetap 5 tombol (4 tanpa WA) tidak ada fungsi hilang');

// ── 10 stiker ONU label Indonesia + notice + geometri ───────────────
const onu = read('views/admin/onu_stickers.ejs');
ok(onu.includes('Cetak Stiker Modem / ONU (Ukuran Kartu Nama)') &&
   onu.includes('Templat Kosong (Stok Teknisi Lapangan)') &&
   onu.includes('Data Pelanggan (Per Pelanggan)') &&
   onu.includes('Sambung Otomatis ke Server') &&
   onu.includes('PINDAI DI APLIKASI') &&
   !onu.includes('Name Tag Size') && !onu.includes('Template Blank') &&
   !onu.includes('Personalized') && !onu.includes('Auto-koneksi'),
  '10 stiker label Indonesia rapi, tanpa Inggris temuan');
ok(onu.includes('.st-notice {\n      color: #475569;\n      font-size: 6.5px;') &&
   onu.includes('Tempel pada Modem • Created by Cyber 004') &&
   onu.includes('margin: 6mm 6mm') &&
   onu.includes('.sticker-card{height:54mm!important;min-height:0!important}') &&
   onu.includes('.sticker-grid{grid-template-columns:repeat(2,1fr)!important;gap:3.5mm!important}'),
  '10 st-notice kontras + kredit sebaris, geometri cetak A4 tetap');

// ── 11 navbar dashboard pelanggan HP kecil ──────────────────────────
ok(dash.includes('class="d-flex align-items-center gap-2 navbar-actions"') &&
   dash.includes('.navbar-actions { flex-wrap: wrap; justify-content: flex-end; row-gap: 8px; }') &&
   dash.includes('@media (max-width: 640px)') &&
   dash.includes('.navbar-brand { font-size: 15px; min-width: 0; gap: 8px; }') &&
   dash.includes('.navbar-actions .btn { min-height: 44px;') &&
   dash.includes('.notif-bell-btn { width: 44px; height: 44px; flex: 0 0 auto; }') &&
   dash.includes('.navbar .gobes-role-theme-btn { margin-left: auto; }') &&
   dash.includes('id="btn-install-pwa-dash"') &&
   dash.includes('action="/customer/reconnect"') &&
   dash.includes('action="/customer/logout"') &&
   dash.includes('onclick="openNotifDrawer()"'),
  '11 navbar HP membungkus rapi, tema/aksi/saldo/lonceng tetap ada');

// ── EJS compile semua views + sintaks JS inline ─────────────────────
const viewFiles = walkFiles('views', '.ejs');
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
// Sintaks berkas JS yang disentuh.
for (const f of ['utils/mikhmonPrintTemplate.js', 'routes/adminPortal.js']) {
  let good = true;
  try { new vm.Script(read(f), { filename: f }); } catch (e) { good = false; }
  ok(good, `sintaks ${f}`);
}

// ── Regresi putaran 19 tampilan (menjalankan 18 di dalamnya) ────────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran19-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit19 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit19 tampilan semua lulus');
}

console.log(`\n${n} pemeriksaan audit20 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
