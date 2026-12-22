'use strict';
/**
 * Rekonsiliasi omzet voucher untuk Laporan.
 * Omzet != kas: penjualan Seller mengurangi saldo (kas perusahaan
 * masuk saat topup), aktivasi fisik/Mikhmon adalah omzet Seller
 * sebelum setoran terbukti. Karena itu komponen ini tidak pernah
 * ditambahkan ke Kas Masuk Riil; ia hanya menyinkronkan Omzet.
 */
function isIntentionallyDisabledVoucherProfile(name) {
  return /^30\s*[-_ ]?\s*hari$/i.test(String(name || '').trim());
}
function num(v) { return Number(v || 0) || 0; }
function recordedVoucherMonth(db, year, month) {
  const y = String(year); const m = String(month).padStart(2, '0');
  let seller = { amount: 0, count: 0 }; let publik = { amount: 0, count: 0 };
  try {
    const r = db.prepare(`SELECT COALESCE(SUM(amount_sell),0) amount, COUNT(*) count
      FROM agent_transactions WHERE type='voucher_sale'
      AND strftime('%Y',created_at)=? AND strftime('%m',created_at)=?`).get(y, m);
    seller = { amount: num(r?.amount), count: num(r?.count) };
  } catch (_) {}
  try {
    const r = db.prepare(`SELECT COALESCE(SUM(price),0) amount, COUNT(*) count
      FROM public_voucher_orders WHERE status IN ('paid','fulfilled')
      AND strftime('%Y',COALESCE(paid_at,fulfilled_at,created_at))=?
      AND strftime('%m',COALESCE(paid_at,fulfilled_at,created_at))=?`).get(y, m);
    publik = { amount: num(r?.amount), count: num(r?.count) };
  } catch (_) {}
  return { amount: seller.amount + publik.amount, count: seller.count + publik.count, seller, public: publik };
}
function reconcileVoucherReportMonth({ recorded, currentOmzet, isCurrentMonth, isPastMonth }) {
  const rec = recorded || { amount: 0, count: 0, seller: { amount: 0, count: 0 }, public: { amount: 0, count: 0 } };
  if (isCurrentMonth && currentOmzet && currentOmzet.month) {
    const month = currentOmzet.month;
    const activation = month.activationUnrecorded || { amount: null, count: null };
    // SATU snapshot: total, seller, publik, dan aktivasi wajib dari
    // bacaan cache yang sama. Dulu total+aktivasi dari cache omzet
    // sedangkan seller/publik di-query segar dari DB saat laporan
    // dibuka; satu penjualan Rp7.500 sesudah cache terisi membuat
    // rincian selisih dari total pada muat pertama. Rincian segar
    // hanya dipakai bila snapshot tidak membawa seller/publik, dan
    // totalnya lalu dihitung ulang dari rincian itu juga.
    const snap = month.recorded && month.recorded.seller && month.recorded.public
      ? month.recorded : null;
    const sellerRecorded = snap ? snap.seller : rec.seller;
    const publicRecorded = snap ? snap.public : rec.public;
    const activationAmount = activation.amount === null || activation.amount === undefined
      ? 0 : num(activation.amount);
    const activationCount = activation.count === null || activation.count === undefined
      ? 0 : num(activation.count);
    return {
      amount: num(sellerRecorded.amount) + num(publicRecorded.amount) + activationAmount,
      count: num(sellerRecorded.count) + num(publicRecorded.count) + activationCount,
      recorded: snap || rec,
      sellerRecorded, publicRecorded,
      activationUnrecorded: activation,
      partial: !!currentOmzet.partial,
      partialLabel: currentOmzet.partialLabel || null,
      source: currentOmzet.source || 'Seller/publik tercatat + aktivasi Mikhmon belum tercatat'
    };
  }
  return {
    amount: num(rec.amount), count: num(rec.count), recorded: rec,
    sellerRecorded: rec.seller, publicRecorded: rec.public,
    activationUnrecorded: { amount: null, count: null },
    partial: !!isPastMonth,
    partialLabel: isPastMonth ? 'aktivasi Mikhmon bulan historis belum terbaca' : null,
    source: isPastMonth
      ? 'Penjualan Seller/publik tercatat; aktivasi Mikhmon historis belum terbaca'
      : 'Penjualan Seller/publik tercatat'
  };
}
module.exports = { isIntentionallyDisabledVoucherProfile, recordedVoucherMonth, reconcileVoucherReportMonth };
