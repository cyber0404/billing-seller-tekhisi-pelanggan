'use strict';
/* Audit putaran 14 NOTIFIKASI/MONITORING (teknisi 1-40).
   Fungsional matriks + fixture DB outbox Telegram (node:sqlite,
   lokal saja) + statis Kotlin/server. Tanpa build/upload. */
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
const KT = 'android-app/app/src/main/java/net/gobes/billing/';

// ── Matriks fungsional ──────────────────────────────────────────
const matrix = require('../utils/notificationMatrix');
{
  const scrubbed = matrix.scrubMoneyText(
    'bayar 1,5juta dan 2,75 juta, password wifi: rahasia123, ' +
    'kata sandi wifi abcdef, token akses xyz789, api key qwerty, ' +
    'hp 081234567890 tiket #12345');
  for (const bad of ['1,5juta', '2,75', 'rahasia123', 'abcdef', 'xyz789', 'qwerty'])
    ok(!scrubbed.includes(bad), 'scrub audit14 ' + bad);
  ok(scrubbed.includes('081234567890'), 'HP tetap utuh');
  ok(scrubbed.includes('#12345'), 'tiket tetap utuh');

  const clean = matrix.sanitizeForRole('tech', {
    accessToken: 'a', refresh_token: 'b', secretName: 'AP1',
    totalAmount: 150000, amountPaid: 5000, totalCustomers: 42, nama: 'Budi'
  });
  const text = JSON.stringify(clean);
  ok(!text.includes('AP1') && !('accessToken' in clean) &&
     !('totalAmount' in clean), 'kunci token/secret/nominal dibuang teknisi');
  ok(clean.totalCustomers === 42 && clean.nama === 'Budi',
    'totalCustomers + nama tetap (bukan nominal)');

  // quietHoldUntil tepat 06.00.00.000 WIB
  const night = Date.UTC(2026, 11, 24, 16, 30, 45, 123); // 23.30.45.123 WIB
  const until = matrix.quietHoldUntil(night);
  const d = new Date(until + 7 * 3600 * 1000);
  ok(d.getUTCHours() === 6 && d.getUTCMinutes() === 0 &&
     d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0,
    'holdUntil tepat 06.00.00.000 WIB');

  // Owner tiket teknisi lain tertutup, pool terbuka
  ok(matrix.roleCanSee('tech', 'ticket_new', { employeeId: 9 }, 7) === false,
    'tiket teknisi lain tidak terlihat');
  ok(matrix.roleCanSee('tech', 'ticket_new', {}, 7) === true,
    'tiket pool tanpa owner terlihat semua teknisi');
  ok(matrix.roleCanSee('tech', 'ticket_new', { technicianId: 7 }, 7) === true,
    'tiket milik sendiri terlihat');

  // ID integer saja
  ok(matrix.intId(12) === 12 && matrix.intId('12') === 12, 'intId sah');
  ok(matrix.intId(12.5) === null && matrix.intId('12.5') === null &&
     matrix.intId(0) === null && matrix.intId(-3) === null, 'intId pecahan/nol/negatif ditolak');
  const presented = matrix.presentForRole('tech',
    { type: 'ticket_new', title: 'T', body: 'B', payload: { ticketId: 2.5 } },
    7, Date.UTC(2026, 11, 24, 3, 0));
  ok(!JSON.stringify(presented.deepLink).includes('2.5') &&
     !presented.popup.collapseKey.includes('2.5'),
    'ID pecahan tidak masuk deep link/collapse');
}

