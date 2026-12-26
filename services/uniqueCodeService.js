const crypto = require('crypto');
/**
 * Service: Pengelolaan Kode Unik Transaksi & QRIS Terpadu
 * 
 * Menangani:
 * 1. Pengecekan ketersediaan nominal unik lintas tabel (Invoices, Voucher Orders, Topup Requests, Donation Orders).
 * 2. Alokasi kode unik acak terdistribusi (randomized allocation) untuk penjualan voucher online ber-nominal sama
 *    agar pembeli dengan paket yang sama tidak mengalami bentrokan (collision) atau race condition.
 * 3. Alokasi kode unik berbasis ID Pelanggan (preferred code) untuk invoice bulanan dan topup saldo.
 * 4. Pembersihan otomatis (cleanup / auto-expire) pesanan pending yang sudah lewat batas waktu (stale orders)
 *    sehingga kode unik dapat didaur ulang (recycle).
 */

const db = require('../config/database');
const { logger } = require('../config/logger');

// Durasi kadaluarsa default (dalam milidetik)
const VOUCHER_ORDER_EXPIRY_MS = 2 * 60 * 60 * 1000; // 2 Jam untuk pesanan voucher
const TOPUP_ORDER_EXPIRY_MS = 2 * 60 * 60 * 1000;   // 2 Jam untuk pesanan topup
// Karantina nominal unik sesudah SEMUA pembebasan nominal
// (lunas/refund/ditolak/batal/kedaluwarsa/hapus kode/alokasi
// ulang): QR lama
// yang sudah tersebar bisa dibayar terlambat; nominalnya tidak
// boleh langsung diberikan ke orang lain, kalau tidak pembayaran
// terlambat itu mengkredit orang yang salah. Selama karantina
// pembayaran QR lama tidak cocok kandidat pending mana pun dan
// masuk Money Review (ewallet_no_candidate), bukan kredit tebakan.
const UNIQUE_AMOUNT_QUARANTINE_MS = 3 * 24 * 60 * 60 * 1000; // 3 hari

/**
 * Auto-expire pesanan voucher dan topup yang sudah kadaluarsa
 */
function cleanupExpiredPendingOrders() {
  let expiredVouchers = 0;
  let expiredTopups = 0;
  let expiredDonations = 0;
  let expiredAgentTopups = 0;

  // payment_expires_at voucher/topup pelanggan format ISO UTC ->
  // dibandingkan nowIso. created_at format NOW_LOCAL (zona
  // setting) -> ambang umur WAJIB datetime((NOW_LOCAL()), ...)
  // juga; datetime('now', ...) UTC membuat ambang 7 jam lebih
  // tua sehingga pesanan 2 jam baru kedaluwarsa sesudah 9 jam
  // (audit29).
  const nowIso = new Date().toISOString();

  // Pembayaran kedaluwarsa wajib WA admin + Telegram + aplikasi
  // (Imam), pembeli/pelanggan WA pembayaran. Hanya notifikasi
  // sesudah status expired tersimpan; logika QR tidak diubah.
  const notifyExpired = (ev, phone) => {
    try { require('./paymentNotifyService').notifyPaymentAdmin(ev); } catch (_) {}
    if (phone) {
      try {
        require('./techWaNotifyService').enqueuePaymentCustomer({
          dedupeBase: ev.dedupeKey, phone, type: 'payment_failed',
          message: ev.text + '\n\nSilakan buat pesanan baru atau hubungi admin Gobes Net.'
        });
      } catch (_) {}
    }
  };
  // Audit34 S16: berbukti submitted = menunggu verifikasi +
  // pengingat admin, TIDAK kedaluwarsa cleanup.
  try {
    const proofRows = db.prepare(`SELECT id, profile_name, price, created_at
      FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND COALESCE(proof_url,'')<>''
        AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted')
        AND created_at < datetime((NOW_LOCAL()), '-2 hours')`).all();
    for (const r of proofRows) {
      try { require('./moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'voucher_proof_waiting_verification', entityType: 'voucher_order',
        entityId: r.id, amount: r.price,
        reason: 'Bukti bayar voucher submitted menunggu verifikasi admin; order tidak kedaluwarsa.',
        dedupeKey: 'proof-waiting:voucher:' + r.id }); } catch (_) {}
    }
  } catch (_) {}
  try {
    const vRows = db.prepare(`
      SELECT id, profile_name, price, buyer_phone FROM public_voucher_orders
      WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND NOT (COALESCE(proof_url,'')<>'' AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted'))
        AND ((payment_expires_at IS NOT NULL AND payment_expires_at != '' AND payment_expires_at < ?)
          OR ((payment_expires_at IS NULL OR payment_expires_at = '') AND created_at < datetime((NOW_LOCAL()), '-2 hours')))
    `).all(nowIso);
    const vRes = db.prepare(`
      UPDATE public_voucher_orders
      SET status = 'expired', updated_at = (NOW_LOCAL())
      WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND NOT (COALESCE(proof_url,'')<>'' AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted'))
        AND (
          (payment_expires_at IS NOT NULL AND payment_expires_at != '' AND payment_expires_at < ?)
          OR ((payment_expires_at IS NULL OR payment_expires_at = '') AND created_at < datetime((NOW_LOCAL()), '-2 hours'))
        )
    `).run(nowIso);
    expiredVouchers = Number(vRes?.changes || 0);
    if (expiredVouchers) for (const r of vRows) notifyExpired({
      dedupeKey: `payment-failed:voucher-expired:${r.id}`, type: 'payment_failed', severity: 'warning',
      title: `❌ Pembayaran voucher kedaluwarsa #${r.id}`,
      body: `Voucher ${r.profile_name || '-'} Rp ${Number(r.price || 0).toLocaleString('id-ID')} kedaluwarsa belum dibayar.`,
      speech: 'Pembayaran voucher kedaluwarsa.',
      payload: { voucherOrderId: r.id, amount: r.price },
      text: `❌ *PEMBAYARAN VOUCHER KEDALUWARSA*\n\n🧾 *Order:* VOUCHER-${r.id}\n📦 *Paket:* ${r.profile_name || '-'}\n💰 *Nominal:* Rp ${Number(r.price || 0).toLocaleString('id-ID')}`
    }, r.buyer_phone);
  } catch (e) {
    logger.error(`[uniqueCodeService] Cleanup expired vouchers error: ${e?.message || e}`);
  }

  try {
    const tRows = db.prepare(`
      SELECT t.id, t.amount, t.customer_id, c.name AS customer_name, c.phone AS customer_phone
      FROM customer_topup_requests t LEFT JOIN customers c ON c.id=t.customer_id
      WHERE LOWER(TRIM(COALESCE(t.status, ''))) = 'pending'
        AND NOT (COALESCE(t.proof_url,'')<>'' AND LOWER(TRIM(COALESCE(t.proof_status,''))) IN ('pending','submitted'))
        AND ((t.payment_expires_at IS NOT NULL AND t.payment_expires_at != '' AND t.payment_expires_at < ?)
          OR ((t.payment_expires_at IS NULL OR t.payment_expires_at = '') AND t.created_at < datetime((NOW_LOCAL()), '-2 hours')))
    `).all(nowIso);
    const tRes = db.prepare(`
      UPDATE customer_topup_requests
      SET status = 'expired', updated_at = (NOW_LOCAL())
      WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND NOT (COALESCE(proof_url,'')<>'' AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted'))
        AND (
          (payment_expires_at IS NOT NULL AND payment_expires_at != '' AND payment_expires_at < ?)
          OR ((payment_expires_at IS NULL OR payment_expires_at = '') AND created_at < datetime((NOW_LOCAL()), '-2 hours'))
        )
    `).run(nowIso);
    expiredTopups = Number(tRes?.changes || 0);
    if (expiredTopups) for (const r of tRows) notifyExpired({
      dedupeKey: `payment-failed:topup-expired:${r.id}`, type: 'payment_failed', severity: 'warning',
      title: `❌ Top-up saldo kedaluwarsa #${r.id}`,
      body: `${r.customer_name || 'Pelanggan'} Rp ${Number(r.amount || 0).toLocaleString('id-ID')} kedaluwarsa belum dibayar.`,
      speech: 'Top-up saldo kedaluwarsa.',
      payload: { topupId: r.id, customerId: r.customer_id, amount: r.amount },
      text: `❌ *TOP-UP SALDO KEDALUWARSA*\n\n👤 *Nama:* ${r.customer_name || 'Pelanggan'}\n🧾 *Top-Up:* #${r.id}\n💰 *Nominal:* Rp ${Number(r.amount || 0).toLocaleString('id-ID')}`
    }, r.customer_phone);
  } catch (e) {
    logger.error(`[uniqueCodeService] Cleanup expired topups error: ${e?.message || e}`);
  }

  try {
    const dRows = db.prepare(
      "SELECT * FROM public_donation_orders WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND created_at < datetime((NOW_LOCAL()), '-2 hours')").all();
    const dRes = db.prepare(`
      UPDATE public_donation_orders
      SET status = 'expired', updated_at = (NOW_LOCAL())
      WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND created_at < datetime((NOW_LOCAL()), '-2 hours')
    `).run();
    expiredDonations = Number(dRes?.changes || 0);
    if (expiredDonations) for (const r of dRows) notifyExpired({
      dedupeKey: `payment-failed:donation-expired:${r.id}`, type: 'payment_failed', severity: 'warning',
      title: `❌ Donasi kedaluwarsa #${r.id}`,
      body: `Donasi Rp ${Number(r.qris_amount_unique || r.amount || 0).toLocaleString('id-ID')} kedaluwarsa belum dibayar.`,
      speech: 'Donasi kedaluwarsa.',
      payload: { donationId: r.id, amount: r.qris_amount_unique || r.amount },
      text: `❌ *DONASI KEDALUWARSA*\n\n🧾 *Order:* #${r.id}\n💰 *Nominal:* Rp ${Number(r.qris_amount_unique || r.amount || 0).toLocaleString('id-ID')}`
    }, r.phone || r.buyer_phone || r.donor_phone || '');
  } catch (e) {
    logger.error(`[uniqueCodeService] Cleanup expired donations error: ${e?.message || e}`);
  }

  // Topup seller pending: batas sama jalur web/API seller
  // (payment_expires_at lewat atau umur > 7 hari). Tanpa
  // notifikasi baru dan tanpa kandidat payment-notif: topup
  // seller manual tetap verifikasi manual admin (audit17).
  try {
    // Audit32: payment_expires_at bisa ISO UTC sedangkan
    // created_at/NOW_LOCAL WIB — parse di JS, jangan banding string
    // (meleset 7 jam). Hormati expiry gateway: umur hanya bila
    // tidak ada expiry.
    const aRows = db.prepare(`SELECT id, payment_expires_at, created_at FROM agent_topup_requests
      WHERE LOWER(TRIM(COALESCE(status,''))) = 'pending'`).all();
    const nowMs = Date.now();
    for (const r of aRows) {
      let expire = false;
      const expRaw = String(r.payment_expires_at || '').trim();
      if (expRaw) {
        const expMs = /Z$|[+-]\d{2}:?\d{2}$/.test(expRaw) ? Date.parse(expRaw)
          : Date.parse(expRaw.replace(' ', 'T') + '+07:00');
        expire = Number.isFinite(expMs) && expMs < nowMs;
      } else if (r.created_at) {
        const cMs = Date.parse(String(r.created_at).replace(' ', 'T') + '+07:00');
        expire = Number.isFinite(cMs) && cMs < nowMs - 7 * 24 * 3600 * 1000;
      }
      if (expire) {
        const u = db.prepare(`UPDATE agent_topup_requests SET status='expired', updated_at=(NOW_LOCAL())
          WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`).run(r.id);
        expiredAgentTopups += Number(u.changes || 0);
      }
    }
  } catch (_) {}

  if (expiredVouchers > 0 || expiredTopups > 0 || expiredDonations > 0 || expiredAgentTopups > 0) {
    logger.info(`[uniqueCodeService] Expired stale orders: ${expiredVouchers} vouchers, ${expiredTopups} topups, ${expiredAgentTopups} agent topups released.`);
  }

  return { expiredVouchers, expiredTopups, expiredDonations, expiredAgentTopups };
}


