'use strict';
/* Fixture: QRIS gambar pesan isolir sama BC, default isolate_day 2,
   jeda BC 15 detik. Tanpa WA/BC/isolir/pembayaran asli. */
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

const custSvc = read('services/customerService.js');
const cron = read('services/cronService.js');
// Jalur isolir memakai alokasi + builder gambar yang sama seperti BC.
ok(custSvc.includes("require('./uniqueCodeService').ensureInvoiceQrisUnique(inv, false)"),
  'isolir: nominal unik invoice sama jalur BC');
ok(cron.includes('ensureInvoiceQrisUnique(inv0, false, { campaign: bcCampaign })') &&
   custSvc.includes('buildDynamicQrisJpgBuffer(qrisPayload, amt'),
  'isolir: gambar QRIS dinamis builder sama BC');
ok(custSvc.includes('if (qrisImageBuffer) sendOptions.image = qrisImageBuffer') &&
   custSvc.includes("category: 'isolir'"),
  'isolir: gambar dilampirkan kategori isolir waGuard');
ok(custSvc.includes('renderIsolirTemplate(template, {') &&
   custSvc.includes('qrisAttached: !!qrisImageBuffer'),
  'isolir: render satu kalimat QRIS, gagal QRIS fallback portal');
ok(custSvc.includes('qrisKode: String(qrisUniqueCode || 0)'),
  'isolir: qris_kode terisi');
ok(!/UPDATE invoices SET status|markAsPaid/.test(
  custSvc.slice(custSvc.indexOf('Gambar QRIS isolir sama'),
    custSvc.indexOf('const sendOptions', custSvc.indexOf('Gambar QRIS isolir sama')))),
  'isolir: nominal/status tagihan tidak diubah jalur QRIS');

const admin = read('routes/adminPortal.js');
ok(!admin.includes("replace(/scan QRIS terlampir/gi, 'buka QRIS di portal pelanggan')"),
  'template isolir: simpan tidak memaksa QRIS portal');
const tmpl = read('views/admin/whatsapp_templates.ejs');
ok(tmpl.includes('instruksi scan gambar QRIS terlampir') &&
   tmpl.includes('<b>{{qris_kode}}</b>'),
  'template isolir: label gambar QRIS + qris_kode');

// Render fixture template API: qris_qr terlampir, tgl default 2.
const custApi = read('routes/customerAPI.js');
const fnText = custApi.slice(custApi.indexOf('function renderTemplateMessage'),
  custApi.indexOf('\n}\n', custApi.indexOf('function renderTemplateMessage')) + 3);
const ctx = { moneyPolicy: require(path.join(root, 'utils/moneyRolePolicy')),
  getSettingsWithCache: () => ({ company_header: 'GOBESNET', public_base_url: 'https://www.gobes.my.id', port: 3001 }) };
vm.createContext(ctx);
vm.runInContext(fnText + '\nthis.f = renderTemplateMessage;', ctx);
const rendered = ctx.f('Rp {{qris_nominal}} kode {{qris_kode}} {{qris_qr}} tgl {{tgl_isolir}}',
  { name: 'Budi', package_name: 'Paket', pppoe_username: 'budi', phone: '0812' },
  { amount: 150123, qris_unique_code: 123, period_month: 12, period_year: 2026 });
ok(rendered.includes('Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.'),
  'fixture render: qris_qr satu kalimat tanpa portal dobel');
ok(rendered.includes('kode 123') && rendered.includes('tgl 2') && !rendered.includes('{{'),
  'fixture render: qris_kode + default tgl 2, tanpa variabel mentah');

// Default tanggal isolir 2 semua jalur pelanggan baru, custom tetap.
const surfaces = {
  'services/customerService.js': custSvc,
  'routes/customerAPI.js': custApi,
  'routes/techPortal.js': read('routes/techPortal.js'),
  'routes/adminPortal.js': admin,
  'services/adminAiTools.js': read('services/adminAiTools.js'),
  'views/admin/customers.ejs': read('views/admin/customers.ejs'),
  'views/tech/create_customer.ejs': read('views/tech/create_customer.ejs'),
  'config/database.js': read('config/database.js'),
  'android AdminCustomers': read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminCustomersFragment.kt')
};
ok(!/isolate_day[^\n]{0,80}(\|\||:)\s*10\b/.test(Object.values(surfaces).join('\n')) &&
   !read('views/admin/customers.ejs').includes('name="isolate_day" value="10"') &&
   !read('views/tech/create_customer.ejs').includes('value="10"'),
  'default isolate_day: tidak ada fallback 10 jalur pelanggan');
ok(read('views/admin/customers.ejs').includes('name="isolate_day" value="2"') &&
   read('views/tech/create_customer.ejs').includes('value="2"') &&
   surfaces['android AdminCustomers'].includes('setText("2")'),
  'default isolate_day: form admin/teknisi/APK = 2');
ok(custSvc.includes('prev && prev.isolate_day'),
  'default isolate_day: tanggal custom lama dipertahankan update');

// Jeda BC 15 detik default + lantai simpan/kirim.
ok(JSON.parse(read('settings.example.json')).whatsapp_broadcast_delay === 15,
  'jeda BC: contoh setting 15 detik');
ok(read('views/admin/broadcast.ejs').includes('value="<%= broadcastDelay %>"') &&
   read('views/admin/settings.ejs').includes('value="<%= settings.whatsapp_broadcast_delay %>"'),
  'jeda BC: tampilan Broadcast/Pengaturan satu sumber');
ok(admin.includes('saveBroadcastDelaySeconds(customDelay)') &&
   admin.includes('normalizeBroadcastDelaySeconds(req.body.delay)') &&
   admin.includes('normalizeBroadcastDelaySeconds(newSettings.whatsapp_broadcast_delay)'),
  'jeda BC: simpan manual/otomatis/pengaturan satu helper lantai 15');
ok(cron.includes('getBroadcastDelaySeconds() * 1000'),
  'jeda BC: cron sumber yang sama lantai 15 detik');

console.log(`\nSEMUA LULUS (${n} pemeriksaan)`);
