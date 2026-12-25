'use strict';
/* Regresi generate voucher /admin/vouchers (gambar Imam 22 Des 2026):
   profil 7-Jam Rp2.500, jumlah 5, mode voucher, huruf & angka,
   panjang 6, awalan 7h, seller fisik ADHAR.
   Bug lama: input harga step=1000 membuat 2500 tidak valid di browser
   (stepMismatch) padahal itu harga profil persis dari MikroTik.
   Tes ini lokal saja: tidak menyentuh MikroTik, WA, atau pembayaran. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (name, c) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (actual, expected, name) => {
  assert.strictEqual(actual, expected, `${name}: ${actual} !== ${expected}`);
  n++; console.log('ok -', name);
};

// --- Harga profil persis terbaca dari metadata Mikhmon ---
const { parseMikhmonOnLogin, resolveVoucherProfileMetadata } = require('../utils/mikhmonParser');
const meta = parseMikhmonOnLogin(':put (",rem,2000,7h,2500,,Disable,");');
eq(meta.price, 2500, 'harga profil 7-Jam terbaca persis Rp2.500');
eq(meta.validity, '7h', 'durasi profil 7-Jam terbaca 7h');

// --- Screenshot Imam 22 Des 07.34: profil tampil 7-Jam Rp2.500 \u2022 7h
// tetapi generate ditolak metadata Mikhmon. Metadata efektif harus
// satu sumber: on-login MikroTik bila sah, Paket Voucher router+
// profile sama bila bacaan on-login kosong/parsial. ---
const pkg7Jam = { price: 2500, validity: '7h', prefix: '7h', code_length: 6, charset: 'mixed', is_active: 1 };
const metaDariPaket = resolveVoucherProfileMetadata(
  { name: '7-Jam', 'on-login': '' }, pkg7Jam);
eq(metaDariPaket.price, 2500, 'on-login kosong: harga dari Paket Voucher Rp2.500');
eq(metaDariPaket.validity, '7h', 'on-login kosong: durasi dari Paket Voucher 7h');
eq(metaDariPaket.source, 'paket', 'sumber metadata cadangan = Paket Voucher');
const metaParsial = resolveVoucherProfileMetadata(
  { name: '7-Jam', 'on-login': ':put (",rem,2000,7h,0,,Disable,");' }, pkg7Jam);
eq(metaParsial.price, 2500, 'on-login harga Rp0 parsial dilengkapi Paket Voucher');
eq(metaParsial.validity, '7h', 'on-login parsial durasi tetap 7h');
const metaMikrotik = resolveVoucherProfileMetadata(
  { name: '7-Jam', 'on-login': ':put (",rem,2000,7h,2500,,Disable,");' },
  { price: 9999, validity: '1d' });
eq(metaMikrotik.price, 2500, 'on-login sah menang atas Paket Voucher');
eq(metaMikrotik.source, 'mikrotik', 'sumber metadata utama = MikroTik');
ok('konflik MikroTik vs Paket ditandai, tidak diubah diam-diam',
  metaMikrotik.price_conflict && metaMikrotik.validity_conflict);
eq(resolveVoucherProfileMetadata({ name: 'X', 'on-login': '' }, null), null,
  'tanpa MikroTik dan tanpa Paket tetap ditolak jujur');
const adminSrc = read('routes/adminPortal.js');
ok('generate web memakai resolver metadata satu sumber',
  adminSrc.includes('resolveVoucherProfileMetadata(candidate, pkg)')
  && adminSrc.includes('effective_price')
  && !adminSrc.includes('Profile belum memiliki metadata harga/durasi (Format Mikhmon)'));
ok('UI voucher memakai metadata efektif server',
  read('views/admin/vouchers.ejs').includes('effectiveProfileMeta(p)')
  && read('views/admin/vouchers_packages.ejs').includes('effectiveProfileMeta(profile)'));
const customerApiSrc = read('routes/customerAPI.js');
ok('opsi/generate APK memakai metadata Paket Voucher yang sama',
  customerApiSrc.includes('resolveVoucherProfileMetadata(p, pkg)')
  && (customerApiSrc.match(/= fillVoucherMetadataFromPackage\(routerId, profileName, price, validity\)/g) || []).length === 2);

// --- Semua input harga voucher menerima harga profil persis ---
// Validitas step HTML: (value - min) harus kelipatan step.
function stepValid(value, min, step) {
  if (step === 'any') return true;
  const s = Number(step);
  if (!Number.isFinite(s) || s <= 0) return true; // step bawaan 1
  return Math.abs(((value - min) / s) - Math.round((value - min) / s)) < 1e-9;
}
function inputAttrs(html, id) {
  const m = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))
    || html.match(new RegExp(`<input[^>]*id="${id.replace('${idx}', '\\$\\{idx\\}')}"[^>]*>`));
  assert(m, 'input #' + id + ' ditemukan');
  const tag = m[0];
  const attr = (name) => {
    const a = tag.match(new RegExp(`${name}="([^"]*)"`));
    return a ? a[1] : null;
  };
  return { tag, min: Number(attr('min') || 0), step: attr('step') || '1' };
}
const surfaces = [
  ['views/admin/vouchers.ejs', 'price', 'harga buat batch'],
  ['views/admin/vouchers_packages.ejs', 'form_price', 'harga paket voucher'],
  ['views/admin/mikrotik.ejs', 'hp_price', 'harga jual profil hotspot'],
  ['views/admin/mikrotik.ejs', 'hp_cost', 'harga beli profil hotspot'],
  ['views/admin/agents.ejs', 'ap-sell-${idx}', 'harga jual seller'],
  ['views/admin/agents.ejs', 'ap-buy-${idx}', 'harga beli seller'],
];
for (const [file, id, label] of surfaces) {
  const { min, step } = inputAttrs(read(file), id);
  for (const price of [2500, 3500, 5000, 8000, 18000]) {
    ok(`${label} menerima Rp${price} (step=${step})`, stepValid(price, min, step));
  }
}
ok('tidak ada lagi step=1000 di harga batch voucher',
  !read('views/admin/vouchers.ejs').includes('id="price" type="number" min="0" step="1000"'));

// --- Server menerima harga profil persis (tidak dibulatkan ke ribuan) ---
const adminPortal = read('routes/adminPortal.js');
ok('server batch menerima harga isian apa adanya',
  adminPortal.includes('price = p;') &&
  adminPortal.includes('Number.isInteger(p) || p <= 0')
  && !/price[^;\n]*\/\s*1000|Math\.round\([^)]*\/\s*1000/.test(adminPortal.slice(
    adminPortal.indexOf("router.post('/api/vouchers/batches'"),
    adminPortal.indexOf("router.post('/api/vouchers/batches/:id/sync'"))));

// --- Generate lokal 5 voucher persis seperti gambar Imam ---
// Pakai fungsi genCode asli dari routes/adminPortal.js, bukan salinan.
const genSrc = adminPortal.match(/function genCode\(len, charset\) \{[\s\S]*?\n\}/);
assert(genSrc, 'genCode asli ditemukan');
const { generateVoucherCode } = require('../utils/voucherBatchCodes');
const genCode = new Function('generateVoucherCode',
  genSrc[0] + '; return genCode;')(generateVoucherCode);

const payload = {
  profile: '7-Jam', qty: 5, price: '2500', mode: 'voucher',
  charset: 'mixed', codeLength: 6, prefix: '7h', seller: 'ADHAR',
};
// Harga isian form (string dari input) -> harga batch server.
let price = Number(metaDariPaket.price || 0);
if (String(payload.price).trim() !== '') {
  const p = Number(payload.price);
  assert(Number.isFinite(p) && p >= 0, 'harga tidak valid');
  price = Math.floor(p);
}
eq(price, 2500, 'harga batch = harga profil persis, bukan Rp3.000/Rp2.000');
eq(metaDariPaket.validity, '7h', 'durasi batch generate lokal 7h dari Paket Voucher');

const { buildMikhmonVoucherComment } = require('../utils/voucherSourceSummary');
const comment = buildMikhmonVoucherComment({
  batchId: 9, date: new Date('2026-12-22T07:41:00+07:00'),
  owner: payload.seller, validity: metaDariPaket.validity
});
eq(comment, 'vc-9-12.22.26-Adhar 7h',
  'comment Mikhmon ciri omzet seller fisik ADHAR');

const codes = new Set();
const vouchers = [];
while (vouchers.length < payload.qty) {
  const coreLen = Math.max(4, Math.min(16, payload.codeLength - payload.prefix.length));
  const userCode = payload.prefix + genCode(coreLen, payload.charset);
  if (codes.has(userCode)) continue;
  codes.add(userCode);
  vouchers.push({ code: userCode, password: userCode, profile: payload.profile, comment });
}
eq(vouchers.length, 5, 'tergenerate tepat 5 voucher');
eq(new Set(vouchers.map((v) => v.code)).size, 5, '5 kode unik, tidak dobel');
for (const v of vouchers) {
  ok(`kode ${v.code} awalan 7h + huruf/angka, panjang 6`,
    /^7h[abcdefghjkmnpqrstuvwxyz23456789]{4}$/.test(v.code));
  eq(v.password, v.code, `mode voucher: kata sandi = nama pengguna (${v.code})`);
  eq(v.profile, '7-Jam', 'profil voucher 7-Jam');
  eq(v.comment, comment, 'comment seller fisik sama di semua voucher');
}
console.log('contoh hasil generate lokal:', vouchers.map((v) => v.code).join(', '),
  '| harga Rp' + price.toLocaleString('id-ID'), '| comment', comment);

console.log(`\n${n} pemeriksaan lulus.`);
