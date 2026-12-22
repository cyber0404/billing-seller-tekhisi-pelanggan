'use strict';
/* Imam 2026-12-22: password/kode operasional tampil PENUH khusus
   admin login di semua halaman admin; kasir/seller/publik/export
   tetap tanpa password; token/API key/QRIS/admin login/audit log
   tetap tersamar. */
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
  ['views/admin/agent_reports.ejs', 'tx.voucher_password', 'riwayat seller password penuh'],
  ['views/admin/agents.ejs', 'a.password_display', 'daftar/modal seller penuh'],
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
  ['views/admin/onu_provision.ejs', 'oltConfig?.password', 'ONU provision password OLT penuh'],
]) ok(read(file).includes(needle), name);
ok(!read('views/admin/agent_reports.ejs').includes('disamarkan demi keamanan'),
  'tidak ada teks sensor di riwayat seller');
ok(!read('views/admin/customers.ejs').includes('tidak ditampilkan demi keamanan'),
  'tidak ada teks sensor di detail pelanggan');

// Export tetap tanpa password.
const exportBlock = admin.slice(admin.indexOf("router.get('/customers/export'"),
  admin.indexOf("router.get('/customers/export'") + 3000);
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
ok(olts.includes('<th>Community</th>') && olts.includes('olt.enable_password || \'belum diisi\''),
  'OLT modal kelola: community/login/enable tampil, kosong jujur belum diisi');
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

console.log(`\n${n} pemeriksaan password admin tampil penuh lulus`);
