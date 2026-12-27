'use strict';
/* Imam 2026-12-27: secret/password tampil UTUH khusus admin
   utama (web + API settings + APK admin); kasir/teknisi/
   seller/portal/publik tetap tersamar; log perubahan
   settings secret utuh. Logic pembayaran tidak diubah. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('middleware settings: admin utama lolos, kasir ditolak, masking hanya non-admin', () => {
  const mw = require('../middleware/settingsMiddleware');
  assert.equal(mw.isMainAdmin({ session: { isAdmin: true } }), true);
  assert.equal(mw.isMainAdmin({ session: { isCashier: true } }), false);
  // requireSuperAdmin memakai isMainAdmin (sesi admin asli
  // dicap kredensial; export uji tanpa settings.json).
  assert.ok(read('middleware/settingsMiddleware.js')
    .includes('if (isMainAdmin(req))'));
  let status = 0;
  mw.requireSuperAdmin(
    { session: { isCashier: true }, ip: '127.0.0.1' },
    { status(c) { status = c; return { json() {} }; } },
    () => { throw new Error('kasir tidak boleh lolos'); });
  assert.equal(status, 403);
  const runMask = (session) => {
    let out = null;
    const req = { session };
    const res = { json(d) { out = d; return d; } };
    mw.maskSensitiveValues(req, res, () => {});
    res.json({ settings: { telegram_bot_token: 'rahasia-uji', company_header: 'GobesNet' } });
    return out.settings;
  };
  assert.equal(runMask({ isAdmin: true }).telegram_bot_token, 'rahasia-uji');
  assert.notEqual(runMask({ isCashier: true }).telegram_bot_token, 'rahasia-uji');
});

test('settingsAPI utuh khusus admin + log perubahan utuh + audit sebelum :field', () => {
  const api = read('routes/settingsAPI.js');
  assert.ok(!api.includes('getMaskedSettings'));
  assert.ok(api.includes('logSettingsChange'));
  assert.ok(api.includes('settingsChangesFull'));
  assert.ok(api.indexOf("router.get('/audit/history'") <
    api.indexOf("router.get('/:field'"));
  const audit = read('config/settingsAudit.js');
  assert.ok(!audit.includes('maskValue'));
  assert.ok(audit.includes('UTUH'));
});

test('adminPortal: settings/WhatsApp secret hanya sesi admin + log utuh', () => {
  const adm = read('routes/adminPortal.js');
  assert.ok(adm.includes('function settingsForRender(settings, req)'));
  assert.ok(adm.includes('req.session.isAdmin) return safe'));
  assert.ok(adm.includes('settingsForRender(rawSettings, req)'));
  assert.ok(adm.includes('waSecretValues35 = req.session?.isAdmin'));
  assert.ok(adm.includes('secretValues: waSecretValues35'));
  assert.ok(adm.includes('logSettingsSecretChangeFull'));
  assert.ok(adm.includes('settingsChangesFull(oldSettingsForLog, newSettings, SECRET_SETTING_KEYS)'));
  assert.ok(adm.includes('settingsChangesFull(oldWaSettingsForLog, waSettingsToSave, changedWaSecrets)'));
  assert.ok(adm.includes('oldValue: oldQrisPayloadForLog'));
});

test('settings.ejs: kolom secret type text berisi nilai, payload QRIS tampil', () => {
  const s = read('views/admin/settings.ejs');
  for (const f of ['telegram_bot_token', 'gemini_api_key', 'openai_api_key',
    'deepseek_api_key', 'groq_api_key', 'openrouter_api_key',
    'custom_ai_api_key', 'admin_password', 'admin_api_key',
    'tripay_api_key', 'tripay_private_key', 'midtrans_server_key',
    'xendit_api_key', 'xendit_callback_token', 'duitku_api_key']) {
    const line = s.split('\n').find((l) => l.includes(`name="${f}"`));
    assert.ok(line && line.includes('type="text"') &&
      line.includes(`settings.${f}`), f);
  }
  assert.ok(s.includes("<%= settings.qris_static_payload || '' %>"));
  assert.ok(s.includes("<%= settings.donation_qris_payload || '' %>"));
  assert.ok(!s.includes('type="password"'));
  // Deteksi berubah membandingkan nilai awal tampil.
  assert.ok(s.includes('el.defaultValue'));
});

test('whatsapp.ejs + customers.ejs bersama kasir: admin text+nilai, kasir password', () => {
  const wa = read('views/admin/whatsapp.ejs');
  for (const f of ['fonnte_token', 'fonnte_webhook_secret',
    'meta_access_token', 'meta_verify_token', 'meta_app_secret']) {
    const line = wa.split('\n').find((l) => l.includes(`name="${f}"`));
    assert.ok(line && line.includes("waIsAdmin ? 'text' : 'password'") &&
      line.includes(`waSecretValues.${f}`), f);
  }
  const cust = read('views/admin/customers.ejs');
  assert.ok(cust.includes("_isAdminLogin ? 'text' : 'password'"));
  assert.ok(cust.includes('c.pppoe_password_display'));
  assert.ok(cust.includes('c.hotspot_password_display'));
  const dash = read('views/admin/dashboard.ejs');
  assert.ok(dash.includes("_isCashierOnly ? 'password' : 'text'"));
});

test('form admin web lain type text; login tetap password', () => {
  for (const f of ['agents', 'technicians', 'cashiers', 'collectors',
    'routers', 'radius-settings', 'onu_provision', 'olts', 'acs',
    'acs_device']) {
    assert.ok(!read(`views/admin/${f}.ejs`).includes('type="password"'), f);
  }
  assert.ok(read('views/admin/login.ejs').includes('type="password"'));
  // Edit orang: kolom password diisi nilai tersimpan khusus admin.
  assert.ok(read('views/admin/technicians.ejs')
    .includes("e-password').value = t.password_hashed ? '' : (t.password_display"));
  assert.ok(read('views/admin/agents.ejs').includes('reset.type = \'text\''));
});

test('API daftar orang/pelanggan: password_display khusus admin utama', () => {
  const api = read('routes/customerAPI.js');
  // Helper satu pintu: hanya token admin/root, nilai mentah
  // dibuang, ter-hash tidak dikarang jadi _display.
  assert.ok(api.includes('function withAdminPasswordDisplayApi(rows, req'));
  assert.ok(api.includes("req.admin.role === 'admin' || req.admin.role === 'root'"));
  assert.ok(api.includes('delete safe[field]'));
  assert.ok(api.includes("safe[field + '_display'] = state.revealable"));
  assert.ok(api.includes("if (!mainAdmin) return safe;"));
  // Pelanggan: pppoe+hotspot _display (kolom edit APK admin),
  // endpoint bersama kasir sehingga gate helper yang menentukan.
  const custAt = api.indexOf("router.get('/app/admin/customers'");
  const cust = api.slice(custAt, custAt + 3200);
  assert.ok(cust.includes('c.pppoe_password, c.hotspot_password'));
  assert.ok(cust.includes('withAdminPasswordDisplayApi('));
  assert.ok(cust.includes("['pppoe_password', 'hotspot_password']"));
  // Orang: teknisi/kasir/kolektor (admin-only) + seller.
  for (const [route, table] of [
    ["router.get('/app/admin/technicians'", 'technicians'],
    ["router.get('/app/admin/cashiers'", 'cashiers'],
    ["router.get('/app/admin/collectors'", 'collectors'],
    ["router.get('/app/admin/agents'", 'agents']]) {
    const at = api.indexOf(route);
    assert.ok(at > 0, route);
    const seg = api.slice(at, at + 1400);
    assert.ok(seg.includes('username, password,'), table);
    assert.ok(seg.includes('withAdminPasswordDisplayApi(rows, req)'), table);
  }
  // Seller ke kasir tetap daftar kosong.
  const agentsAt = api.indexOf("router.get('/app/admin/agents'");
  assert.ok(api.slice(agentsAt, agentsAt + 1400)
    .includes("req.admin?.role === 'cashier' ? []"));
});

test('APK admin password tampil khusus admin utama; peran lain tetap tersamar', () => {
  const base = 'android-app/app/src/main/java/net/gobes/billing/';
  const crud = read(base + 'ui/admin/AdminCrud.kt');
  assert.ok(crud.includes('RoleGuard.isAdmin()'));
  assert.ok(crud.includes('passwordVisible'));
  assert.ok(crud.includes('f.key + "_display"'));
  const cust = read(base + 'ui/admin/AdminCustomersFragment.kt');
  assert.ok(!cust.includes('TYPE_TEXT_VARIATION_PASSWORD'));
  assert.ok(cust.includes('pppoe_password_display'));
  assert.ok(cust.includes('passRaw == storedPass'));
  const hook = read(base + 'ui/admin/AdminWebhookGatewayFragment.kt');
  assert.ok(hook.includes('RoleGuard.isAdmin()'));
  // Login/teknisi/seller tetap tersamar.
  assert.ok(read(base + 'ui/login/LoginActivity.kt')
    .includes('TYPE_TEXT_VARIATION_PASSWORD') ||
    read('android-app/app/src/main/res/layout/activity_login.xml')
      .includes('textPassword'));
});
