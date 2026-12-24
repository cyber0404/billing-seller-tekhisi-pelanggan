'use strict';
/**
 * Satu pintu notifikasi pembayaran admin GobesNet.
 * Aturan Imam 22 Des 2026: pembayaran apa pun WAJIB WhatsApp admin,
 * kecuali laporan voucher terjual seller (Telegram + aplikasi saja,
 * WA pembeli tetap jalur biasa), dan semua notifikasi WAJIB
 * Telegram + aplikasi. Berlaku lunas,
 * gagal/kedaluwarsa, dan bukti bayar QRIS yang menunggu verifikasi.
 * Hanya notifikasi sesudah kejadian tersimpan; logika pembayaran,
 * QR/QRIS, nominal, dan status tidak diubah di sini.
 * Anti-dobel: dedupe_key kejadian yang sama untuk aplikasi,
 * Telegram, dan antrean WA per nomor admin.
 */
const { logger } = require('../config/logger');

function rupiah(n) {
  return 'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
}

/**
 * @param {object} ev
 * @param {string} ev.dedupeKey kunci kejadian unik, mis. payment:invoice:123
 * @param {string} [ev.type] payment | payment_failed | payment_proof_admin
 * @param {string} ev.title judul aplikasi
 * @param {string} ev.body isi aplikasi
 * @param {string} [ev.text] teks lengkap WA + Telegram (bawaan judul+body)
 * @param {string} [ev.severity]
 * @param {object} [ev.payload]
 * @param {string} [ev.speech]
 * @param {boolean} [ev.whatsapp] false hanya pengecualian eksplisit Imam
 */
function notifyPaymentAdmin(ev = {}) {
  const dedupeKey = String(ev.dedupeKey || '').trim();
  if (!dedupeKey || !ev.title) return { app: false, telegramQueued: 0, whatsappQueued: 0 };
  const text = String(ev.text || [ev.title, ev.body].filter(Boolean).join('\n'));
  // Pengecualian Imam ditegakkan DI PINTU ini, bukan hanya pemanggil:
  // laporan voucher terjual seller ke admin = Telegram + aplikasi
  // saja, walau pemanggil baru lupa whatsapp:false. WA pembeli
  // jalur terpisah dan tidak disentuh. Pembayaran lain tetap
  // WA + Telegram + aplikasi; gagal Telegram tidak fallback WA
  // (WA di bawah hanya routing pembayaran yang memang wajib WA).
  const matrix = require('../utils/notificationMatrix');
  const sellerVoucherSale = matrix.isSellerVoucherSaleNotif(ev.type, ev.payload || {}, dedupeKey) ||
    /VOUCHER TERJUAL SELLER/i.test(text);
  const type = sellerVoucherSale ? 'seller_voucher_sale' : (ev.type || 'payment');
  let app = false;
  try {
    app = require('./adminNotifyService').notify({
      dedupeKey,
      telegramDedupeKey: dedupeKey,
      type,
      severity: ev.severity || 'info',
      immediate: true,
      title: ev.title,
      body: ev.body || '',
      speech: ev.speech || ev.title,
      payload: ev.payload || {},
      telegramText: text
    });
  } catch (e) {
    logger.warn('[PaymentNotify] aplikasi+Telegram gagal: ' + e.message);
  }
  let wa = { queued: 0, recipients: 0 };
  if (sellerVoucherSale || ev.whatsapp === false) {
    return { app, whatsappQueued: 0, whatsappRecipients: 0,
      whatsappBlocked: sellerVoucherSale ? 'voucher terjual seller ke admin hanya Telegram + aplikasi' : undefined };
  }
  try {
    wa = require('./techWaNotifyService').enqueuePaymentAdmins({
      dedupeBase: dedupeKey,
      type,
      message: text
    });
    if (!wa.recipients) {
      logger.warn('[PaymentNotify] nomor WA admin belum diatur; pembayaran hanya Telegram+aplikasi.');
    }
  } catch (e) {
    logger.warn('[PaymentNotify] antre WA admin gagal: ' + e.message);
  }
  return { app, whatsappQueued: wa.queued || 0, whatsappRecipients: wa.recipients || 0 };
}

module.exports = { notifyPaymentAdmin, rupiah };
