'use strict';
/* Audit putaran 27 TEKNISI/APK (5 temuan).
   Fungsional: soundboxService filter peran kasir/admin,
   latestId, pagination afterId, baseline turun sesudah
   restore (simulasi cursor), namespace ID antarjenis tidak
   tabrakan (konstanta dibaca dari Kotlin).
   Statis: endpoint token soundbox + cadangan cookie +
   peringatan auth + anti-banjir backlog/basi, namespace
   semua notify/PendingIntent/FGS/deep-link, logout
   cancelAll+widget kosong satu pintu, cursor tiket turun
   + penanda baseline persisten, body service readBounded.
   Tanpa build/upload/live. Kotlin statis, BUKAN HP asli. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
const KT = 'android-app/app/src/main/java/net/gobes/billing/';
const SVC = KT + 'service/';

// ── DB sementara + stub sebelum service dimuat ───────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit27-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => {
  const d = new Date(Date.now() + 7 * 3600000);
  const pad = x => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
});
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj
  };
}
stub('config/database.js', db);
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });

try {
  // ── #1 fungsional soundboxService ──────────────────────────
  const svc = require('../services/soundboxService');
  const idPay = svc.queueSoundboxEvent({ type: 'payment',
    speechText: 'Pembayaran diterima.', amount: 100000 });
  const idSec = svc.queueSoundboxEvent({ type: 'security_alert',
    speechText: 'Peringatan keamanan.' });
  const idBrief = svc.queueSoundboxEvent({ type: 'briefing',
    speechText: 'Briefing omzet.' });
  ok(idPay > 0 && idSec > idPay && idBrief > idSec,
    '#1 event soundbox terantre berurutan');
  const adminEvents = svc.getLatestEvents(0, 15, 'admin');
  ok(adminEvents.length === 3 &&
     adminEvents.some(e => e.type === 'security_alert'),
    '#1 admin melihat semua event termasuk security_alert');
  const cashierEvents = svc.getLatestEvents(0, 15, 'cashier');
  ok(cashierEvents.length === 1 && cashierEvents[0].type === 'payment',
    '#1 kasir tersaring: security_alert/briefing tidak bocor');
  ok(svc.getLatestEventId('admin') === idBrief &&
     svc.getLatestEventId('cashier') === idPay,
    '#1 latestId per peran eksplisit untuk baseline client');
  const page = svc.getLatestEvents(idPay, 15, 'admin');
  ok(page.length === 2 && page[0].id === idSec,
    '#1 pagination afterId ASC sesudah cursor');
  ok(svc.getLatestEvents('jahat', 15, 'admin').length === 3,
    '#1 afterId tidak sah dinetralkan, bukan error/SQL liar');

  // Simulasi baseline turun (DB restore): cursor lama > latest.
  // Restore DB lama/baru: tabel kosong + sequence mulai lagi.
  db.exec("DELETE FROM soundbox_events; " +
    "DELETE FROM sqlite_sequence WHERE name='soundbox_events'");
  const idNew = svc.queueSoundboxEvent({ type: 'payment',
    speechText: 'Pembayaran sesudah restore.' });
  const latestAfterRestore = svc.getLatestEventId('admin');
  ok(latestAfterRestore === idNew && idBrief > latestAfterRestore,
    '#4 latest sesudah restore lebih kecil dari cursor lama (kasus macet lama)');
  ok(svc.getLatestEvents(latestAfterRestore, 15, 'admin').length === 0 &&
     svc.getLatestEvents(0, 15, 'admin').length === 1,
    '#4 baseline turun ke latest: event lama tidak dibunyikan, berikutnya jalan');

  // ── #1 endpoint token statis ───────────────────────────────
  const api = read('routes/customerAPI.js');
  ok(api.includes("router.get('/app/admin/soundbox/poll', requireAdminApiAuth,"),
    '#1 endpoint soundbox token API admin/kasir (bukan cookie sesi web)');
  ok(api.includes("const role = req.admin?.role === 'cashier' ? 'cashier' : 'admin';") &&
     api.includes('getLatestEvents(afterId, 15, role)') &&
     api.includes('getLatestEventId(role)'),
    '#1 endpoint token memakai filter peran + latestId yang sama');
  ok(api.includes('if (latestId === null)') &&
     api.includes("message: 'Event soundbox belum terbaca dari server.'"),
    '#1 latestId gagal baca = 500 jujur, bukan baseline karangan');

  const soundbox = read(SVC + 'SoundboxPoller.kt');
  ok(soundbox.includes('"$base/api/customer/app/admin/soundbox/poll?afterId=$afterId"') &&
     soundbox.includes('.addHeader("Authorization", "Bearer $token")'),
    '#1 APK polling soundbox utama lewat token API');
  ok(soundbox.indexOf('soundbox/poll?afterId') <
     soundbox.indexOf('"$base/admin/api/soundbox/poll?afterId=$afterId"') &&
     soundbox.includes('resp.code == 404 ||') &&
     soundbox.includes('retryWithNext = true'),
    '#1 cookie web hanya cadangan sesudah token 404/auth gagal');
  ok(!soundbox.includes('if (cookie.isBlank()) return false'),
    '#1 cookie kosong tidak lagi mematikan soundbox diam-diam');
  ok(soundbox.includes('warnSoundboxAuth(appContext, scopeSnapshot, 0)') &&
     soundbox.includes('warnSoundboxAuth(appContext, scopeSnapshot, resp.code)') &&
     soundbox.includes('claimTrayOnce(context, key, scope)') &&
     soundbox.includes('Speaker soundbox belum terhubung') &&
     soundbox.includes('login ulang sebagai Admin'),
    '#1 auth mati = peringatan jujur tray+riwayat sekali sehari');
  ok(soundbox.includes('clearSoundboxAuthWarning(appContext, scopeSnapshot)') &&
     soundbox.includes('releaseTrayClaim(context, key, scope)'),
    '#1 sukses berikutnya melepas klaim peringatan (episode baru boleh bunyi)');
  ok(soundbox.includes('val hugeBacklog = initialized && backlog > 45') &&
     soundbox.includes('isStaleEvent(it.createdAt)') &&
     soundbox.includes('2 * 60 * 60 * 1000L') &&
     soundbox.includes('"soundbox-backlog:$afterId-$latestId"') &&
     soundbox.includes('"soundbox-stale:"'),
    '#1 backlog >45 / event basi >2 jam diringkas satu suara, bukan banjir');
  ok(soundbox.includes('if (!it.critical &&') &&
     soundbox.includes('(!initialized || hugeBacklog)'),
    '#1 kritis tetap satu-satu; cursor backlog melompat sesudah ringkasan');

  // ── #2 namespace ID/PendingIntent ──────────────────────────
  const policy = read(SVC + 'NotificationPolicy.kt');
  const ns = {};
  for (const m of policy.matchAll(/const val (NS_[A-Z_]+) = (\d+)/g)) {
    ns[m[1]] = Number(m[2]);
  }
  const nsValues = Object.values(ns);
  ok(Object.keys(ns).length >= 17 &&
     new Set(nsValues).size === nsValues.length &&
     nsValues.every(v => v >= 1 && v <= 127),
    '#2 semua namespace notifikasi unik 1..127 (' +
    Object.keys(ns).length + ' jenis)');
  // Rumus sama Kotlin: (ns shl 24) or (eventId and 0xFFFFFF).
  const nid = (namespace, eventId) =>
    ((namespace & 0x7F) << 24) | (eventId & 0xFFFFFF);
  let disjoint = true;
  const ranges = nsValues.map(v => [nid(v, 0), nid(v, 0xFFFFFF)]);
  for (let i = 0; i < ranges.length; i++) {
    for (let j = i + 1; j < ranges.length; j++) {
      if (ranges[i][0] <= ranges[j][1] && ranges[j][0] <= ranges[i][1]) {
        disjoint = false;
      }
    }
  }
  ok(disjoint && nid(ns.NS_ADMIN_EVENT, 30001) !==
       nid(ns.NS_TECH_MONITOR_EVENT, 1) &&
     nid(ns.NS_ADMIN_EVENT, 0x1FFFFFF) >>> 24 === ns.NS_ADMIN_EVENT,
    '#2 rentang ID antarjenis tidak tumpang tindih, event raksasa tetap di namespace');
  ok(policy.includes('fun notificationId(namespace: Int, eventId: Long): Int') &&
     policy.includes('((namespace and 0x7F) shl 24) or (eventId and 0xFFFFFFL).toInt()') &&
     policy.includes('fun notifIntentData(namespace: Int, key: String): Uri') &&
     policy.includes('"gobesnet://notif/" + namespace + "/" + Uri.encode(key)'),
    '#2 rumus namespace + data URI unik PendingIntent terpusat');

  // Sapu semua Kotlin: tidak ada ID tray/requestCode literal.
  const ktFiles = [];
  (function walk(d) {
    for (const e of fs.readdirSync(path.join(root, d),
        { withFileTypes: true })) {
      const rel = d + '/' + e.name;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.kt')) ktFiles.push(rel);
    }
  })(KT.replace(/\/$/, ''));
  const literalOffenders = [];
  for (const f of ktFiles) {
    const src = read(f);
    if (/\.notify\(\s*\d/.test(src) ||
        /PendingIntent\.get(Activity|Broadcast)\([^)]*?,\s*\d{3,}\s*,/s.test(src) ||
        /startForeground\(\s*\d/.test(src)) {
      literalOffenders.push(f);
    }
    for (const oldBase of ['929001', '949001', '960001', '930001',
        '930101', 'notificationId(950000', 'notificationId(940000',
        'notificationId(920000', 'notificationId(910000',
        '950000 + (collapseKey', '7000 + ((scope']) {
      if (src.includes(oldBase)) literalOffenders.push(f + ':' + oldBase);
    }
  }
  ok(literalOffenders.length === 0,
    '#2 sapu APK: tidak ada ID notifikasi/PendingIntent literal/rentang lama' +
    (literalOffenders.length ? ' — ' + literalOffenders.join(' | ') : ''));

  const adminPoller = read(SVC + 'AdminNotifyPoller.kt');
  ok(adminPoller.includes('NS_ADMIN_SUMMARY') &&
     adminPoller.includes('NS_AGENT_BALANCE') &&
     adminPoller.includes('NS_ADMIN_COLLAPSE') &&
     adminPoller.includes('NS_ADMIN_EVENT') &&
     (adminPoller.match(/notifIntentData\(/g) || []).length >= 3 &&
     adminPoller.includes('accountScope + ":" + eventId + ":" + deepLinkRoute'),
    '#2 AdminNotify ringkasan/saldo/collapse/event+deep-link ber-namespace+data unik');
  const techPoller = read(SVC + 'TechMonitorPoller.kt');
  ok(techPoller.includes('NS_TECH_MONITOR_SUMMARY') &&
     techPoller.includes('NS_TECH_MONITOR_EVENT') &&
     (techPoller.match(/notifIntentData\(/g) || []).length >= 2,
    '#2 TechMonitor ringkasan/event ber-namespace+data unik');
  ok(read(SVC + 'NotificationForegroundService.kt').includes('NS_FGS') &&
     read(SVC + 'NotificationBootReceiver.kt').includes('NS_BOOT_GPS') &&
     policy.includes('notificationId(NS_TEST_CRITICAL, 1)'),
    '#2 FGS/boot/tes kritis ber-namespace');
  const techLoc = read(SVC + 'TechLocationService.kt');
  ok(['NS_GPS_FGS', 'NS_GEOFENCE', 'NS_GPS_MANDATORY', 'NS_BATTERY',
      'NS_GPS_FGS_FAIL'].every(k => techLoc.includes(k)) &&
     (techLoc.match(/notifIntentData\(/g) || []).length >= 4,
    '#2 GPS/geofence/baterai/gagal-FGS ber-namespace+data unik');
  ok(read(KT + 'widget/TechMonitorWidgetProvider.kt').includes('NS_WIDGET') &&
     read(KT + 'ui/tech/TechOpsSupport.kt').includes('NS_REMINDER') &&
     read(KT + 'ui/tech/TechOpsSupport.kt').includes('reminderIntent(scope, ticketId)') &&
     read(KT + 'ui/tech/TechReminderReceiver.kt').includes('NS_REMINDER'),
    '#2 widget+pengingat alarm/tray ber-namespace+data per tiket');

  // ── #3 logout cancel tray + widget ─────────────────────────
  const session = read(KT + 'data/pref/SessionManager.kt');
  const logoutBody = session.slice(session.indexOf('fun logout(): Boolean'),
    session.indexOf('// ─── AUTO-PAYMENT GATEWAY'));
  ok(logoutBody.includes('TechLocationService.stop(appContext)') &&
     logoutBody.includes('NotificationForegroundService.stop(appContext)') &&
     logoutBody.indexOf('TechLocationService.stop') <
       logoutBody.indexOf('clearAccountKeys(editor)'),
    '#3 logout satu pintu menghentikan GPS+FGS sebelum token dibersihkan');
  ok(logoutBody.includes('as android.app.NotificationManager).cancelAll()') &&
     logoutBody.includes('TechMonitorWidgetProvider') &&
     logoutBody.includes('.refreshAll(appContext)') &&
     logoutBody.indexOf('cancelAll()') >
       logoutBody.indexOf('editor.commit()'),
    '#3 logout cancelAll tray + refresh widget kosong sesudah sesi bersih');
  const clearPrev = session.slice(session.indexOf('fun clearPreviousAccount()'),
    session.indexOf('private fun clearExternalLastIds'));
  ok(clearPrev.includes('cancelAll()') && clearPrev.includes('refreshAll(appContext)'),
    '#3 ganti akun tanpa logout juga cancel tray + widget kosong');
  ok(read(KT + 'widget/TechMonitorWidgetProvider.kt')
      .includes('updatedText = "Masuk teknisi dulu"'),
    '#3 widget sesudah logout tampil kosong/login dulu, bukan angka akun lama');

  // ── #4 cursor tiket turun + baseline persisten ─────────────
  ok(soundbox.includes('val storedCursor = session.getTicketLastSeenId(scope)') &&
     soundbox.includes('if (storedCursor > latest)') &&
     soundbox.includes('session.saveTicketLastSeenId(latest, scope)') &&
     soundbox.includes('Baseline turun cursor tiket gagal'),
    '#4 cursor tiket > latest server baseline turun aman (DB restore)');
  ok(soundbox.includes('ticketInitialized = session.hasTicketBaseline(scope)') &&
     soundbox.includes('initialized = session.hasSoundboxBaseline(scopeSnapshot)') &&
     !soundbox.includes('getTicketLastSeenId(scope) > 0') &&
     !soundbox.includes('getSoundboxLastSeenId(scopeSnapshot) > 0'),
    '#4 baseline dari penanda persisten, bukan cursor > 0');
  ok(session.includes('fun hasTicketBaseline') &&
     session.includes('"key_ticket_baseline_" + scope') &&
     session.includes('fun hasSoundboxBaseline') &&
     session.includes('"_baseline_" + scope'),
    '#4 penanda baseline tiket+soundbox persisten per akun');
  ok(soundbox.includes('if (!session.saveTicketLastSeenId(latest, scope)) return') &&
     soundbox.includes('(cursorTarget > afterId || !initialized)'),
    '#4 baseline latest 0 tetap tertulis: event/tiket baru pertama tidak tertelan');

  // ── #5 body terbatas service ───────────────────────────────
  const svcFiles = fs.readdirSync(path.join(root, SVC))
    .filter(f => f.endsWith('.kt'));
  const bodyOffenders = svcFiles.filter(f =>
    /\.string\(\)/.test(read(SVC + f)));
  ok(bodyOffenders.length === 0,
    '#5 sapu service/: tidak ada body.string() tanpa batas' +
    (bodyOffenders.length ? ' — ' + bodyOffenders.join(',') : ''));
  ok((soundbox.match(/readBounded\(/g) || []).length >= 2 &&
     soundbox.includes('resp.body?.byteStream(), 262_144') &&
     soundbox.includes('resp.body?.byteStream(), 1_048_576'),
    '#5 SoundboxPoller poll+tiket readBounded');
  ok((techLoc.match(/readBounded\(/g) || []).length >= 2 &&
     !techLoc.includes('contentLength() > 64 * 1024') &&
     !techLoc.includes('.take(64 * 1024)'),
    '#5 TechLocationService absensi+kirim titik readBounded (chunked aman)');

  console.log(`\nSEMUA LULUS audit27 teknisi (${n} pemeriksaan). ` +
    'Kotlin statis, belum HP asli.');
} catch (e) {
  console.error('GAGAL audit27:', e && e.stack || e);
  process.exit(1);
} finally {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}
