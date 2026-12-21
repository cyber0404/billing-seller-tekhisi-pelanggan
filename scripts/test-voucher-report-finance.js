'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const { isIntentionallyDisabledVoucherProfile, recordedVoucherMonth, reconcileVoucherReportMonth } = require('../utils/voucherReportFinance');
assert.strictEqual(isIntentionallyDisabledVoucherProfile('30-Hari'), true);
assert.strictEqual(isIntentionallyDisabledVoucherProfile(' 30 hari '), true);
assert.strictEqual(isIntentionallyDisabledVoucherProfile('7-Hari'), false);
const db = { prepare(sql) { return { get() {
  return sql.includes('agent_transactions') ? { amount: 18000, count: 1 } : { amount: 5000, count: 1 };
} }; } };
const rec = recordedVoucherMonth(db, 2026, 12);
assert.deepStrictEqual(rec, { amount: 23000, count: 2, seller: { amount: 18000, count: 1 }, public: { amount: 5000, count: 1 } });
const cur = reconcileVoucherReportMonth({ recorded: rec, isCurrentMonth: true, currentOmzet: {
  partial: false, partialLabel: null, source: 'sumber sama Dashboard',
  month: { amount: 445000, count: 100, recorded: rec, activationUnrecorded: { amount: 422000, count: 98 } }
}});
assert.strictEqual(cur.amount, 445000);
assert.strictEqual(cur.activationUnrecorded.amount, 422000);
const hist = reconcileVoucherReportMonth({ recorded: rec, isPastMonth: true });
assert.strictEqual(hist.amount, 23000);
assert.strictEqual(hist.activationUnrecorded.amount, null);
assert.match(hist.partialLabel, /historis belum terbaca/);
const admin = fs.readFileSync(path.join(root, 'routes/adminPortal.js'), 'utf8');
assert.match(admin, /intentionallyDisabled30 \? 0/);
assert.match(admin, /voucherOmzetYear \+= voucherOmzet\.amount/);
assert.match(admin, /REKONSILIASI OMZET VOUCHER/);
assert.match(admin, /status IN \('paid','lunas'\) AND period_year/);
const report = fs.readFileSync(path.join(root, 'views/admin/reports.ejs'), 'utf8');
assert.match(report, /Rekonsiliasi Omzet Voucher/);
assert.doesNotMatch(report, /penjualan voucher Seller Voucher tidak dihitung di sini/);
console.log('voucher-report-finance ok');
