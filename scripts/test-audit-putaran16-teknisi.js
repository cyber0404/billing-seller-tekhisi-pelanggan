'use strict';
/* Audit putaran 16 TEKNISI.
   Fungsional server murni (notificationMatrix) + statis terarah
   Kotlin/server untuk 20 temuan. Tanpa build/upload/manifest.
   Bukti lokal/statis saja, BUKAN HP/TV/server asli. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
function has(file, needle, msg) {
  ok(read(file).includes(needle), msg + ' [' + needle + ']');
}
function lacks(file, needle, msg) {
  ok(!read(file).includes(needle), msg + ' [tanpa ' + needle + ']');
}
function order(file, first, second, msg) {
  const s = read(file);
  ok(s.indexOf(first) >= 0 && s.indexOf(second) > s.indexOf(first),
    msg + ' [' + first + ' sebelum ' + second + ']');
}
const KT = 'android-app/app/src/main/java/net/gobes/billing/';
const matrix = require('../utils/notificationMatrix');

// ── #2/#4 fungsional matriks ────────────────────────────────────
{
  ok(matrix.isQuietExemptType('report_done') === true, 'exempt report_done');
  ok(matrix.isQuietExemptType('ticket_completed') === true,
    'exempt ticket_completed');
  for (const t of ['ticket_status', 'ticket_completed_admin',
      'ticket_completed_customer', 'ticket_new', 'attendance_checkin',
      'payment_received', 'report_done_admin', ''])
    ok(matrix.isQuietExemptType(t) === false, 'bukan exempt: ' + t);

  const night = Date.UTC(2026, 11, 24, 15, 0); // 22.00 WIB
  ok(matrix.isQuietHours(night) === true, 'fixture memang jam tenang');
  for (const role of ['admin', 'tech']) {
    const p = matrix.presentForRole(role, {
      id: 1, type: 'report_done', severity: 'warning',
      title: 'Selesai', body: 'x',
      payload: { ticketId: 9, technicianId: 7 }
    }, 7, night).popup;
    ok(p.show === true && p.holdUntil === null && p.badgeOnly === false &&
       p.sound === true && p.quietExempt === true && p.critical === false,
      role + ' report_done tembus jam tenang bukan kritis');
  }
  const st = matrix.presentForRole('tech', {
    id: 2, type: 'ticket_status', severity: 'info',
    payload: { ticketId: 9, technicianId: 7 }
  }, 7, night).popup;
  ok(st.show === false && st.holdUntil > night && st.quietExempt === false,
    'ticket_status tetap ditunda jam tenang');
  const admInfo = matrix.presentForRole('admin', {
    id: 3, type: 'ticket_status', severity: 'info',
    payload: { ticketId: 9, technicianId: 7 }
  }, 1, night).popup;
  ok(admInfo.badgeOnly === true, 'admin info lain tetap badge saja');

  // Owner fail-closed teknisi.
  ok(matrix.roleCanSee('tech', 'report_done', { technicianId: 7 }, 7),
    'report_done pemilik sama tampil');
  ok(!matrix.roleCanSee('tech', 'report_done', { technicianId: 7 }, 8),
    'report_done teknisi lain sembunyi');
  ok(!matrix.roleCanSee('tech', 'report_done', {}, 7),
    'report_done tanpa owner fail-closed');
  ok(!matrix.roleCanSee('tech', 'report_done', { ticketPool: true }, 7),
    'report_done pool tidak pernah');
  ok(!matrix.roleCanSee('tech', 'ticket_completed', { technicianId: 'x' }, 7),
    'ticket_completed owner rusak fail-closed');
  ok(matrix.roleCanSee('tech', 'ticket_status', { technicianId: 7 }, 7),
    'ticket_status pemilik sama tampil');
  ok(!matrix.roleCanSee('tech', 'ticket_status', { technicianId: 7 }, 8),
    'ticket_status teknisi lain sembunyi');
  ok(matrix.roleCanSee('tech', 'ticket_status', { ticketPool: true }, 8),
    'ticket_status pool eksplisit tampil semua teknisi');
  ok(!matrix.roleCanSee('tech', 'ticket_status', {}, 8),
    'ticket_status tanpa owner tanpa pool fail-closed');
  ok(!matrix.roleCanSee('tech', 'ticket_status',
      { technicianId: 7, employeeId: 8 }, 7),
    'ticket_status owner bertentangan fail-closed');
  ok(matrix.roleCanSee('admin', 'report_done', {}, 1),
    'admin report_done tanpa owner tetap tampil');
  const clean = matrix.sanitizeForRole('tech',
    { ticketId: 9, technicianId: 7, ticketPool: false, totalAmount: 5 });
  ok(clean.technicianId === 7 && clean.ticketPool === false &&
     !('totalAmount' in clean),
    'allowlist payload teknisi memuat technicianId/ticketPool tanpa nominal');
}

// ── #1/#11 Cindy ────────────────────────────────────────────────
{
  const f = KT + 'ui/admin/AdminVoiceAssistantFragment.kt';
  const seg = read(f).slice(read(f).indexOf('private fun startWakeListening'));
  ok(seg.indexOf('stopWakeRecognizerOnly()') <
     seg.indexOf('val myGeneration = ++recognizerGeneration'),
    '#1 stop recognizer lama sebelum ambil generasi');
  has(f, 'recognizerGeneration', '#1 nama generasi dipertahankan');
  has(f, 'silenceRestartCount', '#1 silenceRestartCount dipertahankan');
  has(f, '90_000L', '#11 TTL cache Cindy 90 detik');
  has(f, 'isDynamicQuestion', '#11 pertanyaan dinamis tidak dicache');
  has(f, 'purgeExpiredAnswerCache', '#11 entri kedaluwarsa dibuang');
  has(f, 'answerCacheBytes', '#11 batas byte dipertahankan');
}

// ── #2/#4 server techWa + policy + poller ───────────────────────
{
  has('services/techWaNotifyService.js',
    "type: 'report_done', severity: 'warning'", '#2 report_done warning');
  has('services/techWaNotifyService.js',
    'technicianId: Number(ticket.technician_id) || null',
    '#4 report_done payload technicianId');
  has('services/techWaNotifyService.js', 't.technician_id,',
    '#4 query ticket_status ambil technician_id');
  has('services/techWaNotifyService.js',
    'ticketPool: Boolean(t && !Number(t.technician_id))',
    '#4 pool hanya query membuktikan belum diambil');
  const pol = KT + 'service/NotificationPolicy.kt';
  has(pol, 'fun isQuietExempt', '#2 policy isQuietExempt');
  has(pol, '!isQuietExempt(type)', '#2 isQuiet mengecualikan exempt');
  has(pol, 'fun techOwnedTicketVisible', '#4 helper owner APK');
  const ap = KT + 'service/AdminNotifyPoller.kt';
  has(ap, 'techOwnedTicketVisible(', '#4 poller owner fail-closed');
  has(ap, 'quietExempt -> 0L', '#2 poller abaikan holdUntil exempt');
  has(ap, '!critical && !quietExempt', '#2 admin exempt tidak senyap');
  has(ap, 'held lama report_done/ticket_completed',
    '#2 held lama exempt diproses jam tenang');
}

// ── #3 payment ──────────────────────────────────────────────────
{
  const f = KT + 'service/PaymentNotificationListenerService.kt';
  has(f, 'UNMATCHED_CONTINUE', '#3 hasil belum cocok dibedakan');
  has(f, 'outcome == SendResult.UNMATCHED_CONTINUE',
    '#3 lanjut antrean belakang sesudah backoff');
  has(f, 'RETRY_STOP', '#3 jaringan/auth tetap berhenti');
  has(f, 'promoteOverflow', '#3 regresi overflow dipertahankan');
  has(f, 'payment_held_ids', '#3 regresi held dipertahankan');
}

// ── #5 checklist cache ──────────────────────────────────────────
{
  const f = KT + 'ui/tech/TechOpsFragment.kt';
  has(f, 'checklistTemplateState = "cached"', '#5 state cached');
  has(f, 'checklistTemplateUsable()', '#5 gerbang terima cached');
  has(f, 'server tetap validasi final saat sinkron',
    '#5 UI jujur validasi final server');
  has(f, 'checklistTemplateCachedAt', '#5 waktu cache ditandai');
  lacks(f, 'checklistTemplateState != "loaded"',
    '#5 tidak ada gerbang loaded-saja tersisa');
}

// ── #6/#7/#12/#20 antrean TechOps ───────────────────────────────
{
  const f = KT + 'ui/tech/TechOpsSupport.kt';
  has(f, 'contentFingerprint', '#6 sidik isi antrean');
  has(f, ':fp:" +', '#6 dedupe selesai memuat sidik isi');
  has(f, 'ganti atomik di posisi sama', '#6 blocked diganti atomik');
  has(f, 'Rotasi ID stabil', '#6 ID stabil dirotasi');
  has(f, 'edit tidak ditelan diam-diam', '#6 pending beda isi ditolak jujur');
  has(f, 'cek ulang antrean terkini sebelum', '#7 cek ulang sebelum kirim');
  has(f, 'dihapus manual', '#7 hapus manual dihormati');
  has(f, 'unblock/edit manual selama sync', '#7 merge hormati manual');
  has(f, 'attemptedIds', '#7 item dicoba dibedakan merge');
  has(f, 'attemptsNow >= 8', '#12 ambang attempts blocked');
  has(f, 'ageMs > 24 * 60 * 60 * 1000L && attemptsNow >= 3',
    '#12 ambang umur blocked');
  has(f, 'Coba Lagi Antrean Ini', '#12 pesan coba lagi/hapus');
  has(f, 'retryable4xx', '#12 nama retryable dipertahankan');
  has(f, 'unblockQueued', '#12 unblock dipertahankan');
  has(f, 'Baris korup non-objek dipertahankan',
    '#20 korup non-objek semua cabang');
  has(f, 'corrupt_queue', '#20 penanda korup dipertahankan');
}

// ── #8/#15/#16 izin + held ──────────────────────────────────────
{
  const ap = KT + 'service/AdminNotifyPoller.kt';
  has(ap, 'Popup ditahan: izin notifikasi belum diberikan',
    '#8 history berpenanda izin ditolak');
  has(ap, 'compactHeldEvent', '#15 held ringkas AdminNotify');
  has(ap, '"historyOnly", true).put("compacted", true)',
    '#15 compact history-only');
  const tm = KT + 'service/TechMonitorPoller.kt';
  has(tm, 'alreadyQueued', '#16 held duplikat satu salinan');
  has(tm, 'if (!alreadyQueued) clean.put(ev)',
    '#16 append hanya ID belum ada');
  has(tm, 'compactHeldEvent', '#15 held ringkas TechMonitor');
  has(tm, 'Popup ditahan: izin notifikasi belum diberikan',
    '#8 TechMonitor izin history-only');
}

// ── #9/#14 suara ────────────────────────────────────────────────
{
  const sp = KT + 'service/SoundboxSpeakerHelper.kt';
  has(sp, 'fun cancelNotActiveScope', '#9 batalkan bukan scope aktif');
  has(sp, 'antrean akun lama tidak bunyi', '#9 startNext cek scope');
  has(sp, 'fun stopForWatchdog(owner: String = "soundbox"): Boolean',
    '#14 watchdog hanya owner');
  has(sp, 'fun isRequestPending', '#14 cek request masih antre');
  has(sp, 'ERROR_WATCHDOG', '#14 string watchdog dipertahankan');
  const sb = KT + 'service/SoundboxPoller.kt';
  has(sb, 'stopForWatchdog("soundbox")', '#14 poller watchdog owner');
  has(sb, 'DITUNGGU, bukan dibuang', '#14 kepala belum bunyi ditunggu');
  has(sb, 'scope lama sesudah logout tidak bunyi', '#9 speakNext cek scope');
  has(KT + 'ui/main/MainActivity.kt', 'cancelNotActiveScope',
    '#9 logout Main batalkan suara lama');
  has(KT + 'data/pref/SessionManager.kt', 'cancelNotActiveScope',
    '#9 logout Session batalkan suara lama');
}

// ── #10/#20 absensi ─────────────────────────────────────────────
{
  const f = KT + 'ui/tech/TechAttendanceFragment.kt';
  has(f, '"attendance_checkin"', '#10 antre checkin sync server');
  has(f, '"attendance_checkout"', '#10 antre checkout sync server');
  has(f, 'antre, belum terverifikasi server', '#10 status antre jujur');
  has(f, 'Tugas tetap terkunci sampai server menerima',
    '#10 tugas tetap terkunci');
  has(f, 'byte JPEG disiapkan SEKALI', '#20 byte sama direct+antrean');
  has(f, 'retry tidak', '#20 retry tanpa recompress');
  has(f, 'photoField", "photo"', '#10 payload photoField');
  has(f, 'attendanceClientVersion', '#10 versi klien absensi');
  has(f, 'cachedAttendanceStatus', '#10 cache status hari ini per scope');
  has(f, 'pending_capture_at', '#10 regresi capture dipertahankan');
  has(f, 'Metadata foto selfie tidak terbukti', '#10 regresi meta');
  has(f, 'submitScope', '#10 regresi submit snapshot');
  has(f, 'restoreScope', '#20 restore scope snapshot');
  has(f, 'scopeStillSame', '#20 cek ulang akun sesudah IO');
  has(f, 'recordedAtMs', '#20 GPS snapshot urut waktu');
  lacks(f, 'onTechAttendanceChanged(true)\n                    fetchAttendance',
    '#10 antre tidak membuka tugas');
}

// ── #13/#17 GPS boot + heartbeat ────────────────────────────────
{
  has(KT + 'service/NotificationBootReceiver.kt', 'restartTechGps',
    '#13 GPS dicoba hidup sesudah boot');
  has(KT + 'service/NotificationBootReceiver.kt',
    'GPS teknisi belum hidup sesudah HP restart',
    '#13 gagal boot notifikasi jujur');
  has(KT + 'service/NotificationSyncWorker.kt', 'TechLocationService.start(context)',
    '#13 worker pemulihan GPS berkala');
  has(KT + 'service/TechLocationService.kt', 'synchronized(sendLock)',
    '#20 kirim GPS serial');
  has(KT + 'service/TechLocationService.kt', 'lastSentRecordedAtMs',
    '#20 titik lama dibuang');
  const fgs = KT + 'service/NotificationForegroundService.kt';
  has(fgs, 'fun touchHeartbeat()', '#17 touchHeartbeat');
  has(fgs, '45_000L', '#17 heartbeat berkala 45 detik');
  has(fgs, 'fun isAlive()', '#17 isAlive dipertahankan');
  has(KT + 'service/AdminNotifyPoller.kt', 'touchHeartbeat()',
    '#17 poller menyentuh heartbeat');
}

// ── #18/#19/#20 Main/Session/Downloads ──────────────────────────
{
  const main = KT + 'ui/main/MainActivity.kt';
  has(main, 'maks 50 field, 2.000 char/field', '#18 batas form Bundle');
  has(main, '20_000 - used', '#18 batas total form');
  has(main, 'startPermissionSequence()', '#20 izin sekuensial');
  has(main, 'onRequestPermissionsResult', '#20 asked sesudah hasil');
  has(main, 'grantResults.isEmpty()', '#20 dialog terinterupsi bukan asked');
  has(main, 'web.destroy()', '#20 WebView destroy onDestroy');
  has(main, 'Overlay teratas dulu', '#20 regresi Back dipertahankan');
  const ses = KT + 'data/pref/SessionManager.kt';
  has(ses, 'ID >Int tetap di _long', '#20 ID Long tidak terhapus');
  has(ses, '"daily_client_id"', '#20 cleanup draft kind lengkap');
  has(ses, 'holding_ref_', '#20 cleanup holding ref');
  lacks(ses, 'else editor.remove(KEY_CUSTOMER_ID)\n            .remove(KEY_CUSTOMER_ID + "_long")',
    '#20 bug hapus _long hilang');
  const dl = KT + 'util/WebViewDownloads.kt';
  has(dl, 'MAX_BLOB_BYTES = 10 * 1024 * 1024', '#19 batas blob 10MB');
  has(dl, 'MAX_DATA_BYTES = 10 * 1024 * 1024', '#19 batas data 10MB');
  has(dl, 'ioExecutor.execute', '#19 decode blob chunk di IO');
  has(dl, 'seluruh decode+ulis data: di background',
    '#19 data decode background');
  has(dl, '__gobesBlob', '#19 regresi blob dipertahankan');
  has(dl, 'ATOMIC_MOVE', '#19 regresi move atomik');
  has(dl, 'blobAllowed', '#19 regresi blobAllowed');
  has(dl, 'HTTPS ke HTTP', '#19 regresi downgrade ditolak');
}

console.log('\n' + n + ' pemeriksaan putaran 16 teknisi lulus (lokal/statis, bukan HP asli).');
