'use strict';
/* Audit portal pelanggan 26 Des 2026 — HANYA routes/customerPortal.js
   non-pembayaran. Fixture lokal: helper murni diekstrak dari sumber
   route (node_modules tidak ada di ekspor ini, route utuh tidak
   di-require) + pemeriksaan statis handler. Tanpa live/WA/BC/isolir,
   tanpa nomor pelanggan asli.
   Jalankan: node --test tests/portal-audit-route-20261226.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const src = read('routes/customerPortal.js');

function sliceBetween(text, start, end) {
  const i = text.indexOf(start);
  assert.ok(i >= 0, 'penanda awal tidak ditemukan: ' + start);
  const j = text.indexOf(end, i + start.length);
  assert.ok(j > i, 'penanda akhir tidak ditemukan: ' + end);
  return text.slice(i, j);
}

/* Helper murni audit portal diekstrak persis dari sumber. */
const helperBlock = sliceBetween(src,
  'function safeCustomerNextPath',
  '\n// SATU format + resolver secret token publik');
const moneyStatus = require('../utils/moneyStatus');
const helpers = new Function('require',
  helperBlock + '\nreturn { safeCustomerNextPath, postLoginRedirectTarget,' +
  ' claimPortalCooldown, claimPortalRate, portalCooldownMessage,' +
  ' portalRateMessage };')(
  (id) => {
    assert.equal(id, '../utils/moneyStatus');
    return moneyStatus;
  });

test('1) choose cek kedaluwarsa OTP; resend mencabut verifiedShared', () => {
  const choose = sliceBetween(src,
    "router.post('/login-otp/choose'",
    "router.post('/login-otp',");
  const expiryAt = choose.indexOf('Date.now() <= pending.expiry');
  const chosenAt = choose.indexOf('const chosenId');
  assert.ok(expiryAt >= 0 && chosenAt > expiryAt,
    'kedaluwarsa dicek sebelum pilihan akun diproses');
  assert.match(choose, /delete req\.session\.pending_login;/);
  assert.match(choose, /Kode OTP telah kadaluarsa\. Silakan login kembali\./);
  assert.match(choose, /reason: 'otp_kedaluwarsa'/);

  const resend = sliceBetween(src,
    "router.post('/login-otp/resend'",
    "router.post('/login-otp/choose'");
  const limitAt = resend.indexOf('Batas kirim ulang tercapai');
  const revokeAt = resend.indexOf('delete pending.verifiedShared;');
  const countAt = resend.indexOf('pending.resendCount = (pending.resendCount || 0) + 1;');
  assert.ok(limitAt >= 0 && revokeAt > limitAt && countAt > revokeAt,
    'resend yang jalan mencabut verifiedShared sebelum kode baru terbit');
});

test('2) reconnect tanpa fallback nama; kosong = pesan jujur', () => {
  const reconnect = sliceBetween(src,
    "router.post(['/reconnect', '/customer/reconnect']",
    'router.ensureInvoiceQrisUnique');
  assert.ok(!reconnect.includes('customer.name'),
    'nama pelanggan tidak pernah jadi username kick');
  assert.match(reconnect,
    /const pppoeUsername = String\(customer\.pppoe_username \|\| ''\)\.trim\(\);/);
  assert.match(reconnect,
    /const hotspotUsername = String\(customer\.hotspot_username \|\| ''\)\.trim\(\);/);
  assert.match(reconnect, /if \(!pppoeUsername && !hotspotUsername\)/);
  assert.match(reconnect, /Username PPPoE\/hotspot belum tercatat di akun Anda/);
  assert.match(reconnect, /kickPppoeUser\(pppoeUsername, customer\.router_id\)/);
  assert.match(reconnect, /kickHotspotUser\(hotspotUsername, customer\.router_id\)/);
  assert.match(reconnect, /disconnectSession\(pppoeUsername\)/);
  assert.match(reconnect, /disconnectSession\(hotspotUsername\)/);
});

