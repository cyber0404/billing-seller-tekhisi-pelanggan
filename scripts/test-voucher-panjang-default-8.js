'use strict';
const assert = require('assert');
const fs = require('fs');
const read = (p) => fs.readFileSync(p, 'utf8');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

const vouchers = read('views/admin/vouchers.ejs');
ok(vouchers.includes('id="codeLength" type="number" min="4" max="16" value="8"'), 'form generate default 8');
ok(vouchers.includes('Number(pkg.code_length || 8)'), 'paket tanpa panjang fallback 8');
ok(!vouchers.includes('codeLength\')?.value || 6'), 'tidak ada fallback generate 6');

const packages = read('views/admin/vouchers_packages.ejs');
ok(packages.includes('id="form_code_length" type="number" min="4" max="16" value="8"'), 'form paket baru default 8');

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
  ok(/(code_length|codeLength)[^\n]{0,100}\|\| 8\b/.test(src), file + ' fallback 8');
}

ok(read('routes/customerPortal.js').includes('let codeLength = 8;'), 'online portal default 8');
ok(read('app-customer.js').includes('let codeLength = 8;'), 'online customer default 8');
ok(read('services/gobesnetUpdateService.js').includes("'scripts/test-voucher-panjang-default-8.js'"), 'tes masuk file permanen');

console.log('test-voucher-panjang-default-8: ' + n + ' lulus');
