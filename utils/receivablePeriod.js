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
   sama dengan definisi web). db = koneksi better-sqlite3/node:sqlite.
   Pelanggan unik dihitung PER KELOMPOK yang ditampilkan (periode
   ini / tertagih s.d. periode ini / periode depan / semua): label
   "155 pelanggan" dari kelompok semua tidak boleh ditempel ke
   nominal/jumlah kelompok tertagih saja. */
function getReceivableSplit(db, now) {
  const idx = currentPeriodIndex(now);
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN (period_year*12+period_month) = ? THEN amount ELSE 0 END),0) AS period_amount,
      SUM(CASE WHEN (period_year*12+period_month) = ? THEN 1 ELSE 0 END) AS period_count,
      COUNT(DISTINCT CASE WHEN (period_year*12+period_month) = ? THEN customer_id END) AS period_customers,
      COALESCE(SUM(CASE WHEN ${duePeriodSql('')} THEN amount ELSE 0 END),0) AS due_amount,
      SUM(CASE WHEN ${duePeriodSql('')} THEN 1 ELSE 0 END) AS due_count,
      COUNT(DISTINCT CASE WHEN ${duePeriodSql('')} THEN customer_id END) AS due_customers,
      COALESCE(SUM(CASE WHEN ${futurePeriodSql('')} THEN amount ELSE 0 END),0) AS future_amount,
      SUM(CASE WHEN ${futurePeriodSql('')} THEN 1 ELSE 0 END) AS future_count,
      COUNT(DISTINCT CASE WHEN ${futurePeriodSql('')} THEN customer_id END) AS future_customers,
      COALESCE(SUM(amount),0) AS all_amount,
      COUNT(*) AS all_count,
      COUNT(DISTINCT customer_id) AS all_customers
    FROM invoices WHERE LOWER(TRIM(COALESCE(status,'')))='unpaid'`)
    .get(idx, idx, idx, idx, idx, idx, idx, idx, idx) || {};
  return {
    periodAmount: Number(row.period_amount || 0),
    periodCount: Number(row.period_count || 0),
    periodCustomers: Number(row.period_customers || 0),
    dueAmount: Number(row.due_amount || 0),
    dueCount: Number(row.due_count || 0),
    dueCustomers: Number(row.due_customers || 0),
    futureAmount: Number(row.future_amount || 0),
    futureCount: Number(row.future_count || 0),
    futureCustomers: Number(row.future_customers || 0),
    allAmount: Number(row.all_amount || 0),
    allCount: Number(row.all_count || 0),
    allCustomers: Number(row.all_customers || 0),
  };
}

module.exports = {
  periodIndex, currentPeriodIndex, isFuturePeriod,
  futurePeriodSql, duePeriodSql, getReceivableSplit,
};
