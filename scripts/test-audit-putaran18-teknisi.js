'use strict';
/* Audit putaran 18 TEKNISI (15 temuan).
   Fungsional waGuard (slot serial sesudah timeout) tanpa DB;
   statis terarah server + Android untuk sisanya.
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

// ── #1 cursor jam tenang server + APK ───────────────────────────
{
  const srv = 'services/adminNotifyService.js';
  has(srv, 'scanCursor: cursor', '#1 cursor pindai terpisah dari cursor kirim');
  has(srv, 'heldCount', '#1 jumlah held dilaporkan');
  has(srv, 'presented.historyOnly = true', '#1 held dikirim history-only');
  lacks(srv, 'deferredFirstId', '#1 cursor tidak ditahan held pertama');
  lacks(srv, 'cursor = Math.min(cursor, deferredFirstId - 1)',
    '#1 cursor tidak mundur ke held-1 (kritis 51+ sampai)');
  const ap = KT + 'service/AdminNotifyPoller.kt';
  has(ap, 'val heldFuture = holdUntilEv > System.currentTimeMillis()',
    '#1 APK bedakan held masa depan vs sudah pagi');
  has(ap, 'if (deferred && !heldFuture)',
    '#1 held masa depan antre persisten, bukan history langsung');
  has(ap, 'if (!fromHeld && !hourlyStale && holdUntil > System.currentTimeMillis())',
    '#1 queueHeld sebelum historyOnly, cursor maju sesudah terbukti');
}

// ── #2/#7 Cindy ─────────────────────────────────────────────────
{
  const cindy = KT + 'ui/admin/AdminVoiceAssistantFragment.kt';
  has(cindy, 'questionAppScope', '#2 pertanyaan scope aplikasi');
  has(cindy, 'context?.applicationContext', '#2 app context');
  has(cindy, 'val myQuestionGen = ++questionGeneration', '#2 generasi pertanyaan');
  has(cindy, 'finally {\n            // try/finally generasi (audit 18 #2)',
    '#2 try/finally reset questionActive');
  has(cindy, 'fun finishQuestion()', '#2 reset hanya pemilik generasi');
  lacks(cindy, 'viewLifecycleOwner.lifecycleScope.launch {\n            val cachedAnswer',
    '#2 tidak terikat viewLifecycleOwner');
  has(cindy, 'askAiWithAuthRetry(question, ctx)', '#2 askAi app context');
  has(cindy, 'cindyTtsGeneration', '#7 generasi TTS Cindy');
  has(cindy, 'if (myTtsGen != cindyTtsGeneration) return',
    '#7 callback TTS lama dibuang');
  has(cindy, 'handleWakeText(chosen.orEmpty(), myGeneration)',
    '#7 wake text ber-generasi');
  has(cindy, 'gen == recognizerGeneration) restartWake(gen)',
    '#7 restart wake tertunda cek generasi');
  has(cindy, 'private fun restartWake(gen: Int = recognizerGeneration)',
    '#7 restartWake parameter generasi');
}

// ── #3 waGuard statis (fungsional di bawah) ─────────────────────
{
  has('utils/waGuard.js', 'activeSendSettle', '#3 settle kiriman asli dilacak');
  has('utils/waGuard.js', 'gatewayBusy', '#3 gateway sibuk uncertain');
  order('utils/waGuard.js', 'item.resolve(await item.job());',
    'await state.activeSendSettle',
    '#3 slot serial lepas sesudah settle, bukan sesudah timeout');
}

// ── #4/#8 TechOps ───────────────────────────────────────────────
{
  const ops = KT + 'ui/tech/TechOpsFragment.kt';
  has(ops, 'mainHandler.post {', '#4 NetworkCallback post ke main');
  has(ops, 'networkCallbackGeneration', '#4 generasi callback jaringan');
  has(ops, 'storeSnapshot.queue(scopeSnapshot).length()',
    '#4 cek antrean di IO scope snapshot');
  lacks(ops, 'if (!isAdded || store.queue().length() == 0) return\n                viewLifecycleOwner',
    '#4 binder tidak sentuh view/queue langsung');
  has(ops, 'storeSnapshot.syncQueue(scopeSnapshot)',
    '#8 postSync sync scope snapshot');
  has(ops, 'fun scopeStillSame()', '#8 callback UI scope snapshot');
  has(ops, 'store.queue(travelScope)', '#8 callback travel scope snapshot');
  has(KT + 'ui/tech/TechOpsSupport.kt', 'fun syncQueue(expectedScope: String? = null)',
    '#8 syncQueue terima scope snapshot');
  has(KT + 'ui/tech/TechOpsSupport.kt', 'expectedScope != scopeSnapshot',
    '#8 scope berganti tidak sync token akun baru');
}

// ── #5 Soundbox LAN ─────────────────────────────────────────────
{
  const sb = KT + 'service/SoundboxPoller.kt';
  has(sb, 'fun isPrivateIpLiteral', '#5 parse IP literal privat');
  has(sb, 'octets[1] in 16..31', '#5 172.16/12 persis');
  lacks(sb, 'host.startsWith("172.2")', '#5 prefix 172.2 publik hilang');
  lacks(sb, 'host.startsWith("192.168.")', '#5 prefix hostname hilang');
  lacks(sb, 'host.startsWith("10.")', '#5 prefix 10. hostname hilang');
}

// ── #6 GPS ──────────────────────────────────────────────────────
{
  const gps = KT + 'service/TechLocationService.kt';
  has(gps, 'bumpGenerationAndCancel()', '#6 generasi naik + cancel Call');
  has(gps, 'inFlightCall?.cancel()', '#6 Call titik terbang dibatalkan');
  has(gps, 'val serial = ++sendSerial', '#6 serial kiriman GPS');
  has(gps, 'synchronized(companionSendLock)',
    '#6 stop statis serial dengan kirim titik');
  has(gps, 'synchronized(sendLock) {\n                            client.newCall(req).execute()',
    '#6 stop layanan serial sendLock');
}

// ── #9 WebView ──────────────────────────────────────────────────
for (const f of [KT + 'ui/main/MainActivity.kt', KT + 'ui/map/NetworkMapFragment.kt']) {
  has(f, 'fun isCurrentWebView(view: WebView?, gen: Int)',
    '#9 cek generasi/view ' + path.basename(f));
  has(f, 'fun destroyWebViewFully', '#9 destroy penuh ' + path.basename(f));
  // Kotlin: webViewClient non-null; dilepas = diganti client inert.
  has(f, 'web.webViewClient = android.webkit.WebViewClient()',
    '#9 client dilepas ' + path.basename(f));
  has(f, 'web.webChromeClient = null', '#9 chrome client dilepas ' + path.basename(f));
  has(f, 'web.setDownloadListener(null)', '#9 download listener dilepas ' + path.basename(f));
  has(f, '(web.parent as? android.view.ViewGroup)?.removeView(web)',
    '#9 lepas parent ' + path.basename(f));
  ok((read(f).match(/isCurrentWebView\(/g) || []).length >= 10,
    '#9 semua callback berpenjaga ' + path.basename(f));
}

// ── #10 CriticalAlert ───────────────────────────────────────────
{
  const ca = KT + 'ui/tech/CriticalAlertActivity.kt';
  has(ca, 'writeState("claimed")', '#10 claimed sebelum bicara');
  has(ca, 'writeState("queued")', '#10 queued sebelum speak');
  has(ca, 'onComplete = { writeState("spoken") }',
    '#10 spoken hanya sesudah terbukti selesai');
  has(ca, 'clearState()', '#10 gagal lepas klaim recoverable');
  lacks(ca, 'spokenHashes.add(alertHash(alertId))',
    '#10 penanda final sebelum terbukti hilang');
}

// ── #11/#14 NotificationPolicy ──────────────────────────────────
{
  const np = KT + 'service/NotificationPolicy.kt';
  has(np, 'futureOrCorrupt', '#11 outbox timestamp masa depan recoverable');
  has(np, 'at > now + 5 * 60 * 1000L', '#11 batas masa depan outbox');
  has(np, 'event_key_hashes', '#14 dedupe eventKey terpisah');
  has(np, 'dedupeHashes.takeLast(500)', '#14 dedupe 500 kunci terpisah dari riwayat 50');
}

// ── #12 heartbeat scope ─────────────────────────────────────────
{
  const fgs = KT + 'service/NotificationForegroundService.kt';
  has(fgs, 'heartbeatScope', '#12 heartbeat ter-scope');
  has(fgs, 'fun ensureHeartbeatScope()', '#12 reset saat scope berubah');
  has(fgs, 'pollerLastSuccessAt.clear()', '#12 sukses akun lama dibersihkan');
  has(fgs, 'fun markPollerSuccess(name: String, scope: String = "")',
    '#12 mark sukses ber-scope snapshot');
  for (const f of ['service/AdminNotifyPoller.kt', 'service/TechMonitorPoller.kt',
      'service/SoundboxPoller.kt']) {
    ok(/markPollerSuccess\(\s*\n?\s*NotificationForegroundService\.POLLER_\w+,/.test(read(KT + f)),
      '#12 caller kirim scope ' + f);
  }
}

// ── #13 unduhan fallback ────────────────────────────────────────
{
  const dl = KT + 'util/WebViewDownloads.kt';
  has(dl, 'FileOutputStream(reserved, false)',
    '#13 fallback salin ke reservasi sendiri');
  lacks(dl, 'reserved.delete()\n                if (!tmp.renameTo(reserved))',
    '#13 fallback tidak hapus reservasi (race)');
  has(dl, 'if (!saved) {', '#13 berkas tersimpan tidak dihapus toast gagal');
}

// ── #15 pending saldo seller ────────────────────────────────────
{
  const ap = KT + 'service/AdminNotifyPoller.kt';
  has(ap, 'pending_balance_diff', '#15 selisih pending tersimpan');
  has(ap, 'accumulate(pendingDiff)', '#15 pending masuk akumulasi held');
  has(ap, 'accumulate(afterDiff)', '#15 perubahan sesudah marker terakumulasi');
  has(ap, 'netto semalaman', '#15 netto sama tetap terakumulasi');
  lacks(ap, '== balance) {\n                // Marker + isi tersimpan',
    '#15 marker sama saldo tidak menelan semalaman');
}

// ── Fungsional waGuard #3: slot serial sampai settle ────────────
async function waGuardSerial() {
  // Timer timeout guard unref: jaga proses tes tetap hidup.
  const keepAlive = setInterval(() => {}, 50);
  try {
  const guard = require('../utils/waGuard');
  guard._state.lastSentAt = 0;
  guard.__setSendTimeoutForTest(60);
  const events = [];
  let releaseFirst;
  const firstGate = new Promise(r => { releaseFirst = r; });
  let firstErr = null;
  const first = guard.run(
    { to: '081200001801', text: 'uji serial pertama ' + stamp, category: 'payment' },
    async () => {
      events.push('first-start');
      await firstGate;
      events.push('first-settle');
      return true;
    }).catch(e => { firstErr = e; });
  const second = guard.run(
    { to: '081200001802', text: 'uji serial kedua ' + stamp, category: 'payment' },
    async () => { events.push('second-start'); return true; });
  // Tunggu timeout pemanggil pertama (60ms) + jeda kategori payment.
  await first;
  ok(firstErr && firstErr.code === 'WA_SEND_UNCERTAIN',
    '#3 pemanggil menerima uncertain saat timeout');
  ok(guard.status().gatewayBusy === true,
    '#3 gateway dinyatakan sibuk sesudah timeout');
  await new Promise(r => setTimeout(r, 120));
  ok(!events.includes('second-start'),
    '#3 kiriman berikut TIDAK mulai selagi kiriman lama belum settle');
  releaseFirst();
  const secondResult = await second;
  ok(secondResult === true &&
    events.indexOf('first-settle') < events.indexOf('second-start'),
    '#3 kiriman berikut jalan sesudah kiriman lama settle');
  ok(guard.status().gatewayBusy === false,
    '#3 gateway bebas sesudah semua settle');
  guard.__setSendTimeoutForTest(null);
  } finally { clearInterval(keepAlive); }
}

(async () => {
  await waGuardSerial();
  console.log('\n' + n + ' pemeriksaan putaran 18 teknisi lulus ' +
    '(lokal/statis, bukan HP asli).');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
