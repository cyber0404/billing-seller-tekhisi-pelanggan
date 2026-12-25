'use strict';
/**
 * Audit putaran 25 — kelompok TAMPILAN, statis/fixture tanpa build.
 * RX/TX N/A jadi belum terbaca (olts/acs_device/teknisi/dashboard),
 * koordinat peta teknisi+map_mobile sah saja (0,0/luar rentang/NaN
 * ditolak, fitBounds maxZoom, kantor kosong jujur bukan Jakarta),
 * modal Ctrl+K status Indonesia + pesan kosong tepat + retry
 * sungguhan, helper pesan aman menyapu alert/throw (undefined/
 * objek/Batch #undefined/isolated RpNaN), MKS kode 12-16 font
 * mengecil geometri tetap, angka palsu OLT total/trafik/port
 * belum terbaca, kontras badge admin/merek OLT/pb/NOC/cetak
 * laporan >= 4,5, status pelanggan modal admin Indonesia dan
 * tidak ditebak active, isolated telepon kosong belum terbaca.
 * EJS compile, sintaks JS inline, regresi 24 (menjalankan 23).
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
function runFns(code, names) {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(code + names.map(x => `; this.${x} = ${x};`).join(''), sandbox);
  return sandbox;
}
// Kontras WCAG
const lum = hex => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const rasio = (a, b) => {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const campur = (fg, alpha, bg) => '#' + [1, 3, 5].map(i => {
  const f = parseInt(fg.slice(i, i + 2), 16);
  const b = parseInt(bg.slice(i, i + 2), 16);
  return Math.round(f * alpha + b * (1 - alpha)).toString(16).padStart(2, '0');
}).join('');

// ── 1+6 RX/TX belum terbaca + angka palsu OLT ──────────────────────
const olts = read('views/admin/olts.ejs');
{
  const seg = extractFn(olts, 'metricText', 'let oltStalePollTimer');
  const f = runFns(seg, ['metricText', 'dayaText', 'jumlahText', 'portText', 'trafficText']);
  const daya = [null, undefined, '', 'N/A', 'n/a', '-', 'null', 'undefined', 'NaN',
    0, '0', '0.00', 'LOS', '-23.50 dBm', '-23,5', 2.1].map(v => f.dayaText(v));
  ok(JSON.stringify(daya) === JSON.stringify(
    ['belum terbaca', 'belum terbaca', 'belum terbaca', 'belum terbaca',
     'belum terbaca', 'belum terbaca', 'belum terbaca', 'belum terbaca',
     'belum terbaca', 'belum terbaca', 'belum terbaca', 'belum terbaca',
     'LOS (sinyal hilang)', '-23.50 dBm', '-23,5', '2.1']),
    '1 dayaText dijalankan: N/A/kosong/0 belum terbaca, LOS + angka asli utuh');
  ok(f.jumlahText(null) === 'belum terbaca' && f.jumlahText(undefined) === 'belum terbaca' &&
     f.jumlahText('') === 'belum terbaca' && f.jumlahText('N/A') === 'belum terbaca' &&
     f.jumlahText(0) === '0' && f.jumlahText(230) === '230' && f.jumlahText(-1) === 'belum terbaca',
    '6 jumlahText: null/kosong belum terbaca, 0 hanya bila server benar mengirim 0');
  ok([null, undefined, '', 0, 'N/A', NaN, -5].every(v => f.trafficText(v) === 'tidak terbaca dari OLT') &&
     f.trafficText(1024) === '1 KB/s',
    '6 trafficText: 0/kosong/N/A tidak terbaca dari OLT, bukan 0 B/s palsu');
  ok(f.portText(161) === '161' && f.portText(null) === 'belum terbaca' &&
     f.portText(0) === 'belum terbaca' && f.portText(70000) === 'belum terbaca' &&
     f.metricText('N/A') === 'tidak terbaca dari OLT',
    '6 portText/metricText: port kosong belum terbaca, bukan 161 karangan');
}
ok(olts.includes('escHtml(dayaText(onu.tx))') && olts.includes('escHtml(dayaText(onu.rx))') &&
   !olts.includes("onu.tx || 'tidak terbaca'") && !olts.includes("onu.rx || 'tidak terbaca'"),
  '1 tabel ONU olts TX/RX lewat dayaText');
ok(olts.includes('<strong id="oid-port">belum terbaca</strong>') &&
   olts.includes('oidPort.innerText = portText(cfg.port);') &&
   olts.includes("oidPort.innerText = 'belum terbaca (banyak OLT)';") &&
   !olts.includes("cfg.port || '161'") && !olts.includes('stats.onus_total || 0'),
  '6 port awal/banyak-OLT belum terbaca, total tanpa || 0 palsu');
{
  const svc = read('services/oltService.js');
  ok(svc.includes('onus_total: null,') && svc.includes("error: 'Tidak ada OLT aktif'") &&
     svc.includes("typeof s.onus_total !== 'number'") && svc.includes('totalsComplete = false;'),
    '6 backend: tanpa OLT aktif + satu OLT belum terbaca = total null, bukan sebagian');
}
{
  const acs = read('views/admin/acs_device.ejs');
  ok(acs.includes('let rxTerbaca =') && acs.includes("['n/a', '-', 'null', 'undefined', 'nan']") &&
     acs.includes('<span class="text-muted">belum terbaca</span>') &&
     !acs.includes("let rxVal = device.rxPower || device.rx_power || '-';"),
    '1 acs_device RX N/A/kosong/0 belum terbaca, bukan N/A dBm');
  const tech = read('views/tech/monitoring.ejs');
  ok(tech.includes('const rxTerbaca =') && tech.includes(": 'belum terbaca';") &&
     !tech.includes("const rxText = d.rxPower || '-';"),
    '1 monitoring teknisi RX N/A/kosong/0 belum terbaca');
  const dash = read('views/admin/dashboard.ejs');
  const f = runFns(extractFn(dash, 'dayaTextDash', '\nconst I18N'), ['dayaTextDash']);
  ok(f.dayaTextDash('N/A') === 'belum terbaca' && f.dayaTextDash(null) === 'belum terbaca' &&
     f.dayaTextDash(0) === 'belum terbaca' && f.dayaTextDash('LOS') === 'LOS (sinyal hilang)' &&
     f.dayaTextDash('-24.10') === '-24.10 dBm' &&
     dash.includes('escHtml(dayaTextDash(d.rxPower))'),
    '1 dashboard admin RX lewat dayaTextDash dijalankan');
  ok(read('views/dashboard.ejs').includes('Number.isFinite(n) && n !== 0'),
    '1 dashboard pelanggan RX 0 belum terbaca, bukan 0,00 dBm');
}

// ── 2 Koordinat peta teknisi + map_mobile ───────────────────────────
const techMap = read('views/tech/map.ejs');
const mapMobile = read('views/admin/map_mobile.ejs');
{
  const f = runFns(extractFn(techMap, 'validCoordTech', '\n  // Pusat awal'),
    ['validCoordTech']);
  const kasus = [[0, 0], [91, 109], [-91, 109], [-7, 181], [-7, -181],
    [NaN, 109], [-7, NaN], ['', 109], [null, 109], [-7, undefined],
    ['abc', 109], [-7.7, 109.2], ['-7.7', '109.2'], [0, 109.2], [-90, 180]];
  ok(JSON.stringify(kasus.map(c => f.validCoordTech(c[0], c[1]))) === JSON.stringify(
    [false, false, false, false, false, false, false, false, false, false,
     false, true, true, true, true]),
    '2 validCoordTech dijalankan: 0,0/luar rentang/NaN/kosong ditolak, sah diterima');
  const line = mapMobile.split('\n').find(l => l.includes('function validCoordM'));
  const g = runFns(line, ['validCoordM']);
  ok(g.validCoordM(0, 0) === false && g.validCoordM(999, 999) === false &&
     g.validCoordM('NaN', 109) === false && g.validCoordM(-7.7, 109.2) === true,
    '2 validCoordM dijalankan: aturan sah yang sama di map_mobile');
}
ok(!techMap.includes('-6.200000') && !techMap.includes('106.816666') &&
   !mapMobile.includes('-6.200000') && !mapMobile.includes('106.816666'),
  '2 kantor kosong tidak diganti koordinat Jakarta diam-diam di kedua peta');
ok(techMap.includes('Lokasi kantor belum terbaca') &&
   techMap.includes('titik pelanggan/ODP koordinatnya belum terbaca/tidak sah') &&
   techMap.includes('id="map-location-warning"') &&
   mapMobile.includes('Lokasi kantor belum terbaca') &&
   mapMobile.includes('id="map-location-warning"'),
  '2 peringatan lokasi kantor/titik tidak sah tertulis jujur di kedua peta');
ok(techMap.includes('if (validCoordTech(odpLat, odpLng))') &&
   techMap.includes('if (validCoordTech(custLat, custLng))') &&
   techMap.includes('validCoordTech(p[0], p[1])') &&
   techMap.includes('validCoordTech(n.lat,n.lng)') &&
   techMap.includes('if (!validCoordTech(myLat, myLng))') &&
   mapMobile.includes('if (validCoordM(odp.lat, odp.lng))') &&
   mapMobile.includes('if (validCoordM(cust.lat, cust.lng))') &&
   mapMobile.includes('validCoordM(pt[0], pt[1])') &&
   mapMobile.includes('if (!validCoordM(lat, lng))'),
  '2 marker/kabel/topologi/GPS kedua peta hanya koordinat sah');
ok(techMap.includes('map.fitBounds(group.getBounds().pad(0.1), { maxZoom: 15 });') &&
   mapMobile.includes('maxZoom: 15 });'),
  '2 fitBounds kedua peta dibatasi maxZoom 15');

// ── 3 Modal Ctrl+K ──────────────────────────────────────────────────
const gobesUi = read('public/js/gobes-ui.js');
{
  const seg = extractFn(gobesUi, 'statusPelangganPalette', 'function render');
  const f = runFns(seg, ['statusPelangganPalette', 'teksPalette']);
  ok(f.statusPelangganPalette('active') === 'Aktif' &&
     f.statusPelangganPalette('suspended') === 'Isolir' &&
     f.statusPelangganPalette('isolated') === 'Isolir' &&
     f.statusPelangganPalette('inactive') === 'Nonaktif' &&
     f.statusPelangganPalette('ditangguhkan') === 'Ditangguhkan' &&
     f.statusPelangganPalette('') === 'Status belum terbaca' &&
     f.statusPelangganPalette('aneh') === 'Status belum terbaca' &&
     f.teksPalette('undefined', 'Nama belum terbaca') === 'Nama belum terbaca',
    '3 status Ctrl+K dijalankan: Indonesia, kosong/aneh belum terbaca');
}
ok(gobesUi.includes("statusPelangganPalette(c.status)") &&
   !gobesUi.includes("(c.status?' \\u2022 '+c.status:'')"),
  '3 label pelanggan Ctrl+K tanpa status mentah active/suspended');
ok(gobesUi.includes("'Menu dan pelanggan tidak ditemukan untuk") &&
   gobesUi.includes("'Mencari pelanggan") &&
   gobesUi.includes('ketik minimal 2 huruf untuk mencari pelanggan') &&
   gobesUi.includes("globalSearchState==='done'"),
  '3 pesan kosong Ctrl+K tepat per keadaan: mencari/tidak ditemukan/minimal 2 huruf');
ok(gobesUi.includes('retry:true') && gobesUi.includes('pencet untuk coba lagi') &&
   gobesUi.includes('if(x.retry){searchCustomers(input.value.trim());') &&
   gobesUi.includes("fetch('/admin/api/global-search?q='") &&
   gobesUi.includes('if(!x.href&&!x.action)return;') &&
   !gobesUi.includes("href:''"),
  '3 item gagal Ctrl+K retry sungguhan ke global-search, href kosong tidak reload');

// ── 4 Helper pesan aman + sapu alert/Batch/isolated ─────────────────
{
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/gobes-error-text.js'), sandbox);
  const f = sandbox.window.gobesPesanAman;
  const kasus = [
    [undefined, 'Cadangan.'], [null, 'Cadangan.'], ['', 'Cadangan.'],
    ['undefined', 'Cadangan.'], ['null', 'Cadangan.'], ['NaN', 'Cadangan.'],
    [{}, 'Cadangan.'], [{ message: {} }, 'Cadangan.'],
    [{ message: { message: 'Saldo tidak cukup' } }, 'Saldo tidak cukup'],
    [{ error: 'Router menolak' }, 'Router menolak'],
    [['Satu', 'Dua'], 'Satu, Dua'], [0, '0'], [true, 'Cadangan.'],
    ['Batch #undefined gagal', 'Batch #belum terbaca gagal'],
    ['Nominal RpNaN', 'Nominal nominal belum terbaca'],
    [new Error('Failed to fetch'), 'Koneksi ke server gagal — periksa internet lalu coba lagi.'],
    ['Berhasil disimpan', 'Berhasil disimpan'],
  ];
  ok(kasus.every(([v, mau]) => f(v, 'Cadangan.') === mau),
    '4 gobesPesanAman dijalankan: undefined/objek/NaN jadi fallback/teks jujur');
  const segUi = gobesUi.slice(gobesUi.indexOf('window.gobesErrorText=function'),
    gobesUi.indexOf('window.gobesPesanAman=window.gobesErrorText;') +
    'window.gobesPesanAman=window.gobesErrorText;'.length);
  const sb2 = { window: {} };
  vm.createContext(sb2);
  vm.runInContext(segUi, sb2);
  ok(kasus.every(([v, mau]) => sb2.window.gobesPesanAman(v, 'Cadangan.') === mau),
    '4 salinan helper di gobes-ui.js berperilaku sama persis');
}
{
  const berkas = [...walkFiles('views', '.ejs'),
    'public/js/gobes-ui.js', 'public/js/soundbox.js'];
  const mentah = [];
  let total = 0;
  for (const file of berkas) {
    read(file).split('\n').forEach((line, i) => {
      if ((line.includes('alert(') || line.includes('throw new Error(')) &&
          /\.(message|error|warning)\b/.test(line)) {
        total++;
        if (!line.includes('gobesErrorText(') && !line.includes('gobesPesanAman(')) {
          mentah.push(`${file}:${i + 1}`);
        }
      }
    });
  }
  ok(total >= 60 && mentah.length === 0,
    `4 sapu ${total} alert/throw message/error semua lewat helper pesan aman` +
    (mentah.length ? ': ' + mentah.join(', ') : ''));
}
{
  const vouchers = read('views/admin/vouchers.ejs');
  const seg = extractFn(vouchers, 'batchLabel', '  function onBatchSearch');
  const f = runFns(seg, ['batchLabel', 'angkaBatch']);
  ok(f.batchLabel(undefined) === '(nomor batch belum terbaca)' &&
     f.batchLabel(null) === '(nomor batch belum terbaca)' &&
     f.batchLabel('abc') === '(nomor batch belum terbaca)' &&
     f.batchLabel(13) === '#13' &&
     f.angkaBatch(undefined) === 'belum terbaca' && f.angkaBatch(0) === '0' &&
     !vouchers.includes('#${data.batchId}') && !vouchers.includes('#${data.batch.id}'),
    '4 Batch #undefined tidak mungkin: nomor batch/angka lewat helper');
}
let ejs = null;
try { ejs = require('ejs'); } catch (e) {
  try { ejs = require(path.join(root, '../../local-test/node_modules/ejs')); }
  catch (e2) { /* dicatat gagal di bawah */ }
}
ok(!!ejs, 'modul ejs tersedia untuk compile + render isolated');
if (ejs) {
  const isolated = read('views/isolated.ejs');
  const htmlRusak = ejs.render(isolated, {
    company: 'Gobes Net', settings: {}, adminPhone: '',
    customer: { id: 1, name: 'Budi', phone: '', package_name: 'Paket' },
    hasUnpaidInvoices: true,
    invoices: [{ id: undefined, amount: 'abc', period_month: 1,
      period_year: 2026, publicToken: 'x' }],
  }, { filename: path.join(root, 'views/isolated.ejs') });
  ok(htmlRusak.includes('nominal belum terbaca') &&
     !htmlRusak.includes('Rp NaN') && !htmlRusak.includes('Tagihan #undefined') &&
     htmlRusak.includes('(nomor belum terbaca)'),
    '4+9 isolated dirender: nominal/nomor rusak jujur, tanpa RpNaN/#undefined');
  const htmlLunas = ejs.render(isolated, {
    company: 'Gobes Net', settings: {}, adminPhone: '',
    customer: { id: 1, name: 'Budi', phone: '', package_name: 'Paket' },
    hasUnpaidInvoices: false, invoices: [],
  }, { filename: path.join(root, 'views/isolated.ejs') });
  ok(htmlLunas.includes('<span>No. Telepon</span><b>belum terbaca</b>'),
    '9 isolated telepon kosong tampil belum terbaca, bukan baris kosong');
  ok(isolated.includes("currentAmountNumber=(Number.isFinite(_amt)&&_amt>0)?_amt:0;") &&
     isolated.includes("'nominal belum terbaca'") &&
     isolated.includes('Nominal belum terbaca — tutup lalu buka lagi QRIS-nya.'),
    '4 modal QRIS isolated nominal tidak sah belum terbaca, salin ditolak jujur');
}

