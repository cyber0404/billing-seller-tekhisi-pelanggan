'use strict';
/* Audit42 #15: type/kind/entity/gateway legacy beda huruf/spasi dinormalisasi di SQL. */

/**
 * Keuangan dashboard Admin — DUA definisi yang TIDAK boleh dicampur
 * tanpa label (akar beda angka web vs APK v147):
 *
 * 1) periodBill ("Tagihan bulan ini lunas"): invoice PPPoE yang
 *    period_month/period_year-nya = bulan berjalan dan statusnya
 *    lunas, kapan pun tanggal bayarnya (paid_at bisa bulan lalu /
 *    bulan ini). Ini angka web Dashboard (mis. Des 28,15jt 149/156).
 *    Ditambah voucher penjualan bulan berjalan sebagai komponen
 *    terpisah berlabel, totalnya = periodBill.total.
 * 2) received ("Diterima bulan ini / hari ini"): uang yang benar-
 *    benar masuk menurut paid_at invoice PPPoE + tanggal penjualan
 *    voucher seller/publik pada bulan/hari berjalan, periode
 *    tagihannya bisa bulan lain. Ini angka lama APK (20,359jt).
 *
 * Voucher = penjualan seller/agent (amount_sell) + pesanan voucher
 * publik yang sudah dibayar/terpenuhi. Topup saldo seller TIDAK
 * dihitung lagi, karena topup hanya deposit untuk membayar
 * penjualan voucher/invoice; menghitung topup + penjualan akan
 * menggandakan uang yang sama.
 * Semua query di sini hanya membaca/menghitung; pembayaran tidak diubah.
 */
