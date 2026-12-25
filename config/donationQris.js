'use strict';
/**
 * QRIS donasi aktivasi menu premium Gobes Net (Created by Cyber 004).
 *
 * QRIS ini milik Imam dan terpisah total dari QRIS pembayaran pelanggan:
 * payload pelanggan tetap dibaca dari pengaturan QRIS statis billing dan
 * tidak pernah diganti file ini. Payload di bawah dibaca langsung dari
 * gambar QRIS yang diberikan Imam pada 2026-12-20 (merchant Mutiara
 * Computer System, NMID ID1020048396748, Kab. Ciamis), sehingga nominal
 * donasi lifetime Rp250.000 + kode unik bisa terisi otomatis saat dipindai.
 * Nominal unik hanya membantu mengenali transfer; aktivasi tetap
 * verifikasi manual dan kode sekali pakai khusus 1 device.
 *
 * Pengaturan lama `donation_qris_enabled: false` dengan payload/URL kosong
 * berarti "belum dipasang" pada versi sebelumnya, jadi sekarang memakai
 * QRIS bawaan ini. Admin yang memang ingin mematikan QR donasi memilih
 * Nonaktif di Pengaturan (tersimpan sebagai 'disabled'). Payload/URL
 * khusus yang diisi admin tetap dihormati dan mengalahkan bawaan.
 */
const DONATION_QRIS = Object.freeze({
  minimumIdr: 250000,
  merchantName: 'Mutiara Computer System',
  merchantCity: 'Kab. Ciamis',
  nmid: 'ID1020048396748',
  imagePath: '/img/qris-donasi-gobesnet.jpg',
  payload: '00020101021126570011ID.DANA.WWW011893600915307268812502090726881250303UMI51440014ID.CO.QRIS.WWW0215ID10200483967480303UMI5204737253033605802ID5923Mutiara Computer System6011Kab. Ciamis61054626163047C0B'
});

function cleanPayload(raw) {
  let s = String(raw || '').replace(/[\r\n\t]+/g, '').trim();
  const idx = s.indexOf('000201');
  if (idx > 0) s = s.slice(idx);
  const crc = s.lastIndexOf('6304');
  if (crc >= 0 && s.length >= crc + 8) s = s.slice(0, crc + 8);
  return s.startsWith('000201') ? s : '';
}

function resolveDonationQrisConfig(settings) {
  const cfg = settings && typeof settings === 'object' ? settings : {};
  const enabled = cfg.donation_qris_enabled;
  let customPayload = cleanPayload(cfg.donation_qris_payload);
  let customUrl = String(cfg.donation_qris_qr_url || '').trim();
  // Anti-tertukar: payload/URL yang persis sama dengan QRIS pembayaran
  // WiFi pelanggan (qris_static_*) tidak dipakai untuk donasi; kembali
  // ke QRIS donasi bawaan Imam.
  const customerPayload = cleanPayload(cfg.qris_static_payload);
  const customerUrl = String(cfg.qris_static_qr_url || '').trim();
  if (customPayload && customerPayload && customPayload === customerPayload) customPayload = '';
  if (customUrl && customerUrl && customUrl === customerUrl) customUrl = '';
  const hasCustom = Boolean(customPayload || customUrl);

  // Audit44 #2: token mati legacy (tidak/nonaktif/off/0/false,
  // ' Disabled ' kapital/spasi) sama definisi boolean pusat.
  const enabledToken44 = typeof enabled === 'string'
    ? enabled.trim().toLowerCase() : enabled;
  const disabled44 = enabledToken44 === 'disabled' ||
    require('../utils/moneyStatus').parseMoneyBoolean(enabled) === false;
  if (enabledToken44 === 'disabled' || (disabled44 && hasCustom)) {
    return {
      configured: false, source: 'disabled', payload: '', url: '',
      merchantName: DONATION_QRIS.merchantName,
      merchantCity: DONATION_QRIS.merchantCity,
      nmid: DONATION_QRIS.nmid,
      imagePath: DONATION_QRIS.imagePath,
      minimumIdr: DONATION_QRIS.minimumIdr
    };
  }

  if (hasCustom) {
    return {
      configured: true, source: 'custom', payload: customPayload, url: customUrl,
      merchantName: '', merchantCity: '', nmid: '',
      imagePath: customUrl || DONATION_QRIS.imagePath,
      minimumIdr: DONATION_QRIS.minimumIdr
    };
  }

  return {
    configured: true, source: 'builtin', payload: DONATION_QRIS.payload, url: '',
    merchantName: DONATION_QRIS.merchantName,
    merchantCity: DONATION_QRIS.merchantCity,
    nmid: DONATION_QRIS.nmid,
    imagePath: DONATION_QRIS.imagePath,
    minimumIdr: DONATION_QRIS.minimumIdr
  };
}

module.exports = { DONATION_QRIS, cleanPayload, resolveDonationQrisConfig };
