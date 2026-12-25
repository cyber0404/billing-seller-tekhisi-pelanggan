/* Audit42 #15: token uang legacy beda huruf/spasi tetap terhitung sekali. */
'use strict';
/**
 * Satu filter + total Riwayat Saldo Seller.
 * Voucher, isi saldo/topup, tagihan, dan penyesuaian/lainnya
 * DIPISAH: ISI SALDO (amount_buy=amount_sell=nominal topup) tidak
 * boleh ikut Total Potong Saldo/Harga Jual voucher.
 */
function agentTransactionFilter({ agentId = null,
  dateFrom = null, dateTo = null, q = '', type = null,
  routerId = null } = {}) {
  const aId = agentId !== null && agentId !== undefined && String(agentId).trim() !== '' ? Number(agentId) : null;
  const from = dateFrom ? String(dateFrom) : null;
  const to = dateTo ? String(dateTo) : null;
  const needle = String(q || '').trim()
    ? '%' + String(q).trim().replace(/[%_\\]/g, '\\$&') + '%' : null;
  const txType = type ? String(type).trim().toLowerCase() : null; // Audit43 #5
  const rId = routerId !== null && routerId !== undefined && String(routerId).trim() !== '' ? Number(routerId) : null;
  // Cari Kode ikut mencari kode voucher dan comment generate
  // sintetis Report Penjualan (vc-<seller>-dd.mm.yy), agar
  // Buat Sendiri dan baris riwayat sama saat dicari.
  // Router hanya membatasi voucher_sale (lingkup report omzet);
  // isi saldo/tagihan/penyesuaian tidak punya router.
  const where = `
      WHERE (? IS NULL OR t.agent_id = ?)
        AND (? IS NULL OR t.created_at >= ?)
        AND (? IS NULL OR t.created_at < ?)
        AND (? IS NULL OR LOWER(TRIM(COALESCE(t.type,''))) = ?)
        AND (? IS NULL OR LOWER(TRIM(COALESCE(t.type,''))) <> 'voucher_sale' OR t.router_id = ?)
        AND (? IS NULL OR a.name LIKE ? ESCAPE '\\'
          OR a.username LIKE ? ESCAPE '\\'
          OR t.voucher_code LIKE ? ESCAPE '\\'
          OR t.profile_name LIKE ? ESCAPE '\\'
          OR t.note LIKE ? ESCAPE '\\'
          OR t.type LIKE ? ESCAPE '\\'
          OR ('vc-' || REPLACE(COALESCE(a.name, a.username, ''), ' ', '_')
              || '-' || substr(t.created_at, 9, 2) || '.'
              || substr(t.created_at, 6, 2) || '.'
              || substr(t.created_at, 3, 2)) LIKE ? ESCAPE '\\')`;
  const params = [aId, aId, from, from, to, to, txType, txType,
    rId, rId, needle, needle, needle, needle, needle, needle, needle, needle];
  return { where, params };
}

function summarizeAgentTransactions(db, opts = {}) {
  const { where, params } = agentTransactionFilter(opts);
  const row = db.prepare(`
      SELECT COUNT(*) AS count,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale' THEN 1 WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale_reversal' THEN -1 ELSE 0 END),0) AS voucher_count,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale' THEN t.amount_buy WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale_reversal' THEN -t.amount_buy ELSE 0 END),0) AS voucher_buy,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale' THEN t.amount_sell WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale_reversal' THEN -t.amount_sell ELSE 0 END),0) AS voucher_sell,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale' THEN t.fee WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale_reversal' THEN -t.fee ELSE 0 END),0) AS voucher_fee,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='topup' THEN 1 ELSE 0 END),0) AS topup_count,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='topup'
          THEN COALESCE(NULLIF(t.balance_after - t.balance_before, 0), t.amount_buy)
          WHEN LOWER(TRIM(COALESCE(t.type,'')))='topup_reversal' THEN -t.amount_buy ELSE 0 END),0) AS topup_amount,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment' THEN 1 WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment_reversal' THEN -1 ELSE 0 END),0) AS invoice_count,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment' THEN t.amount_buy WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment_reversal' THEN -t.amount_buy ELSE 0 END),0) AS invoice_buy,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment'
          THEN COALESCE(NULLIF(t.amount_invoice, 0), t.amount_sell)
          WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment_reversal' THEN -COALESCE(NULLIF(t.amount_invoice, 0), t.amount_sell) ELSE 0 END),0) AS invoice_amount,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment' THEN t.fee WHEN LOWER(TRIM(COALESCE(t.type,'')))='invoice_payment_reversal' THEN -t.fee ELSE 0 END),0) AS invoice_fee,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,''))) NOT IN ('voucher_sale','voucher_sale_reversal','topup','topup_reversal','invoice_payment','invoice_payment_reversal')
          THEN 1 ELSE 0 END),0) AS other_count,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,''))) NOT IN ('voucher_sale','voucher_sale_reversal','topup','topup_reversal','invoice_payment','invoice_payment_reversal')
          THEN t.balance_after - t.balance_before ELSE 0 END),0) AS other_delta
      FROM agent_transactions t
      LEFT JOIN agents a ON a.id = t.agent_id
      ${where}
    `).get(...params);
  const voucherBuy = Number(row.voucher_buy || 0);
  const voucherSell = Number(row.voucher_sell || 0);
  const voucherFee = Number(row.voucher_fee || 0);
  return {
    count: Number(row.count || 0),
    voucherCount: Number(row.voucher_count || 0),
    voucherBuy, voucherSell, voucherFee,
    // Alias lama = voucher saja, bukan semua jenis transaksi.
    totalBuy: voucherBuy, totalSell: voucherSell, totalFee: voucherFee,
    topupCount: Number(row.topup_count || 0),
    topupAmount: Number(row.topup_amount || 0),
    invoiceCount: Number(row.invoice_count || 0),
    invoiceBuy: Number(row.invoice_buy || 0),
    invoiceAmount: Number(row.invoice_amount || 0),
    invoiceFee: Number(row.invoice_fee || 0),
    otherCount: Number(row.other_count || 0),
    otherDelta: Number(row.other_delta || 0)
  };
}

