'use strict';
/**
 * Audit42 integrasi: SATU tafsir hasil terstruktur
 * customerService.activateCustomer untuk semua permukaan
 * (API/admin/Telegram/WA/kolektor/seller/webhook). Objek hasil
 * SELALU truthy, jadi pemanggil tidak boleh menganggap
 * "tidak throw" = layanan terbuka:
 * - activated && mikrotikOk   -> dibuka (terbukti di MikroTik)
 * - maintenance/skipped       -> maintenance (belum dijalankan)
 * - localOnly                 -> lokal_saja (status lokal berubah,
 *                                MikroTik belum terbukti)
 * - selain itu                -> gagal
 * Boolean true lama (mock/lama) = dibuka; false/null = gagal.
 */
function interpretActivateResult(result) {
  if (result === true) {
    return { ok: true, unisolated: true, status: 'dibuka',
      maintenance: false, localOnly: false, mikrotikOk: true,
      message: 'Pelanggan diaktifkan.' };
  }
  if (!result || typeof result !== 'object') {
    return { ok: false, unisolated: false, status: 'gagal',
      maintenance: false, localOnly: false, mikrotikOk: false,
      message: 'Aktivasi pelanggan belum terbukti. Periksa MikroTik manual.' };
  }
  const message = String(result.message || '').trim();
  // Audit43 integrasi: status berubah selama aktivasi BUKAN
  // maintenance; label + saran tindak lanjutnya berbeda.
  if (result.statusChanged) {
    return { ok: false, unisolated: false, status: 'status_berubah',
      maintenance: false, localOnly: Boolean(result.localOnly),
      mikrotikOk: Boolean(result.mikrotikOk),
      message: message ||
        'Status pelanggan berubah sejak aktivasi dimulai; status terbaru dipertahankan, periksa status terbaru.' };
  }
  if (result.maintenance || result.skipped) {
    return { ok: false, unisolated: false, status: 'maintenance',
      maintenance: true, localOnly: false, mikrotikOk: false,
      message: message ||
        'Aktivasi belum dijalankan karena maintenance. Ulangi sesudah maintenance selesai.' };
  }
  if (result.activated && result.mikrotikOk) {
    return { ok: true, unisolated: true, status: 'dibuka',
      maintenance: false, localOnly: false, mikrotikOk: true,
      message: message || 'Pelanggan diaktifkan.' };
  }
  if (result.localOnly || result.mikrotikOk === false) {
    return { ok: false, unisolated: false, status: 'lokal_saja',
      maintenance: false, localOnly: true, mikrotikOk: false,
      message: message ||
        'Status lokal berubah, tetapi MikroTik belum terbukti diaktifkan. Periksa MikroTik/Money Review.' };
  }
  return { ok: false, unisolated: false, status: 'gagal',
    maintenance: false, localOnly: false, mikrotikOk: false,
    message: message || 'Aktivasi pelanggan belum terbukti. Periksa MikroTik manual.' };
}

/** Kalimat peringatan siap tempel sesudah pesan lunas/sukses. */
function activateWarningText(result) {
  const r = interpretActivateResult(result);
  if (r.ok) return '';
  if (r.status === 'maintenance') {
    return ' Buka isolir BELUM dijalankan karena maintenance; ' +
      'buka isolir sesudah maintenance selesai.';
  }
  if (r.status === 'status_berubah') {
    return ' Buka isolir belum dinyatakan berhasil karena status ' +
      'pelanggan berubah; periksa status terbaru pelanggan.';
  }
  return ' Buka isolir belum terbukti di MikroTik; periksa ' +
    'MikroTik/Money Review.';
}

module.exports = { interpretActivateResult, activateWarningText };
