'use strict';
// Slice A profil hotspot voucher: fondasi remc+owner profil baru,
// konfirmasi timpa on-login non-template, parser ntc/Rp0 browser &
// Telegram sama server, validasi validity/nama sebelum dibakar.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const {
  parseMikhmonOnLogin, validateVoucherValidity,
  validateVoucherProfileName, isMikhmonTemplateOnLogin,
} = require('../utils/mikhmonParser');

// --- Parser server: rem/remc/ntc, Rp0 eksplisit hanya allowZero ---
for (const mode of ['rem', 'remc', 'ntc']) {
  assert.deepStrictEqual(
    parseMikhmonOnLogin(`:put (",${mode},1000,7d,5000,,Disable,");`),
    { validity: '7d', price: 5000, cost: 1000 }, mode);
  assert.deepStrictEqual(
    parseMikhmonOnLogin(`:put (",${mode},0,7d,0,,Disable,");`, { allowZeroPrice: true }),
    { validity: '7d', price: 0, cost: 0 }, mode + ' Rp0');
  // Jalur penjualan bawaan tetap menolak Rp0.
  assert.strictEqual(parseMikhmonOnLogin(`:put (",${mode},0,7d,0,,Disable,");`), null, mode + ' Rp0 default');
}

// --- Validasi validity server ---
for (const [input, normalized] of [['7h', '7h'], ['1d', '1d'], ['1d12h', '1d12h'],
  ['4w2d', '4w2d'], ['7 hari', '7d'], ['12:00:00', '12:00:00'], [' 2W ', '2w']]) {
  const r = validateVoucherValidity(input);
  assert(r.ok && r.validity === normalized && r.seconds > 0, `validity sah ${input}: ${JSON.stringify(r)}`);
}
for (const input of ['', '0', '0d', '0h0m', '00:00:00', '1x', 'd1', '1', '1.5d',
  '-1d', '1d";evil', '$1d', '1d-|-x', "1d'", '1d;rm', '12:99:00']) {
  assert.strictEqual(validateVoucherValidity(input).ok, false, `validity tolak ${input}`);
}

// --- Validasi nama profil server ---
for (const name of ['7-Jam', 'Reguler 30 Hari', 'Promo_2']) {
  assert(validateVoucherProfileName(name).ok, `nama sah ${name}`);
}
for (const name of ['', '  ', 'a"b', "a'b", 'a`b', 'a$b', 'a-|-b', 'a;b', 'a\\b']) {
  assert.strictEqual(validateVoucherProfileName(name).ok, false, `nama tolak ${name}`);
}

// --- Fungsi browser diekstrak dari ejs dan dijalankan apa adanya ---
const ejs = fs.readFileSync('views/admin/mikrotik.ejs', 'utf8');
const sliceStart = ejs.indexOf('  function parseMikhmonOnLogin(script) {');
const sliceEnd = ejs.indexOf('  // Load initial card summary stats on page load');
assert(sliceStart > 0 && sliceEnd > sliceStart, 'slice fungsi hotspot ditemukan');
const browser = vm.runInNewContext(
  "let hpOriginalOnLogin = '', hpOriginalMeta = null, hpOriginalName = '';\n"
  + ejs.slice(sliceStart, sliceEnd)
  + '\n;({ parseMikhmonOnLogin, planHotspotProfileSave, buildMikhmonOnLoginScript,'
  + ' validateVoucherValidityInput, validateVoucherProfileNameInput, isMikhmonTemplateOnLogin });',
  { document: { getElementById: () => ({ value: '', style: {}, textContent: '' }) }, navigator: {}, console });

// Parser browser setara server termasuk ntc/Rp0 + mode.
for (const mode of ['rem', 'remc', 'ntc']) {
  const meta = browser.parseMikhmonOnLogin(`:put (",${mode},0,7d,0,,Disable,");`);
  assert(meta && meta.mode === mode && meta.validity === '7d' && meta.price === 0,
    `browser ${mode} Rp0: ${JSON.stringify(meta)}`);
}
// Validator browser cermin server.
for (const v of ['1d12h', '4w2d']) assert(browser.validateVoucherValidityInput(v).ok, v);
for (const v of ['0d', '1x', '1d";evil']) assert(!browser.validateVoucherValidityInput(v).ok, v);
for (const n of ['a"b', 'a$b', 'a-|-b']) assert(!browser.validateVoucherProfileNameInput(n).ok, n);

