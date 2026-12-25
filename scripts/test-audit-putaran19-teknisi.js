'use strict';
/* Audit putaran 19 TEKNISI (9 temuan).
   Fungsional waGuard watchdog tanpa DB; statis terarah server +
   Android untuk sisanya. Tanpa build/upload/manifest.
   Bukti lokal/statis, BUKAN HP asli. */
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

// ── #1 waGuard watchdog statis (fungsional di bawah) ────────────
{
  const g = 'utils/waGuard.js';
  has(g, 'settleWatchdogExtraMs', '#1 watchdog settle ada');
  has(g, '5 * 60 * 1000', '#1 watchdog bawaan timeout+5 menit');
  has(g, 'gateway dinyatakan rusak, slot serial dilepas',
    '#1 gateway rusak melepas slot');
  has(g, 'berhenti sebagai uncertain', '#1 baris berhenti uncertain');
  has(g, 'gatewayBroken: state.gatewayBroken', '#1 status gateway rusak');
  order(g, 'item.resolve(await item.job());', 'await state.activeSendSettle',
    '#1 slot serial tetap menunggu lease (regresi 18)');
}

// ── #2 rantai absen ticketId 0 ──────────────────────────────────
{
  const ops = KT + 'ui/tech/TechOpsSupport.kt';
  has(ops, 'fun attendanceChainRank', '#2 peringkat rantai absen');
  has(ops, '"attendance_checkin" -> 0', '#2 checkin peringkat 0');
  has(ops, '"daily_report"', '#2 daily peringkat 1');
  has(ops, '"attendance_checkout" -> 2', '#2 checkout peringkat 2');
  has(ops, 'attendanceChainBlockedRank', '#2 penahan rantai ticketId 0');
  has(ops, 'chainRank >= blockedRank',
    '#2 checkout tidak mendahului checkin tertahan');
  has(ops, 'laterRank in 0 until chainRank',
    '#2 urutan antre terbalik hari sama ditahan');
  ok((read(ops).match(/markHeld\(item\)/g) || []).length >= 8,
    '#2 semua cabang tertahan menandai rantai');
  lacks(ops, 'if (itemTicket > 0) blockedTickets.add(itemTicket)',
    '#2 penahan tidak lagi hanya tiket >0');
}

// ── #3 FGS/GPS foreground proven ────────────────────────────────
for (const f of ['service/NotificationForegroundService.kt',
    'service/TechLocationService.kt']) {
  has(KT + f, 'foregroundProven', '#3 flag proven ' + f);
  has(KT + f, 'private fun ensureForeground(): Boolean',
    '#3 ensureForeground ' + f);
  has(KT + f, 'if (!foregroundProven && !ensureForeground())',
    '#3 onStartCommand penuhi FGS dulu ' + f);
  order(KT + f, 'override fun onStartCommand',
    'if (!foregroundProven && !ensureForeground())',
    '#3 ensure di onStartCommand ' + f);
}

// ── #4 gerbang absensi generasi ─────────────────────────────────
{
  const main = KT + 'ui/main/MainActivity.kt';
  has(main, 'techGateGeneration', '#4 generasi gerbang absensi');
  has(main, 'val myGateGen = ++techGateGeneration',
    '#4 cek baru menggantikan cek lama');
  has(main, 'if (myGateGen != techGateGeneration) return@withContext',
    '#4 hasil cek lama dibuang');
  lacks(main, 'techGateChecking) return',
    '#4 boolean sibuk tidak membuang cek baru');
  ok((read(main).match(/techGateGeneration\+\+/g) || []).length >= 2,
    '#4 perubahan absen lokal menaikkan generasi');
}

// ── #5 cursor racun + #6 baseline paginasi ──────────────────────
for (const f of ['service/AdminNotifyPoller.kt',
    'service/TechMonitorPoller.kt']) {
  has(KT + f, 'POISON_MAX_ATTEMPTS = 5', '#5 ambang racun ' + f);
  has(KT + f, 'poisonShouldSkip', '#5 hitung percobaan racun ' + f);
  has(KT + f, 'historyOnly = true, accountScope = accountScope)\n                                } catch',
    '#5 history-only sebelum lewati ' + f);
  has(KT + f, 'poisonSkipped = true', '#5 racun dilewati ' + f);
  has(KT + f, 'beforeId=$beforeId', '#6 paginasi history ' + f);
  has(KT + f, 'freshCutoff', '#6 berhenti berdasar umur segar ' + f);
  has(KT + f, 'maxCreated in 1 until freshCutoff',
    '#6 halaman semua tua = selesai ' + f);
  has(KT + f, 'if (!reachedOld) allProven = false',
    '#6 batas halaman selagi segar belum terbukti ' + f);
  lacks(KT + f, 'history?limit=200")',
    '#6 baseline tidak berhenti di 200 ' + f);
}
has('services/adminNotifyService.js', 'beforeId = 0',
  '#6 server admin history beforeId');
has('services/techMonitoringService.js', 'WHERE id < ? ORDER BY id DESC',
  '#6 server monitoring history beforeId');
has('routes/customerAPI.js', 'Number(req.query.beforeId) || 0',
  '#6 route admin beforeId');
has('routes/customerAPI.js', 'techInt(req.query.beforeId) || 0',
  '#6 route monitoring beforeId');

