'use strict';
/**
 * Audit putaran 24 — kelompok TAMPILAN, statis/fixture tanpa build.
 * OLT merek/N/A jujur (badge hanya merek terdeteksi, SN belum
 * terbaca), popup peta teknisi fallback+escape + GPS jujur,
 * modal MikroTik cari tanpa hasil ada baris penjelasan, semua
 * alert message/error ber-fallback Indonesia, tile MKS pratinjau
 * = cetak (credit + nomor settings company_phone + kontras
 * harga/footer >= 4,5 geometri tetap), locales id Indonesia,
 * zoom tidak diblokir map_mobile + NOC non-TV. EJS compile,
 * sintaks JS inline, regresi 23 (menjalankan 22/21 di dalamnya).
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

// ── 1 OLT merek/N/A jujur ───────────────────────────────────────────
const olts = read('views/admin/olts.ejs');
ok(olts.includes('<span id="oid-brand-badge" class="brand-badge brand-generic">Merek belum terbaca</span>') &&
   !olts.includes("|| 'HIOSO'") && !olts.includes('cfg.brand || stats.brand'),
  '1 badge awal generik belum terbaca, tanpa merek HIOSO karangan');
ok(olts.includes('const merekTerdeteksi = String(stats.detected_brand || \'\').trim();') &&
   olts.includes("oidBrandBadge.innerText = merekSah ? merekTerdeteksi.toUpperCase() : 'Merek belum terbaca';") &&
   olts.includes("escHtml(merekSah ? merekTerdeteksi.toUpperCase() : 'belum terbaca')"),
  '1 badge + baris terdeteksi hanya dari detected_brand, selain itu belum terbaca');
ok(!olts.includes("|| 'N/A'") && olts.includes("- Merek: ${escHtml(brand)}") &&
   olts.includes("? brandMentah.toUpperCase() : 'belum terbaca'"),
  '1 ringkasan banyak OLT: Merek belum terbaca, bukan Brand: N/A');
ok(olts.includes("const _brandDikenal = ['zte','huawei','vsol','fiberhome','cdata','hioso','hsgq','bdcom','generic','auto'].includes(_brandOlt);") &&
   olts.includes("<%= _brandOlt || 'belum terbaca' %>"),
  '1 tabel kelola OLT merek kosong belum terbaca + kelas badge daftar putih');
{
  const start = olts.indexOf('function formatSn(sn)');
  const seg = olts.slice(start, olts.indexOf('function formatStatus', start));
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(seg + '; this.f = formatSn;', sandbox);
  const hasil = [null, undefined, '', '  ', '-', 'N/A', 'n/a', 'null', 'undefined',
    '2C334187A820', 'HWTC12345678'].map(v => sandbox.f(v));
  ok(JSON.stringify(hasil) === JSON.stringify(
    ['belum terbaca', 'belum terbaca', 'belum terbaca', 'belum terbaca',
     'belum terbaca', 'belum terbaca', 'belum terbaca', 'belum terbaca',
     'belum terbaca', '2C:33:41:87:A8:20', 'HWTC12345678']),
    '1 formatSn dijalankan: kosong/N/A belum terbaca, SN asli utuh terformat');
}

// ── 2 Popup peta teknisi + GPS jujur ────────────────────────────────
const techMap = read('views/tech/map.ejs');
ok(!techMap.includes('wa.me/${cust.phone}') && !techMap.includes('${cust.address}') &&
   !techMap.includes('${cust.name}') && !techMap.includes('${link.parentName}') &&
   !techMap.includes('${link.distanceMeters}') && !techMap.includes('${n.contents'),
  '2 popup teknisi tanpa interpolasi mentah alamat/nama/kabel/isi titik');
ok(techMap.includes("teksPetaTech(cust.address, 'Alamat belum terbaca')") &&
   techMap.includes("teksPetaTech(cust.name, 'Nama pelanggan belum terbaca')") &&
   techMap.includes('>Nomor WA belum terbaca</span>') &&
   techMap.includes("teksPetaTech(link.parentName,'Titik awal belum terbaca')") &&
   techMap.includes("'Jarak belum terbaca'"),
  '2 fallback Indonesia alamat/nama/WA/kabel/jarak popup teknisi');
ok(techMap.includes('<span class="badge bg-secondary" id="gps-status">GPS belum terbaca</span>') &&
   !techMap.includes('>GPS Siap<') &&
   techMap.includes("setGpsStatus('GPS mencari posisi…', 'bg-warning text-dark')") &&
   techMap.includes("setGpsStatus('GPS terbaca', 'bg-success')") &&
   techMap.includes('}, error => {') &&
   techMap.includes("setGpsStatus('GPS tidak terbaca: ' +") &&
   techMap.includes("setGpsStatus('GPS tidak didukung perangkat ini', 'bg-danger')"),
  '2 GPS jujur: belum terbaca -> mencari -> terbaca/gagal via error callback');
{
  const start = techMap.indexOf('function escHtmlPetaTech');
  const seg = techMap.slice(start, techMap.indexOf('const officeCoords', start));
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(seg + '; this.esc = escHtmlPetaTech; this.teks = teksPetaTech; this.wa = nomorWaTech;', sandbox);
  ok(sandbox.teks(null, 'belum terbaca') === 'belum terbaca' &&
     sandbox.teks('undefined', 'belum terbaca') === 'belum terbaca' &&
     sandbox.teks(' Jl. Merdeka ', 'belum terbaca') === 'Jl. Merdeka' &&
     sandbox.esc('<b>"x"</b>') === '&lt;b&gt;&quot;x&quot;&lt;/b&gt;' &&
     sandbox.wa('0812-3456-7890') === '6281234567890' &&
     sandbox.wa(null) === '' && sandbox.wa('null') === '' && sandbox.wa('123') === '',
    '2 helper popup dijalankan: fallback, escape HTML, WA sah saja yang jadi tautan');
}

// ── 3 Modal MikroTik cari tanpa hasil ───────────────────────────────
const mikrotik = read('views/admin/mikrotik.ejs');
ok((mikrotik.match(/oninput="filterModalTable\(/g) || []).length === 4 &&
   !mikrotik.includes('onkeyup="filterModalTable('),
  '3 empat modal filter (online/offline/hotspot-online/secret) oninput');
ok(mikrotik.includes('function barisKosongModal(tbody, q, terlihat)') &&
   mikrotik.includes("'Tidak ada data yang cocok dengan pencarian \"' + q + '\".'") &&
   mikrotik.includes("tbody.querySelectorAll('tr:not([data-gobes-empty-row])')") &&
   mikrotik.includes("'Tidak ada pengguna hotspot yang cocok dengan pencarian.'"),
  '3 baris tidak-ada-cocok bersama + modal semua hotspot server tetap ada');
{
  const start = mikrotik.indexOf('function barisKosongModal');
  const seg = mikrotik.slice(start, mikrotik.indexOf('// Store data globally', start));
  class El {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.style = {};
      this.attrs = {}; this.textContent = ''; this.className = '';
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    appendChild(c) { this.children.push(c); c.parent = this; return c; }
    get firstChild() { return this.children[0]; }
    remove() { if (this.parent) this.parent.removeChild(this); }
  }
  const rows = ['budi', 'sari'].map(t => {
    const r = new El('tr'); r.textContent = t; return r;
  });
  const tbody = new El('tbody');
  tbody.children = [...rows];
  rows.forEach(r => { r.parent = tbody; });
  tbody.removeChild = c => {
    tbody.children = tbody.children.filter(x => x !== c);
  };
  tbody.querySelector = () =>
    tbody.children.find(c => c.attrs['data-gobes-empty-row']) || null;
  tbody.querySelectorAll = () =>
    tbody.children.filter(c => !c.attrs['data-gobes-empty-row']);
  tbody.closest = () => ({ querySelectorAll: () => [1, 2, 3, 4, 5] });
  const sandbox = {
    document: {
      createElement: tag => new El(tag),
      getElementById: () => tbody,
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(seg + '; this.saring = filterModalTable;', sandbox);
  sandbox.saring('x', 'zzz');
  const kosong = tbody.querySelector();
  ok(!!kosong && kosong.firstChild.colSpan === 5 &&
     kosong.firstChild.textContent ===
       'Tidak ada data yang cocok dengan pencarian "zzz".' &&
     rows.every(r => r.style.display === 'none'),
    '3 filter dijalankan: tanpa hasil muncul baris penjelasan colspan 5');
  sandbox.saring('x', 'bud');
  ok(!tbody.querySelector() && rows[0].style.display === '' &&
     rows[1].style.display === 'none',
    '3 filter dijalankan: ada hasil baris penjelasan hilang, yang cocok tampil');
  sandbox.saring('x', '');
  ok(!tbody.querySelector() && rows.every(r => r.style.display === ''),
    '3 filter dijalankan: pencarian dikosongkan semua baris kembali');
}

// ── 4 Alert message/error ber-fallback ──────────────────────────────
{
  const viewFiles = walkFiles('views', '.ejs');
  const tanpaFallback = [];
  let total = 0;
  for (const f of viewFiles) {
    read(f).split('\n').forEach((line, i) => {
      if (line.includes('alert(') && /\.(message|error|warning)\b/.test(line)) {
        total++;
        if (!line.includes('||') && !line.includes('gobesErrorText(')) {
          tanpaFallback.push(`${f}:${i + 1}`);
        }
      }
    });
  }
  ok(total >= 40 && tanpaFallback.length === 0,
    `4 sapu ${total} alert message/error semua views ber-fallback` +
    (tanpaFallback.length ? ': ' + tanpaFallback.join(', ') : ''));
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(read('public/js/gobes-error-text.js'), sandbox);
  const f = sandbox.window.gobesErrorText;
  ok(f(undefined, 'Gagal absen masuk.') === 'Gagal absen masuk.' &&
     f('undefined', 'Gagal absen masuk.') === 'Gagal absen masuk.' &&
     f(null, 'Terjadi kesalahan — coba lagi.') === 'Terjadi kesalahan — coba lagi.' &&
     f('Saldo tidak cukup', 'cadangan') === 'Saldo tidak cukup',
    '4 gobesErrorText dijalankan: undefined/null jadi fallback Indonesia');
  ok(mikrotik.includes('return gobesErrorText(j && (j.error || j.message), fallback);') &&
     mikrotik.includes('return gobesErrorText(t, fallback);'),
    '4 alert(msg) MikroTik pesan server mentah disaring fallback yang sama');
}

// ── 5 Tile MKS pratinjau = cetak ────────────────────────────────────
const { colorForPrice, renderMikhmonPrint } =
  require(path.join(root, 'utils/mikhmonPrintTemplate'));
const vouchersView = read('views/admin/vouchers.ejs');
ok(!read('utils/mikhmonPrintTemplate.js').includes('087 824 100 900') &&
   !vouchersView.includes('087 824 100 900') &&
   !vouchersView.includes('087824100900'),
  '5 nomor CS keras hilang dari cetak + pratinjau MKS');
{
  const html = renderMikhmonPrint({
    batch: { price: 6000, validity: '7h' },
    vouchers: [{ code: 'abc123', password: 'abc123', comment: 'vc-1' }],
    phone: '0812 9999 8888',
  });
  ok(html.includes('<b>CS : 0812 9999 8888</b>') &&
     html.includes('<span class="mks-credit">Created by Cyber 004</span>'),
    '5 cetak MKS nomor dari phone yang diteruskan + credit Cyber 004');
  const tanpa = renderMikhmonPrint({
    batch: { price: 9999, validity: '7h' },
    vouchers: [{ code: 'abc123', password: 'abc123' }],
  });
  ok(tanpa.includes('<b>CS : belum diatur</b>'),
    '5 cetak MKS tanpa nomor settings jujur belum diatur, bukan nomor karangan');
  ok(html.includes('grid-template-columns:repeat(4,49.25mm)') &&
     html.includes('grid-auto-rows:35mm') &&
     html.includes('.mks-card{width:49.25mm;height:35mm') &&
     html.includes('.mks-footer{height:4mm'),
    '5 geometri cetak MKS tetap 4x8 kartu 49,25x35mm footer 4mm');
}
ok(read('routes/adminPortal.js').includes("phone: settings.company_phone || ''") &&
   read('routes/customerAPI.js').includes("phone: settings.company_phone || ''"),
  '5 kedua rute cetak MKS meneruskan settings company_phone');
ok(vouchersView.includes("phone: <%- JSON.stringify(String(settings.company_phone || 'belum diatur')) %>") &&
   vouchersView.includes('<span class="credit">Created by Cyber 004</span>') &&
   vouchersView.includes('<b>CS : ${escPreview(sample.phone)}</b>') &&
   vouchersView.includes('.credit{font-size:5px}') &&
   vouchersView.includes('width:49.25mm;height:35mm'),
  '5 pratinjau MKS credit sama cetak + nomor settings ter-escape, geometri tetap');
{
  const lum = hex => {
    const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const rasioPutih = hex => 1.05 / (lum(hex) + 0.05);
  const harga = [2500, 3500, 5000, 6000, 15000, 45000, 9999];
  const rasio = harga.map(p => rasioPutih(colorForPrice(p)));
  ok(rasio.every(r => r >= 4.5),
    '5 kontras harga di putih + teks putih footer semua harga >= 4,5 (' +
    harga.map((p, i) => p + '=' + rasio[i].toFixed(2)).join(', ') + ')');
  ok(colorForPrice(6000) === '#8A6D00' && colorForPrice(9999) === '#C2185B' &&
     rasioPutih('#026E8F') >= 4.5,
    '5 emas/pink digelapkan sehue, tagline tile ikut >= 4,5');
}

// ── 6 Locales id Indonesia ──────────────────────────────────────────
{
  const id = JSON.parse(read('locales/id.json'));
  ok(id.admin.mikrotik.hotspot.title === 'Daftar Pengguna Hotspot' &&
     id.admin.mikrotik.hotspot_profiles.title === 'Daftar Profil Pengguna Hotspot' &&
     id.admin.mikrotik.pppoe_profiles.title === 'Daftar Profil PPPoE' &&
     id.admin.billing.loading_other_invoices === 'Memuat tagihan lainnya...',
    '6 locales id Hotspot Users/Profiles/Loading jadi Indonesia');
  const nilai = [];
  (function kumpul(o) {
    if (o && typeof o === 'object') Object.values(o).forEach(kumpul);
    else nilai.push(String(o));
  })(id);
  ok(!nilai.some(v => /\bLoading\b|\bUsers\b|\bProfiles\b/.test(v)),
    '6 sapu locales id: tidak ada sisa kata Loading/Users/Profiles');
}

// ── 7 Zoom tidak diblokir ───────────────────────────────────────────
{
  const berkas = [...walkFiles('views', '.ejs'), ...walkFiles('public', '.js'),
    ...walkFiles('public', '.html')];
  const pemblokir = berkas.filter(f =>
    /maximum-scale|user-scalable/.test(read(f)));
  ok(pemblokir.length === 0,
    '7 sapu views+public tanpa maximum-scale/user-scalable' +
    (pemblokir.length ? ': ' + pemblokir.join(', ') : ''));
  ok(read('views/admin/map_mobile.ejs').includes(
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">'),
    '7 map_mobile viewport izinkan zoom');
  const noc = read('views/admin/mikrotik_display.ejs');
  ok(noc.includes('<% } else { %><meta name="viewport" content="width=device-width, initial-scale=1.0"><% } %>') &&
     noc.includes('<meta name="viewport" content="width=<%= tvWidth || 1600 %>">'),
    '7 NOC non-TV izinkan zoom, cabang TV lebar tetap tidak berubah');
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
        .replace(/<%#[\\s\S]*?%>/g, '');
      if (!code.trim()) continue;
      blocks++;
      try { new vm.Script(code); } catch (e) { bad.push(`${f}: ${e.message}`); }
    }
  }
  ok(bad.length === 0, `sintaks JS inline ${blocks} blok views` +
    (bad.length ? ': ' + bad.join(' | ') : ''));
}
for (const f of ['utils/mikhmonPrintTemplate.js', 'routes/adminPortal.js',
  'routes/customerAPI.js']) {
  let good = true;
  try { new vm.Script(read(f), { filename: f }); } catch (e) { good = false; }
  ok(good, `sintaks ${f}`);
}

// ── Regresi putaran 23 tampilan (menjalankan 22/21 di dalamnya) ─────
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran23-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit23 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit23 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit24 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
