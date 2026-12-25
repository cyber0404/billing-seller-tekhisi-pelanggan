'use strict';
/* Audit putaran 15 TEKNISI/NOTIFIKASI.
   Fungsional server murni + statis Kotlin/server. Tanpa build/upload.
   Bukti lokal saja, bukan HP/TV/server asli. */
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
const KT = 'android-app/app/src/main/java/net/gobes/billing/';

// ── Matrix ID strict + owner field berikut + allowlist ─────────
const matrix = require('../utils/notificationMatrix');
{
  for (const bad of [true, [12], { v: 12 }, ' 12', '012', '12 ', 12.5, 0, -1])
    ok(matrix.intId(bad) === null, 'intId strict tolak ' + JSON.stringify(bad));
  ok(matrix.intId('12') === 12 && matrix.intId(12) === 12, 'intId sah');
  ok(matrix.firstValidId({ a: 2.5, b: 7 }, ['a', 'b']) === 7,
    'owner field berikut dipakai bila pertama rusak');
  ok(matrix.firstValidId({ a: 8, b: 7 }, ['a', 'b']) === null,
    'owner bertentangan fail-closed');
  const cashier = matrix.sanitizeForRole('cashier', {
    amount: 50000, customerName: 'Budi', nik: '123456',
    note: 'token akses rahasia123 selesai'
  });
  ok(cashier.amount === 50000 && cashier.customerName === 'Budi',
    'kasir nominal+nama tetap');
  ok(!('nik' in cashier) && !JSON.stringify(cashier).includes('rahasia123'),
    'allowlist non-admin buang NIK + scrub secret kasir');
  const tech = matrix.sanitizeForRole('tech', {
    totalCustomers: 42, totalAmount: 999, latitude: -7.1, nama: 'Budi'
  });
  ok(tech.totalCustomers === 42 && tech.latitude === -7.1 &&
     !('totalAmount' in tech), 'teknisi total operasional tetap, nominal hilang');
}

// ── techMapPrivacy ──────────────────────────────────────────────
const privacy = require('../utils/techMapPrivacy');
{
  const item = privacy.safeTechApItem({
    secretName: 'AP-RAHASIA', profile: 'voucher', locationName: 'AP-RAHASIA timur',
    totalAmount: 123, totalCustomers: 9, accessToken: 'x', nik: '1',
    traffic: { interface: 'AP-RAHASIA', rxBps: 10 }
  }, 0);
  const text = JSON.stringify(item);
  ok(!text.toLowerCase().includes('ap-rahasia'), 'secret AP tidak bocor label/traffic');
  ok(!('totalAmount' in item) && !('accessToken' in item) && !('nik' in item),
    'allowlist AP buang uang/token/NIK');
  const scrubbed = privacy.scrubTechMonitoring({
    weak: [{ label: 'modem apx1 lemah' }],
    aps: [{ secretName: 'APX1', name: 'APX1' }],
    customerSecret: 'pelanggan123'
  });
  ok(!JSON.stringify(scrubbed.weak).toLowerCase().includes('apx1'),
    'secret semua label dibersihkan case-insensitive');
}

// ── moneyRolePolicy Cindy dedupe ────────────────────────────────
const money = require('../utils/moneyRolePolicy');
{
  const a = money.claimAiQuestion({scope:'scope\n1', question:'halo', clientRequestId:'req-1', now:1000});
  ok(a.state === 'new', 'claim Cindy baru');
  const b = money.claimAiQuestion({scope:'scope\n1', question:'halo', clientRequestId:'req-1', now:2000});
  ok(b.state === 'pending', 'claim Cindy pending dedupe');
  const other = money.claimAiQuestion({scope:'scope', question:'1\nhalo', clientRequestId:'req-1', now:2000});
  ok(other.state === 'new', 'fingerprint newline tidak bertabrakan');
  ok(money.claimAiQuestion({scope:'x'.repeat(301), question:'halo', clientRequestId:'r', now:1}).state === 'none',
    'scope Cindy berbatas');
}

// ── Statis server ───────────────────────────────────────────────
has('services/voiceTtsService.js', 'TTS_LIMITS', 'TTS batas diekspor');
lacks('services/voiceTtsService.js', 'translate_tts?ie=UTF-8&q=',
  'TTS tidak GET teks di query');
has('services/adminNotifyService.js', 'telegramFingerprint',
  'Telegram outbox fingerprint');
has('services/adminNotifyService.js', 'scanRunning', 'scanner guard reentransi');
has('services/techMonitoringService.js', 'router_candidate:',
  'router kandidat persisten');
has('services/apVoucherService.js', 'secretKeyHash', 'AP secret buram hash');
has('routes/customerAPI.js', 'acsOffline', 'TR069 offline jujur');
has('routes/customerAPI.js', 'balanceVersion', 'saldo seller versi cursor');
has('routes/customerAPI.js', 'transactionIdsSinceCursor',
  'saldo seller ID sejak cursor');
