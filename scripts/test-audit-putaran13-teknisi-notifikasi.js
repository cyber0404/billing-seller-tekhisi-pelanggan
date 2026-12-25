'use strict';
/* Audit putaran 13 teknisi/notifikasi/webview/peta/cindy.
   Fungsional server murni + statis Kotlin/EJS (tanpa build). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; }
function has(file, needle, msg) { ok(read(file).includes(needle), msg + ' [' + needle + ']'); }
function lacks(file, needle, msg) { ok(!read(file).includes(needle), msg + ' tanpa [' + needle + ']'); }

const matrix = require('../utils/notificationMatrix');
const privacy = require('../utils/techMapPrivacy');
const cookie = require('../utils/appMapCookie');
const sop = require('../utils/techSopChecklist');
const rules = require('../utils/attendanceRules');
const selfie = require('../utils/attendanceSelfie');

// #13 sanitasi nominal + rahasia, HP/tiket utuh
const scrubbed = matrix.scrubMoneyText(
  'bayar Rp150rb lalu 150k IDR 150.000 balance=150000 total:200000 ' +
  'profit=20rb harga 150000 fee=5000 wifiPassword=rahasia123 ' +
  'hp 081234567890 tiket #12345');
for (const bad of ['150rb', '150k', '150.000', '150000', '200000', '20rb',
  'rahasia123']) ok(!scrubbed.includes(bad), 'scrub ' + bad);
ok(scrubbed.includes('081234567890'), 'HP utuh');
ok(scrubbed.includes('#12345'), 'tiket utuh');
for (const k of ['balance', 'totalAmount', 'harga', 'fee', 'profit',
  'revenue', 'omzet', 'tunggakan', 'pengeluaran'])
  ok(privacy.MONEY_KEY.test(k), 'MONEY_KEY ' + k);
ok(privacy.SENSITIVE_KEY.test('wifiPassword'), 'SENSITIVE wifiPassword');
const nested = matrix.sanitizeForRole('tech',
  { customer_name: 'Budi', a: { balance: 150000, wifiPassword: 'x', nama: 'Budi' } });
ok(!JSON.stringify(nested).includes('150000'), 'nested balance bersih');
// Audit15 allowlist: field tak dikenal dibuang, nama allowlist tetap.
ok(nested.customer_name === 'Budi' && !('a' in nested), 'nama allowlist tetap, nested asing dibuang');

// #14 owner absen
ok(matrix.roleCanSee('tech', 'attendance_checkin',
  { employeeType: 'technician', employeeId: null }, 7) === false,
  'owner kosong bukan teknisi');
ok(matrix.roleCanSee('tech', 'attendance_checkin',
  { employeeType: 'technician', employeeId: 7 }, 7) === true,
  'owner sama teknisi');
ok(matrix.roleCanSee('admin', 'attendance_checkin',
  { employeeType: 'technician', employeeId: null }, 1) === true,
  'owner kosong admin');

// #31 cookie peer+host
const req = (peer, host) => ({ socket: { remoteAddress: peer },
  headers: { host } });
ok(cookie.isLanHost(req('8.8.8.8', '192.168.1.5')) === false, 'peer publik host LAN palsu');
ok(cookie.isLanHost(req('192.168.1.9', 'contoh.com')) === false, 'peer LAN host publik');
ok(cookie.isLanHost(req('192.168.1.9', '192.168.1.5.:3001')) === true, 'trailing dot');
ok(cookie.isLanHost(req('100.64.1.2', '[fe80::1%eth0]:3001')) === true, 'CGNAT+IPv6 zone');
ok(cookie.normalizeIp('::ffff:c0a8:0105') === '192.168.1.5', 'mapped hex');
ok(cookie.isPrivateIp('999.1.1.1') === false, 'oktet >255');

// #22 checklist ekstra wajib
const full = sop.SOP_CHECKLIST_ITEMS.map(label => ({ label, done: true }));
const missingExtra = sop.validateSopChecklist(full, ['Foto ODP sesudah']);
ok(missingExtra.ok === false && missingExtra.missing.includes('Foto ODP sesudah'),
  'ekstra admin wajib');
ok(sop.validateSopChecklist(
  [...full, { label: 'Foto ODP sesudah', done: true }],
  ['Foto ODP sesudah']).ok === true, 'ekstra tercentang lolos');

// #25 GPS meta client baru vs lama (throws = ditolak)
const throwsOk = fn => { try { fn(); return false; } catch (_) { return true; } };
ok(throwsOk(() => rules.validateAttendanceGpsMeta(
  { attendanceClientVersion: 2, gpsAgeMs: 0, gpsAccuracyM: 5 })),
  'client baru age 0 ditolak');
ok(throwsOk(() => rules.validateAttendanceGpsMeta(
  { attendanceClientVersion: 2, gpsAgeMs: 1000, gpsAccuracyM: 0 })),
  'client baru accuracy 0 ditolak');
ok(rules.validateAttendanceGpsMeta(
  { attendanceClientVersion: 2, gpsAgeMs: 1000, gpsAccuracyM: 5 }) === true,
  'client baru meta sah');
ok(rules.validateAttendanceGpsMeta({ gpsAgeMs: 0 }) === true,
  'client lama tanpa marker tidak dihukum');

// #26 captured_at ketat + masa depan
ok(selfie.parseCapturedAt('2026-02-31 10:00:00') === null, '31 Feb ditolak');
ok(selfie.parseCapturedAt('2026-13-01 10:00:00') === null, 'bulan 13 ditolak');
ok(selfie.parseCapturedAt('besok pagi') === null, 'format longgar ditolak');
ok(throwsOk(() => selfie.validateSelfieMeta({
  capturedAt: Date.now() + 10 * 60_000, photoAccountId: 7, accountId: 7 })),
  'masa depan ditolak');

// #29 strip EXIF JPEG/PNG/WebP + rusak ditolak
function jpegWithExif() {
  const seg = (marker, data) => Buffer.concat([
    Buffer.from([0xff, marker, 0, data.length + 2]), data]);
  const sof = seg(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0]));
  const sos = seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0]));
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe1, Buffer.from('Exif\0\0RAHASIA-EXIF')),
    sof, sos, Buffer.from([0x00, 0xff, 0xd9])]);
}
const jpg = rules.sanitizeImageBuffer(jpegWithExif());
ok(jpg.kind.ext === 'jpg' && !jpg.buffer.includes('RAHASIA-EXIF'), 'JPEG EXIF dibuang');
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(rules.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4);
ihdr[8] = 8; ihdr[9] = 2;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk('IHDR', ihdr),
  pngChunk('tEXt', Buffer.from('Comment\0RAHASIA-PNG')),
  pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0, 0, 0, 2, 0, 1])),
  pngChunk('IEND', Buffer.alloc(0))]);
const pngOut = rules.sanitizeImageBuffer(png);
ok(pngOut.kind.ext === 'png' && !pngOut.buffer.includes('RAHASIA-PNG'), 'PNG teks dibuang');
function webpChunk(type, data) {
  const size = Buffer.alloc(4); size.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from(type), size, data,
    data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
}
const webpBody = Buffer.concat([Buffer.from('WEBP'),
  webpChunk('VP8L', Buffer.from([0x2f, 0, 0, 0, 0])),
  webpChunk('EXIF', Buffer.from('RAHASIA-WEBP'))]);
const riff = Buffer.alloc(8); riff.write('RIFF'); riff.writeUInt32LE(webpBody.length, 4);
const webpOut = rules.sanitizeImageBuffer(Buffer.concat([riff, webpBody]));
ok(webpOut.kind.ext === 'webp' && !webpOut.buffer.includes('RAHASIA-WEBP'), 'WebP EXIF dibuang');
assert.throws(() => rules.sanitizeImageBuffer(Buffer.from('bukan gambar'))); n++;

// ── Statis Android ──
const KT = 'android-app/app/src/main/java/net/gobes/billing/';
has(KT + 'service/NotificationPolicy.kt', 'morningSummaryClaimKey', '#1 klaim pagi');
has(KT + 'service/NotificationPolicy.kt', 'backupCorruptQueue', '#7 backup rusak');
has(KT + 'service/AdminNotifyPoller.kt', 'showMorningSummary', '#1 ringkasan admin');
has(KT + 'service/AdminNotifyPoller.kt', 'historyOnly', '#2 riwayat senyap');
has(KT + 'service/AdminNotifyPoller.kt', 'isStaleCritical', '#9 kritis basi');
has(KT + 'service/AdminNotifyPoller.kt', 'Transaksi perubahan saldo', '#10 saldo transaksi');
has(KT + 'service/AdminNotifyPoller.kt', 'Saldo akhir sekarang', '#10 saldo akhir');
has(KT + 'service/TechMonitorPoller.kt', 'morningSummaryClaimKey', '#1 klaim sama tech');
has(KT + 'service/SoundboxSpeakerHelper.kt', 'speechQueue', '#5 antrean prioritas');
has(KT + 'service/SoundboxSpeakerHelper.kt', 'volumeRestore', '#5 volume pulih');
has(KT + 'service/SoundboxSpeakerHelper.kt', 'stopCurrentPlayback(owner', '#40 stop per pemilik');
has(KT + 'service/SoundboxPoller.kt', 'scopeSnapshot', '#11 scope snapshot');
has(KT + 'service/SoundboxPoller.kt', 'emergency-group:', '#12 klaim grup pertama');
has(KT + 'service/PaymentNotificationListenerService.kt', 'overflow_count', '#16 overflow ringkasan');
has(KT + 'service/PaymentNotificationListenerService.kt', 'failed_surfaced_', '#16 gagal 20x permukaan');
has(KT + 'service/NotificationForegroundService.kt', 'shouldRun(this)', '#15 FGS shouldRun');
has(KT + 'widget/TechMonitorWidgetProvider.kt', 'Masuk teknisi dulu', '#15 widget logout kosong');
has(KT + 'ui/tech/TechOpsSupport.kt', 'scopeSnapshot', '#17 snapshot SPK');
has(KT + 'ui/tech/TechOpsSupport.kt', 'nextRetryAt', '#19 backoff');
has(KT + 'ui/tech/TechOpsSupport.kt', '401, 408, 429', '#19 hentikan batch (403 per operasi blocked audit29)');
has(KT + 'ui/tech/TechOpsSupport.kt', 'queue_legacy_unclaimed_backup', '#21 legacy tak terbukti');
has(KT + 'ui/tech/TechOpsFragment.kt', 'loadChecklistTemplate', '#22 checklist dinamis');
has(KT + 'ui/tech/TechOpsFragment.kt', 'Asia/Jakarta', 'parseTime Jakarta');
for (const f of ['ui/tech/TechAttendanceFragment.kt',
  'ui/admin/CashierAttendanceFragment.kt',
  'ui/collector/CollectorAttendanceFragment.kt']) {
  has(KT + f, 'atomicWriteSelfie', '#23 selfie atomik ' + f);
  has(KT + f, 'fd.sync()', '#23 fsync ' + f);
  has(KT + f, '-120_000L', '#24 toleransi jam mundur ' + f);
  has(KT + f, 'attendanceClientVersion', '#25 marker client ' + f);
  has(KT + f, 'GpsSnapshot', '#25 snapshot GPS ' + f);
  has(KT + f, 'employeeType', '#27 echo employee ' + f);
  has(KT + f, 'tanggal belum terbaca', 'tanggal rusak ' + f);
}
has(KT + 'service/TechLocationService.kt', 'lastAttemptAtMs', '#30 lastSent sesudah sukses');
has(KT + 'service/TechLocationService.kt', '.put("recordedAtMs", location.time)', '#30 recordedAt titik');
has(KT + 'ui/main/MainActivity.kt', 'Simpan prev tab SEBELUM flag', '#38 prev tab');
has(KT + 'ui/main/MainActivity.kt', 'Pembayaran/kiriman ke luar tidak bisa diteruskan', '#35 POST blokir jujur');
has(KT + 'util/WebViewDownloads.kt', 'Cookie HANYA hop origin server', '#35 cookie redirect');
has(KT + 'util/WebViewDownloads.kt', 'blob:', '#35 blob ekspor');
has(KT + 'ui/map/NetworkMapFragment.kt', 'WebViewDownloads.handle', '#34 ekspor peta');
has(KT + 'ui/admin/AdminVoiceAssistantFragment.kt', 'Hening bukan error', '#39 wake hening');
has(KT + 'ui/admin/AdminVoiceAssistantFragment.kt', 'EXTRA_PARTIAL_RESULTS, true', '#39 partial');
has(KT + 'ui/admin/AdminVoiceAssistantFragment.kt', 'clientRequestId', '#41 clientRequestId');
has(KT + 'ui/admin/AdminVoiceAssistantFragment.kt', 'owner = "cindy"', '#40 owner cindy');
has(KT + 'ui/tech/TechMonitorFragment.kt', '❔ status belum terbaca', 'offline null ❔');
has(KT + 'ui/tech/TechOdpFragment.kt', 'fetchSeq', 'race ODP seq');
has(KT + 'ui/tech/TechTr069Fragment.kt', 'loadSeq', 'race TR069 seq');

// ── Statis server ──
has('routes/customerAPI.js', 'sent.sent === true', 'WA kontrak satu bentuk {sent}');
has('routes/customerAPI.js', 'ALREADY_COMPLETED', '#20 guard selesai tiket');
has('routes/customerAPI.js', 'claimed_at', '#20 klaim sync');
has('routes/customerAPI.js', 'attachOutageHistory(summary)', '#33 outage sebelum sanitasi');
has('routes/customerAPI.js', 'export.csv', '#34 export appMap');
has('routes/customerAPI.js', 'includePhone:', '#37 sellers tanpa phone teknisi');
has('views/admin/partials/app_map_bridge.ejs', 'new Request(rewritten, input)', '#34 fetch Request utuh');
has('views/admin/partials/app_map_bridge.ejs', 'Mode lihat teknisi', '#32 UI teknisi jujur');
has('config/database.js', 'uq_attendance_checkin_photo_hash_global', '#26 hash global');
lacks('routes/customerAPI.js', 'edit kabel teknisi boleh', '#32 tanpa kuasa baru');

console.log('OK audit putaran13 teknisi: ' + n + ' pemeriksaan lulus');
