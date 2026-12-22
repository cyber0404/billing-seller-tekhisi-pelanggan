'use strict';
// Monitoring Sistem: desimal koma, label tabel Indonesia, badge
// Indonesia + kontras, diagnosa tanpa label dobel/Inggris/JSON mentah,
// log galat jam WIB eksplisit. KRITIS tidak boleh disembunyikan.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, `${label}: ${a} !== ${b}`); n++; console.log('ok -', label); };

const mon = read('views/admin/monitoring.ejs');
const anomaly = read('services/anomalyHealthService.js');
const diag = read('services/diagnosticsService.js');

// --- Helper EJS diekstrak & dijalankan ---
const helperSrc = mon.slice(mon.indexOf('  // Desimal tampil koma'),
  mon.indexOf('%>', mon.indexOf('  // Desimal tampil koma')));
const H = vm.runInNewContext(helperSrc +
  ';({ fmtIsu, fmtUkuran, labelStatus, kelasStatus, labelTabel, LABEL_TABEL })');
eq(H.fmtIsu('Penggunaan CPU tinggi: 90.25%'), 'Penggunaan CPU tinggi: 90,25%',
  'isu CPU desimal koma');
eq(H.fmtIsu('Beban sistem (Load Average) tinggi: 1.25 (4 cores)'),
  'Beban sistem (beban rata-rata) tinggi: 1,25 (4 inti)',
  'isu beban label Indonesia + desimal koma');
eq(H.fmtIsu('backup 192.168.4.53 nominal Rp1.000'), 'backup 192.168.4.53 nominal Rp1.000',
  'IP dan pemisah ribuan tidak dirusak fmtIsu');
eq(H.fmtUkuran('N/A'), 'belum terbaca', 'ukuran N/A jujur belum terbaca');
eq(H.fmtUkuran('1.5 GB'), '1,5 GB', 'ukuran desimal koma');
eq(H.labelStatus('online'), 'Terhubung', 'badge online Indonesia');
eq(H.labelStatus('connecting'), 'Menyambung', 'badge connecting Indonesia');
eq(H.labelStatus('aneh'), 'Belum diketahui', 'badge tak dikenal jujur');
eq(H.kelasStatus('warning'), 'bw', 'badge peringatan kuning, bukan merah');
eq(H.labelTabel('audit_logs'), 'Log Audit', 'audit_logs tidak mentah');
eq(H.labelTabel('webhook_payment_notifs'), 'Notifikasi Pembayaran E-Wallet',
  'webhook_payment_notifs terbaca');
eq(H.labelTabel('tabel_baru_logs'), 'Tabel Baru Log', 'tabel masa depan fallback Indonesia');
ok(!mon.includes("+' (tabel)'"), 'label tabel tanpa suffix dobel (tabel)');

