'use strict';
/* Audit putaran 30 TEKNISI (3 temuan).
   1) Reboot: requestReboot mengembalikan objek {ok,message};
      endpoint APK teknisi + pelanggan memeriksa truthiness
      objek, jadi {ok:false} tampil sukses palsu (pelanggan
      juga berhenti di token pertama). Bot Telegram memanggil
      rebootDevice yang tidak pernah ada = gagal palsu.
   2) SSID 5G: SSID utama 30-32 byte ditempeli "-5G" menjadi
      >32 byte dan ditolak modem; updateSSID/updatePassword
      mengembalikan true bila SATU parameter saja berhasil,
      jadi sukses parsial (satu band masih lama) dilaporkan
      sukses penuh ke teknisi/pelanggan/WA.
   3) WA SSID/password: dedupeKey tetap 'wifi-ssid:<id>' /
      'wifi-password:<id>' menelan perubahan nilai BERBEDA
      dalam jendela dedupe 10 menit; pelanggan tidak menerima
      sandi/SSID terbaru.
   Perbaikan: validasi SSID 32 byte + nama 5G selalu muat,
   hasil objek jujur per band {ok,partial,...} di semua
   pemanggil, dedupe berisi hash nilai kanonis + keadaan.
   Fungsional: customerDeviceService dgn ACS palsu terkendali.
   Sisanya statis terikat sumber. Kotlin statis, BUKAN
   HP/modem asli. Tanpa build/upload/live. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let n = 0;
function ok(cond, msg) { assert(cond, msg); n++; console.log('ok -', msg); }

// ── Stub ACS terkendali sebelum service dimuat ───────────────
const device = {
  _id: 'dev1', _tags: ['tag1'],
  InternetGatewayDevice: { LANDevice: { 1: { WLANConfiguration: {
    1: { SSID: { _value: 'Lama' }, KeyPassphrase: { _value: 'x' },
      PreSharedKey: { 1: { PreSharedKey: { _value: 'x' } } } },
    5: { SSID: { _value: 'Lama-5G' }, KeyPassphrase: { _value: 'x' } }
  } } } }
};
let posts = [];
let failWhen = () => false;
const fakeInstance = {
  get: async () => ({ data: [device] }),
  post: async (url, body) => {
    posts.push(body);
    if (body.name === 'setParameterValues' &&
        failWhen(body.parameterValues[0][0], body.parameterValues[0][1])) {
      throw new Error('modem menolak parameter');
    }
    return { data: {} };
  }
};
function stub(rel, exportsObj) {
  const resolved = require.resolve(path.join(root, rel));
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}
stub('config/database.js', {
  prepare: () => ({ get: () => null, run: () => ({}) }) });
stub('config/logger.js', { logger: {
  warn() {}, info() {}, error() {}, debug() {} } });
stub('config/settingsManager.js', {
  getSetting: (k, d) => d, getSettingsWithCache: () => ({}) });
stub('services/auditTrailService.js', { logAuditTrail() {} });
stub('config/genieacs.js', {
  getAllACSServers: () => [{ id: 'legacy' }],
  createAxiosInstance: () => fakeInstance,
  getACSServer: () => ({ id: 'legacy' }) });

const cd = require('../services/customerDeviceService');
// Jeda 3 detik sesudah task diterima dipercepat khusus tes.
const realSetTimeout = setTimeout;
global.setTimeout = (fn, _ms, ...a) => realSetTimeout(fn, 0, ...a);

(async () => {
  // ── #2 validasi byte + nama 5G ─────────────────────────────
  ok(cd.validateWifiSsid('a'.repeat(32)).ok === true &&
     cd.validateWifiSsid('a'.repeat(33)).ok === false &&
     cd.validateWifiSsid('a'.repeat(33)).message.includes('33 byte'),
    '#2 SSID 32 byte diterima, 33 byte ditolak dgn hitungan byte');
  ok(cd.validateWifiSsid('é'.repeat(16)).ok === true &&
     cd.validateWifiSsid('é'.repeat(17)).ok === false,
    '#2 SSID multibyte dihitung byte UTF-8, bukan karakter');
  ok(cd.validateWifiSsid('Nama\nWiFi').ok === false &&
     cd.validateWifiSsid('   ').ok === false,
    '#2 SSID karakter kontrol/kosong ditolak');
  ok(cd.fiveGSsidFor('GobesNet') === 'GobesNet-5G' &&
     cd.fiveGSsidFor('a'.repeat(29)) === 'a'.repeat(29) + '-5G',
    '#2 SSID pendek: nama 5G tetap <ssid>-5G seperti semula');
  for (const ssid of ['a'.repeat(30), 'a'.repeat(32), 'é'.repeat(16),
      'WiFi Keluarga Besar Sekali!!']) {
    const five = cd.fiveGSsidFor(ssid);
    ok(cd.wifiSsidByteLength(five) <= 32 && five.endsWith('-5G') &&
       !five.includes('�'),
      `#2 nama 5G muat 32 byte utuh: "${five}" (${cd.wifiSsidByteLength(five)} byte)`);
  }

  // SSID tidak sah tidak menyentuh modem sama sekali.
  posts = []; failWhen = () => false;
  let r = await cd.updateSSID('tag1', 'a'.repeat(33));
  ok(r.ok === false && r.partial === false && posts.length === 0 &&
     r.message.includes('32 byte'),
    '#2 SSID >32 byte ditolak sebelum task apa pun dikirim');

  // ── #2 sukses parsial SSID jujur ───────────────────────────
  posts = [];
  failWhen = p => p.includes('WLANConfiguration.5.');
  r = await cd.updateSSID('tag1', 'a'.repeat(32));
  const sent5g = posts.filter(b => b.name === 'setParameterValues')
    .map(b => b.parameterValues[0])
    .find(pv => pv[0].includes('WLANConfiguration.5.'));
  ok(r.ok === false && r.partial === true &&
     JSON.stringify(r.appliedBands) === '["2.4GHz"]' &&
     JSON.stringify(r.failedBands) === '["5GHz"]' &&
     r.mainApplied === true && r.message.includes('sebagian') &&
     r.message.includes('5GHz'),
    '#2 SSID 2.4GHz ok + 5GHz gagal = parsial jujur, bukan sukses penuh');
  ok(sent5g && cd.wifiSsidByteLength(sent5g[1]) <= 32 &&
     r.ssid5g === sent5g[1],
    '#2 nilai 5G yang dikirim ke modem <=32 byte dan dilaporkan apa adanya');

  posts = []; failWhen = p => p.includes('WLANConfiguration.1.');
  r = await cd.updateSSID('tag1', 'Baru');
  ok(r.ok === false && r.partial === true && r.mainApplied === false &&
     JSON.stringify(r.appliedBands) === '["5GHz"]',
    '#2 SSID utama gagal + 5GHz ok = parsial, DB utama tidak boleh ditimpa');

  posts = []; failWhen = () => false;
  r = await cd.updateSSID('tag1', 'Baru');
  ok(r.ok === true && r.partial === false && r.ssid5g === 'Baru-5G' &&
     r.appliedBands.length === 2,
    '#2 SSID kedua band ok = sukses penuh');

  posts = []; failWhen = () => true;
  r = await cd.updateSSID('tag1', 'Baru');
  ok(r.ok === false && r.partial === false && r.appliedBands.length === 0,
    '#2 SSID semua band gagal = gagal, bukan parsial');

  // ── #2 sukses parsial password sama ────────────────────────
  posts = []; failWhen = p => p.includes('WLANConfiguration.5.');
  r = await cd.updatePassword('tag1', 'sandiBaru123');
  ok(r.ok === false && r.partial === true &&
     JSON.stringify(r.appliedBands) === '["2.4GHz"]' &&
     JSON.stringify(r.failedBands) === '["5GHz"]' &&
     r.message.includes('Password WiFi berhasil sebagian'),
    '#2 password 2.4GHz ok + 5GHz gagal = parsial jujur (band 5G sandi lama)');

  // KeyPassphrase/PreSharedKey jalur alternatif band sama:
  // satu ditolak, satu diterima, 5G diterima = sukses penuh.
  posts = [];
  failWhen = p => p.includes('WLANConfiguration.1.KeyPassphrase');
  r = await cd.updatePassword('tag1', 'sandiBaru123');
  ok(r.ok === true && r.partial === false,
    '#2 password jalur alternatif satu band: satu parameter diterima = band berubah');

  posts = []; failWhen = () => false;
  r = await cd.updatePassword('tag1', 'x'.repeat(64));
  ok(r.ok === false && posts.length === 0,
    '#2 password >63 ditolak service sebelum menyentuh modem');

  // ── #3 dedupe hash nilai ───────────────────────────────────
  const k1 = cd.wifiChangeDedupeKey('password', 7, 'sandiSatu123', 'full');
  ok(k1 === cd.wifiChangeDedupeKey('password', 7, '  sandiSatu123  ', 'full'),
    '#3 dedupe nilai sama (kanonis trim) = kunci sama, anti-spam tetap jalan');
  ok(k1 !== cd.wifiChangeDedupeKey('password', 7, 'sandiDua1234', 'full'),
    '#3 dedupe sandi BERBEDA = kunci berbeda, WA terbaru tidak tertelan');
  ok(k1 !== cd.wifiChangeDedupeKey('password', 7, 'sandiSatu123', 'partial:5GHz'),
    '#3 dedupe parsial vs penuh nilai sama = kunci berbeda (susulan terkirim)');
  ok(!k1.includes('sandiSatu123') &&
     /^wifi-password:7:[0-9a-f]{16}$/.test(k1),
    '#3 kunci dedupe hash, sandi mentah tidak bocor ke kunci/log');
  ok(cd.wifiChangeDedupeKey('ssid', 7, 'NamaSatu', 'full') !==
     cd.wifiChangeDedupeKey('ssid', 7, 'NamaDua', 'full') &&
     cd.wifiChangeDedupeKey('ssid', 7, 'NamaSatu', 'full') !==
     cd.wifiChangeDedupeKey('ssid', 8, 'NamaSatu', 'full'),
    '#3 dedupe SSID berbeda/pelanggan berbeda = kunci berbeda');

  // ── #1 reboot objek truthy (cermin + statis) ───────────────
  ok(Boolean({ ok: false, message: 'gagal' }) === true &&
     ({ ok: false }.ok === true) === false,
    '#1 cermin: objek {ok:false} truthy, pemeriksaan wajib .ok === true');
  const api = read('routes/customerAPI.js');
  const techReboot = api.slice(
    api.indexOf("router.post('/app/tech/tr069/device/reboot'"),
    api.indexOf("router.post('/app/tech/tr069/device/reboot'") + 1200);
  ok(techReboot.includes('const result = await customerDevice.requestReboot(tag)') &&
     techReboot.includes('result && result.ok === true') &&
     !techReboot.includes('const ok = await customerDevice.requestReboot'),
    '#1 reboot APK teknisi memeriksa result.ok, gagal tampil gagal');
  const custReboot = api.slice(api.indexOf("router.post('/wifi/reboot'"),
    api.indexOf("router.post('/wifi/reboot'") + 1400);
  ok(custReboot.includes('result = await customerDevice.requestReboot(token)') &&
     custReboot.includes('if (result && result.ok === true) break;') &&
     !custReboot.includes('ok = await customerDevice.requestReboot'),
    '#1 reboot pelanggan memeriksa .ok dan lanjut token berikutnya bila gagal');
  const tg = read('services/telegramBot.js');
  ok(!tg.includes('rebootDevice(') &&
     tg.includes('customerDevice.requestReboot(targetTag)') &&
     tg.includes('result.ok === true'),
    '#1 sapu kelas: bot Telegram reboot fungsi nyata + cek .ok');

  // ── Sapu kelas statis semua pemanggil ──────────────────────
  const files = ['routes/customerAPI.js', 'routes/techPortal.js',
    'routes/adminPortal.js', 'routes/acsPortal.js',
    'routes/customerPortal.js', 'services/adminAiTools.js',
    'services/telegramBot.js', 'services/whatsappBot.mjs'];
  let dedupeUses = 0;
  for (const f of files) {
    const src = read(f);
    dedupeUses += (src.match(/wifiChangeDedupeKey\(/g) || []).length;
    ok(!src.includes("'wifi-ssid:' +") && !src.includes("'wifi-password:' +"),
      `#3 ${f}: tidak ada dedupe tetap per pelanggan`);
    ok(!/const ok = await (customerDevice\.)?(updateSSID|updatePassword)/.test(src) &&
       !/\bok = await (customerDevice\.)?(updateSSID|updatePassword)/.test(src),
      `#2 ${f}: hasil SSID/password tidak lagi dibaca sebagai boolean`);
    ok(src.includes('partial'),
      `#2 ${f}: hasil parsial diteruskan jujur ke pemakai`);
  }
  ok(dedupeUses >= 11,
    `#3 semua 11 jalur WA SSID/password memakai dedupe hash nilai (${dedupeUses})`);
  ok(api.includes("success: result.ok === true") &&
     api.includes('partial: true') &&
     api.includes('customerDevice.wifiPartialNote(result)'),
    '#2 API teknisi+pelanggan: parsial success:false + catatan WA per band');

  // ── Kotlin statis ──────────────────────────────────────────
  const tr069 = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechTr069Fragment.kt');
  ok((tr069.match(/strictStr\(resJson, "message"\)/g) || []).length >= 3,
    '#2 APK teknisi menampilkan pesan server SSID/password/reboot (termasuk parsial)');
  const ops = read('android-app/app/src/main/java/net/gobes/billing/ui/tech/TechOpsFragment.kt');
  const home = read('android-app/app/src/main/java/net/gobes/billing/ui/home/HomeFragment.kt');
  ok(ops.includes('ssid.toByteArray(Charsets.UTF_8).size > 32') &&
     home.includes('newSsid.toByteArray(Charsets.UTF_8).size > 32'),
    '#2 APK TechOps + pelanggan validasi SSID 32 byte sebelum kirim');
  ok(ops.includes('password.length !in 8..63') &&
     home.includes('newPass.length !in 8..63'),
    '#2 APK TechOps + pelanggan password kanonis 8-63');

  global.setTimeout = realSetTimeout;
  console.log(`\nSEMUA LULUS audit30 teknisi (${n} pemeriksaan). ` +
    'Fungsional ACS palsu + statis; Kotlin/modem/HP asli belum terbukti.');
})().catch(e => { console.error(e); process.exit(1); });
