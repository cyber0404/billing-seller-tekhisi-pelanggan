'use strict';
/** Audit 175901: Mikhmon/ACS/overlay/Jalur/timestamp/backup kering. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

// Mikhmon belum terbaca: aktivasi null, bukan Rp0 bertentangan.
const { mergeVoucherOmzet } = require('../utils/voucherSourceSummary');
const fakeDb = { prepare: () => ({ all: () => [], get: () => ({}) }) };
const unread = mergeVoucherOmzet(fakeDb,
  [{ routerId: 1, ok: false, rows: null, error: 'timeout' }], {});
ok(unread.reportAvailable === false, 'reportAvailable false');
ok(unread.today.activationUnrecorded.amount === null, 'aktivasi hari null bukan 0');
ok(unread.month.activationUnrecorded.amount === null, 'aktivasi bulan null bukan 0');
ok(unread.month.activationUnrecorded.count === null, 'count aktivasi null');
ok(unread.partialLabel === 'aktivasi Mikhmon belum terbaca', 'label sebagian beralasan');
const readOk = mergeVoucherOmzet(fakeDb,
  [{ routerId: 1, ok: true, rows: [] }], {});
ok(readOk.today.activationUnrecorded.amount === 0, 'terbaca lengkap Rp0 sah');
ok(readOk.partial === false, 'terbaca lengkap tidak sebagian');

// Batch gagal muat: statistik Belum terbaca, bukan 0.
const vouchers = read('views/admin/vouchers.ejs');
ok(vouchers.includes("'stat-batches','stat-vouchers','stat-used','stat-unused'"),
  'statistik batch belum terbaca saat gagal');
ok(vouchers.includes('terbaca ${source.fetchedAt'), 'timestamp online voucher halaman batch');
const packages = read('views/admin/vouchers_packages.ejs');
ok(packages.includes('pkgUsedSub') && packages.includes('terbaca ${source.fetchedAt'),
  'timestamp online voucher halaman paket');

// ACS Servers location/modem tidak kosong.
const acsRoute = read('routes/acsPortal.js');
ok(acsRoute.includes("location: 'ACS eksternal dari Pengaturan Billing'"),
  'legacy ACS punya lokasi');
ok(acsRoute.includes('srv.device_count = allDevices.filter'),
  'device_count dari perangkat terbaca');
const acsView = read('views/admin/acs.ejs');
ok(acsView.includes('<th>Lokasi</th>'), 'header Lokasi Indonesia');
ok(acsView.includes("'Belum diisi'") && acsView.includes("'Belum terbaca'"),
  'fallback lokasi/modem');

// Overlay transisi tidak kosong.
const noc = read('views/admin/mikrotik_display.ejs');
ok(!noc.includes("overlay.textContent = '';"), 'overlay tidak dikosongkan');
ok(noc.includes('onlineFetchedAt'), 'timestamp online voucher NOC tampil');

// Label Jalur mengikuti rute, port aktif tampil.
const settings = read('views/admin/settings.ejs');
ok(settings.includes("chip(router, 'Jalur Internet', jalur)"),
  'chip Jalur Internet dari uplink rute');
ok(!settings.includes("chip(router, 'ether1', ether1)"),
  'chip ether1 mentah hilang');
ok(settings.includes('<b>Port aktif:</b>'), 'chip port aktif');

// Timestamp online voucher di payload NOC.
const nocSvc = read('services/nocService.js');
ok(nocSvc.includes('hotspotClients.onlineFetchedAt = new Date(now).toISOString()'),
  'onlineFetchedAt bundle');
ok(nocSvc.includes('voucherOnlineFetchedAt'), 'onlineFetchedAt kategori');

// Backup: tes restore kering ada, setting otomatis tidak diubah di sini.
const backup = read('services/backupService.js');
ok(backup.includes('async function verifyRestoreBackup'), 'verifyRestoreBackup ada');
ok(backup.includes('.restore-test-'), 'salinan sementara restore test');
ok(backup.includes('verifyRestoreBackup,'), 'verifyRestoreBackup diekspor');

// NOC live tanpa omzet/keuangan, diganti info operasional.
ok(!noc.includes('Omzet Voucher') && !noc.includes('voucher-omzet-val'),
  'omzet voucher hilang dari NOC');
for (const id of ['rx-weakest-val','ont-offline-longest-val','open-tickets-val','last-backup-val']) {
  ok(noc.includes(id), 'baris operasional NOC ' + id);
}
ok(nocSvc.includes('openTickets') && nocSvc.includes('lastBackup'),
  'payload operasional tiket+backup');
ok(!nocSvc.includes('voucherOmzet: voucherSource'),
  'payload NOC tidak mengirim omzet');

// Grafik WAN bagi dua: PPPoE kiri, Voucher kanan, skala sama.
ok(noc.includes('wan-chart-grid') && noc.includes('traffic-voucher-chart'),
  'dua grafik WAN berdampingan');
ok(noc.includes('WAN PPPoE') && noc.includes('WAN Voucher'), 'judul PPPoE/Voucher');
ok(noc.includes('Skala Mbps sama') && noc.includes('Waktu (WIB)'),
  'skala Mbps + waktu WIB jelas');
ok(noc.includes('@media (max-width: 900px)'), 'grafik responsif bertumpuk layar sempit');
ok(nocSvc.includes('wanVoucher') && nocSvc.includes('historyVoucher'),
  'payload WAN Voucher + history');

// Speedometer koreksi Imam: PPPoE kiri saja, Voucher kanan saja;
// tiap speedometer tampil Download (jarum/angka besar) + Upload.
ok(noc.includes('speedo-pppoe-needle') && noc.includes('speedo-voucher-needle'),
  'jarum speedometer PPPoE/Voucher');
ok(noc.includes('> PPPoE</span>') && noc.includes('> Voucher</span>') &&
  !noc.includes('PPPoE (Kiri)') && !noc.includes('Voucher (Kanan)'),
  'label speedometer PPPoE/Voucher bersih tanpa Kiri/Kanan');
ok(noc.indexOf('> PPPoE</span>') < noc.indexOf('> Voucher</span>'),
  'urutan speedometer PPPoE lalu Voucher');
ok(!noc.includes('Download Gabungan 2 MikroTik') &&
  !noc.includes('Upload Gabungan 2 MikroTik'), 'speedometer bukan Download/Upload gabungan');
ok(noc.includes('id="pppoe-upload"') && noc.includes('id="voucher-upload"') &&
  noc.includes("renderRouterSpeedo('pppoe'") &&
  noc.includes("renderRouterSpeedo('voucher'"), 'Download/Upload tiap router tampil');
ok(noc.includes('Total gabungan:') && noc.includes('Puncak Hari Ini') &&
  noc.includes('Total Bulan Ini'), 'kartu total gabungan tetap ada');
ok(noc.includes('skala maks') && noc.includes('(dinamis)'),
  'skala dinamis jujur bukan kapasitas karangan');
ok(noc.includes('Puncak sesi:'), 'puncak speedometer tampil');

console.log(`test-audit-175901: ${n} lulus`);
