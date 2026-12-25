'use strict';
/**
 * Audit putaran 26 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Kontras badge/tombol/ikon jenuh berteks putih (promo/reports/
 * agents/technicians/settings/WA/kamera + sapu kelas sama web &
 * Android menuButton/bgMap) >= 4,5; cetak Ctrl+P nav/fixed semua
 * peran/publik disembunyikan; Inggris mentah (Approve/Reject,
 * Selling Report, Shared Users, ONLINE/OFFLINE pelanggan, Summon,
 * e.g., Serial Number, Undo, Error:) jadi Indonesia; fallback kode
 * mentah (reasonLabel/type, employee_type, status AP, source) jadi
 * label Indonesia/belum terbaca; pesan server semua lewat helper
 * aman (agents/olts/whatsapp/monitoring/dashboard toast + sapuan).
 * EJS compile, sintaks JS inline, regresi 25 (menjalankan 24/23).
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
function extractFn(src, name, endMarker) {
  const start = src.indexOf('function ' + name);
  if (start < 0) return '';
  const end = endMarker ? src.indexOf(endMarker, start) : -1;
  return end > start ? src.slice(start, end) : src.slice(start);
}
function runFns(code, names, extra) {
  const sandbox = Object.assign({}, extra || {});
  vm.createContext(sandbox);
  vm.runInContext(code + names.map(x => `; this.${x} = ${x};`).join(''), sandbox);
  return sandbox;
}
const lum = hex => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const rasio = (a, b) => {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// ── 1 Kontras web ───────────────────────────────────────────────────
{
  const promo = read('views/admin/promo_slides.ejs');
  const pasangan = [...promo.matchAll(/background:(#[0-9a-f]{6});\s*color:white/g)]
    .map(m => m[1]);
  ok(pasangan.length >= 6 && pasangan.every(c => rasio('#ffffff', c) >= 4.5) &&
     !/background:#(ef4444|f59e0b|22c55e)[; ]/.test(promo),
    '1 badge promo_slides putih >= 4,5 (' + pasangan.join(',') + ')');
  const reports = read('views/admin/reports.ejs');
  const dipilih = (reports.match(/background:(#[0-9a-f]{6});color:#fff[^>]*>Dipilih/) || [])[1];
  ok(dipilih && rasio('#ffffff', dipilih) >= 4.5,
    '1 badge Dipilih reports putih >= 4,5 (' + dipilih + ')');
  for (const f of ['views/admin/agents.ejs', 'views/admin/technicians.ejs',
                   'views/admin/settings.ejs']) {
    const s = read(f);
    ok(!s.includes('background:#0284c7;color:#fff') &&
       s.includes('background:#0369a1;color:#fff') &&
       rasio('#ffffff', '#0369a1') >= 4.5,
      '1 ' + f + ' putih/#0369a1 >= 4,5, bukan #0284c7');
  }
  const billing = read('views/admin/billing.ejs');
  ok((billing.match(/background:#25d366;color:#0b1220/g) || []).length === 2 &&
     rasio('#0b1220', '#25d366') >= 4.5 &&
     !billing.includes('background:#25d366;color:white'),
    '1 ikon WA billing gelap di hijau WA >= 4,5');
  for (const f of ['views/collector/attendance.ejs', 'views/tech/attendance.ejs']) {
    const s = read(f);
    ok(!s.includes('background: #10b981; color: white') &&
       (s.match(/background: #047857; color: white/g) || []).length === 2,
      '1 tombol kamera ' + f + ' putih/#047857 >= 4,5');
  }
  for (const f of ['views/admin/acs.ejs', 'views/admin/acs_device.ejs']) {
    ok(read(f).includes('background:#047857; color:white'),
      '1 tombol simpan sandi ' + f + ' putih/#047857 >= 4,5');
  }
  // Sapu kelas sama: semua baris teks putih + latar hex di views/admin.css
  const gagal = [];
  let total = 0;
  for (const file of [...walkFiles('views', '.ejs'), 'public/css/admin.css']) {
    read(file).split('\n').forEach((line, i) => {
      if (!/color\s*:\s*(white|#fff\b|#ffffff)/i.test(line)) return;
      for (const m of line.matchAll(/background(?:-color)?\s*:[^;{}]*/gi)) {
        for (const hx of m[0].matchAll(/#[0-9a-f]{6}\b/gi)) {
          total++;
          if (rasio('#ffffff', hx[0]) < 4.5) {
            gagal.push(`${file}:${i + 1} ${hx[0]}=${rasio('#ffffff', hx[0]).toFixed(2)}`);
          }
        }
      }
    });
  }
  ok(total >= 80 && gagal.length === 0,
    `1 sapu ${total} latar hex berteks putih semua >= 4,5` +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
}

