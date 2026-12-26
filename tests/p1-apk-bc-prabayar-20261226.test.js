'use strict';
/* P1 26 Des 2026 (172008 v174): antrean pembayaran APK tidak
   tertahan tanpa jadwal + tidak head-of-line blocking, BC28
   jalan lewat gateway aktif (Baileys/Fonnte/Meta) dengan gambar
   QRIS, prabayar dikejar tick per jam/startup sesudah expired_at.
   Fixture saja: fetch/settings/DB di-stub, tanpa WA/BC/isolir/
   bayar live. Jalankan:
   node tests/p1-apk-bc-prabayar-20261226.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
let n = 0;
const ok = (c, label) => { assert.ok(c, label); n++; console.log('ok -', label); };
const eq = (a, b, label) => { assert.strictEqual(a, b, label); n++; console.log('ok -', label); };

/* ---------- Stub settings/DB/waGuard + fetch tangkapan ---------- */
const settings = {
  whatsapp_enabled: true,
  wa_gateway_type: 'fonnte',
  fonnte_token: 'token-fixture',
  fonnte_api_url: 'https://api.fonnte.com/send',
  fonnte_country_code: '62',
  meta_phone_number_id: '1234567890',
  meta_access_token: 'token-meta-fixture',
  meta_business_phone: '6281200000000',
};
const dbStub = {
  prepare: () => ({ get: () => null, all: () => [], run: () => ({ changes: 1 }) }),
  getAppSetting: (k, d = null) => d,
  saveAppSetting: () => {},
};
const waGuardStub = {
  run: async (opts, fn) => fn(),
  normalizeRecipientRole: (r) => String(r || '').trim().toLowerCase(),
  normalizeCategory: (c) => String(c || '').trim().toLowerCase(),
  heldError: (reason) => new Error('WA_GUARD_HELD: ' + reason),
  uncertainError: (e) => { e.code = 'WA_SEND_UNCERTAIN'; e.uncertain = true; return e; },
  isUncertainError: (e) => Boolean(e && e.uncertain),
};
const origLoad = Module._load;
Module._load = function (request) {
  if (/(^|\/)config\/database$/.test(request)) return dbStub;
  if (/(^|\/)config\/settingsManager$/.test(request)) {
    return { getSetting: (k, d) => (k in settings ? settings[k] : d) };
  }
  if (/(^|\/)config\/logger$/.test(request)) {
    return { logger: { info() {}, warn() {}, error() {} } };
  }
  if (/utils\/waGuard$/.test(request)) return waGuardStub;
  if (/bruteUnblockService$/.test(request)) {
    return { bruteAlertHintText: (t) => t, isBukaAdminRole: () => false };
  }
  return origLoad.apply(this, arguments);
};

const fetchCalls = [];
let fetchResponder = null;
global.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url: String(url), opts });
  return fetchResponder(String(url), opts);
};
const jsonRes = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => body,
});

const wa = require('../services/whatsappService');
const isolir = require('../utils/isolirSchedule');
const qrisJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const bcText = 'Assalamualaikum, selamat pagi, Kak Fixture.\n' +
  'Tagihan bulan depan Rp 150.000, nominal QRIS Rp 150.123. ' +
  'Silakan scan gambar QRIS terlampir.';

