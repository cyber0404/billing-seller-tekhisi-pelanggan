'use strict';
/* Fixture catatan audit live 134006: template pengingat label
   nominal QRIS {{qris_nominal}}, template QRIS manual label
   nominal unik + tautan portal. Tanpa WA/OTP/pembayaran asli;
   logika/nominal/QR pembayaran tidak disentuh. */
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
const start = wa.indexOf('const DEFAULT_REMINDER_TEMPLATE');
const end = wa.indexOf('const INDONESIAN_MONTH_NAMES');
const ctx = { ticketGreeting: require('../utils/ticketGreeting') };
vm.createContext(ctx);
vm.runInContext(wa.slice(start, end) +
  '\nthis.normalizeReminderTemplate = normalizeReminderTemplate;' +
  '\nthis.normalizeQrisManualTemplate = normalizeQrisManualTemplate;' +
  '\nthis.DEFAULT_REMINDER_TEMPLATE = DEFAULT_REMINDER_TEMPLATE;' +
  '\nthis.DEFAULT_QRIS_MANUAL_TEMPLATE = DEFAULT_QRIS_MANUAL_TEMPLATE;', ctx);
const reminder = ctx.normalizeReminderTemplate;
const manual = ctx.normalizeQrisManualTemplate;

// --- Bawaan bersih + idempoten ---
const defR = reminder('');
ok(defR.includes('💰 *Total Tagihan:* Rp {{tagihan}}') &&
   defR.includes('💰 *Nominal QRIS:* Rp {{qris_nominal}}') &&
   count(defR, /\{\{qris_nominal\}\}/g) === 1 &&
   count(defR, /\{\{link(?:_portal)?\}\}/g) === 1 &&
   reminder(defR) === defR,
  'pengingat bawaan: total + Nominal QRIS berlabel, portal sekali, idempoten');
const defM = manual('');
ok(defM.includes('💰 *Total Tagihan:* Rp {{tagihan}}') &&
   defM.includes('💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}') &&
   count(defM, /\{\{qris_qr\}\}/g) === 1 &&
   defM.includes('Portal pelanggan: {{link}}') &&
   count(defM, /\{\{link(?:_portal)?\}\}/g) === 1 &&
   manual(defM) === defM,
  'QRIS manual bawaan: nominal unik berlabel + qris_qr + portal, idempoten');

// --- Pengingat: pola lama berdampingan / label membingungkan ---
const adjacent = reminder([
  'Yth. Pelanggan {{nama}},',
  '📦 *Paket:* {{paket}}',
  '💰 *Total Tagihan:* Rp {{tagihan}} {{qris_nominal}}',
  '📅 *Periode:* {{rincian}}',
  'Mohon segera melakukan pembayaran melalui portal pelanggan: {{link}}',
  'Terima kasih.'
].join('\n'));
ok(adjacent.includes('💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}') &&
   count(adjacent, /\{\{tagihan\}\}/g) === 1 &&
   count(adjacent, /\{\{qris_nominal\}\}/g) === 1 &&
   count(adjacent, /\{\{link(?:_portal)?\}\}/g) === 1 &&
   reminder(adjacent) === adjacent,
  'pengingat: tagihan + qris_nominal berdampingan dipisah berlabel');
const nominalOnly = reminder('Halo {{nama}}\n💰 *Nominal:* Rp {{qris_nominal}}\nPortal {{link_portal}}');
ok(nominalOnly.includes('💰 *Total Tagihan:* Rp {{tagihan}}') &&
   nominalOnly.includes('💰 *Nominal QRIS:* Rp {{qris_nominal}}') &&
   nominalOnly.includes('Portal {{link}}') &&
   count(nominalOnly, /\{\{link(?:_portal)?\}\}/g) === 1 &&
   reminder(nominalOnly) === nominalOnly,
  'pengingat: Nominal polos + link_portal diluruskan, total ditambah');
const totalIsQris = reminder('💰 *Total Tagihan:* Rp {{qris_nominal}}\nPortal pelanggan: {{link}}');
ok(totalIsQris.includes('💰 *Total Tagihan:* Rp {{tagihan}}') &&
   totalIsQris.includes('💰 *Nominal QRIS:* Rp {{qris_nominal}}'),
  'pengingat: Total Tagihan memakai {{tagihan}}, nominal QRIS terpisah');
