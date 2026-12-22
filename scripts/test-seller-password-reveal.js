'use strict';
/* Password Seller Voucher: tersamar di daftar + modal Ubah,
   lihat/salin khusus admin login teraudit, hash jujur reset,
   kosong tetap password lama, tidak bocor publik/export. */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const root = path.resolve(__dirname, '..');
const read = (r) => fs.readFileSync(path.join(root, r), 'utf8');
let n = 0;
const ok = (c, name) => { assert(c, name); n++; console.log('ok -', name); };
const eq = (a, b, name) => { assert.strictEqual(a, b, `${name}: ${a} !== ${b}`); n++; console.log('ok -', name); };

const { sellerPasswordState, revealSellerPassword } =
  require('../utils/sellerPasswordReveal');

eq(sellerPasswordState('rahasia123').revealable, true, 'password plaintext tersimpan bisa ditampilkan admin');
eq(revealSellerPassword({ username: 'adhar', password: 'rahasia123' }).password,
  'rahasia123', 'reveal mengembalikan password seller');
for (const hashed of [
  '$2b$10$abcdefghijklmnopqrstuv',
  '$argon2id$v=19$m=65536,t=3,p=4$abc',
  'pbkdf2:sha256:600000$salt$hash',
  'scrypt$16384$8$1$salt$hash'
]) {
  eq(sellerPasswordState(hashed).revealable, false, 'hash tidak dikarang jadi password asli');
  const r = revealSellerPassword({ username: 'x', password: hashed });
  eq(r.ok, false, 'hash ditolak reveal');
  ok(r.error.toLowerCase().includes('reset'), 'hash jujur minta reset password admin');
}
eq(revealSellerPassword({ username: 'x', password: '' }).code,
  'PASSWORD_EMPTY', 'password kosong jujur belum tersimpan');
eq(revealSellerPassword(null).code, 'NOT_FOUND', 'seller tidak ada ditolak');

const routes = read('routes/adminPortal.js');
ok(routes.includes("router.post('/agents/:id/password/reveal'"), 'endpoint reveal password seller ada');
ok(routes.includes('if (!req.session?.isAdmin)'), 'reveal khusus admin login, kasir/seller/publik ditolak');
ok(!routes.includes("'/agents/:id/password/reveal', requireAdminForAgentApi"),
  'reveal tidak memakai API key');
ok(routes.includes("x-gobes-admin-action"), 'reveal wajib header aksi admin anti CSRF sederhana');
ok(routes.includes("Cache-Control', 'no-store, private'"), 'respons password tidak disimpan cache');
ok(routes.includes('REVEAL_SELLER_PASSWORD'), 'lihat/salin password tercatat audit log');
ok(routes.includes('password TIDAK dicatat'), 'audit log tidak mencatat password');
ok(routes.includes('password_revealable'), 'daftar hanya membawa status tersamar');
ok(routes.includes('agent: withoutPassword([updatedAgent])[0]'),
  'respons batch harga tidak membocorkan password seller');
ok(!routes.includes('agents.csv') && !routes.includes('agents/export'),
  'tidak ada export daftar seller berisi password');

const view = read('views/admin/agents.ejs');
ok(view.includes('<th>Kata Sandi</th>'), 'kolom Kata Sandi di Daftar Seller Voucher');
ok(view.includes('••••••'), 'password tampil tersamar');
ok(view.includes('toggleSellerPassword'), 'tombol lihat password daftar seller');
ok(view.includes('copySellerPassword'), 'tombol salin password daftar seller');
ok(view.includes('toggleEditSellerPassword'), 'tombol lihat di modal Ubah Seller Voucher');
ok(view.includes('copyEditSellerPassword'), 'tombol salin di modal Ubah Seller Voucher');
ok(view.includes('reset kosong tetap memakai password lama') || view.includes('Reset kosong tetap password lama'),
  'modal: kosong tetap password lama, isi baru untuk ganti/reset');
ok(view.includes('id="ea-password-revealed"') && !view.includes('name="password" id="ea-password-revealed"'),
  'reveal modal terpisah readonly tanpa name, tidak ikut Simpan');
ok(view.includes("shown.value = '••••••';") && view.includes('menyembunyikan + mengosongkan'),
  'sembunyi reveal wajib mengosongkan tampilan password');
ok(view.includes("await fetchSellerPassword(id, 'copy')") && !view.includes("revealedSellerPasswords[id] || await fetchSellerPassword"),
  'salin daftar sesudah reveal tetap endpoint teraudit, bukan cache');
ok(view.includes("await fetchSellerPassword(editSellerId, 'modal-copy')") && !view.includes("input.value || await fetchSellerPassword(editSellerId, 'modal-copy')"),
  'salin modal sesudah reveal tetap audit, bukan nilai tampil/reset');
ok(!view.includes("input.value = await fetchSellerPassword(editSellerId, 'modal-view')"),
  'reveal modal tidak mengisi field reset berisiko Simpan');
ok(view.includes('Ter-hash — reset di Ubah'), 'hash tampil jujur reset di Ubah');
ok(!/\ba\.password(?!_)/.test(view),
  'password asli tidak ditanam di HTML daftar/modal');
ok(view.includes("session.isAdmin"), 'kolom password hanya admin');

const svc = read('services/agentService.js');
ok(svc.includes("String(data.password || '').trim() || existing.password"),
  'update kosong tetap memakai password lama');
const updater = read('services/gobesnetUpdateService.js');
ok(updater.includes("'utils/sellerPasswordReveal.js'"),
  'util reveal masuk daftar permanen updater');

console.log(`\n${n} pemeriksaan password seller lulus`);