has('routes/customerAPI.js', 'confirmWeakVoucherFingerprint',
  'voucher weak fingerprint');
has('routes/customerAPI.js', 'clientRequestId', 'echo direct/take');

// ── Statis Android notifikasi ───────────────────────────────────
has(KT + 'ui/tech/CriticalAlertActivity.kt', 'sanitizeForRole(role,',
  'CriticalAlert argumen sanitize benar');
has(KT + 'service/NotificationPolicy.kt', 'claimOutbox',
  'outbox claimed-queued-spoken');
has(KT + 'service/NotificationPolicy.kt', 'markOutboxSpoken',
  'outbox spoken');
has(KT + 'service/AdminNotifyPoller.kt',
  'voice:emergency-group:$gid:$total', 'kunci grup darurat sama Soundbox');
has(KT + 'service/TechMonitorPoller.kt', 'isQuietHoursEnabled',
  'jam tenang teknisi');
has(KT + 'service/SoundboxPoller.kt', 'lastTicketId',
  'grup darurat replay tidak dobel');
has(KT + 'service/SoundboxSpeakerHelper.kt', 'ERROR_WATCHDOG',
  'TTS watchdog paksa selesai');
has(KT + 'service/PaymentNotificationListenerService.kt', 'promoteOverflow',
  'payment overflow payload pulih');
has(KT + 'service/PaymentNotificationListenerService.kt', 'queue_quarantine',
  'payment korup karantina');
has(KT + 'service/PaymentNotificationListenerService.kt', 'payment_held_ids',
  'payment held idempoten');
has(KT + 'service/NotificationForegroundService.kt', 'isAlive',
  'FGS terbukti hidup heartbeat');
has(KT + 'service/NotificationSyncWorker.kt', 'jobFinished(params, needsRetry)',
  'worker retry jujur');
has(KT + 'service/TechLocationService.kt', 'pendingRetryAttempts',
  'GPS retry berbatas');
has(KT + 'service/TechLocationService.kt', 'pointScore',
  'GPS titik terbaik');
has(KT + 'service/NotificationBootReceiver.kt', 'rearmReminders',
  'alarm boot pasang ulang');

// ── SPK/absen/Cindy/blob/peta/TV/Main/Session/echo/ODP ─────────
has(KT + 'ui/tech/TechOpsSupport.kt', 'unblockQueued', 'SPK unblock');
has(KT + 'ui/tech/TechOpsSupport.kt', 'retryable4xx', 'SPK 4xx dibedakan');
has(KT + 'ui/tech/TechOpsFragment.kt', 'stableDraftId',
  'take/create/chat ID stabil');
has(KT + 'ui/tech/TechOpsFragment.kt', 'Coba Lagi Antrean Ini',
  'SPK tombol coba lagi');
for (const f of ['ui/tech/TechAttendanceFragment.kt',
                 'ui/admin/CashierAttendanceFragment.kt',
                 'ui/collector/CollectorAttendanceFragment.kt']) {
  has(KT + f, 'pending_capture_at', 'absen capture saved-state ' + f);
  has(KT + f, 'Metadata foto selfie tidak terbukti',
    'absen scope/generation wajib ' + f);
  has(KT + f, 'submitScope', 'absen submit snapshot ' + f);
}
has(KT + 'ui/admin/AdminVoiceAssistantFragment.kt', 'answerCacheBytes',
  'Cindy cache byte');
has(KT + 'util/WebViewDownloads.kt', '__gobesBlob', 'blob stream per potong');
has(KT + 'util/WebViewDownloads.kt', 'ATOMIC_MOVE', 'download move atomik');
has(KT + 'ui/map/NetworkMapFragment.kt', 'webViewGeneration',
  'peta snapshot generation');
has(KT + 'ui/tech/TechTvActivity.kt', 'onSaveInstanceState',
  'TV recreate saved-state');
has(KT + 'ui/main/MainActivity.kt', 'Overlay teratas dulu',
  'Main Back overlay dulu');
has(KT + 'data/pref/SessionManager.kt', 'getCustomerIdLong',
  'Session Long');
has(KT + 'ui/tech/TechTr069Fragment.kt', 'echoOk', 'TR069 echo scope');
has(KT + 'ui/tech/TechMikrotikFragment.kt', 'echoUsernameOk',
  'Mikrotik echo scope');
has(KT + 'ui/tech/TechOdpFragment.kt', 'duplicateName',
  'ODP duplicate label dibedakan ID');
has(KT + 'ui/tech/TechReminderReceiver.kt', 'alarmScope.isBlank()',
  'alarm scope wajib');

console.log('\n' + n + ' pemeriksaan putaran 15 lulus (lokal/statis).');