const spintax = reminder('{Halo|Yth.} Pelanggan {{nama}},\n📌 *Total Tagihan:* Rp {{tagihan}}\n📌 *Periode:* {{rincian}}\n{Mohon|Silakan} bayar melalui portal pelanggan: {{link}}');
ok(spintax.startsWith('{{sapaan}}') && !spintax.includes('{Halo|Yth.}') && spintax.includes('{Mohon|Silakan}') &&
   spintax.includes('💰 *Nominal QRIS:* Rp {{qris_nominal}}'),
  'pengingat: sapaan wajib di awal, spintax isi dipertahankan, Nominal QRIS ditambah berlabel');
const dupLink = reminder('Total Rp {{tagihan}}\nPortal pelanggan: {{link}}\n{{link_portal}}\nPortal pelanggan: {{link}}');
ok(count(dupLink, /\{\{link(?:_portal)?\}\}/g) === 1,
  'pengingat: tautan portal dobel tampil sekali');

// --- QRIS manual: pola live tanpa portal / preset lama ---
const liveManual = manual([
  'Yth. Pelanggan {{nama}},',
  'Berikut rincian tagihan manual + Kode Bayar QRIS Anda:',
  '📦 *Paket:* {{paket}}',
  '📅 *Periode:* {{periode}}',
  '💰 *Nominal:* Rp {{qris_nominal}}',
  'Silakan scan QRIS berikut untuk melakukan pembayaran otomatis:',
  '{{qris_qr}}',
  'Terima kasih.'
].join('\n'));
ok(liveManual.includes('💰 *Total Tagihan:* Rp {{tagihan}}') &&
   liveManual.includes('💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}') &&
   count(liveManual, /\{\{qris_qr\}\}/g) === 1 &&
   liveManual.includes('Portal pelanggan: {{link}}') &&
   !/Silakan scan QRIS berikut/i.test(liveManual) &&
   manual(liveManual) === liveManual,
  'QRIS manual live: nominal unik berlabel, instruksi satu, portal ditambah');
const oldPreset = manual('{Halo|Yth.} Pelanggan {{nama}},\n📌 *Total Tagihan:* Rp {{tagihan}}\n📌 *Periode:* {{rincian}}\n{Silakan scan|Mohon scan} QRIS di portal pelanggan atau buka link berikut: {{link}}\nTerima kasih.');
ok(oldPreset.includes('💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}') &&
   count(oldPreset, /\{\{qris_qr\}\}/g) === 1 &&
   oldPreset.includes('Portal pelanggan: {{link}}') &&
   count(oldPreset, /\{\{link(?:_portal)?\}\}/g) === 1 &&
   manual(oldPreset) === oldPreset,
  'QRIS manual preset lama: nominal unik + qris_qr + portal sekali');
const dupManual = manual('💰 *Total Tagihan:* Rp {{tagihan}} {{qris_nominal}}\n{{qris_qr}}\nPembayaran melalui {{qris_qr}} di link berikut:\n{{link}}\nPortal pelanggan: {{link_portal}}');
ok(count(dupManual, /\{\{qris_nominal\}\}/g) === 1 &&
   dupManual.includes('Nominal QRIS (termasuk kode unik)') &&
   count(dupManual, /\{\{qris_qr\}\}/g) === 1 &&
   count(dupManual, /\{\{link(?:_portal)?\}\}/g) === 1 &&
   !/link berikut/i.test(dupManual) &&
   manual(dupManual) === dupManual,
  'QRIS manual: nominal/qris_qr/portal dobel diringkas masing-masing sekali');

