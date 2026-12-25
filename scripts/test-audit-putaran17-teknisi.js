'use strict';
/* Audit putaran 17 TEKNISI (14 temuan).
   Fungsional server (sesi absen, antrean WA klaim/uncertain,
   waGuard uncertain + cek ulang pause, dedupe laporan harian)
   bila database lokal bisa dibuka; statis terarah Android.
   Tanpa build/upload/manifest. Bukti lokal/statis, BUKAN HP asli. */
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
const stamp = Date.now();

// ── Statis server #1/#2/#7/#8 ───────────────────────────────────
{
  has('services/attendanceService.js', 'function getActiveAttendance',
    '#1 definisi sesi aktif tunggal');
  has('services/attendanceService.js', 'function getAttendanceSessionState',
    '#1 state sesi tunggal');
  has('services/attendanceService.js', 'previousDaySession',
    '#1 sesi kemarin ditandai jujur');
  has('routes/customerAPI.js', 'techAttendanceSession(techId)',
    '#1 gerbang memakai sesi aktif');
  has('routes/customerAPI.js', 'techDailyReportForSession',
    '#1 checkout terima laporan tanggal check-in');
  has('routes/customerAPI.js', 'masih absen masuk sejak',
    '#1 check-in sesi kemarin pesan jujur');
  has('routes/customerAPI.js', 'previousDaySession: session.previousDaySession',
    '#1 status jujur sesi kemarin');
  lacks('routes/customerAPI.js',
    "AND date(check_in_time) = date(NOW_LOCAL())\n    ORDER BY id DESC LIMIT 1\n  `).get(techId) || null;\n}\nfunction requireTechCheckedIn",
    '#1 gerbang lama tanggal-hari-ini hilang');

  has('services/techWaNotifyService.js', "SET status='sending', claim_token=?",
    '#2 klaim atomik pending->sending');
  has('services/techWaNotifyService.js', 'claimed_until=datetime(NOW_LOCAL()',
    '#2 lease klaim');
  has('services/techWaNotifyService.js', 'function recoverStaleSending',
    '#2 sending basi dipulihkan');
  has('services/techWaNotifyService.js', "status='uncertain'",
    '#2 sending basi sensitif uncertain');
  order('services/techWaNotifyService.js',
    'if (processing) return { skipped: true };',
    'purgeStaleQueue();',
    '#2 purge sesudah cek processing');
  has('services/techWaNotifyService.js', 'isUncertainError(e) && isUncertainSensitive(row)',
    '#2 uncertain selesai/pembayaran tidak retry');

  has('utils/waGuard.js', 'const holdBeforeSend = holdReason(cat, dedupeKeyOpt);',
    '#7 cek ulang jam tenang/pause sebelum fn');
  order('utils/waGuard.js', 'const holdBeforeSend = holdReason(cat, dedupeKeyOpt);',
    'result = await sendWithTimeout(fn);',
    '#7 cek ulang tepat sebelum kirim');
  has('utils/waGuard.js', 'WA_SEND_UNCERTAIN', '#7 timeout uncertain');
  has('utils/waGuard.js', 'uncertainDedupe', '#7 retry uncertain ditahan');
  has('utils/waGuard.js', 'sendWithTimeout', '#7 batas waktu kirim guard');

  has('routes/customerAPI.js', 'Laporan harian hanya bisa dibuat untuk hari ini',
    '#8 backdate laporan baru ditolak');
  has('routes/customerAPI.js', 'DAILY_REPORT_REVISION_REQUIRED',
    '#8 edit wajib revisi eksplisit');
  has('services/techWaNotifyService.js',
    'const dedupeBase = `daily-report:${techId}:${report.report_date}`;',
    '#8 dedupe report+tanggal bukan isi');
  has('services/techWaNotifyService.js', 'historyOnly: true',
    '#8 revisi history saja');
  has(KT + 'ui/tech/TechOpsFragment.kt', '.put("revision",',
    '#8 APK kirim penanda revisi eksplisit');
}

