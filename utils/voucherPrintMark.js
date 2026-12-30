'use strict';
/**
 * Penanda sudah-dicetak voucher batch (mulai sekarang).
 *
 * Kolom aditif di vouchers: printed_at (kapan terakhir
 * dikeluarkan untuk cetak/CSV) + print_count (berapa kali).
 * Voucher lama tanpa penanda (NULL/0) TIDAK dianggap belum
 * pernah dicetak dan tidak diblokir: cetak/CSV pertama sesudah
 * penanda ini ada berjalan seperti biasa lalu menandainya;
 * cetak/CSV berikutnya atas voucher berpenanda wajib
 * konfirmasi eksplisit (confirm_reprint) atau pilihan
 * hanya-yang-belum-ditandai (only_unprinted).
 *
 * Migrasi aman: hanya ADD COLUMN nullable/default 0, tanpa
 * mengubah baris lama; kode lama mengabaikan kolom ini, jadi
 * rollback update tidak merusak data. Bila kolom tidak bisa
 * ditambahkan (mis. DB hanya-baca), pemanggil melanjutkan
 * cetak/CSV dengan peringatan jujur, bukan mengunci admin
 * dari stoknya sendiri — tetapi penanda tidak diklaim ada.
 *
 * Penandaan dilakukan tepat sebelum keluaran dikirim, hanya
 * untuk voucher yang benar-benar ikut keluaran, dengan satu
 * UPDATE atomik: dua permintaan bersamaan tidak sama-sama
 * mengklaim voucher belum-ditandai yang sama.
 */

const ensuredDbs = new WeakSet();

function voucherPrintColumns(db) {
  const rows = db.prepare('PRAGMA table_info(vouchers)').all();
  const names = new Set(rows.map(r => String(r.name || '')));
  return { printedAt: names.has('printed_at'),
    printCount: names.has('print_count') };
}

