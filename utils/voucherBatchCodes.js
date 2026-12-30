'use strict';
const crypto = require('crypto');
const { sanitizeVoucherPrefix } = require('./hotspotLoginQr');
/**
 * Generate kode batch voucher unik dengan BATAS percobaan.
 * Ruang kode bisa habis (qty melebihi kombinasi prefix+panjang+
 * charset, atau kode yang ada di DB sudah memenuhi ruangnya):
 * loop tanpa batas akan menggantung server selamanya. Sesudah
 * batas percobaan tercapai batch DITOLAK jujur (400), tidak
 * dibuat sebagian dan tidak digantung.
 */
function codeSpaceExhaustedError(qty, attempts) {
  const e = new Error(
    'Ruang kode voucher habis: ' + qty + ' kode unik tidak bisa dibuat ' +
    'dengan prefix/panjang/karakter ini (sudah ' + attempts + ' percobaan). ' +
    'Perpanjang kode, ganti prefix/karakter, atau kurangi jumlah. ' +
    'Batch tidak dibuat.');
  e.statusCode = 400;
  e.code = 'VOUCHER_CODE_SPACE_EXHAUSTED';
  return e;
}

/**
 * @param {object} opts
 * @param {number} opts.qty jumlah kode unik yang diminta
 * @param {() => {userCode:string}} opts.makeCode pembuat satu kode
 * @param {(code:string) => boolean} [opts.exists] kode sudah ada di DB
 * @param {number} [opts.maxAttempts] batas percobaan total
 * @returns {Array} daftar hasil makeCode() unik sebanyak qty
 */
function generateUniqueVoucherCodes({ qty, makeCode, exists, maxAttempts } = {}) {
  const target = Number(qty);
  if (!Number.isInteger(target) || target < 1) {
    const e = new Error('Jumlah batch voucher tidak valid.');
    e.statusCode = 400;
    throw e;
  }
  const limit = Number.isInteger(maxAttempts) && maxAttempts > 0
    ? maxAttempts
    : Math.max(1000, target * 50);
  const codes = new Set();
  const out = [];
  let attempts = 0;
  while (out.length < target) {
    if (attempts >= limit) throw codeSpaceExhaustedError(target, attempts);
    attempts++;
    const gen = makeCode();
    const code = gen && gen.userCode;
    if (!code || codes.has(code)) continue;
    if (exists && exists(code)) continue;
    codes.add(code);
    out.push(gen);
  }
  return out;
}


/** Charset voucher web<->APK satu peta; tak dikenal = null (ditolak). */
function normalizeVoucherCharset(raw, fallback = 'numbers') {
  const v = String(raw === undefined || raw === null || raw === '' ? fallback : raw)
    .trim().toLowerCase();
  const map = {
    numbers: 'numbers', number: 'numbers', numeric: 'numbers', digits: 'numbers',
    letters: 'letters', letter: 'letters', alpha: 'letters',
    mixed: 'mixed',
    alphanumeric_lower: 'alphanumeric_lower', alphanumericlower: 'alphanumeric_lower',
    alphanumeric: 'alphanumeric_lower', lower: 'alphanumeric_lower',
    alphanumeric_upper: 'alphanumeric_upper', alphanumericupper: 'alphanumeric_upper',
    upper: 'alphanumeric_upper'
  };
  return map[v] || null;
}

// Default panjang kode/password voucher Imam 2026-12-30: 8
// karakter. Nilai paket lama di bawah 8 (mis. 6 awalan 7h) adalah
// ingatan lama yang menimpa form jadi 6 lalu kena dialog kode
// lemah; efektifnya dinaikkan ke 8 di satu sumber ini. Pilihan
// manual eksplisit di body generate tetap menang (lihat
// resolveVoucherCodeOptions), tidak diam-diam diubah.
const DEFAULT_VOUCHER_CODE_LENGTH = 8;

// Inti acak minimum agar kode tidak mudah ditebak: angka murni
// butuh lebih panjang daripada campuran huruf+angka.
function minRandomCore(charset) {
  return normalizeVoucherCharset(charset) === 'numbers' ? 6 : 5;
}