/**
 * Total pending topup seller yang terpakai (audit17). Nominal
 * yang dibayar seller tersimpan di payment_payload.total_amount
 * (gateway: sama nominal transaksi; manual: amount + kode unik
 * hasil allocator ini). Total itu WAJIB ikut registry agar
 * alokasi invoice/voucher/topup pelanggan/donasi tidak memberi
 * nominal sama dan pembayaran manual seller tidak tabrakan
 * nominal dengan entitas lain. Payload lama/rusak: amount
 * dasar dianggap terpakai (konservatif, tidak menebak kode).
 */
function agentTopupPendingTotals(opts = {}) {
  const excludeId = Number(opts.excludeAgentTopupId || 0);
  const totals = [];
  let rows = [];
  try {
    rows = db.prepare(`SELECT id, amount, payment_payload, qris_amount_unique
      FROM agent_topup_requests
      WHERE LOWER(TRIM(COALESCE(status,''))) = 'pending' AND id != ?`).all(excludeId);
  } catch (_) {
    try {
      rows = db.prepare(`SELECT id, amount, payment_payload
        FROM agent_topup_requests
        WHERE LOWER(TRIM(COALESCE(status,''))) = 'pending' AND id != ?`).all(excludeId);
    } catch (_) { return totals; }
  }
  for (const r of rows || []) {
    let total = null;
    try {
      const pObj = r.payment_payload ? JSON.parse(r.payment_payload) : null;
      const t = Number(pObj && pObj.total_amount);
      if (Number.isSafeInteger(t) && t > 0) total = t;
      else {
        const code = Number(pObj && pObj.unique_code);
        const base = Number(r.amount);
        if (Number.isSafeInteger(base) && base > 0 &&
            Number.isSafeInteger(code) && code >= 0 && code <= 999) {
          total = base + code;
        }
      }
    } catch (_) {}
    if (total === null) {
      const base = Number(r.amount);
      if (Number.isSafeInteger(base) && base > 0) total = base;
    }
    if (total !== null) totals.push(total);
    // Kolom qris_amount_unique topup seller juga kandidat auto
    // payment: walau payload rusak/beda, nominal kolom itu tetap
    // terpakai dan tidak boleh diberikan ke voucher/topup/invoice.
    const colAmt = Number(r.qris_amount_unique);
    if (Number.isSafeInteger(colAmt) && colAmt > 0 && colAmt !== total) {
      totals.push(colAmt);
    }
  }
  return totals;
}

