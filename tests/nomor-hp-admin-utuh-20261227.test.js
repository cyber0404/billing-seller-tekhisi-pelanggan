'use strict';
/* Nomor HP jangan disensor khusus Admin (Imam 2026-12-27):
   Audit Trail/Log Aktivitas, pencarian global admin, Money Review.
   Kasir/publik tetap tersamar. Fixture saja. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const audit = read('services/auditTrailService.js');
const admin = read('routes/adminPortal.js');
const api = read('routes/customerAPI.js');
const m34 = read('services/moneyAudit34Service.js');

test('identifier login gagal pelanggan dicatat utuh untuk Log Aktivitas admin', () => {
  const start = audit.indexOf('function maskLoginIdentifier');
  const end = audit.indexOf('// Audit satu percobaan login gagal');
  assert.ok(start > 0 && end > start);
  const fn = new Function(audit.slice(start, end) + '; return maskLoginIdentifier;')();
  assert.equal(fn('0812345678901', 'customer'), '0812345678901');
  assert.equal(fn('62812345678901', 'customer_api'), '62812345678901');
  assert.equal(fn('dara@example.com', 'customer'), 'dara@example.com');
  assert.equal(fn('', 'customer'), '-');
  assert.ok(!audit.slice(start, end).includes('••••'));
});

test('halaman/API audit tetap khusus admin utama', () => {
  assert.ok(admin.includes("router.get('/audit-logs', requireAdminSession, requireSidebarMenuAccess('audit_logs'), restrictToAdmin"));
  assert.ok(api.includes("router.get('/app/admin/audit-logs', requireAdminApiAuth, requireAdminOnlyApiAuth"));
});

test('detail audit WA nomor utuh + label Nomor HP', () => {
  assert.ok(audit.includes("phone: 'Nomor HP'"));
  assert.ok(admin.includes('phone: normalizedPhone ||'));
  assert.ok(api.includes('phone: auditBase?.phone ||'));
});

test('pencarian global: admin utuh, kasir tersamar', () => {
  assert.ok(admin.includes("phone: req.session?.isAdmin ? (c.phone || '') : ''"));
  assert.ok(admin.includes("req.session?.isAdmin ? String(c.phone) : String(c.phone).replace"));
});

test('money review khusus admin nomor pembeli utuh', () => {
  assert.ok(admin.includes("router.get('/money-review', requireAdminSession, restrictToAdmin"));
  assert.ok(admin.includes('buyerPhoneMasked: buyer_phone ||'));
  assert.ok(m34.includes('buyerPhoneMasked: row.buyer_phone || payload.buyerPhone ||'));
  assert.ok(!m34.includes('buyerPhoneMasked: maskPhone'));
});

test('publik tetap tersamar', () => {
  assert.ok(read('routes/customerPortal.js').includes('phone_masked: maskPhonePublic(customer.phone)'));
  assert.ok(api.includes('moneyPolicy.maskPhoneNormalized(cust.phone)'));
});
