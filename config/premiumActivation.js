'use strict';
/*
 * Aktivasi premium lifetime GobesNet (keputusan Imam 2026-12-20):
 * - Donasi aktivasi minimal Rp250.000 sekali donasi, berlaku lifetime
 *   untuk 1 device/instalasi.
 * - Verifikasi MANUAL oleh Imam lewat WhatsApp. Kunci tidak terbuka
 *   otomatis sesudah transfer.
 * - Setiap instalasi mempunyai ID instalasi unik. Imam membuat kode
 *   aktivasi sekali pakai khusus ID itu dengan generator
 *   scripts/generate-activation-code.js + kunci privat milik Imam.
 * - Aplikasi hanya menyimpan kunci PUBLIK di bawah ini untuk memeriksa
 *   tanda tangan kode. Kunci privat tidak pernah ada di repo/aplikasi,
 *   jadi kode tidak bisa dibuat dari isi repo dan kode untuk device
 *   lain tidak akan cocok di device ini.
 */
const crypto = require('crypto');

const ACTIVATION_PLAN = 'lifetime';
const ACTIVATION_AMOUNT_IDR = 250000;
const ACTIVATION_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7TUX67nv3jR0y4R+1WIxRnKstNsr',
  'zWe5Y43UxoISSY+3fwx6AnAf9Y7iyKjpSqThiDGJujNOD+m7taHyF+PeCQ==',
  '-----END PUBLIC KEY-----',
  ''
].join('\n');

function normalizeInstallId(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-F0-9]/g, '');
  // Awalan tampil "GBN" tidak mengandung huruf hex selain B; buang hanya
  // bila sisanya tepat 32 digit hex ID instalasi.
  const withoutPrefix = clean.startsWith('B') && clean.length === 33 ? clean.slice(1) : clean;
  return /^[A-F0-9]{32}$/.test(withoutPrefix) ? withoutPrefix : '';
}

function formatInstallId(raw) {
  const id = normalizeInstallId(raw);
  if (!id) return '';
  return 'GBN-' + id.match(/.{4}/g).join('-');
}

function generateInstallId() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function isValidInstallId(raw) {
  return Boolean(normalizeInstallId(raw));
}

function normalizeSerial(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-F0-9]/g, '');
  return /^[A-F0-9]{16}$/.test(clean) ? clean : '';
}

function activationPayload(installId, serial) {
  return [
    'GOBESNET-PREMIUM-ACTIVATION-V1',
    'plan=' + ACTIVATION_PLAN,
    'amount=' + ACTIVATION_AMOUNT_IDR,
    'installId=' + normalizeInstallId(installId),
    'serial=' + normalizeSerial(serial)
  ].join('|');
}

function signActivationCode({ installId, serial, privateKeyPem }) {
  const id = normalizeInstallId(installId);
  const cleanSerial = normalizeSerial(serial) || crypto.randomBytes(8).toString('hex').toUpperCase();
  if (!id) throw new Error('ID instalasi tidak valid.');
  if (!privateKeyPem) throw new Error('Kunci privat aktivasi wajib diisi dari berkas milik Imam.');
  const signature = crypto.sign(
    'sha256',
    Buffer.from(activationPayload(id, cleanSerial), 'utf8'),
    { key: crypto.createPrivateKey(privateKeyPem), dsaEncoding: 'ieee-p1363' }
  ).toString('base64url');
  return {
    code: 'GBNLT1-' + cleanSerial + '-' + signature,
    serial: cleanSerial,
    installId: formatInstallId(id),
    plan: ACTIVATION_PLAN,
    amountIdr: ACTIVATION_AMOUNT_IDR
  };
}

function parseActivationCode(raw) {
  const clean = String(raw || '').replace(/\s+/g, '').trim();
  const match = clean.match(/^GBNLT1-([A-Fa-f0-9]{16})-([A-Za-z0-9_-]{80,100})$/);
  if (!match) return null;
  return { serial: match[1].toUpperCase(), signature: match[2] };
}

function verifyActivationCode(rawCode, installId, publicKeyPem) {
  const id = normalizeInstallId(installId);
  const parsed = parseActivationCode(rawCode);
  if (!id || !parsed) return { ok: false, reason: 'format', serial: parsed ? parsed.serial : '' };
  try {
    const ok = crypto.verify(
      'sha256',
      Buffer.from(activationPayload(id, parsed.serial), 'utf8'),
      { key: crypto.createPublicKey(publicKeyPem || ACTIVATION_PUBLIC_KEY_PEM), dsaEncoding: 'ieee-p1363' },
      Buffer.from(parsed.signature, 'base64url')
    );
    return { ok, reason: ok ? 'valid' : 'mismatch', serial: parsed.serial };
  } catch (_) {
    return { ok: false, reason: 'invalid', serial: parsed.serial };
  }
}

function activationCodeHash(rawCode) {
  return crypto.createHash('sha256')
    .update(String(rawCode || '').replace(/\s+/g, '').trim(), 'utf8')
    .digest('hex');
}

module.exports = {
  ACTIVATION_PLAN,
  ACTIVATION_AMOUNT_IDR,
  ACTIVATION_PUBLIC_KEY_PEM,
  normalizeInstallId,
  formatInstallId,
  generateInstallId,
  isValidInstallId,
  normalizeSerial,
  activationPayload,
  signActivationCode,
  parseActivationCode,
  verifyActivationCode,
  activationCodeHash
};