// ── 1b Kontras Android menuButton + ThemeManager bgMap ─────────────
{
  const menu = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminAllMenusFragment.kt');
  const warna = [...menu.matchAll(/MenuItem\("[^"]+", "[^"]+", "(#[0-9A-Fa-f]{6})"/g)]
    .map(m => m[1]);
  const gagal = warna.filter(c => rasio('#ffffff', c) < 4.5);
  ok(warna.length >= 30 && gagal.length === 0 &&
     !menu.includes('"#3B82F6"') && !menu.includes('"#F59E0B"') &&
     !menu.includes('"#8B5CF6"'),
    `1 Android ${warna.length} warna menuButton putih semua >= 4,5` +
    (gagal.length ? ': ' + gagal.join(',') : ''));
  const tema = read('android-app/app/src/main/java/net/gobes/billing/util/ThemeManager.kt');
  const bgMap = tema.slice(tema.indexOf('private fun bgMap'),
                           tema.indexOf('private fun textMap'));
  const peta = {};
  for (const m of bgMap.matchAll(/c\("(#[0-9A-F]{6})"\) to c\("(#[0-9A-F]{6})"\)/g)) {
    peta[m[1]] = m[2];
  }
  const wajib = ['#3B82F6', '#F59E0B', '#8B5CF6', '#EF4444', '#10B981', '#25D366'];
  ok(wajib.every(c => peta[c] && rasio('#ffffff', peta[c]) >= 4.5),
    '1 ThemeManager bgMap memetakan ' + wajib.join('/') +
    ' ke gelap >= 4,5 (' + wajib.map(c => peta[c]).join(',') + ')');
  const jenuh = tema.slice(tema.indexOf('saturatedButtonBg'),
                           tema.indexOf('private fun mapped'));
  ok(!jenuh.includes('"#8B5CF6"') && !jenuh.includes('"#3B82F6"') &&
     !jenuh.includes('"#F59E0B"'),
    '1 saturatedButtonBg tidak lagi menahan warna < 4,5 apa adanya');
  // Sapu tint tombol Android: terpetakan bgMap atau putihnya cukup.
  const ktFiles = walkFiles('android-app/app/src/main/java', '.kt');
  const tintGagal = [];
  let tintTotal = 0;
  for (const file of ktFiles) {
    for (const line of read(file).split('\n')) {
      if (!/backgroundTintList|setBackgroundColor\(Color\.parseColor/.test(line)) continue;
      for (const m of line.matchAll(/#[0-9A-Fa-f]{6}/g)) {
        tintTotal++;
        const c = m[0].toUpperCase();
        const efektif = peta[c] || c;
        if (rasio('#ffffff', efektif) < 4.5) tintGagal.push(`${file} ${c}`);
      }
    }
  }
  ok(tintTotal >= 40 && tintGagal.length === 0,
    `1 sapu ${tintTotal} tint tombol Android efektif putih >= 4,5` +
    (tintGagal.length ? ': ' + tintGagal.join(', ') : ''));
}

// ── 2 Cetak Ctrl+P nav/fixed ────────────────────────────────────────
{
  const sembunyi = ['.bottom-nav', '.customer-bottom-nav',
    '.customer-public-bottom-nav', '.bn', '.top-nav', '.navbar',
    '.sidebar', '.topbar', '.floating-wa', '#pwa-install-banner',
    '.gobes-role-theme-btn', '.toast-notif', '#soundboxToastContainer',
    '.gobes-palette.open', '.modal.show', '.print-controls',
    '.leaflet-control-container'];
  for (const f of ['views/partials/theme_bootstrap.ejs', 'public/css/admin.css']) {
    const s = read(f);
    const blok = s.slice(s.indexOf('Audit26 tampilan: cetak'));
    ok(blok.includes('@media print') &&
       sembunyi.every(sel => blok.includes(sel)) &&
       blok.includes('display:none!important'),
      '2 ' + f + ' @media print menyembunyikan nav/fixed semua peran');
  }
  const peran = {
    'seller': 'views/agent/dashboard.ejs',
    'kolektor dashboard': 'views/collector/dashboard.ejs',
    'kolektor absensi': 'views/collector/attendance.ejs',
    'pelanggan': 'views/dashboard.ejs',
    'teknisi (header)': 'views/tech/partials/header.ejs',
    'publik tentang': 'views/about.ejs',
    'publik kontak': 'views/contact.ejs',
    'publik privasi': 'views/privacy.ejs',
  };
  ok(Object.values(peran).every(f => read(f).includes('theme_bootstrap')),
    '2 halaman seller/kolektor/pelanggan/teknisi/publik memuat aturan cetak bersama');
  ok(read('views/login.ejs').includes(
       '@media print{.customer-public-bottom-nav,.floating-wa,#pwa-install-banner'),
    '2 login publik nav bawah/WA melayang/banner PWA tidak tercetak');
  ok(read('views/isolated.ejs').includes('@media print{.modal{display:none!important}}'),
    '2 isolated modal fixed tidak tercetak');
  ok(read('views/partials/customer_bottom_nav.ejs').includes(
       '@media print { .customer-bottom-nav { display: none !important; } }'),
    '2 customer_bottom_nav mandiri tidak tercetak');
  ok(read('views/admin/mikrotik_display.ejs').includes(
       '@media print{.noc-chat-fab,.noc-chat-panel,.ai-voice-hud,.gobes-fs-toast,.noc-overlay'),
    '2 NOC fab/panel/HUD/toast/overlay fixed tidak tercetak');
  ok(read('views/admin/map_mobile.ejs').includes(
       '@media print{.top-controls,.leaflet-control-container{display:none!important}') &&
     read('public/css/admin.css').includes(
       '#map.gobes-fs-fallback,#ap-map.gobes-fs-fallback{position:static!important'),
    '2 peta HP kontrol disembunyikan, peta fullscreen-fallback statis saat cetak');
}

// ── 3 Inggris mentah -> Indonesia ───────────────────────────────────
{
  const semua = walkFiles('views', '.ejs').map(f => [f, read(f)]);
  const cari = re => semua.filter(([, s]) => re.test(s)).map(([f]) => f);
  ok(cari(/title="Approve"|title="Reject"/).length === 0 &&
     read('views/admin/collector_payments.ejs').includes('title="Setujui"') &&
     read('views/admin/collector_payments.ejs').includes('title="Tolak"'),
    '3 collector_payments Approve/Reject jadi Setujui/Tolak');
  ok(cari(/Selling Report/).length === 0 &&
     read('views/admin/agent_reports.ejs').includes('Total Mikhmon (Laporan Penjualan)'),
    '3 agent_reports Selling Report jadi Laporan Penjualan');
  ok(cari(/Shared Users/).length === 0 &&
     read('views/admin/mikrotik.ejs').includes('>Pengguna Bersama</label>'),
    '3 mikrotik Shared Users jadi Pengguna Bersama');
  const cust = read('views/admin/customers.ejs');
  ok(!cust.includes('</i>ONLINE') && !cust.includes('</i>OFFLINE') &&
     (cust.match(/TERHUBUNG/g) || []).length >= 2 &&
     (cust.match(/TERPUTUS/g) || []).length >= 2,
    '3 customers ONLINE/OFFLINE jadi TERHUBUNG/TERPUTUS');
  ok(cari(/Summon Terpilih|Summon \/|'Gagal memproses bulk|mengirim summon/).length === 0 &&
     read('views/admin/acs.ejs').includes('Panggil Terpilih') &&
     read('views/admin/dashboard.ejs').includes('Panggil Terpilih'),
    '3 acs+dashboard Summon jadi Panggil');
  ok(cari(/placeholder="e\.g\.|\(e\.g\./).length === 0 &&
     read('views/admin/acs.ejs').includes('placeholder="contoh: 100"'),
    '3 e.g. jadi contoh: (acs + sapuan)');
  ok(cari(/Serial [Nn]umber/).length === 0 &&
     read('views/admin/inventory.ejs').includes('aria-label="Nomor seri"'),
    '3 Serial Number (termasuk aria inventory) jadi Nomor Seri');
  const undoMentah = semua.filter(([f, s]) =>
    f !== 'views/admin/partials/app_map_bridge.ejs' &&
    /↩ Undo|Undo Terakhir|Undo Kosong|'Undo: |di-undo|Undo tersedia/.test(s))
    .map(([f]) => f);
  ok(undoMentah.length === 0 &&
     read('views/admin/ap_voucher.ejs').includes('↩ Urungkan Terakhir') &&
     read('views/admin/map.ejs').includes('↩ Urungkan Terakhir') &&
     read('views/admin/partials/app_map_bridge.ejs').includes("'Urungkan'"),
    '3 ap_voucher+map Undo jadi Urungkan, bridge teknisi ikut menyembunyikan' +
    (undoMentah.length ? ': ' + undoMentah.join(',') : ''));
  ok(!read('views/admin/olts.ejs').includes('<strong>Error:</strong>') &&
     read('views/admin/olts.ejs').includes('<strong>Galat:</strong>'),
    '3 olts Error: jadi Galat:');
}

// ── 4 Fallback kode mentah ──────────────────────────────────────────
{
  const noc = read('views/admin/mikrotik_display.ejs');
  ok(!noc.includes('reasonLabel[r] || r') &&
     !noc.includes('reasonLabel[a.type] || a.type') &&
     noc.includes("reasonLabel[r] || 'alasan belum terbaca'") &&
     noc.includes("reasonLabel[a.type] || 'Peringatan belum terbaca'") &&
     noc.includes("pulseText.textContent = 'BELUM TERBACA'"),
    '4 mikrotik_display reasonLabel/type tak dikenal belum terbaca, health tak dikenal bukan NORMAL');
  const att = read('views/admin/attendance.ejs');
  ok(!att.includes('typeLabel[att.employee_type] || att.employee_type') &&
     (att.match(/Jabatan belum terbaca/g) || []).length >= 3 &&
     read('views/admin/payroll.ejs').includes(
       "|| 'Jabatan belum terbaca';"),
    '4 attendance/payroll employee_type tak dikenal Jabatan belum terbaca');
  const ap = read('views/admin/ap_voucher.ejs');
  const f = runFns(extractFn(ap, 'apStatusKey', '  // Sama persis'),
    ['apStatusKey', 'apStatusLabel']);
  ok(f.apStatusLabel({ status: 'online' }) === 'Terhubung' &&
     f.apStatusLabel({ status: 'offline' }) === 'Terputus' &&
     f.apStatusLabel({ status: 'aneh' }) === 'Belum terbaca' &&
     f.apStatusLabel({}) === 'Belum terbaca' &&
     f.apStatusKey('aneh') === 'unknown' && f.apStatusKey(undefined) === 'unknown',
    '4 apStatusLabel/apStatusKey dijalankan: status aneh/kosong belum terbaca');
  ok(!ap.includes("esc(link.status||'belum diketahui')") &&
     !ap.includes('||c.status||') && !ap.includes('h.label||h.type') &&
     ap.includes(": item.status === 'disabled' ? 'Nonaktif di MikroTik' : 'Belum terbaca'"),
    '4 ap_voucher status kabel/pelanggan/riwayat/durasi tanpa kode mentah/tebakan Nonaktif');
  const map = read('views/admin/map.ejs');
  const g = runFns(
    extractFn(map, 'isIsolirStatus', '  function presenceLabelOf'),
    ['isIsolirStatus', 'statusLabelOf'],
    { I18N: { statusActive: 'Aktif', statusSuspended: 'Isolir' } });
  ok(g.statusLabelOf({ status: 'active' }) === 'Aktif' &&
     g.statusLabelOf({ status: 'aneh' }) === 'Status belum terbaca' &&
     g.statusLabelOf({}) === 'Status belum terbaca' &&
     !map.includes("escapeHtml(link.status||'belum diketahui')") &&
     !map.includes('h.label||h.type'),
    '4 map statusLabelOf dijalankan + status kabel/riwayat tanpa kode mentah');
  ok(!read('views/admin/agent_reports.ejs').includes('|| R.source') &&
     !read('views/admin/agent_reports.ejs').includes('|| r.source)') &&
     !read('utils/voucherSourceSummary.js').includes('SOURCE_LABELS[r.source] || r.source') &&
     !read('routes/adminPortal.js').includes('|| r.source, r.comment') &&
     read('views/admin/agent_reports.ejs').includes('Sumber belum terbaca'),
    '4 agent_reports/builder/CSV source tak dikenal Sumber belum terbaca');
}

// ── 4b Pesan server lewat helper aman ───────────────────────────────
{
  const wajib = {
    'views/admin/agents.ejs': ['gobesErrorText(res && res.error'],
    'views/admin/olts.ejs': ['gobesErrorText(e && e.error',
      'gobesErrorText(data && (data.message || data.error)'],
    'views/admin/whatsapp.ejs': ['gobesErrorText(data && (data.error || data.message)'],
    // Audit30: sink result.message monitoring ikut terhapus bersama
    // modal ACS kode mati di halaman itu (versi hidup di dashboard).
    'views/admin/monitoring.ejs': [
      'pesanAmanMonitoring(dependencies.genieacs.message',
      'pesanAmanMonitoring(r.error'],
    'views/admin/dashboard.ejs': ['msg = gobesErrorText(msg,',
      'gobesErrorText(d && d.message', 'gobesErrorText(a && a.message'],
  };
  ok(Object.entries(wajib).every(([f, potongan]) =>
       potongan.every(p => read(f).includes(p))),
    '4 pesan server agents/olts/whatsapp/monitoring/dashboard toast lewat helper aman');
  // Sapu sink pesan server: esc/innerText/textContent/toast/alert
  const mentah = [];
  let total = 0;
  for (const file of walkFiles('views', '.ejs')) {
    read(file).split('\n').forEach((line, i) => {
      if (!/\.(message|error)\b/.test(line)) return;
      if (!/(escHtml|escapeHtml|\besc\(|innerHTML|innerText|textContent|showToast|alert\(|confirm\()/.test(line)) return;
      total++;
      if (!/gobesErrorText\(|gobesPesanAman\(|teksBersih\(|pesanAmanMonitoring\(/.test(line) &&
          !line.includes('console.error') &&
          !line.includes("typeof m.message === 'string'") &&
          !line.includes("typeof n.message === 'string'")) {
        mentah.push(`${file}:${i + 1}`);
      }
    });
  }
  ok(total >= 30 && mentah.length === 0,
    `4 sapu ${total} sink pesan server semua lewat helper aman` +
    (mentah.length ? ': ' + mentah.join(', ') : ''));
  // Helper EJS monitoring dijalankan
  const mon = read('views/admin/monitoring.ejs');
  const seg = mon.slice(mon.indexOf('const pesanAmanMonitoring'),
                        mon.indexOf('%>', mon.indexOf('const pesanAmanMonitoring')));
  const f = runFns(seg, ['pesanAmanMonitoring']);
  ok(f.pesanAmanMonitoring(undefined, 'Cadangan') === 'Cadangan' &&
     f.pesanAmanMonitoring({}, 'Cadangan') === 'Cadangan' &&
     f.pesanAmanMonitoring({ message: { message: 'ACS menolak' } }, 'Cadangan') === 'ACS menolak' &&
     f.pesanAmanMonitoring('Failed to fetch', 'Cadangan').startsWith('Koneksi ke server gagal') &&
     f.pesanAmanMonitoring('undefined', 'Cadangan') === 'Cadangan' &&
     f.pesanAmanMonitoring('Bot terhubung', 'Cadangan') === 'Bot terhubung',
    '4 pesanAmanMonitoring dijalankan: objek/undefined/Failed to fetch aman');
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
        .replace(/<%#[\\s\S]*?%>/g, '');
      if (!code.trim()) continue;
      blocks++;
      try { new vm.Script(code); } catch (e) { bad.push(`${file}: ${e.message}`); }
    }
  }
  ok(bad.length === 0, `sintaks JS inline ${blocks} blok views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
for (const file of ['utils/voucherSourceSummary.js', 'routes/adminPortal.js']) {
  let good = true;
  try { new vm.Script(read(file), { filename: file }); } catch (e) { good = false; }
  ok(good, `sintaks ${file}`);
}

// ── Regresi putaran 25 tampilan (menjalankan 24/23 di dalamnya) ─────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran25-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit25 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit25 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit26 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
