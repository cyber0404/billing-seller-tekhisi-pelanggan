'use strict';
/**
 * Audit putaran 27 — kelompok TAMPILAN, statis/fixture tanpa build.
 * Kontras Redup/Gelap --danger/--success/--warning/--info di
 * bg2/bg3 + tombol solid btn-s/d/w putih >= 4,5; cetak voucher
 * Minimal (dan Sederhana/Kartu sekelas) kredit membungkus bukan
 * ellipsis terpotong; agent_reports_print (+agent_reports/
 * dashboard sekelas) source tak dikenal bukan kode mentah,
 * angka kosong/rusak bukan 0 palsu/Rp NaN (dirender fixture);
 * slip gaji cetak kontras >= 4,5; Inggris Report/OID Table/
 * Local-Remote Address/Bandwidth Profile/Suspended Policy/All
 * rights reserved (+ sapuan label Inggris sekelas) jadi
 * Indonesia; semua tombol/tautan hanya-ikon ber-aria-label
 * (hamburger/ubah/hapus/kamera/pagination/salin/kirim chat +
 * sapuan 280); saldo detail/list bukan Rp0 palsu, label NOC
 * Offline jadi Terputus, ellipsis ACS HP membungkus utuh bukan
 * title saja. EJS compile, sintaks JS inline, regresi 26
 * (menjalankan 25/24/23). Bukan bukti HP/TV/printer fisik.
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

// ── 1 Kontras token status Redup/Gelap/Terang + tombol solid ───────
{
  const css = read('public/css/admin.css');
  const blok = css.slice(css.indexOf('Audit27 tampilan'));
  const token = tema => {
    const m = blok.match(new RegExp(
      `html\\[data-theme="${tema}"\\]\\{--danger:(#[0-9a-f]{6});--success:(#[0-9a-f]{6});--warning:(#[0-9a-f]{6});--info:(#[0-9a-f]{6})\\}`));
    return m && m.slice(1);
  };
  const permukaan = {
    dim: ['#24334d', '#2d405f'], dark: ['#111a2e', '#1a2742'],
  };
  const gagal = [];
  for (const [tema, bgs] of Object.entries(permukaan)) {
    const warna = token(tema);
    if (!warna) { gagal.push(tema + ' token tidak ditemukan'); continue; }
    for (const c of warna) for (const bg of bgs) {
      if (rasio(c, bg) < 4.5) gagal.push(`${tema} ${c} di ${bg}=${rasio(c, bg).toFixed(2)}`);
    }
  }
  // Terang: token dasar lama memang sudah gelap, buktikan tetap >= 4,5
  for (const c of ['#991b1b', '#166534', '#92400e', '#075985']) {
    for (const bg of ['#fffdf7', '#ede8da']) {
      if (rasio(c, bg) < 4.5) gagal.push(`light ${c} di ${bg}=${rasio(c, bg).toFixed(2)}`);
    }
  }
  ok(gagal.length === 0,
    '1 --danger/--success/--warning/--info Redup+Gelap+Terang >= 4,5 di bg2/bg3' +
    (gagal.length ? ': ' + gagal.join(', ') : ''));
  const tombol = {};
  for (const m of blok.matchAll(/\.(btn-[sdw])\{background:(#[0-9a-f]{6});color:#fff\}/g)) {
    tombol[m[1]] = m[2];
  }
  ok(['btn-s', 'btn-d', 'btn-w'].every(k => tombol[k] && rasio('#ffffff', tombol[k]) >= 4.5) &&
     !blok.includes('background:var(--success);color:#fff'),
    '1 tombol solid btn-s/d/w putih >= 4,5 (' +
    Object.entries(tombol).map(([k, v]) => k + '=' + v).join(', ') + ')');
  const semua = walkFiles('views', '.ejs').map(f => [f, read(f)]);
  const latarVar = semua.filter(([, s]) =>
    /style="background: ?var\(--(danger|success|warning)\)/.test(s)).map(([f]) => f);
  ok(latarVar.length === 0 &&
     read('views/admin/acs.ejs').includes(
       '.btn-action.danger:hover { background:#b91c1c; border-color:#b91c1c; color:#fff; }') &&
     rasio('#ffffff', '#b91c1c') >= 4.5,
    '1 tidak ada tombol berlatar var(--danger/success/warning) terang berteks putih');
  const pemakai = semua.reduce((a, [, s]) =>
    a + (s.match(/color: ?var\(--(danger|success|warning|info)\)/g) || []).length, 0);
  ok(pemakai >= 50,
    `1 ${pemakai} pemakai langsung color:var(--danger/success/warning/info) kini ikut token kontras`);
}

// ── 2 Cetak voucher Minimal/Sederhana/Kartu: kredit membungkus ─────
{
  const portal = read('routes/adminPortal.js');
  const minimal = portal.slice(portal.indexOf("if (name === 'minimal')"),
                               portal.indexOf("return '';", portal.indexOf("if (name === 'minimal')")));
  ok(minimal.includes('.w{position:absolute;left:6px;right:6px;bottom:5px;font-size:7.5px;color:#334155;line-height:1.3;overflow-wrap:anywhere}') &&
     minimal.includes('padding:6px 6px 30px') &&
     !minimal.includes('text-overflow:ellipsis') &&
     minimal.includes('Created by Cyber 004'),
    '2 Minimal footer/kredit membungkus utuh (padding bawah 30px), bukan ellipsis terpotong');
  ok(minimal.includes('.t{font-weight:900;font-size:10px;overflow-wrap:anywhere') &&
     minimal.includes('.m{font-size:9.5px;color:#334155;margin-top:4px;overflow-wrap:anywhere'),
    '2 Minimal nama perusahaan/profil panjang membungkus, bukan ellipsis');
  ok((portal.match(/\.wa\{position:absolute;left:8px;right:8px;bottom:6px;text-align:center/g) || []).length === 2 &&
     (portal.match(/padding:8px 8px 32px/g) || []).length === 2 &&
     !portal.includes('.wa{position:absolute;left:50%'),
    '2 Sederhana + templat bawaan sekelas: kaki WA/kredit membungkus di dalam kartu');
  const cetak = read('views/admin/print_vouchers.ejs');
  ok(cetak.includes('.wa-btm { position: absolute; left: 10px; right: 10px;') &&
     cetak.includes('overflow-wrap: anywhere; z-index: 4') &&
     cetak.includes('padding: 8px 10px 34px 10px;'),
    '2 Kartu bawaan kaki CS/WA + kredit membungkus, ruang bawah cukup');
}

// ── 3 agent_reports_print source/0 palsu/Rp NaN (render fixture) ───
let ejs = null;
try { ejs = require('ejs'); } catch (e) {
  try { ejs = require(path.join(root, '../../local-test/node_modules/ejs')); }
  catch (e2) { /* dicatat gagal di bawah */ }
}
ok(!!ejs, 'modul ejs tersedia untuk compile + render fixture');
if (ejs) {
  const html = ejs.render(read('views/admin/agent_reports_print.ejs'), {
    title: 'Laporan', company: 'Gobes Net', seller: null,
    monthNames: ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
      'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'],
    report: {
      month: 12, year: 2026, source: 'aneh-xyz', q: '',
      filteredCount: undefined, partial: false,
      sourceLabels: { fisik: 'Voucher fisik tercatat' },
      reconciliation: {
        reportAvailable: true, mikhmonRawCount: 'abc', mikhmonRawAmount: '',
        duplicatesReport: 0, priceDifference: 'abc', matchedInPeriodCount: null,
        recordedUnmatchedCount: 2, recordedUnmatchedAmount: 12000,
        matchedOutsidePeriodCount: 0, matchedOutsidePeriodAmount: 0,
        billingCount: 3, billingAmount: 18000, residual: undefined,
      },
      allFilteredRows: [
        { date: '2026-12-01', time: '08:00', username: 'kode1', profile: '7 Hari',
          agentName: 'Seller A', source: 'aneh-xyz', comment: '', amountKnown: true, amount: 'abc' },
        { date: '2026-12-02', time: '09:00', username: 'kode2', profile: '7 Hari',
          agentName: 'Seller A', source: 'fisik', comment: '', amountKnown: true, amount: 6000 },
        { date: '2026-12-03', time: '10:00', username: 'kode3', profile: '7 Hari',
          agentName: 'Seller A', source: 'seller-generate', recorded: false,
          comment: '', amountKnown: true, amount: 0 },
      ],
      filteredTotal: { amount: '' },
    },
  }, { filename: path.join(root, 'views/admin/agent_reports_print.ejs') });
  ok(!html.includes('aneh-xyz') &&
     (html.match(/Sumber belum terbaca/g) || []).length >= 2 &&
     html.includes('Voucher fisik tercatat'),
    '3 cetak laporan seller: source tak dikenal Sumber belum terbaca, label sah utuh');
  ok(!html.includes('Rp NaN') && !html.includes('NaN') &&
     html.includes('belum terbaca transaksi') &&
     html.includes('Rp 6.000') && html.includes('Rp 0') &&
     html.includes('Rp 12.000') && html.includes('Rp 18.000'),
    '3 cetak laporan seller: kosong/rusak belum terbaca, 0/angka asli server tetap tampil');
  ok((html.match(/Belum terbaca/g) || []).length >= 4,
    '3 cetak laporan seller: nominal rusak/kosong Belum terbaca, bukan Rp 0 palsu');
}
{
  for (const f of ['views/admin/agent_reports_print.ejs', 'views/admin/agent_reports.ejs']) {
    const s = read(f);
    ok(s.includes('const _angkaSah =') &&
       !s.includes("Number(v || 0).toLocaleString('id-ID')"),
      '3 ' + f + ' rp/num lewat _angkaSah, tanpa || 0 palsu');
  }
  const dash = read('views/admin/dashboard.ejs');
  ok(dash.includes('const _sah = v =>') && dash.includes("? 'Rp\\u00a0' + Number(v)") &&
     !dash.includes("Number(v || 0).toLocaleString('id-ID'); const _num"),
    '3 dashboard _rp/_num sekelas: kosong/rusak belum terbaca');
}