test('3) topup/status wajib sesi pemilik; pemanggil UI tetap jalan', () => {
  const status = sliceBetween(src,
    "router.get('/topup/status/:id'",
    "router.post('/topup/proof/:id'");
  assert.match(status, /const profile = sessionProfile\(req\);/);
  assert.match(status, /if \(!profile\) return res\.status\(401\)/);
  assert.match(status,
    /WHERE id = \? AND customer_id = \?'\)\.get\(id, profile\.id\)/);
  assert.match(status, /status\(404\)\.json\(\{ error: 'Top-up tidak ditemukan'/);

  /* Pemanggil UI: halaman QRIS top-up (sudah login pemilik)
     polling same-origin, jadi gerbang pemilik tidak memutusnya. */
  const qrisView = read('views/qris_static.ejs');
  assert.match(qrisView, /'\/customer\/topup\/status\/' \+ refId/);
  assert.match(qrisView, /credentials: 'same-origin'/);
  const payPage = sliceBetween(src,
    "router.get('/topup/pay/:id'",
    "router.get('/topup/status/:id'");
  assert.match(payPage, /const customer = sessionProfile\(req\);/);
  assert.match(payPage, /WHERE id = \? AND customer_id = \?/);
});

test('4) change-tag render dashboard lengkap satu sumber', () => {
  const locals = sliceBetween(src,
    'async function buildDashboardLocals',
    'function ensureVoucherOrderQrisUnique');
  assert.match(locals, /isLoggedIn: true,/);
  assert.match(locals,
    /withTicketEta\(ticketSvc\.getTicketsByCustomerId\(profile\.id\), profile\.id\)/);
  assert.match(locals,
    /const paymentChannels = await dashboardPaymentChannels\(settings\);/);
  assert.match(locals, /customerBalance = profile \? getCustomerBalance\(profile\.id\) : 0;/);
  assert.match(locals, /trafficMaxDownMbps/);

  const dashboard = sliceBetween(src,
    "router.get('/dashboard'",
    "router.post('/invoices/:id/pay-balance'");
  assert.match(dashboard, /await buildDashboardLocals\(\{/,
    'dashboard normal memakai locals yang sama');

  const changeTag = sliceBetween(src,
    "router.post('/change-tag'",
    "router.post('/logout'");
  const renders = changeTag.match(/buildDashboardLocals\(\{/g) || [];
  assert.equal(renders.length, 2, 'kedua render change-tag lengkap');
  assert.ok(!changeTag.includes('tickets: []'), 'tiket tidak dikosongkan');
  assert.ok(!changeTag.includes('paymentChannels: []'),
    'kanal pembayaran tidak dikosongkan');
  assert.ok(!changeTag.includes('customerBalance: 0'),
    'saldo tidak dikarang 0');
});

test('5) next aman hanya /customer/... dan dihormati sesudah login/OTP', () => {
  const safe = helpers.safeCustomerNextPath;
  for (const okPath of [
    '/customer/topup',
    '/customer/topup/pay/123',
    '/customer/dashboard#ticket-section',
    '/customer/dashboard?tab=tiket',
    '/customer'
  ]) assert.equal(safe(okPath), okPath, okPath);
  for (const bad of [
    '//evil.example/customer/topup',
    'https://evil.example/customer/topup',
    'http://evil.example/',
    '/admin',
    '/customers/topup',
    '/customer%2f..%2fadmin',
    '/customer\\evil',
    '\\\\evil.example',
    'javascript:alert(1)',
    '/customer/login?next=/customer/topup',
    '/customer/login-otp',
    '/customer/logout',
    '/customer//evil.example',
    '/customer/../admin',
    '/customer/topup pay',
    '', '   ', null, undefined, 123
  ]) assert.equal(safe(bad), null, String(bad));

  const target = helpers.postLoginRedirectTarget;
  assert.equal(target({ status: 'active' }, '/customer/topup'),
    '/customer/topup');
  assert.equal(target({ status: 'active' }, '//evil.example'),
    '/customer/dashboard');
  assert.equal(target({ status: 'active' }, null), '/customer/dashboard');
  assert.equal(target({ status: 'suspended' }, '/customer/topup'),
    '/isolated', 'terisolir tetap ke /isolated seperti semula');

  const getLogin = sliceBetween(src,
    "router.get('/login'",
    "router.post('/check-billing'");
  assert.match(getLogin, /req\.session\.customer_login_next = loginNext;/);
  const postLogin = sliceBetween(src,
    "router.post('/login'",
    "router.get('/login-otp'");
  assert.match(postLogin, /const loginNext = customerLoginNextFromReq\(req\);/);
  assert.match(postLogin, /next: loginNext/,
    'next aman dibawa pending OTP');
  assert.match(postLogin, /postLoginRedirectTarget\(customer, loginNext\)/,
    'login langsung menghormati next');
  const choose = sliceBetween(src,
    "router.post('/login-otp/choose'",
    "router.post('/login-otp',");
  assert.match(choose, /postLoginRedirectTarget\(cust, loginNext\)/);
  const verify = sliceBetween(src,
    "router.post('/login-otp',",
    '// Pelanggan terisolir: paksa halaman /isolated');
  assert.match(verify, /postLoginRedirectTarget\(custAfterOtp, loginNext\)/);
});

test('6) tiket/chat: batas panjang, kosong ditolak, rate per pelanggan', () => {
  const chat = sliceBetween(src,
    "router.post('/tickets/:id/chat'",
    "router.post('/tickets/create'");
  assert.match(chat, /Pesan chat wajib diisi, tidak boleh kosong\./);
  assert.match(chat, /chatMessage\.length > 4000/);
  assert.match(chat, /maksimal 4000 karakter/);
  assert.match(chat, /claimPortalRate\('ticket-chat', profile\.id\)/);

  const create = sliceBetween(src,
    "router.post('/tickets/create'",
    '// ─── PAYMENT ROUTES');
  assert.match(create, /Judul tiket terlalu panjang \(maksimal 120 karakter/);
  assert.match(create, /subject\.length > 120/);
  assert.match(create, /message\.length > 4000/);
  assert.match(create, /Jenis kendala\/judul tiket wajib dipilih, tidak boleh kosong\./);
  assert.match(create, /Pesan keluhan wajib diisi, tidak boleh kosong\./);
  assert.match(create, /claimPortalRate\('ticket-create', customerId\)/);
  assert.match(create, /cleanupUploadedFiles\(req\);/,
    'penolakan membersihkan unggahan');

  for (let i = 0; i < 5; i++) {
    assert.equal(helpers.claimPortalRate('ticket-create', 9101), 0);
  }
  assert.ok(helpers.claimPortalRate('ticket-create', 9101) > 0,
    'tiket ke-6 dalam 10 menit tertahan');
  assert.equal(helpers.claimPortalRate('ticket-create', 9102), 0,
    'pelanggan lain tidak ikut tertahan');
  for (let i = 0; i < 30; i++) {
    assert.equal(helpers.claimPortalRate('ticket-chat', 9101), 0);
  }
  assert.ok(helpers.claimPortalRate('ticket-chat', 9101) > 0,
    'chat ke-31 dalam 5 menit tertahan');
  assert.match(helpers.portalRateMessage('ticket-create', 120),
    /Terlalu banyak tiket terkirim\. Tunggu sekitar 2 menit/);
});

test('7) cooldown per pelanggan per aksi perangkat 10-30 detik', () => {
  const cases = [
    ['change-ssid', 30], ['change-password', 30], ['reboot', 30],
    ['device-refresh', 10], ['poll-onu', 10], ['reconnect', 15]
  ];
  for (const [action, maxSec] of cases) {
    assert.equal(helpers.claimPortalCooldown(action, 9201), 0, action);
    const wait = helpers.claimPortalCooldown(action, 9201);
    assert.ok(wait > 0 && wait <= maxSec,
      action + ' kedua tertahan <= ' + maxSec + ' dtk, dapat ' + wait);
    assert.equal(helpers.claimPortalCooldown(action, 9202), 0,
      action + ' pelanggan lain bebas');
  }
  assert.match(helpers.portalCooldownMessage('reboot', 12),
    /Terlalu cepat\. Tunggu 12 detik sebelum me-reboot modem lagi\./);

  const endpoints = [
    ["router.post('/change-ssid'", "router.post('/change-password'", 'change-ssid'],
    ["router.post('/change-password'", "router.post('/reboot'", 'change-password'],
    ["router.post('/reboot'", "router.post('/api/device/refresh'", 'reboot'],
    ["router.post('/api/device/refresh'", "router.get('/api/device/sync-status'", 'device-refresh'],
    ["router.post('/poll-onu'", "router.post(['/reconnect'", 'poll-onu'],
    ["router.post(['/reconnect'", 'router.ensureInvoiceQrisUnique', 'reconnect']
  ];
  for (const [start, end, action] of endpoints) {
    const handler = sliceBetween(src, start, end);
    assert.ok(handler.includes("claimPortalCooldown('" + action + "'"),
      start + ' memakai cooldown ' + action);
    assert.ok(handler.includes("portalCooldownMessage('" + action + "'"),
      start + ' pesan cooldown Bahasa Indonesia');
  }
});

test('lingkup: buildCustomerDeviceTokens dan rute pembayaran utuh', () => {
  const tokens = sliceBetween(src,
    'function buildCustomerDeviceTokens',
    '/** Rute portal yang boleh diakses saat status suspended');
  /* Jalur ACS lain pemilik fungsi ini; fixture ini hanya
     memastikan PPPoE tetap kandidat pertama dan nomor/login
     tetap kandidat terakhir, bukan memaku daftar persisnya. */
  assert.match(tokens, /for \(const value of \[profile\?\.pppoe_username,/,
    'PPPoE tetap kandidat token pertama');
  assert.match(tokens, /loginId, profile\?\.phone\]\)/,
    'nomor/login tetap kandidat token terakhir');
  for (const route of [
    "router.post('/topup/create'",
    "router.post('/payment/callback'",
    "router.post('/topup/proof/:id'",
    "router.post('/invoices/:id/pay-balance'"
  ]) assert.ok(src.includes(route), route + ' tetap ada');
});
