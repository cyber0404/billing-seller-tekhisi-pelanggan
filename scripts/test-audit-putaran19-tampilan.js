'use strict';
/**
 * Audit putaran 19 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Token tema publik/admin (kontras WCAG dihitung), geometri cetak A4
 * stiker ONU, pratinjau HP, host tombol tema navbar dashboard,
 * EJS compile semua views, sintaks JS inline, regresi putaran 18.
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
// role-* (theme_bootstrap) di panel/panel2: p-name/p-chip=teks,
// p-sub/footer-cs/error-credit=muted, donate sukses, chip Nonaktif bahaya.
for (const [theme, panel, panel2, text, muted, success, danger] of [
  ['Terang', '#fffdf7', '#ede8da', '#1e293b', '#52637a', '#166534', '#991b1b'],
  ['Redup', '#24334d', '#2d405f', '#eef4fb', '#b8c7da', '#86efac', '#fecaca'],
  ['Gelap', '#111a2e', '#1a2742', '#e8eef7', '#a7b8cc', '#4ade80', '#fca5a5'],
]) {
  for (const [fg, name] of [[text, 'role-text'], [muted, 'role-muted'],
    [success, 'role-success'], [danger, 'role-danger']]) {
    for (const [bg, bgName] of [[panel, 'panel'], [panel2, 'panel2']]) {
      ok(contrast(fg, bg) >= 4.5,
        `kontras ${name} ${theme} di ${bgName} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
    }
  }
}
// *-text admin (admin.css) di bg2/bg3: status JS agents/mikrotik.
for (const [theme, bg2, bg3, success, danger, info] of [
  ['Terang', '#fffdf7', '#ede8da', '#166534', '#991b1b', '#075985'],
  ['Redup', '#24334d', '#2d405f', '#86efac', '#fecaca', '#bae6fd'],
  ['Gelap', '#111a2e', '#1a2742', '#4ade80', '#fca5a5', '#7dd3fc'],
]) {
  for (const [fg, name] of [[success, 'success-text'], [danger, 'danger-text'],
    [info, 'info-text']]) {
    for (const [bg, bgName] of [[bg2, 'bg2'], [bg3, 'bg3']]) {
      ok(contrast(fg, bg) >= 4.5,
        `kontras ${name} ${theme} di ${bgName} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
    }
  }
}

// ── 1 p-name/p-sub/p-chip publik token Terang ───────────────────────
const boot = read('views/partials/theme_bootstrap.ejs');
for (const rule of ['.p-name{color:var(--role-text)!important}',
  '.p-sub{color:var(--role-muted)!important}',
  '.p-chip{background:var(--role-panel2)!important;color:var(--role-text)!important;border-color:var(--role-border)!important}']) {
  ok(boot.includes(rule), `1 bootstrap token ${rule.slice(0, 42)}`);
}
for (const f of ['views/public_check_billing.ejs', 'views/public_voucher.ejs']) {
  const s = read(f);
  ok(s.includes('color:var(--role-text)') && s.includes('color:var(--role-muted)') &&
     s.includes('background:var(--role-panel2)') &&
     !/\.p-name\{[^}]*#f8fafc|\.p-name\{[^}]*color:#f8fafc/.test(s) &&
     !s.includes('color: rgba(226, 232, 240'),
    `1 ${path.basename(f)} p-name/p-sub/p-chip token, tanpa putih keras`);
}
const checkBilling = read('views/public_check_billing.ejs');
ok(checkBilling.includes('color:var(--role-danger)">Nonaktif</span>') &&
   !checkBilling.includes('color:#fca5a5">Nonaktif'),
  '1 chip Nonaktif token role-danger');

// ── 2 onu_stickers: cetak A4 tidak meluber + pratinjau HP + tema ────
const onu = read('views/admin/onu_stickers.ejs');
// Geometri: A4 210x297 margin 6mm => area 198x285; 5x54 + 4x3,5 = 284.
ok(210 - 2 * 6 === 198 && 297 - 2 * 6 === 285 && 5 * 54 + 4 * 3.5 === 284 &&
   284 <= 285, '2 geometri A4: isi 284mm <= area cetak 285mm');
ok(onu.includes('margin: 6mm 6mm') &&
   onu.includes('.print-sheet{width:auto!important;min-height:0!important;height:auto!important;border:none!important}') &&
   onu.includes('.sticker-card{height:54mm!important;min-height:0!important}'),
  '2 cetak lembar selebar area cetak, bukan 210x297mm meluber');
ok(onu.includes('.print-sheet:last-of-type{page-break-after:auto!important;break-after:auto!important}'),
  '2 lembar terakhir tanpa halaman kosong sesudahnya');
ok(onu.includes('html,body{background:#ffffff!important;color:#0f172a!important}'),
  '2 cetak latar putih walau tema layar gelap');
ok(onu.includes('@media screen and (max-width: 860px)') &&
   onu.includes('.print-sheet{width:100%;min-height:0;padding:3mm;margin-bottom:14px}') &&
   onu.includes('.sticker-grid{grid-template-columns:1fr;gap:3mm}') &&
   onu.includes('.sticker-card{height:auto;min-height:54mm}') &&
   onu.includes('.filter-grid{grid-template-columns:1fr}'),
  '2 pratinjau HP satu kolom, lembar tidak meluber 210mm');
ok(onu.includes("include('../partials/theme_bootstrap')") &&
   onu.includes('html[data-theme="light"]{background:#f4f1e8;color-scheme:light}') &&
   onu.includes('background: var(--role-panel, #1e293b)') &&
   onu.includes('color: var(--role-text, #f8fafc)') &&
   onu.includes('background: var(--role-panel2, #0f172a)') &&
   onu.includes('<header class="ctrl-header">'),
  '2 tema layar app-theme + tombol tema di header kontrol');
ok(onu.includes('.sticker-card{border:2px solid #0b5fa5!important;background:#fff!important'),
  '2 stiker hasil cetak tetap putih bersih');

// ── 3 donate status sukses token role-success ───────────────────────
const donate = read('views/donate.ejs');
ok(donate.includes("statusBox.style.color = 'var(--role-success)';") &&
   donate.includes("statusBox.style.borderColor = 'var(--role-success)';") &&
   donate.includes('color:var(--role-success) !important;') &&
   !donate.includes('#34d399') && !donate.includes('#a7f3d0'),
  '3 status donasi terdeteksi token role-success, tanpa hijau pucat keras');

// ── 4 agents/mikrotik warna JS status token ─────────────────────────
for (const f of ['views/admin/agents.ejs', 'views/admin/mikrotik.ejs']) {
  const s = read(f);
  ok(!/\.style\.color\s*=\s*[^;]*'#[0-9a-f]{6}'/i.test(s),
    `4 ${path.basename(f)} tanpa warna status JS hex keras`);
}
const agents = read('views/admin/agents.ejs');
ok(agents.includes("profit > 0 ? 'var(--success-text)'") &&
   agents.includes("'var(--danger-text)'") &&
   agents.includes("msgEl.style.color = 'var(--info-text)';") &&
   (agents.match(/msgEl\.style\.color = 'var\(--success-text\)'/g) || []).length === 2 &&
   (agents.match(/msgEl\.style\.color = 'var\(--danger-text\)'/g) || []).length === 4,
  '4 agents profit/status success-danger-info-text');
const mikrotik = read('views/admin/mikrotik.ejs');
ok(mikrotik.includes("btn.style.color = 'var(--success-text)';") &&
   mikrotik.includes("btn.style.color = 'var(--danger-text)';") &&
   mikrotik.includes('color:var(--success-text)'),
  '4 mikrotik tombol auto-refresh success/danger-text selaras awal');

// ── 5 tombol tema dashboard pelanggan host navbar ───────────────────
ok(boot.includes("document.querySelector('.navbar .container,"),
  '5 host tombol tema mencakup navbar dashboard pelanggan');
ok(boot.includes('.navbar .container{flex-wrap:wrap;row-gap:8px}'),
  '5 navbar membungkus di HP, tombol tema tidak meluber');
const dash = read('views/dashboard.ejs');
ok(dash.includes('<nav class="navbar navbar-dark shadow-sm">') &&
   dash.includes('<div class="container d-flex justify-content-between align-items-center">') &&
   dash.includes("include('partials/theme_bootstrap')") &&
   !dash.includes('<header'),
  '5 dashboard hanya punya navbar (host lama header tidak ada)');

// ── 6 footer-cs/error-credit muted + print_invoice media HP ────────
ok(boot.includes('.footer-cs,.error-credit,') &&
   boot.includes('{color:var(--role-muted)!important}'),
  '6 bootstrap footer-cs/error-credit ikut muted');
ok(read('views/app_connect.ejs').includes('color: var(--role-muted);') &&
   !read('views/app_connect.ejs').includes('color: #a8b8cc;'),
  '6 footer-cs sumber token role-muted');
ok(read('views/error.ejs').includes('.error-credit { margin-top: 22px; color: var(--role-muted);') &&
   !read('views/error.ejs').includes('color: #94a3b8; font-size: 13px'),
  '6 error-credit sumber token role-muted');
const invoice = read('views/admin/print_invoice.ejs');
ok(invoice.includes('@media screen and (max-width: 640px)') &&
   invoice.includes('.billing-grid, .bottom-layout { grid-template-columns: 1fr; gap: 12px; }') &&
   invoice.includes('.invoice-header { flex-direction: column; gap: 12px; }') &&
   invoice.includes('.items-table-container { overflow-x: auto; }') &&
   invoice.includes('.items-table th { width: auto !important; }') &&
   invoice.includes('.invoice-footer { flex-direction: column; align-items: stretch; gap: 18px; }') &&
   invoice.includes('.print-controls { left: 12px; right: 12px;') &&
   invoice.includes('.btn-action { flex: 1; min-height: 48px;'),
  '6 print_invoice pratinjau HP satu kolom + tabel/tombol tidak terpotong');
ok(invoice.includes('@media print {') && invoice.includes('margin: 8mm 10mm;'),
  '6 print_invoice cetak A4 tetap seperti semula');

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

// ── Regresi putaran 18 tampilan ─────────────────────────────────────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran18-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit18 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit18 tampilan semua lulus');
}

console.log(`\n${n} pemeriksaan audit19 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