// ── 4 Slip gaji cetak kontras ───────────────────────────────────────
{
  const slip = read('views/admin/print_payslip.ejs');
  const badge = {};
  for (const m of slip.matchAll(/\.(status-[a-z]+)\{background:(#[0-9a-f]{3,6});color:(#[0-9a-f]{3,6})\}/g)) {
    const kembang = h => h.length === 4 ? '#' + h.slice(1).split('').map(c => c + c).join('') : h;
    badge[m[1]] = [kembang(m[3]), kembang(m[2])];
  }
  const gagal = Object.entries(badge)
    .filter(([, [fg, bg]]) => rasio(fg, bg) < 4.5).map(([k]) => k);
  ok(Object.keys(badge).length === 4 && gagal.length === 0,
    '4 badge status slip gaji semua >= 4,5 (' +
    Object.entries(badge).map(([k, [fg, bg]]) => `${k}=${rasio(fg, bg).toFixed(2)}`).join(', ') + ')');
  ok(!slip.includes('#16a34a') && !slip.includes('color:#888') &&
     (slip.match(/style="color:#166534"/g) || []).length === 3 &&
     (slip.match(/color:#595959/g) || []).length === 2 &&
     rasio('#166534', '#ffffff') >= 4.5 && rasio('#595959', '#ffffff') >= 4.5 &&
     rasio('#dc2626', '#f9f9f9') >= 4.5,
    '4 slip gaji hijau/abu/merah di putih/baris total >= 4,5');
}

// ── 5 Inggris mentah -> Indonesia ───────────────────────────────────
{
  const semua = walkFiles('views', '.ejs').map(f => [f, read(f)]);
  const cari = re => semua.filter(([, s]) => re.test(s)).map(([f]) => f);
  const mentah = [
    [/Report Penjualan/, 'Report Penjualan'],
    [/OID [A-Za-z ]*Table/, 'OID … Table'],
    [/Local Address|Remote Address/, 'Local/Remote Address'],
    [/Bandwidth Profile/, 'Bandwidth Profile'],
    [/Suspended Policy/, 'Suspended Policy'],
    [/All rights reserved/, 'All rights reserved'],
    [/title="Edit"|aria-label="Edit"|Edit Area|Edit Data Barang|Edit NAS Client/, 'Edit …'],
    [/Test Koneksi|Setup Firewall|Rename ONU|Hapus\/Delete ONU/, 'Test/Setup/Rename ONU'],
    [/'Generate Tagihan'|Top-Up|Top Up|Detail Live Status|Reset siklus|Atur Ulang Filter|\(Handsfree Bicara\)/, 'Generate/Top-Up/Live/Reset/Filter/Handsfree'],
    [/aria-label="Logout"/, 'aria Logout'],
  ].filter(([re]) => cari(re).length).map(([, nama]) => nama);
  ok(mentah.length === 0,
    '5 Inggris mentah hilang dari views' + (mentah.length ? ': ' + mentah.join(', ') : ''));
  ok(read('views/admin/agent_reports.ejs').includes('Laporan Penjualan') &&
     read('views/admin/olts.ejs').includes('<td>OID Tabel Status</td>') &&
     read('views/admin/olts.ejs').includes('<td>OID Tabel Redaman RX Power</td>') &&
     (read('views/admin/mikrotik.ejs').match(/Alamat Lokal/g) || []).length >= 2 &&
     (read('views/admin/mikrotik.ejs').match(/Alamat Jarak Jauh/g) || []).length === 2 &&
     read('views/admin/onu_provision.ejs').includes('Profil Bandwidth') &&
     read('views/admin/onu_provision.ejs').includes('Profil PPPoE MikroTik') &&
     read('views/admin/radius-settings.ejs').includes('Kebijakan Isolir RADIUS') &&
     read('views/login.ejs').includes('Seluruh hak cipta dilindungi.'),
    '5 label pengganti Indonesia terpasang di tempatnya');
  const kt = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVoucherOmzetFragment.kt');
  ok(!kt.includes('Report Transaksi') && !kt.includes('Report transaksi') &&
     kt.includes('Laporan Transaksi'),
    '5 Android Report Transaksi jadi Laporan Transaksi');
}

// ── 6 Tombol hanya-ikon ber-aria-label (sapuan semua views) ────────
{
  let total = 0;
  const tanpa = [];
  const labelHitung = {};
  for (const file of walkFiles('views', '.ejs')) {
    const s = read(file);
    const re = /<(button|a)\b((?:[^>"']|"[^"]*"|'[^']*')*)>(.*?)<\/\1>/gis;
    let m;
    while ((m = re.exec(s))) {
      const attrs = m[2], inner = m[3];
      const txt = inner.replace(/<%[\s\S]*?%>/g, ' EJS ')
        .replace(/<[^>]+>/g, ' ').replace(/&times;/g, '×')
        .replace(/\s+/g, ' ').trim();
      if (/[A-Za-z0-9]/.test(txt)) continue;
      total++;
      const aria = attrs.match(/aria-label="([^"]*)"/);
      if (!aria || !aria[1].trim()) {
        tanpa.push(`${file}:${s.slice(0, m.index).split('\n').length}`);
      } else {
        labelHitung[aria[1]] = (labelHitung[aria[1]] || 0) + 1;
      }
    }
  }
  ok(total >= 280 && tanpa.length === 0,
    `6 sapu ${total} tombol/tautan hanya-ikon semua ber-aria-label` +
    (tanpa.length ? ': ' + tanpa.slice(0, 10).join(', ') : ''));
  ok((labelHitung['Buka menu'] || 0) >= 40 &&
     (labelHitung['Tutup'] || 0) >= 80 &&
     (labelHitung['Ambil foto masuk'] || 0) >= 6 &&
     (labelHitung['Ambil foto pulang'] || 0) >= 3 &&
     labelHitung['Halaman sebelumnya'] === 1 &&
     labelHitung['Halaman berikutnya'] === 1 &&
     labelHitung['Salin tautan webhook'] === 1 &&
     labelHitung['Kirim pertanyaan'] === 1,
    '6 hamburger/tutup/kamera masuk-pulang/pagination/salin/kirim chat berlabel spesifik');
  const ubahHapus = Object.keys(labelHitung)
    .filter(k => /^(Ubah|Hapus)/.test(k) || k.includes("'Ubah')") || k.includes("'Hapus')"));
  ok(ubahHapus.length >= 15 &&
     labelHitung['Ubah kasir'] === 1 && labelHitung['Hapus teknisi'] === 1 &&
     labelHitung['Ubah profil PPPoE'] === 1 && labelHitung['Hapus secret PPPoE'] === 1,
    '6 edit/hapus berlabel konteks (' + ubahHapus.length + ' jenis label Ubah/Hapus)');
  ok(read('public/js/soundbox.js').includes('aria-label="Tutup pemberitahuan"') &&
     read('views/admin/whatsapp_live_chat.ejs').includes('Kirim') &&
     read('views/admin/mikrotik_display.ejs').includes('<span>Kirim</span>'),
    '6 toast soundbox berlabel; kirim chat WA/NOC berteks Kirim');
}

// ── 7 Saldo Rp0 palsu, label NOC, ellipsis ACS ─────────────────────
{
  const cust = read('views/admin/customers.ejs');
  const agents = read('views/admin/agents.ejs');
  ok(!cust.includes('Number(c.balance || 0)') &&
     cust.includes("'Saldo belum terbaca' : 'Rp ' + Number(c.balance)") &&
     cust.includes('id="v_balance" style="font-weight:700;color:var(--success-text);font-size:14px">belum terbaca</span>') &&
     cust.includes('id="topupCurrentBalance" style="font-weight:800;color:var(--success-text);font-size:16px;margin-top:2px;">belum terbaca</div>'),
    '7 saldo list/detail/top-up pelanggan: awal + kosong belum terbaca, bukan Rp 0 palsu');
  ok(!agents.includes('agent.balance || 0') && !agents.includes('a.balance || 0') &&
     agents.includes("'Saldo belum terbaca' : 'Rp ' + Number(a.balance)"),
    '7 saldo seller list/info sekelas bukan Rp 0 palsu');
  const noc = read('views/admin/mikrotik_display.ejs');
  ok(!noc.includes('} Offline') && !noc.includes('ONT Offline Terlama') &&
     !noc.includes('User Voucher Online') && !noc.includes("'Online: memuat…'") &&
     !noc.includes('ONT TR-069 Online') &&
     noc.includes('${fmtNum(pppoe.offline)} Terputus') &&
     noc.includes('ONT Terputus Terlama') &&
     noc.includes('Pengguna Voucher Terhubung'),
    '7 label NOC Offline/Online jadi Terputus/Terhubung');
  const acs = read('views/admin/acs.ejs');
  ok(!acs.includes('text-overflow:ellipsis') &&
     (acs.match(/overflow-wrap:anywhere; line-height:1\.3/g) || []).length === 3 &&
     !acs.includes('title="<%= d.customer_name %>"') &&
     !acs.includes('title="<%= d.pppoe_user %>"'),
    '7 ACS nama/PPPoE/SSID membungkus utuh di HP, bukan ellipsis + title saja');
  ok(read('views/admin/dashboard.ejs').includes(
       '.omzet-rank-name{min-width:0;overflow-wrap:anywhere;line-height:1.3;'),
    '7 nama seller peringkat omzet dashboard membungkus utuh sekelas');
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
for (const file of ['routes/adminPortal.js', 'public/js/soundbox.js']) {
  let good = true;
  try { new vm.Script(read(file), { filename: file }); } catch (e) { good = false; }
  ok(good, `sintaks ${file}`);
}

// ── Regresi putaran 26 tampilan (menjalankan 25/24/23 di dalamnya) ──
try {
  const out = execFileSync(process.execPath,
    [path.join(__dirname, 'test-audit-putaran26-tampilan.js')],
    { encoding: 'utf8' });
  ok(/semua lulus/.test(out), 'regresi audit26 tampilan semua lulus');
} catch (e) {
  console.error(String(e.stdout || e.message));
  ok(false, 'regresi audit26 tampilan semua lulus');
}
console.log(`\n${n} pemeriksaan audit27 tampilan selesai` +
  (process.exitCode ? ' — ADA YANG GAGAL' : ' — semua lulus'));
