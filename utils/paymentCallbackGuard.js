'use strict';
/**
 * Guard nominal/order callback gateway (audit31).
 *
 * Signature gateway TIDAK diubah di sini dan pembuatan transaksi
 * gateway tidak disentuh. Guard ini hanya menjawab, sesudah
 * signature sah: apakah callback lunas ini persis cocok dengan
 * order yang tersimpan (payment_order_id + payment_gateway) dan
 * nominal yang memang dibuat untuk order itu?
 *
 * - Cocok persis -> jalur kredit lama jalan apa adanya.
 * - Nominal tidak terbaca/berbeda, order basi (tersimpan beda),
 *   gateway beda, atau order tidak dikenal -> TIDAK dikredit;
 *   pemanggil meng-alert admin untuk review/refund.
 *
 * Baris lama yang payment_order_id/payment_gateway-nya kosong
 * (mis. proses mati sesudah transaksi gateway dibuat sebelum
 * tersimpan) tetap boleh cocok lewat ID terenkode di order id +
 * nominal persis: signature sah membuktikan gateway menerima
 * nominal itu untuk order tersebut, dan uangnya memang milik
 * baris itu. Yang ditolak adalah order tersimpan yang BERBEDA
 * (basi: link sudah diganti order/gateway lain).
 */

// Nominal callback wajib integer rupiah positif persis.
// Midtrans mengirim gross_amount "50000.00"; pecahan sen bukan
// nol (mis. "50000.50") tidak pernah cocok nominal rupiah utuh.
function parseCallbackAmountValue(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!/^\d+(\.0+)?$/.test(s)) return null;
    const n = Number(s.split('.')[0]);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

// Nominal yang dibayar menurut callback masing-masing gateway:
// - Tripay: total_amount (amount + fee_customer bila ada).
// - Midtrans: gross_amount.
// - Xendit: amount invoice; paid_amount bila hadir wajib sama
//   persis (bayar sebagian/lebih bukan lunas persis).
// - Duitku: amount.
function parseGatewayCallbackAmount(gateway, body) {
  const g = String(gateway || '').trim().toLowerCase();
  const b = body && typeof body === 'object' ? body : {};
  if (g === 'tripay') {
    return parseCallbackAmountValue(
      b.total_amount !== undefined ? b.total_amount : b.amount);
  }
  if (g === 'midtrans') return parseCallbackAmountValue(b.gross_amount);
  if (g === 'xendit') {
    const amount = parseCallbackAmountValue(
      b.amount !== undefined ? b.amount : b.paid_amount);
    if (amount === null) return null;
    if (b.paid_amount !== undefined && b.amount !== undefined &&
        parseCallbackAmountValue(b.paid_amount) !== amount) return null;
    return amount;
  }
  if (g === 'duitku') {
    return parseCallbackAmountValue(
      b.amount !== undefined ? b.amount : b.paymentAmount);
  }
  return null;
}

function parseStoredPayload(row) {
  const raw = row && row.payment_payload;
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) { return {}; }
}

function safeNonNegativeInt(raw) {
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim())
    ? Number(raw.trim()) : raw;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Nominal callback yang diharapkan untuk baris tersimpan.
 * baseAmount = nominal kredit dasar baris (invoice amount /
 * voucher price / topup pelanggan amount / topup seller total
 * kredit). Tripay: total_amount callback = amount transaksi +
 * fee_customer; fee itu tersimpan di payload respons pembuatan
 * transaksi, jadi callback sah ber-fee pelanggan tetap cocok
 * persis, bukan ditolak dan bukan diterima longgar.
 * Payload pembuatan yang nominal dasarnya berbeda dari baris
 * saat ini (nominal diubah sesudah link dibuat) = basi:
 * expected null -> tidak dikredit, review admin.
 */
function expectedCallbackAmount({ gateway, row, baseAmount } = {}) {
  const base = parseCallbackAmountValue(baseAmount);
  if (base === null) return null;
  const g = String(gateway || '').trim().toLowerCase();
  const payload = parseStoredPayload(row);
  // Nominal dasar transaksi saat dibuat, bila payload menyimpannya
  // (Tripay/Xendit amount). Berbeda dari baris sekarang = basi.
  // Topup seller: payload.total_amount adalah total kredit (sama
  // dengan baseAmount yang diteruskan pemanggil), bukan nominal
  // dasar amount, jadi hanya amount yang dicek di sini.
  if (payload.amount !== undefined) {
    const created = parseCallbackAmountValue(payload.amount);
    if (created !== null && created !== base) return null;
  }
  if (g !== 'tripay') return base;
  const feeCustomer = safeNonNegativeInt(payload.fee_customer);
  const storedTotal = parseCallbackAmountValue(payload.total_amount);
  if (storedTotal !== null && storedTotal > base) return storedTotal;
  if (feeCustomer !== null && feeCustomer > 0) {
    const total = base + feeCustomer;
    return Number.isSafeInteger(total) ? total : null;
  }
  return base;
}

// ID entitas terenkode di order id gateway. Bentuk nyata:
// INV-<id>-<ts>, VOUCHER-<id>-<ts>, TOPUP-TOPUP<id>-<ts>,
// AGTOP-AGTOP<id>-<ts>; bentuk lama INV-<id> / TOPUP-<id> /
// TOPUP<id> juga terbaca.
function extractCallbackEntityId(prefix, gatewayOrderId) {
  const p = String(prefix || '').trim().toUpperCase();
  const orderId = String(gatewayOrderId || '').trim();
  if (!p || !orderId) return null;
  const patterns = [
    new RegExp('^' + p + '-' + p + '(\\d+)(?:-|$)', 'i'),
    new RegExp('^' + p + '-(\\d+)(?:-|$)', 'i'),
    new RegExp('^' + p + '(\\d+)$', 'i'),
  ];
  for (const rx of patterns) {
    const m = orderId.match(rx);
    if (m) {
      const id = Number(m[1]);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    }
  }
  return null;
}

/**
 * Cocokkan callback lunas dengan baris tersimpan.
 * Return { ok, reason, callbackAmount, expectedAmount }.
 * reason: amount_unreadable | amount_mismatch | stale_order |
 * stale_gateway | unknown_order | ok.
 */
function matchStoredCallbackOrder({ gateway, gatewayOrderId, body, row, baseAmount } = {}) {
  const callbackAmount = parseGatewayCallbackAmount(gateway, body);
  const expectedAmount = row
    ? expectedCallbackAmount({ gateway, row, baseAmount }) : null;
  const fail = (reason) => ({ ok: false, reason, callbackAmount, expectedAmount });
  if (!row) return fail('unknown_order');
  const storedOrderId = String(row.payment_order_id || '').trim();
  if (storedOrderId && storedOrderId !== String(gatewayOrderId || '').trim()) {
    return fail('stale_order');
  }
  const storedGateway = String(row.payment_gateway || '').trim().toLowerCase();
  const callbackGateway = String(gateway || '').trim().toLowerCase();
  if (storedGateway && storedGateway !== callbackGateway) {
    return fail('stale_gateway');
  }
  if (callbackAmount === null) return fail('amount_unreadable');
  if (expectedAmount === null || callbackAmount !== expectedAmount) {
    return fail('amount_mismatch');
  }
  return { ok: true, reason: 'ok', callbackAmount, expectedAmount };
}

module.exports = {
  parseCallbackAmountValue,
  parseGatewayCallbackAmount,
  expectedCallbackAmount,
  extractCallbackEntityId,
  matchStoredCallbackOrder,
};