/**
 * Rekonsiliasi saldo seller satu sumber semua halaman:
 * saldo tercatat (agents.balance, yang dipakai transaksi berikut)
 * vs saldo ledger terakhir (balance_after transaksi terakhir)
 * vs jumlah delta ledger. Selisih ditampilkan jujur per seller;
 * fungsi ini hanya membaca, tidak mengubah saldo/pembayaran.
 * chainBreaks = transaksi yang balance_before-nya tidak sama
 * balance_after transaksi sebelumnya (jejak saldo putus).
 */
function sellerBalanceReconciliation(db, agentId = null) {
  const aId = agentId !== null && agentId !== undefined
    && String(agentId).trim() !== '' ? Number(agentId) : null;
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT a.id AS agent_id, a.name, a.username, a.balance,
        COUNT(t.id) AS tx_count,
        COALESCE(SUM(t.balance_after - t.balance_before), 0) AS ledger_delta,
        (SELECT t2.balance_after FROM agent_transactions t2
          WHERE t2.agent_id = a.id ORDER BY t2.id DESC LIMIT 1)
          AS ledger_balance,
        (SELECT t2.id FROM agent_transactions t2
          WHERE t2.agent_id = a.id ORDER BY t2.id DESC LIMIT 1)
          AS last_tx_id,
        (SELECT t2.created_at FROM agent_transactions t2
          WHERE t2.agent_id = a.id ORDER BY t2.id DESC LIMIT 1)
          AS last_tx_at,
        COALESCE(SUM(CASE WHEN t.prev_after IS NOT NULL
            AND t.balance_before <> t.prev_after THEN 1 ELSE 0 END), 0)
          AS chain_breaks
      FROM agents a
      LEFT JOIN (
        SELECT id, agent_id, balance_before, balance_after,
          LAG(balance_after) OVER (
            PARTITION BY agent_id ORDER BY id) AS prev_after
        FROM agent_transactions
      ) t ON t.agent_id = a.id
      WHERE (? IS NULL OR a.id = ?)
      GROUP BY a.id, a.name, a.username, a.balance
      ORDER BY a.name ASC, a.id ASC`).all(aId, aId) || [];
  } catch (_) {
    rows = [];
  }
  const sellers = rows.map(r => {
    const balance = r.balance === null || r.balance === undefined
      ? null : Number(r.balance);
    const ledgerBalance = r.ledger_balance === null
      || r.ledger_balance === undefined ? null : Number(r.ledger_balance);
    const difference = balance !== null && ledgerBalance !== null
      ? balance - ledgerBalance : null;
    return {
      agentId: Number(r.agent_id),
      name: r.name || r.username || 'Seller tidak tercatat',
      username: r.username || null,
      balance, ledgerBalance,
      ledgerDelta: Number(r.ledger_delta || 0),
      difference,
      txCount: Number(r.tx_count || 0),
      lastTxId: r.last_tx_id === null || r.last_tx_id === undefined
        ? null : Number(r.last_tx_id),
      lastTxAt: r.last_tx_at || null,
      chainBreaks: Number(r.chain_breaks || 0),
      status: ledgerBalance === null
        ? (balance === 0 ? 'tanpa-riwayat-saldo-nol' : 'tanpa-riwayat')
        : difference === 0 ? 'cocok' : 'selisih'
    };
  });
  const mismatched = sellers.filter(x => x.status === 'selisih'
    || x.status === 'tanpa-riwayat');
  return {
    sellers,
    seller: aId ? (sellers[0] || null) : null,
    totalBalance: sellers.reduce((a, x) => a + (x.balance || 0), 0),
    totalLedgerBalance: sellers.reduce(
      (a, x) => a + (x.ledgerBalance || 0), 0),
    mismatchedCount: mismatched.length,
    mismatched,
    difference: sellers.reduce(
      (a, x) => a + (x.difference || 0), 0),
    absoluteDifference: mismatched.reduce(
      (a, x) => a + Math.abs(x.difference !== null
        ? x.difference : (x.balance || 0)), 0)
  };
}

module.exports = { agentTransactionFilter, summarizeAgentTransactions,
  sellerBalanceReconciliation };
