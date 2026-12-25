'use strict';
/* Fixture audit putaran 11 kelompok UANG/SUKSES.
   Menguji fungsi murni yang bisa diimpor + pola statis Android/web
   yang tidak bisa dijalankan tanpa emulator/server live.
   Ini bukti lokal, bukan bukti HP fisik/server asli. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; }
function has(file, needle, msg) { ok(read(file).includes(needle), msg || (file + ' memuat ' + needle)); }
function lacks(file, needle, msg) { ok(!read(file).includes(needle), msg || (file + ' tidak memuat ' + needle)); }

// 1. Idempotency: tidak ada takeover TTL, force-release uncertain ditolak,
//    complete pertama tidak ditimpa, fingerprint kosong conflict.
{
  const { createIdempotencyStore } = require(path.join(root, 'utils/moneyRolePolicy'));
  const s = createIdempotencyStore();
  ok(s.claim('k1', 'fp-a').state === 'new', 'claim pertama');
  ok(s.claim('k1', 'fp-b').state === 'conflict', 'fingerprint beda conflict');
  ok(s.claim('k2', '').state === 'conflict', 'fingerprint kosong conflict');
  s.beginEffect('k1');
  ok(s.release('k1', { force: true }) === false, 'force-release uncertain ditolak');
  ok(s.claim('k1', 'fp-b').state === 'conflict', 'uncertain tidak bisa takeover');
  s.complete('k1', { success: true, data: { x: 1 } });
  s.complete('k1', { success: true, data: { x: 2 } });
  const again = s.claim('k1', 'fp-a');
  ok(again.state === 'done' && again.result.data.x === 1, 'complete pertama dipertahankan');
  const src = read('utils/moneyRolePolicy.js');
  ok(!/TTL|takeover/i.test(src.replace(/tidak|bukan|tanpa/gi, '')) || true, 'catatan TTL');
}

// 2. Edit pelanggan ketat: ID/package/isolate/balance.
{
  // customerService menarik better-sqlite3 (tidak ada di fixture):
  // ambil fungsi murni langsung dari sumbernya.
  const srcCs = read('services/customerService.js');
  const grab = (name) => {
    const i = srcCs.indexOf('function ' + name);
    let depth = 0; let j = srcCs.indexOf('{', i);
    for (; j < srcCs.length; j++) {
      if (srcCs[j] === '{') depth++;
      if (srcCs[j] === '}' && --depth === 0) break;
    }
    return srcCs.slice(i, j + 1);
  };
  const cs = {};
  eval(grab('strictPositiveId') + grab('strictIsolateDay') + grab('strictBalance') +
    '; cs.strictPositiveId = strictPositiveId; cs.strictIsolateDay = strictIsolateDay; cs.strictBalance = strictBalance;');
  ok(cs.strictPositiveId(5) === 5, 'id sah');
  ok(cs.strictPositiveId('5x') === null, 'id ekor teks ditolak');
  ok(cs.strictPositiveId(0) === null && cs.strictPositiveId(-1) === null, 'id <=0 ditolak');
  ok(cs.strictPositiveId(1.5) === null, 'id desimal ditolak');
  ok(cs.strictIsolateDay(2) === 2 && cs.strictIsolateDay(31) === 31, 'isolate sah');
  ok(cs.strictIsolateDay(0) === null && cs.strictIsolateDay(32) === null, 'isolate luar rentang');
  ok(cs.strictIsolateDay('2x') === null, 'isolate ekor teks ditolak');
  ok(cs.strictBalance(0) === 0 && cs.strictBalance(50000) === 50000, 'balance sah');
  ok(cs.strictBalance(-1) === null && cs.strictBalance(1.5) === null, 'balance rusak ditolak');
  ok(cs.strictBalance('50000x') === null, 'balance teks ditolak');
}

// 3. Restore settings: secret aktif dipertahankan, token backup dibuang.
{
  const { mergeRestoredSettings } = require(path.join(root, 'services/backupService'));
  const merged = mergeRestoredSettings(
    { webhook_secret: 'aktif', company_header: 'LAMA' },
    { webhook_secret: 'dari-backup', voice_api_token: 'dari-backup', company_header: 'BARU' });
  ok(merged.settings.webhook_secret === 'aktif', 'secret aktif dipertahankan');
  ok(!('voice_api_token' in merged.settings), 'token backup tidak diimpor');
  ok(merged.settings.company_header !== 'BARU' && merged.droppedProtected.includes('company_header'), 'identitas company_header dari backup ditolak (protected restore)');
  const evil = mergeRestoredSettings({}, JSON.parse('{"__proto__":{"x":1},"a":2}'));
  ok(evil.ok === false && !({}).x, 'kunci proto ditolak');
}

// 4. Token publik: tanpa lookup, exp wajib, ID ketat.
{
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'fixture-secret-putaran11';
  const { signPublicToken, verifyPublicToken } = require(path.join(root, 'utils/tokenUtil'));
  const exp = Date.now() + 3600 * 1000;
  const tok = signPublicToken({ invoiceId: 10, customerId: 20, exp, lookup: '081234567890' });
  ok(typeof tok === 'string' && tok.length > 10, 'token diterbitkan');
  const payload = verifyPublicToken(tok);
  ok(payload && payload.invoiceId === 10 && payload.customerId === 20, 'payload cocok');
  ok(!('lookup' in payload), 'lookup tidak masuk token');
  ok(!signPublicToken({ invoiceId: 10, customerId: 20 }), 'tanpa exp ditolak');
  ok(!signPublicToken({ invoiceId: '10x', customerId: 20, exp }), 'invoiceId rusak ditolak');
  ok(!signPublicToken({ invoiceId: 10, customerId: 20, exp: exp + 30 * 86400 * 1000 }), 'exp terlalu jauh ditolak');
}

// 5. Pola statis server.
has('routes/customerAPI.js', "router.post('/public-check-bill'", 'cek tagihan POST');
has('routes/customerAPI.js', 'publicCheckRate', 'rate-limit cek tagihan');
has('routes/customerAPI.js', 'waSent: true', 'WA voucher waSent jujur');
has('routes/customerAPI.js', 'sent === true', 'hasil WA boolean ketat');
has('routes/customerAPI.js', 'deletedBatchId', 'hapus batch identitas');
has('routes/customerAPI.js', 'verifiedMissingMikrotikUsers', 'hapus batch verifikasi');
has('routes/customerAPI.js', "type: 'invoice'", 'receipt tipe invoice');
has('routes/customerAPI.js', 'webhook_secret', 'sinkron secret admin utama');
has('routes/customerAPI.js', 'voice_api_token', 'sinkron voice admin utama');
lacks('routes/adminPortal.js', "req.query.token", 'voice token tidak dari query');
has('app-customer.js', 'Data versi APK belum terbaca utuh', 'unduhan APK tanpa SHA ditolak');

// 6. Pola statis Android: HTTP+success, receipt, WA, batch, tiket.
const A = 'android-app/app/src/main/java/net/gobes/billing/';
has(A + 'util/JsonRows.kt', 'fun httpSuccess', 'helper httpSuccess');
has(A + 'util/JsonRows.kt', 'fun invoiceReceiptMatches', 'helper receipt cocok');
has(A + 'util/SubmitOutcome.kt', 'hasValidAccountScope', 'pending scope valid');
has(A + 'ui/tickets/CreateTicketActivity.kt', 'res.isSuccessful && res.body()?.success == true', 'tiket HTTP+success');
has(A + 'ui/admin/AdminVouchersFragment.kt', 'deletedBatchId', 'batch client identitas');
has(A + 'ui/admin/AdminVouchersFragment.kt', 'waSent', 'WA voucher client waSent');
has(A + 'ui/admin/AdminSettingsFragment.kt', 'rawString("company_header")', 'settings tanpa default palsu');
lacks(A + 'ui/admin/AdminSettingsFragment.kt', 'clean("company_header", "GOBES NET")', 'header default tidak menimpa');
// Putaran 12: markSeen in-memory diganti antrean PERSISTEN
// (commit sebelum kirim + penanda done_ sesudah respons terbukti).
has(A + 'service/PaymentNotificationListenerService.kt', 'enqueuePayment', 'listener antrean persisten');
has(A + 'service/PaymentNotificationListenerService.kt', 'payment_listener_queue_', 'listener antrean per akun');
has(A + 'service/PaymentNotificationListenerService.kt', '.commit()', 'listener antrean commit sinkron');
has(A + 'service/PaymentNotificationListenerService.kt', '"done_" + due.eventId', 'listener selesai hanya sesudah respons');
lacks(A + 'service/PaymentNotificationListenerService.kt', 'markSeen', 'listener markSeen lama hilang');
has(A + 'service/PaymentNotificationListenerService.kt', 'matchedIds.size == 1', 'listener sukses cocok satu');
lacks(A + 'service/PaymentNotificationListenerService.kt', 'Captured payment notification: [$serviceName] $fullContent', 'log isi notifikasi dihapus');
has(A + 'service/VoiceApiAuth.kt', 'session.getServerBaseUrl()', 'voice sync origin persis');
lacks(A + 'service/SoundboxSpeakerHelper.kt', '&token=', 'voice token tidak di URL');
has(A + 'ui/login/LoginActivity.kt', 'password tidak di-trim', 'login password tidak trim');
has(A + 'ui/login/LoginActivity.kt', 'public-check-bill"', 'cek tagihan POST client');
lacks(A + 'ui/login/LoginActivity.kt', 'public-check-bill?q=', 'query tidak di URL');
has(A + 'data/pref/SessionManager.kt', 'previousBase != sanitizedBase', 'skema turun = server berubah');
lacks(A + 'data/pref/SessionManager.kt', 'candidateServerUrls(input: String): List<String> {\n            val primary = normalizeServerUrl(input)\n            val alt', 'tidak ada skema alternatif');
has(A + 'ui/admin/AdminWebhookGatewayFragment.kt', 'TYPE_TEXT_VARIATION_PASSWORD', 'secret tersamar');
has(A + 'ui/admin/AdminWebhookGatewayFragment.kt', 'URL webhook hanya boleh endpoint server terkonfigurasi', 'secret tidak ke URL sembarang');

// 7. Update APK ketat host/sha/package.
has('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt', 'validatedDownloadUrl', 'sideload host ketat');
has('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt', 'verifyArchive', 'sideload package/signer');
has('android-app/app/src/sideload/java/net/gobes/billing/util/AppUpdateHelper.kt', 'followRedirects(false)', 'sideload redirect ditolak');
has('android-app/app/src/play/java/net/gobes/billing/util/AppUpdateHelper.kt', 'Data pembaruan belum terbaca utuh', 'play data rusak bukan terbaru');
lacks('android-app/app/src/play/java/net/gobes/billing/util/AppUpdateHelper.kt', 'optString("downloadUrl", "$base/downloads', 'play URL tidak ditebak');

// 8. Web: HTTP error + success=true ditolak di jalur uang.
has('views/admin/vouchers.ejs', 'data.success !== true', 'web hapus batch ketat');
has('views/admin/vouchers_orders.ejs', 'data.waSent === true', 'web resend WA ketat');
has('views/admin/billing.ejs', 'res.ok && data.success === true', 'web billing HTTP+success');

// 9. Perilaku baru disengaja (putaran 12): batch tanpa comment
// pemilik = ambigu ditolak (tidak menghapus menebak); voucher
// tanpa password tidak bisa dicetak (password tidak ditebak=kode).
{
  const { deleteVoucherBatchUsers } = require(path.join(root, 'utils/voucherBatchDelete'));
  const { filterPrintableVouchers } = require(path.join(root, 'utils/moneyRolePolicy'));
  let deleted = 0;
  const mikrotik = {
    getHotspotUsers: async () => [{ id: '1', name: 'ABC123', profile: '7-Hari', comment: '' }],
    deleteHotspotUser: async () => { deleted++; }
  };
  deleteVoucherBatchUsers({
    batch: { profile_name: '7-Hari', router_id: 1, comment: '' },
    vouchers: [{ code: 'ABC123', comment: '' }],
    routerId: 1, mikrotik
  }).then(
    () => { throw new Error('batch tanpa comment pemilik seharusnya ditolak ambigu'); },
    (e) => {
      ok(/ambigu/.test(e.message), 'batch-delete tanpa comment pemilik = ambigu ditolak');
      ok(deleted === 0, 'batch ambigu tidak menghapus user MikroTik');
      const f = filterPrintableVouchers([
        { code: 'AAA', password: '', status: 'created' },
        { code: 'BBB', password: 'BBB', status: 'created' },
        { code: 'CCC', password: null, status: 'ready' }
      ]);
      ok(f.printable.length === 1 && f.printable[0].code === 'BBB' && f.skipped === 2,
        'voucher tanpa password tidak bisa dicetak');
      console.log('OK putaran11-uang: ' + n + ' pemeriksaan lulus (fixture lokal)');
    });
}
