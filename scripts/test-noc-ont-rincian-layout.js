'use strict';
/**
 * Uji regresi panel kanan ONT NOC (bug live 062143):
 * - daftar RX/offline tampil "belum terbaca" padahal ACS terbaca
 *   (akar: variabel worstRx tidak terdefinisi -> ReferenceError
 *   sebelum daftar dirender),
 * - judul RX/offline terpotong/tumpang tindih (flexGrow memperas
 *   seksi kosong di bawah tinggi judulnya),
 * - rincian baris: nama pelanggan/AP + secret, kategori,
 *   online/offline, inform/RX, penanda data terakhir.
 * Murni fixture: tidak menyentuh server live/WA/pembayaran/manifest.
 * Jalankan: node scripts/test-noc-ont-rincian-layout.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
let checks = 0;
const eq = (a, e, m) => { checks++; assert.strictEqual(a, e, `${m}: ${a} !== ${e}`); };
const ok = (c, m) => { checks++; assert.ok(c, m); };
const has = (hay, needle, m) => ok(String(hay).includes(needle), `${m} (tidak ada: ${needle})`);
const lacks = (hay, needle, m) => ok(!String(hay).includes(needle), `${m} (masih ada: ${needle})`);

const ejs = fs.readFileSync(path.join(root, 'views/admin/mikrotik_display.ejs'), 'utf8');
const svc = fs.readFileSync(path.join(root, 'services/nocService.js'), 'utf8');

// --- Akar bug daftar belum terbaca: satu nama variabel konsisten ---
has(ejs, 'const worstRx = Array.isArray(acs.worstRx) ? acs.worstRx : [];',
  'worstRx dideklarasikan dengan nama yang dipakai render');
lacks(ejs, 'const weakestRx =', 'deklarasi weakestRx yang tidak dipakai sudah hilang');
for (const use of ['hasOntAlert = worstRx.length', 'worstRx.map(item => ontAlertRowHtml',
  'const freshWorstRx = worstRx.find']) {
  has(ejs, use, `pemakaian worstRx konsisten: ${use}`);
}

// --- Layout stabil: judul utuh, daftar yang menggulir ---
lacks(ejs, 'style.flexGrow', 'JS tidak lagi memperas seksi dengan flexGrow');
has(ejs, "classList.toggle('is-empty', !worstRx.length)", 'seksi RX kosong ditandai is-empty');
has(ejs, "classList.toggle('is-empty', !longestOffline.length)", 'seksi offline kosong ditandai is-empty');
has(ejs, '.ont-alert-box > .ont-alert-section.is-empty { flex: 0 0 auto; }',
  'seksi kosong setinggi isinya, judul tidak terpotong');
has(ejs, '.ont-alert-section-title { flex: none; }', 'judul seksi tidak menyusut');
has(ejs, '.ont-alert-list { flex: 1 1 auto; min-height: 0; }', 'daftar menggulir di dalam seksi');
has(ejs, '.ont-alert-row { flex: none; }', 'baris tidak menyusut/terpotong');
has(ejs, 'grid-template-rows: auto auto minmax(220px, 1.15fr) minmax(150px, 1fr) auto;',
  'desktop: panel ONT dapat ruang minimum, vitals yang menggulir');
has(ejs, '@media (max-width: 980px)', 'aturan HP panel ONT ada');
has(ejs, '.ont-alert-list { flex: none; max-height: 240px; }', 'HP: daftar dibatasi, halaman menggulir');
has(ejs, 'id="ont-data-status"', 'status data ACS/data terakhir tampil di panel');
has(ejs, 'class="ont-alert-section" id="ont-worst-section"', 'seksi RX berkelas layout');
has(ejs, 'class="ont-alert-section" id="ont-offline-section"', 'seksi offline berkelas layout');

// --- Helper rincian diekstrak dan dijalankan apa adanya ---
const start = ejs.indexOf('/* ONT-RINCIAN-HELPER-START */');
const end = ejs.indexOf('/* ONT-RINCIAN-HELPER-END */');
ok(start > 0 && end > start, 'helper rincian ONT ditemukan');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(`
  function escapeHtml(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  ${ejs.slice(start, end)}
  this.ontAlertRowHtml = ontAlertRowHtml;
  this.ontDataStatusText = ontDataStatusText;
  this.formatOntAge = formatOntAge;
`, sandbox);
const row = sandbox.ontAlertRowHtml;

