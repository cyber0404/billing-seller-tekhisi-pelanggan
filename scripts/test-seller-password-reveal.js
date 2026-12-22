'use strict';
/* Password Seller Voucher: tampil PENUH khusus admin login di
   daftar + modal Ubah (Imam 2026-12-22), salin teraudit, hash
   jujur reset, kosong tetap lama, kasir/publik/export tanpa. */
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
ok(routes.includes('withAdminPasswordDisplay(agentSvc.getAllAgents(), req)'),
  'daftar password penuh hanya lewat helper khusus admin login');
ok(routes.includes('agent: withoutPassword([updatedAgent])[0]'),
  'respons batch harga tidak membocorkan password seller');
ok(!routes.includes('agents.csv') && !routes.includes('agents/export'),
  'tidak ada export daftar seller berisi password');

const view = read('views/admin/agents.ejs');
ok(view.includes('<th>Kata Sandi</th>'), 'kolom Kata Sandi di Daftar Seller Voucher');
ok(view.includes('a.password_display'), 'password tampil penuh di daftar seller admin');
ok(!view.includes('toggleSellerPassword'), 'tidak ada sensor/mata daftar seller lagi');
ok(view.includes('copySellerPassword'), 'tombol salin password daftar seller');
ok(!view.includes('toggleEditSellerPassword') && view.includes('a.password_display'),
  'modal Ubah tampil penuh tanpa mata/sensor');
ok(view.includes('copyEditSellerPassword'), 'tombol salin di modal Ubah Seller Voucher');
ok(view.includes('reset kosong tetap memakai password lama') || view.includes('Reset kosong tetap password lama'),
  'modal: kosong tetap password lama, isi baru untuk ganti/reset');
ok(view.includes('id="ea-password-revealed"') && !view.includes('name="password" id="ea-password-revealed"'),
  'reveal modal terpisah readonly tanpa name, tidak ikut Simpan');
ok(view.includes("shown.value = '';") && view.includes('clearEditSellerPasswordReveal'),
  'tutup modal mengosongkan tampilan password tersimpan');
ok(view.includes("await fetchSellerPassword(id, 'copy')") && !view.includes("revealedSellerPasswords[id] || await fetchSellerPassword"),
  'salin daftar sesudah reveal tetap endpoint teraudit, bukan cache');
ok(view.includes("await fetchSellerPassword(editSellerId, 'modal-copy')") && !view.includes("input.value || await fetchSellerPassword(editSellerId, 'modal-copy')"),
  'salin modal sesudah reveal tetap audit, bukan nilai tampil/reset');
ok(!view.includes("input.value = await fetchSellerPassword(editSellerId, 'modal-view')"),
  'reveal modal tidak mengisi field reset berisiko Simpan');
ok(view.includes('showSellerCopyToast') && view.includes("seller-copy-toast") &&
  view.includes("aria-live") && view.includes('z-index:4000'),
  'toast salin tampil di atas modal dengan aria-live');
ok((view.match(/Password seller tersalin ke clipboard\./g) || []).length >= 2,
  'salin daftar + modal sama-sama toast sukses');
ok((view.match(/flashButton\(btn, 'bi-check-lg', 'Tersalin'\)/g) || []).length >= 2,
  'tombol salin daftar + modal berubah centang Tersalin');
ok((view.match(/flashButton\(btn, 'bi-x-lg', 'Gagal'\)/g) || []).length >= 2 &&
  view.includes('showSellerCopyToast(e.message'),
  'salin gagal daftar + modal toast merah + tombol Gagal');
ok(view.includes("ok = document.execCommand('copy')") &&
  view.includes('Gagal menyalin ke clipboard'),
  'fallback clipboard memeriksa hasil, gagal tidak diklaim sukses');
ok(view.includes('btn.disabled = true') && view.includes('btn.disabled = false'),
  'tombol salin nonaktif selama proses, anti klik dobel');
ok(view.includes('Ter-hash — reset di Ubah'), 'hash tampil jujur reset di Ubah');
ok(!/\ba\.password(?!_)/.test(view),
  'password asli tidak ditanam di HTML daftar/modal');
ok(view.includes("session.isAdmin"), 'kolom password hanya admin');

// Uji jalan fungsi salin/toast dari view dengan DOM tiruan:
// sukses clipboard, fallback gagal, dan toast benar-benar tampil.
(async () => {
  const vm = require('vm');
  const start = view.indexOf('async function copyText');
  const end = view.indexOf('async function copySellerPassword');
  ok(start >= 0 && end > start, 'fungsi salin/toast bisa diekstrak untuk uji jalan');
  const els = {};
  const fakeEl = () => ({
    style: {}, dataset: {}, children: [],
    setAttribute(k, v) { this[k] = v; },
    focus() {}, select() {}, remove() { this.removed = true; }
  });
  const sandbox = {
    console, setTimeout, clearTimeout,
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      body: { appendChild(el) { if (el.id) els[el.id] = el; } },
      createElement: () => fakeEl(),
      getElementById: (id) => els[id] || null,
      execCommand: () => false
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(view.slice(start, end), sandbox);
  eq(await sandbox.copyText('x'), true, 'clipboard API sukses terkonfirmasi');
  sandbox.showSellerCopyToast('Password seller tersalin ke clipboard.', true);
  eq(els['seller-copy-toast'].textContent,
    '✓ Password seller tersalin ke clipboard.', 'toast sukses tampil bercentang');
  eq(els['seller-copy-toast'].style.opacity, '1', 'toast sukses terlihat');
  sandbox.navigator = {};
  let gagal = false;
  try { await sandbox.copyText('x'); } catch (e) { gagal = /Gagal menyalin/.test(e.message); }
  eq(gagal, true, 'fallback clipboard gagal melempar error, bukan sukses palsu');
  sandbox.showSellerCopyToast('Gagal menyalin ke clipboard.', false);
  eq(els['seller-copy-toast'].style.background, '#b91c1c', 'toast gagal merah');
  const btn = { innerHTML: '<i class="bi bi-clipboard"></i>', title: 'Salin', dataset: {} };
  sandbox.flashButton(btn, 'bi-check-lg', 'Tersalin');
  ok(btn.innerHTML.includes('Tersalin'), 'tombol berubah Tersalin sesudah salin');

  const svc = read('services/agentService.js');
  ok(svc.includes("String(data.password || '').trim() || existing.password"),
    'update kosong tetap memakai password lama');
  const updater = read('services/gobesnetUpdateService.js');
  ok(updater.includes("'utils/sellerPasswordReveal.js'"),
    'util reveal masuk daftar permanen updater');

  console.log(`\n${n} pemeriksaan password seller lulus`);
})().catch((e) => { console.error(e); process.exit(1); });
