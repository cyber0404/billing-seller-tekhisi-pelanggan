'use strict';
/* Imam 2026-12-23 (koreksi paket simpel-maps): password/kode
   operasional tampil PENUH khusus halaman admin — jangan sensor
   admin, tanpa klik mata. Non-admin/publik/export tetap tersamar/
   tidak menerima; token/API key/private/QRIS payload/password
   login admin/OTP/audit log tetap tersamar. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };

const admin = read('routes/adminPortal.js');
ok(admin.includes('function withAdminPasswordDisplay(rows, req'),
  'helper password tampil khusus admin ada');
ok(admin.includes('const isAdmin = Boolean(req && req.session && req.session.isAdmin)'),
  'helper hanya sesi isAdmin, bukan kasir/API key');
ok(admin.includes('safe[field + \'_display\'] = state.revealable'),
  'plaintext tampil penuh, hash tidak dikarang');
for (const [needle, name] of [
  ['withAdminPasswordDisplay(agentSvc.getAllAgents(), req)', 'seller'],
  ['withAdminPasswordDisplay(adminSvc.getAllTechnicians(), req)', 'teknisi'],
  ['withAdminPasswordDisplay(adminSvc.getAllCashiers(), req)', 'kasir (daftar dikelola admin)'],
  ['withAdminPasswordDisplay(adminSvc.getAllCollectors(), req)', 'kolektor'],
  ["req, ['pppoe_password', 'hotspot_password']", 'pelanggan PPPoE/hotspot'],
]) ok(admin.includes(needle), 'password penuh admin: ' + name);
ok(!admin.includes('voucher_code_masked'),
  'riwayat saldo seller tidak menyensor kode voucher lagi');
ok(admin.includes('password_display: req.session?.isAdmin ? String(r.password'),
  'password router hanya admin login');
ok(admin.includes('snmp_community: o.snmp_community') &&
   admin.includes('web_password: o.web_password') &&
   admin.includes('enable_password: o.enable_password'),
  'community/password OLT tampil halaman admin');
ok(admin.includes('SELECT id, nasname, shortname, secret,'),
  'secret NAS RADIUS tampil halaman admin');
ok(admin.includes('operationalPasswordDisplay') &&
   admin.includes('genieacs_password: String(rawSettings.genieacs_password') &&
   admin.includes('mikrotik_password: String(rawSettings.mikrotik_password'),
  'password ACS/MikroTik pengaturan tampil admin');
ok(!admin.includes('admin_password: String(rawSettings') &&
   !admin.includes('admin_api_key: String(rawSettings') &&
   !admin.includes('telegram_bot_token: String(rawSettings'),
  'password admin login/API key/token TIDAK ditampilkan');
ok((admin.match(/if \(!req\.session\?\.isAdmin\) delete safe\.password/g) || []).length >= 4,
  'API MikroTik secret/hotspot/users: non-admin tetap tanpa password');
ok(admin.includes("res.set('Cache-Control', 'no-store, private')"),
  'respons password MikroTik no-store');

const svc = read('services/mikrotikService.js');
ok(svc.includes('name,password,profile,local-address'),
  'proplist secret mengambil password router');
ok(svc.includes('name,password,profile,address,limit-uptime'),
  'proplist hotspot mengambil password router');
ok(read('utils/hotspotUserList.js').includes('password: str(r.password)'),
  'normalisasi hotspot membawa password untuk admin');

for (const [file, needle, name] of [
  ['views/admin/agent_reports.ejs', 'tx.voucher_code', 'riwayat seller kode penuh'],
  ['views/admin/agent_reports.ejs', "partials/password_full', { value: tx.voucher_password", 'laporan voucher password penuh'],
  ['views/admin/agents.ejs', "partials/password_full', { value: a.password_display", 'daftar seller penuh tanpa mata'],
  ['views/admin/agents.ejs', 'id="ea-password-revealed"', 'modal seller kolom password tersimpan'],
  ['views/admin/customers.ejs', 'id="e_pppoe_password_display"', 'modal pelanggan password PPPoE tersimpan'],
  ['views/admin/mikrotik.ejs', 'gobesPasswordFullHtml(s.password)', 'secret PPPoE penuh'],
  ['views/admin/mikrotik.ejs', 'gobesPasswordFullHtml(h.password)', 'hotspot penuh'],
  ['views/admin/olts.ejs', "partials/password_full', { value: olt.web_password", 'OLT login penuh'],
  ['views/admin/olts.ejs', "partials/password_full', { value: olt.enable_password", 'OLT enable penuh'],
  ['views/admin/radius-settings.ejs', "partials/password_full', { value: nas.secret", 'RADIUS NAS penuh (partial)'],
  ['views/admin/technicians.ejs', 'tech.password_display', 'teknisi penuh'],
  ['views/admin/cashiers.ejs', 'c.password_display', 'kasir penuh'],
  ['views/admin/collectors.ejs', 'c.password_display', 'kolektor penuh'],
  ['views/admin/customers.ejs', 'c.pppoe_password_display', 'pelanggan PPPoE penuh'],
  ['views/admin/customers.ejs', 'c.hotspot_password_display', 'pelanggan hotspot penuh'],
  ['views/admin/mikrotik.ejs', '<th>Password</th>', 'tabel MikroTik kolom password'],
  ['views/admin/routers.ejs', 'r.password_display', 'router penuh'],
  ['views/admin/acs.ejs', 'd.wlan_password', 'ACS sandi WiFi penuh'],
  ['views/admin/acs_device.ejs', 'device.wlanPassword', 'detail ACS sandi WiFi penuh'],
  ['views/admin/radius-settings.ejs', 'nas.secret', 'RADIUS NAS penuh'],
  ['views/admin/onu_provision.ejs', 'value="<%= oltConfig?.password', 'ONU provision password OLT penuh'],
]) ok(read(file).includes(needle), name);
ok(!read('views/admin/agent_reports.ejs').includes('disamarkan demi keamanan'),
  'tidak ada teks sensor di riwayat seller');
ok(!read('views/admin/customers.ejs').includes('tidak ditampilkan demi keamanan'),
  'tidak ada teks sensor di detail pelanggan');

// Export tetap tanpa password.
const exportBlock = admin.slice(admin.indexOf("router.get('/customers/export'"),
  admin.indexOf("router.post('/customers/import'"));
ok(exportBlock.length > 0 && !/password/i.test(exportBlock),
  'export pelanggan tanpa password');
// Audit log tetap menyamarkan secret.
ok(read('config/logger.js').includes('redactLogText'),
  'audit/log tetap menyamarkan secret');
// QRIS payload tetap tersamar di pengaturan.
ok(read('views/admin/settings.ejs').includes('Payload tersimpan (••••••)'),
  'payload QRIS tetap tersamar (pembayaran tidak dioprek)');


// --- Audit live 100144: konsistensi daftar/detail/modal ---
const acsList = read('views/admin/acs.ejs');
const acsDetail = read('views/admin/acs_device.ejs');
ok((acsList.match(/Sandi: <\% if \(d\.wlan_password/g) || []).length >= 2,
  'ACS daftar: sandi tampil ada/tidak ada SSID, belum terbaca jujur');
ok(acsList.includes('modalWifiPasswordCurrent') && acsDetail.includes('modalWifiPasswordCurrent'),
  'ACS modal daftar+detail: sandi tersimpan tampil terpisah dari sandi baru');
ok(acsList.includes('encodeURIComponent(d.wlan_password') &&
   acsDetail.includes('encodeURIComponent((device.wlanPassword'),
  'ACS modal menerima sandi yang sama dengan daftar/detail');
ok(read('routes/acsPortal.js').includes("password: String(bandPassword || '-')") &&
   acsList.includes('wifiPass24\').value = (b.password'),
  'ACS Tambah WAN: sandi per band terisi dari wifi-settings admin');
const radius = read('views/admin/radius-settings.ejs');
ok(radius.includes("String(radiusStatus.secret || 'GANTI_SECRET_RADIUS')"),
  'RADIUS script: secret tersimpan, bukan placeholder');
ok(radius.includes('function updateScriptSecret') && radius.includes("el.value.includes('GANTI_SECRET_RADIUS')"),
  'RADIUS script ikut input secret + salin ditolak bila placeholder');
const olts = read('views/admin/olts.ejs');
ok(!olts.includes('oid-olt-select') && olts.includes('function currentOltCommunityText'),
  'OLT panel OID: community dari pemilih OLT utama');
ok(olts.includes('<th>Community</th>') && olts.includes('value: olt.enable_password'),
  'OLT modal kelola: community/login/enable tampil penuh, kosong jujur belum diisi');
ok(!olts.includes('type="password" name="snmp_community"') &&
   !olts.includes('type="password" name="enable_password"'),
  'OLT modal tambah: community/enable teks penuh admin');
const customers = read('views/admin/customers.ejs');
ok(customers.includes('<th>Password PPPoE</th>') &&
   customers.includes('<% if (!_isCashierOnly) { %><th>Password PPPoE</th>'),
  'daftar pelanggan: kolom Password PPPoE khusus admin');
const routers = read('views/admin/routers.ejs');
ok((routers.match(/r\.password_display/g) || []).length >= 3,
  'router grid kartu + tabel + modal: password tampil');

// --- Koreksi 2026-12-23: tidak ada lagi sensor admin ---
const partialFull = read('views/admin/partials/password_full.ejs');
ok(partialFull.includes('<%= String(value) %>') && !partialFull.includes('••••'),
  'partial password_full merender nilai penuh tanpa sensor');
ok(!fs.existsSync(path.join(root, 'views/admin/partials/password_masked.ejs')),
  'partial password_masked sudah dihapus');
const ui = read('public/js/gobes-ui.js');
ok(ui.includes('gobesPasswordFullHtml') && !ui.includes('••••'),
  'komponen JS password penuh tanpa sensor');
const surfaces = ['agents', 'customers', 'technicians', 'cashiers', 'collectors',
  'mikrotik', 'routers', 'olts', 'acs', 'acs_device', 'radius-settings',
  'agent_reports', 'onu_provision'];
for (const f of surfaces) {
  const v = read('views/admin/' + f + '.ejs');
  ok(!v.includes('password_masked') && !v.includes('data-gobes-password') &&
     !v.includes('gobes-password-btn'),
    f + ': tanpa partial/komponen mata tersamar');
}
ok(!admin.includes('delete safe.password_display'),
  'seller: password_display tidak dihapus, tampil penuh khusus admin');
const agentsView = read('views/admin/agents.ejs');
ok(agentsView.includes('type="text" id="ea-password-revealed"') &&
   agentsView.includes('a.password_display') &&
   !agentsView.includes('toggleSellerPassword') &&
   !agentsView.includes('toggleEditSellerPassword'),
  'modal seller: password tersimpan teks penuh, tanpa mata');
ok(agentsView.includes("fetchSellerPassword(id, 'copy')") &&
   admin.includes("router.post('/agents/:id/password/reveal'"),
  'salin seller tetap endpoint teraudit khusus admin');
ok(customers.includes('type="text" id="e_pppoe_password_display"') &&
   customers.includes('type="text" id="e_hotspot_password_display"') &&
   !customers.includes('toggleCustomerDetailPassword'),
  'pelanggan: modal edit + detail password teks penuh tanpa mata');
ok(customers.includes('<% if (!_isCashierOnly) { %>\n            <tr>\n              <td style="color:var(--muted);padding:6px 0">Password PPPoE / Hotspot</td>'),
  'detail pelanggan: baris password tidak untuk kasir');
for (const f of ['technicians', 'cashiers', 'collectors']) {
  ok(read('views/admin/' + f + '.ejs').includes('type="text" id="e-password-display"'),
    f + ': modal edit password tersimpan teks penuh');
}
const mikrotik = read('views/admin/mikrotik.ejs');
ok(mikrotik.includes('id="s_password" type="text"') &&
   mikrotik.includes('id="h_password" type="text"') &&
   mikrotik.includes('khusus admin'),
  'MikroTik: modal secret/hotspot teks penuh, non-admin khusus admin');
ok(read('views/admin/onu_provision.ejs').includes('type="text" autocomplete="off" class="fc" name="password" id="olt-password"') &&
   admin.includes('const oltConfig = { ...effective, hasPassword: !!effective.password }') &&
   admin.includes("router.get('/onu-provision', requireAdminSession, restrictToAdmin"),
  'ONU provision: password OLT teks penuh hanya halaman restrictToAdmin');
ok(routers.includes("empty: (typeof session !== 'undefined' && session && session.isAdmin) ? 'belum diisi' : 'khusus admin'"),
  'router: non-admin jujur khusus admin, bukan belum diisi');

// Imam 2026-12-27: token/API key/private/QRIS/admin login
// tampil UTUH khusus admin utama (halaman restrictToAdmin);
// OTP portal tetap tersamar.
const settings = read('views/admin/settings.ejs');
for (const name of ['telegram_bot_token', 'gemini_api_key', 'admin_password',
  'admin_api_key', 'tripay_private_key', 'midtrans_server_key']) {
  const line = settings.split('\n').find((l) => l.includes('name="' + name + '"')) || '';
  ok(line.includes('type="text"') && line.includes('settings.' + name),
    'tampil utuh khusus admin utama: ' + name);
}
ok(settings.includes("<%= settings.qris_static_payload || '' %>"),
  'payload QRIS tampil utuh khusus admin utama');
ok(read('views/admin/login.ejs').includes('type="password" name="password"'),
  'login admin tetap type=password');
ok(read('utils/ewalletLog.js').includes('redactEwalletContent') &&
   read('routes/customerPortal.js').includes('maskPhoneForOtp'),
  'OTP tetap disamarkan');
// Export laporan seller tetap tanpa kolom password.
const csvBlock = admin.slice(admin.indexOf("router.get('/agents/reports.csv'"),
  admin.indexOf("router.get('/agents/reports.csv'") + 2500);
ok(csvBlock.length > 0 && !/voucher_password|password_display/.test(csvBlock),
  'export CSV laporan seller tanpa password');

console.log(`\n${n} pemeriksaan password admin tampil penuh lulus`);
