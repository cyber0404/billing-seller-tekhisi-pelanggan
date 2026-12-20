'use strict';
/* Definisi tunggal piutang: periode depan = period_year/period_month
   sesudah periode berjalan (WIB dari pemanggil). Tagihan periode depan
   yang sudah ter-generate belum tertagih sekarang, jadi dipisah dari
   piutang periode berjalan & sebelumnya di semua agregat/tampilan.
   Murni agregat baca — tidak mengubah pembayaran/tagihan. */

function periodIndex(year, month) {
  const y = Number(year), m = Number(month);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return null;
  return y * 12 + m;
}

function currentPeriodIndex(now) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  return d.getFullYear() * 12 + (d.getMonth() + 1);
}

function isFuturePeriod(year, month, now) {
  const idx = periodIndex(year, month);
  return idx !== null && idx > currentPeriodIndex(now);
}

/* Fragmen SQL untuk kolom period_year/period_month pada alias tabel
   tertentu (mis. '' atau 'i.'). Parameter posisi: indeks periode berjalan. */
function futurePeriodSql(alias) {
  const a = alias || '';
  return `((${a}period_year * 12 + ${a}period_month) > ?)`;
}
function duePeriodSql(alias) {
  const a = alias || '';
  return `((${a}period_year * 12 + ${a}period_month) <= ?)`;
}

/* Ringkasan piutang terpisah dari tabel invoices (status unpaid saja,
   sama dengan definisi web). db = koneksi better-sqlite3/node:sqlite. */
function getReceivableSplit(db, now) {
  const idx = currentPeriodIndex(now);
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN ${duePeriodSql('')} THEN amount ELSE 0 END),0) AS due_amount,
      SUM(CASE WHEN ${duePeriodSql('')} THEN 1 ELSE 0 END) AS due_count,
      COALESCE(SUM(CASE WHEN ${futurePeriodSql('')} THEN amount ELSE 0 END),0) AS future_amount,
      SUM(CASE WHEN ${futurePeriodSql('')} THEN 1 ELSE 0 END) AS future_count,
      COALESCE(SUM(amount),0) AS all_amount,
      COUNT(*) AS all_count
    FROM invoices WHERE status='unpaid'`).get(idx, idx, idx, idx) || {};
  return {
    dueAmount: Number(row.due_amount || 0),
    dueCount: Number(row.due_count || 0),
    futureAmount: Number(row.future_amount || 0),
    futureCount: Number(row.future_count || 0),
    allAmount: Number(row.all_amount || 0),
    allCount: Number(row.all_count || 0),
  };
}

module.exports = {
  periodIndex, currentPeriodIndex, isFuturePeriod,
  futurePeriodSql, duePeriodSql, getReceivableSplit,
};
