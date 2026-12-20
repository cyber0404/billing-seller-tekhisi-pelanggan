'use strict';
/* Regresi audit: secret plaintext, menu/link 404, voucher lupa kode,
   banner, livechat, privasi. Statis (tanpa DB/server) agar cepat. */
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = r => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0; const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };

const admin = read('routes/adminPortal.js');
const customer = read('routes/customerPortal.js');

/* --- Secret tidak ditanam di HTML, kosong = tetap --- */
for (const view of ['views/admin/settings.ejs', 'views/admin/whatsapp.ejs',
  'views/admin/radius-settings.ejs', 'views/admin/onu_provision.ejs',
  'views/admin/collectors.ejs', 'views/admin/customers.ejs',
  'views/admin/technicians.ejs', 'views/admin/cashiers.ejs', 'views/admin/agents.ejs']) {
  const s = read(view);
  ok(view + ' tanpa value secret tertanam',
    !/value="<%=[^>]*?(password|secret|token|api_key|private_key|server_key)/i.test(s) &&
    !/<%=\s*(c|tech|nas)\.password\s*%>/.test(s) &&
    !s.includes('radiusStatus.secret') && !s.includes('nas.secret'));
}
ok('settings render di-strip', admin.includes('settingsForRender(getSettings())'));
ok('settings simpan kosong=tetap', admin.includes('stripEmptySecrets({ ...req.body }, SECRET_SETTING_KEYS)'));
ok('whatsapp token kosong=tetap', admin.includes("['meta_access_token', 'meta_verify_token', 'fonnte_token']"));
ok('whatsapp gateway khusus admin', /\/whatsapp\/gateway-settings', requireAdminSession, restrictToAdmin/.test(admin));
ok('whatsapp reset khusus admin', /\/whatsapp\/reset', requireAdminSession, restrictToAdmin/.test(admin));
ok('radius secret kosong=tetap', admin.includes("radius_secret: String(radius_secret).trim() } : {})"));
ok('radius NAS edit kosong=tetap', admin.includes('effectiveSecret'));
ok('onu password kosong=tetap', admin.includes('submittedPassword') && admin.includes('hasPassword'));
ok('collectors/customers password di-strip', admin.includes('withoutPassword(adminSvc.getAllCollectors())') &&
  admin.includes('withoutPassword(customerSvc.getAllCustomers('));
ok('customer edit kosong=tetap', admin.includes('oldCustForSecret'));
ok('collector service kosong=tetap', read('services/adminService.js').includes("SELECT password FROM collectors"));
ok('settings ada petunjuk kosong=tetap', read('views/admin/settings.ejs').includes('tetap memakai nilai tersimpan'));

/* --- Menu/link 404 --- */
ok('otp form ke route nyata', read('views/otp.ejs').includes('action="/customer/login-otp"'));
ok('menu radius khusus admin', /radius_server'[^}]*roles: \['admin'\]/.test(read('services/sidebarMenuService.js')));

/* --- Voucher lupa kode --- */
ok('route voucher forgot ada', customer.includes("router.post('/voucher/forgot'"));
ok('voucher forgot generik + WA saja', customer.includes('kode voucher akan dikirim ulang ke WhatsApp') &&
  customer.includes('sendWhatsAppMessage(buyerPhone, msg)'));
ok('voucher forgot cooldown', customer.includes('_voucherForgotCooldown'));
ok('form lupa kode ada', read('views/public_voucher.ejs').includes('action="/customer/voucher/forgot"'));

/* --- Banner --- */
const login = read('views/login.ejs');
ok('banner string false tidak tampil', login.includes("settings.portal_banner_enabled === 'true'") &&
  !login.includes('if (settings.portal_banner_enabled &&'));
ok('banner teks kosong tidak tampil', login.includes('bannerText'));
ok('banner dismiss per sesi', login.includes('portalBannerDismissed'));

/* --- Livechat --- */
const live = read('views/admin/whatsapp_live_chat.ejs');
ok('livechat tanpa onclick nama inline', !live.includes("onclick=\"openChat('"));
ok('livechat escape single quote', live.includes("&#39;"));
ok('livechat normalisasi nomor', live.includes('normalizePhone62'));
ok('livechat label fonnte', live.includes('Fonnte API Gateway') && live.includes("'Fonnte'"));
ok('livechat scroll hanya dekat bawah', live.includes('nearBottom'));
ok('riwayat chat ambil terbaru', read('services/whatsappService.js').includes('ORDER BY id DESC'));
ok('send-direct validasi nomor', admin.includes('normalizedPhone') && admin.includes('4000'));

/* --- Privasi --- */
const privacy = read('views/privacy.ejs');
ok('privasi tanpa klaim hashing/TLS1.3', !privacy.includes('cryptographic hashing') && !privacy.includes('TLS 1.3'));
ok('privasi sebut pemroses WA/AI/Telegram', privacy.includes('gateway pesan') && privacy.includes('Telegram untuk cadangan'));
ok('privasi sebut tanggal lahir/NIK bila diisi', privacy.includes('tanggal lahir'));

console.log(`SEMUA LULUS: ${n} pemeriksaan audit secret/livechat/voucher`);
