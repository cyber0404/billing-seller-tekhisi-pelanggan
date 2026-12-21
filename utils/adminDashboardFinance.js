'use strict';

/**
 * Omzet dashboard Admin.
 * PPPoE = invoice pelanggan lunas.
 * Voucher = penjualan seller/agent (amount_sell) + pesanan voucher publik
 * yang sudah dibayar/terpenuhi. Topup saldo seller TIDAK dihitung lagi,
 * karena topup hanya deposit untuk membayar penjualan voucher/invoice;
 * menghitung topup + penjualan akan menggandakan uang yang sama.
 */
function one(db, sql) {
  try { return db.prepare(sql).get() || {}; } catch (_) { return {}; }
}
function bucket(row, prefix) {
  return {
    amount: Number(row[`${prefix}_amount`] || 0),
    count: Number(row[`${prefix}_count`] || 0)
  };
}
function getAdminDashboardFinance(db) {
  const pppoe = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(paid_at)=date('now','localtime') THEN amount ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(paid_at)=date('now','localtime') THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',paid_at)=strftime('%Y-%m','now','localtime') THEN amount ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',paid_at)=strftime('%Y-%m','now','localtime') THEN 1 ELSE 0 END),0) AS month_count
    FROM invoices
    WHERE status IN ('paid','lunas') AND paid_at IS NOT NULL`);
  const agentVoucher = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','localtime') THEN amount_sell ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date('now','localtime') THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','localtime') THEN amount_sell ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m','now','localtime') THEN 1 ELSE 0 END),0) AS month_count
    FROM agent_transactions WHERE type='voucher_sale'`);
  const publicVoucher = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','localtime') THEN price ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date('now','localtime') THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m','now','localtime') THEN price ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m','now','localtime') THEN 1 ELSE 0 END),0) AS month_count
    FROM public_voucher_orders WHERE status IN ('paid','fulfilled')`);
  const combine = (a, b) => ({ amount: a.amount + b.amount, count: a.count + b.count });
  const pppoeToday = bucket(pppoe, 'today');
  const pppoeMonth = bucket(pppoe, 'month');
  const voucherToday = combine(bucket(agentVoucher, 'today'), bucket(publicVoucher, 'today'));
  const voucherMonth = combine(bucket(agentVoucher, 'month'), bucket(publicVoucher, 'month'));
  return {
    pppoe: { today: pppoeToday, month: pppoeMonth },
    voucher: { today: voucherToday, month: voucherMonth },
    total: {
      today: combine(pppoeToday, voucherToday),
      month: combine(pppoeMonth, voucherMonth)
    },
    // Kompatibilitas APK lama: omzet lama sekarang total PPPoE+Voucher.
    todayRevenue: pppoeToday.amount + voucherToday.amount,
    todayPaidCount: pppoeToday.count + voucherToday.count,
    thisMonth: pppoeMonth.amount + voucherMonth.amount
  };
}

/**
 * Laporan bulanan dengan definisi yang SAMA dengan dashboard:
 * PPPoE = invoice lunas menurut paid_at pada bulan terpilih,
 * Voucher = penjualan seller + pesanan voucher publik terbayar pada
 * bulan terpilih, Total = PPPoE + Voucher (topup seller tidak dihitung).
 * Endpoint laporan lama memakai period_month invoice PPPoE saja,
 * sehingga angkanya beda dari dashboard; pakai fungsi ini di sana.
 */
function getMonthlyFinance(db, month, year) {
  const m = Math.min(12, Math.max(1, Number(month) || (new Date().getMonth() + 1)));
  const y = Number(year) || new Date().getFullYear();
  const ym = `${y}-${String(m).padStart(2, '0')}`;
  const q = (sql) => {
    try { return db.prepare(sql).get(ym) || {}; } catch (_) { return {}; }
  };
  const pppoe = q(`
    SELECT COALESCE(SUM(amount),0) AS amount, COUNT(*) AS count
    FROM invoices
    WHERE status IN ('paid','lunas') AND paid_at IS NOT NULL
      AND strftime('%Y-%m', paid_at) = ?`);
  const agentVoucher = q(`
    SELECT COALESCE(SUM(amount_sell),0) AS amount, COUNT(*) AS count
    FROM agent_transactions
    WHERE type='voucher_sale' AND strftime('%Y-%m', created_at) = ?`);
  const publicVoucher = q(`
    SELECT COALESCE(SUM(price),0) AS amount, COUNT(*) AS count
    FROM public_voucher_orders
    WHERE status IN ('paid','fulfilled')
      AND strftime('%Y-%m', COALESCE(paid_at, fulfilled_at, created_at)) = ?`);
  const pppoeIncome = Number(pppoe.amount || 0);
  const voucherIncome = Number(agentVoucher.amount || 0) + Number(publicVoucher.amount || 0);
  return {
    month: m,
    year: y,
    pppoeIncome,
    pppoeCount: Number(pppoe.count || 0),
    voucherIncome,
    voucherCount: Number(agentVoucher.count || 0) + Number(publicVoucher.count || 0),
    income: pppoeIncome + voucherIncome
  };
}

module.exports = { getAdminDashboardFinance, getMonthlyFinance };