function one(db, sql, params) {
  try { return db.prepare(sql).get(...(params || [])) || {}; } catch (_) { return {}; }
}
function bucket(row, prefix) {
  return {
    amount: Number(row[`${prefix}_amount`] || 0),
    count: Number(row[`${prefix}_count`] || 0)
  };
}
function all(db, sql, params) {
  try { return db.prepare(sql).all(...(params || [])) || []; } catch (_) { return []; }
}
const MONTH_NAMES = ['', 'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/* Ringkasan tagihan satu periode (period_month/period_year) +
   piutang belum bayar terpisah periode ini / tertagih s.d. periode
   ini (due, termasuk tunggakan lama) / periode depan (future,
   belum tertagih). Pelanggan = COUNT(DISTINCT customer_id) sesuai
   kelompok tagihan yang ditampilkan, bukan total semua kelompok. */
function periodAndUnpaid(db, month, year) {
  const idx = year * 12 + month;
  const period = one(db, `
    SELECT
      COALESCE(SUM(amount),0) AS total_amount, COUNT(*) AS total_count,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN amount ELSE 0 END),0) AS paid_amount,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN 1 ELSE 0 END) AS paid_count,
      COUNT(DISTINCT CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') THEN customer_id END) AS paid_customers,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN amount ELSE 0 END),0) AS unpaid_amount,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN 1 ELSE 0 END) AS unpaid_count,
      COUNT(DISTINCT CASE WHEN LOWER(TRIM(COALESCE(status,'')))='unpaid' THEN customer_id END) AS unpaid_customers,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END),0) AS other_amount,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) AS other_count
    FROM invoices WHERE period_month = ? AND period_year = ?`, [month, year]);
  const unpaid = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN (period_year*12+period_month) = ? THEN amount ELSE 0 END),0) AS period_amount,
      SUM(CASE WHEN (period_year*12+period_month) = ? THEN 1 ELSE 0 END) AS period_count,
      COUNT(DISTINCT CASE WHEN (period_year*12+period_month) = ? THEN customer_id END) AS period_customers,
      COALESCE(SUM(CASE WHEN (period_year*12+period_month) <= ? THEN amount ELSE 0 END),0) AS due_amount,
      SUM(CASE WHEN (period_year*12+period_month) <= ? THEN 1 ELSE 0 END) AS due_count,
      COUNT(DISTINCT CASE WHEN (period_year*12+period_month) <= ? THEN customer_id END) AS due_customers,
      COALESCE(SUM(CASE WHEN (period_year*12+period_month) > ? THEN amount ELSE 0 END),0) AS future_amount,
      SUM(CASE WHEN (period_year*12+period_month) > ? THEN 1 ELSE 0 END) AS future_count,
      COUNT(DISTINCT CASE WHEN (period_year*12+period_month) > ? THEN customer_id END) AS future_customers,
      COALESCE(SUM(amount),0) AS all_amount, COUNT(*) AS all_count,
      COUNT(DISTINCT customer_id) AS all_customers
    FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) = 'unpaid'`,
  [idx, idx, idx, idx, idx, idx, idx, idx, idx]);
  const grp = (row, prefix) => ({
    amount: Number(row[`${prefix}_amount`] || 0),
    count: Number(row[`${prefix}_count`] || 0),
    customers: Number(row[`${prefix}_customers`] || 0)
  });
  return {
    period: {
      month, year,
      label: `${MONTH_NAMES[month] || month} ${year}`,
      total: { amount: Number(period.total_amount || 0), count: Number(period.total_count || 0) },
      paid: grp(period, 'paid'),
      unpaid: grp(period, 'unpaid'),
      other: { amount: Number(period.other_amount || 0), count: Number(period.other_count || 0) }
    },
    unpaid: {
      period: grp(unpaid, 'period'),
      due: grp(unpaid, 'due'),
      future: grp(unpaid, 'future'),
      all: grp(unpaid, 'all')
    }
  };
}

function getAdminDashboardFinance(db, voucherOmzet) {
  const nowRow = one(db, `SELECT CAST(strftime('%m',(NOW_LOCAL())) AS INTEGER) AS m,
    CAST(strftime('%Y',(NOW_LOCAL())) AS INTEGER) AS y`);
  const month = Number(nowRow.m) || (new Date().getMonth() + 1);
  const year = Number(nowRow.y) || new Date().getFullYear();
  // Diterima (paid_at / tanggal penjualan voucher).
  const pppoe = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(paid_at)=date((NOW_LOCAL())) THEN amount ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(paid_at)=date((NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',paid_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN amount ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',paid_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS month_count
    FROM invoices
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') AND paid_at IS NOT NULL`);
  // Audit33 S7: omzet voucher dikurangi voucher_sale_reversal
  // pada periode reversal-nya (hari/bulan), jumlah ikut berkurang.
  const agentVoucher = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date((NOW_LOCAL()))
        THEN CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date((NOW_LOCAL()))
        THEN CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL()))
        THEN CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL()))
        THEN CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END ELSE 0 END),0) AS month_count
    FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,''))) IN ('voucher_sale','voucher_sale_reversal')`);
  const voucherReversal = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date((NOW_LOCAL())) THEN amount_sell ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date((NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN amount_sell ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS month_count
    FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal'`);
  const publicVoucher = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date((NOW_LOCAL())) THEN price ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(COALESCE(paid_at,fulfilled_at,created_at))=date((NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m',(NOW_LOCAL())) THEN price ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',COALESCE(paid_at,fulfilled_at,created_at))=strftime('%Y-%m',(NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS month_count
    FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') /* Audit46 #5 */`);
  // Audit34 T10: refund voucher publik kurangi periode reversal.
  // Audit40 #1: pengurang omzet dibatasi harga DASAR order.
  // Refund penuh QRIS = harga + kode unik; kode unik bukan
  // omzet penjualan, menguranginya membuat omzet kurang sebesar
  // kode unik (penjualan hanya menghitung harga dasar).
  const publicRefund = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(created_at)=date((NOW_LOCAL())) THEN amount ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(created_at)=date((NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN amount ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS month_count
    FROM (SELECT r.entity_id,
        MIN(r.amount, COALESCE(o.price, r.amount)) AS amount,
        r.created_at AS created_at
      FROM (SELECT entity_id, MAX(amount) AS amount, MIN(created_at) AS created_at
        FROM money_reversals
        WHERE LOWER(TRIM(COALESCE(kind,'')))='gateway_refund' AND LOWER(TRIM(COALESCE(entity_type,'')))='voucher_order'
          AND LOWER(TRIM(COALESCE(status,'')))='done'
        GROUP BY entity_id) r
      LEFT JOIN public_voucher_orders o
        ON o.id = CAST(r.entity_id AS INTEGER))`);
  const combine = (a, b) => ({ amount: a.amount + b.amount, count: a.count + b.count });
  const pppoeToday = bucket(pppoe, 'today');
  const pppoeMonth = bucket(pppoe, 'month');
  const netPublic = (k) => ({ amount: bucket(publicVoucher, k).amount - bucket(publicRefund, k).amount,
    count: bucket(publicVoucher, k).count - bucket(publicRefund, k).count });
  const recordedToday = combine(bucket(agentVoucher, 'today'), netPublic('today'));
  const recordedMonth = combine(bucket(agentVoucher, 'month'), netPublic('month'));
  // Bila layanan sumber voucher tersedia, total voucher = penjualan
  // tercatat + aktivasi Mikhmon belum tercatat (tanpa dobel kode).
  const voucherToday = voucherOmzet && voucherOmzet.today
    ? { amount: Number(voucherOmzet.today.amount || 0) - Number(voucherReversal.today_amount || 0) - bucket(publicRefund,'today').amount,
        count: Number(voucherOmzet.today.count || 0) - Number(voucherReversal.today_count || 0) - bucket(publicRefund,'today').count }
    : recordedToday;
  const voucherMonth = voucherOmzet && voucherOmzet.month
    ? { amount: Number(voucherOmzet.month.amount || 0) - Number(voucherReversal.month_amount || 0) - bucket(publicRefund,'month').amount,
        count: Number(voucherOmzet.month.count || 0) - Number(voucherReversal.month_count || 0) - bucket(publicRefund,'month').count }
    : recordedMonth;
  // Audit32: pisahkan kas riil (bukan lunas saldo seller/saldo
  // pelanggan, kasnya masuk saat topup) dari omzet diterima.
  // Definisi omzet Imam TIDAK diubah; ini angka tambahan berlabel.
  const pppoeCashReal = one(db, `
    SELECT
      COALESCE(SUM(CASE WHEN date(paid_at)=date((NOW_LOCAL())) THEN amount ELSE 0 END),0) AS today_amount,
      COALESCE(SUM(CASE WHEN date(paid_at)=date((NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',paid_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN amount ELSE 0 END),0) AS month_amount,
      COALESCE(SUM(CASE WHEN strftime('%Y-%m',paid_at)=strftime('%Y-%m',(NOW_LOCAL())) THEN 1 ELSE 0 END),0) AS month_count
    FROM invoices
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') AND paid_at IS NOT NULL
      AND COALESCE(paid_by_name,'') NOT LIKE 'Agent %'
      AND COALESCE(paid_by_name,'') <> 'Saldo pelanggan'`);
  const received = {
    definition: 'paid_at',
    label: 'Diterima (tanggal bayar/penjualan)',
    cashRealLabel: 'Kas riil PPPoE (tanpa lunas saldo seller/pelanggan)',
    cashRealPppoe: { today: bucket(pppoeCashReal, 'today'), month: bucket(pppoeCashReal, 'month') },
    pppoe: { today: pppoeToday, month: pppoeMonth },
    voucher: { today: voucherToday, month: voucherMonth },
    total: {
      today: combine(pppoeToday, voucherToday),
      month: combine(pppoeMonth, voucherMonth)
    }
  };
  const { period, unpaid } = periodAndUnpaid(db, month, year);
  const periodBill = {
    definition: 'period_month',
    label: `Tagihan ${period.label} lunas + voucher penjualan bulan ini`,
    month, year, periodLabel: period.label,
    pppoe: {
      amount: period.paid.amount, count: period.paid.count,
      customers: period.paid.customers,
      totalAmount: period.total.amount, totalCount: period.total.count,
      unpaidAmount: period.unpaid.amount, unpaidCount: period.unpaid.count,
      unpaidCustomers: period.unpaid.customers
    },
    voucher: { amount: voucherMonth.amount, count: voucherMonth.count },
    total: {
      amount: period.paid.amount + voucherMonth.amount,
      count: period.paid.count + voucherMonth.count
    }
  };
  // Ranking seller bulan berjalan satu sumber dengan Laporan Omzet
  // Voucher: voucherOmzet.bySeller.month sudah menggabungkan
  // penjualan tercatat + aktivasi Mikhmon belum tercatat per seller
  // (anti dobel kode). Bila laporan Mikhmon belum terbaca, ranking
  // hanya penjualan tercatat dan wajib berlabel sebagian, sama
  // seperti laporan seller pada keadaan partial.
  let sellerRankingRows = voucherOmzet && voucherOmzet.bySeller
    && Array.isArray(voucherOmzet.bySeller.month)
    ? voucherOmzet.bySeller.month
    : all(db, `
      SELECT t.agent_id AS agentId, a.name AS name, a.username AS username,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale_reversal' THEN -t.amount_sell ELSE t.amount_sell END),0) AS amount,
        COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(t.type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END),0) AS count
      FROM agent_transactions t
      LEFT JOIN agents a ON a.id = t.agent_id
      WHERE LOWER(TRIM(COALESCE(t.type,''))) IN ('voucher_sale','voucher_sale_reversal')
        AND strftime('%Y-%m',t.created_at)=strftime('%Y-%m',(NOW_LOCAL()))
      GROUP BY t.agent_id, a.name, a.username`);
  // Ranking dari voucherOmzet eksternal: kurangi reversal bulan ini per seller.
  if (voucherOmzet && voucherOmzet.bySeller && Array.isArray(voucherOmzet.bySeller.month)) {
    const revByAgent = all(db, `
      SELECT agent_id AS agentId, COALESCE(SUM(amount_sell),0) AS amount, COUNT(*) AS count
      FROM agent_transactions WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal'
        AND strftime('%Y-%m',created_at)=strftime('%Y-%m',(NOW_LOCAL()))
      GROUP BY agent_id`);
    const revMap = new Map(revByAgent.map(r => [Number(r.agentId), r]));
    // Audit34 T10: SALIN baris cache; mutasi menggerus omzet
    // berulang tiap dashboard dibuka.
    sellerRankingRows = sellerRankingRows.map((r) => {
      const rev = revMap.get(Number(r.agentId || r.agent_id));
      return rev ? { ...r, amount: Number(r.amount || 0) - Number(rev.amount || 0),
        count: Number(r.count || 0) - Number(rev.count || 0) } : { ...r };
    });
  }
  const sellerRankingAll = sellerRankingRows.map(r => ({
    agentId: Number(r.agentId || r.agent_id) || null,
    name: String(r.name || r.username || 'Seller tidak tercatat'),
    amount: Number(r.amount || 0),
    count: Number(r.count || 0)
  }));
  const sellerRankingMonth = {
    partial: !voucherOmzet || !voucherOmzet.reportAvailable || !!voucherOmzet.partial,
    partialLabel: voucherOmzet && voucherOmzet.reportAvailable
      ? (voucherOmzet.partialLabel || null)
      : 'aktivasi Mikhmon belum terbaca',
    // Total SEMUA seller sesudah reversal, sebelum saring/potong
    // 5: alias sellerRankTotal snapshot memakai angka ini, bukan
    // jumlah bySeller mentah pra-reversal.
    totalAmount: sellerRankingAll.reduce((s, r) => s + r.amount, 0),
    totalCount: sellerRankingAll.reduce((s, r) => s + r.count, 0),
    rows: sellerRankingAll.filter(r => r.count > 0 || r.amount > 0)
      .sort((a, b) => b.amount - a.amount || b.count - a.count
        || a.name.localeCompare(b.name))
      .slice(0, 5)
  };
  // Tampilan omzet empat kotak (keputusan Imam 2026-12-22): kiri
  // PPPoE hari ini = uang diterima hari ini (paid_at), bulan ini =
  // tagihan periode berjalan yang lunas (period_month, kapan pun
  // dibayar); Voucher hari/bulan = penjualan; Total 1 Bulan =
  // PPPoE bulan (periode lunas) + Voucher bulan; kotak keempat =
  // ranking seller bulan berjalan. Dengan definisi ini angka bulan
  // PPPoE + Voucher selalu sama dengan Total dan sama kartu Tagihan
  // Bulan Ini Lunas di atasnya.
  const omzet = {
    definition: 'pppoe_today_received_month_period_paid_plus_voucher_sales',
    periodLabel: period.label,
    pppoe: {
      today: pppoeToday,
      month: {
        amount: period.paid.amount, count: period.paid.count,
        totalCount: period.total.count,
        label: `Tagihan ${period.label} lunas`
      }
    },
    // Kartu voucher/total wajib berlabel sebagian saat aktivasi
    // Mikhmon belum terbaca (termasuk race timeout fetch dingin yang
    // menyerahkan voucherOmzet=null): angka tercatat saja tidak boleh
    // tampil seolah omzet voucher lengkap, apalagi Rp0 tanpa label.
    voucher: {
      today: voucherToday, month: voucherMonth,
      partial: !voucherOmzet || !voucherOmzet.reportAvailable || !!voucherOmzet.partial,
      partialLabel: voucherOmzet && voucherOmzet.reportAvailable
        ? (voucherOmzet.partialLabel || null)
        : 'aktivasi Mikhmon belum terbaca'
    },
    totalMonth: {
      amount: period.paid.amount + voucherMonth.amount,
      count: period.paid.count + voucherMonth.count,
      partial: !voucherOmzet || !voucherOmzet.reportAvailable || !!voucherOmzet.partial,
      partialLabel: voucherOmzet && voucherOmzet.reportAvailable
        ? (voucherOmzet.partialLabel || null)
        : 'aktivasi Mikhmon belum terbaca'
    },
    sellerRankingMonth
  };
  return {
    omzet,
    periodBill,
    received,
    unpaid,
    voucherSource: voucherOmzet ? {
      partial: !!voucherOmzet.partial || !voucherOmzet.reportAvailable,
      partialLabel: voucherOmzet.partialLabel
        || (voucherOmzet.reportAvailable ? null : 'aktivasi Mikhmon belum terbaca'),
      reportAvailable: !!voucherOmzet.reportAvailable,
      source: voucherOmzet.source || null,
      today: voucherOmzet.today || null,
      month: voucherOmzet.month || null,
      bySeller: voucherOmzet.bySeller || null,
      bySource: voucherOmzet.bySource || null
    } : {
      partial: true, partialLabel: 'aktivasi Mikhmon belum terbaca',
      reportAvailable: false,
      source: 'Penjualan seller/publik tercatat; aktivasi Mikhmon belum terbaca',
      today: null, month: null
    },
    // Kompatibilitas APK lama: pppoe/voucher/total/thisMonth/
    // todayRevenue = DITERIMA menurut paid_at (bukan periode
    // tagihan). APK baru wajib memakai periodBill/received berlabel.
    pppoe: received.pppoe,
    voucher: received.voucher,
    total: received.total,
    todayRevenue: received.total.today.amount,
    todayPaidCount: received.total.today.count,
    thisMonth: received.total.month.amount
  };
}

/**
 * Laporan bulanan: dua definisi terpisah berlabel, sama dengan
 * dashboard. received = diterima pada bulan terpilih menurut
 * paid_at/tanggal penjualan voucher (income lama). periodBill =
 * tagihan periode bulan terpilih yang lunas + voucher penjualan
 * bulan terpilih. paidCount/unpaidCount periode ada di periodBill.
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
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas') AND paid_at IS NOT NULL
      AND strftime('%Y-%m', paid_at) = ?`);
  const agentVoucher = q(`
    SELECT COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -amount_sell ELSE amount_sell END),0) AS amount,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal' THEN -1 ELSE 1 END),0) AS count
    FROM agent_transactions
    WHERE LOWER(TRIM(COALESCE(type,''))) IN ('voucher_sale','voucher_sale_reversal') AND strftime('%Y-%m', created_at) = ?`);
  // Audit40 #1: sama dashboard/laporan — order refunded tetap
  // di bulan penjualan, refund mengurangi bulan reversal
  // sebesar harga dasar saja (kode unik bukan omzet). Dulu
  // refunded hilang dari bulan penjualan dan bulan refund
  // tidak dikurangi: omzet antarbulan tidak sama permukaan lain.
  const publicVoucherGross = q(`
    SELECT COALESCE(SUM(price),0) AS amount, COUNT(*) AS count
    FROM public_voucher_orders
    WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') /* Audit46 #5 */
      AND strftime('%Y-%m', COALESCE(paid_at, fulfilled_at, created_at)) = ?`);
  const publicRefundMonth = q(`
    SELECT COALESCE(SUM(amount),0) AS amount, COUNT(*) AS count
    FROM (SELECT r.entity_id,
        MIN(r.amount, COALESCE(o.price, r.amount)) AS amount,
        r.created_at AS created_at
      FROM (SELECT entity_id, MAX(amount) AS amount, MIN(created_at) AS created_at
        FROM money_reversals
        WHERE LOWER(TRIM(COALESCE(kind,'')))='gateway_refund' AND LOWER(TRIM(COALESCE(entity_type,'')))='voucher_order'
          AND LOWER(TRIM(COALESCE(status,'')))='done'
        GROUP BY entity_id) r
      LEFT JOIN public_voucher_orders o
        ON o.id = CAST(r.entity_id AS INTEGER))
    WHERE strftime('%Y-%m', created_at) = ?`);
  const publicVoucher = {
    amount: Number(publicVoucherGross.amount || 0) - Number(publicRefundMonth.amount || 0),
    count: Number(publicVoucherGross.count || 0) - Number(publicRefundMonth.count || 0)
  };
  const pppoeIncome = Number(pppoe.amount || 0);
  const voucherIncome = Number(agentVoucher.amount || 0) + Number(publicVoucher.amount || 0);
  const voucherCount = Number(agentVoucher.count || 0) + Number(publicVoucher.count || 0);
  const { period, unpaid } = periodAndUnpaid(db, m, y);
  return {
    month: m,
    year: y,
    // Diterima bulan terpilih (paid_at) — definisi income lama.
    pppoeIncome,
    pppoeCount: Number(pppoe.count || 0),
    voucherIncome,
    voucherCount,
    income: pppoeIncome + voucherIncome,
    received: {
      definition: 'paid_at',
      pppoe: { amount: pppoeIncome, count: Number(pppoe.count || 0) },
      voucher: { amount: voucherIncome, count: voucherCount },
      total: { amount: pppoeIncome + voucherIncome, count: Number(pppoe.count || 0) + voucherCount }
    },
    // Tagihan periode bulan terpilih lunas + voucher penjualan bulan itu.
    periodBill: {
      definition: 'period_month',
      month: m, year: y, periodLabel: period.label,
      pppoe: {
        amount: period.paid.amount, count: period.paid.count,
        customers: period.paid.customers,
        totalAmount: period.total.amount, totalCount: period.total.count,
        unpaidAmount: period.unpaid.amount, unpaidCount: period.unpaid.count,
        unpaidCustomers: period.unpaid.customers
      },
      voucher: { amount: voucherIncome, count: voucherCount },
      total: { amount: period.paid.amount + voucherIncome, count: period.paid.count + voucherCount }
    },
    unpaid
  };
}

/**
 * Terapkan omzet voucher hasil rekonsiliasi (sumber bersama +
 * reconcileVoucherReportMonth, sama dengan Laporan web) ke laporan
 * bulanan APK. Tanpa ini Laporan APK bulan berjalan hanya memakai
 * penjualan tercatat DB, sedangkan web/Dashboard menambahkan
 * aktivasi Mikhmon belum tercatat -> angka voucher beda antar
 * permukaan. Semua turunan (income/received/periodBill) dihitung
 * ulang dari komponen yang sama; partialLabel ikut dibawa agar
 * angka sebagian tidak tampil seolah lengkap.
 */
function applyVoucherOmzetToMonthlyFinance(finance, reconciled) {
  if (!finance || !reconciled) return finance;
  const voucher = {
    amount: Number(reconciled.amount || 0),
    count: Number(reconciled.count || 0),
    partial: !!reconciled.partial,
    partialLabel: reconciled.partialLabel || null,
    source: reconciled.source || null,
    recorded: reconciled.recorded || null,
    sellerRecorded: reconciled.sellerRecorded || null,
    publicRecorded: reconciled.publicRecorded || null,
    activationUnrecorded: reconciled.activationUnrecorded || null
  };
  finance.voucherIncome = voucher.amount;
  finance.voucherCount = voucher.count;
  finance.income = Number(finance.pppoeIncome || 0) + voucher.amount;
  if (finance.received) {
    finance.received.voucher = { ...voucher };
    finance.received.total = {
      amount: Number(finance.received.pppoe?.amount || 0) + voucher.amount,
      count: Number(finance.received.pppoe?.count || 0) + voucher.count,
      partial: voucher.partial, partialLabel: voucher.partialLabel
    };
  }
  if (finance.periodBill) {
    finance.periodBill.voucher = { ...voucher };
    finance.periodBill.total = {
      amount: Number(finance.periodBill.pppoe?.amount || 0) + voucher.amount,
      count: Number(finance.periodBill.pppoe?.count || 0) + voucher.count,
      partial: voucher.partial, partialLabel: voucher.partialLabel
    };
  }
  finance.voucherOmzet = voucher;
  finance.partial = voucher.partial;
  finance.partialLabel = voucher.partialLabel;
  return finance;
}

module.exports = {
  getAdminDashboardFinance, getMonthlyFinance,
  applyVoucherOmzetToMonthlyFinance
};
