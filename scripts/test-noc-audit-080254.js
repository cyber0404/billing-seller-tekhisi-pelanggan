'use strict';
/**
 * Audit 080254 NOC live: kartu mini terkompres, detail MikroTik/
 * suhu menumpuk, grafik datar tanpa sumbu Y, total terpotong,
 * panel kosong, port kosong tapi aktif.
 *
 * Bukti fixture Chromium (data realistis, port ether5 ditandai
 * kosong + 228 PPPoE aktif, puncak grafik 209,4 Mbps):
 * - Sebelum: area plot 0px (1366x543) / 7px (1366x768), skala Y
 *   500 tanpa angka, clipped 2/3/2, ticker tanpa peringatan port.
 * - Sesudah: area plot 30/51/176px, skala Y 250 (0/100/200 di
 *   543, 0..250 di 1080) + label Mbps, clipped [] di tiga ukuran,
 *   ticker memuat ether5 + 228 pelanggan PPPoE aktif.
 * - Varian kosong: PON/ringkasan kosong berlabel jujur, puncak
 *   total 0 tetapi RX+TX ada tampil 328,9 Mbps (panel = ticker).
 * Tidak menyentuh pembayaran/WA/generate/hapus/isolir/MikroTik live.
 */
const fs = require('fs');
const path = require('path');
const view = fs.readFileSync(
  path.join(__dirname, '..', 'views/admin/mikrotik_display.ejs'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) pass++; else { fail++; console.log('FAIL', n); } };

ok(view.includes('AUDIT 080254 NOC live'), 'blok CSS audit 080254 ada');
// Kartu mini + detail MikroTik tidak terkompres/menumpuk
ok(view.includes('.noc-main { grid-template-columns: 238px minmax(0, 1fr) 318px; }'),
  'kolom kanan lebih lebar untuk kartu mini');
ok(view.includes('grid-template-columns: 272px minmax(0, 1fr) 362px'),
  'fullscreen kartu mini 2 kolom lebar');
ok(view.includes('.hardware-vitals { grid-template-columns: repeat(3, minmax(0, 1fr));'),
  'detail MikroTik 3 kolom label di atas nilai');
ok(view.includes('.hardware-vital:nth-child(3) { display: flex; }'),
  'frekuensi CPU tampil lagi di 543');
ok(view.includes("`${hw.cpuFrequency} MHz`"), 'frekuensi tanpa ulang inti CPU');
ok(view.includes('rxWeakestEl.title =') && view.includes('ontOfflineEl.title ='),
  'nilai kartu mini pendek, rincian penuh di title');
// Grafik: legenda HTML, sumbu Y Mbps berangka, skala mencakup puncak
ok((view.match(/class="wan-legend"/g) || []).length === 2,
  'legenda Download/Upload di kepala dua panel grafik');
ok(view.includes('legend: { display: false }'),
  'legenda canvas mati (tidak memakan area plot)');
ok(view.includes("title: { display: true, text: 'Mbps'"),
  'sumbu Y berlabel Mbps');
ok(view.includes('title: { display: false }'),
  'judul sumbu X tidak menimpa label jam');
ok(view.includes('.center-section { grid-template-rows: 116px 146px minmax(0, 1fr); }'),
  'baris grafik 116 di layar pendek');
ok(view.includes('niceSteps.find(x => x >= sharedMax * 1.1)'),
  'skala Y rapi mencakup puncak +10%');
ok(view.includes('trafficChart.options.scales.y.max = sharedSuggestedMax') &&
  view.includes('voucherChart.options.scales.y.max = sharedSuggestedMax'),
  'batas atas Y eksplisit, tidak digelembungkan Chart.js');
ok(view.includes('voucherChart.options.scales.y.ticks.stepSize = sharedSuggestedMax / 5'),
  'langkah sumbu Y terbaca');
// Total/badge KPI tidak terpotong
ok(view.includes('.kpi-sub .badge-pill { flex: none; white-space: nowrap; }'),
  'badge total/puncak KPI utuh');
ok(view.includes('203 online') === false || view.includes('online • stok'),
  'sub KPI voucher ringkas');
// Panel kosong jujur & ringkas
ok(view.includes("classList.toggle('is-empty', !(peakToday && peakTotalMbps > 0))"),
  'panel puncak kosong ditandai is-empty');
ok(view.includes("'Belum tercatat'"), 'panel kosong berlabel Belum tercatat, bukan --');
ok(view.includes('Math.max(Number(peakToday.totalMbps) || 0,'),
  'puncak total 0 dengan RX/TX ada tidak tampil 0 Mbps');
ok(view.includes('fmtIdTrim(peakTotalMbps)'), 'ticker puncak sama dengan panel');
ok(view.includes("ponBox.classList.toggle('is-empty', pons.length === 0)"),
  'panel PON kosong ringkas');
ok(view.includes("box.classList.toggle('is-empty',"),
  'panel ringkasan kosong ringkas');
// Port kosong tapi aktif: peringatan tidak tertelan alerts
ok(view.includes('/ditandai kosong|belum teridentifikasi|belum pasti/.test(seg)'),
  'peringatan port kosong diambil dari data.warning');
ok(view.includes('pelanggan PPPoE aktif') && view.includes('sesi voucher aktif'),
  'peringatan port menyebut sesi aktif peran itu');
ok(view.includes('!alertTexts.some('), 'peringatan port tidak dobel dengan alerts');
// Isi lama tidak dikurangi
for (const label of ['Pelanggan Tagihan Aktif', 'Kesehatan PON / OLT',
  '5 Bandwidth PPPoE Terbanyak Hari Ini', '5 PPPoE Sering Terputus Hari Ini',
  'Speedometer MikroTik', 'Chat AI', 'Suhu Papan', 'Voltase',
  'Frekuensi CPU', 'Total Bulan Ini', 'Puncak Hari Ini (Gabungan)']) {
  ok(view.includes(label), 'isi tetap: ' + label);
}
console.log(`test-noc-audit-080254: ${pass} lulus, ${fail} gagal`);
process.exit(fail ? 1 : 0);
