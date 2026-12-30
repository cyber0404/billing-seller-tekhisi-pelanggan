'use strict';
const assert = require('assert');
const fs = require('fs');
const read = (p) => fs.readFileSync(p, 'utf8');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

const vouchers = read('views/admin/vouchers.ejs');
ok(vouchers.includes('id="codeLength" type="number" min="4" max="16" value="8"'), 'form generate default 8');
ok(vouchers.includes('applyDefaultCodeLength'), 'paket lama tidak menimpa default 8');
ok(vouchers.includes('codeLengthManual'), 'pilihan manual panjang dihormati');
ok(!vouchers.includes("getElementById('codeLength').value = Number(pkg.code_length"),
  'form tidak ditimpa panjang paket lama');
ok(!vouchers.includes('codeLength\')?.value || 6'), 'tidak ada fallback generate 6');

const packages = read('views/admin/vouchers_packages.ejs');
ok(packages.includes('id="form_code_length" type="number" min="8" max="16" value="8"'), 'form paket baru default/minimum 8');
ok(packages.includes('effectivePackageCodeLength'), 'edit paket lama tampil efektif minimal 8');

const db = read('config/database.js');
ok((db.match(/code_length INTEGER NOT NULL DEFAULT 8/g) || []).length >= 2, 'skema batch dan paket default 8');
ok(!/code_length INTEGER NOT NULL DEFAULT [46]\b/.test(db), 'skema tidak default 4/6');

const sync = read('utils/voucherPackageSync.js');
ok(sync.includes("'', 8, 'mixed'"), 'sinkron profil baru panjang 8');

for (const file of [
  'routes/adminPortal.js',
  'routes/customerAPI.js',
  'routes/customerPortal.js',
  'services/agentService.js',
  'app-customer.js'
]) {
  const src = read(file);
  ok(!/(code_length|codeLength)[^\n]{0,100}\|\| 6\b/.test(src), file + ' tidak fallback 6');
  // Default 8 satu sumber utils/voucherBatchCodes
  // (voucherCodeMetadata/resolveVoucherCodeOptions), bukan
  // fallback || 8 yang tersebar per file.
  ok(/(code_length|codeLength)[^\n]{0,100}\|\| 8\b/.test(src) ||
     /resolveVoucherCodeOptions|voucherCodeMetadata/.test(src),
     file + ' default 8 satu sumber');
}
const codesUtil = read('utils/voucherBatchCodes.js');
ok(codesUtil.includes('DEFAULT_VOUCHER_CODE_LENGTH = 8'),
  'util kode default panjang 8');
ok(read('routes/customerPortal.js').includes('resolveVoucherCodeOptions({}, pkg, { strongCore: true })'),
  'online portal default 8 via util satu sumber');
ok(read('app-customer.js').includes('resolveVoucherCodeOptions({}, pkg, { strongCore: true })'),
  'online customer default 8 via util satu sumber');
// Perilaku nyata util: paket lama 6 prefix 7h efektif 8, manual 6 tetap.
const { resolveVoucherCodeOptions, voucherCodeMetadata } =
  require('../utils/voucherBatchCodes');
const lama = { prefix: '7h', code_length: 6, charset: 'mixed' };
ok(voucherCodeMetadata(lama).code_length === 8, 'metadata paket lama efektif 8');
ok(resolveVoucherCodeOptions({}, lama).codeLength === 8, 'generate paket lama default 8');
ok(resolveVoucherCodeOptions({ codeLength: 6, prefix: '7h' }, lama).weakCore === true,
  'manual 6 tetap 6 dan lemah (peringatan)');
ok(resolveVoucherCodeOptions({ prefix: 'GBNET-', charset: 'mixed' }, null).codeLength >= 11,
  'prefix panjang menaikkan default agar inti cukup');
ok(read('services/gobesnetUpdateService.js').includes("'scripts/test-voucher-panjang-default-8.js'"), 'tes masuk file permanen');

console.log('test-voucher-panjang-default-8: ' + n + ' lulus');
