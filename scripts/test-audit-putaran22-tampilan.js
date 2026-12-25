'use strict';
/**
 * Audit putaran 22 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Peta Voucher Terang token panel, tema+tulisan APK ke WebView
 * peta/Main/TechTv, kredit pil peta APK, grafik ikut tema tanpa
 * reload (NOC PPPoE+Voucher/reports/monitoring), pratinjau cetak
 * HP320 (reports/agent/voucher) geometri A4 tetap, topbar teknisi
 * HP320, modal Semua Hotspot total jujur, label Indonesia/status
 * terpetakan, popup tanggal lahir + badge kode unik, mic tidak
 * kedip keluar layar penuh, legenda sentuh 44px. EJS compile,
 * sintaks JS inline, regresi 21 (menjalankan 20+19 di dalamnya).
 * Bukan bukti HP/TV/printer fisik.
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
// Panel peta voucher = --bg2 admin.css per tema; teks/muted di atasnya.
for (const [theme, panel, text, muted] of [
  ['Gelap', '#111a2e', '#e8eef7', '#a7b8cc'],
  ['Redup', '#24334d', '#eef4fb', '#b8c7da'],
  ['Terang', '#fffdf7', '#1e293b', '#52637a'],
]) {
  ok(contrast(text, panel) >= 4.5 && contrast(muted, panel) >= 4.5,
    `1 kontras panel peta voucher ${theme} teks ${contrast(text, panel).toFixed(2)} muted ${contrast(muted, panel).toFixed(2)} >= 4,5`);
}
// Badge kode unik isolated: Terang #92400e di #fef3c7, Gelap emas di tint gelap.
ok(contrast('#92400e', '#fef3c7') >= 4.5,
  `9 kontras kode unik Terang ${contrast('#92400e', '#fef3c7').toFixed(2)} >= 4,5`);
ok(contrast('#ffffff', '#c2410c') >= 4.5,
  `9 kontras tombol popup tanggal lahir ${contrast('#ffffff', '#c2410c').toFixed(2)} >= 4,5`);

// ── 1 Peta Voucher Terang: token panel tema ─────────────────────────
const ap = read('views/admin/ap_voucher.ejs');
ok(ap.includes('.ap-map-actions{background:var(--bg2);color:var(--text);border:1px solid var(--border)') &&
   ap.includes('.topology-summary div{background:var(--bg2);color:var(--text);border:1px solid var(--border)') &&
   ap.includes('.map-legend{position:absolute;left:10px;bottom:26px;z-index:1001;background:var(--bg2);color:var(--text);border:1px solid var(--border)'),
  '1 aksi/ringkasan/legenda peta voucher token panel tema, bukan gelap keras');
ok(!/\.ap-map-actions\{background:rgba\(15,23,42/.test(ap) &&
   !/\.topology-summary div\{background:rgba\(15,23,42/.test(ap) &&
   !/\.map-legend\{[^}]*background:rgba\(15,23,42/.test(ap),
  '1 tidak ada sisa panel gelap keras di tiga permukaan itu');
const bridge = read('views/admin/partials/app_map_bridge.ejs');
ok(bridge.includes("background:var(--bg2);color:var(--text);border:1px solid var(--border);font-weight:700"),
  '1 catatan teknisi app_map_bridge token panel tema');

// ── 2 Tema + tulisan Besar APK ke WebView ───────────────────────────
const themeKt = read('android-app/app/src/main/java/net/gobes/billing/util/ThemeManager.kt');
ok(themeKt.includes('fun webTheme(context: Context): String') &&
   themeKt.includes('MODE_SYSTEM -> if (isSystemNight(context)) "dark" else "light"') &&
   themeKt.includes('fun webTextZoom(context: Context): Int') &&
   themeKt.includes('(fontScale(context) * 100).toInt().coerceIn(100, 115)'),
  '2 webTheme Ikut HP diterjemahkan + textZoom Besar 115/Normal 100');
ok(themeKt.includes('fun applyToWebView(webView: WebView)') &&
   themeKt.includes('webView.settings.textZoom = webTextZoom(webView.context)') &&
   themeKt.includes("localStorage.setItem('app-theme',t)") &&
   themeKt.includes("localStorage.setItem('gobes-theme-mode','manual')") &&
   themeKt.includes("d.setAttribute('data-theme',t)") &&
   themeKt.includes("d.setAttribute('data-app-theme',t)") &&
   themeKt.includes("'gobes-theme-change'"),
  '2 applyToWebView menulis app-theme + atribut + event grafik');
ok(themeKt.includes("if(localStorage.getItem('app-theme')!==t)") &&
   themeKt.includes("if(d.getAttribute('data-theme')!==t)") &&
   !themeKt.includes('reload()') && !themeKt.includes('loadUrl'),
  '2 tanpa reload loop: hanya ganti bila beda, tidak memuat ulang');
{
  // JS suntikan dijalankan: tema ditulis sekali, panggilan kedua
  // tidak mengganti atribut lagi (tidak ada putaran).
  const m = themeKt.match(/evaluateJavascript\(\s*"\(function\(\)\{try\{var t='\$t';" \+([\s\S]*?),\s*null/);
  ok(!!m, '2 skrip suntikan WebView ditemukan untuk dijalankan');
  if (m) {
    const fnStart = themeKt.indexOf('fun applyToWebView');
    const fnSeg = themeKt.slice(fnStart, themeKt.indexOf('fun wrapFontScale', fnStart));
    const parts = [...fnSeg.matchAll(/"([^"]*)"/g)].map(x => x[1]);
    const store = {}; let attrSets = 0; const attrs = {};
    const sandbox = {
      localStorage: {
        getItem: k => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = v; },
      },
      document: {
        documentElement: {
          getAttribute: k => attrs[k] || null,
          setAttribute: (k, v) => { attrSets++; attrs[k] = v; },
          classList: { toggle() {} },
        },
        body: { classList: { toggle() {} } },
      },
      window: { dispatchEvent() {} },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    };
    vm.createContext(sandbox);
    const script = parts.join('').replace("'$t'", "'light'");
    vm.runInContext(script, sandbox);
    const setsAfterFirst = attrSets;
    vm.runInContext(script, sandbox);
    ok(store['app-theme'] === 'light' && store['gobes-theme-mode'] === 'manual' &&
       attrs['data-theme'] === 'light' && attrs['data-app-theme'] === 'light' &&
       attrSets === setsAfterFirst,
      '2 skrip suntikan dijalankan 2x: app-theme light, atribut tidak diganti ulang');
  }
}
const mapKt = read('android-app/app/src/main/java/net/gobes/billing/ui/map/NetworkMapFragment.kt');
const mainKt = read('android-app/app/src/main/java/net/gobes/billing/ui/main/MainActivity.kt');
const tvKt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechTvActivity.kt');
ok((mapKt.match(/ThemeManager\.applyToWebView/g) || []).length >= 2 &&
   mapKt.includes('WebViewPolicy.isSameOrigin(url, getBaseUrl())'),
  '2 WebView peta: setup + onPageFinished origin server');
ok((mainKt.match(/ThemeManager\.applyToWebView/g) || []).length >= 3 &&
   mainKt.includes('fun onThemePicked()') &&
   /onThemePicked\(\) \{[\s\S]*?applyToWebView\(it\)/.test(mainKt),
  '2 WebView Main: setup + halaman selesai + tema dipilih di tempat');
ok(tvKt.includes('ThemeManager.wrapFontScale(newBase)') &&
   tvKt.includes('ThemeManager.applyToActivity(this)') &&
   (tvKt.match(/ThemeManager\.applyToWebView/g) || []).length >= 2,
  '2 TechTv wrapFontScale + ThemeManager + WebView NOC tema/tulisan');

// ── 3 Kredit pil peta APK ───────────────────────────────────────────
ok(bridge.includes("credit.id = 'appMapCredit'") &&
   bridge.includes("credit.textContent = 'Created by Cyber 004'") &&
   bridge.includes('pointer-events:none') &&
   bridge.includes("if (!document.getElementById('appMapCredit'))"),
  '3 pil kredit kecil pointer-events none, dibuat sekali (tanpa loop observer)');
ok(bridge.includes('.sidebar,.topbar{display:none!important}'),
  '3 konteksnya benar: sidebar kredit web memang disembunyi di APK');

// ── 4 Grafik ikut tema tanpa reload ─────────────────────────────────
const gobesUi = read('public/js/gobes-ui.js');
ok(gobesUi.includes("window.dispatchEvent(new CustomEvent('gobes-theme-change'") &&
   gobesUi.includes('var themeChanged=lastAppliedTheme!==null&&lastAppliedTheme!==t') &&
   gobesUi.includes("window.addEventListener('storage'") &&
   gobesUi.includes("e.key==='app-theme'"),
  '4 gobes-ui mengabari perubahan tema nyata + antar-tab');
const bootstrap = read('views/partials/theme_bootstrap.ejs');
ok(bootstrap.includes("'gobes-theme-change'") &&
   bootstrap.includes('var themeChanged=lastAppliedTheme!==null&&lastAppliedTheme!==t'),
  '4 theme_bootstrap peran mengabari perubahan tema yang sama');
const noc = read('views/admin/mikrotik_display.ejs');
ok(noc.includes("window.addEventListener('gobes-theme-change',function(){terapkan(true);})") &&
   noc.includes('function terapkan(force)'),
  '4 NOC mendengar event APK/tema dan memaksa gambar ulang grafik');
ok(noc.includes("repaintChart(trafficChart, 'traffic-live-chart'") &&
   noc.includes("repaintChart(voucherChart, 'traffic-voucher-chart'") &&
   noc.includes('scales.x.grid.color = chartColors.grid') &&
   noc.includes('scales.y.ticks.color = chartColors.text') &&
   noc.includes('scales.y.title.color = chartColors.muted') &&
   noc.includes('tooltip.backgroundColor = chartColors.surface') &&
   noc.includes("chart.update('none')"),
  '4 NOC PPPoE+Voucher: garis/gradien/sumbu/grid/tooltip digambar ulang');
const reports = read('views/admin/reports.ejs');
ok(reports.includes('const revenueChart = new Chart') &&
   reports.includes("window.addEventListener('gobes-theme-change', segarkanTemaGrafikLaporan)") &&
   reports.includes('revenueChart.options.scales.x.grid.color = ct.grid') &&
   reports.includes('revenueChart.options.plugins.legend.labels.color = ct.text') &&
   reports.includes("revenueChart.update('none')") &&
   !reports.includes("borderColor: 'var(--"),
  '4 reports grafik ikut tema; canvas tidak lagi diberi var(--...)');
const monitoring = read('views/admin/monitoring.ejs');
ok(monitoring.includes('segarkanTemaGrafikMonitoring') &&
   monitoring.includes('cpuChart.data.datasets[0].borderColor = ct.accent') &&
   monitoring.includes('memoryChart.data.datasets[0].borderColor = ct.violet') &&
   monitoring.includes('[cpuChart, memoryChart].forEach') &&
   monitoring.includes("chart.update('none')"),
  '4 monitoring CPU+memori ikut tema tanpa reload');

// ── 5 Pratinjau cetak HP320, geometri A4 tetap ──────────────────────
const reportsPrint = read('views/admin/reports_print.ejs');
ok(reportsPrint.includes('.kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }') &&
   reportsPrint.includes('.sig-box { width: auto; flex: 1 1 0; min-width: 0; }') &&
   reportsPrint.includes('.report-header { flex-direction: column; gap: 8px; }'),
  '5 reports_print HP: KPI 4 jadi 2x2 + tanda tangan lentur + kop bertumpuk');
{
  // 320 - padding body 20 - padding wrapper 28 - celah 8 = 264; 2 kolom = 132.
  ok((320 - 20 - 28 - 8) / 2 === 132 &&
     reportsPrint.includes('@page {\n      size: A4 portrait;\n      margin: 12mm 15mm;\n    }') &&
     reportsPrint.includes('.kpi-grid {\n      display: grid;\n      grid-template-columns: repeat(4, 1fr);') &&
     reportsPrint.includes('.sig-box {\n      width: 220px;'),
    '5 reports_print cetak A4 + KPI 4 kolom + tanda tangan 220px tidak berubah');
}
const agentPrint = read('views/admin/agent_reports_print.ejs');
ok(agentPrint.includes('.tbl-scroll{overflow-x:auto') &&
   (agentPrint.match(/class="tbl-scroll"/g) || []).length === 2 &&
   agentPrint.includes('.tbl-scroll table{width:max-content;min-width:100%}') &&
   agentPrint.includes('@media print{.no-print{display:none}body{margin:0}.tbl-scroll{overflow:visible}}') &&
   agentPrint.includes('@page{size:A4 landscape;margin:10mm}'),
  '5 agent_reports_print tabel 9 kolom geser di layar, cetak A4 landscape utuh');
const printVouchers = read('views/admin/print_vouchers.ejs');
ok(printVouchers.includes('.grid, .v-grid { grid-template-columns: 1fr !important; }') &&
   printVouchers.includes('.g { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }') &&
   printVouchers.includes('@media screen { body { overflow-x: auto; } .tpl { width: 200mm; margin: 0 auto; } }') &&
   printVouchers.includes('@media print { body { padding: 0 !important; } .tpl { width: 200mm; } }') &&
   printVouchers.includes('@page { size: A4 portrait; margin: 5mm; }'),
  '5 voucher Cards/Simple 1 kolom + Minimal 2 di HP, MKS 200mm geser layar, cetak tetap');
{
  const { renderMikhmonPrint } = require(path.join(root, 'utils/mikhmonPrintTemplate'));
  const vouchers = Array.from({ length: 32 }, (_, i) => ({
    code: 'KODE' + i, password: 'KODE' + i,
  }));
  const html = renderMikhmonPrint({
    vouchers, batch: { price: 5000, validity: '1d', profile_name: 'Uji' },
    logo: '', qrByCode: {}, hotspotHost: '',
  });
  ok((html.match(/class="mks-card"/g) || []).length === 32 &&
     html.includes('grid-template-columns:repeat(4,49.25mm)') &&
     html.includes('width:200mm'),
    '5 MKS fixture 32 voucher geometri 4x49,25mm=200mm tidak berubah');
}

// ── 6 Topbar teknisi HP320 ──────────────────────────────────────────
const techHeader = read('views/tech/partials/header.ejs');
ok(techHeader.includes('@media (max-width: 560px)') &&
   techHeader.includes('.top-nav-title { flex: 1 1 100%; font-size: 17px; }') &&
   techHeader.includes('.top-nav .gobes-role-theme-btn { margin-left: auto; }') &&
   techHeader.includes('body { padding-top: 122px; }') &&
   techHeader.includes('class="top-nav-actions"'),
  '6 topbar teknisi HP: judul baris sendiri, aksi+tema baris bawah');
ok(techHeader.includes('min-width: 44px;') && techHeader.includes('min-height: 44px;'),
  '6 tombol topbar teknisi target sentuh 44px');

// ── 7 Modal Semua Hotspot total jujur ───────────────────────────────
const mikrotik = read('views/admin/mikrotik.ejs');
ok(mikrotik.includes('id="all-hotspot-total" style="font-weight:700;color:var(--text)">--</span> pengguna') &&
   mikrotik.includes("if (totalEl) totalEl.textContent = '--';\n    tbody.innerHTML = '<tr><td colspan=\"4\" class=\"text-center text-muted\">Memuat…</td></tr>';") &&
   mikrotik.includes('Data pengguna hotspot belum terbaca: '),
  '7 modal Semua Hotspot: awal/memuat/gagal total -- belum terbaca, bukan 0/basi');
ok(mikrotik.includes('let allHotspotModalSeq = 0;') &&
   (mikrotik.match(/seq !== allHotspotModalSeq/g) || []).length === 2 &&
   mikrotik.includes('totalEl.textContent = String(data.totalAll ?? data.total ?? rows.length)'),
  '7 balapan buka modal dijaga urutan; sukses tetap total asli server');
ok(!/id="(online-users|offline-users|hotspot-online|all-secrets|all-hotspot)-total"[^>]*>0</.test(mikrotik),
  '7 sapu modal sekelas: tidak ada total awal 0');

// ── 8 Indonesia + status terpetakan ─────────────────────────────────
const acsDevice = read('views/admin/acs_device.ejs');
ok(acsDevice.includes("'Modem Terhubung' : 'Modem Terputus'") &&
   acsDevice.includes('Inform Terakhir:') &&
   acsDevice.includes('Perangkat Terhubung (Langsung)') &&
   !acsDevice.includes('Device Online') && !acsDevice.includes('Connected Clients') &&
   !acsDevice.includes('<%= client.status'),
  '8 acs_device Indonesia, status klien terpetakan bukan mentah');
const dashAdmin = read('views/admin/dashboard.ejs');
ok(dashAdmin.includes('Perangkat Terhubung (Langsung)') &&
   dashAdmin.includes('| Antrean: ') &&
   !dashAdmin.includes('Connected Clients') &&
   !dashAdmin.includes('${escHtml(u.status') &&
   dashAdmin.includes('lastInform: "Inform Terakhir"'),
  '8 modal perangkat dashboard Indonesia, status terpetakan');
const customers = read('views/admin/customers.ejs');
ok(customers.includes("list('Beda status aktif'") &&
   customers.includes("r.mikrotikDisabled?'Nonaktif':'Aktif'") &&
   !customers.includes("?'disabled':'enabled'") &&
   !customers.includes('Beda disabled'),
  '8 rekonsiliasi customers Nonaktif/Aktif, tanpa disabled/enabled');
const inventory = read('views/admin/inventory.ejs');
ok(inventory.includes('Status belum terbaca') &&
   (inventory.match(/Jenis belum terbaca/g) || []).length === 2 &&
   inventory.includes("if (s.status === 'available')") &&
   inventory.includes("'Kondisi belum terbaca'") &&
   !inventory.includes('report.status ||'),
  '8 inventory fallback jujur: status/jenis/kondisi tak dikenal tidak ditebak');
const attendance = read('views/admin/attendance.ejs');
ok(attendance.includes("'Status belum terbaca'") &&
   !attendance.includes('<%= att.status'),
  '8 attendance fallback status terpetakan, bukan mentah');
const update = read('views/admin/update.ejs');
ok(update.includes("unknown: 'Status belum terbaca'") &&
   update.includes("|| 'Status belum terbaca'") &&
   update.includes("|| 'status belum terbaca'") &&
   !update.includes('}[gobesnetLast.status] || gobesnetLast') &&
   !update.includes('}[sd.last.status] || sd.last'),
  '8 update fallback status belum terbaca, bukan kode mentah');
ok(reportsPrint.includes('Laba Bersih</div>') &&
   !reportsPrint.includes('Net Profit'),
  '8 reports_print Laba Bersih tanpa Net Profit');
{
  // Pemetaan status dijalankan dari sumber aslinya (acs_device).
  const m = acsDevice.match(/\(\{online:'Terhubung'[^}]*\}\)\[String\(client\.status/);
  let labels = null;
  if (m) {
    const mapSrc = m[0].slice(1, m[0].indexOf('})[') + 1);
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext('this.map = ' + mapSrc + ';', sandbox);
    labels = ['online', 'Offline', 'unknown', 'aneh', '']
      .map(v => sandbox.map[String(v).trim().toLowerCase()] || 'Status Belum Terbaca');
  }
  ok(JSON.stringify(labels) === JSON.stringify(
    ['Terhubung', 'Terputus', 'Belum Terbaca', 'Status Belum Terbaca', 'Status Belum Terbaca']),
    '8 pemetaan status klien dijalankan: online/offline/asing jujur');
}

// ── 9 Popup tanggal lahir + badge kode unik ─────────────────────────
const dashCust = read('views/dashboard.ejs');
ok(dashCust.includes('background:var(--role-panel,#fffdf7);color:var(--role-text,#1e293b)') &&
   !dashCust.includes('background:#fff;color:#111') &&
   dashCust.includes('background:#c2410c;color:#fff'),
  '9 popup tanggal lahir panel token tema, tidak putih menyilaukan di Gelap');
const isolated = read('views/isolated.ejs');
ok(isolated.includes('--unique-bg:#fef3c7;--unique-text:#92400e;--unique-line:#b45309') &&
   isolated.includes('.unique{display:inline-block;margin-top:6px;background:var(--unique-bg);color:var(--unique-text)'),
  '9 badge kode unik isolated token per tema, kontras di Terang');

// ── 10 Mic tidak kedip keluar layar penuh ───────────────────────────
ok(mainKt.includes('private fun micHiddenForCurrentFragment(): Boolean') &&
   mainKt.includes('setMicVisible(!full && voiceAllowed && !micHiddenForCurrentFragment())') &&
   mainKt.includes('setMicVisible(voiceAllowed && !micHiddenForCurrentFragment())'),
  '10 keluar layar penuh + setup topbar: mic tetap sembunyi di peta');
ok((mainKt.match(/micHiddenForCurrentFragment\(\)/g) || []).length >= 6 &&
   !mainKt.includes('setMicVisible(!full && voiceAllowed)'),
  '10 satu penentu mic dipakai layout/scroll/fragment/fullscreen');

// ── 11 Legenda sentuh 44px ──────────────────────────────────────────
for (const f of ['views/admin/ap_voucher.ejs', 'views/admin/map.ejs',
  'views/admin/map_mobile.ejs']) {
  ok(read(f).includes('.map-legend summary{cursor:pointer;font-weight:900;min-height:44px;display:flex;align-items:center}') &&
     !read(f).includes('.map-legend summary{cursor:pointer;font-weight:900;min-height:28px}'),
    `11 legenda ${path.basename(f)} target sentuh 44px`);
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
for (const f of ['public/js/gobes-ui.js', 'utils/mikhmonPrintTemplate.js']) {
  let good = true;
  try { new vm.Script(read(f), { filename: f }); } catch (e) { good = false; }
  ok(good, `sintaks ${f}`);
}

// ── Regresi putaran 21 tampilan (menjalankan 20+19 di dalamnya) ─────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran21-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit21 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit21 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit22 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
