'use strict';
/*
 * Kebijakan menu premium GobesNet (keputusan Imam 2026-12-20):
 * - Instalasi BARU: menu premium di bawah ini terkunci secara bawaan.
 * - Aktivasi: donasi minimal Rp250.000 sekali donasi (boleh lebih),
 *   berlaku lifetime untuk 1 device/instalasi. Verifikasi MANUAL oleh
 *   Imam lewat WhatsApp; kode aktivasi sekali pakai khusus ID instalasi
 *   device itu (lihat config/premiumActivation.js), tidak terbuka
 *   otomatis sesudah transfer dan tidak bisa dipakai device lain.
 * - Instalasi LAMA (database sudah ada sebelum fitur ini): menu tidak
 *   berubah sama sekali, tidak ada yang tiba-tiba terkunci.
 * - Menu inti dan pembayaran TIDAK PERNAH masuk daftar ini.
 * Kunci privat pembuat kode hanya milik Imam di luar repo (APK generator
 * privat); aplikasi hanya memuat kunci publik pemeriksa tanda tangan.
 */
const PREMIUM_MENU_KEYS = Object.freeze([
  'noc_wallboard',
  'radius_server',
  'map',
  'acs_pro',
  'onu_provision',
  'olts',
  'broadcast',
  'whatsapp_live_chat',
  'voice_assistant',
  'promo_slides',
  'digiflazz',
  'payroll',
  'backup',
  'monitoring',
  'audit_logs'
]);

const DONATION_MINIMUM_IDR = 250000;

// Penentu profil instalasi, murni dan dapat dites tanpa database:
// database yang sudah ada sebelum start pertama (termasuk hasil restore
// backup), data pelanggan/tagihan yang sudah ada, atau status menu yang
// sudah tersimpan = instalasi lama. Selain itu = instalasi baru.
function decideInstallProfile(evidence) {
  const e = evidence || {};
  return (e.dbFileExistedBefore || e.hasExistingData || e.hasStoredMenuStates)
    ? 'existing'
    : 'new';
}

module.exports = { PREMIUM_MENU_KEYS, DONATION_MINIMUM_IDR, decideInstallProfile };
