'use strict';
/* Audit akhir v162 bidang APK teknisi/notifikasi/absen.
   Temuan nyata yang diperbaiki + regresi:
   1) Label checklist APK beda 2 item dari server ("terhubung"/
      "kata sandi"): server menolak selesai untuk payload APK
      murni dan layar menampilkan item dobel saat template
      server digabung. APK kini label baku persis; server
      menerima alias lama agar antrean offline v161 tidak macet.
   2) Scrub MAC polos 12 hex ikut menyamar nomor HP Indonesia
      12 digit di notifikasi teknisi/seller.
   Sisanya verifikasi statis terikat sumber untuk temuan v161
   yang desainnya sudah berevolusi (tes lama string-persis usang):
   checkout menghentikan lokasi, cursor held jam tenang, klaim
   popup bersama antar-poller, riwayat ter-scope akun, voucher
   tanpa kode, bridge edit kabel khusus admin.
   BUKAN bukti HP fisik/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

// ── 1) Checklist: label APK == label server, alias lama lolos ──
const sop = require('../utils/techSopChecklist');
const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
const block = ops.slice(ops.indexOf('private val sopChecklistItems'),
  ops.indexOf('private fun canonicalChecklistLabel'));
const apkLabels = [...block.matchAll(/"([^"]+)"/g)].map(m => m[1]);
ok(apkLabels.length === 8, 'APK 8 item checklist SOP');
ok(JSON.stringify(apkLabels) === JSON.stringify(sop.SOP_CHECKLIST_ITEMS),
  'label checklist APK sama persis server (tanpa item dobel)');
const done = labels => labels.map(label => ({ label, done: true }));
ok(sop.validateSopChecklist(done(apkLabels), []).ok,
  'checklist APK lengkap diterima server');
const legacy = apkLabels.map(l => l
  .replace('Modem/ONU online', 'Modem/ONU terhubung')
  .replace('WiFi SSID & password', 'WiFi SSID & kata sandi'));
ok(sop.validateSopChecklist(done(legacy), []).ok,
  'antrean offline label lama v161 tetap diterima server (alias)');
ok(!sop.validateSopChecklist(done(apkLabels).slice(0, 7), []).ok,
  'checklist kurang satu tetap ditolak');
ok(ops.includes('canonicalChecklistLabel') &&
   (ops.match(/map \{ canonicalChecklistLabel\(it\) \}\.distinct\(\)/g) || []).length === 2,
  'gabungan template/cache APK mengkanonikkan label lama (anti dobel)');

// ── 2) Scrub notifikasi: HP utuh, MAC/nominal/rahasia tersamar ──
const matrix = require('../utils/notificationMatrix');
const scrubbed = matrix.scrubMoneyText(
  'bayar 1,5juta, password wifi: rahasia123, mac aabbccddeeff, ' +
  'mac2 AA:BB:CC:DD:EE:FF, hp 081234567890 tiket #12345');
ok(scrubbed.includes('081234567890'), 'nomor HP 12 digit tetap utuh');
ok(scrubbed.includes('#12345'), 'nomor tiket tetap utuh');
for (const bad of ['1,5juta', 'rahasia123', 'aabbccddeeff', 'AA:BB:CC:DD:EE:FF'])
  ok(!scrubbed.includes(bad), 'tersamar: ' + bad);
ok(!matrix.scrubSecretText('hubungi 081234567890 mac 001122334455')
    .includes('001122334455'), 'MAC polos non-HP tetap tersamar (seller/kolektor)');
ok(matrix.scrubSecretText('hubungi 081234567890').includes('081234567890'),
  'HP utuh juga di scrubSecretText');
ok(matrix.isQuietHours(Date.UTC(2026, 11, 24, 14, 0)) === true,
  'jam tenang mulai 21.00 WIB');
ok(matrix.isQuietHours(Date.UTC(2026, 11, 24, 13, 59)) === false,
  '20.59 WIB belum jam tenang');

// ── 3) Desain berevolusi: verifikasi perilaku kini ──
const att = read('services/attendanceService.js');
ok(att.includes("require('./techLocationService').stop(attendance.employee_id)") &&
   att.includes("=== 'technician'"),
  'checkout sentral menghentikan lokasi live teknisi');
const adminNotify = read('services/adminNotifyService.js');
ok(adminNotify.includes('heldCount') && adminNotify.includes('historyOnly = true') &&
   adminNotify.includes('scanCursor'),
  'held jam tenang dikirim history-only, cursor tidak membekukan kritis');
const policy = read('android-app/app/src/main/java/net/gobes/billing/service/NotificationPolicy.kt');
const adminPoller = read('android-app/app/src/main/java/net/gobes/billing/service/AdminNotifyPoller.kt');
const techPoller = read('android-app/app/src/main/java/net/gobes/billing/service/TechMonitorPoller.kt');
ok(policy.includes('fun monitorPopupKeys') &&
   adminPoller.includes('NotificationPolicy.monitorPopupKeys') &&
   techPoller.includes('NotificationPolicy.monitorPopupKeys'),
  'klaim popup kritis bersama AdminNotify+TechMonitor (tepat sekali)');
ok(policy.includes('"notif_history_" + role.replace') && policy.includes('+ scope'),
  'riwayat notifikasi ter-scope role+akun');
const mon = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechMonitorFragment.kt');
ok(mon.includes('Kode/nama pengguna voucher tidak ditampilkan') &&
   !mon.includes('secretName'),
  'monitoring teknisi tanpa kode voucher/secret AP');
const bridge = read('views/admin/partials/app_map_bridge.ejs');
ok(bridge.includes('edit kabel khusus Admin') && bridge.includes('canEdit'),
  'bridge peta: edit kabel khusus admin');
const manifest = read('android-app/app/src/main/AndroidManifest.xml');
for (const needle of ['NotificationForegroundService', 'RECEIVE_BOOT_COMPLETED',
    'NotificationBootReceiver', 'BOOT_COMPLETED', 'MY_PACKAGE_REPLACED'])
  ok(manifest.includes(needle), 'manifest latar: ' + needle);
const boot = read('android-app/app/src/main/java/net/gobes/billing/service/NotificationBootReceiver.kt');
ok(boot.includes('NotificationForegroundService.start(context)') &&
   boot.includes('NotificationSyncWorker.schedule(context)'),
  'boot receiver menghidupkan FGS + worker cadangan');
const attKt = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechAttendanceFragment.kt');
ok(attKt.includes('decodeSampledFile(file, 960)') &&
   attKt.includes('catch (_: OutOfMemoryError)'),
  'absen selfie decode sampled di IO + OOM ditangani (HP kentang)');

console.log(`\nPASS audit akhir teknisi/notifikasi v162: ${n} pemeriksaan`);
