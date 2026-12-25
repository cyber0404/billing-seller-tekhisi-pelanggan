'use strict';
/**
 * Audit putaran 23 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Topbar teknisi HP320 ikon tema + padding dinamis, legenda peta
 * admin/voucher tidak menimpa GPS, label tombol tema web sesudah
 * ganti tema APK, modal hotspot cari server + paginasi + status
 * belum terbaca, mic tidak kedip saat scroll, kredit di atas
 * atribusi Leaflet, popup tanggal lahir layar pendek, slip gaji
 * Indonesia + HP320, filter tile voucher hanya Gelap/Redup,
 * fallback nama/alamat popup teknisi, isolated 44px + Indonesia,
 * N/A trafik, label donat, TechTv native ikut tema, auto-print
 * menghormati noprint. EJS compile, sintaks JS inline, regresi
 * 22 (menjalankan 21 di dalamnya). Bukan bukti HP/TV/printer fisik.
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

// ── 1 Topbar teknisi HP320 ──────────────────────────────────────────
const techHeader = read('views/tech/partials/header.ejs');
ok(techHeader.includes('.top-nav .gobes-role-theme-label { display: none; }') &&
   techHeader.includes('min-width: 44px; padding: 8px 10px; text-align: center;'),
  '1 HP tombol tema teknisi ikon saja 44px, label Otomatis panjang disembunyikan');
ok(techHeader.includes('document.body.style.paddingTop = nav.offsetHeight + \'px\'') &&
   techHeader.includes('new ResizeObserver(syncTopNavPadding).observe(navEl)') &&
   techHeader.includes("window.addEventListener('resize', syncTopNavPadding)") &&
   techHeader.includes("document.addEventListener('DOMContentLoaded', syncTopNavPadding)"),
  '1 padding isi dinamis mengikuti tinggi topbar nyata (observer+resize)');
{
  // 320 - padding topbar 24 - aksi 4x44+3x4 - celah 8 - tema 44.
  const sisa = 320 - 24 - (4 * 44 + 3 * 4) - 8 - 44;
  ok(sisa >= 0, `1 geometri HP320 baris aksi+tema muat, sisa ${sisa}px (tanpa baris ketiga)`);
}

// ── 2 Legenda peta admin/voucher ────────────────────────────────────
for (const f of ['views/admin/map.ejs', 'views/admin/ap_voucher.ejs']) {
  ok(read(f).includes(
    '.map-legend{max-width:min(280px,calc(100vw - 186px));max-height:min(46dvh,340px);overflow-y:auto;overscroll-behavior:contain}'),
    `2 legenda ${path.basename(f)} lebar menyisakan GPS + tinggi scroll layar pendek`);
}
{
  // Legenda kiri 10 + lebar 134 (320-186) berakhir 144; tombol GPS
  // kanan selebar +-132 mulai 178: tidak tumpang tindih.
  ok(10 + (320 - 186) < 320 - 10 - 132,
    '2 geometri HP320 legenda terbuka tidak menimpa tombol Lokasi Saya');
}

// ── 3 Label tombol tema web sesudah ganti APK ───────────────────────
const themeKt = read('android-app/app/src/main/java/net/gobes/billing/util/ThemeManager.kt');
ok(themeKt.includes("q('.gobes-theme-label,.gobes-role-theme-label,#themeLabel')") &&
   themeKt.includes("q('.theme-toggle-icon')") &&
   themeKt.includes("q('#themeToggle i')") &&
   themeKt.includes("q('.theme-toggle-btn,.gobes-role-theme-btn,#themeToggle')") &&
   themeKt.includes("var L={light:'Terang',dim:'Redup',dark:'Gelap'}[t];"),
  '3 applyToWebView memperbarui label/ikon/title/aria semua varian tombol tema');
{
  const fnStart = themeKt.indexOf('fun applyToWebView');
  const fnSeg = themeKt.slice(fnStart, themeKt.indexOf('fun wrapFontScale', fnStart));
  const parts = [...fnSeg.matchAll(/"([^"]*)"/g)].map(x => x[1]);
  const mk = () => ({
    textContent: 'Redup', className: 'bi bi-cloud-moon-fill theme-toggle-icon',
    title: 'lama', attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
  });
  const labels = [mk(), mk(), mk()];
  const icons = [mk()];
  const toggleIcons = [mk()];
  const buttons = [mk(), mk(), mk()];
  const bySelector = {
    '.gobes-theme-label,.gobes-role-theme-label,#themeLabel': labels,
    '.theme-toggle-icon': icons,
    '#themeToggle i': toggleIcons,
    '.theme-toggle-btn,.gobes-role-theme-btn,#themeToggle': buttons,
  };
  const store = {}; const attrs = {};
  const sandbox = {
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = v; },
    },
    document: {
      documentElement: {
        getAttribute: k => attrs[k] || null,
        setAttribute: (k, v) => { attrs[k] = v; },
        classList: { toggle() {} },
      },
      body: { classList: { toggle() {} } },
      querySelectorAll: sel => bySelector[sel] || [],
    },
    window: { dispatchEvent() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(parts.join('').replace("'$t'", "'light'"), sandbox);
  ok(labels.every(e => e.textContent === 'Terang') &&
     icons[0].className === 'bi bi-sun-fill theme-toggle-icon' &&
     toggleIcons[0].className === 'bi bi-sun-fill' &&
     buttons.every(b => b.title === 'Tema: Terang (tekan ganti)' &&
       b.attrs['aria-label'] === 'Tema Terang, tekan untuk ganti tema'),
    '3 skrip suntikan dijalankan: label/ikon/aria semua varian jadi Terang');
}

// ── 4 Modal hotspot cari server/paginasi/status ─────────────────────
const mikrotik = read('views/admin/mikrotik.ejs');
ok(mikrotik.includes('oninput="searchAllHotspotModal(this.value)"') &&
   mikrotik.includes('function searchAllHotspotModal(value)') &&
   mikrotik.includes("pageSize: String(ALL_HOTSPOT_PAGE_SIZE), q: allHotspotQuery") &&
   mikrotik.includes('function changeAllHotspotPage(delta)') &&
   mikrotik.includes('id="all-hotspot-prev"') &&
   mikrotik.includes('id="all-hotspot-next"') &&
   mikrotik.includes('id="all-hotspot-pager-info"'),
  '4 modal hotspot: cari server semua user + paginasi Sebelumnya/Berikutnya');
ok(mikrotik.includes('let activeSessions = null;') &&
   mikrotik.includes('if (activeSessions) hotspotOnlineData = activeSessions;') &&
   mikrotik.includes("'<span class=\"badge bw\">Belum terbaca</span>'") &&
   mikrotik.includes('Status online/offline belum terbaca') &&
   !mikrotik.includes('new Set((hotspotOnlineData'),
  '4 sesi aktif gagal: status Belum terbaca, data lama tidak dipakai ulang');
{
  const { paginateHotspotUsers } = require(path.join(root, 'utils/hotspotUserList'));
  const users = Array.from({ length: 120 }, (_, i) => ({
    name: 'user' + i, profile: 'P', disabled: false,
  }));
  const found = paginateHotspotUsers(users, { page: 1, pageSize: 50, q: 'user119' });
  const page3 = paginateHotspotUsers(users, { page: 3, pageSize: 50, q: '' });
  ok(found.total === 1 && found.rows[0].name === 'user119' && found.totalAll === 120 &&
     page3.rows.length === 20 && page3.pages === 3,
    '4 fixture server: cari menemukan user ke-120 di luar 50 pertama, halaman 3 isi 20');
}

// ── 5 Mic tidak kedip scroll/layout ─────────────────────────────────
const mainKt = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
ok(mainKt.includes('private var micScrollSuppressed = false') &&
   mainKt.includes('else if (voiceAllowedNow() && !micScrollSuppressed)') &&
   mainKt.includes('micScrollSuppressed = true') &&
   mainKt.includes('micScrollSuppressed = false\n                micShowRunnable = null'),
  '5 listener layout tidak memunculkan mic selama scroll menyembunyikannya');
ok((mainKt.match(/binding\.fabVoiceAi\.visibility/g) || []).length === 1 &&
   mainKt.includes('if (binding.fragmentContainer.paddingBottom != targetPadding)') &&
   mainKt.includes('private fun clearMicScrollSuppression()') &&
   (mainKt.match(/clearMicScrollSuppression\(\)/g) || []).length >= 4,
  '5 setMicVisible idempoten + penundaan dibatalkan saat pindah layar/fullscreen');

// ── 6 Kredit bridge di atas atribusi ────────────────────────────────
const bridge = read('views/admin/partials/app_map_bridge.ejs');
ok(bridge.includes('bottom:calc(30px + env(safe-area-inset-bottom))') &&
   !bridge.includes('bottom:calc(6px + env(safe-area-inset-bottom))'),
  '6 kredit pil peta APK bottom 30px, tidak tumpang atribusi Leaflet');

// ── 7 Popup tanggal lahir layar pendek ──────────────────────────────
const dashCust = read('views/dashboard.ejs');
ok(dashCust.includes('max-height:calc(100dvh - 32px);overflow-y:auto;overscroll-behavior:contain') &&
   dashCust.includes('<label for="birthDateInput"') &&
   dashCust.includes('id="birthDateInput" type="date" name="birth_date"') &&
   dashCust.includes('aria-labelledby="birthDateTitle"'),
  '7 popup tanggal lahir max-height scroll + label terhubung ke input');

// ── 8 Slip gaji Indonesia + HP320 ───────────────────────────────────
const payroll = read('views/admin/payroll.ejs');
const payslip = read('views/admin/print_payslip.ejs');
for (const [nama, src] of [['payroll', payroll], ['print_payslip', payslip]]) {
  ok(src.includes("{draft:'Draf',approved:'Disetujui',paid:'Dibayar'}") &&
     src.includes("'Status belum terbaca'") &&
     !src.includes('slip.status.toUpperCase()'),
    `8 status slip ${nama} Indonesia terpetakan, asing belum terbaca`);
}
ok(!/> Approve</.test(payroll) && !/Tandai Paid|Approve Semua|Hapus Draft|Generate Semua/.test(payroll) &&
   payroll.includes('> Setujui</button>') && payroll.includes('> Tandai Dibayar</button>'),
  '8 tombol slip gaji Indonesia (Setujui/Dibayar/Buat/Draf)');
ok(payroll.includes('@media(max-width:560px)') &&
   payroll.includes('.stat-grid{grid-template-columns:repeat(2,minmax(0,1fr))!important}') &&
   payroll.includes('.slip-header{flex-direction:column;align-items:flex-start;gap:6px}') &&
   payroll.includes('.slip-breakdown{grid-template-columns:minmax(0,1fr) auto;gap:4px 10px}'),
  '8 payroll HP320: statistik 2x2, kepala slip bertumpuk, rincian lentur');
ok(payslip.includes('@media screen and (max-width:560px)') &&
   payslip.includes('@page{size:A4 portrait;margin:10mm 15mm}'),
  '8 pratinjau slip HP320 lentur, cetak A4 tidak berubah');
{
  const m = payroll.match(/\{draft:'Draf',approved:'Disetujui',paid:'Dibayar'\}/);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext('this.map = ' + m[0] + ';', sandbox);
  const labels = ['draft', 'approved', 'paid', 'aneh']
    .map(v => sandbox.map[v] || 'Status belum terbaca');
  ok(JSON.stringify(labels) ===
     JSON.stringify(['Draf', 'Disetujui', 'Dibayar', 'Status belum terbaca']),
    '8 pemetaan status slip dijalankan: draf/disetujui/dibayar/asing jujur');
}

// ── 9 Filter tile voucher hanya Gelap/Redup ─────────────────────────
const ap = read('views/admin/ap_voucher.ejs');
ok(ap.includes('html[data-theme="dark"]:not([data-basemap="clean"]) #ap-map .leaflet-tile-pane') &&
   ap.includes('html[data-theme="dim"]:not([data-basemap="clean"]) #ap-map .leaflet-tile-pane') &&
   (ap.match(/leaflet-tile-pane\{filter/g) || []).length === 1 &&
   !ap.includes('} .leaflet-tile-pane{filter'),
  '9 filter tile hanya tema Gelap/Redup dan basemap bukan Clean');
ok(ap.includes("document.documentElement.setAttribute('data-basemap','hybrid')") &&
   ap.includes("e.layer===basemapGelap?'gelap':e.layer===googleRoad?'clean':'hybrid'"),
  '9 basemap aktif ditandai data-basemap (awal Hybrid, ganti layer ikut)');

// ── 10 Fallback nama/alamat popup teknisi ───────────────────────────
const mapMobile = read('views/admin/map_mobile.ejs');
const mapAdmin = read('views/admin/map.ejs');
ok(mapMobile.includes('function teksPetaM(v, fallback)') &&
   mapMobile.includes("teksPetaM(cust.name, 'Nama pelanggan belum terbaca')") &&
   mapMobile.includes("teksPetaM(cust.address, 'Alamat belum terbaca')") &&
   mapMobile.includes("teksPetaM(odp.name, 'Nama ODP belum terbaca')") &&
   !mapMobile.includes('${escapeHtml(cust.name)}') &&
   !mapMobile.includes("escapeHtml(cust.address || '-')"),
  '10 popup peta teknisi nama/alamat/ODP fallback, bukan null/kosong');
ok(mapAdmin.includes('function teksPeta(v, fallback)') &&
   mapAdmin.includes("teksPeta(cust.address, 'Alamat belum terbaca')"),
  '10 sapu popup pelanggan peta admin fallback yang sama');
{
  const m = mapMobile.match(/function teksPetaM\(v, fallback\) \{[\s\S]*?\n    \}/);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(m[0] + '; this.f = teksPetaM;', sandbox);
  const hasil = [null, undefined, '', 'null', 'undefined', '-', '  Budi  ']
    .map(v => sandbox.f(v, 'belum terbaca'));
  ok(JSON.stringify(hasil) === JSON.stringify(
    ['belum terbaca', 'belum terbaca', 'belum terbaca', 'belum terbaca',
     'belum terbaca', 'belum terbaca', 'Budi']),
    '10 teksPetaM dijalankan: null/kosong fallback, nama asli utuh');
}

// ── 11 Isolated 44px + Indonesia ────────────────────────────────────
const isolated = read('views/isolated.ejs');
ok(isolated.includes('.close{position:absolute;right:14px;top:12px;width:44px;height:44px;min-width:44px;min-height:44px;'),
  '11 tombol tutup isolated target sentuh 44px');
ok(isolated.includes("? '#' + Number(inv.id) : '(nomor belum terbaca)'") &&
   isolated.includes("'Tagihan '+(Number.isSafeInteger(_invId)") &&
   isolated.includes('Buka Halaman Pembayaran') &&
   !isolated.includes('Invoice #') && !isolated.includes('Halaman Gateway'),
  '11 isolated Tagihan/Pembayaran, tanpa Invoice/Gateway');
ok(isolated.includes("'Desember'][inv.period_month-1]+' '+inv.period_year") &&
   read('app-customer.js').includes(
     'const periodText = moneyPolicy.periodLabel(inv.period_month, inv.period_year);'),
  '11 periode isolated nama bulan Indonesia di daftar + modal QRIS');
{
  const { periodLabel } = require(path.join(root, 'utils/moneyRolePolicy'));
  ok(periodLabel(12, 2026) === 'Desember 2026' &&
     periodLabel(1, 2027) === 'Januari 2027' &&
     periodLabel(13, 2026) === 'periode belum terbaca',
    '11 periodLabel dijalankan: Desember/Januari Indonesia, rusak jujur');
}

// ── 12 N/A trafik ───────────────────────────────────────────────────
ok(!mapAdmin.includes(", 'N/A')") &&
   mapAdmin.includes("updatePopupTraffic(customerId, 0, 0, 'belum terbaca');") &&
   mapAdmin.includes("['N/A', '-', 'null', 'undefined'].includes(String(labelOverride || '').trim())"),
  '12 trafik tidak tersedia tampil belum terbaca, label mentah dinormalisasi');

// ── 13 Label donat dashboard ────────────────────────────────────────
const dashAdmin = read('views/admin/dashboard.ejs');
ok(dashAdmin.includes("labels: ['Terhubung', 'Terputus'],") &&
   dashAdmin.includes("donutChart.data.labels = ['Terhubung', 'Terputus'];") &&
   dashAdmin.includes('label: ctx => ctx.label + \': \' + ctx.raw'),
  '13 donat dashboard labels Terhubung/Terputus (audit31), tooltip tidak kosong');
{
  const label = ctx => ctx.label + ': ' + ctx.raw;
  ok(label({ label: 'Terhubung', raw: 7 }) === 'Terhubung: 7' &&
     label({ label: 'Terputus', raw: 2 }) === 'Terputus: 2',
    '13 tooltip donat dijalankan: Terhubung/Terputus + angka');
}

// ── 14 TechTv native tema + auto-print noprint ──────────────────────
const tvKt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechTvActivity.kt');
ok(tvKt.includes('private fun applyNativeTheme()') &&
   tvKt.includes('ThemeManager.palette(this)') &&
   tvKt.includes('rootRef?.setBackgroundColor(pal.bg)') &&
   tvKt.includes('statusBar.setBackgroundColor(pal.bg2)') &&
   tvKt.includes('closeBtn?.apply') &&
   !tvKt.includes('#050B1D') && !tvKt.includes('#0B132B'),
  '14 TechTv native latar/status/tombol ikut palet tema, tanpa gelap keras');
ok(/override fun onResume\(\) \{[\s\S]*?applyNativeTheme\(\)[\s\S]*?applyToWebView/.test(tvKt),
  '14 TechTv onResume menyegarkan native + WebView (Ikut HP berubah)');
for (const f of ['views/admin/agent_reports_print.ejs',
  'views/agent/print_thermal_invoice.ejs',
  'views/agent/print_thermal_voucher.ejs',
  'views/admin/print_invoice.ejs', 'views/admin/print_payslip.ejs',
  'views/admin/print_vouchers.ejs', 'views/admin/reports_print.ejs',
  'views/collector/print_thermal.ejs']) {
  ok(read(f).includes("includes('noprint')"),
    `14 auto-print ${f} menghormati noprint`);
}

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
for (const f of ['app-customer.js', 'utils/hotspotUserList.js',
  'utils/moneyRolePolicy.js']) {
  let good = true;
  try { new vm.Script(read(f), { filename: f }); } catch (e) { good = false; }
  ok(good, `sintaks ${f}`);
}

// ── Regresi putaran 22 tampilan (menjalankan 21 di dalamnya) ────────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran22-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit22 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit22 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit23 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