// Semua tabel nyata di kode punya label Indonesia.
const tableNames = new Set();
for (const dir of ['config', 'services', 'utils', 'routes']) {
  for (const f of fs.readdirSync(path.join(root, dir))) {
    if (!f.endsWith('.js')) continue;
    const src = read(path.join(dir, f));
    for (const m of src.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+["'`]?([a-z][a-z0-9_]{2,})\s*\(/g)) {
      tableNames.add(m[1]);
    }
  }
}
const tanpaLabel = [...tableNames].filter((t) => !H.LABEL_TABEL[t]);
eq(tanpaLabel.join(','), '', `semua ${tableNames.size} tabel berlabel Indonesia`);
ok(mon.includes("Number.isFinite(jumlah) ? jumlah.toLocaleString('id-ID') : 'belum terbaca'"),
  'jumlah baris tak terbaca tidak tampil NaN');

// --- Badge kontras (rasio WCAG >= 4,5) ---
function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function rasio(fg, bg) {
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}
function campur(rgba, bgHex) { // rgba di atas latar tema
  const [r, g, b, a] = rgba;
  const bg = [1, 3, 5].map((i) => parseInt(bgHex.slice(i, i + 2), 16));
  const out = [r, g, b].map((v, i) => Math.round(v * a + bg[i] * (1 - a)));
  return '#' + out.map((v) => v.toString(16).padStart(2, '0')).join('');
}
for (const [fg, bg, nama] of [
  ['#991b1b', '#fee2e2', 'kritis terang'], ['#92400e', '#fef3c7', 'peringatan terang'],
  ['#075985', '#e0f2fe', 'info terang'], ['#166534', '#dcfce7', 'sehat terang']]) {
  ok(rasio(fg, bg) >= 4.5, `kontras badge ${nama} ${rasio(fg, bg).toFixed(2)} >= 4,5`);
}
for (const [fg, rgba, nama] of [
  ['#ffb4ab', [248, 81, 73, 0.20], 'kritis gelap'], ['#ffd97a', [210, 153, 34, 0.20], 'peringatan gelap'],
  ['#9adcff', [56, 189, 248, 0.18], 'info gelap'], ['#8ff0a4', [63, 185, 80, 0.18], 'sehat gelap']]) {
  for (const latar of ['#0b1220', '#1c2739']) {
    ok(rasio(fg, campur(rgba, latar)) >= 4.5,
      `kontras badge ${nama} di ${latar} ${rasio(fg, campur(rgba, latar)).toFixed(2)} >= 4,5`);
  }
}
ok(!mon.includes('color:#fde68a') && !mon.includes('color:#86efac') && mon.includes('mon-sev-critical'),
  'badge pastel lama diganti kelas kontras');
ok(mon.includes('html[data-theme="light"] .mon-sev-warning'), 'badge tema Terang diatur');
ok(!mon.includes("background:#f59e0b") && !mon.includes("background:#22c55e"),
  'badge hasil pemulihan/keamanan kontras');

// --- Desimal & label di layanan anomali ---
ok(!anomaly.includes('umur ${backup.ageHours} jam') &&
   !anomaly.includes('umur ${updateSnapshot.ageHours} jam'),
  'umur backup tidak desimal titik');
const fmt = vm.runInNewContext(
  anomaly.slice(anomaly.indexOf('function fmtDesimal'),
    anomaly.indexOf('function safeCount')) + ';({ fmtDesimal, fmtJam })');
eq(fmt.fmtJam(40.5), '40,5 jam', 'fmtJam koma');
eq(fmt.fmtDesimal(12.345, 2), '12,35', 'fmtDesimal koma');
ok(anomaly.includes('scheduleStatus.scheduleLabel'), 'jadwal backup label terbaca, bukan cron mentah');
ok(!anomaly.includes('terjadwal ${scheduleStatus.schedule}'), 'cron mentah hilang dari Monitoring');
ok(anomaly.includes("'Alamat domain publik belum https"), 'detail sertifikat tanpa nama kunci mentah');
ok(!anomaly.includes("name: 'CPU host'") && anomaly.includes("name: 'CPU server'"),
  'cek kesehatan label Indonesia');

// --- Gabungan status: KRITIS tetap, pengulangan dibuang ---
const combine = vm.runInNewContext(
  anomaly.match(/function combineHealthStatus[\s\S]*?\n}\n/)[0] + ';combineHealthStatus');
const gabung = combine(
  { status: 'healthy', issues: ['Penggunaan CPU tinggi: 90,25%'], warnings: [] },
  [{ level: 'critical', title: 'Backup perlu diperiksa',
     detail: 'Backup basi (file.db), umur 40,5 jam. Backup otomatis tetap Nonaktif. Pemulihan belum dibuktikan.' }],
  [{ name: 'Backup terakhir', status: 'critical',
     detail: 'file.db • 1.234 byte • umur 40,5 jam • pemulihan (restore) belum dibuktikan' },
   { name: 'Backup otomatis', status: 'critical',
     detail: 'Tetap Nonaktif sesuai pengaturan, backup terakhir umur 40,5 jam' },
   { name: 'CPU server', status: 'critical', detail: '90,25%' }]);
