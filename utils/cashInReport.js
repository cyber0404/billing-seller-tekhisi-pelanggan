'use strict';
/* Audit42 #15: type/kind/entity/gateway legacy beda huruf/spasi dinormalisasi di SQL. */
/**
 * SATU definisi Kas Masuk Riil (audit31) untuk Laporan web,
 * cetak/print, CSV, dan laporan mingguan. Komponennya:
 * 1. direct        tagihan langsung lunas (bukan lewat saldo
 *                  Seller) menurut tanggal paid_at.
 * 2. agent_topup   topup deposit Seller (ledger type=topup,
 *                  termasuk kode unik manual yang memang masuk
 *                  saldo; reversal batal lunas bukan topup).
 * 3. customer_topup topup/deposit saldo pelanggan lunas
 *                  (customer_topup_requests status paid; nominal
 *                  dasar amount, penyesuaian potong manual
 *                  bernilai negatif ikut mengurangi bersih).
 * 4. voucher       voucher publik berbayar (harga dasar).
 * 5. donation      donasi online lunas (nominal dasar).
 * 6. manual        kas masuk manual lain-lain (cash_in).
 * 7. qris_unique   kode unik QRIS statis yang TERBUKTI diterima:
 *                  hanya baris lunas dengan qris_paid_notif_id
 *                  dari notifikasi pembayaran yang cocok nominal
 *                  uniknya (invoice/voucher/topup pelanggan/
 *                  donasi). Kode unik yang hanya terpasang di
 *                  tagihan tetapi dibayar tunai/gateway/manual
 *                  TIDAK dihitung, karena uang kode itu tidak
 *                  terbukti masuk. Invoice gabungan: kode
 *                  dihitung sekali lewat baris cocok yang
 *                  qris_amount_unique-nya sama dengan nominal
 *                  notifikasi (parsed_amount), bukan per invoice.
 * Total = jumlah ketujuh komponen, tanpa pengecualian.
 */

/* Audit38 #4: SATU daftar komponen Rincian Kas Masuk Riil.
 * Web, cetak, CSV, dan mingguan WAJIB memakai daftar ini agar
 * jumlah rincian selalu = total (dulu 5 komponen ledger baru
 * masuk total tetapi tidak tampil di rincian mana pun).
 * key = kunci snake_case di cash_components; compKey = kunci
 * hasil cashInComponents; label = tulisan tampil/CSV. */
const CASH_COMPONENTS = [
  { key: 'direct', compKey: 'direct', label: 'Tagihan langsung' },
  { key: 'agent_topup', compKey: 'agent_topup', label: 'Topup saldo Seller Voucher' },
  { key: 'customer_topup', compKey: 'customer_topup', label: 'Topup saldo pelanggan' },
  { key: 'voucher', compKey: 'voucher', label: 'Voucher publik (kas)' },
  { key: 'donation', compKey: 'donation', label: 'Donasi online' },
  { key: 'manual', compKey: 'manual', label: 'Kas manual lain-lain' },
  { key: 'qris_unique', compKey: 'qris_unique', label: 'Kode unik QRIS statis terbukti' },
  { key: 'voucher_single', compKey: 'voucherSingleCash', label: 'Voucher satuan tunai kasir' },
  { key: 'batch_settlement', compKey: 'batchSettlementCash', label: 'Setor batch voucher fisik' },
  { key: 'wa_pay_excess', compKey: 'waPayExcessCash', label: 'Kelebihan bayar WA' },
  { key: 'debt_settlement', compKey: 'debtSettlementCash', label: 'Pelunasan hutang (tunai/transfer/QRIS)' },
  { key: 'refund_cash', compKey: 'refundCash', label: 'Refund/kembalian (pengurang)' },
];
/** Objek cash_components snake_case dari hasil cashInComponents. */
function cashComponentsObject(comp) {
  const out = {};
  for (const c of CASH_COMPONENTS) out[c.key] = Number(comp?.[c.compKey] || 0);
  return out;
}
/** Baris rincian [{key,label,amount}] + jumlahnya. */
function cashComponentRows(comp) {
  return CASH_COMPONENTS.map((c) => ({
    key: c.key, label: c.label,
    amount: Number(comp?.[c.compKey] ?? comp?.[c.key] ?? 0) || 0,
  }));
}
function sumCashComponents(comp) {
  return cashComponentRows(comp).reduce((a, r) => a + r.amount, 0);
}