const plan = browser.planHotspotProfileSave;

// 1) Profil baru hanya Nama+Rate (harga/durasi default form):
//    fondasi remc+owner dibakar saat simpan, nama sinkron.
let r = plan({ id: '', name: 'Baru', cost: '0', price: '0', validity: '1d',
  originalScript: '', originalMeta: null, originalName: '', overwriteConfirmed: false });
assert.strictEqual(r.action, 'build');
assert(r.script.includes(':put (",remc,0,1d,0,,Disable,");'), 'meta remc default jujur');
assert(r.script.includes('comment=mikhmon owner=($mon.$yr)'), 'owner record');
assert(r.script.includes('comment="Monitor Profile Baru"'), 'nama sinkron saat simpan');
assert(r.script.includes('-|-Baru-|-'), 'nama di record omzet');
assert(isMikhmonTemplateOnLogin(r.script) && browser.isMikhmonTemplateOnLogin(r.script),
  'script hasil = template fondasi');
const templateScript = r.script;
// Nama diisi sesudah harga: script tetap memakai nama final.
r = plan({ id: '', name: 'Sesudah Harga', cost: '1000', price: '5000', validity: '1d12h',
  originalScript: '', originalMeta: null, originalName: '', overwriteConfirmed: false });
assert(r.script.includes('Monitor Profile Sesudah Harga')
  && r.script.includes(',remc,1000,1d12h,5000,'), 'nama final + validity majemuk');

// 2) Edit ntc/Rp0 tanpa menyentuh Harga/Durasi: script asli utuh,
//    durasi 7d dari script tidak berubah jadi 1d.
const ntcScript = ':put (",ntc,0,7d,0,,Disable,"); {:local x 1;}';
const ntcMeta = { cost: 0, price: 0, validity: '7d' };
r = plan({ id: '*1', name: 'Gratis', originalName: 'Gratis', cost: '0', price: '0',
  validity: '7d', originalScript: ntcScript, originalMeta: ntcMeta, overwriteConfirmed: false });
assert.strictEqual(r.action, 'keep-original', 'ntc/Rp0 untouched dipertahankan');
// Sentuh harga pada ntc non-template: wajib konfirmasi dulu.
r = plan({ id: '*1', name: 'Gratis', originalName: 'Gratis', cost: '0', price: '5000',
  validity: '7d', originalScript: ntcScript, originalMeta: ntcMeta, overwriteConfirmed: false });
assert.strictEqual(r.action, 'confirm-required', 'timpa ntc wajib centang');
r = plan({ id: '*1', name: 'Gratis', originalName: 'Gratis', cost: '0', price: '5000',
  validity: '7d', originalScript: ntcScript, originalMeta: ntcMeta, overwriteConfirmed: true });
assert.strictEqual(r.action, 'build');
assert.strictEqual(r.overwritesOriginal, true);
assert(r.script.includes(',remc,0,7d,5000,'), 'durasi 7d dipertahankan, bukan 1d');

// Edit script custom non-template: sentuh Beli/Jual/Durasi masing-masing wajib konfirmasi.
const customScript = ':put (",rem,1000,1d,5000,,Disable,"); {:local custom 1;}';
const customMeta = { cost: 1000, price: 5000, validity: '1d' };
for (const change of [{ cost: '2000' }, { price: '6000' }, { validity: '2d' }]) {
  r = plan({ id: '*2', name: 'Custom', originalName: 'Custom', cost: '1000', price: '5000',
    validity: '1d', originalScript: customScript, originalMeta: customMeta,
    overwriteConfirmed: false, ...change });
  assert.strictEqual(r.action, 'confirm-required', `custom ${JSON.stringify(change)}`);
}
// Edit template sendiri / script kosong: bakar ulang tanpa konfirmasi.
r = plan({ id: '*3', name: 'Baru', originalName: 'Baru', cost: '0', price: '9000',
  validity: '1d', originalScript: templateScript,
  originalMeta: { cost: 0, price: 0, validity: '1d' }, overwriteConfirmed: false });
