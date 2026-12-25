'use strict';
/**
 * Audit putaran 21 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Created by Cyber 004 di NOC/peta HP/PDF/struk Bluetooth/cetak
 * umum, HP320 lebar tetap, hover donasi Terang, ruang tombol
 * faktur HP, legenda peta HP320, tema Gelap/Redup/Terang di NOC
 * + peta HP (kontras WCAG dihitung, layout NOC tidak disentuh),
 * label Indonesia, EJS compile, sintaks JS inline, regresi 20
 * (menjalankan 19 di dalamnya). Bukan bukti HP/TV/printer fisik.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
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
// NOC Terang/Redup: teks + aksen di kartu/permukaan/latar tema.
for (const [theme, surfaces, fgs] of [
  ['Terang', ['#fffdf7', '#ede8da', '#f4f1e8'],
    ['#1e293b', '#52637a', '#075985', '#166534', '#1d4ed8', '#6d28d9', '#92400e', '#be123c']],
  ['Redup', ['#24334d', '#1c2739'],
    ['#eef4fb', '#b8c7da', '#7dd3fc', '#86efac', '#93c5fd', '#ddd6fe', '#fde68a', '#fda4af']],
]) {
  for (const fg of fgs) for (const bg of surfaces) {
    ok(contrast(fg, bg) >= 4.5,
      `kontras NOC ${theme} ${fg} di ${bg} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
  }
}
// Panel peta HP tiga tema: teks/muted/aksen di panel + panel2.
for (const [theme, panel, panel2, fgs] of [
  ['Gelap', '#111a2e', '#1a2742', ['#e8eef7', '#a7b8cc', '#7dd3fc', '#4ade80', '#fbbf24', '#fca5a5']],
  ['Redup', '#24334d', '#2d405f', ['#eef4fb', '#b8c7da', '#7dd3fc', '#86efac', '#fde68a', '#fecaca']],
  ['Terang', '#fffdf7', '#ede8da', ['#1e293b', '#52637a', '#1d4ed8', '#166534', '#92400e', '#991b1b']],
]) {
  for (const fg of fgs) for (const bg of [panel, panel2]) {
    ok(contrast(fg, bg) >= 4.5,
      `kontras peta HP ${theme} ${fg} di ${bg} ${contrast(fg, bg).toFixed(2)} >= 4,5`);
  }
}
// Donasi hover: role-text di panel2 (latar preset non-aktif) 3 tema.
for (const [theme, text, panel2] of [
  ['Terang', '#1e293b', '#ede8da'], ['Redup', '#eef4fb', '#2d405f'],
  ['Gelap', '#e8eef7', '#1a2742'],
]) {
  ok(contrast(text, panel2) >= 4.5,
    `kontras hover donasi ${theme} ${contrast(text, panel2).toFixed(2)} >= 4,5`);
}

// ── 1 Created by Cyber 004 semua permukaan temuan ───────────────────
const noc = read('views/admin/mikrotik_display.ejs');
{
  const iBadge = noc.indexOf('class="ticker-badge"');
  const iTrack = noc.indexOf('id="noc-ticker-track"');
  const iCredit = noc.indexOf('<div class="ticker-credit">Created by Cyber 004</div>');
  const iTime = noc.indexOf('id="noc-ticker-time"');
  ok(iBadge > -1 && iBadge < iTrack && iTrack < iCredit && iCredit < iTime,
    '1 kredit NOC di baris ticker: lencana < teks berjalan < kredit < jam');
  ok(/\.ticker-credit\{flex-shrink:0;font-size:(9|10|11)px;/.test(noc) &&
     noc.includes('white-space:nowrap'),
    '1 kredit ticker kecil satu baris, tidak menambah baris layar lebar');
}
const mapM = read('views/admin/map_mobile.ejs');
ok(mapM.includes('<div class="map-credit">Created by Cyber 004</div>') &&
   mapM.includes('.map-credit{position:absolute;left:50%;') &&
   mapM.includes('pointer-events:none') &&
   mapM.indexOf('class="map-credit"') > mapM.indexOf('<div id="map">'),
  '1 kredit peta HP di dalam peta, tidak menangkap sentuhan tombol');
const pdfSvc = read('services/pdfInvoiceService.js');
ok(pdfSvc.includes("text('GobesNet Billing System \\u2022 Created by Cyber 004', 40, y + 37)"),
  '1 kredit PDF faktur di kaki kiri bawah cap waktu cetak');
const bt = read('android-app/app/src/main/java/net/gobes/billing/util/BluetoothPrinterHelper.kt');
ok(bt.includes('private const val CREDIT_LINE = "Created by Cyber 004"') &&
   'Created by Cyber 004'.length <= 32 &&
   (bt.match(/outputStream\.write\("\$CREDIT_LINE\\n"/g) || []).length === 4,
  '1 kredit struk Bluetooth: pembayaran + voucher + batch + baris mentah (4 jalur)');
ok(bt.includes('lines.dropLastWhile { it.isBlank() }'),
  '1 struk mentah: baris kosong ekor dibuang, kredit jadi kaki struk');
const adminCss = read('public/css/admin.css');
ok(adminCss.includes('@media print{\n  body::after{') &&
   adminCss.includes('content:"GobesNet Billing System \\2022 Created by Cyber 004";'),
  '1 cetak umum Ctrl+P admin ada kredit kaki halaman');
for (const f of ['views/admin/print_invoice.ejs', 'views/admin/print_vouchers.ejs',
  'views/admin/reports_print.ejs', 'views/admin/agent_reports_print.ejs',
  'views/admin/onu_stickers.ejs']) {
  ok(!read(f).includes('admin.css'),
    `1 ${path.basename(f)} tanpa admin.css: kredit cetak tidak dobel`);
}

// PDF sungguhan dibuat + teks kredit terbaca dari aliran PDF.
async function pdfCheck() {
  try {
    // pdfkit dari local-test bila repo tanpa node_modules (sama
    // seperti fallback ejs di bawah).
    try { require.resolve('pdfkit'); } catch (e) {
      process.env.NODE_PATH = path.join(root, '../../local-test/node_modules');
      require('module').Module._initPaths();
    }
    const { generateInvoicePdfBuffer } = require(path.join(root, 'services/pdfInvoiceService'));
    const buf = await generateInvoicePdfBuffer(
      { id: 7, status: 'paid', amount: 150000, period_month: 12, period_year: 2026, paid_at: '2026-12-24' },
      { name: 'Pelanggan Uji', phone: '0800000000', package_name: 'Paket Uji' },
      { company_header: 'Gobes Net' });
    // PDFKit menulis teks sebagai string hex TJ: dekode semua
    // potongan hex di aliran isi lalu gabungkan.
    let text = '';
    for (const m of buf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
      let stream;
      try { stream = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); }
      catch (e) { continue; }
      if (!stream.includes(' TJ')) continue;
      for (const h of stream.matchAll(/<([0-9a-fA-F]+)>/g)) {
        text += Buffer.from(h[1], 'hex').toString('latin1');
      }
    }
    ok(buf.slice(0, 4).toString() === '%PDF' && text.includes('Created by Cyber 004'),
      '1 PDF faktur fixture terbentuk dan memuat Created by Cyber 004');
  } catch (e) {
    ok(false, '1 PDF faktur fixture terbentuk: ' + e.message);
  }
}

// ── 2 HP320 lebar tetap sekelas ─────────────────────────────────────
ok(read('views/admin/inventory.ejs').includes('.w320 { width: min(320px, 100%); }'),
  '2 kartu Tambah Kategori inventory min(320px,100%)');
ok(read('views/admin/agent_reports.ejs')
     .includes('.search-code{position:relative;min-width:min(280px,100%);flex:1;max-width:460px}') &&
   read('views/admin/agent_reports.ejs').includes('min-width:min(240px,100%);max-width:360px'),
  '2 cari kode laporan seller min(280/240px,100%)');
ok(read('views/admin/whatsapp.ejs').includes('<div style="flex:1; min-width:min(280px,100%);">'),
  '2 pilihan mode AI WhatsApp min(280px,100%)');
// Sapu kelas sama: width/min-width tetap >=240px di views + admin.css.
// Sisa yang sah: drawer sidebar 260px (<320), tabel radius dalam
// wadah geser samping, dekorasi absolut di induk overflow:hidden,
// input OLT 250px yang sudah max-width:100%.
{
  const allow = new Set([
    'views/admin/partials/sidebar.ejs:260', 'public/css/admin.css:260',
    'views/admin/radius-settings.ejs:600', 'views/admin/voice_assistant.ejs:450',
    'views/dashboard.ejs:300', 'views/login.ejs:640', 'views/admin/olts.ejs:250',
    // Tabel lebar di wadah geser samping (.tbl-wrap overflow-x:auto).
    'views/admin/audit_logs.ejs:1040', 'views/admin/settings.ejs:1120',
  ]);
  const bad = [];
  for (const f of [...walkFiles('views', '.ejs'), 'public/css/admin.css']) {
    const s = read(f);
    for (const m of s.matchAll(/(^|[;{"'\s])(min-width|width):\s*(\d+)px/g)) {
      if (Number(m[3]) >= 240 && !allow.has(`${f}:${m[3]}`)) {
        bad.push(`${f} ${m[2]}:${m[3]}px`);
      }
    }
  }
  ok(bad.length === 0,
    '2 sapu width/min-width tetap >=240px tanpa min(...,100%)' +
    (bad.length ? ': ' + bad.join(' | ') : ''));
  ok(read('views/admin/radius-settings.ejs').includes('.tbl-wrap {\n        overflow-x: auto;') &&
     read('views/admin/audit_logs.ejs').includes('<div class="tbl-wrap"><table class="dtbl audit-tbl">') &&
     read('views/admin/settings.ejs').includes('class="tbl-wrap" style="max-height:min(60vh,560px);overflow:auto">'),
    '2 tabel radius/audit/log 600-1120px memang di wadah geser samping');
  ok(read('views/admin/voice_assistant.ejs').includes('position: relative;\n      overflow: hidden;') &&
     read('views/login.ejs').includes('.hero{position:relative;overflow:hidden;'),
    '2 dekorasi 450/640px di induk overflow:hidden, bukan isi terpotong');
}

// ── 3 hover donasi Terang ───────────────────────────────────────────
const donate = read('views/donate.ejs');
ok(donate.includes('.preset-btn:hover, .preset-btn:focus-visible {') &&
   donate.includes('color: var(--role-text, #fff);') &&
   !/\.preset-btn:hover \{[^}]*color: #fff;/.test(donate),
  '3 hover/fokus preset donasi token role-text, bukan putih di panel terang');

// ── 4 ruang bawah faktur HP ─────────────────────────────────────────
{
  const invoice = read('views/admin/print_invoice.ejs');
  // 5 tombol grid 2 kolom = 3 baris: 3*48 + 2*8 celah + 12 bawah.
  ok(3 * 48 + 2 * 8 + 12 === 172 && 188 > 172 &&
     invoice.includes('.invoice-wrapper { margin: 10px 10px calc(188px + env(safe-area-inset-bottom));'),
    '4 ruang bawah faktur HP 188px+safe-area > bar tombol 172px, footer tidak tertimpa');
}

// ── 5 legenda peta HP320 vs Lokasi Saya ────────────────────────────
{
  // Legenda: kiri 10 + lebar maks 320-186=134 -> tepi kanan 144.
  // Tombol Lokasi Saya kanan 14, lebar teks+ikon+padding < 152,
  // jadi tepi kirinya > 154: tidak tumpang tindih legenda.
  ok(10 + (320 - 186) === 144 && 320 - 14 - 152 > 144 &&
     mapM.includes('.map-legend{max-width:min(280px,calc(100vw - 186px));max-height:min(46dvh,340px);overflow-y:auto;'),
    '5 legenda terbuka HP320 berakhir di 144px, tombol Lokasi Saya di kanan tidak tertimpa');
  ok(mapM.includes('class="btn-gps" id="btnGps"') &&
     mapM.includes('Lokasi Saya'),
    '5 tombol Lokasi Saya tetap ada');
}

// ── 6 tema Gelap/Redup/Terang NOC + peta HP ────────────────────────
ok(noc.includes("localStorage.getItem('app-theme')") &&
   noc.includes("localStorage.getItem('gobes-theme-mode')==='auto'") &&
   noc.includes("d.setAttribute('data-app-theme',t)") &&
   noc.includes("window.addEventListener('storage'"),
  '6 NOC membaca app-theme + Otomatis jam WIB + perubahan antar-tab');
ok(noc.includes('html[data-app-theme="dim"]{--bg:#1c2739;') &&
   noc.includes('html[data-app-theme="light"]{--bg:#f4f1e8;') &&
   noc.includes('--text:#1e293b;--text-muted:#52637a;'),
  '6 NOC Redup/Terang menimpa variabel warna tema aplikasi');
ok(noc.includes('[data-theme="cyberpunk"]') &&
   noc.includes("document.documentElement.setAttribute('data-theme', theme)") &&
   noc.includes("localStorage.setItem('noc_theme', theme)"),
  '6 Gelap NOC tetap palet pilihan semula (Cyberpunk dll tidak hilang)');
{
  // Blok audit21 NOC hanya warna: tanpa ukuran/posisi/layout baru
  // selain kredit ticker kecil itu sendiri.
  const start = noc.indexOf('Audit21: tema aplikasi');
  const block = noc.slice(start, noc.indexOf('</style>', start));
  ok(start > -1 && !/grid-template|position:|padding|margin|height:|width:/.test(block),
    '6 blok tema NOC tanpa layout: sejajar/ticker/TV tidak digeser');
  ok(noc.includes("const cCyan = cvar('--cyan', '#00f2fe')") &&
     noc.includes("ticks: { color: cMuted,") && noc.includes("ticks: { color: cText,"),
    '6 warna grafik NOC dari variabel tema aktif');
}
ok(mapM.includes("localStorage.getItem('app-theme')") &&
   mapM.includes("setAttribute('data-app-theme',t)") &&
   mapM.includes("localStorage.getItem('gobes-theme-mode')==='auto'") &&
   mapM.includes(':root,html[data-app-theme="dark"]{--map-panel:') &&
   mapM.includes('html[data-app-theme="dim"]{--map-panel:') &&
   mapM.includes('html[data-app-theme="light"]{--map-panel:rgba(255,253,247,.96);') &&
   !mapM.includes('html[data-basemap="clean"]{--map-panel'),
  '6 panel peta HP ikut app-theme Gelap/Redup/Terang, bukan basemap');
ok(mapM.includes("localStorage.getItem('gobes-map-basemap')") &&
   mapM.includes("localStorage.setItem('gobes-map-basemap', key)") &&
   mapM.includes('"Gelap": basemapGelap') &&
   mapM.includes('"Hybrid (Satelit + Label)": googleHybrid') &&
   mapM.includes('"Clean (Jalan Bersih)": osm'),
  '6 basemap peta HP tetap pilihan sendiri Gelap/Hybrid/Clean tersimpan');

// ── 7 label Indonesia ───────────────────────────────────────────────
const dash = read('views/dashboard.ejs');
ok(dash.includes('Sambung Ulang') && !dash.includes('Re-Connect'),
  '7 dashboard pelanggan Sambung Ulang, tanpa Re-Connect');
ok(!dash.includes('<%= customer.status %>') &&
   (dash.match(/statusLabelId\(customer\.status\)/g) || []).length === 3 &&
   dash.includes('statusLabelId(profile.status).toUpperCase()') &&
   dash.includes(": data.online === false ? 'Terputus'"),
  '7 status dashboard semua lewat pemetaan, tanpa status mentah tampil');
{
  const m = dash.match(/const statusLabelId = \(st\) => \(\{[\s\S]*?\}\)\[String\(st \|\| ''\)\.trim\(\)\.toLowerCase\(\)\] \|\| 'Status Lain';/);
  let labels = null;
  if (m) {
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(m[0] + '\nthis.f = statusLabelId;', sandbox);
    labels = ['Online', 'Offline', 'Suspended', 'isolated', 'inactive',
      'Unknown', 'Tidak ditemukan', 'aneh', ''].map(v => sandbox.f(v));
  }
  ok(JSON.stringify(labels) === JSON.stringify(['Terhubung', 'Terputus',
    'Isolir', 'Isolir', 'Belum Aktif', 'Belum Terbaca', 'Tidak Ditemukan',
    'Status Lain', 'Status Lain']),
    '7 pemetaan status dijalankan: Suspended/Offline jadi Isolir/Terputus');
}
ok(mapM.includes('🔌 Kabel: Nyala') && mapM.includes('🔌 Kabel: Mati') &&
   mapM.includes('〰 Animasi Kabel: Nyala') && mapM.includes('〰 Animasi Kabel: Mati') &&
   !/Kabel: (ON|OFF)|Label: (ON|OFF)/.test(mapM),
  '7 peta HP Kabel/Animasi/Label Nyala-Mati, tanpa ON/OFF');
ok(noc.includes('Blokir Serangan Login') && !noc.includes('Brute Force Block') &&
   !noc.includes('brute force'),
  '7 NOC Blokir Serangan Login, tanpa Brute Force Block');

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
        .replace(/<%#[\\s\\S]*?%>/g, '');
      if (!code.trim()) continue;
      blocks++;
      try { new vm.Script(code); } catch (e) { bad.push(`${f}: ${e.message}`); }
    }
  }
  ok(bad.length === 0, `sintaks JS inline ${blocks} blok views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
for (const f of ['services/pdfInvoiceService.js']) {
  let good = true;
  try { new vm.Script(read(f), { filename: f }); } catch (e) { good = false; }
  ok(good, `sintaks ${f}`);
}

// ── Regresi putaran 20 tampilan (menjalankan 19 di dalamnya) ────────
function regression() {
  try {
    const out = execFileSync(process.execPath,
      [path.join(__dirname, 'test-audit-putaran20-tampilan.js')],
      { encoding: 'utf8' });
    ok(/semua lulus/.test(out), 'regresi audit20 tampilan semua lulus');
  } catch (e) {
    console.error(String(e.stdout || e.message));
    ok(false, 'regresi audit20 tampilan semua lulus');
  }
  console.log(`\n${n} pemeriksaan audit21 tampilan selesai` +
    (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
}
pdfCheck().then(regression);