/** Panjang bawaan aman: minimal 8 dan inti acak cukup. */
function defaultVoucherCodeLength(prefix, charset) {
  return Math.min(16, Math.max(DEFAULT_VOUCHER_CODE_LENGTH,
    String(prefix || '').length + minRandomCore(charset)));
}

function voucherCodeMetadata(pkg) {
  const charset = normalizeVoucherCharset(pkg && pkg.charset, 'numbers') || 'numbers';
  const prefix = sanitizeVoucherPrefix((pkg && pkg.prefix) || '', charset);
  const rawLen = Number(pkg && pkg.code_length);
  const stored = Number.isFinite(rawLen) && rawLen > 0
    ? Math.min(16, Math.floor(rawLen)) : DEFAULT_VOUCHER_CODE_LENGTH;
  const codeLength = Math.max(stored,
    defaultVoucherCodeLength(prefix, charset));
  return { prefix, code_length: codeLength, codeLength, charset };
}

/**
 * Pilihan kode efektif SATU sumber web + API: isian manual menang,
 * kosong memakai bawaan 8 karakter (paket lama di bawah 8 tidak
 * menimpa jadi pendek lagi). Prefix sepanjang/melebihi codeLength
 * ditolak; total kode TEPAT codeLength (prefix + inti).
 */
function resolveVoucherCodeOptions(body, pkg, opts = {}) {
  const meta = voucherCodeMetadata(pkg);
  const has = (k) => body && body[k] !== undefined && body[k] !== null
    && String(body[k]).trim() !== '';
  const charset = normalizeVoucherCharset(has('charset') ? body.charset : meta.charset);
  if (!charset) {
    const e = new Error('Karakter kode tidak valid');
    e.statusCode = 400;
    throw e;
  }
  const rawPrefix = has('prefix') ? String(body.prefix).trim() : meta.prefix;
  const prefix = sanitizeVoucherPrefix(rawPrefix, charset);
  // Panjang eksplisit = pilihan manual, dipakai persis (peringatan
  // inti lemah tetap berlaku). Tanpa panjang eksplisit, bawaan
  // aman 8+ mengikuti prefix/charset efektif agar jalur normal
  // tidak kena dialog kode lemah.
  const rawLength = has('codeLength') ? body.codeLength
    : (has('code_length') ? body.code_length
      : Math.max(meta.codeLength,
        defaultVoucherCodeLength(prefix, charset)));
  const codeLength = Math.max(4, Math.min(16,
    Math.floor(Number(rawLength)) || DEFAULT_VOUCHER_CODE_LENGTH));
  if (rawPrefix.length >= codeLength || prefix.length >= codeLength) {
    const e = new Error('Prefix terlalu panjang untuk panjang kode yang dipilih');
    e.statusCode = 400;
    throw e;
  }
  // Kasir (opts.strongCore): metadata hanya dari paket server dan
  // inti acak wajib cukup panjang; paket berinti terlalu pendek
  // ditolak jujur, bukan dibuatkan kode mudah ditebak.
  const coreLength = codeLength - prefix.length;
  if (opts && opts.strongCore && coreLength < minRandomCore(charset)) {
    const e = new Error('Paket voucher ini inti kodenya terlalu pendek (' +
      coreLength + ' karakter acak) sehingga mudah ditebak. ' +
      'Minta Admin memperpanjang kode paket (inti acak minimal ' +
      minRandomCore(charset) + ' karakter).');
    e.statusCode = 400;
    e.definiteNoEffect = true;
    throw e;
  }
  return { prefix, codeLength, code_length: codeLength, charset, coreLength,
    minCoreLength: minRandomCore(charset),
    weakCore: coreLength < minRandomCore(charset) };
}


/**
 * Validasi simpan Paket Voucher: isian yang tidak cocok charset /
 * panjang DITOLAK jujur di halaman simpan, bukan disimpan lalu
 * diam-diam dibuang/dijepit saat generate. Kosong memakai bawaan
 * 8/mixed/prefix kosong. Panjang paket minimal 8 (default Imam)
 * dan inti acak wajib cukup, agar seller/kasir/publik tidak
 * ditolak belakangan karena paket lama berinti lemah.
 */
