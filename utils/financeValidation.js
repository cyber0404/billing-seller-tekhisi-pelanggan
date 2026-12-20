'use strict';
/* Validator bersama pengeluaran & kas masuk manual (web + API native).
   Menutup sumber data kotor: nominal "190rb" terbaca 190, "-5000" jadi
   5000, tanggal 2026-02-31/masa depan, deskripsi kosong, kategori
   karangan. Nominal kecil (< Rp1.000) tidak dilarang mutlak, tetapi
   wajib konfirmasi eksplisit (confirm_small) agar ketik "190" maksud
   190 ribu tertangkap sebelum tersimpan. */

const PAYMENT_METHODS = ['cash', 'transfer', 'ewallet', 'credit'];
const SMALL_AMOUNT_LIMIT = 1000;
const MAX_AMOUNT = 999999999999;

function parseRupiahAmount(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) return null;
    return raw;
  }
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  s = s.replace(/^rp\.?\s*/i, '');
  // Hanya digit polos atau pemisah ribuan titik yang sah: 190000 / 190.000
  if (!/^\d+$/.test(s) && !/^\d{1,3}(\.\d{3})+$/.test(s)) return null;
  const n = Number(s.replace(/\./g, ''));
  return Number.isSafeInteger(n) ? n : null;
}

function isRealDateString(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * @param {object} input {date, category, amount, description, payment_method, vendor, receipt_number, confirm_small}
 * @param {object} opts {today: 'YYYY-MM-DD' (WIB), categories: string[]|null (null = bebas), label}
 * @returns {{ok:true, value:object}|{ok:false, error:string, code?:string}}
 */
function validateFinanceEntry(input, opts = {}) {
  const label = opts.label || 'Data';
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const date = String(input?.date || '').trim();
  if (!isRealDateString(date)) return { ok: false, error: `Tanggal ${label} tidak valid` };
  if (date > today) return { ok: false, error: `Tanggal ${label} tidak boleh melebihi hari ini` };

  const category = String(input?.category || '').trim().slice(0, 100);
  if (!category) return { ok: false, error: 'Kategori wajib dipilih' };
  if (Array.isArray(opts.categories) && opts.categories.length
      && !opts.categories.some(c => String(c).trim().toLowerCase() === category.toLowerCase())) {
    return { ok: false, error: 'Kategori tidak dikenal, pilih dari daftar kategori' };
  }

  const amount = parseRupiahAmount(input?.amount);
  if (amount === null) {
    return { ok: false, error: 'Nominal tidak terbaca. Tulis angka penuh, contoh 190000 atau 190.000 (tanpa rb/juta/desimal)' };
  }
  if (!(amount > 0)) return { ok: false, error: `Nominal ${label} harus lebih dari 0` };
  if (amount > MAX_AMOUNT) return { ok: false, error: `Nominal ${label} terlalu besar` };
  const confirmSmall = input?.confirm_small === true || input?.confirm_small === 1
    || input?.confirm_small === '1' || input?.confirm_small === 'true' || input?.confirm_small === 'on';
  if (amount < SMALL_AMOUNT_LIMIT && !confirmSmall) {
    return {
      ok: false, code: 'CONFIRM_SMALL_AMOUNT',
      error: `Nominal Rp${amount.toLocaleString('id-ID')} sangat kecil. Bila memang benar (bukan maksud ribuan), centang konfirmasi nominal kecil lalu simpan lagi.`,
    };
  }

  const description = String(input?.description || '').trim();
  if (description.length < 3) return { ok: false, error: 'Deskripsi wajib diisi (minimal 3 karakter)' };
  if (description.length > 500) return { ok: false, error: 'Deskripsi terlalu panjang (maksimal 500 karakter)' };

  let paymentMethod = String(input?.payment_method || 'cash').trim().toLowerCase();
  if (!paymentMethod) paymentMethod = 'cash';
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    return { ok: false, error: 'Metode pembayaran tidak dikenal (cash/transfer/ewallet/credit)' };
  }

  return {
    ok: true,
    value: {
      date, category, amount, description,
      payment_method: paymentMethod,
      vendor: String(input?.vendor || '').trim().slice(0, 150) || null,
      receipt_number: String(input?.receipt_number || '').trim().slice(0, 100) || null,
    },
  };
}

module.exports = { parseRupiahAmount, isRealDateString, validateFinanceEntry, PAYMENT_METHODS, SMALL_AMOUNT_LIMIT };