// ── 5 MKS kode panjang ──────────────────────────────────────────────
{
  const { mksCodeFont, renderMikhmonPrint } =
    require(path.join(root, 'utils/mikhmonPrintTemplate'));
  const ukuran = [8, 10, 12, 13, 14, 15, 16].map(n => mksCodeFont(n).size);
  const lebar = [12, 13, 14, 15, 16].map(n => {
    const f = mksCodeFont(n);
    return n * f.size * 0.68 + (n - 1) * f.spacingMm * 96 / 25.4;
  });
  ok(ukuran[0] === 14 && ukuran[2] < 14 && ukuran[6] < ukuran[2] &&
     lebar.every(w => w <= 30 * 96 / 25.4),
    '5 font MKS mengecil dinamis 12-16 (' + ukuran.join('/') +
    'px), lebar perkiraan muat kolom 30mm');
  const html = renderMikhmonPrint({
    batch: { price: 6000, validity: '7h' },
    vouchers: [{ code: '1234567890123456', password: '1234567890123456' }],
    phone: '0812 9999 8888',
  });
  const member = renderMikhmonPrint({
    batch: { price: 6000, validity: '7h' },
    vouchers: [{ code: 'abcdefghijkl', password: 'mnopqrstuvwx' }],
  });
  ok(html.includes('1234567890123456') &&
     html.includes(`font-size:${mksCodeFont(16).size}px`) &&
     member.includes(`font-size:${Math.min(9.5, mksCodeFont(18).size)}px`) &&
     html.includes('grid-template-columns:repeat(4,49.25mm)') &&
     html.includes('grid-auto-rows:35mm') &&
     html.includes('.mks-card{width:49.25mm;height:35mm') &&
     html.includes('.mks-footer{height:4mm'),
    '5 cetak MKS kode 16 + member panjang font mengecil, geometri kartu tetap');
  const vouchers = read('views/admin/vouchers.ejs');
  ok(vouchers.includes('const _mksSize =') && vouchers.includes('_mksLen * 0.68') &&
     vouchers.includes('font-size:${_mksSize}px') &&
     vouchers.includes('width:49.25mm;height:35mm'),
    '5 pratinjau MKS rumus font sama dengan cetak, geometri tetap');
}