// ── Statis Android #3/#4/#5/#6/#9/#10/#11/#12/#13/#14 ──────────
{
  const fgs = KT + 'service/NotificationForegroundService.kt';
  has(fgs, 'pollerLastSuccessAt', '#3 heartbeat per poller');
  has(fgs, 'fun stalePollers', '#3 poller basi terdeteksi');
  has(fgs, 'fun markPollerSuccess', '#3 sukses poll dicatat');
  lacks(fgs, 'touchHeartbeat()\n                heartbeatHandler.postDelayed',
    '#3 FGS tidak menyentuh heartbeat sendiri');
  for (const f of ['service/AdminNotifyPoller.kt',
      'service/TechMonitorPoller.kt', 'service/SoundboxPoller.kt',
      'service/SoundboxSpeakerHelper.kt']) {
    has(KT + f, 'SupervisorJob()', '#3 SupervisorJob ' + f);
  }
  has(KT + 'service/AdminNotifyPoller.kt', 'POLLER_ADMIN_NOTIFY',
    '#3 AdminNotify tandai sukses');
  has(KT + 'service/TechMonitorPoller.kt', 'POLLER_TECH_MONITOR',
    '#3 TechMonitor tandai sukses');
  has(KT + 'service/SoundboxPoller.kt', 'POLLER_SOUNDBOX',
    '#3 Soundbox tandai sukses');
  has(KT + 'service/NotificationSyncWorker.kt', 'stalePollers()',
    '#3 worker cek poller basi');
  has(KT + 'service/NotificationSyncWorker.kt', 'poll manual',
    '#3 worker poll manual basi');

  const att = KT + 'ui/tech/TechAttendanceFragment.kt';
  has(att, 'submitAppScope', '#4 submit scope aplikasi');
  has(att, 'submitInFlight', '#4 guard submit ganda statis');
  order(att, 'antre DURABLE dulu', 'val base64Photo',
    '#4 antre durable sebelum kirim langsung');
  has(att, 'accountScope = submitScope', '#4 enqueue scope snapshot');
  has(att, 'removeQueued(opId, submitScope)', '#4 hapus antrean scope snapshot');
  has(att, 'fetchStatusProof(expectedStatus, submitBase, submitToken)',
    '#4 proof base/token snapshot');
  has(att, 'finally {\n                // Reset sesudah proof/enqueue/penolakan selesai.',
    '#4 submitting reset di finally sesudah proof/enqueue');
  lacks(att, 'viewLifecycleOwner.lifecycleScope.launch {\n            // Audit 16 #10',
    '#4 submit tidak terikat viewLifecycle');
  has(att, 'waktu selfie = saat HASIL kamera diterima',
    '#10 waktu selfie hasil kamera');
  has(att, 'file.lastModified()', '#10 mtime berkas kamera');

  const ap = KT + 'service/AdminNotifyPoller.kt';
  has(ap, 'return queueHeld(context, role, ev, holdUntil, accountScope)',
    '#5 held terbukti cursor maju');
  has(ap, 'lewati\n                    // rewrite prefs', '#5 lewati rewrite tak berubah');
  has(ap, '":admin-notify"', '#6 ringkasan pagi sumber AdminNotify');
  has(KT + 'service/TechMonitorPoller.kt', '":tech-monitor"',
    '#6 ringkasan pagi sumber TechMonitor');

  const dl = KT + 'util/WebViewDownloads.kt';
  has(dl, '"__gobesBlob_" + generation', '#9 blob kunci unik generasi');
  has(dl, 'if(b.size>$MAX_BLOB_BYTES)', '#9 cek ukuran sebelum muat isi');
  has(dl, 'st.blob.slice($offset,$end)', '#9 baca blob per potong');
  lacks(dl, 'window.__gobesBlob=new Uint8Array(buf)',
    '#9 blob global muat penuh hilang');
  has(dl, 'fun decodePercentData', '#12 decoder persen manual');
  lacks(dl, 'URLDecoder.decode', '#12 URLDecoder (+ jadi spasi) hilang');
  has(dl, 'reserved = uniqueTarget(dir, filename)',
    '#13 reservasi nama atomik dipakai');
  has(dl, 'target.createNewFile()', '#13 createNewFile reservasi');

  const cindy = KT + 'ui/admin/AdminVoiceAssistantFragment.kt';
  has(cindy, 'fun speakCindyOnce', '#11 settle sekali Cindy');
  has(cindy, 'settled.compareAndSet(false, true)', '#11 AtomicBoolean settle');
  ok((read(cindy).match(/speakCindyOnce\(/g) || []).length >= 4,
    '#11 semua jalur Cindy lewat settle sekali');

  const ops = KT + 'ui/tech/TechOpsFragment.kt';
  has(ops, 'enqueueAppScope', '#14 enqueue scope aplikasi');
  has(ops, 'withContext(Dispatchers.IO) {\n                        storeSnapshot.enqueueSync',
    '#14 enqueueSync di IO');
  has(ops, 'swipe.isRefreshing = true', '#14 indikator enqueue');
  has(KT + 'ui/tech/TechOpsSupport.kt', 'accountScope: String? = null',
    '#4/#14 enqueue scope snapshot di Support');
}

// ── Fungsional waGuard #7 (tanpa DB) ────────────────────────────
async function waGuardFunctional() {
  const guard = require('../utils/waGuard');
  guard._state.lastSentAt = 0;
  let calls = 0;
  let err = null;
  try {
    await guard.run(
      { to: '081200001701', text: 'uji uncertain ' + stamp, category: 'payment' },
      async () => {
        calls++;
        const e = new Error('socket hang up');
        e.code = 'ECONNRESET';
        throw e;
      });
  } catch (e) { err = e; }
  ok(err && err.code === 'WA_SEND_UNCERTAIN' && err.uncertain === true,
    '#7 timeout/socket putus menjadi WA_SEND_UNCERTAIN');
  guard._state.lastSentAt = 0;
  const retry = await guard.run(
    { to: '081200001701', text: 'uji uncertain ' + stamp, category: 'payment' },
    async () => { calls++; return true; });
  ok(retry === false && calls === 1,
    '#7 retry identik sesudah uncertain ditahan, tidak dobel');
  ok(guard.status().uncertain >= 1, '#7 statistik uncertain tercatat');
}

// ── Fungsional DB #1/#2/#7/#8 (bila DB lokal terbuka) ──────────
async function dbFunctional() {
  let db;
  try {
    db = require('../config/database');
  } catch (e) {
    console.log('skip - DB lokal tidak terbuka (' + e.code + '), ' +
      'fungsional DB dilewati, statis tetap jalan');
    return;
  }
  const attendanceSvc = require('../services/attendanceService');
  const techWa = require('../services/techWaNotifyService');
  const guard = require('../utils/waGuard');
  const techId = 990017000 + (stamp % 1000);
  const keys = [];
  let pausedSnapshot = null;
  let pendingSnapshot = [];
  try {
    // #1 sesi kemarin belum pulang.
    db.prepare(`INSERT INTO attendance
      (employee_type, employee_id, employee_name, check_in_time, status)
      VALUES ('technician', ?, 'Uji Audit17',
        datetime(NOW_LOCAL(), '-1 day', '-2 hours'), 'checked_in')`)
      .run(techId);
    const session = attendanceSvc.getAttendanceSessionState('technician', techId);
    ok(session.checkedIn === true && session.tasksLocked === false,
      '#1 sesi kemarin: checkedIn + tugas terbuka konsisten');
    ok(session.previousDaySession === true && session.sessionDate < session.todayDate,
      '#1 sesi kemarin ditandai previousDaySession');
    ok(attendanceSvc.getActiveAttendance('technician', techId)?.id ===
      session.active.id, '#1 getActiveAttendance sesi yang sama');
    ok(attendanceSvc.getTodayAttendance('technician', techId)?.id ===
      session.active.id, '#1 getTodayAttendance tidak bertentangan gerbang');
    db.prepare(`UPDATE attendance SET status='checked_out',
      check_out_time=NOW_LOCAL() WHERE employee_id=?`).run(techId);
    const after = attendanceSvc.getAttendanceSessionState('technician', techId);
    ok(after.checkedIn === false && after.tasksLocked === true,
      '#1 sesudah checkout tugas terkunci');
    db.prepare('DELETE FROM attendance WHERE employee_id=?').run(techId);

    // #2 sending basi: sensitif uncertain, lain antre ulang.
    techWa.ensureTable();
    const ins = db.prepare(`INSERT INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message,
       status, claim_token, claimed_until)
      VALUES (?, '6281200001702', ?, ?, 'uji audit17', 'sending', 'uji',
        datetime(NOW_LOCAL(), '-10 minutes'))`);
    const kDone = `uji17-done-${stamp}`; keys.push(kDone);
    const kPay = `uji17-pay-${stamp}`; keys.push(kPay);
    const kNote = `uji17-note-${stamp}`; keys.push(kNote);
    ins.run(kDone, 'admin_ticket', 'ticket_completed_admin');
    ins.run(kPay, 'admin_payment', 'payment_admin');
    ins.run(kNote, 'admin_notify', 'attendance_checkin');
    const rec = techWa.recoverStaleSending();
    const statusOf = k => db.prepare(
      'SELECT status FROM tech_wa_notifications WHERE dedupe_key=?')
      .get(k)?.status;
    ok(rec.uncertain >= 2 && statusOf(kDone) === 'uncertain' &&
      statusOf(kPay) === 'uncertain',
      '#2 sending basi selesai/pembayaran uncertain');
    ok(statusOf(kNote) === 'uncertain',
      '#2 sending basi semua jenis uncertain audit26 (tidak kirim ulang dobel)');

    // #2 klaim + uncertain saat kirim: baris selesai yang sender-nya
    // uncertain tidak kembali pending (tidak kirim ulang otomatis).
    const kClaim = `uji17-claim-${stamp}`; keys.push(kClaim);
    db.prepare(`INSERT INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, status)
      VALUES (?, '6281200001703', 'customer', 'ticket_completed_customer',
        'uji klaim', 'pending')`).run(kClaim);
    // Baris pending lain ditunda sementara + dipulihkan persis,
    // agar fixture tidak menyentuh antrean lokal lain.
    pendingSnapshot = db.prepare(
      `SELECT id, next_retry_at FROM tech_wa_notifications
       WHERE status='pending' AND dedupe_key NOT IN (?, ?)`
    ).all(kClaim, kNote);
    db.prepare(`UPDATE tech_wa_notifications
      SET next_retry_at=datetime(NOW_LOCAL(), '+1 day')
      WHERE status='pending' AND dedupe_key NOT IN (?, ?)`)
      .run(kClaim, kNote);
    // kNote next_retry +5 menit dari recover: belum waktunya.
    let senderCalls = 0;
    techWa.__setSenderForTest(async () => {
      senderCalls++;
      const e = new Error('WA_SEND_UNCERTAIN: uji timeout');
      e.code = 'WA_SEND_UNCERTAIN'; e.uncertain = true;
      throw e;
    });
    let res;
    try { res = await techWa.processQueue(5); }
    finally { techWa.__setSenderForTest(null); }
    ok(senderCalls === 1 && res.uncertain === 1 &&
      statusOf(kClaim) === 'uncertain',
      '#2 klaim kirim uncertain selesai tidak antre ulang');
    const claimRow = db.prepare(
      'SELECT claim_token, claimed_until FROM tech_wa_notifications WHERE dedupe_key=?')
      .get(kClaim);
    ok(!claimRow.claim_token && !claimRow.claimed_until,
      '#2 klaim dibersihkan sesudah uncertain');

    // #7 cek ulang pause selama jeda antrean guard.
    pausedSnapshot = db.prepare(
      "SELECT value FROM app_settings WHERE key='wa_guard_paused'").get() || null;
    db.prepare('DELETE FROM app_settings WHERE key=?').run('wa_guard_paused');
    guard._state.lastSentAt = Date.now(); // jeda notification ~4-6 dtk
    let sentDuringPause = false;
    const job = guard.run(
      { to: '081200001704', text: 'uji pause ' + stamp, category: 'notification' },
      async () => { sentDuringPause = true; return true; });
    await new Promise(r => setTimeout(r, 150));
    db.saveAppSetting('wa_guard_paused', 1);
    const heldRes = await job;
    ok(heldRes === false && sentDuringPause === false,
      '#7 pause dinyalakan selama jeda: kiriman ditahan sebelum fn');

    // #8 dedupe laporan harian + revisi history saja.
    try {
      const tg = require('../utils/telegramGuard');
      tg.__setConfigForTest({ enabled: true, hasToken: true, chats: ['uji17'] });
      tg.__setSenderForTest(async () => true);
    } catch (_) {}
    const today = db.prepare('SELECT date(NOW_LOCAL()) AS d').get().d;
    const report = { id: techId, report_date: today,
      summary: 'laporan uji ' + stamp, obstacles: '', plan_tomorrow: '' };
    const first = techWa.notifyDailyReport(
      { techId, techName: 'Uji', report, stats: null });
    const edited = techWa.notifyDailyReport(
      { techId, techName: 'Uji',
        report: { ...report, summary: 'laporan EDIT ' + stamp }, stats: null });
    ok(first.telegramQueued >= 1 && edited.telegramQueued === 0 &&
      edited.duplicate === true,
      '#8 edit isi tidak Telegram ulang (dedupe report+tanggal)');
    const revision = techWa.notifyDailyReport(
      { techId, techName: 'Uji', revision: true,
        report: { ...report, summary: 'revisi ' + stamp }, stats: null });
    ok(revision.historyOnly === true && revision.whatsappQueued === 0 &&
      revision.telegramQueued === 0,
      '#8 revisi hanya riwayat, tanpa WA/Telegram');
  } finally {
    try { techWa.__setSenderForTest(null); } catch (_) {}
    for (const row of pendingSnapshot) {
      try {
        db.prepare('UPDATE tech_wa_notifications SET next_retry_at=? WHERE id=?')
          .run(row.next_retry_at, row.id);
      } catch (_) {}
    }
    for (const k of keys) {
      try { db.prepare('DELETE FROM tech_wa_notifications WHERE dedupe_key=?').run(k); }
      catch (_) {}
    }
    try { db.prepare('DELETE FROM attendance WHERE employee_id=?').run(techId); }
    catch (_) {}
    try {
      db.prepare("DELETE FROM tech_wa_notifications WHERE dedupe_key LIKE ?")
        .run(`daily-report:${techId}:%`);
      db.prepare("DELETE FROM admin_notifications WHERE dedupe_key IN (?, ?) OR dedupe_key LIKE ?")
        .run(`daily_report:${techId}`, `daily_report:${techId}`,
          `daily_report_revision:${techId}:%`);
      db.prepare("DELETE FROM admin_notify_telegram_outbox WHERE dedupe_key LIKE ?")
        .run(`%daily-report:${techId}:%`);
    } catch (_) {}
    try {
      if (pausedSnapshot) {
        db.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at)
          VALUES ('wa_guard_paused', ?, NOW_LOCAL())`).run(pausedSnapshot.value);
      } else {
        db.prepare("DELETE FROM app_settings WHERE key='wa_guard_paused'").run();
      }
    } catch (_) {}
  }
}

(async () => {
  await waGuardFunctional();
  await dbFunctional();
  console.log('\n' + n + ' pemeriksaan putaran 17 teknisi lulus ' +
    '(lokal/statis, bukan HP asli).');
  process.exit(0); // interval latar guard tidak menahan tes
})().catch(e => { console.error(e); process.exit(1); });
