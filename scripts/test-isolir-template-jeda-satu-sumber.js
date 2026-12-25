'use strict';
/* Fixture audit live 130237/133354: template isolir {{qris_qr}} dobel/
   kalimat rusak/nominal dobel/kontradiktif + jeda BC Broadcast/
   Pengaturan satu sumber. Tanpa WA/BC/isolir/pembayaran asli. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let n = 0;
function ok(cond, label) {
  n++;
  if (!cond) throw new Error('GAGAL: ' + label);
  console.log('ok -', label);
}
const count = (s, re) => (String(s).match(re) || []).length;

// Ekstrak fungsi murni whatsappService tanpa memuat dependensi.
const wa = read('services/whatsappService.js');
const start = wa.indexOf('const DEFAULT_ISOLIR_TEMPLATE');
const end = wa.indexOf('const INDONESIAN_MONTH_NAMES');
const ctx = { ticketGreeting: require('../utils/ticketGreeting') };
vm.createContext(ctx);
vm.runInContext(wa.slice(start, end) +
  '\nthis.normalizeIsolirTemplate = normalizeIsolirTemplate;' +
  '\nthis.renderIsolirTemplate = renderIsolirTemplate;' +
  '\nthis.DEFAULT_ISOLIR_TEMPLATE = DEFAULT_ISOLIR_TEMPLATE;', ctx);

const liveTemplate = [
  'Yth. Pelanggan {{nama}},',
  '',
  'Layanan internet Anda (Paket {{paket}}) saat ini ditangguhkan (Terisolir) karena belum melunasi tagihan sebesar *Rp {{tagihan}}*.',
  '',
  'Silakan scan QRIS terlampir untuk melakukan pembayaran:',
  '{{qris_qr}}',
  '',
  'Portal pelanggan: {{link}}',
  '',
  'Terima kasih.'
].join('\n');
const normalized = ctx.normalizeIsolirTemplate(liveTemplate);
ok(count(normalized, /\{\{qris_qr\}\}/g) === 1 &&
   !/Silakan scan QRIS terlampir/i.test(normalized),
  'isolir: instruksi QRIS + {{qris_qr}} diringkas satu baris');
ok(count(normalized, /Portal pelanggan:/g) === 1,
  'isolir: baris portal satu saja');

const rendered = ctx.renderIsolirTemplate(liveTemplate, {
  nama: 'Budi', paket: '10 Mbps', tagihan: '150.000',
  qrisNominal: '150.123', qrisKode: '123',
  link: 'https://www.gobes.my.id/customer/login', qrisAttached: true
});
ok(count(rendered, /QRIS terlampir/g) === 1 &&
   rendered.includes('Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.'),
  'render isolir: satu kalimat QRIS utuh, tidak dobel');
ok(count(rendered, /customer\/login/g) === 1,
  'render isolir: link portal tampil sekali');
ok(rendered.includes('tagihan sebesar *Rp 150.000*') &&
   !rendered.includes('150.123'),
  'render isolir: {{tagihan}} total tunggakan, bukan nominal unik');
ok(!rendered.includes('{{'), 'render isolir: tanpa variabel mentah');

const fallback = ctx.renderIsolirTemplate(liveTemplate, {
  nama: 'Budi', paket: '10 Mbps', tagihan: '150.000',
  link: 'https://www.gobes.my.id/customer/login', qrisAttached: false
});
ok(fallback.includes('melalui portal pelanggan di bawah ini') &&
   count(fallback, /customer\/login/g) === 1,
  'render isolir gagal QRIS: arahan portal, link tetap sekali');

// Nominal dobel/kontradiktif: kedua nominal tampil berlabel beda,
// konteks tagihan sebesar tidak memakai nominal unik.
const doubleNominal = liveTemplate.replace(
  'Portal pelanggan: {{link}}',
  '💰 *Nominal:* Rp {{qris_nominal}}\n\nPortal pelanggan: {{link}}');
const normDouble = ctx.normalizeIsolirTemplate(doubleNominal);
ok(normDouble.includes('Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}'),
  'isolir: nominal QRIS berlabel kode unik, beda dari total tagihan');
const contradictory = ctx.normalizeIsolirTemplate(
  'belum melunasi tagihan sebesar *Rp {{qris_nominal}}*.\n{{qris_qr}}\nPortal pelanggan: {{link}}');
ok(contradictory.includes('tagihan sebesar *Rp {{tagihan}}*'),
  'isolir: tagihan sebesar memakai {{tagihan}}');
const scanAmount = ctx.normalizeIsolirTemplate(
  'Silakan scan QRIS sebesar Rp {{tagihan}}.\nPortal pelanggan: {{link}}');
ok(scanAmount.includes('Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}') && count(scanAmount, /\{\{qris_qr\}\}/g) === 1,
  'isolir: scan QRIS sebesar memakai nominal unik, instruksi tidak dobel');

// Pola live persis audit 133354: tagihan + qris_nominal berdampingan
// tanpa label, qris_qr kedua di kalimat WAJIB/link berikut, link
// portal tampil lagi sebagai baris portal, ajakan bukti transfer.
// Normalisasi tampil wajib: portal satu berlabel, tagihan sekali
// tidak menggantung, qris_nominal berlabel kode unik, idempoten.
const liveExact = [
  'Yth. Pelanggan {{nama}},',
  '',
  'Layanan internet Anda (Paket {{paket}}) saat ini ditangguhkan (Terisolir) karena belum melunasi tagihan sebesar *Rp {{tagihan}} {{qris_nominal}}*.',
  '',
  'Silakan scan QRIS terlampir untuk melakukan pembayaran:',
  '{{qris_qr}}',
  '',
  'Pembayaran WAJIB dilakukan melalui {{qris_qr}} di link berikut:',
  '{{link}}',
  '',
  'Portal pelanggan: {{link}}',
  '',
  'Jika sudah membayar, kirim bukti transfer ke admin.',
  '',
  'Terima kasih.'
].join('\n');
for (const [label, tpl] of [
  ['link', liveExact],
  ['link_portal', liveExact.replace('\n{{link}}\n', '\n{{link_portal}}\n')],
  ['kalimat portal', liveExact.replace(
    'Pembayaran WAJIB dilakukan melalui {{qris_qr}} di link berikut:\n{{link}}',
    'Pembayaran WAJIB dilakukan melalui portal pelanggan di link berikut:\n{{link_portal}}')]
]) {
  const norm = ctx.normalizeIsolirTemplate(tpl);
  ok(count(norm, /\{\{tagihan\}\}/g) === 1 &&
     norm.includes('tagihan sebesar *Rp {{tagihan}}*.') &&
     !norm.includes('{{tagihan}} {{tagihan}}'),
    `pola live ${label}: tagihan sekali, tidak dobel menggantung`);
  ok(count(norm, /\{\{qris_nominal\}\}/g) === 1 &&
     norm.includes('💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}') &&
     norm.indexOf('{{qris_qr}}') < norm.indexOf('Nominal QRIS'),
    `pola live ${label}: qris_nominal berlabel sesudah qris_qr`);
  ok(count(norm, /\{\{qris_qr\}\}/g) === 1 &&
     count(norm, /\{\{link(?:_portal)?\}\}/g) === 1 &&
     count(norm, /Portal pelanggan:/g) === 1 &&
     !/WAJIB|link berikut|bukti transfer/i.test(norm),
    `pola live ${label}: portal satu berlabel, tanpa sisa menggantung`);
  ok(ctx.normalizeIsolirTemplate(norm) === norm,
    `pola live ${label}: normalisasi idempoten tampil/simpan`);
  const rend = ctx.renderIsolirTemplate(tpl, {
    nama: 'Budi', paket: '10 Mbps', tagihan: '150.000',
    qrisNominal: '150.123', qrisKode: '123',
    link: 'https://www.gobes.my.id/customer/login', qrisAttached: true
  });
  ok(count(rend, /150\.000/g) === 1 && count(rend, /150\.123/g) === 1 &&
     count(rend, /customer\/login/g) === 1 &&
     count(rend, /QRIS terlampir/g) === 1 && !rend.includes('{{'),
    `pola live ${label}: render nominal/portal/QRIS masing-masing sekali`);
}

// Preset/default bersih.
ok(count(ctx.DEFAULT_ISOLIR_TEMPLATE, /\{\{qris_qr\}\}/g) === 1 &&
   count(ctx.DEFAULT_ISOLIR_TEMPLATE, /Portal pelanggan:/g) === 1,
  'isolir: template bawaan bersih');
const tmplView = read('views/admin/whatsapp_templates.ejs');
ok(!tmplView.includes('QRIS terlampir untuk melakukan pembayaran:\\n{{qris_qr}}') &&
   tmplView.includes('tanpa mengulang link portal'),
  'isolir: preset + label halaman template bersih');

// Satu jalur tampil/simpan/render.
const admin = read('routes/adminPortal.js');
ok(admin.includes('normalizeIsolirTemplate(db.getAppSetting(\'whatsapp_isolir_message\'') &&
   admin.includes("db.saveAppSetting('whatsapp_isolir_message', whatsappService.normalizeIsolirTemplate("),
  'isolir: tampil + simpan template ternormalisasi');
const custSvc = read('services/customerService.js');
ok(custSvc.includes('renderIsolirTemplate(template, {') &&
   custSvc.includes('tagihan: tagihanStr') &&
   custSvc.includes('qrisNominal: qrisNominalStr') &&
   !custSvc.includes('QRIS terlampir (gambar).\\n🌐 Portal Pelanggan'),
  'isolir: kirim satu jalur render, nominal tidak dicampur');
const custApi = read('routes/customerAPI.js');
ok(custApi.includes('normalizeIsolirTemplate(') &&
   !custApi.includes('QRIS terlampir (gambar) pada pesan isolir'),
  'isolir: API template ternormalisasi, qris_qr tanpa portal dobel');

// Jeda BC satu sumber: helper settingsManager dipakai semua permukaan.
const sm = read('config/settingsManager.js');
const smCtx = {};
vm.createContext(smCtx);
const fnStart = sm.indexOf('function normalizeBroadcastDelaySeconds');
const fnEnd = sm.indexOf('function getSettingsByKeys');
vm.runInContext(sm.slice(fnStart, fnEnd) +
  '\nthis.normalizeBroadcastDelaySeconds = normalizeBroadcastDelaySeconds;', smCtx);
ok(smCtx.normalizeBroadcastDelaySeconds(1) === 15 &&
   smCtx.normalizeBroadcastDelaySeconds(15) === 15 &&
   smCtx.normalizeBroadcastDelaySeconds(60) === 60 &&
   smCtx.normalizeBroadcastDelaySeconds(120) === 60 &&
   smCtx.normalizeBroadcastDelaySeconds('abc') === 15,
  'jeda BC: clamp satu helper 15-60 detik');
ok(admin.includes('broadcastDelay: getBroadcastDelaySeconds()') &&
   admin.includes('settings.whatsapp_broadcast_delay = getBroadcastDelaySeconds()') &&
   admin.includes('saveBroadcastDelaySeconds(customDelay)') &&
   admin.includes('normalizeBroadcastDelaySeconds(req.body.delay)') &&
   admin.includes('normalizeBroadcastDelaySeconds(newSettings.whatsapp_broadcast_delay)'),
  'jeda BC: Broadcast manual/otomatis + Pengaturan baca/tulis satu helper');
const broadcastView = read('views/admin/broadcast.ejs');
ok(count(broadcastView, /value="<%= broadcastDelay %>"/g) === 2 &&
   !broadcastView.includes("getSetting('whatsapp_broadcast_delay'"),
  'jeda BC: dua input Broadcast nilai satu sumber');
ok(read('views/admin/settings.ejs').includes('value="<%= settings.whatsapp_broadcast_delay %>"') &&
   broadcastView.includes('Satu sumber dengan Pengaturan') &&
   read('views/admin/settings.ejs').includes('Satu sumber dengan halaman Broadcast'),
  'jeda BC: Pengaturan sinkron + label satu sumber');
ok(read('services/cronService.js').includes('getBroadcastDelaySeconds() * 1000') &&
   read('utils/waGuard.js').includes('.getBroadcastDelaySeconds() * 1000'),
  'jeda BC: cron + waGuard membaca sumber yang sama');
ok(!/whatsapp_broadcast_delay/.test(
  [admin, broadcastView, read('views/admin/settings.ejs'), read('services/cronService.js'), read('utils/waGuard.js')].join('\n')
    .replace(/settings\.whatsapp_broadcast_delay/g, '')
    .replace(/newSettings\.whatsapp_broadcast_delay/g, '')
    .replace(/next\.whatsapp_broadcast_delay/g, '')
    .replace(/name="whatsapp_broadcast_delay"/g, '')
    .replace(/'whatsapp_broadcast_delay',/g, '')
    .replace(/\/\/ whatsapp_broadcast_delay[^\n]*/g, '')),
  'jeda BC: tidak ada baca kunci mentah di luar helper');

console.log(`\nSEMUA LULUS (${n} pemeriksaan)`);
