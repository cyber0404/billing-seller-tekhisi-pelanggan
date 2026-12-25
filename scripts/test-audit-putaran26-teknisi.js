'use strict';
/* Audit putaran 26 TEKNISI/NOTIFIKASI (6 temuan).
   Fungsional: kategori otp/payment vs jam tenang+dedupe,
   hasil uncertain (throw/objek) dicatat dedupe waGuard,
   gagal terbukti tetap boleh retry, normalize mempertahankan
   uncertain, whatsappService mempertahankan kode, antrean
   techWaNotify semua jenis uncertain tidak retry.
   Statis: sapu sendWA berkategori, SSID/password, Baileys
   throw uncertain, FGS GPS grace + worker checkedIn,
   baseline poller streaming, guard update APK.
   Tanpa build/upload/live/WA asli. Kotlin statis, BUKAN HP asli. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }
const KT = 'android-app/app/src/main/java/net/gobes/billing/service/';

// ── DB sementara + stub sebelum service dimuat ───────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobes-audit26-'));
const db = new Database(path.join(dir, 'test.db'));
db.function('NOW_LOCAL', () => {
  const d = new Date(Date.now() + 7 * 3600000);
  const pad = x => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
});
db.getAppSetting = (k, d) => d;
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj
  };
}
// Jam tenang dipaksa aktif pada jam Jakarta saat ini agar
// kategori yang lolos/tertahan terbukti kapan pun tes jalan.
function jakartaHour() {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false
  }).format(new Date())) % 24;
}
let fonnteResult = { sent: true, success: true };
stub('config/database.js', db);
stub('config/settingsManager.js', {
  getSetting: (k, d) => {
    if (k === 'wa_guard_quiet_start') return jakartaHour();
    if (k === 'wa_guard_quiet_end') return (jakartaHour() + 1) % 24;
    if (k === 'wa_guard_min_gap_ms') return 1;
    if (k === 'whatsapp_enabled') return true;
    if (k === 'wa_gateway_type') return 'fonnte';
    if (k === 'whatsapp_admin_numbers') return ['081234567890'];
    return d;
  },
  getBroadcastDelaySeconds: () => 15
});
stub('config/logger.js', { logger: { warn() {}, info() {}, error() {} } });
stub('services/fonnteWhatsappService.js', {
  sendFonnteMessage: async () => fonnteResult
});
stub('services/metaWhatsappService.js', {
  normalizePhone: p => String(p || '').replace(/\D/g, ''),
  sendMetaTextMessage: async () => ({ sent: true, success: true }),
  sendMetaTemplateMessage: async () => ({ sent: true, success: true })
});

(async () => {
  try {
    const guard = require('../utils/waGuard');
    const money = require('../utils/moneyRolePolicy');
    const noGap = () => { guard._state.lastSentAt = 0; };

    // ── #1 kategori vs jam tenang ────────────────────────────
    ok(guard.isQuietHours() === true, '#1 jam tenang dipaksa aktif untuk tes');
    ok(guard.holdReason('otp') === null, '#1 otp lolos jam tenang');
    ok(guard.holdReason('payment') === null, '#1 payment lolos jam tenang (pembayaran wajib WA)');
    ok(guard.holdReason('alert') === null, '#1 alert lolos jam tenang');
    ok(/jam tenang/.test(guard.holdReason('notification') || ''),
      '#1 notification tertahan jam tenang');
    ok(guard.gapMsFor('otp') === 1500 && guard.gapMsFor('notification') >= 4000,
      '#1 otp tetap jeda serial, notification jeda otomatis penuh');

    // OTP identik didedupe, OTP baru (kode beda) jalan.
    let otpCalls = 0;
    noGap();
    ok(await guard.run({ to: '081200000001', text: 'OTP 111111', category: 'otp' },
      async () => { otpCalls++; return true; }) === true, '#1 OTP pertama terkirim');
    noGap();
    ok(await guard.run({ to: '081200000001', text: 'OTP 111111', category: 'otp' },
      async () => { otpCalls++; return true; }) === false && otpCalls === 1,
      '#1 OTP identik ditahan dedupe 10 menit');
    noGap();
    ok(await guard.run({ to: '081200000001', text: 'OTP 222222', category: 'otp' },
      async () => { otpCalls++; return true; }) === true && otpCalls === 2,
      '#1 OTP kode baru tetap terkirim');

    // ── #2 uncertain dicatat, proven boleh retry ─────────────
    let payCalls = 0;
    noGap();
    let thrown = null;
    try {
      await guard.run({ to: '081200000002', text: 'Bukti lunas X', category: 'payment' },
        async () => { payCalls++; throw guard.uncertainError(new Error('socket putus')); });
    } catch (e) { thrown = e; }
    ok(thrown && thrown.code === 'WA_SEND_UNCERTAIN' && payCalls === 1,
      '#2 throw uncertain naik dengan kodenya');
    noGap();
    ok(await guard.run({ to: '081200000002', text: 'Bukti lunas X', category: 'payment' },
      async () => { payCalls++; return true; }) === false && payCalls === 1,
      '#2 retry identik sesudah uncertain ditahan dedupe (tidak dobel)');

    let imgCalls = 0;
    noGap();
    const imgRes = await guard.run(
      { to: '081200000003', text: 'QRIS', category: 'manual', dedupeKey: 'billing-wa:9' },
      async () => { imgCalls++; return { sent: false, provenFailed: false, uncertain: true }; });
    ok(imgRes.uncertain === true && imgCalls === 1,
      '#2 hasil objek uncertain dikembalikan apa adanya');
    noGap();
    ok(await guard.run(
      { to: '081200000003', text: 'QRIS lain', category: 'manual', dedupeKey: 'billing-wa:9' },
      async () => { imgCalls++; return true; }) === false && imgCalls === 1,
      '#2 dedupe uncertain objek tercatat (kunci sama ditahan)');

    let provenCalls = 0;
    noGap();
    ok(await guard.run({ to: '081200000004', text: 'Gagal terbukti', category: 'payment' },
      async () => { provenCalls++; return false; }) === false, '#2 gagal terbukti = false');
    noGap();
    ok(await guard.run({ to: '081200000004', text: 'Gagal terbukti', category: 'payment' },
      async () => { provenCalls++; return true; }) === true && provenCalls === 2,
      '#2 gagal terbukti sebelum kirim tetap boleh retry');

    ok(money.normalizeWaSendResult({ sent: false, provenFailed: false, uncertain: true })
        .uncertain === true &&
       money.normalizeWaSendResult({ sent: false, provenFailed: false, uncertain: true })
        .provenFailed === false,
      '#2 normalize mempertahankan uncertain objek detailed');
    ok(money.normalizeWaSendResult({ sent: false, provenFailed: true }).provenFailed === true &&
       money.normalizeWaSendResult(false).provenFailed === true &&
       money.normalizeWaSendResult(true).sent === true,
      '#2 normalize proven/true tidak berubah');

    // whatsappService mempertahankan kode uncertain (Fonnte).
    const waSvc = require('../services/whatsappService');
    fonnteResult = { sent: false, success: false, provenFailed: false, uncertain: true };
    noGap();
    let svcErr = null;
    try {
      await waSvc.sendWhatsAppMessage('081200000005', 'Bukti bayar uncertain',
        { category: 'payment', recipientRole: 'customer' });
    } catch (e) { svcErr = e; }
    ok(svcErr && svcErr.code === 'WA_SEND_UNCERTAIN',
      '#2 whatsappService mempertahankan WA_SEND_UNCERTAIN');
    fonnteResult = { sent: false, success: false, provenFailed: true };
    noGap();
    svcErr = null;
    try {
      await waSvc.sendWhatsAppMessage('081200000006', 'Bukti bayar ditolak',
        { category: 'payment', recipientRole: 'customer' });
    } catch (e) { svcErr = e; }
    ok(svcErr && svcErr.code !== 'WA_SEND_UNCERTAIN',
      '#2 gagal terbukti gateway bukan uncertain');

    // techWaNotify: semua jenis uncertain -> status uncertain.
    const wa = require('../services/techWaNotifyService');
    wa.ensureTable();
    const ins = db.prepare(`INSERT INTO tech_wa_notifications
      (dedupe_key, recipient_phone, recipient_role, event_type, message, status)
      VALUES (?, '6281200000010', ?, ?, 'uji uncertain', 'pending')`);
    ins.run('a26-absen', 'admin_notify', 'attendance_checkin');
    ins.run('a26-tiket', 'customer', 'ticket_new_customer');
    ins.run('a26-reg', 'customer', 'registration_customer');
    ins.run('a26-pay', 'payment_customer', 'payment');
    ins.run('a26-proven', 'admin_notify', 'attendance_checkout');
    let senderCalls = 0;
    wa.__setSenderForTest(async (phone, message, image, row) => {
      senderCalls++;
      if (row.dedupe_key === 'a26-proven') throw new Error('gateway menolak terbukti');
      const e = new Error('WA_SEND_UNCERTAIN: hasil tidak pasti');
      e.code = 'WA_SEND_UNCERTAIN'; e.uncertain = true;
      throw e;
    });
    const proc = await wa.processQueue(20);
    const rows = db.prepare(
      'SELECT dedupe_key, status, attempts FROM tech_wa_notifications ORDER BY id').all();
    ok(rows.filter(r => r.dedupe_key !== 'a26-proven')
        .every(r => r.status === 'uncertain'),
      '#2 antrean absen/tiket/pendaftaran/payment uncertain semua tidak retry');
    ok(rows.find(r => r.dedupe_key === 'a26-proven').status === 'pending',
      '#2 gagal terbukti antrean tetap retry pending');
    ok(proc.uncertain === 4 && senderCalls === 5,
      '#2 processQueue melaporkan 4 uncertain');
    // Sending basi semua jenis -> uncertain, bukan antre ulang.
    db.prepare(`UPDATE tech_wa_notifications SET status='sending',
      claimed_until=datetime(NOW_LOCAL(), '-10 minutes')
      WHERE dedupe_key='a26-proven'`).run();
    const rec = wa.recoverStaleSending();
    ok(rec.uncertain === 1 && rec.requeued === 0 &&
       db.prepare("SELECT status FROM tech_wa_notifications WHERE dedupe_key='a26-proven'")
         .get().status === 'uncertain',
      '#2 sending basi jenis apa pun menjadi uncertain (tidak antre ulang)');
    wa.__setSenderForTest(null);

    // ── #1/#3 statis sapu kategori ───────────────────────────
    const portal = read('routes/customerPortal.js');
    ok(portal.includes("sendWA(phone, msg, { category: 'otp'"),
      '#1 OTP customerPortal kategori otp');
    ok(portal.includes("category: 'payment', recipientRole: 'customer'") &&
       portal.includes("dedupeKey: 'payment:topup:' + reqId") &&
       portal.includes("category: 'payment', recipientRole: 'seller', dedupeKey: 'payment:agent-topup:'") &&
       portal.includes("dedupeKey: 'payment:voucher:' + orderId") &&
       portal.includes("dedupeKey: 'payment:invoice:' + idNum"),
      '#1 topup pelanggan/seller, voucher hasil bayar, bukti lunas webhook kategori payment');
    const admin = read('routes/adminPortal.js');
    ok(admin.includes('return moneyPolicy.normalizeWaSendResult(sent).sent === true') &&
       !/await sendWA\(to, String\(message \|\| ''\)\.trim\(\)\);\s*\n\s*return true;/.test(admin),
      '#1 bukti bayar admin return jujur hasil sendWA (bukan selalu true)');
    ok(admin.includes("category: 'notification', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid'") &&
       admin.includes("category: 'alert', dedupeKey: customerDevice.wifiChangeDedupeKey('password'") &&
       admin.includes("category: 'broadcast', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid'"),
      '#3 SSID/password/bulk admin kategori tepat, bukan payment/manual');
    for (const f of ['routes/customerAPI.js', 'routes/techPortal.js',
                     'routes/customerPortal.js']) {
      const src = read(f);
      ok(/category: 'notification', recipientRole: 'customer',[^}]*dedupeKey:/.test(src) &&
         /category: 'alert', recipientRole: 'customer',[^}]*dedupeKey:/.test(src),
        '#3 SSID notification + password alert dedupe tetap di ' + f);
    }
    const bot = read('services/whatsappBot.mjs');
    ok(bot.includes("wifiChangeDedupeKey('ssid', cust.id") &&
       bot.includes("wifiChangeDedupeKey('password', cust.id") &&
       bot.includes("category: 'payment', recipientRole: 'customer',\n        dedupeKey: 'payment:invoice:'"),
      '#3/#1 bot WA SSID/password/bukti lunas berkategori + dedupe');
    // Sapu: setiap panggilan kirim WA memuat category atau
    // meneruskan options/sendOptions yang sudah berkategori.
    const files = [];
    for (const d of ['routes', 'services']) {
      for (const f of fs.readdirSync(path.join(root, d))) {
        if (/\.(js|mjs)$/.test(f)) files.push(d + '/' + f);
      }
    }
    files.push('app-customer.js');
    const offenders = [];
    for (const f of files) {
      const src = read(f);
      const re = /\b(sendWA|sendWhatsAppMessage|sendWAImageDetailed|sendWADocumentDetailed|sendWADocument|sendWAImage)\s*\(/g;
      let m;
      while ((m = re.exec(src))) {
        if (/function\s*$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue;
        // ekstrak argumen seimbang
        let i = re.lastIndex, depth = 1;
        while (i < src.length && depth > 0) {
          if (src[i] === '(') depth++;
          else if (src[i] === ')') depth--;
          i++;
        }
        const call = src.slice(m.index, i);
        if (!/category|options|sendOptions|guardOpts/.test(call)) {
          offenders.push(f + ': ' + call.slice(0, 90).replace(/\s+/g, ' '));
        }
      }
    }
    ok(offenders.length === 0,
      '#1 sapu semua sendWA tanpa kategori bersih' +
      (offenders.length ? ' — ' + offenders.join(' | ') : ''));

    // ── #2 statis Baileys throw ──────────────────────────────
    ok((bot.match(/throw waGuard\.uncertainError\(e\)/g) || []).length >= 3,
      '#2 Baileys teks/gambar/dokumen error sesudah sendMessage lempar WA_SEND_UNCERTAIN');
    ok(bot.includes("logger.warn('WhatsApp: Gagal kirim pesan, bot belum terhubung.');\n    return false;"),
      '#2 gagal terbukti sebelum kirim (bot putus) tetap false');
    ok(read('services/whatsappService.js').includes('throw waGuard.uncertainError'),
      '#2 whatsappService lempar uncertain berkode');
    ok(read('services/techWaNotifyService.js')
        .includes('function isUncertainSensitive(row) {\n  return true;'),
      '#2 techWaNotify semua jenis sensitif uncertain');

    // ── #4 FGS GPS + worker ──────────────────────────────────
    const gps = read(KT + 'TechLocationService.kt');
    ok(gps.includes('NOT_CHECKED_IN_GRACE_MS = 10 * 60_000L') &&
       gps.includes('private fun graceExpired()') &&
       gps.includes('private fun stopForNotCheckedIn()') &&
       gps.includes('stopForNotCheckedIn()\n                        break'),
      '#4 FGS GPS berhenti sesudah grace bila belum absen (termasuk jaringan mati)');
    ok(gps.includes('if (nowCheckedIn) notCheckedInSinceMs = 0L'),
      '#4 grace reset sesudah absen masuk terbukti');
    const worker = read(KT + 'NotificationSyncWorker.kt');
    ok(worker.includes('fetchTechCheckedIn() == true') &&
       worker.includes('/api/customer/app/tech/attendance/today') &&
       worker.includes('strictBoolean(data, "checkedIn")') &&
       worker.indexOf('fetchTechCheckedIn() == true') <
         worker.indexOf('TechLocationService.start(context)') &&
       (worker.match(/TechLocationService\.start\(context\)/g) || []).length === 1,
      '#4 worker hanya hidupkan GPS bila checkedIn terbukti');

    // ── #5 baseline streaming ────────────────────────────────
    for (const f of ['AdminNotifyPoller.kt', 'TechMonitorPoller.kt']) {
      const src = read(KT + f);
      ok(src.includes('limit=50&beforeId=$beforeId') &&
         src.includes('while (histPages < 400 && !reachedOld)') &&
         src.includes('val pageCritical = mutableListOf<JSONObject>()') &&
         src.includes('for (ev in pageCritical.reversed())') &&
         src.includes('pageCritical.clear()') &&
         !src.includes('val freshCritical') &&
         !src.includes('val seenIds') &&
         !src.includes('limit=200'),
        '#5 baseline ' + f + ' streaming per halaman 50, RAM satu halaman');
      ok(src.includes('readBounded(histResp.body?.byteStream(), 1_048_576)') &&
         src.includes('if (!reachedOld) allProven = false'),
        '#5 body history terbatas + cursor hanya maju sesudah reachedOld ' + f);
      ok(!src.includes('resp.body?.string()'),
        '#5 tidak ada body?.string() tanpa batas di ' + f);
    }
    ok(read('android-app/app/src/main/java/net/gobes/billing/util/JsonRows.kt')
        .includes('fun readBounded(input: java.io.InputStream?, maxBytes: Int): String?'),
      '#5 JsonRows.readBounded tersedia');

    // ── #6 guard update APK ──────────────────────────────────
    const side = read('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt');
    const play = read('android-app/app/src/play/java/net/gobes/billing/util/AppUpdateHelper.kt');
    ok(side.includes('downloadInFlight.compareAndSet(false, true)') &&
       side.includes('checkInFlight.compareAndSet(false, true)') &&
       side.includes('dialogShowing.compareAndSet(false, true)') &&
       side.includes('downloadInFlight.set(false)') &&
       side.includes('fun isBusy()'),
      '#6 sideload guard satu cek/unduh/dialog, guard dilepas di finally');
    ok(play.includes('checkInFlight.compareAndSet(false, true)') &&
       play.includes('dialogShowing.compareAndSet(false, true)') &&
       play.includes('fun isBusy()'),
      '#6 play guard satu cek/dialog');
    const profile = read('android-app/app/src/main/java/net/gobes/billing/ui/profile/ProfileFragment.kt');
    ok(profile.includes('binding.btnCheckUpdate.isEnabled = false') &&
       profile.includes('!AppUpdateHelper.isBusy()'),
      '#6 tombol update profil nonaktif selama proses berjalan');

    console.log(`\nSEMUA LULUS audit26 teknisi (${n} pemeriksaan). ` +
      'Kotlin statis, belum HP asli.');
  } catch (e) {
    console.error('GAGAL audit26:', e && e.stack || e);
    process.exit(1);
  } finally {
    try { db.close(); } catch (_) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
})();