assert(r.action === 'build' && r.overwritesOriginal === false, 'template sendiri bebas timpa');
r = plan({ id: '*4', name: 'Kosong', originalName: 'Kosong', cost: '0', price: '9000',
  validity: '1d', originalScript: '', originalMeta: { cost: 0, price: 0, validity: '1d' },
  overwriteConfirmed: false });
assert(r.action === 'build' && r.overwritesOriginal === false, 'script kosong dapat fondasi');
// Rename: template disinkronkan, non-template dipertahankan.
r = plan({ id: '*3', name: 'NamaBaru', originalName: 'Baru', cost: '0', price: '0',
  validity: '1d', originalScript: templateScript,
  originalMeta: { cost: 0, price: 0, validity: '1d' }, overwriteConfirmed: false });
assert(r.action === 'build' && r.script.includes('Monitor Profile NamaBaru'), 'rename template sinkron');
r = plan({ id: '*2', name: 'CustomBaru', originalName: 'Custom', cost: '1000', price: '5000',
  validity: '1d', originalScript: customScript, originalMeta: customMeta, overwriteConfirmed: false });
assert.strictEqual(r.action, 'keep-original', 'rename non-template tidak menimpa script');

// 4) Validasi sebelum dibakar: nama/validity suntik & nol ditolak.
for (const bad of [{ name: 'a"b' }, { name: 'a-|-b' }, { name: 'a$b' },
  { validity: '0d' }, { validity: '1x' }, { validity: '1d";evil' }, { price: '-5' }]) {
  r = plan({ id: '', name: 'Ok', cost: '0', price: '0', validity: '1d',
    originalScript: '', originalMeta: null, originalName: '', overwriteConfirmed: false, ...bad });
  assert.strictEqual(r.action, 'error', `tolak ${JSON.stringify(bad)}`);
}
assert.strictEqual(browser.buildMikhmonOnLoginScript(5000, '1d";evil', 0, 'Ok'), '');
assert.strictEqual(browser.buildMikhmonOnLoginScript(5000, '1d', 0, 'a";evil'), '');

// UI konfirmasi: kotak cadangan readonly + salin + centang + confirm.
for (const needle of ['id="hp_overwrite_box"', 'id="hp_onlogin_backup" rows="4" readonly',
  'id="hp_overwrite_confirm"', 'copyHotspotOnLoginBackup()', 'Salin cadangan',
  'on-login lama profil ini akan diganti', 'localStorage.setItem(\'hp_onlogin_backup_',
  'planHotspotProfileSave({']) {
  assert(ejs.includes(needle), `UI ${needle}`);
}
// Nama tidak memicu sync saat ketik; sinkronisasi nama saat Simpan.
assert(ejs.includes('<input class="fc" id="hp_name" required>'), 'nama tanpa oninput sync');

// 3) Telegram: parser yang sama dengan server (ntc/Rp0 ditawarkan).
const telegram = fs.readFileSync('services/telegramBot.js', 'utf8');
const parseLine = telegram.match(/const parseMikhmon = .*;/);
assert(parseLine, 'parseMikhmon Telegram ditemukan');
assert(!telegram.includes('[",]rem[",]?'), 'parser lokal rem-saja hilang');
const tgParse = vm.runInNewContext(
  parseLine[0] + '\n;parseMikhmon;', { parseMikhmonOnLogin });
for (const mode of ['rem', 'remc', 'ntc']) {
  assert.deepStrictEqual(tgParse(`:put (",${mode},0,7d,0,,Disable,");`),
    { validity: '7d', price: 0, cost: 0 }, `telegram ${mode} Rp0`);
}
assert(telegram.includes('.filter((p) => p && parseMikhmon(p.onLogin))'),
  'menu Telegram memakai parser bersama');

console.log('voucher profil fondasi ok');