// ── #7 Cindy clientRequestId ────────────────────────────────────
{
  const cindy = KT + 'ui/admin/AdminVoiceAssistantFragment.kt';
  has(cindy, 'ROTASI per kirim nyata', '#7 rotasi per kirim nyata');
  has(cindy, 'val clientRequestId = java.util.UUID.randomUUID().toString()',
    '#7 ID baru tiap kiriman');
  lacks(cindy, 'dedupePrefs.getString(dedupeKey, null)',
    '#7 ID lama tidak dipakai selamanya');
  has(cindy, 'kept.drop(19)', '#7 prefs dibatasi 20 entri');
  has(cindy, 'nowMs - ts > 10 * 60 * 1000L', '#7 penanda lama dipangkas');
}

// ── #8 WebView pull-refresh POST ────────────────────────────────
{
  const main = KT + 'ui/main/MainActivity.kt';
  has(main, 'binding.swipeRefresh.isRefreshing = false',
    '#8 pull-refresh POST dihentikan');
  {
    const s = read(main);
    const at = s.indexOf('private fun setupSwipeRefresh()');
    ok(at >= 0 && s.indexOf('lastMainFrameMethod != "GET"', at) > at &&
      s.indexOf('(activeWebView ?: binding.webView).reload()', at) >
        s.indexOf('lastMainFrameMethod != "GET"', at),
      '#8 penjaga POST sebelum reload pull-refresh');
  }
  for (const f of ['ui/main/MainActivity.kt', 'ui/map/NetworkMapFragment.kt']) {
    const s = read(KT + f);
    const interceptAt = s.indexOf('override fun shouldInterceptRequest');
    const recordAt = s.indexOf('lastMainFrameMethod = request.method.uppercase()',
      interceptAt);
    ok(interceptAt >= 0 && recordAt > interceptAt,
      '#8 metode dicatat di intercept ' + f);
    has(KT + f, '@Volatile private var lastMainFrameMethod',
      '#8 metode volatile utas latar ' + f);
  }
}

// ── #9 restore form satu penghitung ─────────────────────────────
{
  const main = KT + 'ui/main/MainActivity.kt';
  has(main, 'SATU penghitung posisi kolom', '#9 satu penghitung');
  has(main, 'val fieldIndex = if (root is android.widget.EditText) counter[0]++ else -1',
    '#9 collect hitung semua kolom termasuk sandi');
  lacks(main, '"|" + out.size', '#9 seed tidak lagi out.size');
  has(main, 'collectEditTexts(root.getChildAt(i), out, byId, counter)',
    '#9 penghitung diteruskan rekursi');
}

// ── Fungsional #1: hang selamanya dilepas watchdog ──────────────
async function waGuardWatchdog() {
  const keepAlive = setInterval(() => {}, 50);
  try {
    const guard = require('../utils/waGuard');
    guard._state.lastSentAt = 0;
    guard.__setSendTimeoutForTest(40);
    guard.__setSettleWatchdogForTest(90);
    const events = [];
    let releaseHung;
    const hungGate = new Promise(r => { releaseHung = r; });
    let firstErr = null;
    const first = guard.run(
      { to: '081200001901', text: 'uji watchdog hang ' + stamp, category: 'payment' },
      async () => {
        events.push('hung-start');
        await hungGate; // gateway tidak pernah settle sendiri
        events.push('hung-settle-late');
        return true;
      }).catch(e => { firstErr = e; });
    const second = guard.run(
      { to: '081200001902', text: 'uji sesudah watchdog ' + stamp, category: 'payment' },
      async () => { events.push('second-start'); return true; });
    await first;
    ok(firstErr && firstErr.code === 'WA_SEND_UNCERTAIN',
      '#1 pemanggil menerima uncertain saat timeout');
    ok(guard.status().gatewayBusy === true,
      '#1 slot masih tertahan sebelum watchdog');
    // Watchdog 40+90ms; jeda payment 1,5 detik antar kiriman
    // dihitung dari lastSentAt watchdog, jadi tunggu cukup.
    const secondResult = await Promise.race([
      second,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('antrean tetap hang')), 6000))
    ]);
    ok(secondResult === true && events.includes('second-start') &&
      !events.includes('hung-settle-late'),
      '#1 kiriman berikut jalan sesudah watchdog walau yang lama hang');
    ok(guard.status().watchdog >= 1, '#1 watchdog tercatat');
    ok(guard.status().gatewayBusy === false,
      '#1 slot bebas sesudah kiriman berikut settle');
    ok(guard.status().gatewayBroken === false,
      '#1 gateway terbukti hidup lagi sesudah settle berikutnya');
    // Settle terlambat tidak merusak lease/status berikutnya.
    releaseHung();
    await new Promise(r => setTimeout(r, 80));
    ok(guard.status().gatewayBusy === false &&
      guard._state.activeSendSettle === null,
      '#1 settle terlambat tidak menyentuh lease berikut');
    guard.__setSendTimeoutForTest(null);
    guard.__setSettleWatchdogForTest(null);
  } finally { clearInterval(keepAlive); }
}

(async () => {
  await waGuardWatchdog();
  console.log('\n' + n + ' pemeriksaan putaran 19 teknisi lulus ' +
    '(lokal/statis, bukan HP asli).');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