// ── Fixture DB: Telegram outbox retry terbukti antre ────────────
{
  const Module = require('module');
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(':memory:');
  const db = {
    prepare(sql) {
      const st = raw.prepare(sql);
      return {
        get: (...a) => st.get(...a),
        all: (...a) => st.all(...a),
        run: (...a) => {
          const r = st.run(...a);
          return { changes: Number(r.changes),
            lastInsertRowid: Number(r.lastInsertRowid) };
        }
      };
    },
    exec: sql => raw.exec(sql),
    transaction: fn => (...a) => {
      raw.exec('BEGIN');
      try { const r = fn(...a); raw.exec('COMMIT'); return r; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
    pragma: () => {}
  };
  let tgOk = false;
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    if (req.endsWith('config/database')) return db;
    if (req.endsWith('config/settingsManager'))
      return { getSetting: () => null, getSettingsWithCache: () => ({}) };
    if (req.endsWith('config/logger'))
      return { logger: { info() {}, warn() {}, error() {} } };
    if (req.endsWith('utils/telegramGuard'))
      return { enqueueNow: () => tgOk ? { queued: true } : { queued: false },
        enqueue: () => ({ queued: false }), start() {} };
    if (req.includes('techWaNotifyService'))
      return new Proxy({}, { get: () => () => ({}) });
    if (req.includes('techGeofenceService') ||
        req.includes('techBatteryService') || req.includes('techGps'))
      return new Proxy({}, { get: () => () => null });
    return orig.call(this, req, ...rest);
  };
  try {
    delete require.cache[require.resolve('../services/adminNotifyService')];
    const svc = require('../services/adminNotifyService');
    svc.notify({ type: 'test_audit14', title: 'Judul', body: 'Isi',
      dedupeKey: 'audit14-k1' });
    const pending = raw.prepare(
      'SELECT COUNT(*) c FROM admin_notify_telegram_outbox').get().c;
    ok(Number(pending) === 1, 'Telegram gagal antre: outbox dipertahankan');
    tgOk = true;
    svc._internals.flushTelegramOutbox('admin-notify:audit14-k1', Date.now() + 9999999);
    const after = raw.prepare(
      'SELECT COUNT(*) c FROM admin_notify_telegram_outbox').get().c;
    ok(Number(after) === 0, 'Telegram retry terbukti antre: outbox dihapus');
  } finally {
    Module._load = orig;
  }
}

// ── Statis server ───────────────────────────────────────────────
has('services/adminNotifyService.js', 'admin_notify_telegram_outbox',
  'outbox Telegram persisten');
has('services/adminNotifyService.js', 'flushTelegramOutbox', 'retry outbox');
has('services/adminNotifyService.js', 'enqueueNow', 'antrean persisten terbukti');
has('services/techMonitoringService.js', 'tech_monitor_state',
  'baseline monitoring persisten');
has('services/techMonitoringService.js', 'snapshotAgeMs', 'umur snapshot OLT/cache');
has('services/techMonitoringService.js', 'skipped', 'skipOlt terpisah label');
has('services/apVoucherService.js', 'ap_voucher_dispatch_outbox',
  'outbox dispatch AP');
has('services/apVoucherService.js', 'ambiguousSecret',
  'secret AP duplikat kapital ambigu');
has('services/apVoucherService.js', 'secretKeyHash', 'kunci secret buram');
has('utils/notificationMatrix.js', 'function intId', 'ID integer matriks');

// ── Statis Android: cursor/held/dedupe/klaim ────────────────────
for (const f of ['service/AdminNotifyPoller.kt', 'service/TechMonitorPoller.kt']) {
  has(KT + f, 'morningSummaryClaimKey', f + ' ringkasan pagi');
  has(KT + f, '":tray"', f + ' klaim tray pisah');
  has(KT + f, '":voice"', f + ' klaim suara pisah');
  has(KT + f, 'playRingtoneFallback', f + ' TTS gagal fallback ringtone');
  has(KT + f, 'claimAllPersistentDedupe', f + ' dedupe popup persisten kanonis semua kunci');
  has(KT + f, 'backupCorruptQueue', f + ' held/dedupe korup backup');
  has(KT + f, 'held_trimmed_count', f + ' trimmed bukan shown');
}
has(KT + 'service/AdminNotifyPoller.kt', 'pending_event_tx_ids',
  'saldo seller penanda ID transaksi sebelum popup');
has(KT + 'service/AdminNotifyPoller.kt', 'lastTransactionId',
  'dedupe saldo ID transaksi bukan nominal');
has(KT + 'service/AdminNotifyPoller.kt', 'employeeId',
  'owner kolektor employeeId fail-closed');
has(KT + 'service/NotificationPolicy.kt', 'hasPersistentDedupe',
  'dedupe persisten bersama');
has(KT + 'service/NotificationPolicy.kt', 'now + 5 * 60 * 1000L',
  'timestamp klaim masa depan dibatasi');
has(KT + 'service/NotificationPolicy.kt', 'fun playRingtoneFallback',
  'fallback ringtone satu jalur');
has(KT + 'service/NotificationPolicy.kt', 'alertId = "notif:$requestCode"',
  'kritis bawa alertId+type');

// ── Speaker/soundbox/payment ────────────────────────────────────
has(KT + 'service/SoundboxSpeakerHelper.kt', 'AtomicInteger',
  'stop generation token atomik');
has(KT + 'service/SoundboxSpeakerHelper.kt', 'AtomicReference<SpeechRequest?>',
  'activeRequest atomik');
has(KT + 'service/SoundboxSpeakerHelper.kt', 'soundbox_g',
  'utterance ID unik per generasi');
has(KT + 'service/SoundboxSpeakerHelper.kt', '"text"',
  'TTS POST body JSON text');
has(KT + 'service/SoundboxPoller.kt', 'eventKey = "soundbox:"',
  'cursor soundbox sesudah antrean terbukti per event');
has(KT + 'service/SoundboxPoller.kt', 'group_state',
  'grup darurat bertahap persisten');
has(KT + 'service/SoundboxPoller.kt', 'safeSpeechField',
  'speech tiket aman terbatas');
has(KT + 'service/SoundboxPoller.kt', 'retries > 5',
  'superseded batas retry');
has(KT + 'service/PaymentNotificationListenerService.kt', 'processingScopes',
  'payment processing per scope');
has(KT + 'service/PaymentNotificationListenerService.kt', 'overflow_review',
  'overflow daftar tinjau idempoten');
has(KT + 'service/PaymentNotificationListenerService.kt', 'retryFailedManually',
  'retry manual gagal permanen');
has(KT + 'service/PaymentNotificationListenerService.kt', 'EXTRA_TEXT_LINES',
  'keyword baca text lines');
has(KT + 'service/PaymentNotificationListenerService.kt', 'EXTRA_MESSAGES',
  'keyword baca messages');
has(KT + 'service/PaymentNotificationListenerService.kt', 'payment-voice:',
  'suara payment klaim bersama');

// ── FGS/worker/widget/GPS/critical/reminder ─────────────────────
has(KT + 'service/NotificationForegroundService.kt', 'queueSyncRunning',
  'FGS sync thread tunggal');
has(KT + 'service/NotificationForegroundService.kt', 'instanceGeneration',
  'FGS generation guard');
has(KT + 'service/NotificationSyncWorker.kt', 'Tanpa syarat jaringan',
  'worker held offline');
has(KT + 'widget/TechMonitorWidgetProvider.kt', 'Data basi',
  'widget cache basi berlabel');
has(KT + 'widget/TechMonitorWidgetProvider.kt', 'scopeStillSame',
  'widget snapshot scope');
has(KT + 'service/TechLocationService.kt', 'serviceScope',
  'GPS scope reset');
has(KT + 'service/TechLocationService.kt', 'pointAgeMs',
  'heartbeat umur titik eksplisit');
has(KT + 'service/TechLocationService.kt', 'validPoint',
  'GPS titik sah saja');
has(KT + 'ui/tech/CriticalAlertActivity.kt', 'EXTRA_ALERT_ID',
  'critical spoken per ID');
has(KT + 'ui/tech/CriticalAlertActivity.kt', 'open_route',
  'critical deep link jenis');
has(KT + 'ui/tech/CriticalAlertActivity.kt', 'ScrollView',
  'critical pesan panjang scroll');
has(KT + 'ui/tech/TechReminderReceiver.kt', 'alarmScope',
  'reminder scope alarm');
has(KT + 'ui/tech/TechReminderReceiver.kt', 'inQuietHours()',
  'reminder jam tenang WIB');

console.log('\n' + n + ' pemeriksaan audit putaran 14 notifikasi/monitoring lulus.');
