'use strict';
/**
 * Uji tampilan NOC Wallboard: desimal koma Indonesia, spasi
 * satuan/titik dua/bullet, label PPPoE/Voucher tidak dobel,
 * kolom kanan lebar, badge durasi tidak patah vertikal, teks
 * tidak terpotong ellipsis.
 * Murni fixture: tidak menyentuh server live/WA/pembayaran/
 * manifest/MikroTik.
 * Jalankan: node scripts/test-noc-wallboard-format-label-layout.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const svc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');
let n = 0;
const eq = (a, e, m) => { n++; assert.strictEqual(a, e, `${m}: ${a} !== ${e}`); };
const ok = (c, m) => { n++; assert.ok(c, m); };
const has = (h, needle, m) => ok(String(h).includes(needle), `${m} (tidak ada: ${needle})`);
const lacks = (h, needle, m) => ok(!String(h).includes(needle), `${m} (masih ada: ${needle})`);

// --- Helper format/label diekstrak apa adanya dari EJS ---
const start = ejs.indexOf('/* ONT-RINCIAN-HELPER-START */');
const end = ejs.indexOf('/* ONT-RINCIAN-HELPER-END */');
ok(start > 0 && end > start, 'blok helper NOC ditemukan');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(`
  function escapeHtml(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  ${ejs.slice(start, end)}
  this.fmtIdNumber = fmtIdNumber;
  this.fmtIdTrim = fmtIdTrim;
  this.fmtIdPercent = fmtIdPercent;
  this.fmtRxDbm = fmtRxDbm;
  this.roleRouterLabel = roleRouterLabel;
  this.roleRouterPrefix = roleRouterPrefix;
  this.ontAlertRowHtml = ontAlertRowHtml;
`, sandbox);

eq(sandbox.fmtIdNumber(24.1, 1), '24,1', 'voltase desimal koma');
eq(sandbox.fmtIdNumber(1234.5, 1), '1.234,5', 'ribuan titik + desimal koma');
eq(sandbox.fmtIdTrim(120.25), '120,25', 'Mbps puncak desimal koma');
eq(sandbox.fmtIdTrim(120), '120', 'Mbps bulat tanpa desimal paksa');
eq(sandbox.fmtIdPercent(87.5), '87,5%', 'persen kapasitas koma');
eq(sandbox.fmtIdPercent(100), '100,0%', 'persen satu desimal konsisten');
eq(sandbox.fmtIdPercent(null), '--%', 'persen kosong jujur');
eq(sandbox.fmtRxDbm(-28.5), '-28,5 dBm', 'RX desimal koma + spasi satuan');
eq(sandbox.fmtRxDbm(-24), '-24,0 dBm', 'RX bulat satu desimal konsisten');
eq(sandbox.fmtRxDbm(null), 'belum terbaca', 'RX kosong jujur, bukan null dBm');

// Label tidak dobel, nama asli tetap disebut bila informatif.
eq(sandbox.roleRouterLabel('PPPoE', 'PPPoE'), 'PPPoE', 'bukan PPPoE (PPPoE)');
eq(sandbox.roleRouterLabel('Voucher', 'Voucher'), 'Voucher', 'bukan Voucher (Voucher)');
eq(sandbox.roleRouterLabel('PPPoE', 'MikroTik PPPoE'), 'MikroTik PPPoE',
  'bukan PPPoE (MikroTik PPPoE)');
eq(sandbox.roleRouterLabel('Voucher', 'Hotspot Voucher'), 'Hotspot Voucher',
  'bukan Voucher (Hotspot Voucher)');
eq(sandbox.roleRouterLabel('PPPoE', 'Rumahan'), 'PPPoE (Rumahan)',
  'nama tanpa kata peran tetap diberi peran');
eq(sandbox.roleRouterPrefix('PPPoE', 'MikroTik PPPoE'), 'MikroTik PPPoE',
  'judul trafik tidak dobel PPPoE');
