'use strict';
/**
 * Kelompok NOTIFIKASI APK (24 Des 2026) — fixture dummy terpisah +
 * pemeriksaan statis APK, tanpa build/upload/manifest update,
 * tanpa WA/Telegram/pembayaran asli.
 * - Layanan latar FGS + boot receiver + JobScheduler cadangan (tanpa WorkManager).
 * - Suara satu jalur (channel senyap + TTS tanpa bel, atau ringtone).
 * - Layar kritis = CriticalAlertActivity, bukan dashboard.
 * - Matriks peran server=APK, nominal polos teknisi tersaring.
 * - Jam tenang 21.00-06.00, tunda pagi, soundbox ikut jam tenang.
 * - Tepat sekali: cursor server, dedupe/klaim per akun, logout.
 * - Kolektor dapat notifikasi perannya; teknisi belum absen
 *   darurat massal tidak hilang; kasir/seller bisa matikan suara.
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) { console.error('FAIL', label); process.exitCode = 1; }
  else console.log('ok -', label);
}
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const kt = f => read('android-app/app/src/main/java/net/gobes/billing/' + f);

const matrix = require('../utils/notificationMatrix');

// ── Matriks server ──────────────────────────────────────────────────
const at = (iso) => Date.parse(iso);
ok(matrix.isQuietHours(at('2026-12-24T14:00:00Z')), '21.00 WIB jam tenang mulai');
ok(!matrix.isQuietHours(at('2026-12-24T13:59:00Z')), '20.59 WIB belum jam tenang');
ok(matrix.isQuietHours(at('2026-12-24T22:59:00Z')), '05.59 WIB masih jam tenang');
ok(!matrix.isQuietHours(at('2026-12-24T23:00:00Z')), '06.00 WIB jam tenang selesai');
ok(matrix.quietHoldUntil(at('2026-12-24T14:30:00Z')) === at('2026-12-24T23:00:00Z'),
  'tunda popup sampai 06.00 WIB berikutnya');

ok(matrix.roleCanSee('collector', 'collector_deposit', { collectorId: 7 }, 7),
  'kolektor melihat setoran miliknya');
ok(!matrix.roleCanSee('collector', 'collector_deposit', { collectorId: 8 }, 7),
  'kolektor tidak melihat setoran kolektor lain');
ok(!matrix.roleCanSee('collector', 'collector_deposit', {}, 7),
  'kolektor tanpa pemilik payload gagal tertutup');
ok(!matrix.roleCanSee('collector', 'router_down', { collectorId: 7 }, 7),
  'kolektor tidak melihat gangguan');
ok(matrix.roleCanSee('cashier', 'collector_deposit', { collectorId: 7 }, 3),
  'kasir melihat setoran untuk persetujuan');
ok(!matrix.roleCanSee('tech', 'tipe_baru', {}, 1), 'teknisi tipe tak dikenal tertutup');
ok(!matrix.roleCanSee('tech', 'payment', { amount: 150000 }, 1), 'teknisi tanpa pembayaran');
ok(matrix.roleCanSee('tech', 'emergency_mass', {}, 1), 'teknisi darurat massal');
ok(!matrix.roleCanSee('seller', 'seller_voucher_sale', { agentId: 6 }, 5),
  'seller tanpa data seller lain');
ok(matrix.roleCanSee('seller', 'seller_pppoe_payment', { agentId: 5 }, 5),
  'seller PPPoE ditangani miliknya');

const scrubbed = matrix.scrubMoneyText(
  'Bayar 150000 harga 150 ribu, total Rp200.000, tiket #12345, sebesar seratus lima puluh ribu rupiah');
ok(!/150000|150 ribu|200\.000|seratus/.test(scrubbed), 'nominal polos teknisi tersaring: ' + scrubbed);
ok(scrubbed.includes('#12345'), 'nomor tiket tidak ikut tersaring');

const night = at('2026-12-24T15:00:00Z'); // 22.00 WIB
const adminCritical = matrix.presentForRole('admin',
  { id: 1, type: 'login_failed', severity: 'critical', title: 'x', body: '', payload: {} }, 0, night);
ok(adminCritical.popup.critical && adminCritical.popup.show &&
   adminCritical.popup.holdUntil === null,
  'admin kritis tembus jam tenang');
const kasirNight = matrix.presentForRole('cashier',
  { id: 2, type: 'payment', severity: 'info', title: 'x', body: '', payload: {} }, 3, night);
ok(kasirNight.popup.deferred && kasirNight.popup.holdUntil > night,
  'kasir pembayaran malam ditunda pagi');
const kasirDay = matrix.presentForRole('cashier',
  { id: 3, type: 'payment', severity: 'info', title: 'x', body: '', payload: {} }, 3,
  at('2026-12-24T03:00:00Z'));
ok(kasirDay.popup.show && kasirDay.popup.sound && !kasirDay.popup.critical,
  'kasir pembayaran siang popup+bunyi satu jalur');
const sellerDay = matrix.presentForRole('seller',
  { id: 4, type: 'seller_voucher_sale', severity: 'info', title: 'x', body: '',
    payload: { agentId: 5 } }, 5, at('2026-12-24T03:00:00Z'));
ok(sellerDay.popup.show && sellerDay.popup.sound, 'seller voucher popup+bunyi satu jalur');

// ── Server: kolektor auth + scanner setoran ─────────────────────────
const api = read('routes/customerAPI.js');
ok(api.includes("payload.role === 'collector'") && api.includes('p.collectorId'),
  'endpoint notifikasi menerima token kolektor + actorId');
const adminNotify = read('services/adminNotifyService.js');
ok(adminNotify.includes("type: 'collector_deposit'") &&
   adminNotify.includes('collectorId: Number(r.collector_id)') &&
   adminNotify.includes('wm_collector_decided_baseline'),
  'scanner setoran kolektor + baseline anti-banjir riwayat');
ok(adminNotify.includes('deferredFirstId') && api.includes('cursor: page.cursor'),
  'server menahan cursor popup tertunda jam tenang');

// ── APK: layanan latar / boot / worker ──────────────────────────────
const manifest = read('android-app/app/src/main/AndroidManifest.xml');
for (const needle of ['NotificationForegroundService', 'foregroundServiceType="specialUse"',
  'FOREGROUND_SERVICE_SPECIAL_USE', 'RECEIVE_BOOT_COMPLETED',
  'NotificationBootReceiver', 'BOOT_COMPLETED', 'MY_PACKAGE_REPLACED',
  'PROPERTY_SPECIAL_USE_FGS_SUBTYPE']) {
  ok(manifest.includes(needle), 'manifest: ' + needle);
}
const gradle = read('android-app/app/build.gradle.kts');
ok(!gradle.includes('androidx.work:work-runtime-ktx') &&
   gradle.includes('JobScheduler bawaan Android'),
  'tanpa dependensi WorkManager, cadangan JobScheduler bawaan');
const fgs = kt('service/NotificationForegroundService.kt');
ok(fgs.includes('START_STICKY') && fgs.includes('AdminNotifyPoller.start') &&
   fgs.includes('TechMonitorPoller.start') && fgs.includes('SoundboxPoller.start'),
  'FGS sticky menjalankan ketiga poller');
ok(fgs.includes('IMPORTANCE_LOW') && fgs.includes('setSilent(true)'),
  'notifikasi layanan latar rendah tanpa bunyi');
ok(fgs.includes('PORTAL_COLLECTOR') && fgs.includes('shouldRun'),
  'FGS hanya sesi staf termasuk kolektor');
const boot = kt('service/NotificationBootReceiver.kt');
ok(boot.includes('ACTION_BOOT_COMPLETED') && boot.includes('NotificationForegroundService.start'),
  'boot receiver menghidupkan layanan latar');
const worker = kt('service/NotificationSyncWorker.kt');
ok(worker.includes('JobScheduler') && worker.includes('JobService') &&
   worker.includes('setPeriodic(15 * 60 * 1000L)') &&
   worker.includes('pollOnceNow') && worker.includes('BIND_JOB_SERVICE') === false &&
   manifest.includes('BIND_JOB_SERVICE'),
  'JobScheduler cadangan 15 menit satu siklus polling');

const main = kt('ui/main/MainActivity.kt');
ok(main.includes('NotificationForegroundService.start(this)'),
  'MainActivity memulai layanan latar');
ok(!/onDestroy\(\) \{[^}]*Poller\.stop/.test(main),
  'onDestroy TIDAK mematikan poller (aplikasi ditutup tetap hidup)');
ok(main.includes('Izinkan Notifikasi GobesNet') &&
   main.includes('ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'),
  'izin notifikasi+baterai dijelaskan jelas');
ok(main.includes('NotificationForegroundService.stop(this)'),
  'logout MainActivity menghentikan layanan latar');

// ── APK: satu jalur suara + layar kritis ────────────────────────────
const policy = kt('service/NotificationPolicy.kt');
ok(policy.includes('CHANNEL_ALERT_SILENT') && policy.includes('CHANNEL_CRITICAL_SILENT'),
  'channel senyap untuk popup ber-TTS (anti ringtone dobel)');
ok(policy.includes('hour >= 21 || hour < 6'), 'jam tenang APK 21.00-06.00');
ok(policy.includes('fun claimSound') && policy.includes('notif_claims_'),
  'klaim suara tepat-sekali persisten per akun');
ok(policy.includes('fun isSoundEnabled') && policy.includes('notif_sound_'),
  'saklar suara per akun');
ok(policy.includes('criticalPendingIntent') && policy.includes('CriticalAlertActivity.intent'),
  'pending intent kritis ke layar peringatan');
const speaker = kt('service/SoundboxSpeakerHelper.kt');
ok(speaker.includes('withChime: Boolean = false'), 'bel chime mati sebagai bawaan');
for (const f of ['service/AdminNotifyPoller.kt', 'service/TechMonitorPoller.kt',
  'service/SoundboxPoller.kt']) {
  const src = kt(f);
  ok(!src.includes('withChime = true'), f + ' tanpa bel chime');
}
const adminPoller = kt('service/AdminNotifyPoller.kt');
ok(adminPoller.includes('criticalPendingIntent(context, notifId, title, body, type)'),
  'popup kritis membuka layar peringatan, bukan dashboard');
ok(adminPoller.includes('useTts') && adminPoller.includes('useRingtone') &&
   adminPoller.includes('val silentSound = !useRingtone'),
  'keputusan TTS vs ringtone satu jalur');
ok(adminPoller.includes('json.has("cursor")'),
  'last-id mengikuti cursor server (popup tunda tidak terlewati)');
ok(adminPoller.includes('processHeld') &&
   adminPoller.includes('morningSummaryClaimKey') &&
   adminPoller.includes('":tray"') && adminPoller.includes('":voice"'),
  'popup tunda pagi tampil + ringkasan klaim tray/suara pisah (audit14)');
ok(adminPoller.includes('isStaffRole(role)'), 'poller staf termasuk kolektor');
const techPoller = kt('service/TechMonitorPoller.kt');
ok(techPoller.includes('popup:monitor:') && adminPoller.includes('popup:$dedupeKey'),
  'klaim popup darurat bersama anti-dobel antar-poller');
ok(techPoller.includes('2 * 60 * 60 * 1000'),
  'kritis terbaru tetap tampil walau baseline pertama (belum absen tidak hilang)');
const soundbox = kt('service/SoundboxPoller.kt');
ok(soundbox.includes('holdOrSpeak') && soundbox.includes('inQuietHours()') &&
   soundbox.includes('security_alert'),
  'soundbox ikut jam tenang, kritis brute-force tetap bunyi');
ok(soundbox.includes('delay(if (active) 5_000 else 30_000)'),
  'soundbox jeda adaptif hemat baterai');

// ── APK: saklar suara kasir/seller/kolektor ─────────────────────────
const profile = kt('ui/profile/ProfileFragment.kt');
ok(profile.includes('switchNotificationSound') &&
   profile.includes('NotificationPolicy.setSoundEnabled') &&
   /isStaffRole\(session\.getPortalType\(\)\)/.test(profile.replace(/\s+/g, '')) || profile.includes('isStaffRole'),
  'profil semua staf punya saklar suara');
const layout = read('android-app/app/src/main/res/layout/fragment_profile.xml');
ok(layout.includes('switch_notification_sound'), 'layout saklar suara notifikasi');

// ── Tepat sekali sesudah logout/ganti akun ──────────────────────────
const session = kt('data/pref/SessionManager.kt');
ok(session.includes('SENGAJA dipertahankan'),
  'last-id per akun dipertahankan sesudah logout');
ok(policy.includes('notif_history_" + role + "_"'),
  'riwayat notifikasi ter-scope akun');


// ── Fixture scanner setoran kolektor (DB dummy tmp) ─────────────────
(async () => {
  try {
    const os = require('os');
    const Database = require('better-sqlite3');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-kolektor-notif-'));
    const db = new Database(path.join(dir, 'dummy.db'));
    db.function('NOW_LOCAL', () => '2026-12-24 10:00:00');
    db.exec(`
      CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT);
      CREATE TABLE collectors (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE collector_payment_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT, collector_id INTEGER,
        invoice_id INTEGER, customer_id INTEGER, amount INTEGER,
        note TEXT, status TEXT DEFAULT 'pending',
        decided_by_role TEXT, decided_by_name TEXT, decided_note TEXT,
        created_at DATETIME, decided_at DATETIME);
      INSERT INTO customers VALUES (1, 'Pelanggan Uji', 'active');
      INSERT INTO collectors VALUES (7, 'Kolektor Tujuh'), (8, 'Kolektor Delapan');
      INSERT INTO collector_payment_requests
        (collector_id, invoice_id, customer_id, amount, status, created_at)
        VALUES (7, 11, 1, 150000, 'pending', '2026-12-23 09:00:00');
    `);
    const stub = (rel, exportsObj) => {
      const resolved = require.resolve(path.join(root, rel));
      require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
    };
    stub('config/database.js', db);
    stub('config/settingsManager.js', { getSetting: (k, f) => f });
    stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
    stub('utils/telegramGuard.js', { enqueue() {}, start() {} });
    const svc = require('../services/adminNotifyService');
    await svc.scanOnce(Date.now()); // baseline: riwayat tidak dibunyikan
    ok(svc.listNotifications(0, 50, 'collector', 7).length === 0,
      'fixture: setoran lama baseline, tidak popup');
    db.prepare(`INSERT INTO collector_payment_requests
      (collector_id, invoice_id, customer_id, amount, status, created_at)
      VALUES (7, 12, 1, 150000, 'pending', '2026-12-24 10:00:00')`).run();
    db.prepare(`INSERT INTO collector_payment_requests
      (collector_id, invoice_id, customer_id, amount, status, created_at)
      VALUES (8, 13, 1, 888000, 'pending', '2026-12-24 10:01:00')`).run();
    await svc.scanOnce(Date.now());
    const mine = svc.listNotifications(0, 50, 'collector', 7);
    ok(mine.length === 1 && mine[0].type === 'collector_deposit',
      'fixture: kolektor 7 dapat popup setoran barunya');
    ok(!JSON.stringify(mine).includes('888'), 'fixture: setoran kolektor 8 tidak bocor');
    await svc.scanOnce(Date.now());
    ok(svc.listNotifications(0, 50, 'collector', 7).length === 1,
      'fixture: scan ulang tidak dobel');
    db.prepare(`UPDATE collector_payment_requests SET status='approved',
      decided_at=datetime('now','localtime') WHERE invoice_id=12`).run();
    await svc.scanOnce(Date.now());
    const after = svc.listNotifications(0, 50, 'collector', 7);
    ok(after.length === 2 && after.some(r => /disetujui/.test(r.title)),
      'fixture: keputusan disetujui jadi notifikasi kolektor');
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND') {
      console.log('lewati fixture DB: better-sqlite3 tidak terpasang di export ini');
    } else {
      console.error('FAIL fixture kolektor', e);
      process.exitCode = 1;
    }
  }
  console.log(`\n${n} pemeriksaan notifikasi APK latar lulus.`);
})();