// Pelanggan: nama tampil, secret eksplisit di meta, kategori, status, inform, RX.
let html = row({ category: 'customer', customerName: 'Budi Santoso', secretName: 'budi@pppoe',
  displayLabel: 'Budi Santoso • budi@pppoe', online: true, fresh: true, ageMs: 120000, rx: -28.5 }, 'rx');
has(html, '>Budi Santoso<', 'nama pelanggan tampil sebagai judul baris');
has(html, 'Pelanggan PPPoE', 'kategori pelanggan');
has(html, 'Secret: <span class="ont-alert-secret">budi@pppoe</span>', 'secret eksplisit');
has(html, 'Terhubung', 'status terhubung');
has(html, 'terakhir melapor 2 menit lalu', 'inform terakhir');
has(html, '-28,5 dBm', 'nilai RX di badge');
has(html, 'ont-alert-value warning', 'RX -28,5 = warning');
lacks(html, 'data terakhir', 'data segar tidak dilabeli data terakhir');

// AP Voucher offline: lokasi AP + secret + RX terakhir + durasi.
html = row({ category: 'ap_voucher', locationName: 'Warung Kopi Panjang Sekali',
  secretName: 'ap-warung-01', online: false, offlineMs: 3 * 3600000 + 5 * 60000,
  ageMs: 3 * 3600000, rx: -24 }, 'offline');
has(html, '>AP Warung Kopi Panjang Sekali<', 'nama AP tampil');
has(html, 'AP Voucher', 'kategori AP');
has(html, 'ap-warung-01', 'secret AP tampil');
has(html, 'Terputus', 'status terputus');
has(html, 'terakhir melapor 3 jam 5 menit lalu', 'inform terakhir offline');
has(html, 'RX terakhir -24,0 dBm', 'RX terakhir offline');
has(html, '>3 jam 5 menit<', 'durasi offline di badge');

// Belum cocok secret: perangkat ditampilkan agar bisa ditelusur,
// inform/RX belum terbaca ditulis jujur, badge tidak overflow.
html = row({ category: 'unknown', deviceLabel: 'HWTC12345678', online: false,
  offlineMs: null, ageMs: null, rx: null }, 'offline', { retained: true });
has(html, '>Belum cocok secret<', 'belum cocok secret jujur');
has(html, 'Perangkat:', 'perangkat ditampilkan untuk penelusuran');
has(html, 'HWTC12345678', 'serial perangkat tampil');
has(html, 'laporan belum terbaca', 'inform kosong tidak jadi "waktu belum terbaca lalu"');
has(html, 'RX terakhir belum terbaca', 'RX kosong jujur');
has(html, '>Belum terbaca<', 'badge durasi kosong pendek, tidak overflow');
has(html, 'data terakhir', 'penanda data terakhir saat ACS putus/basi');

// Secret belum terdaftar + RX kritis + nama berbahaya ter-escape.
html = row({ category: 'secret', secretName: 'x<script>', displayLabel: 'x<script>',
  online: true, fresh: false, ageMs: 60000, rx: -31 }, 'rx');
has(html, 'Secret PPPoE belum terdaftar', 'kategori secret belum terdaftar');
lacks(html, '<script>', 'secret/nama ter-escape, tidak jadi HTML');
has(html, 'data terakhir', 'RX basi dilabeli data terakhir');
lacks(html, 'warning', 'RX -31 = kritis penuh, bukan warning');