/** Pastikan kolom penanda ada. @returns {{ok:boolean,error?:string}} */
function ensureVoucherPrintMarkColumns(db) {
  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, error: 'database tidak terbaca' };
  }
  if (ensuredDbs.has(db)) return { ok: true };
  try {
    const cols = voucherPrintColumns(db);
    if (!cols.printedAt) {
      db.exec('ALTER TABLE vouchers ADD COLUMN printed_at DATETIME');
    }
    if (!cols.printCount) {
      db.exec('ALTER TABLE vouchers ADD COLUMN print_count INTEGER NOT NULL DEFAULT 0');
    }
    const after = voucherPrintColumns(db);
    if (!after.printedAt || !after.printCount) {
      return { ok: false, error: 'kolom penanda cetak belum terbentuk' };
    }
    ensuredDbs.add(db);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function isPrintMarked(voucher) {
  if (!voucher) return false;
  if (String(voucher.printed_at || '').trim()) return true;
  return Number(voucher.print_count) > 0;
}

/**
 * Rencana keluaran cetak/CSV dari voucher yang sudah lolos
 * saringan siap (filterPrintableVouchers).
 * @returns {{blocked:boolean, reason:string|null, selected:Array,
 *   markedCount:number, unmarkedCount:number, marked:Array,
 *   unmarked:Array}}
 *   blocked hanya untuk cetak ulang berpenanda tanpa konfirmasi;
 *   only_unprinted memilih subset belum-ditandai (bisa kosong,
 *   pemanggil menolak jujur), confirm_reprint memilih semua.
 */
function planVoucherPrint(printable, { confirmReprint = false,
  onlyUnprinted = false } = {}) {
  const list = Array.isArray(printable) ? printable : [];
  const marked = list.filter(isPrintMarked);
  const unmarked = list.filter(v => !isPrintMarked(v));
  const base = { marked, unmarked,
    markedCount: marked.length, unmarkedCount: unmarked.length };
  if (onlyUnprinted) {
    return { ...base, blocked: false, reason: null, selected: unmarked };
  }
  if (marked.length > 0 && !confirmReprint) {
    return { ...base, blocked: true,
      reason: 'reprint_confirm_required', selected: [] };
  }
  return { ...base, blocked: false, reason: null, selected: list };
}

let stampCounter = 0;

/** Cap waktu lokal Asia/Jakarta 'YYYY-MM-DD HH:MM:SS.mmm' +
 *  penanda urut proses, agar dua klaim pada milidetik yang sama
 *  tidak berbagi cap yang sama (rollback klaim kalah hanya boleh
 *  menyentuh baris klaimnya sendiri). */
function jakartaStamp(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  stampCounter = (stampCounter + 1) % 1000000;
  const seq = String(stampCounter).padStart(6, '0');
  return `${parts.year}-${parts.month}-${parts.day} `
    + `${parts.hour}:${parts.minute}:${parts.second}.${ms}${seq}`;
}

/**
 * Tandai voucher keluaran dalam satu UPDATE atomik.
 * allowMarked=false (cetak pertama / hanya-belum-ditandai):
 * hanya baris yang saat ini belum berpenanda yang diklaim;
 * bila hasilnya kurang dari yang diminta, permintaan lain
 * mendahului — klaim sebagian dibatalkan kembali agar tidak
 * ada voucher berpenanda yang sebenarnya belum dikeluarkan
 * oleh permintaan ini, dan pemanggil meminta konfirmasi.
 * allowMarked=true (cetak ulang terkonfirmasi): semua baris
 * keluaran ditandai ulang, print_count naik.
 *
 * @returns {{ok:boolean, marked:number, expected:number,
 *   stamp:string|null, conflict?:boolean, error?:string}}
 */
function claimVoucherPrintMarks(db, batchId, voucherIds,
  { allowMarked = false, stamp = null } = {}) {
  const ids = [...new Set((Array.isArray(voucherIds) ? voucherIds : [])
    .map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (!ids.length) return { ok: true, marked: 0, expected: 0, stamp: null };
  const ensured = ensureVoucherPrintMarkColumns(db);
  if (!ensured.ok) {
    return { ok: false, marked: 0, expected: ids.length,
      stamp: null, error: ensured.error };
  }
  const at = stamp || jakartaStamp();
  const placeholders = ids.map(() => '?').join(',');
  try {
    // Baris yang sebelum klaim ini belum berpenanda: hanya baris
    // ini yang boleh dibatalkan bila klaim kalah bersamaan.
    let preUnmarked = ids;
    if (!allowMarked) {
      preUnmarked = db.prepare(
        `SELECT id FROM vouchers
         WHERE batch_id = ? AND id IN (${placeholders})
           AND printed_at IS NULL AND COALESCE(print_count, 0) = 0`
      ).all(Number(batchId), ...ids).map(r => Number(r.id));
    }
    const guard = allowMarked
      ? ''
      : ` AND printed_at IS NULL AND COALESCE(print_count, 0) = 0`;
    const info = db.prepare(
      `UPDATE vouchers
         SET printed_at = ?, print_count = COALESCE(print_count, 0) + 1
       WHERE batch_id = ? AND id IN (${placeholders})${guard}`
    ).run(at, Number(batchId), ...ids);
    const marked = Number(info && info.changes) || 0;
    if (!allowMarked && marked !== ids.length) {
      // Batalkan klaim sebagian permintaan ini saja (cap waktu
      // + print_count=1 membedakannya dari penanda lama).
      try {
        if (preUnmarked.length) {
          const ph = preUnmarked.map(() => '?').join(',');
          db.prepare(
            `UPDATE vouchers SET printed_at = NULL, print_count = 0
             WHERE batch_id = ? AND id IN (${ph})
               AND printed_at = ? AND print_count = 1`
          ).run(Number(batchId), ...preUnmarked, at);
        }
      } catch (_) {}
      return { ok: false, marked: 0, expected: ids.length,
        stamp: at, conflict: true,
        error: 'sebagian voucher baru saja ditandai permintaan lain' };
    }
    return { ok: marked === ids.length, marked,
      expected: ids.length, stamp: at,
      ...(marked === ids.length ? {} : { conflict: true,
        error: 'sebagian voucher berubah saat ditandai' }) };
  } catch (e) {
    return { ok: false, marked: 0, expected: ids.length,
      stamp: at, error: String((e && e.message) || e) };
  }
}

module.exports = {
  ensureVoucherPrintMarkColumns, voucherPrintColumns,
  isPrintMarked, planVoucherPrint, claimVoucherPrintMarks,
  jakartaStamp,
};