eq(sandbox.roleRouterPrefix('Voucher', 'Hotspot'), 'Voucher Hotspot',
  'judul trafik voucher nama lain tetap berlabel');

// Baris ONT: RX koma, durasi utuh di badge.
let html = sandbox.ontAlertRowHtml({ category: 'customer', customerName: 'Budi',
  secretName: 'budi@pppoe', online: true, ageMs: 120000, rx: -28.5 }, 'rx');
has(html, '-28,5 dBm', 'badge RX koma');
lacks(html, '-28.5', 'badge RX tanpa titik desimal');
html = sandbox.ontAlertRowHtml({ category: 'ap_voucher', locationName: 'Warung',
  secretName: 'ap-1', online: false, offlineMs: 26 * 3600000, ageMs: 26 * 3600000,
  rx: -24.25 }, 'offline');
has(html, '>1 hari 2 jam<', 'badge durasi utuh');
has(html, 'RX terakhir -24,25 dBm', 'meta RX terakhir koma');

// --- Helper peringatan service diekstrak apa adanya ---
const svcStart = svc.indexOf('function roleRouterWarningLabel');
const svcEnd = svc.indexOf('// Cache per router terpilih');
ok(svcStart > 0 && svcEnd > svcStart, 'helper peringatan service ditemukan');
const svcBox = {};
vm.createContext(svcBox);
vm.runInContext(`${svc.slice(svcStart, svcEnd)}
  this.roleRouterWarningLabel = roleRouterWarningLabel;
  this.fmtIdPercentText = fmtIdPercentText;`, svcBox);
eq(svcBox.roleRouterWarningLabel('PPPoE', 'PPPoE'), 'MikroTik PPPoE',
  'peringatan bukan MikroTik PPPoE (PPPoE)');
eq(svcBox.roleRouterWarningLabel('Voucher', 'MikroTik Voucher'), 'MikroTik Voucher',
  'peringatan bukan dobel MikroTik Voucher');
eq(svcBox.roleRouterWarningLabel('PPPoE', 'Rumahan'), 'MikroTik PPPoE (Rumahan)',
  'peringatan nama asli tetap disebut');
eq(svcBox.fmtIdPercentText(96.4), '96,4%', 'peringatan kapasitas persen koma');
has(svc, 'roleRouterWarningLabel,', 'helper service diekspor untuk fixture');
lacks(svc, 'capacity.percent}%', 'persen kapasitas service tidak mentah titik');

// --- Tidak ada desimal titik / satuan nempel di permukaan tampil ---
for (const bad of ['1.5s (Turbo)', '2.5s (Normal)', 'AUTO-SYNC: 2.5s',
  '${hw.temperature}°C', '${hw.voltage}V', '${acs.onlinePercent}%',
  '${capacityPercent}%', '${peakToday.rxMbps}', '${peakToday.txMbps}',
  '${escapeHtml(peakToday.totalMbps)}', '${escapeHtml(capacity.percent)}%',
  '${escapeHtml(freshWorstRx.rx)} dBm', '${weakestRxItem.rx} dBm',
  '≤-27 dBm', 'PPPoE (${escapeHtml(pppoeRouterName)})',
  'Voucher (${escapeHtml(voucherRouterName)})',
  '`PPPoE ${pppoeRouterName}', '`Voucher ${voucherRouterName}',
  'Max: --']) {
  lacks(ejs, bad, `permukaan tampil bersih: ${bad}`);
}
for (const good of ['1,5 detik (Turbo)', '2,5 detik (Normal)',
  'Perbarui tiap 2,5 detik', 'fmtRxDbm(it.rx)', 'fmtIdPercent(capacityPercent)',
  'fmtIdTrim(peakToday.rxMbps)', 'roleRouterLabel(\'PPPoE\', pppoeRouterName)',
  'roleRouterLabel(\'Voucher\', voucherRouterName)',
  '↓ ${tickRx.val} ${tickRx.unit}', '≤ -27 dBm',
  "document.getElementById('kpi-hotspot-router').textContent = `${fmtPct(hotspot.activePercent)} Aktif`"]) {
  has(ejs, good, `format/label baru dipakai: ${good}`);
}

