'use strict';
// Nama file lama dipertahankan (file permanen manifest);
// perilaku sekarang default 6 Imam 2026-12-31.
const assert = require('assert');
const fs = require('fs');
const read = (p) => fs.readFileSync(p, 'utf8');
let n = 0;
const ok = (cond, msg) => { assert(cond, msg); n++; };

const vouchers = read('views/admin/vouchers.ejs');
ok(vouchers.includes('id="codeLength" type="number" min="4" max="16" value="6"'), 'form generate default 6');
ok(vouchers.includes('codeLengthManual'), 'pilihan manual panjang dihormati');

const packages = read('views/admin/vouchers_packages.ejs');
ok(packages.includes('id="form_code_length" type="number" min="6" max="16" value="6"'), 'form paket baru default/minimum 6');
ok(packages.includes('effectivePackageCodeLength'), 'edit paket lama tampil efektif 6');

const db = read('config/database.js');
ok((db.match(/code_length INTEGER NOT NULL DEFAULT 6/g) || []).length >= 2, 'skema batch dan paket default 6');

ok(read('utils/voucherPackageSync.js').includes("'', 6, 'mixed'"), 'sinkron profil baru panjang 6');
ok(read('utils/voucherBatchCodes.js').includes('DEFAULT_VOUCHER_CODE_LENGTH = 6'), 'util default 6');
ok(read('routes/customerAPI.js').includes('code_length: 6, codeLength: 6'), 'APK voucherDefaults 6');
const apk = read('android-app/app/src/main/java/net/gobes/billing/ui/admin/AdminVouchersFragment.kt');
ok(apk.includes('put("codeLength", 6)'), 'APK satuan default 6');
ok(apk.includes('setSelection(2) // 6 karakter default'), 'APK batch default 6');

const { resolveVoucherCodeOptions, voucherCodeMetadata } = require('../utils/voucherBatchCodes');
ok(voucherCodeMetadata({ prefix: '7h', code_length: 8, charset: 'mixed' }).code_length === 6, 'paket lama tersimpan 8 efektif 6');
ok(voucherCodeMetadata({ prefix: '7h', code_length: 12, charset: 'mixed' }).code_length === 12, 'manual >8 dihormati');
ok(resolveVoucherCodeOptions({}, { prefix: '13h', code_length: 8, charset: 'mixed' }).codeLength === 6, 'seller 13h total 6');
ok(resolveVoucherCodeOptions({ codeLength: 10, prefix: '7h' }, null).codeLength === 10, 'manual 10 dihormati');
ok(resolveVoucherCodeOptions({ prefix: 'GBNET-', charset: 'mixed' }, null).codeLength >= 9, 'prefix panjang menaikkan default');

console.log('test-voucher-panjang-default-8 (default 6): ' + n + ' lulus');