eq(gabung.status, 'critical', 'status gabungan tetap KRITIS');
eq(gabung.criticalCount, 2, 'backup satu akar + CPU satu akar = 2 kritis');
const isuBackup = gabung.issues.find((x) => /backup/i.test(x));
eq((isuBackup.match(/40,5 jam/g) || []).length, 1, 'umur backup disebut sekali');
eq((isuBackup.match(/nonaktif/gi) || []).length, 1, 'nonaktif disebut sekali');
ok(isuBackup.includes('1.234 byte'), 'fakta baru ukuran backup tetap digabung');

// --- Diagnosa: tanpa label dobel / Inggris mentah ---
ok(!diag.includes('WhatsApp is disconnected') && !diag.includes('Connection failed'),
  'pesan diagnosa Inggris mentah hilang');
ok(!diag.includes("message: `ACS TR-069 terhubung"), 'pesan ACS tidak mengulang label baris');
ok(diag.includes("message: 'Belum dikonfigurasi'"), 'ACS belum dikonfigurasi terbaca');
ok(mon.includes('Bot WhatsApp') && !mon.includes('WhatsApp Bot'), 'label Bot WhatsApp Indonesia');
ok(mon.includes('Layanan Terhubung') && !mon.includes('Dependensi Eksternal'),
  'judul diagnosa terbaca');
ok(mon.includes('escHtml(teksBersih('), 'hasil diagnosa dinamis di-escape + JSON dibuang');
ok(mon.includes('Jam ditampilkan dalam WIB'), 'log galat berlabel WIB');

// --- Log galat: jam WIB benar di zona server apa pun ---
function formatDiZona(tz, baris) {
  const kode = `const fs=require('fs');const src=fs.readFileSync(${JSON.stringify(path.join(root, 'services/diagnosticsService.js'))},'utf8');` +
    `const fn=src.slice(src.indexOf('function formatErrorLogLine'),src.indexOf('function getRecentErrors'));` +
    `console.log(eval(fn+';formatErrorLogLine')(${JSON.stringify(baris)}));`;
  return execFileSync(process.execPath, ['-e', kode],
    { env: { ...process.env, TZ: tz }, encoding: 'utf8' }).trim();
}
eq(formatDiZona('UTC', '2026-12-22 08:05:06 error: [WA] gagal kirim'),
  '22/12/2026, 15.05.06 WIB — [WA] gagal kirim', 'log naive server UTC -> WIB +7 jam');
eq(formatDiZona('Asia/Jakarta', '2026-12-22 08:05:06 error: [WA] gagal kirim'),
  '22/12/2026, 08.05.06 WIB — [WA] gagal kirim', 'log naive server WIB tidak digeser');
eq(formatDiZona('Asia/Jakarta', '2026-12-22T08:05:06Z error: ISO UTC'),
  '22/12/2026, 15.05.06 WIB — ISO UTC', 'log ISO Z -> WIB');
eq(formatDiZona('UTC', '2026-12-22 08:05:06 error: gagal {"code":500,"message":"sesi putus"} di /srv/app.js:9'),
  '22/12/2026, 15.05.06 WIB — gagal sesi putus di [berkas sistem]',
  'JSON mentah log diganti pesannya');
ok(formatDiZona('UTC', 'baris tanpa jam {"a":1}').startsWith('Waktu tidak tercatat —'),
  'log tanpa jam jujur, bukan jam karangan');

// --- Grafik & progress bar ---
ok(mon.includes("timeZone: 'Asia/Jakarta', hour12: false"), 'label grafik jam WIB');
ok(mon.includes("toFixed(2).replace('.', ',') + '%'"), 'tooltip grafik desimal koma');
ok(!mon.includes("parseFloat('<%= String(healthStatus.metrics.system.cpu.usage).replace('.', ',') %>')"),
  'progress bar CPU tidak parseFloat angka koma (terpotong)');
ok(mon.includes("parseFloat(healthStatus.metrics.system.cpu.usage) || 0"),
  'progress bar CPU angka mentah benar');

console.log(`\n${n} tes lulus`);