(async () => {
  /* ---------- (7) BC gambar QRIS via Fonnte ---------- */
  settings.wa_gateway_type = 'fonnte';
  fetchCalls.length = 0;
  fetchResponder = async () => jsonRes({ status: true, id: ['fonnte-1'] });
  const rFonnte = await wa.sendWhatsAppMessage('081200000001', bcText, {
    category: 'broadcast', dedupeKey: 'broadcast28:fixture:fonnte',
    recipientRole: 'customer', customerName: 'Fixture',
    customerContext: 'billing', image: qrisJpg, requireImage: true,
    filename: 'qris.jpg',
  });
  eq(rFonnte.sent, true, 'Fonnte BC terkirim');
  eq(rFonnte.gateway, 'fonnte', 'Fonnte BC lewat gateway fonnte');
  eq(rFonnte.imageSent, true, 'Fonnte BC gambar QRIS ikut terkirim');
  eq(fetchCalls.length, 1, 'Fonnte BC satu panggilan API');
  ok(fetchCalls[0].opts.body instanceof FormData,
    'Fonnte gambar dikirim multipart form-data');
  const filePart = fetchCalls[0].opts.body.get('file');
  ok(filePart && filePart.size === qrisJpg.length,
    'Fonnte parameter file berisi buffer QRIS persis');
  ok(String(fetchCalls[0].opts.body.get('message')).includes('150.123'),
    'Fonnte caption memuat nominal QRIS persis');

  /* ---------- (7) BC gambar QRIS via Meta, caption pendek ---------- */
  settings.wa_gateway_type = 'meta';
  fetchCalls.length = 0;
  fetchResponder = async (url) => url.endsWith('/media')
    ? jsonRes({ id: 'media-fixture-1' })
    : jsonRes({ messages: [{ id: 'meta-msg-1' }] });
  const rMeta = await wa.sendWhatsAppMessage('081200000001', bcText, {
    category: 'broadcast', dedupeKey: 'broadcast28:fixture:meta',
    recipientRole: 'customer', customerName: 'Fixture',
    customerContext: 'billing', image: qrisJpg, requireImage: true,
    filename: 'qris.jpg',
  });
  eq(rMeta.sent, true, 'Meta BC terkirim');
  eq(rMeta.imageSent, true, 'Meta BC gambar QRIS ikut terkirim');
  eq(fetchCalls.length, 2, 'Meta BC upload media lalu kirim image');
  ok(fetchCalls[0].url.endsWith('/1234567890/media'),
    'Meta upload ke /{phone-id}/media');
  ok(fetchCalls[0].opts.body instanceof FormData &&
    fetchCalls[0].opts.body.get('file').size === qrisJpg.length,
    'Meta upload multipart berisi buffer QRIS');
  const metaPayload = JSON.parse(fetchCalls[1].opts.body);
  eq(metaPayload.type, 'image', 'Meta pesan type=image');
  eq(metaPayload.image.id, 'media-fixture-1', 'Meta image memakai media id upload');
  ok(metaPayload.image.caption.includes('150.123'),
    'Meta caption memuat nominal QRIS persis');

  /* ---------- (7) Meta caption >1024: teks utuh + gambar ---------- */
  const longText = bcText + '\n' + 'Rincian fixture. '.repeat(90);
  ok(longText.length > 1024, 'fixture teks BC melebihi caption Meta 1024');
  fetchCalls.length = 0;
  let msgSeq = 0;
  fetchResponder = async (url) => url.endsWith('/media')
    ? jsonRes({ id: 'media-fixture-2' })
    : jsonRes({ messages: [{ id: 'meta-msg-' + (++msgSeq) }] });
  const rMetaLong = await wa.sendWhatsAppMessage('081200000001', longText, {
    category: 'broadcast', recipientRole: 'customer',
    customerName: 'Fixture', customerContext: 'billing',
    image: qrisJpg, requireImage: true,
  });
  eq(rMetaLong.imageSent, true, 'Meta teks panjang gambar tetap terkirim');
  eq(fetchCalls.length, 3, 'Meta teks panjang: upload + teks + gambar');
  const textPayload = JSON.parse(fetchCalls[1].opts.body);
  eq(textPayload.type, 'text', 'Meta teks panjang dikirim sebagai teks');
  ok(textPayload.text.body.length >= longText.length,
    'Meta teks tagihan tidak dipotong caption');
  const imgPayload = JSON.parse(fetchCalls[2].opts.body);
  eq(imgPayload.type, 'image', 'Meta gambar menyusul sesudah teks');
  ok(imgPayload.image.caption.length <= 1024,
    'Meta caption gambar pendek dalam batas 1024');

  /* ---------- (7) Meta upload gagal: proven, belum ada pesan ---------- */
  fetchCalls.length = 0;
  fetchResponder = async () => jsonRes(
    { error: { message: 'upload ditolak fixture' } }, 400);
  let uploadErr = null;
  try {
    await wa.sendWhatsAppMessage('081200000001', bcText, {
      category: 'broadcast', recipientRole: 'customer',
      customerName: 'Fixture', customerContext: 'billing',
      image: qrisJpg, requireImage: true,
    });
  } catch (e) { uploadErr = e; }
  ok(uploadErr && uploadErr.provenFailed === true,
    'Meta upload gagal = provenFailed (aman dicoba lagi)');
  eq(fetchCalls.length, 1, 'Meta upload gagal: tidak ada pesan terkirim');

  /* ---------- (7) Gambar kosong ditolak jujur, tanpa fetch ---------- */
  settings.wa_gateway_type = 'fonnte';
  fetchCalls.length = 0;
  let emptyErr = null;
  try {
    await wa.sendWhatsAppMessage('081200000001', bcText, {
      category: 'broadcast', recipientRole: 'customer',
      customerName: 'Fixture', image: Buffer.alloc(0), requireImage: true,
    });
  } catch (e) { emptyErr = e; }
  ok(emptyErr, 'gambar kosong ditolak, bukan diklaim terkirim');
  eq(fetchCalls.length, 0, 'gambar kosong tidak memanggil gateway');

  /* ---------- (6) Prabayar habis siang dikejar tick per jam ---------- */
  const wall = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s);
  eq(isolir.prepaidIsolationDue(
    { now: wall(2027, 1, 2, 11, 59), expiredAt: '2027-01-02 12:00:00' }),
    false, 'prabayar 11.59 sebelum expired 12.00 WIB: tidak dini');
  eq(isolir.prepaidIsolationDue(
    { now: wall(2027, 1, 2, 12, 15), expiredAt: '2027-01-02 12:00:00' }),
    true, 'prabayar habis 12.00 dikejar tick 12.15 hari sama');
  eq(isolir.prepaidIsolationDue(
    { now: wall(2027, 1, 2, 23, 59, 58), expiredAt: '2027-01-02' }),
    false, 'prabayar tanggal saja belum habis 23.59.58 WIB');
  eq(isolir.prepaidIsolationDue(
    { now: wall(2027, 1, 3, 0, 15), expiredAt: '2027-01-02' }),
    true, 'prabayar tanggal saja dikejar tick 00.15, bukan 02.00');
  {
    const cron = read('services/cronService.js');
    ok(cron.includes("scheduleJob('15 * * * *', () => runAutoIsolate('catchup'))"),
      'cron catchup isolir tick per jam menit 15');
    ok(cron.includes("setTimeout(() => runAutoIsolate('catchup'), 90000)"),
      'cron catchup isolir juga jalan saat startup');
    ok(cron.includes("mode === 'catchup'") &&
      cron.includes('await runAutoIsolateInner(mode)'),
      'catchup menilai prabayar+pascabayar satu putaran');
    ok(!cron.includes("await runAutoIsolateInner('postpaid');\n      } else"),
      'catchup tidak lagi hanya pascabayar');
  }

  /* ---------- (7) Gerbang BC28 tetap: 28 09.00, recheck, dedupe ---------- */
  {
    const cron = read('services/cronService.js');
    ok(!cron.includes("gatewayType !== 'baileys'"),
      'BC28 tidak lagi ditahan total bila gateway bukan Baileys');
    ok(cron.includes("scheduleJob('0 9 * * *', runBroadcastOnce)"),
      'BC28 jadwal utama tetap 09.00');
    ok(cron.includes('broadcastDecision') &&
      cron.includes('runBroadcastSendGuarded'),
      'BC28 gerbang tanggal/baseline + cek ulang dalam antrean tetap');
    ok(cron.includes('broadcastRecheckDecision') &&
      cron.includes('no_broadcast_tagihan'),
      'BC28 centang Jangan-di-BC dicek ulang sebelum kirim');
    ok(cron.includes('requireImage: true') &&
      cron.includes('ok.imageSent !== true'),
      'BC28 wajib gambar QRIS terbukti terkirim sebelum ditandai sent');
    ok(cron.includes("claimBroadcastRecipient") &&
      cron.includes('broadcast_send_log'),
      'BC28 claim persisten/dedupe penerima tetap');
  }

  /* ---------- (4)(5) Antrean APK: jadwal bangun + skip macet ---------- */
  {
    const listener = read(
      'android-app/app/src/main/java/net/gobes/billing/service/' +
      'PaymentNotificationListenerService.kt');
    const policy = read(
      'android-app/app/src/main/java/net/gobes/billing/service/' +
      'PaymentGatewayPolicy.kt');
    const serverCfg = read(
      'android-app/app/src/main/java/net/gobes/billing/ui/server/' +
      'ServerConfigActivity.kt');
    ok(listener.includes('heldRetryDelayMs(waits)') &&
      listener.includes('scheduleQueueRetry(snapshot.scope'),
      'APK HELD secret kosong dijadwalkan bangun lagi (backoff)');
    ok(listener.includes(
      'processQueue(snapshotOf(CustomerApplication.sessionManager))'),
      'APK retry terjadwal memakai snapshot/alamat terkini');
    ok(listener.includes('activeSnapshot = current') &&
      listener.includes('sendWebhookPayload(activeSnapshot'),
      'APK item berikut memakai preset/secret terkini');
    ok(listener.includes('PaymentGatewayPolicy.dueIndex') &&
      listener.includes('head-of-line blocking'),
      'APK item macet backoff dilewati, item belakang lanjut');
    ok(!listener.includes(
      'berhenti agar\n                    // attempts semua item tidak terbakar'),
      'APK tidak lagi berhenti total sesudah satu item gagal');
    ok(policy.includes('fun dueIndex') &&
      policy.includes('fun heldRetryDelayMs') &&
      policy.includes('fun shouldWakeQueueAfterServerSave'),
      'policy antrean APK: dueIndex + held backoff + wake preset');
    ok(serverCfg.includes('shouldWakeQueueAfterServerSave') &&
      serverCfg.includes('wakeQueue()'),
      'APK simpan server/ganti preset membangunkan antrean');
  }

  console.log(`\n${n} assertions lulus.`);
})().catch((e) => { console.error(e); process.exit(1); });
