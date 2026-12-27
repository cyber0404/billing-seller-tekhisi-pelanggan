'use strict';
/* Imam 2026-12-27: semua sensor dibuka khusus admin utama;
   kasir/teknisi/seller/portal/publik tetap tersamar.
   Area: audit trail, e-wallet log, diagnostik, BUKA WA,
   arsip hapus permanen, Money Review payload mentah.
   Data di file ini karangan untuk tes.
   Jalankan: NODE_PATH=~/workspace/projects/billing-rtrw/local-test/node_modules \
     node --test tests/admin-sensor-dibuka-20261227.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('audit trail admin: IP + detail utuh, helper non-admin tetap tersamar', () => {
  const audit = require('../services/auditTrailService');
  assert.equal(audit.fullIpAddress('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(audit.fullIpAddress('2001:db8::1'), '2001:db8::1');
  assert.equal(audit.maskIpAddress('203.0.113.9'), '203.0.••.••');
  const detail = audit.auditDetailsLabel({
    ip: '10.0.0.7', phone: '081234567890', nik: '3201234567890001',
    params: { pppoe_password: 'sandi-pppoe', mac_address: 'AA:BB:CC:00:00:01' }
  });
  assert.match(detail, /IP: 10\.0\.0\.7/);
  assert.match(detail, /081234567890/);
  assert.match(detail, /3201234567890001/);
  assert.match(detail, /sandi-pppoe/);
  assert.match(detail, /AA:BB:CC:00:00:01/);
  assert.doesNotMatch(detail, /••/);
  const utuh = audit.redactAuditValue({ activation_serial: 'SER-1',
    params: { wifiPassword: 'wifi-1', nested: { api_key: 'kunci-1' } } });
  assert.equal(utuh.activation_serial, 'SER-1');
  assert.equal(utuh.params.wifiPassword, 'wifi-1');
  assert.equal(utuh.params.nested.api_key, 'kunci-1');
  // Pembaca audit hanya admin utama.
  assert.match(read('routes/adminPortal.js'),
    /router\.get\('\/audit-logs', requireAdminSession, requireSidebarMenuAccess\('audit_logs'\), restrictToAdmin/);
  assert.match(read('routes/customerAPI.js'),
    /router\.get\('\/app\/admin\/audit-logs', requireAdminApiAuth, requireAdminOnlyApiAuth/);
});

test('e-wallet log admin utuh, non-admin maskSensitive tersamar', () => {
  const ew = require('../utils/ewalletLog');
  const row = { parsed_ok: 0, content: 'Kode OTP 123456 jangan berikan ke siapa pun' };
  assert.match(ew.decorateEwalletLog(row).content_display, /123456/);
  assert.doesNotMatch(
    ew.decorateEwalletLog(row, { maskSensitive: true }).content_display, /123456/);
  assert.doesNotMatch(ew.redactEwalletContent(row), /123456/);
});

test('diagnostik admin utuh: JSON/path/password/Bearer tidak disensor', () => {
  const diag = read('services/diagnosticsService.js');
  const helper = diag.slice(diag.indexOf('// Pesan galat Inggris umum'),
    diag.indexOf('function getRecentErrors'));
  const routerHelper = diag.slice(diag.indexOf('function pesanGalatRouter'),
    diag.indexOf('/**\n * Cek semua dependensi eksternal'));
  const D = vm.runInNewContext(routerHelper + helper +
    ';({ formatErrorLogLine, pesanGalatRouter })');
  const baris = D.formatErrorLogLine(
    '2026-12-22 08:05:06 error: gagal {"kode":42} di /srv/billing/services/x.js:10 ' +
    'password=sandi-log Bearer token-log-123');
  assert.match(baris, /\{"kode":42\}/);
  assert.match(baris, /\/srv\/billing\/services\/x\.js:10/);
  assert.match(baris, /password=sandi-log/);
  assert.match(baris, /Bearer token-log-123/);
  assert.doesNotMatch(baris, /••|berkas sistem|rincian teknis/);
  const router = D.pesanGalatRouter(new Error('connect ETIMEDOUT 10.0.0.9:8728'));
  assert.match(router, /Waktu habis menunggu router/);
  assert.match(router, /10\.0\.0\.9:8728/);
  assert.match(read('routes/adminPortal.js'),
    /router\.get\('\/monitoring', requireAdminSession, requireSidebarMenuAccess\('monitoring'\), restrictToAdmin/);
});

test('BUKA WA admin: daftar + konfirmasi IP/MAC utuh; non-admin ditolak', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const B = require('../services/bruteUnblockService');
  assert.equal(B.maskBlockTarget({ ip: '10.99.0.11', mac: 'AA:BB:CC:00:00:01' }),
    'IP 10.99.••.11 + MAC AA:BB:••:••:••:01');
  assert.equal(B.blockTargetLabel({ ip: '10.99.0.11', mac: 'AA:BB:CC:00:00:01' }),
    'IP 10.99.0.11 + MAC AA:BB:CC:00:00:01');
  const db = new DatabaseSync(':memory:');
  const calls = [];
  const h = {
    listBlocks: async () => [{ ip: '10.99.0.11', mac: 'AA:BB:CC:00:00:01' }],
    unblock: async (t) => { calls.push(t); return { success: true, found: true }; }
  };
  const list = await B.handleBukaBlokir(db, { text: 'BUKA', phone: '6281200000001',
    isAdmin: true, messageId: 's1', ...h });
  assert.match(list.reply, /10\.99\.0\.11/);
  assert.match(list.reply, /AA:BB:CC:00:00:01/);
  const pick = await B.handleBukaBlokir(db, { text: 'BUKA 1', phone: '6281200000001',
    isAdmin: true, messageId: 's2', ...h });
  assert.equal(pick.executed, true);
  assert.match(pick.reply, /Blokir dibuka: IP 10\.99\.0\.11 \+ MAC AA:BB:CC:00:00:01/);
  const denied = await B.handleBukaBlokir(db, { text: 'BUKA', phone: '6281200000002',
    isAdmin: false, messageId: 's3', ...h });
  assert.equal(denied.executed, false);
  assert.doesNotMatch(denied.reply, /10\.99\.0\.11/);
});

test('arsip hapus permanen utuh: nomor/NIK/tanggal lahir/password', () => {
  const svc = require('../services/customerPermanentDeleteService');
  const snap = svc.archiveCustomerSnapshot({
    id: 9, name: 'Budi Uji', nik: '3201234567890001', phone: '081234567890',
    birth_date: '1990-01-01', pppoe_username: 'budi', pppoe_password: 'sandi-pppoe',
    hotspot_username: 'budi-hs', hotspot_password: 'sandi-hs', password: 'sandi-lama',
    mac_address: 'AA:BB:CC:00:00:01', static_ip: '10.0.0.7', balance: 0
  });
  assert.equal(snap.phone, '081234567890');
  assert.equal(snap.nik, '3201234567890001');
  assert.equal(snap.birth_date, '1990-01-01');
  assert.equal(snap.pppoe_password, 'sandi-pppoe');
  assert.equal(snap.hotspot_password, 'sandi-hs');
  assert.equal(snap.password, 'sandi-lama');
  assert.equal(snap.mac_address, 'AA:BB:CC:00:00:01');
  assert.equal(snap.static_ip, '10.0.0.7');
  assert.ok(!('phone_masked' in snap));
});

test('Money Review admin: payload mentah tampil, route khusus admin', () => {
  const adm = read('routes/adminPortal.js');
  assert.match(adm, /router\.get\('\/api\/money-review', requireAdminSession, restrictToAdmin/);
  assert.match(adm, /router\.get\('\/money-review', requireAdminSession, restrictToAdmin/);
  // Payload topup tidak lagi dibuang dari respons admin.
  assert.doesNotMatch(adm, /const \{ payment_payload, \.\.\.safe \} = r;/);
  assert.match(adm, /voucher_code, voucher_password, wa_error/);
  const m34 = read('services/moneyAudit34Service.js');
  assert.match(m34, /payload_json: typeof row\.payload_json/);
  const view = read('views/admin/money_review.ejs');
  assert.match(view, /function payloadOf\(r\)/);
  assert.match(view, /Payload mentah/);
  assert.ok((view.match(/payloadOf\(r\)/g) || []).length >= 5,
    'payload tampil di topup/bukti/voucher/antrean');
  assert.doesNotMatch(view, /parts\[0\] \+ ' \*\*\*'/);
});