// ── 7 Kontras >= 4,5 ───────────────────────────────────────────────
{
  const css = read('public/css/admin.css');
  const tema = {
    dim: { bg2: '#24334d', muted: '#b8c7da', s: '#86efac', d: '#fecaca', w: '#fde68a', p: '#7dd3fc', i: '#bae6fd', pink: '#f9a8d4' },
    dark: { bg2: '#111a2e', muted: '#a7b8cc', s: '#4ade80', d: '#fca5a5', w: '#fbbf24', p: '#7dd3fc', i: '#7dd3fc', pink: '#f472b6' },
    light: { bg2: '#fffdf7', muted: '#52637a', s: '#166534', d: '#991b1b', w: '#92400e', p: '#1d4ed8', i: '#075985', pink: '#be185d' },
  };
  const palet = ['#38bdf8', '#2dd4bf', '#4ade80', '#fb923c', '#c084fc'];
  const gagal = [];
  for (const [nama, t] of Object.entries(tema)) {
    for (const k of ['s', 'd', 'w', 'i', 'pink']) {
      const r = rasio(t[k], campur(t[k], 0.14, t.bg2));
      if (r < 4.5) gagal.push(`${nama}-${k}=${r.toFixed(2)}`);
    }
    if (rasio(t.muted, campur(t.muted, 0.12, t.bg2)) < 4.5) gagal.push(nama + '-bm');
    for (const acc of palet) {
      const r = rasio(t.p, campur(acc, 0.18, t.bg2));
      if (r < 4.5) gagal.push(`${nama}-bp-${acc}=${r.toFixed(2)}`);
    }
  }
  ok(gagal.length === 0 &&
     css.includes('.bs,.badge-s{background:var(--sdim);background:color-mix(in srgb,var(--success-text) 14%,var(--bg2));color:var(--success-text)}') &&
     css.includes('.bp,.adm-badge{') && css.includes('color:var(--accent-text)}'),
    '7 badge status admin Redup/Gelap/Terang semua palet >= 4,5' +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
  ok(olts.includes('.brand-bdcom { background: color-mix(in srgb, var(--pink-text) 14%, var(--bg2)); color: var(--pink-text); }') &&
     olts.includes('.brand-fiberhome { background: #134e4a; color: #5eead4; }') &&
     olts.includes('html[data-theme="light"] .brand-fiberhome { background: #f0fdfa; color: #115e59; }') &&
     rasio('#5eead4', '#134e4a') >= 4.5 && rasio('#115e59', '#f0fdfa') >= 4.5 &&
     !olts.includes('color: #db2777') && !olts.includes('color: #0d9488'),
    '7 merek OLT BDCOM/FiberHome (dan merek lain sekelas) >= 4,5 semua tema');
  ok(olts.includes('.power-good { color: var(--success-text); background: color-mix(') &&
     !olts.includes('background: #ecfdf5'),
    '7 badge daya RX/TX latar ikut tema, bukan pastel terang di Gelap');
}
{
  const gagal = [];
  for (const file of ['views/public_check_billing.ejs', 'views/public_voucher.ejs']) {
    const s = read(file);
    for (const m of s.matchAll(/\.(pb-[a-z]+)\{background: linear-gradient\(135deg, (#[0-9a-f]{6}), (#[0-9a-f]{6})\);color:(#[0-9a-f]{6})\}/g)) {
      for (const ujung of [m[2], m[3]]) {
        const r = rasio(m[4], ujung);
        if (r < 4.5) gagal.push(`${file} ${m[1]} ${ujung}=${r.toFixed(2)}`);
      }
    }
  }
  ok(gagal.length === 0, '7 badge pembayaran publik pb-* kedua halaman semua ujung gradien >= 4,5' +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
}
{
  const noc = read('views/admin/mikrotik_display.ejs');
  const dimGelap = (noc.match(/--text-dim: (#[0-9a-f]{6});/) || [])[1];
  ok(dimGelap === '#a7b8cc' &&
     ['#060813', '#0b0f1f', '#111a2e', '#1a2742'].every(bg => rasio(dimGelap, bg) >= 4.5) &&
     noc.includes('--text-dim:#b8c7da') && noc.includes('--text-dim:#52637a'),
    '7 NOC Gelap text-dim >= 4,5 di permukaan gelap, Redup/Terang tetap');
  const cetak = read('views/admin/reports_print.ejs');
  const warna = {
    income: (cetak.match(/\.kpi-val\.income \{ color: (#[0-9a-f]{6}); \}/) || [])[1],
    profit: (cetak.match(/\.kpi-val\.profit \{ color: (#[0-9a-f]{6}); \}/) || [])[1],
    expense: (cetak.match(/\.kpi-val\.expense \{ color: (#[0-9a-f]{6}); \}/) || [])[1],
  };
  ok(Object.values(warna).every(c => c &&
       ['#ffffff', '#f8fafc', '#e2e8f0'].every(bg => rasio(c, bg) >= 4.5)) &&
     !cetak.includes('#16a34a') && !cetak.includes('#0284c7'),
    '7 cetak laporan hijau/biru/merah >= 4,5 di putih/baris/tfoot (' +
    Object.entries(warna).map(([k, v]) => k + '=' + v).join(', ') + ')');
}

// ── 8 Status pelanggan modal admin ──────────────────────────────────
{
  const customers = read('views/admin/customers.ejs');
  const f = runFns(extractFn(customers, 'statusPelangganLabel', 'function viewCustDetail'),
    ['statusPelangganLabel']);
  ok(f.statusPelangganLabel('active') === 'Aktif' &&
     f.statusPelangganLabel('suspended') === 'Isolir' &&
     f.statusPelangganLabel('') === 'Status belum terbaca' &&
     f.statusPelangganLabel(undefined) === 'Status belum terbaca' &&
     customers.includes('Status: ${statusPelangganLabel(c.status)}') &&
     !customers.includes("c.status || 'active'"),
    '8 modal detail pelanggan status Indonesia, kosong belum terbaca');
  ok(customers.includes('<option value="" disabled>Status belum terbaca — pilih status</option>') &&
     customers.includes('<select class="fs" name="status" id="e_status" required>') &&
     customers.includes("isolated:'suspended'") &&
     customers.includes("|| '';"),
    '8 modal edit status tidak dikenal kosong wajib pilih, bukan ditebak Aktif');
  ok(customers.includes('<span class="badge bm">Status belum terbaca</span>'),
    '8 tabel pelanggan status kosong/aneh belum terbaca, bukan Nonaktif');
}

// ── EJS compile semua views + sintaks JS inline ─────────────────────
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
for (const file of ['public/js/gobes-ui.js', 'public/js/gobes-error-text.js',
  'public/js/soundbox.js', 'utils/mikhmonPrintTemplate.js', 'services/oltService.js']) {
  let good = true;
  try { new vm.Script(read(file), { filename: file }); } catch (e) { good = false; }
  ok(good, `sintaks ${file}`);
}

// ── Regresi putaran 24 tampilan (menjalankan 23 di dalamnya) ────────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran24-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit24 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit24 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit25 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