/**
 * Cek apakah sebuah nominal unik (amount) bebas dari bentrokan di seluruh tabel
 */
// Audit44 #7: kode unik + nominal unik wajib integer persis;
// 1.5/true/'1e2' tidak jadi kode 1/100.
function strictInt44(v) {
  if (typeof v === 'number')
    return Number.isSafeInteger(v) ? v : null;
  const token = String(v ?? '').trim();
  if (!/^-?\d+$/.test(token)) return null;
  const n = Number(token);
  return Number.isSafeInteger(n) ? n : null;
}
function strictUniqueCode44(v) {
  const n = strictInt44(v);
  return n !== null && n >= 1 && n <= 999 ? n : null;
}
function parseQuarantineMs(raw) {
  const t = String(raw || '').trim();
  if (!t) return 0;
  const ms = /Z$|[+-]\d{2}:?\d{2}$/.test(t) ? Date.parse(t)
    : Date.parse(t.replace(' ', 'T') + '+07:00');
  return Number.isFinite(ms) ? ms : 0;
}
function quarantineRowMs(row) {
  // Waktu pembebasan nominal = cap TERAKHIR yang terbaca
  // (updated_at/paid_at/created_at); payment_expires_at hanya
  // cadangan bila tidak ada cap lain.
  const stamps = [row?.updated_at, row?.paid_at, row?.created_at]
    .map(parseQuarantineMs).filter((x) => x > 0);
  if (stamps.length) return Math.max(...stamps);
  return parseQuarantineMs(row?.payment_expires_at);
}
/**
 * Karantina persisten nominal unik (anomali 26 Des #3): nominal
 * yang dibebaskan TANPA baris terminal tersisa (kode dihapus,
 * alokasi ulang menimpa nominal lama, tagihan dihapus) tetap
 * tidak boleh diberikan ke orang lain selama 3 hari, karena QR
 * lama bisa dibayar terlambat dan mengkredit orang salah.
 */
function ensureQuarantineTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS unique_amount_quarantine (
    amount INTEGER PRIMARY KEY,
    quarantined_until_ms INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    updated_at TEXT
  )`);
}
function quarantineUniqueAmount(amount, source = '', opts = {}) {
  const amt = strictInt44(amount);
  if (amt === null || amt <= 0) return false;
  const nowMs = Number.isFinite(Number(opts.nowMs)) && opts.nowMs
    ? Number(opts.nowMs) : Date.now();
  const until = nowMs + UNIQUE_AMOUNT_QUARANTINE_MS;
  ensureQuarantineTable();
  db.prepare(`INSERT INTO unique_amount_quarantine
      (amount, quarantined_until_ms, source, updated_at)
      VALUES (?, ?, ?, (NOW_LOCAL()))
    ON CONFLICT(amount) DO UPDATE SET
      quarantined_until_ms = MAX(quarantined_until_ms, excluded.quarantined_until_ms),
      source = excluded.source, updated_at = excluded.updated_at`)
    .run(amt, until, String(source || '').slice(0, 200));
  return true;
}
/**
 * Rombak AliJaya 26 Des 2026 — QR yang sudah tersebar tidak
 * pernah mati. Setiap nominal QR invoice yang diterbitkan
 * dicatat di riwayat (45 hari): pintu lain (portal/WA/API)
 * boleh menerbitkan nominal baru, tetapi QR lama (mis. QR BC28)
 * tetap bisa dibayar dan melunasi persis snapshot invoice saat
 * QR itu terbit. Nominal riwayat yang belum kedaluwarsa juga
 * tidak boleh diberikan ke pelanggan lain (satu nominal satu
 * pemilik, inti metode AliJaya), supaya pembayaran QR lama
 * tidak mengkredit orang lain.
 */
const QRIS_HISTORY_TTL_MS = 45 * 24 * 60 * 60 * 1000;
function ensureQrisHistoryTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS qris_amount_history (
    amount INTEGER NOT NULL,
    invoice_id INTEGER NOT NULL,
    customer_id INTEGER NOT NULL DEFAULT 0,
    unique_code INTEGER NOT NULL,
    snapshot_ids TEXT NOT NULL DEFAULT '[]',
    snapshot_total INTEGER NOT NULL,
    issued_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (amount, invoice_id)
  )`);
}
function recordQrisAmountHistory({ amount, invoiceId, customerId,
  uniqueCode, snapshotIds, snapshotTotal, nowMs } = {}) {
  const amt = strictInt44(amount);
  const invId = strictInt44(invoiceId);
  const code = strictUniqueCode44(uniqueCode);
  const total = strictInt44(snapshotTotal);
  const ids = [...new Set((Array.isArray(snapshotIds) ? snapshotIds : [])
    .map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (amt === null || amt <= 0 || invId === null || invId <= 0 ||
      code === null || total === null || total <= 0 ||
      amt - code !== total || !ids.includes(invId)) return false;
  const now = Number.isFinite(Number(nowMs)) && nowMs
    ? Number(nowMs) : Date.now();
  try {
    ensureQrisHistoryTable();
    db.prepare(`INSERT INTO qris_amount_history
        (amount, invoice_id, customer_id, unique_code,
         snapshot_ids, snapshot_total, issued_at_ms, expires_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(amount, invoice_id) DO UPDATE SET
        customer_id = excluded.customer_id,
        unique_code = excluded.unique_code,
        snapshot_ids = excluded.snapshot_ids,
        snapshot_total = excluded.snapshot_total,
        issued_at_ms = excluded.issued_at_ms,
        expires_at_ms = excluded.expires_at_ms`)
      .run(amt, invId, Number(customerId) || 0, code,
        JSON.stringify(ids), total, now, now + QRIS_HISTORY_TTL_MS);
    return true;
  } catch (_) { return false; }
}
/** Nominal ini masih milik riwayat QR invoice lain? */
function isQrisHistoryAmountTaken(amount, opts = {}) {
  const amt = strictInt44(amount);
  if (amt === null || amt <= 0) return false;
  const nowMs = Number.isFinite(Number(opts.nowMs)) && opts.nowMs
    ? Number(opts.nowMs) : Date.now();
  try {
    ensureQrisHistoryTable();
    const row = db.prepare(`SELECT invoice_id FROM qris_amount_history
      WHERE amount = ? AND expires_at_ms > ? AND invoice_id != ?
      LIMIT 1`).get(amt, nowMs, Number(opts.excludeInvoiceId || 0));
    return Boolean(row);
  } catch (_) { return false; }
}
/**
 * Kandidat QR lama untuk nominal yang dibayar: hanya baris
 * riwayat belum kedaluwarsa yang snapshot-nya masih utuh —
 * semua invoice snapshot masih unpaid dan jumlahnya persis
 * snapshot_total. Komposisi berubah = bukan kandidat (review).
 */
function findQrisHistoryCandidates(amount, opts = {}) {
  const amt = strictInt44(amount);
  if (amt === null || amt <= 0) return [];
  const nowMs = Number.isFinite(Number(opts.nowMs)) && opts.nowMs
    ? Number(opts.nowMs) : Date.now();
  let rows = [];
  try {
    ensureQrisHistoryTable();
    rows = db.prepare(`SELECT * FROM qris_amount_history
      WHERE amount = ? AND expires_at_ms > ? ORDER BY issued_at_ms DESC`)
      .all(amt, nowMs);
  } catch (_) { return []; }
  const out = [];
  for (const r of rows || []) {
    let ids = [];
    try { ids = JSON.parse(r.snapshot_ids || '[]'); } catch (_) {}
    ids = [...new Set((Array.isArray(ids) ? ids : [])
      .map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const code = strictUniqueCode44(r.unique_code);
    const total = strictInt44(r.snapshot_total);
    if (!ids.length || code === null || total === null ||
        amt - code !== total) continue;
    const placeholders = ids.map(() => '?').join(',');
    let invRows = [];
    try {
      invRows = db.prepare(`SELECT id, customer_id, amount, status
        FROM invoices WHERE id IN (${placeholders})`).all(...ids);
    } catch (_) { continue; }
    if (invRows.length !== ids.length) continue;
    if (!invRows.every((x) =>
      String(x.status || '').trim().toLowerCase() === 'unpaid')) continue;
    const sum = invRows.reduce((s, x) => s + (strictInt44(x.amount) || 0), 0);
    if (sum !== total) continue;
    out.push({ amount: amt, invoiceId: Number(r.invoice_id),
      customerId: Number(r.customer_id) || 0, uniqueCode: code,
      snapshotIds: ids, snapshotTotal: total });
  }
  return out;
}
/**
 * Nominal ini masih karantina? SEMUA jalur pembebasan nominal
 * (anomali 26 Des #3): voucher paid/refunded/fulfilled, topup
 * paid/rejected/refunded, invoice paid/cancelled, donasi
 * terminal, kedaluwarsa/batal/gagal — bukan hanya expired.
 * Ditambah tabel karantina persisten untuk nominal yang
 * barisnya sudah tidak ada (hapus kode/alokasi ulang/hapus).
 */
function isUniqueAmountQuarantined(amount, opts = {}) {
  const amt = strictInt44(amount);
  if (amt === null || amt <= 0) return false;
  // Alokasi ulang entitas yang sama boleh mempertahankan
  // nominalnya sendiri; nominal itu belum dibebaskan ke siapa pun.
  if (strictInt44(opts.allowQuarantinedAmount) === amt) return false;
  const nowMs = Number.isFinite(Number(opts.nowMs)) && opts.nowMs
    ? Number(opts.nowMs) : Date.now();
  try {
    ensureQuarantineTable();
    const q = db.prepare(
      'SELECT quarantined_until_ms FROM unique_amount_quarantine WHERE amount = ?')
      .get(amt);
    if (q && Number(q.quarantined_until_ms) > nowMs) return true;
  } catch (_) { /* tabel belum bisa dibuat: scan status tetap jalan */ }
  const tables = [
    ['invoices', opts.excludeInvoiceId],
    ['public_voucher_orders', opts.excludeVoucherOrderId],
    ['customer_topup_requests', opts.excludeTopupId],
    ['public_donation_orders', opts.excludeDonationOrderId],
    ['agent_topup_requests', opts.excludeAgentTopupId]
  ];
  for (const [table, excludeId] of tables) {
    let rows = [];
    try {
      // Kolom beda per tabel (donasi tanpa payment_payload/
      // payment_expires_at, invoice tanpa updated_at): susun
      // SELECT dari PRAGMA agar karantina tidak gagal diam-diam.
      const cols = new Set(db.prepare(`PRAGMA table_info(${table})`)
        .all().map((c) => String(c.name)));
      if (!cols.has('qris_amount_unique') || !cols.has('status')) continue;
      const pick = (col) => cols.has(col) ? col : `NULL AS ${col}`;
      const timeCols = ['updated_at', 'paid_at', 'created_at', 'payment_expires_at']
        .filter((c) => cols.has(c));
      const coalesce = timeCols.length
        ? `COALESCE(${timeCols.join(', ')})` : `''`;
      rows = db.prepare(`SELECT id, qris_amount_unique,
          ${pick('payment_payload')}, ${pick('updated_at')},
          ${pick('paid_at')}, ${pick('payment_expires_at')},
          ${pick('created_at')}
        FROM ${table}
        WHERE LOWER(TRIM(COALESCE(status,''))) IN
          ('paid','lunas','success','completed','fulfilled','fulfilling',
           'refunded','rejected','expired','cancelled','canceled','failed')
          AND (qris_amount_unique = ?
            OR (? IN ('agent_topup_requests','customer_topup_requests')
              AND payment_payload IS NOT NULL))
          AND (COALESCE(${coalesce}, '') = ''
            OR ${coalesce} >= datetime((NOW_LOCAL()), '-4 days'))`)
        .all(amt, table);
    } catch (_) { rows = []; }
    for (const r of rows || []) {
      if (excludeId && Number(r.id) === Number(excludeId)) continue;
      const rowAmounts = new Set();
      const colAmt = strictInt44(r.qris_amount_unique);
      if (colAmt !== null) rowAmounts.add(colAmt);
      if (r.payment_payload) {
        try {
          const pl = typeof r.payment_payload === 'string'
            ? JSON.parse(r.payment_payload) : r.payment_payload;
          const total = strictInt44(pl.total_amount ?? pl.credit_amount);
          if (total !== null) rowAmounts.add(total);
        } catch (_) {}
      }
      if (!rowAmounts.has(amt)) continue;
      const atMs = quarantineRowMs(r);
      // Baris terminal tanpa cap waktu terbaca: konservatif
      // karantina (nominal spesifik ini saja; kode lain tetap
      // bisa dialokasikan) daripada QR lama mengkredit salah.
      if (!atMs) return true;
      if (nowMs >= atMs && nowMs - atMs < UNIQUE_AMOUNT_QUARANTINE_MS)
        return true;
    }
  }
  return false;
}
function isQrisAmountAvailable(amount, opts = {}) {
  const amt = strictInt44(amount);
  if (amt === null || amt <= 0) return false;

  const excludeInvoiceId = Number(opts.excludeInvoiceId || 0);
  const excludeVoucherOrderId = Number(opts.excludeVoucherOrderId || 0);
  const excludeTopupId = Number(opts.excludeTopupId || 0);
  const excludeDonationOrderId = Number(opts.excludeDonationOrderId || 0);

  // 1. Cek Invoices (unpaid)
  const inv = db.prepare("SELECT id FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) = 'unpaid' AND qris_amount_unique = ? AND id != ? LIMIT 1")
    .get(amt, excludeInvoiceId);
  if (inv && inv.id) return false;

  // 2. Cek Public Voucher Orders (pending)
  const ord = db.prepare("SELECT id FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status,''))) = ? AND qris_amount_unique = ? AND id != ? LIMIT 1")
    .get('pending', amt, excludeVoucherOrderId);
  if (ord && ord.id) return false;

  // 3. Cek Customer Topup Requests (pending)
  try {
    const topup = db.prepare("SELECT id FROM customer_topup_requests WHERE LOWER(TRIM(COALESCE(status,''))) = ? AND qris_amount_unique = ? AND id != ? LIMIT 1")
      .get('pending', amt, excludeTopupId);
    if (topup && topup.id) return false;
  } catch (_) {}

  // 4. Cek Public Donation Orders (pending)
  try {
    const don = db.prepare("SELECT id FROM public_donation_orders WHERE LOWER(TRIM(COALESCE(status,''))) = ? AND qris_amount_unique = ? AND id != ? LIMIT 1")
      .get('pending', amt, excludeDonationOrderId);
    if (don && don.id) return false;
  } catch (_) {}

  // 5. Cek total pending topup seller (audit17)
  if (agentTopupPendingTotals(opts).includes(amt)) return false;

  // 6. Karantina nominal order kedaluwarsa/batal (QR lama).
  if (isUniqueAmountQuarantined(amt, opts)) return false;

  // 7. Riwayat QR tersebar: nominal QR lama invoice lain tetap
  // milik pemiliknya selama riwayat belum kedaluwarsa.
  if (isQrisHistoryAmountTaken(amt, opts)) return false;

  return true;
}

/**
 * Alokasi kode unik acak/terpilih untuk baseAmount
 */
function allocateUniqueCode(baseAmount, opts = {}) {
  // Audit32: desimal tidak di-floor diam-diam.
  const baseAmt = (typeof baseAmount === 'number' && Number.isSafeInteger(baseAmount)) ? baseAmount
    : (/^\d+$/.test(String(baseAmount ?? '').trim()) ? Number(String(baseAmount).trim()) : NaN);
  if (!Number.isSafeInteger(baseAmt) || baseAmt <= 0 || baseAmt > 100000000) {
    throw new Error('Nominal dasar tidak valid untuk alokasi kode unik.');
  }

  // Bersihkan order kadaluarsa agar slot kosong kembali terbuka.
  // Generate tagihan memakai skipCleanup: alokasi kode tidak boleh
  // memicu notifikasi kedaluwarsa/WA sebagai efek samping generate.
  if (!opts.skipCleanup) cleanupExpiredPendingOrders();

  const excludeInvoiceId = Number(opts.excludeInvoiceId || 0);
  const excludeVoucherOrderId = Number(opts.excludeVoucherOrderId || 0);
  const excludeTopupId = Number(opts.excludeTopupId || 0);
  const excludeDonationOrderId = Number(opts.excludeDonationOrderId || 0);

  // Ambil semua amount unik aktif yang berada dalam rentang [baseAmt + 1, baseAmt + 999]
  const minAmt = baseAmt + 1;
  const maxAmt = baseAmt + 999;
  const occupiedAmounts = new Set();

  try {
    const invRows = db.prepare("SELECT qris_amount_unique FROM invoices WHERE LOWER(TRIM(COALESCE(status,''))) = 'unpaid' AND qris_amount_unique BETWEEN ? AND ? AND id != ?")
      .all(minAmt, maxAmt, excludeInvoiceId);
    for (const r of invRows) if (r.qris_amount_unique) occupiedAmounts.add(Number(r.qris_amount_unique));
  } catch (_) {}

  try {
    const vRows = db.prepare("SELECT qris_amount_unique FROM public_voucher_orders WHERE LOWER(TRIM(COALESCE(status,''))) = ? AND qris_amount_unique BETWEEN ? AND ? AND id != ?")
      .all('pending', minAmt, maxAmt, excludeVoucherOrderId);
    for (const r of vRows) if (r.qris_amount_unique) occupiedAmounts.add(Number(r.qris_amount_unique));
  } catch (_) {}

  try {
    const tRows = db.prepare("SELECT qris_amount_unique FROM customer_topup_requests WHERE LOWER(TRIM(COALESCE(status,''))) = ? AND qris_amount_unique BETWEEN ? AND ? AND id != ?")
      .all('pending', minAmt, maxAmt, excludeTopupId);
    for (const r of tRows) if (r.qris_amount_unique) occupiedAmounts.add(Number(r.qris_amount_unique));
  } catch (_) {}

  try {
    const dRows = db.prepare("SELECT qris_amount_unique FROM public_donation_orders WHERE LOWER(TRIM(COALESCE(status,''))) = ? AND qris_amount_unique BETWEEN ? AND ? AND id != ?")
      .all('pending', minAmt, maxAmt, excludeDonationOrderId);
    for (const r of dRows) if (r.qris_amount_unique) occupiedAmounts.add(Number(r.qris_amount_unique));
  } catch (_) {}

  // Total pending topup seller ikut terpakai (audit17).
  for (const t of agentTopupPendingTotals(opts)) {
    if (t >= minAmt && t <= maxAmt) occupiedAmounts.add(t);
  }

  // Riwayat QR tersebar ikut terpakai (QR lama tidak mati).
  try {
    ensureQrisHistoryTable();
    const hRows = db.prepare(`SELECT amount FROM qris_amount_history
      WHERE amount BETWEEN ? AND ? AND expires_at_ms > ?
        AND invoice_id != ?`)
      .all(minAmt, maxAmt, Date.now(), excludeInvoiceId);
    for (const r of hRows) occupiedAmounts.add(Number(r.amount));
  } catch (_) {}

  // 1. Cek preferredCode terlebih dahulu (jika ada)
  const prefCode = strictUniqueCode44(opts.preferredCode) || 0;
  if (prefCode >= 1 && prefCode <= 999) {
    const prefAmt = baseAmt + prefCode;
    if (!occupiedAmounts.has(prefAmt) && isQrisAmountAvailable(prefAmt, opts)) {
      return { uniqueCode: prefCode, amountUnique: prefAmt };
    }
  }

  // 2. Kumpulkan slot kosong di range utama 1 s/d 499
  const freeCodesPrimary = [];
  for (let c = 1; c <= 499; c++) {
    const testAmt = baseAmt + c;
    if (!occupiedAmounts.has(testAmt)) {
      freeCodesPrimary.push(c);
    }
  }

  const shouldRandomize = opts.randomize !== false; // default true

  if (freeCodesPrimary.length > 0) {
    if (shouldRandomize) {
      const shuffled = [...freeCodesPrimary];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1); // kode unik uang: acak kuat, bukan Math.random
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      for (const code of shuffled) {
        const testAmt = baseAmt + code;
        if (isQrisAmountAvailable(testAmt, opts)) {
          return { uniqueCode: code, amountUnique: testAmt };
        }
      }
    } else {
      for (const code of freeCodesPrimary) {
        const testAmt = baseAmt + code;
        if (isQrisAmountAvailable(testAmt, opts)) {
          return { uniqueCode: code, amountUnique: testAmt };
        }
      }
    }
  }

  // 3. Fallback range 500 s/d 999 jika 1..499 penuh
  const freeCodesFallback = [];
  for (let c = 500; c <= 999; c++) {
    const testAmt = baseAmt + c;
    if (!occupiedAmounts.has(testAmt)) {
      freeCodesFallback.push(c);
    }
  }

  if (freeCodesFallback.length > 0) {
    if (shouldRandomize) {
      const shuffled = [...freeCodesFallback];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1); // kode unik uang: acak kuat, bukan Math.random
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      for (const code of shuffled) {
        const testAmt = baseAmt + code;
        if (isQrisAmountAvailable(testAmt, opts)) {
          return { uniqueCode: code, amountUnique: testAmt };
        }
      }
    } else {
      for (const code of freeCodesFallback) {
        const testAmt = baseAmt + code;
        if (isQrisAmountAvailable(testAmt, opts)) {
          return { uniqueCode: code, amountUnique: testAmt };
        }
      }
    }
  }

  throw new Error('Gagal membuat nominal unik (slot kode 1-999 untuk nominal ini sedang penuh).');
}


/** Baris pending sudah lewat payment_expires_at? (ISO/WIB lokal) */
function isExpiredRow(row, nowMs = Date.now()) {
  const expRaw = String(row?.payment_expires_at || '').trim();
  if (!expRaw) return false;
  const expMs = /Z$|[+-]\d{2}:?\d{2}$/.test(expRaw) ? Date.parse(expRaw)
    : Date.parse(expRaw.replace(' ', 'T') + '+07:00');
  return Number.isFinite(expMs) && expMs <= nowMs;
}
function assertNotExpiredRow(row, label) {
  if (isExpiredRow(row)) {
    throw new Error(label + ' sudah kedaluwarsa; buat pesanan baru.');
  }
}
function strictBase(v, label) {
  const n = (typeof v === 'number' && Number.isSafeInteger(v)) ? v
    : (/^\d+$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : NaN);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 100000000) throw new Error(label);
  return n;
}
/**
 * Pastikan pesanan voucher memiliki QRIS amount unik
 */
function ensureVoucherOrderQrisUnique(order, force = false) {
  const orderId = require('../utils/moneyStatus').strictPositiveId44(order?.id) ?? 0;
  if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new Error('Order ID tidak valid');
  const fresh = (() => { try { return db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(orderId) || order; } catch (_) { return order; } })();
  if (String(fresh?.status || '').trim().toLowerCase() !== 'pending') throw new Error('Hanya pesanan PENDING yang bisa dibuat kode QRIS.');
  assertNotExpiredRow(fresh, 'Pesanan voucher');
  const baseAmount = strictBase(fresh?.price, 'Harga voucher tidak valid');
  const currentAmount = strictInt44(fresh?.qris_amount_unique) || 0;
  const currentCode = strictUniqueCode44(fresh?.qris_unique_code) || 0; // Audit44 #7 kode pecahan dialokasi ulang
  if (!force && currentAmount > 0 && currentCode > 0 && (currentAmount - currentCode === baseAmount)
      && isQrisAmountAvailable(currentAmount, { excludeVoucherOrderId: orderId })) {
    return { uniqueCode: currentCode, amountUnique: currentAmount };
  }
  const { uniqueCode, amountUnique } = allocateUniqueCode(baseAmount, {
    randomize: true, excludeVoucherOrderId: orderId,
    allowQuarantinedAmount: currentAmount || undefined });
  // Nominal lama yang ditimpa dikarantina SEBELUM dibebaskan.
  if (currentAmount > 0 && currentAmount !== amountUnique)
    quarantineUniqueAmount(currentAmount, 'voucher-realloc:' + orderId);
  const upd = db.prepare(`
    UPDATE public_voucher_orders
    SET qris_unique_code = ?, qris_amount_unique = ?,
        qris_assigned_at = COALESCE(qris_assigned_at, (NOW_LOCAL())), updated_at = (NOW_LOCAL())
    WHERE id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'pending'
  `).run(uniqueCode, amountUnique, orderId);
  if (upd.changes !== 1) throw new Error('Pesanan voucher berubah saat dibuat kode QRIS; muat ulang.');
  return { uniqueCode, amountUnique };
}

/**
 * Rencana pelunasan invoice LAIN dari satu pembayaran QRIS gabungan
 * (audit16). Invoice yang cocok nominal uniknya TIDAK diputuskan di
 * sini — jalur lunas invoice cocok tidak berubah. Fungsi murni ini
 * hanya menjawab: invoice lain mana yang TERBUKTI termasuk nominal
 * yang dibayar?
 *
 * Bukti: base = nominal dibayar - kode unik.
 * - base == total invoice cocok + SEMUA invoice lain yang sudah ada
 *   saat QR diterbitkan (created_at <= qris_assigned_at; tanpa cap
 *   waktu terbit, total semua invoice lain saat ini — perilaku lama
 *   untuk data legacy) -> invoice lain itu lunas semua. Invoice yang
 *   terbit SESUDAH QR tidak ikut, walau totalnya kebetulan sama
 *   (komposisi berubah, mis. yang lama dibayar tunai lalu tagihan
 *   baru nominal sama terbit).
 * - base == nominal invoice cocok saja -> hanya invoice cocok
 *   (QR lama satu tagihan; tagihan baru sesudahnya tetap belum
 *   bayar, bukan ikut lunas).
 * - selain itu (total berubah/komposisi tidak terbukti/kode tidak
 *   sah) -> invoice lain DITAHAN, ambiguous=true untuk review admin.
 *   Tidak menebak subset dari kebetulan jumlah.
 */
function planCombinedInvoiceSettlement({ paidAmount, matchedInvoice, otherUnpaidInvoices } = {}) {
  const paid = strictInt44(paidAmount);
  const matched = matchedInvoice || {};
  const matchedAmount = strictInt44(matched.amount);
  const others = (Array.isArray(otherUnpaidInvoices) ? otherUnpaidInvoices : [])
    .filter((o) => o && Number(o.id) > 0 && Number(o.id) !== Number(matched.id));
  const heldAll = others.map((o) => Number(o.id));
  const result = (settleOtherIds, ambiguous, reason, baseAmount, uniqueCode) => ({
    baseAmount: Number.isSafeInteger(baseAmount) ? baseAmount : null,
    uniqueCode: Number.isSafeInteger(uniqueCode) ? uniqueCode : null,
    settleOtherIds,
    heldOtherIds: heldAll.filter((id) => !settleOtherIds.includes(id)),
    ambiguous: Boolean(ambiguous),
    reason,
  });
  // Snapshot komposisi saat QR diterbitkan (qris_snapshot_ids/
  // total): bukti terkuat. QR lama yang nominal/komposisinya
  // sudah berubah (sebagian dibayar tunai, tagihan diganti)
  // TIDAK ditebak subsetnya: invoice lain ditahan + review.
  let snapshotIds = null;
  try {
    const parsed = typeof matched.qris_snapshot_ids === 'string'
      ? JSON.parse(matched.qris_snapshot_ids || 'null')
      : matched.qris_snapshot_ids;
    if (Array.isArray(parsed) && parsed.length &&
        parsed.every((x) => Number.isSafeInteger(Number(x)) && Number(x) > 0)) {
      snapshotIds = [...new Set(parsed.map(Number))];
    }
  } catch (_) { snapshotIds = null; }
  const snapshotTotal = strictInt44(matched.qris_snapshot_total);
  if (!others.length && !(snapshotIds && snapshotIds.length > 1)) {
    return result([], false, 'single_invoice', null, null);
  }
  if (paid === null || paid <= 0 ||
      matchedAmount === null || matchedAmount < 0 ||
      others.some((o) => { const a = strictInt44(o.amount); return a === null || a < 0; })) {
    return result([], true, 'amount_not_integer_safe', null, null);
  }
  // Kode unik: dari baris invoice cocok. Tanpa kode, nominal hanya
  // terbukti untuk invoice cocok bila persis nominalnya (legacy
  // qris_amount_unique kosong yang cocok lewat amount).
  const rawCode = matched.qris_unique_code;
  const hasCode = rawCode !== null && rawCode !== undefined && String(rawCode).trim() !== '';
  const code = hasCode ? (strictUniqueCode44(rawCode) ?? -1) : 0;
  if (hasCode && code < 1) {
    return result([], true, 'unique_code_invalid', null, null);
  }
  const base = paid - code;
  if (!Number.isSafeInteger(base) || base <= 0) {
    return result([], true, 'base_amount_invalid', base, code);
  }
  if (!hasCode && base !== matchedAmount) {
    return result([], true, 'no_unique_code_proof', base, code);
  }
  if (snapshotIds) {
    if (snapshotTotal === null || snapshotTotal !== base) {
      return result([], true, 'qr_snapshot_total_changed', base, code);
    }
    const snapOthers = snapshotIds.filter((id) => id !== Number(matched.id));
    const otherIdSet = new Set(others.map((o) => Number(o.id)));
    if (!snapshotIds.includes(Number(matched.id)) ||
        snapOthers.some((id) => !otherIdSet.has(id))) {
      return result([], true, 'qr_snapshot_composition_changed', base, code);
    }
    const snapSum = matchedAmount + others
      .filter((o) => snapOthers.includes(Number(o.id)))
      .reduce((s, o) => s + strictInt44(o.amount), 0);
    if (snapSum !== base) {
      return result([], true, 'qr_snapshot_amount_changed', base, code);
    }
    return result(snapOthers, false, 'qr_snapshot_match', base, code);
  }
  if (base === matchedAmount) {
    return result([], false, 'matched_only', base, code);
  }
  // Invoice lain yang terbukti ada saat QR diterbitkan. Cap waktu
  // format lokal 'YYYY-MM-DD HH:mm:ss' bisa dibandingkan leksikal;
  // format lain yang tidak terbaca = tidak ada bukti waktu, pakai
  // total semua saat ini (legacy), bukan menebak dari cap rusak.
  const assignedAt = String(matched.qris_assigned_at || '').trim();
  const tsRe = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/;
  let provenOthers = others;
  if (tsRe.test(assignedAt)) {
    const assignedKey = assignedAt.replace('T', ' ').slice(0, 19);
    provenOthers = others.filter((o) => {
      const created = String(o.created_at || '').trim();
      return tsRe.test(created) && created.replace('T', ' ').slice(0, 19) <= assignedKey;
    });
  }
  const provenTotal = matchedAmount +
    provenOthers.reduce((sum, o) => sum + strictInt44(o.amount), 0);
  if (provenOthers.length && base === provenTotal) {
    return result(provenOthers.map((o) => Number(o.id)), false,
      provenOthers.length === others.length ? 'combined_total_match' : 'combined_snapshot_match',
      base, code);
  }
  return result([], true, 'combined_total_changed', base, code);
}

/**
 * Pastikan invoice memiliki QRIS amount unik
 */
function ensureInvoiceQrisUnique(inv, force = false, opts = {}) {
  const invId = require('../utils/moneyStatus').strictPositiveId44(inv?.id) ?? 0;
  if (!Number.isSafeInteger(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');
  const fresh = (() => { try { return db.prepare('SELECT * FROM invoices WHERE id=?').get(invId) || inv; } catch (_) { return inv; } })();
  if (String(fresh?.status || '').trim().toLowerCase() !== 'unpaid') throw new Error('Hanya tagihan BELUM BAYAR yang bisa dibuat kode QRIS.');
  const custId = Number(fresh?.customer_id || 0);
  let baseAmount = strictBase(fresh?.amount, 'Nominal tagihan tidak valid');
  let snapshotIds = [invId];
  if (custId > 0) {
    // Audit32: gabungan hanya tunggakan tertagih (periode <= bulan
    // berjalan WIB) nominal integer positif; periode depan &
    // nominal negatif/desimal tidak ikut menggelembungkan QR.
    // Pengecualian BC28 (opts.campaign): basis = tunggakan s.d.
    // campaign + tagihan bulan depan campaign, persis ringkasan
    // broadcast; dua bulan depan tidak ikut. Nominal invoice
    // (termasuk Januari yang sudah digenerate) tidak diubah.
    const nowJkt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
    const pp = {}; for (const x of nowJkt) pp[x.type] = x.value;
    const curIdx = Number(pp.year) * 12 + Number(pp.month) + 1; // bayar dulu: s.d. bulan depan, sama semua pintu
    const invIdx = Number(fresh.period_year) * 12 + Number(fresh.period_month);
    const camp = opts.campaign || null;
    const campIdx = camp && Number.isSafeInteger(Number(camp.year)) &&
      Number(camp.month) >= 1 && Number(camp.month) <= 12
      ? Number(camp.year) * 12 + Number(camp.month) + 1 : null;
    const maxIdx = campIdx !== null ? campIdx : curIdx;
    if (Number.isFinite(invIdx) && invIdx <= maxIdx) {
      const rows = db.prepare("SELECT id, amount, period_month, period_year FROM invoices WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid' ORDER BY period_year, period_month, id").all(custId);
      let sum = 0;
      const ids = [];
      for (const r of rows) {
        const idx = Number(r.period_year) * 12 + Number(r.period_month);
        const amt = (typeof r.amount === 'number' && Number.isSafeInteger(r.amount)) ? r.amount : NaN;
        if (Number.isFinite(idx) && idx <= maxIdx && Number.isSafeInteger(amt) && amt > 0) {
          sum += amt; ids.push(Number(r.id));
        }
      }
      if (ids.length && !ids.includes(invId))
        throw new Error('Bayar tunggakan s.d. bulan depan dulu; tagihan ini belum masuk basis QR.');
      if (sum > 0 && ids.includes(invId)) {
        baseAmount = sum;
        snapshotIds = ids;
      }
    }
  }
  // Snapshot komposisi QR dicatat agar pembayaran QR lama bisa
  // dibuktikan persis invoice mana saja; komposisi berubah =
  // review, bukan tebakan (planCombinedInvoiceSettlement).
  const writeSnapshot = () => {
    try {
      db.prepare('UPDATE invoices SET qris_snapshot_ids = ?, qris_snapshot_total = ? WHERE id = ?')
        .run(JSON.stringify(snapshotIds), baseAmount, anchorId);
    } catch (_) {
      try {
        db.exec('ALTER TABLE invoices ADD COLUMN qris_snapshot_ids TEXT');
      } catch (_) {}
      try {
        db.exec('ALTER TABLE invoices ADD COLUMN qris_snapshot_total INTEGER');
      } catch (_) {}
      try {
        db.prepare('UPDATE invoices SET qris_snapshot_ids = ?, qris_snapshot_total = ? WHERE id = ?')
          .run(JSON.stringify(snapshotIds), baseAmount, anchorId);
      } catch (_) {}
    }
  };
  if (baseAmount > 100000000) throw new Error('Total tunggakan melebihi batas QRIS; hubungi admin.');
  const anchorId = snapshotIds[0] || invId;
  const anchor = anchorId === invId ? fresh :
    (db.prepare('SELECT * FROM invoices WHERE id=?').get(anchorId) || fresh);
  const clearSiblingQr = (keepAmount) => {
    for (const sid of snapshotIds.slice(1)) {
      const r = db.prepare('SELECT qris_unique_code, qris_amount_unique FROM invoices WHERE id=?').get(sid);
      const amt = strictInt44(r?.qris_amount_unique) || 0;
      const code = strictUniqueCode44(r?.qris_unique_code) || 0;
      if (!amt || amt === keepAmount) continue;
      if (code > 0 && amt > code) recordQrisAmountHistory({ amount: amt, invoiceId: sid,
        customerId: custId, uniqueCode: code, snapshotIds, snapshotTotal: amt - code });
      quarantineUniqueAmount(amt, 'invoice-anchor:' + sid);
      db.prepare(`UPDATE invoices SET qris_unique_code=NULL, qris_amount_unique=NULL,
        qris_snapshot_ids=NULL, qris_snapshot_total=NULL WHERE id=?`).run(sid);
    }
  };
  const currentAmount = strictInt44(anchor?.qris_amount_unique) || 0;
  const currentCode = strictUniqueCode44(anchor?.qris_unique_code) || 0;
  if (!force && currentAmount > 0 && currentCode > 0 && (currentAmount - currentCode === baseAmount)
      && isQrisAmountAvailable(currentAmount, { excludeInvoiceId: anchorId })) {
    try {
      db.prepare('UPDATE invoices SET qris_assigned_at = (NOW_LOCAL()) WHERE id = ? AND (qris_assigned_at IS NULL OR TRIM(qris_assigned_at) = \'\')').run(anchorId);
    } catch (_) {}
    writeSnapshot();
    const chk = db.prepare('SELECT qris_snapshot_ids, qris_snapshot_total FROM invoices WHERE id=?').get(anchorId);
    if (!chk || chk.qris_snapshot_total !== baseAmount || chk.qris_snapshot_ids !== JSON.stringify(snapshotIds))
      throw new Error('Snapshot QR gagal ditulis; QR tidak diterbitkan.');
    recordQrisAmountHistory({ amount: currentAmount, invoiceId: anchorId,
      customerId: custId, uniqueCode: currentCode,
      snapshotIds, snapshotTotal: baseAmount });
    clearSiblingQr(currentAmount);
    return { uniqueCode: currentCode, amountUnique: currentAmount,
      baseAmount, snapshotIds, anchorInvoiceId: anchorId };
  }
  const prefCode = (custId > 0) ? ((custId % 499 === 0) ? 499 : (custId % 499)) : null;
  const { uniqueCode, amountUnique } = allocateUniqueCode(baseAmount, {
    preferredCode: prefCode, randomize: false, excludeInvoiceId: anchorId,
    skipCleanup: !!opts.skipCleanup,
    allowQuarantinedAmount: currentAmount || undefined
  });
  // Anomali 26 Des #3: nominal lama yang ditimpa alokasi ulang
  // dikarantina 3 hari SEBELUM dibebaskan (QR lama).
  if (currentAmount > 0 && currentAmount !== amountUnique)
    quarantineUniqueAmount(currentAmount, 'invoice-realloc:' + anchorId);
  const upd = db.prepare(`
    UPDATE invoices SET qris_unique_code = ?, qris_amount_unique = ?, qris_assigned_at = (NOW_LOCAL())
    WHERE id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid'
  `).run(uniqueCode, amountUnique, anchorId);
  if (upd.changes !== 1) throw new Error('Tagihan berubah saat dibuat kode QRIS; muat ulang.');
  writeSnapshot();
  const chk2 = db.prepare('SELECT qris_snapshot_ids, qris_snapshot_total FROM invoices WHERE id=?').get(anchorId);
  if (!chk2 || chk2.qris_snapshot_total !== baseAmount || chk2.qris_snapshot_ids !== JSON.stringify(snapshotIds))
    throw new Error('Snapshot QR gagal ditulis; QR tidak diterbitkan.');
  recordQrisAmountHistory({ amount: amountUnique, invoiceId: anchorId,
    customerId: custId, uniqueCode, snapshotIds,
    snapshotTotal: baseAmount });
  clearSiblingQr(amountUnique);
  return { uniqueCode, amountUnique, baseAmount, snapshotIds, anchorInvoiceId: anchorId };
}

/**
 * Pastikan topup memiliki QRIS amount unik
 */
function ensureTopupQrisUnique(topup, force = false) {
  const topupId = require('../utils/moneyStatus').strictPositiveId44(topup?.id) ?? 0;
  if (!Number.isSafeInteger(topupId) || topupId <= 0) throw new Error('Top-up ID tidak valid');
  const fresh = (() => { try { return db.prepare('SELECT * FROM customer_topup_requests WHERE id=?').get(topupId) || topup; } catch (_) { return topup; } })();
  if (String(fresh?.status || '').trim().toLowerCase() !== 'pending') throw new Error('Hanya top-up status pending yang bisa dibuat kode QRIS.');
  assertNotExpiredRow(fresh, 'Top-up');
  const custId = Number(fresh?.customer_id || 0);
  const baseAmount = strictBase(fresh?.amount, 'Nominal top-up tidak valid');
  const currentAmount = strictInt44(fresh?.qris_amount_unique) || 0;
  const currentCode = strictUniqueCode44(fresh?.qris_unique_code) || 0; // Audit44 #7 kode pecahan dialokasi ulang
  if (!force && currentAmount > 0 && currentCode > 0 && (currentAmount - currentCode === baseAmount)
      && isQrisAmountAvailable(currentAmount, { excludeTopupId: topupId })) {
    return { uniqueCode: currentCode, amountUnique: currentAmount };
  }
  const prefCode = (custId > 0) ? ((custId % 499 === 0) ? 499 : (custId % 499)) : null;
  const { uniqueCode, amountUnique } = allocateUniqueCode(baseAmount, {
    preferredCode: prefCode, randomize: false, excludeTopupId: topupId,
    allowQuarantinedAmount: currentAmount || undefined
  });
  if (currentAmount > 0 && currentAmount !== amountUnique)
    quarantineUniqueAmount(currentAmount, 'topup-realloc:' + topupId);
  const upd = db.prepare(`
    UPDATE customer_topup_requests
    SET qris_unique_code = ?, qris_amount_unique = ?, qris_assigned_at = (NOW_LOCAL()), updated_at = (NOW_LOCAL())
    WHERE id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'pending'
  `).run(uniqueCode, amountUnique, topupId);
  if (upd.changes !== 1) throw new Error('Top-up berubah saat dibuat kode QRIS; muat ulang.');
  return { uniqueCode, amountUnique };
}

module.exports = {
  strictUniqueCode44, strictInt44,
  cleanupExpiredPendingOrders,
  isQrisAmountAvailable,
  allocateUniqueCode,
  ensureVoucherOrderQrisUnique,
  ensureInvoiceQrisUnique,
  planCombinedInvoiceSettlement,
  ensureTopupQrisUnique,
  agentTopupPendingTotals, assertNotExpiredRow, isExpiredRow,
  isUniqueAmountQuarantined, quarantineUniqueAmount,
  recordQrisAmountHistory, findQrisHistoryCandidates,
  isQrisHistoryAmountTaken, QRIS_HISTORY_TTL_MS,
  UNIQUE_AMOUNT_QUARANTINE_MS,
  VOUCHER_ORDER_EXPIRY_MS,
  TOPUP_ORDER_EXPIRY_MS
};