// --- Render simulasi: total vs unik tidak dicampur, portal sekali ---
function render(tpl, qrisText) {
  return tpl
    .replace(/\{\{nama\}\}/gi, 'Budi')
    .replace(/\{\{paket\}\}/gi, '10 Mbps')
    .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
      require('../utils/ticketGreeting').sapaanPelanggan('Budi'))
    .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
      require('../utils/ticketGreeting').waktuSapaan())
    .replace(/\{\{nama\}\}/gi, 'Budi')
    .replace(/\{\{paket\}\}/gi, 'Paket 20 Mbps')
    .replace(/\{\{tagihan\}\}/gi, '150.000')
    .replace(/\{\{qris_nominal\}\}/gi, '150.123')
    .replace(/\{\{qris_kode\}\}/gi, '123')
    .replace(/\{\{qris_qr\}\}/gi, qrisText)
    .replace(/\{\{rincian_detail\}\}/gi, '')
    .replace(/\{\{rincian\}\}/gi, 'Desember 2026')
    .replace(/\{\{periode\}\}/gi, 'Desember 2026')
    .replace(/\{\{link_portal\}\}/gi, 'https://www.gobes.my.id/customer/login')
    .replace(/\{\{link\}\}/gi, 'https://www.gobes.my.id/customer/login')
    .replace(/\{\{company\}\}/gi, 'Gobes Net');
}
const rendR = render(adjacent, 'QRIS tersedia di portal pelanggan di bawah ini.');
ok(rendR.includes('Total Tagihan:* Rp 150.000') &&
   rendR.includes('Nominal QRIS:* Rp 150.123') &&
   count(rendR, /customer\/login/g) === 1 && !rendR.includes('{{'),
  'render pengingat: total 150.000 vs Nominal QRIS 150.123, portal sekali');
const rendM = render(liveManual, 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.');
ok(rendM.includes('Total Tagihan:* Rp 150.000') &&
   rendM.includes('Nominal QRIS (termasuk kode unik):* Rp 150.123') &&
   count(rendM, /QRIS terlampir/g) === 1 &&
   count(rendM, /customer\/login/g) === 1 && !rendM.includes('{{'),
  'render QRIS manual: nominal unik berlabel, QRIS + portal masing-masing sekali');

// --- Satu jalur tampil/simpan/render di semua permukaan ---
const admin = read('routes/adminPortal.js');
ok(admin.includes("normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message'") &&
   admin.includes("normalizeQrisManualTemplate(db.getAppSetting('whatsapp_billing_qris_message'") &&
   admin.includes("db.saveAppSetting('whatsapp_auto_billing_message', whatsappService.normalizeReminderTemplate(") &&
   admin.includes("db.saveAppSetting('whatsapp_billing_qris_message', whatsappService.normalizeQrisManualTemplate(") &&
   admin.includes('normalizeReminderTemplate(msg)'),
  'admin: tampil + simpan pengingat/QRIS manual ternormalisasi (Template + Broadcast)');
ok(admin.includes('.replace(/{{tagihan}}/gi, totalTagihanStr)') &&
   !admin.includes('.replace(/{{tagihan}}/gi, finalNominalStr)') &&
   !admin.includes('Portal Pelanggan: ${loginLink}`)'),
  'admin kirim manual: {{tagihan}} total, qris_qr tanpa portal dobel');
const cron = read('services/cronService.js');
ok(cron.includes('normalizeReminderTemplate(String(db.getAppSetting(') &&
   cron.includes('normalizeQrisManualTemplate(String(db.getAppSetting(') &&
   cron.includes(".replace(/{{tagihan}}/gi, totalTagihan.toLocaleString('id-ID'))") &&
   !cron.includes('Portal Pelanggan: ${loginLink}`)'),
  'cron broadcast: template ternormalisasi, tagihan total, portal tidak dobel');
const custApi = read('routes/customerAPI.js');
ok(custApi.includes('normalizeReminderTemplate(') &&
   custApi.includes('invoice.qris_amount_unique') &&
   custApi.includes('fmtQrisMoney'),
  'API template: pengingat ternormalisasi, qris_nominal nominal unik invoice');
const tmplView = read('views/admin/whatsapp_templates.ejs');
ok(tmplView.includes('Nominal QRIS (termasuk kode unik)') &&
   tmplView.includes('💰 *Nominal QRIS:* Rp {{qris_nominal}}') &&
   tmplView.includes('Portal pelanggan: {{link}}') &&
   !tmplView.includes('QRIS di portal pelanggan atau buka link berikut'),
  'halaman Template: label bantuan + preset pengingat/QRIS manual bersih');
const broadcastView = read('views/admin/broadcast.ejs');
ok(broadcastView.includes('tampil berlabel <b>Nominal QRIS</b>'),
  'halaman Broadcast: label Nominal QRIS pengingat jelas');
ok(!/\*Nominal:\* Rp \{\{qris_nominal\}\}/.test(admin + cron + tmplView),
  'tidak ada lagi label Nominal polos untuk qris_nominal di default/preset');

console.log(`\nSEMUA LULUS (${n} pemeriksaan)`);