// --- Layout: kolom kanan lebar desktop/TV, badge tidak vertikal ---
has(ejs, 'grid-template-columns: 245px minmax(0, 1fr) 290px;',
  'desktop kolom kanan 290px');
has(ejs, '.noc-main { grid-template-columns: 275px minmax(0, 1fr) 325px; gap: 10px; }',
  'TV lebar kolom kanan 325px');
has(ejs, '.noc-main { grid-template-columns: 212px minmax(0, 1fr) 262px; }',
  'laptop menengah kolom kanan 262px');
has(ejs, 'grid-template-columns: minmax(0, 1fr) max-content;',
  'badge durasi selebar isi, label yang menyusut');
has(ejs, `.ont-alert-value {
      max-width: none; white-space: nowrap;
      overflow-wrap: normal; word-break: normal;
    }`, 'badge durasi/RX nowrap, tidak patah per huruf');
has(ejs, '.top-panel-secret { display: block;', 'secret panel ringkasan baris sendiri');
has(ejs, '.combined-label, .combined-value {', 'label speedometer membungkus');
has(ejs, '@media (max-width: 640px)', 'aturan HP portrait ada');
// Blok 084814 sesudahnya memakai ellipsis hanya untuk label peran/
// nama/versi/top-panel yang teks penuhnya ada di title/nama router
// (wrap anywhere sebelumnya memecah label per huruf + tumpang
// tindih di fullscreen 1366x768); blok audit tampilan ini tetap
// tanpa ellipsis pemotong teks.
lacks(ejs.slice(ejs.indexOf('AUDIT TAMPILAN NOC'),
    ejs.indexOf('AUDIT 20261223-084814')), 'text-overflow: ellipsis',
  'blok audit akhir tanpa ellipsis pemotong teks');

// --- Render EJS: opsi router bernama peran tidak dobel ---
let ejsLib = null;
try { ejsLib = require('ejs'); } catch (_) {
  try { ejsLib = require(path.join(root, '..', '..', 'local-test', 'node_modules', 'ejs')); } catch (_) {}
}
if (ejsLib) {
  const rendered = ejsLib.render(ejs, {
    title: 'NOC', company: 'Gobes Net', lang: 'id',
    routers: [{ id: 1, name: 'PPPoE', role: 'pppoe' },
      { id: 2, name: 'Voucher', role: 'voucher' },
      { id: 3, name: 'Rumahan', role: 'pppoe' }],
    settings: {}, isPublicNoc: false,
    nocApiUrl: '/admin/api/mikrotik/monitoring-display-data'
  }, { filename: path.join(root, 'views/admin/mikrotik_display.ejs') });
  lacks(rendered, 'PPPoE (PPPoE)', 'opsi router PPPoE tidak dobel');
  lacks(rendered, 'Voucher (Voucher)', 'opsi router Voucher tidak dobel');
  has(rendered, 'Rumahan (PPPoE)', 'opsi nama lain tetap berlabel peran');
  has(rendered, '2,5 detik (Normal)', 'opsi refresh desimal koma');
  has(rendered, 'Perbarui tiap 2,5 detik', 'ticker awal desimal koma');
} else {
  console.log('skip - ejs tidak tersedia untuk render view');
}

// --- Sintaks script utama sah ---
const scriptStart = ejs.lastIndexOf('<script>');
const scriptEnd = ejs.lastIndexOf('</script>');
const code = ejs.slice(scriptStart + '<script>'.length, scriptEnd)
  .replace(/<%- JSON\.stringify\([\s\S]*?\) %>/, "'/api/noc/data'");
new vm.Script(code); n++;
ok(true, 'sintaks script NOC sah');

console.log(`OK test-noc-wallboard-format-label-layout: ${n} pemeriksaan lulus`);
