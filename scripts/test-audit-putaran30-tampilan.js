'use strict';
/**
 * Audit putaran 30 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Tema Terang: kartu absensi ungu (.att-status-card teknisi/kolektor)
 * dan slide promo bawaan dashboard pelanggan (#promoCarousel) latar
 * gradien gelap jenuhnya tetap, jadi pengecualian putih sesudah
 * aturan penggelap theme_bootstrap (teks gelap di ungu kontras
 * 1,0-2,3; putih 6,3-9,0), warna status versi terang dipertahankan,
 * tombol/textarea tidak dipaksa putih. Monitoring admin: modal
 * pengaturan ACS salinan kode mati (markup tidak ada, tanpa pemanggil)
 * + handler Escape yang selalu TypeError dihapus; versi hidup di
 * dashboard admin utuh. EJS compile, sintaks JS inline, regresi 29
 * (menjalankan 28/27/26/25/24/23). Bukan bukti HP/TV fisik.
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
const lum = hex => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const rasio = (a, b) => {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// ── 1 Pengecualian putih kartu absensi ungu + promo dashboard ──────
{
  const tema = read('views/partials/theme_bootstrap.ejs');
  const awal = tema.indexOf('Audit30 tampilan: pengecualian putih');
  const blok = tema.slice(awal, tema.indexOf('/* Nav aktif', awal));
  ok(awal > tema.indexOf('html[data-theme="light"] .text-white:not(.btn):not(.badge)') &&
     awal > tema.indexOf(':where(h1,h2,h3,h4,h5,h6,p,li,strong)') &&
     awal > tema.indexOf('[style*="color: #a855f7"]{color:#5b21b6!important}'),
    '1 pengecualian Audit30 sesudah semua aturan penggelap Terang');
  ok(blok.includes('html[data-theme="light"] .att-status-card:not(.btn):not(.badge){color:#ffffff!important}') &&
     blok.includes('html[data-theme="light"] .att-status-card *:not(.btn):not(input):not(select):not(textarea):not(.badge-status){color:#ffffff!important}') &&
     blok.includes('html[data-theme="light"] #promoCarousel *:not(.btn){color:#ffffff!important}'),
    '1 kartu absensi (kartu + isi) dan promo dashboard teks putih di Terang');
  ok(blok.includes('.att-status-card [style*="#fde68a"]') &&
     blok.includes('{color:#fde68a!important}') &&
     blok.includes('.att-status-card [style*="#fecaca"]') &&
     blok.includes('{color:#fee2e2!important}') &&
     blok.includes('.att-status-card .badge-status{color:#ffffff!important}') &&
     blok.includes('.badge-status[style*="#10b981"]{color:#bbf7d0!important') &&
     blok.includes('.badge-status[style*="#ef4444"]{color:#fee2e2!important') &&
     blok.includes('.att-status-card .btn-outline-danger{color:#fee2e2!important'),
    '1 warna status kartu absensi versi terang (kuning/merah muda/hijau), tombol garis merah terbaca');
  // Spesifisitas: pengecualian isi kartu (0,4,4) mengalahkan aturan
  // penggelap teks putih inline/kelas (0,4,1) dan judul (0,3,1);
  // promo memakai id. Tombol/textarea dikecualikan agar tidak putih
  // di atas latar panel terang miliknya sendiri.
  ok(!/\.att-status-card \*\{/.test(blok) &&
     blok.includes(':not(textarea)') && blok.includes(':not(.btn)'),
    '1 pengecualian tidak menyapu tombol/textarea (latar panelnya sendiri)');

  // Kontras nyata di semua ujung gradien yang dipakai.
  const ungu = ['#5b21b6', '#6d28d9', '#7e22ce', '#4f46e5'];
  const promo = ['#4f46e5', '#1d4ed8'];
  ok(ungu.concat(promo).every(bg => rasio('#ffffff', bg) >= 4.5),
    '1 putih >= 4,5 di semua ujung gradien absensi + promo (' +
    ungu.concat(promo).map(bg => rasio('#ffffff', bg).toFixed(2)).join('/') + ')');
  ok(ungu.every(bg => rasio('#1e293b', bg) < 4.5) &&
     rasio('#92400e', '#6d28d9') < 4.5 && rasio('#991b1b', '#6d28d9') < 4.5,
    '1 bukti masalah lama: teks gelap/kuning-gelap/merah-gelap di ungu < 4,5');
  ok(['#fde68a', '#bbf7d0', '#fee2e2']
       .every(fg => ungu.every(bg => rasio(fg, bg) >= 4.5)),
    '1 warna status terang >= 4,5 di semua ujung gradien absensi');

  // Markup pemakai pengecualian benar-benar ada + bootstrap dimuat.
  ok(read('views/tech/attendance.ejs').includes('class="t-card att-status-card"') &&
     read('views/tech/partials/header.ejs').includes('theme_bootstrap') &&
     read('views/collector/attendance.ejs').includes('class="cardx att-status-card p-3 mb-3 text-white"') &&
     read('views/collector/attendance.ejs').includes('theme_bootstrap'),
    '1 kartu absensi teknisi + kolektor memakai bootstrap pengecualian');
  const dash = read('views/dashboard.ejs');
  ok(dash.includes('id="promoCarousel"') &&
     dash.includes('background: linear-gradient(135deg, #4f46e5 0%, #1d4ed8 100%)') &&
     dash.includes('color: white; font-size: 18px') &&
     dash.includes("include('partials/theme_bootstrap')"),
    '1 slide promo bawaan dashboard gradien + teks putih inline tercakup pengecualian');
  // Aturan penggelap umum tetap ada untuk panel terang biasa.
  ok(tema.includes('html[data-theme="light"] .text-white:not(.btn):not(.badge)') &&
     tema.includes('html[data-theme="light"] :where(h1,h2,h3,h4,h5,h6,p,li,strong):not(.btn):not(.badge){color:var(--role-text)!important}'),
    '1 aturan Terang panel biasa tidak dihapus (pengecualian, bukan pelonggaran)');
}

// ── 2 Monitoring Escape TypeError kode mati ─────────────────────────
{
  const mon = read('views/admin/monitoring.ejs');
  const mati = ['openGenieACSSettings', 'closeGenieACSSettings',
    'saveGenieACSSettingsModal', 'testGenieACSConnectionModal',
    'genieacsModal', 'genieacs_timeout_modal', 'genieacsMessageModal',
    "addEventListener('keydown'"];
  const sisa = mati.filter(s => mon.includes(s));
  ok(sisa.length === 0,
    '2 monitoring: fungsi/modal ACS kode mati + handler Escape TypeError hilang' +
    (sisa.length ? ': ' + sisa.join(', ') : ''));
  ok(mon.includes('Audit30 tampilan: modal pengaturan ACS versi monitoring adalah') &&
     mon.includes('Escape untuk modal asli tetap'),
    '2 alasan penghapusan tercatat, Escape modal asli lewat pengait gobes-ui');
  // Fitur hidupnya di dashboard admin tidak ikut terhapus.
  const dash = read('views/admin/dashboard.ejs');
  ok(dash.includes('onclick="openGenieACSSettings()"') &&
     dash.includes('id="genieacsModal"') &&
     dash.includes("fetch('/admin/api/genieacs/settings'") &&
     dash.includes("fetch('/admin/api/genieacs/test')"),
    '2 pengaturan ACS hidup di dashboard admin utuh (tombol/modal/endpoint)');
  // Fungsi monitoring lain di sekitar kode mati tidak ikut hilang.
  ok(mon.includes('function unblockSecurityTarget') &&
     mon.includes('async function testSecurityVoiceAlert()') &&
     mon.includes('function escHtml(v)') &&
     mon.includes('loadMetricsHistory();'),
    '2 fungsi monitoring lain (unblock/tes sirine/escHtml/metrik) utuh');
  const ui = read('public/js/gobes-ui.js');
  ok(ui.includes("if(e.key==='Escape'){") &&
     ui.includes('openModal.querySelector('),
    '2 pengait gobes-ui tetap menangani Escape modal asli admin');
}

// ── EJS compile semua views + sintaks JS inline ─────────────────────
let ejs = null;
try { ejs = require('ejs'); } catch (e) {
  try { ejs = require(path.join(root, '../../local-test/node_modules/ejs')); }
  catch (e2) { /* dicatat gagal di bawah */ }
}
ok(!!ejs, 'modul ejs tersedia untuk compile');
const viewFiles = walkFiles('views', '.ejs');
if (ejs) {
  const bad = [];
  for (const file of viewFiles) {
    try { ejs.compile(read(file), { filename: path.join(root, file) }); }
    catch (e) { bad.push(`${file}: ${e.message}`); }
  }
  ok(bad.length === 0, `EJS compile ${viewFiles.length} views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
{
  const bad = [];
  let blocks = 0;
  for (const file of viewFiles) {
    const s = read(file);
    const re = /<script(?![^>]*\bsrc=)(?![^>]*type="(?:application\/json|text\/template)")[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(s))) {
      const code = m[1].replace(/<%[-=]?[\s\S]*?%>/g, '0')
        .replace(/<%#[\s\S]*?%>/g, '');
      if (!code.trim()) continue;
      blocks++;
      try { new vm.Script(code); } catch (e) { bad.push(`${file}: ${e.message}`); }
    }
  }
  ok(bad.length === 0, `sintaks JS inline ${blocks} blok views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}

// ── Regresi putaran 29 tampilan (menjalankan 28/27/26/25/24/23) ────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran29-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit29 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit29 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit30 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
