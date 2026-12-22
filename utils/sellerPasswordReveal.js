'use strict';
/**
 * Password Seller Voucher untuk admin yang lupa username/password.
 * Nilai tersimpan saat ini plaintext (authenticate membandingkan
 * langsung), jadi admin login boleh melihat/menyalin lewat endpoint
 * khusus teraudit. Nilai berformat hash/enkripsi TIDAK dikarang
 * jadi password asli: jujur minta reset password oleh admin.
 */
const HASH_PATTERNS = [
  /^\$2[aby]\$\d{2}\$/, // bcrypt
  /^\$argon2(i|d|id)\$/, // argon2
  /^\$scrypt\$/i,
  /^scrypt[:$]/i,
  /^pbkdf2[:$]/i,
  /^\$7\$/, // scrypt modular crypt
  /^\$6\$/, // sha512crypt
  /^\$5\$/, // sha256crypt
  /^\$1\$/, // md5crypt
  /^(sha1|sha256|sha512|md5)[:$]/i,
  /^(enc|encrypted|aes|fernet)[:$]/i
];

function sellerPasswordState(stored) {
  const value = stored === null || stored === undefined ? '' : String(stored);
  if (!value) return { hasPassword: false, revealable: false, reason: 'empty' };
  if (HASH_PATTERNS.some((rx) => rx.test(value))) {
    return { hasPassword: true, revealable: false, reason: 'hashed' };
  }
  return { hasPassword: true, revealable: true, reason: null };
}

function revealSellerPassword(agent) {
  if (!agent) return { ok: false, code: 'NOT_FOUND', error: 'Seller Voucher tidak ditemukan.' };
  const state = sellerPasswordState(agent.password);
  if (!state.hasPassword) {
    return { ok: false, code: 'PASSWORD_EMPTY',
      error: 'Password seller belum tersimpan. Isi password baru di Ubah Seller Voucher.' };
  }
  if (!state.revealable) {
    return { ok: false, code: 'PASSWORD_HASHED',
      error: 'Password lama tersimpan ter-hash sehingga tidak bisa dibaca. Reset dengan mengisi password baru di Ubah Seller Voucher.' };
  }
  return { ok: true, username: agent.username || '', password: String(agent.password) };
}

module.exports = { sellerPasswordState, revealSellerPassword };