function isDateKey(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}
function monthRange(year, month) {
  const y = Number(year); const m = Number(month);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}
function yearRange(year) {
  const y = Number(year);
  return { start: `${y}-01-01`, end: `${y}-12-31` };
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all()
      .map((r) => String(r.name || '')));
  } catch (_) { return new Set(); }
}
let _partialErrors = [];
function sumOrZero(db, sql, params) {
  try {
    const row = db.prepare(sql).get(...params);
    const n = Number(row && row.t);
    if (!Number.isFinite(n)) { _partialErrors.push('nominal tidak terbaca'); return 0; }
    return n;
  } catch (e) {
    // Audit32: error tidak ditelan jadi Rp0 diam-diam; laporan
    // ditandai partial agar UI memberi label sebagian.
    _partialErrors.push(String(e.message || e).slice(0, 200));
    return 0;
  }
}

// Kode unik terbukti satu tabel entitas QRIS statis.
// baseCol = kolom nominal dasar; dateExpr = tanggal kas diterima;
// statusSql = syarat status lunas tabel itu.
function provenQrisUnique(db, { table, baseCol, dateExpr, statusSql, start, end }) {
  const cols = tableColumns(db, table);
  if (!cols.has('qris_paid_notif_id') || !cols.has('qris_unique_code') ||
      !cols.has('qris_amount_unique') || !cols.has(baseCol)) return 0;
  // Audit43 #1: bukti bayar manual yang sudah approved admin
  // membuktikan nominal penuh dasar+kode diterima, sama notif
  // e-wallet cocok. Tanpa ini topup/invoice/voucher manual
  // berkode unik masuk kas dasar saja lalu refund penuh
  // menguranginya utuh (kas minus sebesar kode unik).
  const proofSql = cols.has('proof_status')
    ? "LOWER(TRIM(COALESCE(proof_status,'')))='approved'" : '0';
  if (table === 'invoices') {
    // Gabungan: beberapa invoice satu notifikasi. Hanya baris
    // cocok (qris_amount_unique = parsed_amount notifikasi)
    // yang kodenya dihitung, tepat sekali. Tanpa baris
    // notifikasi yang cocok, kode tidak terbukti -> 0.
    const notifCols = tableColumns(db, 'webhook_payment_notifs');
    if (!notifCols.has('parsed_amount')) return 0;
    const proofSqlInv = cols.has('proof_status')
      ? "LOWER(TRIM(COALESCE(i.proof_status,'')))='approved'" : '0';
    return sumOrZero(db, `
      SELECT SUM(i.qris_unique_code) AS t
      FROM invoices i
      LEFT JOIN webhook_payment_notifs w
        ON w.id = i.qris_paid_notif_id
       AND w.parsed_amount = i.qris_amount_unique
      WHERE LOWER(TRIM(COALESCE(i.status,''))) IN ('paid','lunas')
        AND date(i.paid_at) BETWEEN ? AND ?
        AND (i.paid_by_name IS NULL OR i.paid_by_name NOT LIKE 'Agent %')
        AND COALESCE(i.paid_by_name,'') <> 'Saldo pelanggan'
        AND i.qris_unique_code BETWEEN 1 AND 999
        AND i.qris_unique_code = CAST(i.qris_unique_code AS INTEGER)
        AND ((i.qris_amount_unique > i.qris_unique_code
          AND i.qris_amount_unique - i.qris_unique_code >= i.amount
          AND (w.id IS NOT NULL OR ${proofSqlInv}))
          OR (i.qris_amount_unique IS NULL AND ${proofSqlInv}))
    `, [start, end]);
  }
  return sumOrZero(db, `
    SELECT SUM(qris_unique_code) AS t FROM ${table}
    WHERE ${statusSql}
      AND date(${dateExpr}) BETWEEN ? AND ?
      AND qris_unique_code BETWEEN 1 AND 999
      AND qris_unique_code = CAST(qris_unique_code AS INTEGER)
      AND ((qris_paid_notif_id IS NOT NULL OR ${proofSql})
        AND qris_amount_unique = ${baseCol} + qris_unique_code
        OR (qris_amount_unique IS NULL AND ${proofSql}))
      AND ${baseCol} > 0
  `, [start, end]);
}