// Payload publik (tanpa nama/secret): tetap terbaca, tidak error/null.
html = row({ category: 'customer', displayLabel: 'ONT pelanggan/AP', matched: true,
  online: true, ageMs: 60000, rx: -29 }, 'rx');
has(html, 'ONT pelanggan/AP', 'label publik generik tampil');
lacks(html, 'null', 'tidak ada null di baris');
lacks(html, 'undefined', 'tidak ada undefined di baris');

// Status data terakhir panel.
eq(sandbox.ontDataStatusText({ pending: true }, true), 'Memuat data ACS…', 'status memuat');
eq(sandbox.ontDataStatusText({ configured: false }, false),
  'ACS TR-069 belum dikonfigurasi', 'status belum dikonfigurasi');
has(sandbox.ontDataStatusText({ configured: true, available: false, total: 229, ageMs: 600000 }, false),
  'menampilkan data terakhir 10 menit lalu', 'ACS putus: data terakhir berumur');
has(sandbox.ontDataStatusText({ configured: true, available: true, total: 229, online: 227, ageMs: 30000 }, false),
  'Data ACS segar', 'ACS terbaca: data segar');
has(sandbox.ontDataStatusText({ configured: true, available: true, stale: true, partial: true,
  total: 229, online: 227, ageMs: 300000 }, false),
  'sebagian ACS terputus', 'sebagian ACS terputus disebut');

// --- Identitas ONT: pelanggan / AP / secret / belum cocok ---
const { buildOntIdentityIndex, enrichOntAlert } = require(path.join(root, 'utils/nocOntIdentity.js'));
const index = buildOntIdentityIndex({
  customers: [{ id: 1, name: 'Sari Dewi', pppoe_username: 'sari@pppoe' }],
  apProfiles: [{ secret_name: 'ap-pos-01', location_name: 'Pos Ronda' }],
  secretNames: ['ap-tanpa-profil', 'sari@pppoe']
});
let enriched = enrichOntAlert({ identity: { pppoeUsername: 'sari@pppoe', serial: 'SN1' }, rx: -28 }, index);
eq(enriched.category, 'customer', 'identitas pelanggan cocok');
eq(enriched.customerName, 'Sari Dewi', 'nama pelanggan dari Billing');
eq(enriched.secretName, 'sari@pppoe', 'secret pelanggan');
enriched = enrichOntAlert({ identity: { pppoeUsername: 'ap-pos-01', serial: 'SN2' } }, index);
eq(enriched.category, 'ap_voucher', 'identitas AP dari profil');
eq(enriched.locationName, 'Pos Ronda', 'lokasi AP');
enriched = enrichOntAlert({ identity: { pppoeUsername: 'ap-tanpa-profil', serial: 'SN3' } }, index);
eq(enriched.category, 'ap_voucher', 'secret MikroTik tanpa Billing = AP voucher');
enriched = enrichOntAlert({ identity: { pppoeUsername: '', serial: 'SN-ASING' }, label: 'SN-ASING' }, index);
eq(enriched.category, 'unknown', 'tanpa bukti = belum cocok, tidak ditebak');
eq(enriched.displayLabel, 'Belum cocok secret', 'label belum cocok');
eq(enriched.deviceLabel, 'SN-ASING', 'deviceLabel untuk penelusuran baris');

// Payload MikroTik offline tetap memperkaya identitas (bukan serial mentah).
has(svc, 'enrichAcsOntIdentities(acsStats || {}, ontIdentityInput())',
  'payload offline memperkaya identitas ONT seperti payload normal');

// Sintaks script utama EJS sah.
const scriptStart = ejs.lastIndexOf('<script>');
const scriptEnd = ejs.lastIndexOf('</script>');
const code = ejs.slice(scriptStart + '<script>'.length, scriptEnd)
  .replace(/<%- JSON\.stringify\([\s\S]*?\) %>/, "'/api/noc/data'");
new vm.Script(code); checks++;
ok(true, 'sintaks script NOC sah');

console.log(`OK test-noc-ont-rincian-layout: ${checks} pemeriksaan lulus`);