function validateVoucherPackageCodeOptions(body = {}) {
  const fail = (message) => {
    const e = new Error(message);
    e.statusCode = 400;
    throw e;
  };
  const has = (k) => body[k] !== undefined && body[k] !== null
    && String(body[k]).trim() !== '';
  const charset = has('charset')
    ? normalizeVoucherCharset(body.charset, '')
    : 'mixed';
  if (!charset) {
    fail('Tipe karakter kode tidak valid. Pilih Hanya Angka, Hanya Huruf, atau Kombinasi.');
  }
  let codeLength = DEFAULT_VOUCHER_CODE_LENGTH;
  if (has('code_length') || has('codeLength')) {
    const raw = has('code_length') ? body.code_length : body.codeLength;
    codeLength = Number(raw);
    if (!Number.isInteger(codeLength)
        || codeLength < DEFAULT_VOUCHER_CODE_LENGTH || codeLength > 16) {
      fail('Panjang kode paket wajib angka bulat 8-16 (default 8 karakter). Isian tidak diubah diam-diam.');
    }
  }
  const prefix = String(body.prefix ?? '').trim();
  if (prefix.length >= codeLength) {
    fail('Awalan kode terlalu panjang: awalan harus lebih pendek dari panjang kode ' +
      codeLength + ' agar masih ada inti acak.');
  }
  const prefixPatterns = {
    numbers: /^\d*$/,
    letters: /^[a-zA-Z]*$/,
    mixed: /^[A-Za-z0-9-]*$/,
    alphanumeric_lower: /^[a-z0-9]*$/,
    alphanumeric_upper: /^[A-Z0-9]*$/,
  };
  if (!prefixPatterns[charset].test(prefix)) {
    const label = {
      numbers: 'hanya angka',
      letters: 'hanya huruf',
      mixed: 'huruf, angka, atau tanda hubung',
      alphanumeric_lower: 'huruf kecil atau angka',
      alphanumeric_upper: 'huruf besar atau angka',
    }[charset];
    fail('Awalan kode tidak cocok tipe karakter: awalan wajib ' + label + '.');
  }
  const coreLength = codeLength - prefix.length;
  if (coreLength < minRandomCore(charset)) {
    fail('Inti acak kode paket hanya ' + coreLength +
      ' karakter sehingga mudah ditebak. Perpanjang kode menjadi minimal ' +
      defaultVoucherCodeLength(prefix, charset) +
      ' karakter atau kurangi awalan kode.');
  }
  return { prefix, codeLength, code_length: codeLength, charset, coreLength,
    minCoreLength: minRandomCore(charset),
    weakCore: false };
}

/** Kode acak panjang TEPAT seperti diminta (0 = kosong). */
function generateVoucherCode(len, charset) {
  const n = Math.max(0, Math.min(16, Math.floor(Number(len)) || 0));
  if (!n) return '';
  const cs = normalizeVoucherCharset(charset) || 'numbers';
  let chars = '0123456789';
  if (cs === 'letters') chars = 'abcdefghjkmnpqrstuvwxyz';
  else if (cs === 'mixed') chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  else if (cs === 'alphanumeric_lower') chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  else if (cs === 'alphanumeric_upper') chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < n; i++) {
    out += chars.charAt(crypto.randomInt(chars.length));
  }
  if (cs === 'numbers' && out[0] === '0') out = String(crypto.randomInt(1, 10)) + out.slice(1);
  return out;
}

/**
 * Status akhir batch sesudah sinkron MikroTik, satu bahasa web+API:
 * semua gagal = 'failed' (bukan 'partial'/'completed' yang terbaca
 * sukses), sebagian = 'partial', semua terbuat = 'ready'.
 */
function batchFinalStatus(created, failed, total) {
  const c = Number(created) || 0;
  const f = Number(failed) || 0;
  const t = Number(total) || 0;
  if (c <= 0) return 'failed';
  if (f > 0 || (t > 0 && c < t)) return 'partial';
  return 'ready';
}

module.exports = {
  DEFAULT_VOUCHER_CODE_LENGTH, defaultVoucherCodeLength,
  generateUniqueVoucherCodes, codeSpaceExhaustedError,
  normalizeVoucherCharset, voucherCodeMetadata,
  resolveVoucherCodeOptions, validateVoucherPackageCodeOptions,
  generateVoucherCode, batchFinalStatus, minRandomCore
};
