'use strict';
/*
 * Generator kode aktivasi premium lifetime GobesNet — HANYA untuk Imam.
 *
 * Cara pakai (sesudah donasi Rp250.000 terverifikasi MANUAL dan donatur
 * mengirim ID instalasi dari menu Pengaturan Sidebar):
 *
 *   node scripts/generate-activation-code.js \
 *     --install-id GBN-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX \
 *     --private-key /path/aman/gobesnet-activation-private.pem
 *
 * Atau set GOBESNET_ACTIVATION_PRIVATE_KEY_FILE ke path berkas kunci
 * privat, lalu cukup --install-id.
 *
 * Keamanan:
 * - Kunci privat hanya dibaca dari berkas di luar repo; script menolak
 *   berkas kunci di dalam folder aplikasi/repo agar tidak ter-commit.
 * - Kunci privat tidak pernah diterima lewat argumen teks/chat.
 * - Kode yang dihasilkan sekali pakai, lifetime, dan hanya cocok untuk
 *   ID instalasi/device tersebut.
 */
const fs = require('fs');
const path = require('path');
const {
  ACTIVATION_AMOUNT_IDR,
  formatInstallId,
  isValidInstallId,
  signActivationCode
} = require('../config/premiumActivation');

function argValue(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? String(process.argv[idx + 1] || '').trim() : '';
}

function fail(message) {
  console.error('Gagal: ' + message);
  console.error('Pakai: node scripts/generate-activation-code.js --install-id GBN-.... --private-key /path/aman/gobesnet-activation-private.pem');
  process.exit(1);
}

const installId = argValue('--install-id');
const privateKeyPath = argValue('--private-key') ||
  String(process.env.GOBESNET_ACTIVATION_PRIVATE_KEY_FILE || '').trim();

if (!installId || !isValidInstallId(installId)) {
  fail('ID instalasi tidak valid. Minta ID persis dari menu Pengaturan Sidebar donatur.');
}
if (!privateKeyPath) {
  fail('path berkas kunci privat belum diisi (--private-key atau GOBESNET_ACTIVATION_PRIVATE_KEY_FILE).');
}

const resolvedKeyPath = path.resolve(privateKeyPath);
const appRoot = path.resolve(__dirname, '..');
if (resolvedKeyPath === appRoot || resolvedKeyPath.startsWith(appRoot + path.sep)) {
  fail('kunci privat tidak boleh berada di dalam folder aplikasi/repo. Simpan di tempat aman di luar repo.');
}
if (!fs.existsSync(resolvedKeyPath)) {
  fail('berkas kunci privat tidak ditemukan di path tersebut.');
}

let result;
try {
  result = signActivationCode({
    installId,
    privateKeyPem: fs.readFileSync(resolvedKeyPath, 'utf8')
  });
} catch (e) {
  fail('kode tidak bisa dibuat: ' + e.message);
}

console.log('Kode aktivasi premium lifetime GobesNet');
console.log('ID instalasi : ' + formatInstallId(installId));
console.log('Donasi       : Rp' + ACTIVATION_AMOUNT_IDR.toLocaleString('id-ID') + ' (verifikasi manual)');
console.log('Serial       : ' + result.serial);
console.log('Kode         : ' + result.code);
console.log('');
console.log('Kirim kode ini lewat WhatsApp ke donatur. Kode sekali pakai,');
console.log('lifetime, dan hanya cocok untuk ID instalasi/device di atas.');