function cashInComponents(db, start, end) {
  _partialErrors = [];
  if (!db || !isDateKey(start) || !isDateKey(end) || start > end) {
    throw new Error('Rentang tanggal Kas Masuk Riil tidak valid.');
  }
  // Audit33 F5: bayar pakai saldo pelanggan BUKAN kas riil baru
  // (kas masuk saat topup deposit, komponen customer_topup);
  // samakan dashboard cashReal. Tanpa ini deposit->bayar dobel.
  const direct = sumOrZero(db, `
    SELECT SUM(amount) AS t FROM invoices
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
      AND date(paid_at) BETWEEN ? AND ?
      AND (paid_by_name IS NULL OR paid_by_name NOT LIKE 'Agent %')
      AND COALESCE(paid_by_name,'') <> 'Saldo pelanggan'
  `, [start, end]);
  const agent_topup = sumOrZero(db, `
    SELECT SUM(amount_buy) AS t FROM agent_transactions
    WHERE LOWER(TRIM(COALESCE(type,'')))='topup' AND date(created_at) BETWEEN ? AND ?
  `, [start, end]);
  // Audit32: MANUAL_ADMIN tambah saldo (gratis/penyesuaian) bukan
  // kas riil; CUSTOMER_BALANCE bayar tagihan sudah terhitung di
  // direct. Potong manual negatif & refund tetap mengurangi.
  // Audit35 T3: penjualan topup refunded TETAP di periode penjualan;
  // pengurang satu-satunya ledger refund_customer_topup negatif.
  // Baris REFUND_REVERSAL bukan pengurang kas kedua.
  // Audit44 #1: MANUAL_TOPUP positif = deposit manual pelanggan
  // yang diterima admin/kasir (creditBalanceWithDebtOffset,
  // cashProven=true) — kas riil, WAJIB masuk komponen ini.
  // Dulu ikut dibuang bersama MANUAL_ADMIN sehingga deposit
  // tunai pelanggan hilang dari kas, lalu bayar pakai saldo
  // juga tidak dihitung (direct mengecualikan Saldo pelanggan).
  // Pengecualian tunggal: sumber wa-bayar-kelebihan, kasnya
  // sudah masuk ledger wa_pay_excess (menghitung baris ini juga
  // = dobel). Sumber dibaca dari payload terstruktur, bukan note.
  const custTopupCols44 = tableColumns(db, 'customer_topup_requests');
  const waExcessExcl44 = custTopupCols44.has('payment_payload') ? `
      AND NOT (REPLACE(REPLACE(UPPER(TRIM(COALESCE(payment_gateway,''))),'-','_'),' ','_')='MANUAL_TOPUP'
        AND json_valid(COALESCE(payment_payload,'{}'))
        AND LOWER(TRIM(COALESCE(json_extract(payment_payload,'$.source'),'')))='wa-bayar-kelebihan')` : '';
  const customer_topup = sumOrZero(db, `
    SELECT SUM(amount) AS t FROM customer_topup_requests
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','refunded') /* Audit45 #4 */
      AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?
      AND NOT (REPLACE(REPLACE(UPPER(TRIM(COALESCE(payment_gateway,''))),'-','_'),' ','_')='MANUAL_ADMIN' AND amount > 0)
      AND REPLACE(REPLACE(UPPER(TRIM(COALESCE(payment_gateway,''))),'-','_'),' ','_') NOT IN ('CUSTOMER_BALANCE','CUSTOMER_BALANCE_REVERSAL','REFUND_REVERSAL','DEBT_SETTLEMENT')
      ${waExcessExcl44}
  `, [start, end]);
  const customer_topup_manual_deposit = sumOrZero(db, `
    SELECT SUM(amount) AS t FROM customer_topup_requests
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','refunded') /* Audit45 #4 */
      AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?
      AND REPLACE(REPLACE(UPPER(TRIM(COALESCE(payment_gateway,''))),'-','_'),' ','_')='MANUAL_TOPUP' AND amount > 0
      ${waExcessExcl44}
  `, [start, end]);
  const customer_topup_manual_free = sumOrZero(db, `
    SELECT SUM(amount) AS t FROM customer_topup_requests
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success') /* Audit45 #4 */
      AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?
      AND REPLACE(REPLACE(UPPER(TRIM(COALESCE(payment_gateway,''))),'-','_'),' ','_')='MANUAL_ADMIN' AND amount > 0
  `, [start, end]);
  // Audit35 S16: klasifikasi dari kolom sumber terstruktur,
  // BUKAN kata di note. Data lama tanpa sumber hanya terbukti
  // bila cocok struktural ke request topup lunas (seller+nominal+
  // tanggal sama); selain itu konservatif belum terbukti.
  const agentTxCols = tableColumns(db, 'agent_transactions');
  const hasSourceCol = agentTxCols.has('source');
  const reqCols = tableColumns(db, 'agent_topup_requests');
  const legacyMatch = reqCols.has('agent_id') ? `
      AND NOT EXISTS (
        SELECT 1 FROM agent_topup_requests r
        WHERE r.agent_id = agent_transactions.agent_id
          AND LOWER(TRIM(COALESCE(r.status,''))) IN ('paid','lunas','success','refunded') /* Audit45 #4 */
          AND date(COALESCE(r.paid_at, r.created_at)) = date(agent_transactions.created_at)
          AND (r.amount = agent_transactions.amount_buy
            ${reqCols.has('credit_amount') ? 'OR r.credit_amount = agent_transactions.amount_buy' : ''}
            ${reqCols.has('qris_amount_unique') ? 'OR r.qris_amount_unique = agent_transactions.amount_buy' : ''}
            ${reqCols.has('qris_unique_code') ? 'OR r.amount + COALESCE(r.qris_unique_code,0) = agent_transactions.amount_buy' : ''})
      )` : '';
  const agent_topup_manual = sumOrZero(db, `
    SELECT SUM(amount_buy) AS t FROM agent_transactions
    WHERE LOWER(TRIM(COALESCE(type,'')))='topup' AND date(created_at) BETWEEN ? AND ?
      ${hasSourceCol
        ? "AND LOWER(TRIM(COALESCE(source,''))) NOT IN ('gateway','manual_verified','cash_verified')"
        : 'AND 1=1'}
      ${legacyMatch}
  `, [start, end]);
  const voucher = sumOrZero(db, `
    SELECT SUM(price) AS t FROM public_voucher_orders
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */
      AND date(COALESCE(paid_at, fulfilled_at, created_at)) BETWEEN ? AND ?
  `, [start, end]);
  const donation = sumOrZero(db, `
    SELECT SUM(amount) AS t FROM public_donation_orders
    WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success')
      AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?
  `, [start, end]);
  const manual = sumOrZero(db, `
    SELECT SUM(amount) AS t FROM cash_in
    WHERE date(date) BETWEEN ? AND ?
  `, [start, end]);
  const qris_unique =
    provenQrisUnique(db, { table: 'invoices', baseCol: 'amount',
      dateExpr: 'paid_at', statusSql: "LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')",
      start, end }) +
    provenQrisUnique(db, { table: 'public_voucher_orders', baseCol: 'price',
      dateExpr: 'COALESCE(paid_at, fulfilled_at, created_at)',
      // Audit40 #1: order refunded tetap di periode penjualan
      // (dasar + kode unik terbukti); pengurang satu-satunya
      // ledger refund penuh di periode refund. Tanpa 'refunded'
      // kode unik hilang dari penjualan DAN ikut terkurang di
      // ledger refund = kas kurang sebesar kode unik (dobel).
      statusSql: "LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','fulfilling','fulfilled','refunded') /* Audit46 #5 */",
      start, end }) +
    provenQrisUnique(db, { table: 'customer_topup_requests', baseCol: 'amount',
      dateExpr: 'COALESCE(paid_at, created_at)',
      statusSql: "LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','refunded')", /* Audit45 #4 */
      start, end }) +
    provenQrisUnique(db, { table: 'public_donation_orders', baseCol: 'amount',
      dateExpr: 'COALESCE(paid_at, created_at)',
      statusSql: "LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','refunded')",
      start, end });
  // Audit34 T11: satu ledger kas riil + definisi bersih.
  const ledger = (kinds) => sumOrZero(db, `SELECT SUM(amount) AS t FROM cash_ledger
    WHERE LOWER(TRIM(COALESCE(proven,''))) IN ('1','true','on','yes','ya','aktif') /* Audit44 integrasi boolean */ AND LOWER(TRIM(COALESCE(kind,''))) IN (${kinds.map((k) => `'${k}'`).join(',')})
      AND date(created_at) BETWEEN ? AND ?`, [start, end]);
  const voucher_single_cash = ledger(['voucher_single']);
  const batch_settlement_cash = ledger(['batch_settlement']);
  // Audit36 #3: kelebihan bayar WA (bruto, sebelum kembalian
  // wa_pay_change di refund_cash) + setor/pelunasan hutang
  // tunai-transfer-qris adalah kas riil masuk.
  const wa_pay_excess_cash = ledger(['wa_pay_excess']);
  const debt_settlement_cash = ledger(['debt_settlement']);
  const refund_cash = ledger(['refund_invoice','refund_voucher_order','refund_donation','refund_agent_topup','refund_customer_topup','wa_pay_change']);
  const topup_reversal_cash = -sumOrZero(db, `SELECT SUM(amount_buy) AS t FROM agent_transactions
    WHERE LOWER(TRIM(COALESCE(type,'')))='topup_reversal' AND date(created_at) BETWEEN ? AND ?`, [start, end]);
  // Laporan lama tak berubah: order refunded tetap di periode
  // penjualan, negatifnya di periode refund (refund_cash).
  const voucher_refunded_back = sumOrZero(db, `SELECT SUM(price) AS t FROM public_voucher_orders
    WHERE LOWER(TRIM(COALESCE(status,'')))='refunded'
      AND date(COALESCE(paid_at, fulfilled_at, created_at)) BETWEEN ? AND ?`, [start, end]);
  const donation_refunded_back = sumOrZero(db, `SELECT SUM(amount) AS t FROM public_donation_orders
    WHERE LOWER(TRIM(COALESCE(status,'')))='refunded'
      AND date(COALESCE(paid_at, created_at)) BETWEEN ? AND ?`, [start, end]);
  // Audit35 T3 invoice: penjualan awal tetap di periode lunas awal
  // (originalPaidAt di detail reversal; data lama tanpa itu memakai
  // tanggal reversal agar riwayat total tetap nol, bukan negatif).
  // Pengurang satu-satunya ledger refund_invoice negatif.
  const reversalCols = tableColumns(db, 'money_reversals');
  // Audit38 #1: hanya reversal transisi nyata yang menambah
  // balik periode lunas awal, sekali per entitas. Baris lama:
  // invoiceReopened=1 membuktikan transisi; review lama
  // (invoiceReopened=0, tanpa originalPaidAt) tidak dihitung.
  // Audit40 #1: tambah-balik invoice refunded = nominal DASAR
  // saja (dulu jumlah reversal penuh, kode unik ikut masuk
  // komponen direct); kode unik terbukti masuk komponen
  // qris_unique periode lunas awal. Bukti kode: detail reversal
  // qrisUniqueCode (dicatat saat refund, hanya bila notif QRIS
  // terbukti) atau data lama selisih reversal-dasar yang persis
  // sama dengan qris_unique_code tagihan. Refund dasar saja
  // (kode unik tidak ikut dikembalikan) tetap menyisakan kode
  // unik di kas; refund penuh menguranginya lewat ledger.
  let invoice_refunded_back = 0;
  let invoice_qris_unique_refunded_back = 0;
  if (reversalCols.has('detail_json')) {
    const invCols40 = tableColumns(db, 'invoices');
    const hasInvQris40 = invCols40.has('qris_unique_code') &&
      invCols40.has('qris_amount_unique') && invCols40.has('amount');
    const reversalSub40 = `
      SELECT entity_id, MAX(amount) AS amount,
        MIN(COALESCE(json_extract(detail_json,'$.originalPaidAt'), created_at)) AS at,
        MAX(json_extract(detail_json,'$.qrisUniqueCode')) AS qris_code_detail
      FROM money_reversals
      WHERE LOWER(TRIM(COALESCE(kind,'')))='gateway_refund' AND LOWER(TRIM(COALESCE(entity_type,'')))='invoice'
        AND LOWER(TRIM(COALESCE(status,'')))='done'
        AND (json_extract(detail_json,'$.transitioned') = 1
          OR (json_extract(detail_json,'$.transitioned') IS NULL
            AND json_extract(detail_json,'$.invoiceReopened') = 1))
      GROUP BY entity_id`;
    invoice_refunded_back = sumOrZero(db, `
      SELECT SUM(CASE WHEN i.id IS NOT NULL AND i.amount > 0
        THEN MIN(r.amount, i.amount) ELSE r.amount END) AS t
      FROM (${reversalSub40}) r
      LEFT JOIN invoices i ON i.id = CAST(r.entity_id AS INTEGER)
      WHERE date(r.at) BETWEEN ? AND ?
    `, [start, end]);
    invoice_qris_unique_refunded_back = sumOrZero(db, `
      SELECT SUM(CASE
        WHEN r.qris_code_detail BETWEEN 1 AND 999
          THEN r.qris_code_detail
        ${hasInvQris40 ? `WHEN i.id IS NOT NULL
          AND (r.amount - i.amount) BETWEEN 1 AND 999
          AND i.qris_unique_code = (r.amount - i.amount)
          AND i.qris_amount_unique >= i.amount + i.qris_unique_code
          THEN (r.amount - i.amount)` : ''}
        ELSE 0 END) AS t
      FROM (${reversalSub40}) r
      LEFT JOIN invoices i ON i.id = CAST(r.entity_id AS INTEGER)
      WHERE date(r.at) BETWEEN ? AND ?
    `, [start, end]);
  }
  const qris_unique_total = qris_unique + invoice_qris_unique_refunded_back;
  const agent_topup_proven = agent_topup - agent_topup_manual;
  // Audit35 T3: topup_reversal_cash TIDAK masuk total (pengurang
  // dobel dengan ledger refund_agent_topup); hanya info label.
  // Audit38 #4: total = jumlah daftar komponen pusat persis,
  // komponen baru wajib masuk CASH_COMPONENTS + objek hasil.
  const total = sumCashComponents({
    direct: direct + invoice_refunded_back, agent_topup: agent_topup_proven,
    customer_topup, voucher: voucher + voucher_refunded_back,
    donation: donation + donation_refunded_back, manual,
    qris_unique: qris_unique_total,
    voucherSingleCash: voucher_single_cash,
    batchSettlementCash: batch_settlement_cash,
    waPayExcessCash: wa_pay_excess_cash,
    debtSettlementCash: debt_settlement_cash, refundCash: refund_cash });
  return {
    direct: direct + invoice_refunded_back, invoiceRefundedBack: invoice_refunded_back,
    invoiceQrisUniqueRefundedBack: invoice_qris_unique_refunded_back,
    agent_topup: agent_topup_proven, agent_topup_gross: agent_topup,
    customer_topup, voucher: voucher + voucher_refunded_back,
    donation: donation + donation_refunded_back, manual,
    voucherSingleCash: voucher_single_cash, batchSettlementCash: batch_settlement_cash,
    waPayExcessCash: wa_pay_excess_cash, debtSettlementCash: debt_settlement_cash,
    refundCash: refund_cash, topupReversalCash: topup_reversal_cash,
    topupReversalCashInTotal: false,
    qris_unique: qris_unique_total, total,
    // Audit32 label terpisah, tidak masuk total kas riil:
    customerTopupManualFree: customer_topup_manual_free,
    customerTopupManualDeposit: customer_topup_manual_deposit,
    agentTopupManualUnproven: agent_topup_manual,
    partial: _partialErrors.length > 0,
    partialLabel: _partialErrors.length ? 'sebagian data belum terbaca' : null,
    partialErrors: _partialErrors.slice(),
    // Alias camelCase untuk laporan mingguan. Audit38 #4:
    // agentTopup = yang TERBUKTI masuk total (dulu bruto
    // termasuk manual belum terbukti, jumlah mingguan meleset).
    agentTopup: agent_topup_proven, customerTopup: customer_topup,
    qrisUnique: qris_unique_total,
  };
}

module.exports = { cashInComponents, monthRange, yearRange,
  CASH_COMPONENTS, cashComponentsObject, cashComponentRows,
  sumCashComponents };
