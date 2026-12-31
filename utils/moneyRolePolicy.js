'use strict';
const crypto = require('crypto');
/**
 * Kebijakan uang per peran (admin/kasir/seller) — murni, tanpa DB,
 * supaya bisa dites fixture dan dipakai bersama web + API APK.
 * Server yang menegakkan; UI hanya menampilkan hasil keputusan ini.
 */

// Batas kasir menambah saldo pelanggan per transaksi. Dipilih mengikuti
// nominal cepat terbesar di UI pelanggan (Rp500.000). Di atas itu admin.
const CASHIER_CUSTOMER_BALANCE_MAX = 500000;

function isAdminRole(role) {
  const r = String(role || '').toLowerCase();
  return r === 'admin' || r === 'root' || r === 'owner';
}
function isCashierRole(role) {
  return String(role || '').toLowerCase() === 'cashier';
}

/** Nominal uang wajib integer positif; negatif/desimal/teks ditolak, tidak dibalik diam-diam. */
function parsePositiveIntMoney(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  // String: hanya angka bulat polos atau ribuan bertitik ala id-ID
  // ("50000" / "50.000", boleh diawali Rp). Koma desimal ("10,5",
  // "50.000,00") DITOLAK, bukan dibuang diam-diam jadi 105/5000000;
  // titik desimal ("10.5"), minus, dan teks lain juga ditolak.
  // Audit45 #5: boolean/array/objek bukan nominal ([50000]
  // tidak jadi Rp50.000 lewat String()).
  if (typeof value !== 'string') return null;
  const raw = value.trim().replace(/^Rp\.?\s*/i, '').replace(/\s+/g, '');
  if (!/^(\d+|\d{1,3}(\.\d{3})+)$/.test(raw)) return null;
  const n = Number(raw.replace(/\./g, ''));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Saldo pelanggan: kasir hanya MENAMBAH, maks batas; potong hanya admin.
 * @returns {{ok:true, amount:number, action:string}|{ok:false, message:string}}
 */
function validateCustomerBalanceAction({ role, action, amount } = {}) {
  const act = String(action || 'add').toLowerCase();
  if (act !== 'add' && act !== 'deduct') {
    return { ok: false, message: 'Aksi saldo tidak dikenal. Pilih tambah atau potong.' };
  }
  const amt = parsePositiveIntMoney(amount);
  if (amt === null) {
    return { ok: false, message: 'Nominal saldo wajib angka bulat lebih dari Rp0.' };
  }
  if (isCashierRole(role)) {
    if (act === 'deduct') {
      return { ok: false, message: 'Kasir tidak boleh memotong saldo pelanggan. Minta Admin.' };
    }
    if (amt > CASHIER_CUSTOMER_BALANCE_MAX) {
      return {
        ok: false,
        message: 'Kasir maksimal menambah saldo Rp' +
          CASHIER_CUSTOMER_BALANCE_MAX.toLocaleString('id-ID') +
          ' per transaksi. Nominal lebih besar minta Admin.',
      };
    }
  } else if (!isAdminRole(role)) {
    return { ok: false, message: 'Peran ini tidak boleh mengubah saldo pelanggan.' };
  }
  return { ok: true, amount: amt, action: act };
}

/** Topup saldo seller: hanya admin (web + API sama). */
function validateSellerTopup({ role, amount } = {}) {
  if (!isAdminRole(role)) {
    return { ok: false, message: 'Topup saldo seller hanya untuk Admin.' };
  }
  const amt = parsePositiveIntMoney(amount);
  if (amt === null) return { ok: false, message: 'Nominal topup wajib angka bulat lebih dari Rp0.' };
  return { ok: true, amount: amt };
}

/**
 * Voucher oleh kasir: hanya satuan untuk dijual, harga/profile dari server.
 * Kasir tidak boleh menitip nama seller, harga sendiri (termasuk Rp0),
 * username/password sendiri, atau membuat batch.
 */
function validateCashierVoucherRequest(body = {}) {
  const b = body || {};
  const has = (k) => b[k] !== undefined && b[k] !== null && String(b[k]).trim() !== '';
  // sellerId 0/'0' = tanpa seller (APK mengirim 0), bukan atas
  // nama seller; nilai lain apa pun tetap ditolak.
  const hasSeller = (k) => has(k) && String(b[k]).trim() !== '0';
  if (hasSeller('sellerId') || hasSeller('seller_id') || hasSeller('agentId') || hasSeller('agent_id')) {
    return { ok: false, message: 'Kasir tidak boleh membuat voucher atas nama seller. Comment memakai nama kasir sendiri.' };
  }
  if (has('price') || has('harga')) {
    return { ok: false, message: 'Harga voucher kasir mengikuti paket/profile server, tidak boleh diisi sendiri.' };
  }
  if (has('username') || has('password') || has('code')) {
    return { ok: false, message: 'Kode voucher kasir dibuat sistem, tidak boleh ditentukan sendiri.' };
  }
  // Metadata kode kasir (prefix/panjang/charset/comment/durasi)
  // DIABAIKAN dari client: server memakai Paket Voucher saja
  // (APK lama mengirim codeLength/charset bawaan; menolaknya
  // memutus kasir, mengabaikannya menutup celah kode tebakan).
  const qtyRaw = b.qty !== undefined ? b.qty : (b.quantity !== undefined ? b.quantity : 1);
  const qty = (qtyRaw === 1 || qtyRaw === '1') ? 1 : NaN;
  if (qty !== 1) {
    return { ok: false, message: 'Kasir hanya boleh membuat 1 voucher satuan per transaksi. Batch hanya Admin.' };
  }
  return { ok: true, qty: 1 };
}

/**
 * Bayar kasir: tagihan tertua dulu.
 * unpaid: daftar belum lunas pelanggan terurut periode naik
 *   [{id, period_month, period_year}]
 * selectedIds: id tagihan yang mau dibayar.
 * @returns {null|{id,period_month,period_year}} tagihan tertua yang dilompati, atau null bila urut.
 */
function oldestFirstViolation(unpaid, selectedIds) {
  const list = Array.isArray(unpaid) ? unpaid : [];
  const sel = new Set((selectedIds || []).map((x) => Number(x)));
  if (!list.length || !sel.size) return null;
  const sorted = [...list].sort((a, b) =>
    (Number(a.period_year) - Number(b.period_year)) ||
    (Number(a.period_month) - Number(b.period_month)) ||
    (Number(a.id) - Number(b.id)));
  for (let i = 0; i < sorted.length; i++) {
    const inv = sorted[i];
    if (!sel.has(Number(inv.id))) {
      // Ada tunggakan lebih tua yang tidak ikut dibayar, padahal
      // ada tagihan SESUDAHNYA yang dipilih -> melompati.
      // Sesudah = urutan penuh (periode, lalu id): dua tagihan
      // seperiode (mis. prorata + bulanan) tidak boleh dilompati
      // hanya karena periodenya sama.
      const hasNewerSelected = sorted.slice(i + 1)
        .some((x) => sel.has(Number(x.id)));
      if (hasNewerSelected) return inv;
      return null;
    }
  }
  return null;
}

function periodLabel(month, year) {
  const names = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
    'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const m = Number(month); const y = Number(year);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2100) return 'periode belum terbaca';
  return names[m - 1] + ' ' + y;
}

/** Kecepatan tepat: 10250 kbps -> "10.25" (bukan 10.3). Null bila belum terbaca. */
function formatMbps(kbps) {
  if (kbps === null || kbps === undefined || kbps === '') return null;
  const n = Number(kbps);
  if (!Number.isFinite(n) || n < 0) return null;
  const mbps = n / 1000;
  let s = mbps.toFixed(3);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}
function parseMbpsToKbps(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(String(value).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > 10000) return null;
  return Math.round(n * 1000);
}

/** Status voucher yang siap dicetak/dijual: belum terpakai dan terverifikasi ada. */
const PRINTABLE_VOUCHER_STATUSES = ['created', 'ready', 'seen', 'unused'];
function isPrintableVoucher(row) {
  if (!row) return false;
  const st = String(row.status || '').toLowerCase();
  if (!PRINTABLE_VOUCHER_STATUSES.includes(st)) return false;
  if (row.used_at) return false;
  const code = String(row.username || row.code || '').trim();
  const pass = String(row.password || '').trim();
  // Password hilang tidak ditebak sama dengan kode: voucher seperti
  // itu tidak siap cetak/kirim sampai password aslinya terbaca.
  return code.length > 0 && pass.length > 0 &&
    code.toLowerCase() !== 'null' && pass.toLowerCase() !== 'null';
}
function filterPrintableVouchers(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const printable = list.filter(isPrintableVoucher);
  return { printable, skipped: list.length - printable.length, total: list.length };
}

/**
 * Delta riwayat seller bertanda dari balance_after-balance_before.
 * Bila saldo sebelum/sesudah tidak terbaca: delta null (belum terbaca),
 * JANGAN ditebak minus/Rp0.
 */
function strictMoneyNumberFinal(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function sellerTxDelta(row = {}) {
  const before = strictMoneyNumberFinal(row.balance_before);
  const after = strictMoneyNumberFinal(row.balance_after);
  const hasBefore = before !== null;
  const hasAfter = after !== null;
  let delta = null;
  if (hasBefore && hasAfter) delta = after - before;
  else delta = strictMoneyNumberFinal(row.delta);
  const sign = delta === null ? 'unknown' : (delta > 0 ? 'plus' : (delta < 0 ? 'minus' : 'zero'));
  return { delta, sign, balanceAfter: hasAfter ? after : null };
}

const TX_STATUS_LABELS = {
  success: 'Berhasil', completed: 'Berhasil', paid: 'Lunas', approved: 'Disetujui',
  pending: 'Menunggu', processing: 'Diproses', failed: 'Gagal', rejected: 'Ditolak',
  cancelled: 'Dibatalkan', canceled: 'Dibatalkan', refunded: 'Dikembalikan',
  fulfilling: 'Sedang dibuat', fulfilled: 'Voucher siap',
};
function txStatusLabel(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return 'status belum terbaca';
  return TX_STATUS_LABELS[s] || ('status tidak dikenal (' + s + ')');
}

const SELLER_TX_TYPE_LABELS = {
  voucher_sale: 'Penjualan voucher',
  voucher_sale_reversal: 'Penjualan voucher dibatalkan (reversal)',
  topup: 'Isi saldo',
  topup_reversal: 'Isi saldo dibatalkan (reversal)',
  invoice_payment: 'Pembayaran tagihan',
  invoice_payment_reversal: 'Pembayaran tagihan dibatalkan (reversal)',
  opening_balance: 'Saldo awal',
  adjustment: 'Penyesuaian saldo',
  balance_adjustment: 'Penyesuaian saldo',
  refund: 'Pengembalian saldo',
  pulsa: 'Produk digital (riwayat)',
};
function sellerTxTypeLabel(type) {
  const t = String(type || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_');
  return SELLER_TX_TYPE_LABELS[t] || 'Jenis transaksi belum terbaca';
}
/**
 * Status riwayat seller jujur: agent_transactions TIDAK punya
 * kolom status — baris ledger yang tercatat adalah kejadian
 * yang sudah terjadi (penjualan nyata tidak boleh ditolak
 * cetak ulang sebagai "status belum terbaca"). Status eksplisit
 * / digi_status yang terbaca tetap menang; reversal & saldo
 * awal dilabeli apa adanya; jenis asing tetap belum terbaca.
 */
function sellerTxStatus(row = {}) {
  const type = String(row.type || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_');
  const type_label = sellerTxTypeLabel(type);
  const explicit = String(row.status || '').trim().toLowerCase();
  if (explicit && TX_STATUS_LABELS[explicit]) {
    return { status: explicit, status_label: TX_STATUS_LABELS[explicit],
      type_label };
  }
  const digi = String(row.digi_status || '').trim().toLowerCase();
  if (digi === 'pending' || digi === 'process' || digi === 'processing') {
    return { status: 'pending', status_label: 'Menunggu', type_label };
  }
  if (digi === 'failed' || digi === 'gagal') {
    return { status: 'failed', status_label: 'Gagal', type_label };
  }
  if (type.endsWith('_reversal')) {
    return { status: 'reversed',
      status_label: 'Dibatalkan (reversal tercatat)', type_label };
  }
  if (type === 'opening_balance') {
    return { status: 'recorded', status_label: 'Saldo awal tercatat',
      type_label };
  }
  if (SELLER_TX_TYPE_LABELS[type]) {
    return { status: 'success', status_label: 'Berhasil tercatat',
      type_label };
  }
  return { status: null, status_label: 'status belum terbaca', type_label };
}

/** Angka uang jujur: hilang -> "belum terbaca", bukan Rp0. */
function moneyLabel(value) {
  // Boolean/array/objek/spasi bukan nominal: true bukan Rp1,
  // [] bukan Rp0, '50.000' bukan Rp50.
  const n = strictMoneyNumberFinal(value);
  if (n === null) return 'belum terbaca';
  return 'Rp' + n.toLocaleString('id-ID');
}

/** Hasil pencarian seller: hanya field minimum, tanpa alamat/IP/MAC/WA. */
function sellerSearchSafe(row = {}) {
  return {
    invoice_id: row.invoice_id ?? row.id ?? null,
    customer_id: row.customer_id ?? null,
    customer_name: row.customer_name ?? row.name ?? null,
    package_name: row.package_name ?? null,
    period_month: row.period_month ?? null,
    period_year: row.period_year ?? null,
    amount: (() => { const n = strictMoneyNumberFinal(row.amount);
      return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null; })(),
    status: row.status ?? row.invoice_status ?? null,
  };
}

/**
 * Label QR topup jujur (tanpa mengubah logika gateway):
 * - QRIS dinamis hanya bila payload QRIS dan nominal tertanam sesuai total.
 * - QR dari payment link dilabeli link pembayaran, bukan QRIS.
 * - QRIS statis tanpa nominal: peringatan isi nominal manual.
 */
function qrTopupLabel({ qrString, paymentLink, amountEmbedded, total } = {}) {
  if (qrString && amountEmbedded) {
    return { kind: 'qris', label: 'QRIS', warning: null };
  }
  if (qrString && !amountEmbedded) {
    return {
      kind: 'qris_static', label: 'QRIS (nominal manual)',
      warning: 'QR ini belum berisi nominal. Isi nominal persis ' +
        moneyLabel(total) + ' saat membayar, jangan kurang/lebih.',
    };
  }
  if (paymentLink) {
    return { kind: 'payment_link', label: 'Link Pembayaran', warning: 'Ini QR link pembayaran, bukan QRIS.' };
  }
  return { kind: 'none', label: 'belum tersedia', warning: 'QR pembayaran belum terbaca. Muat ulang, jangan transfer ke QR lama.' };
}

/** Absensi kasir: hanya kasir itu sendiri; admin tidak boleh mengabsenkan. */
function attendanceActorAllowed({ role, actorCashierId, targetCashierId } = {}) {
  if (!isCashierRole(role)) {
    return { ok: false, message: 'Absensi kasir hanya bisa dilakukan kasir itu sendiri dengan selfie-nya. Admin tidak boleh mengabsenkan kasir.' };
  }
  const actor = Number(actorCashierId); const target = Number(targetCashierId);
  if (!actor || (target && actor !== target)) {
    return { ok: false, message: 'Kasir hanya boleh absensi untuk dirinya sendiri.' };
  }
  return { ok: true, cashierId: actor };
}

/** Pencarian global menuju orang yang dipilih persis (ID), bukan pencarian nama. */
function globalSearchHref(customerId) {
  const id = Number(customerId);
  if (!Number.isInteger(id) || id <= 0) return '/admin/customers';
  return '/admin/customers?customer_id=' + id;
}

function validateMonthYear(month, year, now = new Date()) {
  const m = Number(month); const y = Number(year);
  const curM = now.getMonth() + 1; const curY = now.getFullYear();
  if (!Number.isInteger(m) || m < 1 || m > 12) return { month: curM, year: curY, valid: false };
  if (!Number.isInteger(y) || y < 2000 || y > 2100) return { month: m, year: curY, valid: false };
  return { month: m, year: y, valid: true };
}

function collectorConfirmText({ customerName, collectorName, amount, periodMonth, periodYear } = {}) {
  return 'Setujui pembayaran kolektor ' + (collectorName || 'belum terbaca') +
    ' untuk pelanggan ' + (customerName || 'belum terbaca') +
    ' periode ' + periodLabel(periodMonth, periodYear) +
    ' sebesar ' + moneyLabel(amount) + '? Tagihan akan menjadi lunas.';
}

/**
 * Idempotency claim in-memory: klik dobel / retry timeout dengan kunci
 * yang sama tidak menjalankan aksi uang dua kali.
 * - claim baru -> {state:'new'}
 * - kunci sama + sidik sama, masih jalan -> {state:'pending'}
 * - efek sudah dimulai tetapi hasil akhir belum tercatat ->
 *   {state:'pending', uncertain:true}; kunci TIDAK boleh dilepas
 *   atau diklaim ulang, karena efeknya mungkin sudah sukses.
 * - kunci sama + sidik sama, sudah selesai -> {state:'done', result}
 * - kunci sama + sidik beda -> {state:'conflict'}
 * release() hanya untuk penolakan pasti SEBELUM efek dimulai.
 * Sesudah beginEffect() kunci TIDAK pernah dilepas (force pun
 * no-op): teks error tidak bisa membuktikan efek belum terjadi.
 * Klaim pending TIDAK kedaluwarsa dan TIDAK diambil alih kunci/
 * sidik lain; crash sebelum efek mengunci kunci itu, transaksi
 * baru yang disengaja memakai kunci baru sesudah cek riwayat.
 * Catatan jujur: in-memory, hilang saat server restart; jalur uang
 * produksi memakai store DB di bawah.
 */
const PENDING_CLAIM_TTL_MS = 10 * 60 * 1000;
const UNCERTAIN_RESOLVE_MIN_AGE_MS = 10 * 60 * 1000; // Audit42 #9 // kompatibilitas ekspor lama; tidak lagi dipakai melepas klaim
function createIdempotencyStore({ maxEntries = 5000 } = {}) {
  const map = new Map();
  return {
    claim(key, fingerprint) {
      const k = String(key || '').trim();
      if (!k) return { state: 'nokey' };
      const fp = String(fingerprint || '');
      if (!fp) return { state: 'conflict' };
      const existing = map.get(k);
      if (existing) {
        if (existing.fingerprint !== fp) return { state: 'conflict' };
        if (existing.done) return { state: 'done', result: existing.result };
        // Audit35 integrasi pasang baru: kegagalan create yang
        // TERBUKTI tanpa efek di-reset (fingerprint dipertahankan):
        // retry kunci+isi sama jalan lagi, isi beda tetap konflik.
        if (existing.retryable) {
          existing.retryable = false; existing.effectStarted = false;
          existing.at = Date.now();
          return { state: 'new', retry: true };
        }
        return { state: 'pending', uncertain: Boolean(existing.effectStarted) };
      }
      // Jangan mengusir kunci pending/done demi batas ukuran: kunci
      // yang hilang berarti retry lama bisa menjalankan efek lagi.
      // Kunci baru ditolak sebagai pending bila store penuh.
      if (map.size >= maxEntries) return { state: 'pending', uncertain: true };
      map.set(k, {
        fingerprint: fp, at: Date.now(), done: false,
        effectStarted: false, result: null,
      });
      return { state: 'new' };
    },
    lookup(key) {
      const k = String(key || '').trim();
      const e = map.get(k);
      if (!e) return null;
      return { state: e.done ? 'done' : (e.cancelled ? 'cancelled' :
          (e.retryable ? 'retryable' : (e.effectStarted ? 'uncertain' : 'pending'))),
        fingerprint: e.fingerprint, result: e.done ? e.result : null,
        created_at: e.at, updated_at: e.at };
    },
    // Cek status kiriman yang belum sampai server: pasang batu
    // nisan atomik agar kiriman lama yang terlambat tiba tidak
    // bisa menjalankan efek sesudah client melepas kunci lokal.
    cancelIfAbsent(key) {
      const k = String(key || '').trim();
      if (!k) return null;
      if (!map.has(k)) {
        map.set(k, { fingerprint: '__cancelled__', at: Date.now(),
          done: false, cancelled: true, effectStarted: false, result: null });
      }
      return this.lookup(k);
    },
    beginEffect(key) {
      const e = map.get(String(key || '').trim());
      if (!e || e.done || e.effectStarted) {
        throw new Error('Klaim idempotency tidak dalam keadaan pending; efek tidak dijalankan.');
      }
      e.effectStarted = true; e.at = Date.now();
      return true;
    },
    complete(key, result) {
      const k = String(key || '').trim();
      const e = map.get(k);
      if (!e || e.done) return false; // hasil pertama tidak tertimpa
      e.done = true; e.result = result; e.at = Date.now();
      return true;
    },
    release(key, opts = {}) {
      const k = String(key || '').trim();
      const e = map.get(k);
      if (!e || e.done || e.effectStarted) return false;
      map.delete(k);
      return true;
    },
    size() { return map.size; },
    // Hasil akhir yang TERBUKTI (alreadyPaid/pendingApproval/dll):
    // kunci uncertain ditutup dengan hasil itu, bukan dilepas.
    settleProven(key, result) { return this.complete(key, result); },
    // Lepas HANYA bila guard atomik membuktikan efek tidak terjadi
    // (conditional UPDATE changes=0 / unique constraint / validasi
    // sebelum satu pun tulisan). proof wajib disebut eksplisit.
    releaseProvenNoEffect(key, proof) {
      if (!proof || !String(proof).trim()) return false;
      const k = String(key || '').trim();
      const e = map.get(k);
      if (!e || e.done) return false;
      map.delete(k);
      return true;
    },
    // Seperti releaseProvenNoEffect tetapi fingerprint DIPERTAHANKAN:
    // retry kunci sama + isi sama boleh jalan, isi beda konflik.
    // Hanya untuk kegagalan yang terbukti atomik tanpa efek
    // (mis. INSERT pelanggan satu statement/transaksi rollback).
    resetProvenNoEffect(key, proof) {
      if (!proof || !String(proof).trim()) return false;
      const k = String(key || '').trim();
      const e = map.get(k);
      if (!e || e.done) return false;
      e.retryable = true; e.effectStarted = false; e.result = null;
      e.at = Date.now();
      return true;
    },
    pruneDone(olderThanMs = 30 * 24 * 3600 * 1000) {
      const cut = Date.now() - Math.max(0, Number(olderThanMs) || 0);
      let n = 0;
      for (const [k, e] of map) if (e.done && e.at < cut) { map.delete(k); n++; }
      return n;
    },
    listUncertain({ olderThanMs = 0, limit = 100 } = {}) {
      const cut = Date.now() - Math.max(UNCERTAIN_RESOLVE_MIN_AGE_MS,
        Number(olderThanMs) || 0);
      return [...map.entries()]
        .filter(([, e]) => !e.done && e.effectStarted && e.at <= cut)
        .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)))
        .map(([k, e]) => ({ scope_key: k, fingerprint: e.fingerprint,
          state: 'uncertain', created_at: e.at, updated_at: e.at }));
    },
    // Jalan operator: selesaikan uncertain tua secara manual.
    // action 'complete' (hasil akhir diketahui) atau
    // 'release_no_effect' (terbukti tidak ada efek; proof wajib).
    resolveUncertain(key, { action, result, proof, actor } = {}) {
      const k = String(key || '').trim();
      const e = map.get(k);
      if (!e || e.done || !e.effectStarted) return { ok: false, message: 'Kunci tidak dalam keadaan uncertain.' };
      if (!actor || !String(actor).trim()) return { ok: false, message: 'Operator wajib tercatat.' };
      if (!proof || String(proof).trim().length < 10) {
        return { ok: false, message: 'Bukti penyelesaian wajib diisi jelas (min 10 karakter) untuk complete maupun release_no_effect.' };
      }
      if (Date.now() - Number(e.at || 0) < UNCERTAIN_RESOLVE_MIN_AGE_MS) {
        return { ok: false, message: 'Kunci uncertain masih baru (<10 menit) dan mungkin sedang berjalan; belum boleh diselesaikan manual.' };
      }
      if (action === 'complete') {
        e.done = true; e.at = Date.now();
        e.result = { ...(result && typeof result === 'object' ? result : { result: result ?? null }),
          resolvedManuallyBy: String(actor), resolvedManuallyAt: new Date().toISOString() };
        return { ok: true, state: 'done', scope_key: k, fingerprint: e.fingerprint };
      }
      if (action === 'release_no_effect') {
        const snap = { scope_key: k, fingerprint: e.fingerprint };
        map.delete(k);
        return { ok: true, state: 'released_no_effect', ...snap };
      }
      return { ok: false, message: 'Aksi penyelesaian tidak dikenal.' };
    },
  };
}

/**
 * Idempotency PERSISTEN di tabel DB (bukan in-memory 15 menit):
 * retry sesudah server restart tetap dikenali sebagai transaksi
 * yang sama, saldo tidak bergerak dua kali.
 * Antarmuka sama createIdempotencyStore: claim/beginEffect/
 * complete/release.
 * - Baris done/pending/uncertain TIDAK dipangkas dan pending basi
 *   TIDAK diklaim ulang. Crash bisa terjadi persis sesudah efek
 *   sukses tetapi sebelum complete(); hasil seperti itu belum
 *   pasti, jadi kunci yang sama selamanya hanya boleh membaca
 *   pending/done/conflict. Transaksi baru yang disengaja memakai
 *   dialog/kunci baru sesudah operator memeriksa riwayat.
 * - beginEffect() mengubah pending -> uncertain sebelum efek
 *   dimulai dan MELEMPAR bila transisi gagal, agar pemanggil yang
 *   mengabaikan nilai balik tidak menjalankan efek tanpa kunci.
 *   release() (termasuk force) hanya menghapus pending; uncertain
 *   tidak pernah dilepas. Hasil done tidak tertimpa/terhapus.
 * - complete() tidak melempar: kegagalan mencatat hasil tidak
 *   boleh mengubah efek yang sudah sukses menjadi "gagal" lalu
 *   melepas kunci. Baris uncertain tetap mengunci retry.
 */
function createDbIdempotencyStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS money_idempotency_keys (
    scope_key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'pending',
    result_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_money_idem_updated
      ON money_idempotency_keys(state, updated_at)`);
  } catch (_) {}
  return {
    claim(key, fingerprint) {
      const k = String(key || '').trim();
      if (!k) return { state: 'nokey' };
      const fp = String(fingerprint || '');
      if (!fp) return { state: 'conflict' };
      const now = Date.now();
      const ins = db.prepare(`INSERT OR IGNORE INTO money_idempotency_keys
        (scope_key, fingerprint, state, result_json, created_at, updated_at)
        VALUES (?, ?, 'pending', NULL, ?, ?)`).run(k, fp, now, now);
      if (ins.changes === 1) return { state: 'new' };
      const row = db.prepare(
        'SELECT fingerprint, state, result_json, updated_at FROM money_idempotency_keys WHERE scope_key = ?'
      ).get(k);
      if (!row) return { state: 'pending', uncertain: true };
      // Tanpa takeover TTL: pending basi tetap milik klaim pertama.
      if (row.fingerprint !== fp) return { state: 'conflict' };
      if (row.state === 'done') {
        let result = null;
        try { result = JSON.parse(row.result_json || 'null'); } catch (_) {}
        return { state: 'done', result };
      }
      // Audit35 integrasi pasang baru: state retryable = create
      // sebelumnya terbukti tanpa efek (transaksi rollback).
      // Retry kunci+isi sama diambil atomik jadi pending lagi;
      // isi beda sudah konflik di atas (fingerprint dipertahankan).
      if (row.state === 'retryable') {
        const upd = db.prepare(`UPDATE money_idempotency_keys
          SET state = 'pending', result_json = NULL, updated_at = ?
          WHERE scope_key = ? AND state = 'retryable' AND fingerprint = ?`)
          .run(now, k, fp);
        if (upd.changes === 1) return { state: 'new', retry: true };
        return { state: 'pending', uncertain: true };
      }
      return { state: 'pending', uncertain: row.state === 'uncertain' };
    },
    lookup(key) {
      const k = String(key || '').trim();
      if (!k) return null;
      const row = db.prepare(`SELECT fingerprint, state, result_json,
          created_at, updated_at FROM money_idempotency_keys
        WHERE scope_key = ?`).get(k);
      if (!row) return null;
      let result = null;
      if (row.state === 'done') {
        try { result = JSON.parse(row.result_json || 'null'); } catch (_) {}
      }
      return { state: row.state, fingerprint: row.fingerprint,
        result, created_at: row.created_at, updated_at: row.updated_at };
    },
    // Seperti in-memory: kiriman belum sampai = batu nisan
    // 'cancelled' atomik; kiriman lama terlambat lalu konflik
    // fingerprint dan TIDAK menjalankan efek/saldo dobel.
    cancelIfAbsent(key) {
      const k = String(key || '').trim();
      if (!k) return null;
      const now = Date.now();
      db.prepare(`INSERT OR IGNORE INTO money_idempotency_keys
        (scope_key, fingerprint, state, result_json, created_at, updated_at)
        VALUES (?, '__cancelled__', 'cancelled', NULL, ?, ?)`)
        .run(k, now, now);
      return this.lookup(k);
    },
    beginEffect(key) {
      const k = String(key || '').trim();
      if (!k) throw new Error('Klaim idempotency kosong; efek tidak dijalankan.');
      const r = db.prepare(`UPDATE money_idempotency_keys
        SET state = 'uncertain', updated_at = ?
        WHERE scope_key = ? AND state = 'pending'`)
        .run(Date.now(), k);
      if (r.changes !== 1) {
        throw new Error('Klaim idempotency tidak dalam keadaan pending; efek tidak dijalankan.');
      }
      return true;
    },
    complete(key, result) {
      const k = String(key || '').trim();
      if (!k) return false;
      try {
        const r = db.prepare(`UPDATE money_idempotency_keys
          SET state = 'done', result_json = ?, updated_at = ?
          WHERE scope_key = ? AND state != 'done'`)
          .run(JSON.stringify(result ?? null), Date.now(), k);
        return r.changes === 1;
      } catch (_) { return false; }
    },
    release(key, opts = {}) {
      const k = String(key || '').trim();
      if (!k) return false;
      try {
        // force sengaja diabaikan untuk uncertain: tidak ada teks
        // error yang cukup membuktikan efek belum terjadi.
        const r = db.prepare(`DELETE FROM money_idempotency_keys
          WHERE scope_key = ? AND state = 'pending'`).run(k);
        return r.changes === 1;
      } catch (_) { return false; }
    },
    size() {
      const r = db.prepare('SELECT COUNT(*) AS c FROM money_idempotency_keys').get();
      return Number(r?.c || 0);
    },
    settleProven(key, result) { return this.complete(key, result); },
    releaseProvenNoEffect(key, proof) {
      if (!proof || !String(proof).trim()) return false;
      const k = String(key || '').trim();
      if (!k) return false;
      try {
        const r = db.prepare(`DELETE FROM money_idempotency_keys
          WHERE scope_key = ? AND state IN ('pending','uncertain')`).run(k);
        return r.changes === 1;
      } catch (_) { return false; }
    },
    // Fingerprint dipertahankan (state retryable): retry kunci
    // sama + isi sama jalan lagi, isi beda tetap konflik.
    // Hanya kegagalan terbukti atomik tanpa efek.
    resetProvenNoEffect(key, proof) {
      if (!proof || !String(proof).trim()) return false;
      const k = String(key || '').trim();
      if (!k) return false;
      try {
        const r = db.prepare(`UPDATE money_idempotency_keys
          SET state = 'retryable', result_json = NULL, updated_at = ?
          WHERE scope_key = ? AND state IN ('pending','uncertain')`)
          .run(Date.now(), k);
        return r.changes === 1;
      } catch (_) { return false; }
    },
    pruneDone(olderThanMs = 30 * 24 * 3600 * 1000) {
      try {
        const cut = Date.now() - Math.max(0, Number(olderThanMs) || 0);
        return db.prepare(`DELETE FROM money_idempotency_keys
          WHERE state = 'done' AND updated_at < ?`).run(cut).changes;
      } catch (_) { return 0; }
    },
    listUncertain({ olderThanMs = 0, limit = 100 } = {}) {
      const cut = Date.now() - Math.max(UNCERTAIN_RESOLVE_MIN_AGE_MS,
        Number(olderThanMs) || 0);
      const lim = Math.max(1, Math.min(500, Number(limit) || 100));
      return db.prepare(`SELECT scope_key, fingerprint, state,
          created_at, updated_at FROM money_idempotency_keys
        WHERE state = 'uncertain' AND updated_at <= ?
        ORDER BY updated_at ASC LIMIT ?`).all(cut, lim);
    },
    resolveUncertain(key, { action, result, proof, actor } = {}) {
      const k = String(key || '').trim();
      if (!k) return { ok: false, message: 'Kunci kosong.' };
      if (!actor || !String(actor).trim()) return { ok: false, message: 'Operator wajib tercatat.' };
      if (!proof || String(proof).trim().length < 10) {
        return { ok: false, message: 'Bukti penyelesaian wajib diisi jelas (min 10 karakter) untuk complete maupun release_no_effect.' };
      }
      const row = db.prepare(`SELECT scope_key, fingerprint, state, updated_at
        FROM money_idempotency_keys WHERE scope_key = ?`).get(k);
      if (!row || row.state !== 'uncertain') {
        return { ok: false, message: 'Kunci tidak dalam keadaan uncertain.' };
      }
      const cut42 = Date.now() - UNCERTAIN_RESOLVE_MIN_AGE_MS;
      if (Number(row.updated_at || 0) > cut42) {
        return { ok: false, message: 'Kunci uncertain masih baru (<10 menit) dan mungkin sedang berjalan; belum boleh diselesaikan manual.' };
      }
      if (action === 'complete') {
        const payload = { ...(result && typeof result === 'object' ? result : { result: result ?? null }),
          resolvedManuallyBy: String(actor), resolvedManuallyAt: new Date().toISOString() };
        const r = db.prepare(`UPDATE money_idempotency_keys
          SET state = 'done', result_json = ?, updated_at = ?
          WHERE scope_key = ? AND state = 'uncertain' AND updated_at <= ?`)
          .run(JSON.stringify(payload), Date.now(), k, cut42);
        return r.changes === 1
          ? { ok: true, state: 'done', scope_key: k, fingerprint: row.fingerprint }
          : { ok: false, message: 'Kunci berubah saat diselesaikan; muat ulang.' };
      }
      if (action === 'release_no_effect') {
        const r = db.prepare(`DELETE FROM money_idempotency_keys
          WHERE scope_key = ? AND state = 'uncertain' AND updated_at <= ?`)
          .run(k, cut42);
        return r.changes === 1
          ? { ok: true, state: 'released_no_effect', scope_key: k, fingerprint: row.fingerprint }
          : { ok: false, message: 'Kunci berubah saat diselesaikan; muat ulang.' };
      }
      return { ok: false, message: 'Aksi penyelesaian tidak dikenal.' };
    },
  };
}

/** Kunci idempotency dari body/header client; kosong = tidak ada. */
function idempotencyKeyOf(req) {
  const b = (req && req.body) || {};
  const h = (req && req.headers) || {};
  const v = b.idempotency_key || b.idempotencyKey || h['idempotency-key'] || '';
  const s = String(v || '').trim();
  return s.length >= 8 && s.length <= 200 ? s : '';
}

/** Error validasi yang terbukti SEBELUM efek uang/tulisan apa pun. */
function noEffectError(message, statusCode = 400) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.definiteNoEffect = true;
  return e;
}

const PAID_INVOICE_STATUSES = ['paid', 'lunas'];
function isPaidInvoiceStatus(status) {
  return PAID_INVOICE_STATUSES.includes(String(status || '').trim().toLowerCase());
}
/**
 * Guard bayar tagihan (murni): hanya status persis 'unpaid',
 * nominal integer positif, customer/nominal cocok bila diharapkan.
 * Status lain (paid/lunas = alreadyPaid; kosong/asing = ditolak,
 * tidak ditebak belum bayar).
 */
function invoicePayableGuard(inv, { expectedCustomerId, expectedAmount } = {}) {
  if (!inv) return { ok: false, alreadyPaid: false, message: 'Tagihan tidak ditemukan.' };
  const st = String(inv.status || '').trim().toLowerCase();
  if (isPaidInvoiceStatus(st)) {
    return { ok: false, alreadyPaid: true, message: 'Tagihan sudah lunas.' };
  }
  if (st !== 'unpaid') {
    return { ok: false, alreadyPaid: false,
      message: 'Status tagihan tidak dikenal (' + (st || 'kosong') + '); tidak dilunaskan otomatis.' };
  }
  const amount = parsePositiveIntMoney(inv.amount);
  if (amount === null) {
    return { ok: false, alreadyPaid: false, message: 'Nominal tagihan tidak valid (wajib integer lebih dari Rp0).' };
  }
  // Audit45 #5: ID/nominal harapan dibandingkan ketat; true/
  // [1]/'1e2' tidak cocok dengan pelanggan/nominal mana pun.
  const strictId45 = require('./moneyStatus').strictPositiveId44;
  if (expectedCustomerId !== undefined && expectedCustomerId !== null &&
      strictId45(inv.customer_id) !== strictId45(expectedCustomerId)) {
    return { ok: false, alreadyPaid: false, message: 'Tagihan bukan milik pelanggan tersebut.' };
  }
  if (expectedAmount !== undefined && expectedAmount !== null &&
      amount !== require('./moneyStatus').strictMoneyAmount45(expectedAmount, { min: 1 })) {
    return { ok: false, alreadyPaid: false, message: 'Nominal tagihan berubah; muat ulang sebelum membayar.' };
  }
  return { ok: true, alreadyPaid: false, amount };
}

/** ID positif unik, urutan pertama dipertahankan. */
function dedupePositiveIds(ids) {
  const seen = new Set(); const out = [];
  for (const raw of (Array.isArray(ids) ? ids : [ids])) {
    const n = require('./moneyStatus').strictPositiveId44(raw) ?? NaN; // Audit45 #5
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

/** Normalisasi nomor Indonesia ke digit 62… (+62/spasi/strip/titik). */
function normalizePhoneId(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('620')) d = '62' + d.slice(3);
  else if (d.startsWith('62')) return d;
  else if (d.startsWith('0')) return '62' + d.slice(1);
  else if (d.startsWith('8')) return '62' + d;
  return d;
}
/**
 * Nomor pembeli Indonesia diperiksa SEBELUM voucher dibuat /
 * saldo terpotong. Kosong = boleh (tanpa WA) kecuali required.
 * Terisi wajib HP Indonesia: 08…/+62 8…/628… total 10-15 digit
 * sesudah normalisasi, tanpa huruf. Salah -> tolak sebelum buat.
 */
function validateBuyerPhoneId(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { ok: true, phone: '', empty: true };
  if (/[A-Za-z]/.test(text)) {
    return { ok: false, phone: '',
      error: 'Nomor WhatsApp pembeli tidak valid (mengandung huruf). ' +
        'Contoh benar: 081234567890. Voucher belum dibuat, saldo belum dipotong.' };
  }
  const phone = normalizePhoneId(text);
  if (!/^628[1-9]\d{7,11}$/.test(phone)) {
    return { ok: false, phone: '',
      error: 'Nomor WhatsApp pembeli tidak valid. Pakai nomor HP Indonesia ' +
        'contoh 081234567890. Voucher belum dibuat, saldo belum dipotong.' };
  }
  return { ok: true, phone, empty: false };
}
/**
 * Masking nomor SESUDAH normalisasi: +62 812-3456-7890 dan
 * 081234567890 menghasilkan mask yang sama, digit tengah tidak bocor.
 */
function maskPhoneNormalized(raw) {
  const d = normalizePhoneId(raw);
  if (d.length < 9) return d ? '•••' : '';
  const local = '0' + d.slice(2);
  return local.slice(0, 4) + '•••' + local.slice(-3);
}

/** Meta pagination konsisten semua endpoint daftar. */
function paginationMeta(total, returned) {
  const t = Math.max(0, Number(total) || 0);
  const r = Math.max(0, Number(returned) || 0);
  return { total: t, returned: r, truncated: t > r };
}
function parsePageParams(query = {}, { defaultPageSize = 50, maxPageSize = 200 } = {}) {
  const page = Math.max(1, Math.floor(Number(query.page) || 1));
  const rawSize = Number(query.pageSize || query.page_size || query.limit);
  const pageSize = Math.max(1, Math.min(maxPageSize,
    Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : defaultPageSize));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Perbandingan string timing-safe (panjang beda tetap konstan-ish). */
function timingSafeStringEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  const ha = crypto.createHash('sha256').update(ba).digest();
  const hb = crypto.createHash('sha256').update(bb).digest();
  return crypto.timingSafeEqual(ha, hb) && ba.length === bb.length;
}

/**
 * Hash password admin (scrypt, tanpa dependensi baru).
 * Format: scrypt$N$r$p$saltB64$hashB64. Nilai lama polos tetap
 * bisa login SEKALI (needsMigration) lalu pemanggil menyimpan hash.
 */
const SCRYPT_PREFIX = 'scrypt$';
function isHashedPassword(stored) {
  return String(stored || '').startsWith(SCRYPT_PREFIX);
}
// Rentang sempit parameter scrypt yang diterima dari string
// tersimpan: hash jahat/rusak tidak boleh memicu kerja CPU/memori
// raksasa. Hash sah aplikasi: N=16384, r=8, p=1, salt 16, hash 64.
const SCRYPT_LIMITS = Object.freeze({
  nMin: 4096, nMax: 65536, rMin: 1, rMax: 16, pMin: 1, pMax: 4,
  saltMin: 8, saltMax: 64, hashMin: 16, hashMax: 128,
  maxmemMax: 256 * 1024 * 1024
});
function scryptParamsAllowed(N, r, p, saltLen, hashLen) {
  if (![N, r, p, saltLen, hashLen].every((n) => Number.isInteger(n))) return false;
  if (N < SCRYPT_LIMITS.nMin || N > SCRYPT_LIMITS.nMax) return false;
  if ((N & (N - 1)) !== 0) return false; // pangkat dua persis
  if (r < SCRYPT_LIMITS.rMin || r > SCRYPT_LIMITS.rMax) return false;
  if (p < SCRYPT_LIMITS.pMin || p > SCRYPT_LIMITS.pMax) return false;
  if (saltLen < SCRYPT_LIMITS.saltMin || saltLen > SCRYPT_LIMITS.saltMax) return false;
  if (hashLen < SCRYPT_LIMITS.hashMin || hashLen > SCRYPT_LIMITS.hashMax) return false;
  return true;
}
function scryptMaxmem(N, r, p) {
  // Kebutuhan scrypt ~128*N*r*p byte; beri ruang 2x + overhead,
  // tetapi tidak pernah di atas batas keras.
  return Math.min(SCRYPT_LIMITS.maxmemMax, 256 * N * r * p + 1024 * 1024);
}
function hashPasswordScrypt(plain) {
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const hash = crypto.scryptSync(String(plain ?? ''), salt, 64,
    { N, r, p, maxmem: scryptMaxmem(N, r, p) });
  return [SCRYPT_PREFIX.slice(0, -1), N, r, p,
    salt.toString('base64'), hash.toString('base64')].join('$');
}
function verifyPasswordStored(stored, input) {
  const s = String(stored ?? '');
  const inp = typeof input === 'string' ? input : '';
  if (!s || !inp) return { ok: false, needsMigration: false };
  if (!isHashedPassword(s)) {
    return { ok: timingSafeStringEqual(s, inp), needsMigration: true };
  }
  try {
    const parts = s.split('$');
    if (parts.length !== 6) return { ok: false, needsMigration: false };
    const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!scryptParamsAllowed(N, r, p, salt.length, expected.length)) {
      return { ok: false, needsMigration: false };
    }
    const actual = crypto.scryptSync(inp, salt, expected.length,
      { N, r, p, maxmem: scryptMaxmem(N, r, p) });
    return { ok: crypto.timingSafeEqual(actual, expected), needsMigration: false };
  } catch (_) { return { ok: false, needsMigration: false }; }
}

/**
 * SATU kontrak hasil kirim WA untuk semua gateway:
 * { sent, success, provenFailed, unknownShape, messageId }.
 * Boolean true/false (Baileys/Fonnte) dan objek {success,messageId}
 * (Meta) dinormalisasi sama. Bentuk tak dikenal BUKAN bukti gagal:
 * provenFailed=false agar idempotency tidak dilepas dan pesan yang
 * mungkin sudah terkirim tidak dikirim dobel.
 */
function normalizeWaSendResult(result) {
  if (result === true) {
    return { sent: true, success: true, provenFailed: false, unknownShape: false, messageId: null };
  }
  if (result === false) {
    return { sent: false, success: false, provenFailed: true, unknownShape: false, messageId: null };
  }
  if (result && typeof result === 'object') {
    if (result.success === true || result.sent === true) {
      return { sent: true, success: true, provenFailed: false, unknownShape: false,
        messageId: result.messageId || result.id || null };
    }
    if (result.success === false || result.sent === false) {
      // Audit 26 #2: objek detailed yang tegas uncertain
      // (uncertain:true / provenFailed:false) BUKAN bukti gagal.
      // Dulu semua sent:false dinormalisasi provenFailed:true,
      // sehingga antrean mengira aman kirim ulang (dobel).
      const uncertain = result.uncertain === true ||
        result.provenFailed === false;
      return { sent: false, success: false,
        provenFailed: !uncertain, uncertain,
        unknownShape: uncertain,
        messageId: result.messageId || result.id || null,
        message: typeof result.message === 'string' ? result.message : null };
    }
  }
  return { sent: false, success: false, provenFailed: false, unknownShape: true, messageId: null };
}

/** ID/nomor untuk log: hanya ekor pendek, tanpa isi pesan. */
function maskIdForLog(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '-';
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 9) return maskPhoneNormalized(digits);
  if (s.length <= 4) return '•••';
  return s.slice(0, 2) + '•••' + s.slice(-2);
}

/**
 * Redaksi log/teks sebelum tampil ke AI admin: token/password/
 * secret/API key/Authorization/nomor WA panjang tidak ikut keluar.
 */
function redactSensitiveText(text) {
  let s = String(text ?? '');
  s = s.replace(/\b(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|secret|password|passwd|pwd|private[-_ ]?key|client[-_ ]?secret|session|cookie)\b(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1$2[disembunyikan]');
  s = s.replace(/\bBearer\s+\S+/gi, 'Bearer [disembunyikan]');
  s = s.replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_\-]{8,}\b/g, '[disembunyikan]');
  // Nomor WA/HP Indonesia panjang (dengan/tanpa +62/0 dan pemisah).
  s = s.replace(/(?:\+?62|0)[\s.\-]?(?:8\d[\s.\-]?\d{2,4}[\s.\-]?\d{3,4}[\s.\-]?\d{2,5})\b/g,
    (m) => maskPhoneNormalized(m));
  s = s.replace(/\b\d{11,15}@(?:s\.whatsapp\.net|lid)\b/g, (m) => maskIdForLog(m));
  return s;
}

/**
 * Briefing untuk non-admin: buang baris yang memuat nominal uang/
 * omzet/tunggakan; angka operasional lain tetap. Tidak mengarang
 * angka pengganti.
 */
function stripMoneyFromBriefing(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const kept = lines.filter((line) => !/(Rp\s?[\d.,]+|omzet|pendapatan|tunggakan|piutang|tagihan belum|belum lunas|saldo|keuangan)/i.test(line));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Dedupe pertanyaan AI Cindy per clientRequestId (in-memory, satu
 * proses server yang sama untuk app-customer + adminPortal):
 * - baru -> {state:'new'} lalu complete(result)/fail()
 * - sama persis masih jalan -> {state:'pending'}
 * - sama persis sudah selesai -> {state:'done', result}
 * - clientRequestId sama tetapi pertanyaan/identitas beda -> conflict
 * Tanpa clientRequestId sah -> {state:'none'} (jalan seperti biasa).
 */
const AI_QUESTION_DEDUPE_TTL_MS = 10 * 60 * 1000;
const AI_QUESTION_PENDING_MAX_MS = 30 * 60 * 1000;
const AI_QUESTION_DEDUPE_MAX = 1000;
const AI_QUESTION_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const AI_QUESTION_RESULT_MAX_BYTES = 1024 * 1024;
const aiQuestionDedupeStore = new Map();
let aiQuestionCacheBytes = 0;
let aiQuestionGeneration = 0;
function aiQuestionFingerprint(scope, question) {
  // JSON array: scope/id/question ber-newline tidak ambigu.
  return crypto.createHash('sha256')
    .update(JSON.stringify([String(scope || ''), String(question || '')]), 'utf8').digest('hex');
}
function aiResultBytes(result) {
  try { return Buffer.byteLength(JSON.stringify(result) || '', 'utf8'); }
  catch (_) { return AI_QUESTION_RESULT_MAX_BYTES + 1; }
}
function aiClone(result) {
  try { return structuredClone(result); }
  catch (_) { try { return JSON.parse(JSON.stringify(result)); } catch (_) { return result; } }
}
function aiDeleteRow(key) {
  const row = aiQuestionDedupeStore.get(key);
  if (row) { aiQuestionCacheBytes -= row.bytes || 0; aiQuestionDedupeStore.delete(key); }
}
function claimAiQuestion({ clientRequestId, scope, question, now = Date.now() } = {}) {
  const id = String(clientRequestId || '').trim();
  const scopeStr = String(scope || '');
  const questionStr = String(question || '');
  if (!id || id.length > 200 || scopeStr.length > 300 || questionStr.length > 8000) {
    return { state: 'none' };
  }
  for (const [k, v] of [...aiQuestionDedupeStore.entries()]) {
    if (v.expiresAt <= now) aiDeleteRow(k);
  }
  const key = JSON.stringify([scopeStr, id]);
  const fingerprint = aiQuestionFingerprint(scopeStr, questionStr);
  const existing = aiQuestionDedupeStore.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) return { state: 'conflict' };
    if (existing.state === 'done') {
      // LRU: yang baru dipakai tidak dibuang duluan.
      aiQuestionDedupeStore.delete(key); aiQuestionDedupeStore.set(key, existing);
      return { state: 'done', result: aiClone(existing.result) };
    }
    // Pending diperpanjang TAPI tidak melewati umur maksimum sejak
    // klaim dibuat: retry abadi tidak mengunci pertanyaan selamanya.
    existing.expiresAt = Math.min(now + AI_QUESTION_DEDUPE_TTL_MS,
      existing.createdAt + AI_QUESTION_PENDING_MAX_MS);
    return { state: 'pending' };
  }
  while (aiQuestionDedupeStore.size >= AI_QUESTION_DEDUPE_MAX ||
         aiQuestionCacheBytes > AI_QUESTION_CACHE_MAX_BYTES) {
    let evicted = false;
    for (const [k, v] of aiQuestionDedupeStore.entries()) {
      if (v.state === 'done') { aiDeleteRow(k); evicted = true; break; }
    }
    if (!evicted) return { state: 'pending' };
  }
  const token = ++aiQuestionGeneration;
  aiQuestionDedupeStore.set(key, {
    fingerprint, state: 'pending', result: null, bytes: 0, token,
    createdAt: now, expiresAt: now + AI_QUESTION_DEDUPE_TTL_MS
  });
  const ownedRow = () => {
    const row = aiQuestionDedupeStore.get(key);
    // Token generasi: klaim lama yang sudah diganti klaim baru
    // (key+fingerprint sama) tidak bisa touch/complete/fail lagi.
    return row && row.token === token && row.fingerprint === fingerprint ? row : null;
  };
  return {
    state: 'new',
    touch(at = Date.now()) {
      const row = ownedRow();
      if (row && row.state === 'pending') {
        row.expiresAt = Math.min(at + AI_QUESTION_DEDUPE_TTL_MS,
          row.createdAt + AI_QUESTION_PENDING_MAX_MS);
      }
    },
    complete(result, at = Date.now()) {
      const row = ownedRow();
      if (!row || row.state !== 'pending') return;
      const bytes = aiResultBytes(result);
      row.state = 'done';
      // Hasil raksasa tidak disimpan penuh (batas byte cache);
      // status done tetap jujur, result kosong ditandai.
      row.result = bytes <= AI_QUESTION_RESULT_MAX_BYTES ? aiClone(result) : null;
      row.resultTooLarge = bytes > AI_QUESTION_RESULT_MAX_BYTES;
      row.bytes = Math.min(bytes, AI_QUESTION_RESULT_MAX_BYTES);
      aiQuestionCacheBytes += row.bytes;
      row.expiresAt = at + AI_QUESTION_DEDUPE_TTL_MS;
      while (aiQuestionCacheBytes > AI_QUESTION_CACHE_MAX_BYTES) {
        let evicted = false;
        for (const [k, v] of aiQuestionDedupeStore.entries()) {
          if (v.state === 'done' && k !== key) { aiDeleteRow(k); evicted = true; break; }
        }
        if (!evicted) break;
      }
    },
    fail() {
      const row = ownedRow();
      if (row && row.state === 'pending') aiDeleteRow(key);
    }
  };
}

const FULFILLING_STALE_MS = 5 * 60 * 1000;
/**
 * Status pesanan voucher publik satu tafsir untuk portal/polling/
 * admin/seller: fulfilling = pembayaran SUDAH diterima, voucher
 * SEDANG dibuat, belum selesai dan bukan error/lunas. Fulfilling
 * lama (>5 menit) ditandai stale untuk dicek manual admin; TIDAK
 * pernah direset/dibuatkan voucher kedua otomatis karena user
 * MikroTik pertama mungkin sudah terbuat.
 */
function voucherOrderStatusInfo(status, updatedAt, now = Date.now()) {
  // Audit46 #5: legacy lunas/success = paid (uang masuk, voucher
  // belum tentu siap); status keluar kanonis agar polling lama
  // mengenalnya, isFulfilled tetap hanya fulfilled.
  const st = require('./moneyStatus').canonicalPaidStatus46(status);
  const labels = {
    pending: 'Menunggu pembayaran', paid: 'Pembayaran diterima, voucher diproses',
    fulfilling: 'Sedang dibuat', fulfilled: 'Voucher siap',
    expired: 'Kedaluwarsa', cancelled: 'Dibatalkan', canceled: 'Dibatalkan'
  };
  let stale = false;
  if (st === 'fulfilling' && updatedAt) {
    const t = new Date(String(updatedAt).replace(' ', 'T')).getTime();
    stale = Number.isFinite(t) && now - t > FULFILLING_STALE_MS;
  }
  return {
    status: st || 'unknown',
    statusLabel: labels[st] || 'Status belum terbaca',
    isFulfilling: st === 'fulfilling',
    isFulfilled: st === 'fulfilled',
    paymentReceived: ['paid', 'fulfilling', 'fulfilled'].includes(st),
    fulfillingStale: stale,
    message: st === 'fulfilling'
      ? (stale
        ? 'Pembayaran sudah diterima, tetapi voucher sedang dibuat lebih lama dari biasanya dan hasil akhirnya belum pasti. Jangan bayar lagi; hubungi admin bila tetap belum selesai.'
        : 'Pembayaran sudah diterima dan voucher sedang dibuat. Jangan bayar lagi.')
      : st === 'paid'
        ? 'Pembayaran sudah diterima dan voucher sedang diproses. Jangan bayar lagi.'
        : st === 'fulfilled' ? 'Voucher siap dipakai.'
        : st === 'pending' ? 'Menunggu pembayaran.'
        : (labels[st] || 'Status pesanan belum terbaca.')
  };
}

/**
 * Tampilan pesanan voucher online untuk KASIR web (audit putaran
 * 23): ringkasan tersamar allowlist saja. Kode + password voucher
 * (bisa dipakai/dijual ulang), nomor WA pembeli, tautan/referensi
 * pembayaran, komentar voucher, dan total omzet TIDAK pernah
 * dikirim ke kasir — field-nya dibuang, bukan disamarkan sebagian.
 * Admin tetap menerima baris + statistik penuh dari route.
 */
const CASHIER_VOUCHER_ORDER_FIELDS = [
  'id', 'profile_name', 'validity', 'validity_label',
  'duration_mismatch', 'price', 'status', 'status_label',
  'is_fulfilling', 'fulfilling_stale', 'status_message',
  'router_name', 'payment_gateway', 'wa_sent',
  'created_at', 'paid_at', 'fulfilled_at', 'display_at',
  'display_label', 'time_ago'
];
function cashierVoucherOrderRow(row) {
  const out = {};
  for (const k of CASHIER_VOUCHER_ORDER_FIELDS) {
    if (row && row[k] !== undefined) out[k] = row[k];
  }
  return out;
}
function cashierVoucherOrderStats(stats) {
  const s = stats || {};
  return {
    total_orders: s.total_orders || 0,
    fulfilled_count: s.fulfilled_count || 0,
    fulfilling_count: s.fulfilling_count || 0,
    fulfilling_stale_count: s.fulfilling_stale_count || 0,
    pending_count: s.pending_count || 0,
    expired_count: s.expired_count || 0
    // total_revenue sengaja tidak ada: omzet hanya admin.
  };
}

module.exports = {
  CASHIER_CUSTOMER_BALANCE_MAX,
  isAdminRole, isCashierRole, parsePositiveIntMoney,
  validateCustomerBalanceAction, validateSellerTopup,
  validateCashierVoucherRequest, oldestFirstViolation, periodLabel,
  formatMbps, parseMbpsToKbps,
  PRINTABLE_VOUCHER_STATUSES, isPrintableVoucher, filterPrintableVouchers,
  sellerTxDelta, txStatusLabel, sellerTxStatus, sellerTxTypeLabel,
  moneyLabel, sellerSearchSafe,
  qrTopupLabel, attendanceActorAllowed, globalSearchHref,
  validateMonthYear, collectorConfirmText,
  createIdempotencyStore, createDbIdempotencyStore, idempotencyKeyOf,
  PENDING_CLAIM_TTL_MS, UNCERTAIN_RESOLVE_MIN_AGE_MS,
  noEffectError, PAID_INVOICE_STATUSES, isPaidInvoiceStatus,
  invoicePayableGuard, dedupePositiveIds,
  normalizePhoneId, validateBuyerPhoneId, maskPhoneNormalized,
  paginationMeta, parsePageParams,
  timingSafeStringEqual, isHashedPassword, hashPasswordScrypt,
  verifyPasswordStored, SCRYPT_LIMITS, scryptParamsAllowed, scryptMaxmem,
  normalizeWaSendResult, maskIdForLog, redactSensitiveText,
  stripMoneyFromBriefing, claimAiQuestion,
  FULFILLING_STALE_MS, voucherOrderStatusInfo,
  CASHIER_VOUCHER_ORDER_FIELDS, cashierVoucherOrderRow,
  cashierVoucherOrderStats,
};
