'use strict';
/** Audit32: reversal refund/chargeback, verifikasi manual atomik,
 * bayar tagihan pakai saldo pelanggan. Semua sekali saja (klaim
 * money_reversals / status bersyarat), saldo tak negatif diam-diam:
 * kekurangan dicatat money_debts + review admin. */
const crypto = require('crypto');
const core = require('./moneyAudit32Service');
const { strictMoney, moneyError, tableExists, hasCol } = core;

function audit(db, entry) {
  try {
    const r = require('./auditTrailService').logAuditTrail(entry);
    if (r === false) throw new Error('audit gagal');
  } catch (e) {
    if (e && e.message === 'audit gagal') throw e;
    // Fixture tanpa tabel audit: antrean review/reversal tetap bukti.
  }
}
function deductBalance(db, table, id, amount) {
  const row = db.prepare(`SELECT balance FROM ${table} WHERE id=?`).get(id);
  if (!row) throw moneyError('Pemilik saldo tidak ditemukan.', 404);
  const before = strictMoney(row.balance, { min: 0, max: Number.MAX_SAFE_INTEGER });
  if (before === null) throw moneyError('Saldo belum terbaca utuh; reversal ditahan review admin.', 409);
  const deducted = Math.min(before, amount);
  const after = before - deducted;
  const upd = db.prepare(`UPDATE ${table} SET balance=? WHERE id=? AND balance=?`).run(after, id, before);
  if (upd.changes !== 1) throw moneyError('Saldo berubah bersamaan; reversal dibatalkan.', 409);
  return { before, after, deducted, shortfall: amount - deducted };
}
/* Audit38 integrasi: alasan Money Review tampil Bahasa
   Indonesia, bukan kode mentah kind/status server. */
const ENTITY_LABEL38 = { invoice: 'tagihan', customer_topup: 'topup saldo pelanggan',
  agent_topup: 'topup seller', voucher_order: 'pesanan voucher', donation: 'donasi' };
const STATUS_LABEL38 = { unpaid: 'belum lunas', pending: 'menunggu',
  refunded: 'sudah dikembalikan', expired: 'kedaluwarsa', failed: 'gagal',
  cancelled: 'dibatalkan', canceled: 'dibatalkan', paid: 'lunas', lunas: 'lunas', success: 'lunas',
  fulfilling: 'sedang dibuat', fulfilled: 'sudah terbit' };
function entityLabel38(kind) { return ENTITY_LABEL38[kind] || 'transaksi'; }
function statusLabel38(status) {
  const s = String(status || '').trim().toLowerCase();
  return STATUS_LABEL38[s] || 'belum lunas';
}
function recordDebt(db, ownerType, ownerId, amount, reason, dedupeKey) {
  if (!(amount > 0)) return null;
  try {
    const r = db.prepare(`INSERT INTO money_debts (owner_type, owner_id, amount, reason, dedupe_key) VALUES (?,?,?,?,?)`)
      .run(ownerType, String(ownerId), amount, reason, dedupeKey);
    return r.lastInsertRowid;
  } catch (_) { return null; }
}

/**
 * Anomali 26 Des #2: refund/chargeback yang mendahului callback
 * lunas tercatat money_reversals status 'review'. Callback/
 * pelunasan berikutnya untuk order yang sama TIDAK boleh
 * mengkredit bersih diam-diam (dana sudah dikembalikan gateway
 * tetapi invoice/saldo/voucher ikut lunas). Guard ini menahan
 * pelunasan + antrean Money Review mendesak + alert admin;
 * admin menyelesaikan review (refund memang sah -> entitas
 * tetap belum lunas; refund keliru -> selesaikan review lalu
 * pelunasan boleh diulang). Refund yang dikirim ulang sesudah
 * entitas lunas tetap memproses reversal sungguhan (reclaim).
 */
function pendingReversalReview(dbIn, { kind, entityId, orderId } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  const eid = require('../utils/moneyStatus').strictPositiveId44(entityId) ?? 0;
  if (!kind || !Number.isSafeInteger(eid) || eid <= 0) return null;
  let rows = [];
  try {
    rows = db.prepare(`SELECT * FROM money_reversals
      WHERE entity_type=? AND entity_id=?
        AND LOWER(TRIM(COALESCE(status,'')))='review'
      ORDER BY id DESC`).all(String(kind), String(eid));
  } catch (_) { return null; }
  const wantedOrder = String(orderId || '').trim();
  for (const row of rows) {
    const rowOrder = String(row.order_id || '').trim();
    // Order sama persis; order pelunasan tidak diketahui =
    // konservatif cocok semua review entitas ini.
    if (!wantedOrder || !rowOrder || rowOrder === wantedOrder) return row;
  }
  return null;
}
function guardPaidAgainstPendingReversal(dbIn, { kind, entityId, orderId, amount } = {}) {
  const db = core.getDb(dbIn);
  const pending = pendingReversalReview(db, { kind, entityId, orderId });
  if (!pending) return { blocked: false, reversal: null };
  const eid = Number(entityId);
  try {
    core.queueReviewAndAlert(db, {
      kind: 'refund_pending_paid_blocked', entityType: kind, entityId: eid,
      orderId: pending.order_id || orderId || '',
      amount: Number(pending.amount) || amount || 0,
      reason: `MENDESAK: refund/chargeback gateway untuk ${entityLabel38(kind)} #${eid} ` +
        `sebesar Rp ${Number(pending.amount || 0).toLocaleString('id-ID')} masuk SEBELUM lunas ` +
        `dan masih review, tetapi pelunasan order yang sama datang. Pelunasan DITAHAN ` +
        `(tidak dikredit bersih) agar dana refund tidak dobel lunas. Periksa gateway: ` +
        `bila refund sah biarkan belum lunas; bila refund keliru selesaikan review ini ` +
        `lalu ulangi pelunasan.`,
      dedupeKey: `refund-pending-paid:${kind}:${eid}:${pending.order_id || orderId || ''}` });
  } catch (_) { /* penahanan tetap berlaku walau antre alert gagal */ }
  return { blocked: true, reversal: pending };
}

function reverseGatewayPayment(dbIn, { kind, entityId, orderId, amount, gateway, reason, actor } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  require('./moneyAudit34Service').assertNotMaintenance(db, 'refund gateway');
  try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
  const amt = strictMoney(amount, { min: 1 });
  const eid = require('../utils/moneyStatus').strictPositiveId44(entityId) ?? 0; // Audit44 #7
  if (!kind || !Number.isSafeInteger(eid) || eid <= 0 || amt === null)
    throw moneyError('Data reversal tidak valid (jenis/id/nominal).', 400);
  const reversalKey = `refund:${kind}:${eid}:${String(orderId || '')}`;
  // Audit34 S15: refund wajib persis jumlah terkredit (dasar +
  // kode unik); selisih = Money Review, tidak dibalik sebagian.
  try {
    const tableByKind = { invoice: 'invoices', customer_topup: 'customer_topup_requests',
      agent_topup: 'agent_topup_requests', voucher_order: 'public_voucher_orders',
      donation: 'public_donation_orders' };
    const tbl = tableByKind[kind];
    if (tbl && tableExists(db, tbl)) {
      const row0 = db.prepare(`SELECT * FROM ${tbl} WHERE id=?`).get(eid);
      if (row0) {
        let payloadTotal = null;
        try { const pl = typeof row0.payment_payload === 'string'
          ? JSON.parse(row0.payment_payload || '{}') : (row0.payment_payload || {});
          payloadTotal = pl.total_amount ?? pl.credit_amount ?? null; } catch (_) {}
        const base43 = strictMoney(row0.amount ?? row0.price, { min: 1 });
        const code43 = strictMoney(row0.qris_unique_code, { min: 0 }) || 0;
        let credited;
        if (kind === 'agent_topup' || kind === 'customer_topup') {
          credited = require('./moneyAudit35Service').topupCreditedAmount(row0);
        } else if (payloadTotal !== null && payloadTotal !== undefined) {
          const total43 = strictMoney(payloadTotal, { min: 1 });
          credited = total43 !== null && base43 !== null &&
            (total43 === base43 || (code43 >= 1 && code43 <= 999 &&
              total43 === base43 + code43)) ? total43 : null;
        } else if (row0.qris_amount_unique !== null &&
            row0.qris_amount_unique !== undefined &&
            row0.qris_amount_unique !== '') {
          const qris43 = strictMoney(row0.qris_amount_unique, { min: 1 });
          credited = qris43 !== null && base43 !== null &&
            code43 >= 1 && code43 <= 999 && qris43 === base43 + code43
            ? qris43 : null;
        } else if (base43 !== null && code43 >= 1 && code43 <= 999) {
          // Audit43 integrasi: sama topupCreditedAmount — kode
          // unik tersimpan tanpa total eksplisit berarti nominal
          // penuh dasar+kode; refund dasar saja masuk review,
          // bukan dibalik sebagian menyisakan kode unik.
          credited = base43 + code43;
        } else credited = base43;
        const decision = require('./moneyAudit34Service').refundAmountDecision({
          creditedAmount: credited, refundAmount: amt,
          baseAmount: row0.amount ?? row0.price, uniqueCode: row0.qris_unique_code || 0 });
        if (decision.action === 'review') {
          // Audit41: nominal terkredit TIDAK terbaca (credited
          // null) juga review; dulu syarat credited!==null membuat
          // refund tetap dibalik penuh tanpa bukti nominal kredit.
          try {
            core.queueReviewAndAlert(db, { kind: 'gateway_refund_amount_mismatch',
              entityType: kind, entityId: eid, orderId, amount: amt,
              reason: (decision.message || 'Nominal refund perlu review.') +
                (credited === null
                  ? ` Nominal terkredit tidak terbaca, refund Rp ${amt.toLocaleString('id-ID')}.`
                  : ` TerkREDIT Rp ${credited.toLocaleString('id-ID')}, refund Rp ${amt.toLocaleString('id-ID')}.`),
              dedupeKey: reversalKey + ':amount-review' });
          } catch (_) { /* keputusan review tetap berlaku */ }
          return { duplicate: false, changes: 0, review: true, reversalKey, decision };
        }
      }
    }
  } catch (e) { if (e && e.statusCode) throw e; }
  let out = null;
  db.transaction(() => {
    let claim;
    try {
      claim = db.prepare(`INSERT INTO money_reversals (reversal_key, kind, entity_type, entity_id, order_id, amount, status, detail_json)
        VALUES (?,?,?,?,?,?,'processing',?)`).run(reversalKey, 'gateway_refund', kind, String(eid),
        String(orderId || ''), amt, JSON.stringify({ gateway: gateway || '', reason: reason || '' }));
    } catch (e) {
      if (!/unique|constraint/i.test(String(e.message))) throw e;
      // Refund yang mendahului callback lunas tercatat 'review'
      // (belum ada yang dibalik). Itu BUKAN duplicate terkunci:
      // pengiriman ulang sesudah entitas lunas wajib memproses
      // reversal sungguhan. Klaim ulang atomik hanya dari
      // status review; done/processing tetap duplicate.
      const prev = db.prepare('SELECT id, status FROM money_reversals WHERE reversal_key=?')
        .get(reversalKey);
      const reclaim = prev && String(prev.status || '') === 'review'
        ? db.prepare(`UPDATE money_reversals SET status='processing', amount=?
            WHERE id=? AND status='review'`).run(amt, prev.id)
        : { changes: 0 };
      if (reclaim.changes !== 1) {
        out = { duplicate: true, changes: 0, reversalKey }; return;
      }
      claim = { lastInsertRowid: prev.id, changes: 1, reclaimedReview: true };
    }
    // Audit38 #1: ledger negatif HANYA bila transisi nyata dari
    // status lunas/terbayar terjadi di panggilan ini. Entitas
    // belum lunas / sudah refunded / status lain = review saja,
    // tanpa ledger (dulu ledger -amt tetap dicatat dan berulang
    // tiap orderId callback berbeda).
    const detail = { kind, entityId: eid, amount: amt, deducted: 0, shortfall: 0, debtId: null,
      transitioned: false, ledgerRecorded: false };
    const actorObj = actor && actor.name ? { type: 'gateway', ...actor } : { type: 'gateway', name: `Gateway ${gateway || ''}`.trim() };
    const why = String(reason || 'Refund/chargeback gateway').slice(0, 400);

    if (kind === 'invoice') {
      const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(eid);
      if (!inv) throw moneyError('Tagihan reversal tidak ditemukan.', 404);
      if (['paid', 'lunas'].includes(String(inv.status || '').trim().toLowerCase())) {
        detail.originalPaidAt = inv.paid_at || null;
        detail.originalPaidBy = inv.paid_by_name || null;
        // Audit40 #1: kode unik QRIS TERBUKTI (notif cocok)
        // dicatat di detail reversal sebelum markAsUnpaid
        // membersihkan qris_paid_notif_id/paid_at, agar laporan
        // kas periode lunas awal tetap menghitung kode unik di
        // komponen qris_unique (bukan hilang/dobel kurang).
        // Audit43 #1: kode unik terbukti dari notif cocok, bukti
        // manual approved, ATAU refund gateway nominal penuh
        // dasar+kode itu sendiri. Tanpa ini kas periode lunas
        // awal kehilangan kode unik sedangkan ledger refund
        // menguranginya penuh (kas minus sebesar kode).
        if ((inv.qris_paid_notif_id ||
            String(inv.proof_status || '').trim().toLowerCase() === 'approved' ||
            amt === Number(inv.amount) + Number(inv.qris_unique_code)) &&
            Number(inv.qris_unique_code) >= 1 &&
            Number(inv.qris_unique_code) <= 999) {
          detail.qrisUniqueCode = Number(inv.qris_unique_code);
          detail.qrisAmountUnique = Number(inv.qris_amount_unique) || null;
        }
        // markAsUnpaid: actor+alasan+audit+reversal saldo seller atomik.
        const billing = require('./billingService');
        const r = billing.markAsUnpaid(eid, actorObj, why);
        detail.sellerReversal = r.reversal || null;
        detail.invoiceReopened = true;
        detail.transitioned = true;
      } else {
        detail.invoiceReopened = false;
        core.queueReview(db, { kind: 'refund_invoice_not_paid', entityType: kind, entityId: eid, orderId, amount: amt,
          reason: `Pengembalian dana gerbang pembayaran untuk tagihan berstatus ${statusLabel38(inv.status)}; tidak ada lunas yang dibalik, periksa manual.`,
          dedupeKey: `refund-review:${kind}:${eid}:not-paid` });
      }
    } else if (kind === 'customer_topup') {
      const row = db.prepare('SELECT * FROM customer_topup_requests WHERE id=?').get(eid);
      if (!row) throw moneyError('Topup pelanggan tidak ditemukan.', 404);
      const claimRow = db.prepare(`UPDATE customer_topup_requests SET status='refunded', updated_at=(NOW_LOCAL())
        WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success')`).run(eid); // Audit45 #4
      if (claimRow.changes === 1) {
        detail.transitioned = true;
        const credited35 = require('./moneyAudit35Service').topupCreditedAmount(row) || amt;
        detail.creditedAmount = credited35;
        const d = deductBalance(db, 'customers', row.customer_id, Math.min(amt, credited35));
        Object.assign(detail, d);
        detail.debtId = recordDebt(db, 'customer', row.customer_id, d.shortfall,
          'Refund topup melebihi saldo tersisa (saldo sudah terpakai)', reversalKey + ':debt');
        if (d.deducted > 0) {
          db.prepare(`INSERT INTO customer_topup_requests (customer_id, amount, payment_gateway, payment_order_id, payment_reference, payment_payload, status, paid_at, created_at, updated_at)
            VALUES (?,?, 'REFUND_REVERSAL', ?, ?, ?, 'paid', (NOW_LOCAL()), (NOW_LOCAL()), (NOW_LOCAL()))`)
            .run(row.customer_id, -d.deducted, 'REV-' + reversalKey.slice(0, 60), why,
              JSON.stringify({ reversalKey, before: d.before, after: d.after, shortfall: d.shortfall }));
        }
      } else detail.alreadyNotPaid = row.status;
    } else if (kind === 'agent_topup') {
      const row = db.prepare('SELECT * FROM agent_topup_requests WHERE id=?').get(eid);
      if (!row) throw moneyError('Topup seller tidak ditemukan.', 404);
      const claimRow = db.prepare(`UPDATE agent_topup_requests SET status='refunded', updated_at=(NOW_LOCAL())
        WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success')`).run(eid); // Audit45 #4
      if (claimRow.changes === 1) {
        detail.transitioned = true;
        const credit = require('./moneyAudit35Service').topupCreditedAmount(row) || amt;
        detail.creditedAmount = credit;
        const d = deductBalance(db, 'agents', row.agent_id, Math.min(amt, credit));
        Object.assign(detail, d);
        detail.debtId = recordDebt(db, 'agent', row.agent_id, d.shortfall,
          'Refund topup seller melebihi saldo tersisa (saldo sudah terpakai)', reversalKey + ':debt');
        if (tableExists(db, 'agent_transactions')) {
          db.prepare(`INSERT INTO agent_transactions (agent_id, type, amount_invoice, amount_buy, amount_sell, fee, balance_before, balance_after, note, created_at)
            VALUES (?, 'topup_reversal', ?, ?, ?, 0, ?, ?, ?, (NOW_LOCAL()))`)
            .run(row.agent_id, credit, d.deducted, credit, d.before, d.after,
              `Reversal refund topup #${eid} [${reversalKey}]: ${why}`);
        }
      } else detail.alreadyNotPaid = row.status;
    } else if (kind === 'voucher_order') {
      const row = db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(eid);
      if (!row) throw moneyError('Order voucher tidak ditemukan.', 404);
      const claimRow = db.prepare(`UPDATE public_voucher_orders SET status='refunded', updated_at=(NOW_LOCAL())
        WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */`).run(eid);
      detail.voucherRevoked = claimRow.changes === 1;
      detail.transitioned = claimRow.changes === 1;
      if (!detail.transitioned) detail.alreadyNotPaid = row.status;
      if (claimRow.changes === 1 && row.voucher_code) {
        // Pencabutan user MikroTik dilakukan pemanggil (jaringan);
        // antrean persisten memastikan tidak hilang bila gagal.
        core.queueReview(db, { kind: 'voucher_revoke_mikrotik', entityType: kind, entityId: eid, orderId, amount: amt,
          reason: `Voucher order #${eid} direfund; hapus/nonaktifkan user MikroTik kode order ini dan verifikasi.`,
          payload: { routerId: row.router_id || null, profile: row.profile_name || '' },
          dedupeKey: reversalKey + ':mikrotik' });
        detail.needsMikrotikRevoke = true;
      }
      // Audit42 #1: seller HANYA didebit bila asal voucher
      // terbukti persis dari order publik: kode sama + router
      // sama + profile sama + nominal jual sama + kandidat
      // tunggal. Kode sama saja bisa milik router/profile/
      // seller lain; tanpa bukti persis = Money Review, saldo
      // seller mana pun tidak disentuh.
      if (claimRow.changes === 1 && tableExists(db, 'agent_transactions') && row.voucher_code) {
        const candidates42 = db.prepare(`SELECT * FROM agent_transactions
          WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale'
            AND voucher_code=? ORDER BY id ASC`).all(row.voucher_code);
        const orderPrice42 = strictMoney(row.price, { min: 0 });
        const proven42 = candidates42.filter((tx) =>
          row.router_id !== null && row.router_id !== undefined &&
          Number(tx.router_id) === Number(row.router_id) &&
          String(row.profile_name || '').trim() !== '' &&
          String(tx.profile_name || '').trim().toLowerCase() ===
            String(row.profile_name || '').trim().toLowerCase() &&
          orderPrice42 !== null &&
          strictMoney(tx.amount_sell, { min: 0 }) === orderPrice42);
        const tx = proven42.length === 1 ? proven42[0] : null;
        if (!tx && candidates42.length) {
          detail.sellerDebitSkipped = {
            reason: proven42.length > 1 ? 'kandidat seller ambigu'
              : 'bukti router/profile/nominal asal tidak cocok persis',
            candidateCount: candidates42.length,
            provenCount: proven42.length };
          core.queueReview(db, { kind: 'voucher_refund_seller_unproven',
            entityType: kind, entityId: eid, orderId, amount: amt,
            reason: 'Refund voucher publik: transaksi seller berkode sama ditemukan tetapi asal router/profile/nominal tidak terbukti persis/tunggal, jadi saldo seller TIDAK didebit. Periksa asal voucher manual sebelum debit seller mana pun.',
            payload: { routerId: row.router_id || null,
              profile: row.profile_name || '',
              candidateCount: candidates42.length,
              provenCount: proven42.length },
            dedupeKey: reversalKey + ':seller-unproven' });
        }
        if (tx && !db.prepare(`SELECT id FROM agent_transactions
            WHERE LOWER(TRIM(COALESCE(type,'')))='voucher_sale_reversal'
              AND note LIKE ?`)
          .get('%[reversal-tx:' + Number(tx.id) + ']%')) {
          const cost = strictMoney(tx.amount_buy, { min: 0 });
          if (cost === null) {
            detail.sellerDebitSkipped = {
              reason: 'nominal beli seller tidak terbaca', txId: tx.id };
            core.queueReview(db, { kind: 'voucher_refund_seller_unproven',
              entityType: kind, entityId: eid, orderId, amount: amt,
              reason: 'Refund voucher publik: asal seller terbukti tetapi nominal beli tidak terbaca utuh, jadi saldo seller TIDAK didebit. Periksa manual.',
              dedupeKey: reversalKey + ':seller-cost-unreadable' });
          }
          if (cost !== null && cost > 0) {
            const d = deductBalance(db, 'agents', tx.agent_id, cost);
            detail.sellerDebit = { agentId: tx.agent_id, ...d };
            detail.debtId = recordDebt(db, 'agent', tx.agent_id, d.shortfall,
              'Refund voucher seller melebihi saldo tersisa', reversalKey + ':seller-debt');
            db.prepare(`INSERT INTO agent_transactions (agent_id, type, router_id, profile_name, voucher_code, amount_invoice, amount_buy, amount_sell, fee, balance_before, balance_after, note, created_at)
              VALUES (?, 'voucher_sale_reversal', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()))`)
              .run(tx.agent_id, tx.router_id || null, tx.profile_name || '', row.voucher_code,
                tx.amount_invoice || 0, cost, tx.amount_sell || 0, tx.fee || 0, d.before, d.after,
                `Reversal refund voucher [reversal-tx:${tx.id}]: ${why}`);
          }
        }
      }
    } else if (kind === 'donation') {
      if (tableExists(db, 'public_donation_orders')) {
        // Audit44 #4: donasi legacy lunas/success sama-sama
        // uang masuk (kas menghitung ketiganya); refund wajib
        // mentransisikannya sekali, bukan review-only selamanya
        // sementara kas donasi tetap tercatat.
        const r = db.prepare(`UPDATE public_donation_orders SET status='refunded', updated_at=(NOW_LOCAL())
          WHERE id=? AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas','success')`).run(eid);
        detail.donationRefunded = r.changes === 1;
        detail.transitioned = r.changes === 1;
        if (!detail.transitioned) {
          const cur38 = db.prepare('SELECT status FROM public_donation_orders WHERE id=?').get(eid);
          detail.alreadyNotPaid = cur38 ? cur38.status : 'tidak ditemukan';
        }
      }
    } else {
      throw moneyError('Jenis reversal tidak dikenal: ' + kind, 400);
    }

    // Audit34 T11/S15 + Audit38 #1: ledger kas riil negatif
    // periode refund HANYA sesudah transisi nyata, dedupe per
    // ENTITAS (bukan per orderId callback) agar callback refund
    // berulang dengan order berbeda tidak mengurangi kas lagi.
    // Selain transisi nyata: antre Money Review (dedupe per
    // entitas) tanpa ledger sama sekali.
    if (detail.transitioned) {
      try {
        const led38 = require('./moneyAudit34Service').recordCashLedger(db, {
          kind: 'refund_' + kind, amount: -amt, entityType: kind, entityId: eid,
          dedupeKey: 'cash:refund:' + kind + ':' + eid,
          note: 'Refund gateway ' + kind + ' #' + eid });
        detail.ledgerRecorded = Boolean(led38 && led38.recorded);
        detail.ledgerDuplicate = Boolean(led38 && led38.duplicate);
      } catch (_) {}
    } else if (kind !== 'invoice') {
      // Invoice belum lunas sudah diantre di cabangnya di atas.
      detail.reviewOnly = true;
      core.queueReview(db, { kind: 'refund_entity_not_paid', entityType: kind,
        entityId: eid, orderId, amount: amt,
        reason: `Pengembalian dana gerbang pembayaran untuk ${entityLabel38(kind)} #${eid} berstatus ${statusLabel38(detail.alreadyNotPaid)}; tidak ada pembayaran lunas yang dibalik, kas tidak dikurangi, periksa manual.`,
        dedupeKey: `refund-review:${kind}:${eid}:not-paid` });
    } else {
      detail.reviewOnly = true;
    }
    // Audit38 #1: review-only bukan 'done' — laporan yang
    // menjumlah reversal done tidak boleh menghitung refund
    // entitas belum lunas sebagai pengurang/tambah-balik kas.
    db.prepare(`UPDATE money_reversals SET status=?, detail_json=? WHERE id=?`)
      .run(detail.transitioned ? 'done' : 'review',
        JSON.stringify(detail).slice(0, 4000), claim.lastInsertRowid);
    if (detail.transitioned) {
      // Antrean review "refund mendahului lunas" selesai oleh
      // reversal ini; jangan menggantung pending selamanya.
      try { db.prepare(`UPDATE money_review_queue
        SET status='resolved', resolved_at=(NOW_LOCAL()),
          resolved_by='Sistem refund gateway',
          resolution='Refund diproses sesudah entitas lunas; reversal selesai.'
        WHERE dedupe_key=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`)
        .run(`refund-review:${kind}:${eid}:not-paid`); } catch (_) {}
    }
    audit(db, { action: 'GATEWAY_REFUND_REVERSAL', entity_type: kind, entity_id: String(eid),
      actor_type: actorObj.type || 'gateway', actor_name: actorObj.name,
      details: { orderId: orderId || '', amount: amt, reason: why, detail } });
    out = { duplicate: false, changes: detail.transitioned ? 1 : 0,
      review: !detail.transitioned, reversalKey, detail };
  })();
  if (out && !out.duplicate && out.review) {
    // Anomali 26 Des #2: refund mendahului lunas WAJIB alert
    // admin saat itu juga (dulu hanya antre review diam-diam).
    // Dedupe sama dengan antrean review-nya: kirim ulang refund
    // yang sama (duplicate) tidak mengalert lagi.
    try {
      core.alertAdminReview(db, {
        kind: 'refund_before_paid', entityType: kind, entityId: eid, orderId,
        amount: amt,
        reason: `Refund/chargeback gateway Rp ${amt.toLocaleString('id-ID')} untuk ` +
          `${entityLabel38(kind)} #${eid} masuk SEBELUM entitas lunas ` +
          `(status ${statusLabel38(out.detail && out.detail.alreadyNotPaid)}). ` +
          `Belum ada yang dibalik; pelunasan order ini berikutnya akan ditahan ` +
          `review mendesak, tidak dikredit bersih. Periksa gateway sekarang.`,
        dedupeKey: `refund-review:${kind}:${eid}:not-paid` });
    } catch (_) {}
  }
  if (out && !out.duplicate && out.detail && out.detail.transitioned) {
    core.queueReviewAndAlert(db, { kind: 'gateway_refund_done', entityType: kind, entityId: eid, orderId, amount: amt,
      reason: `Pengembalian dana gerbang pembayaran sudah dibalik otomatis (${entityLabel38(kind)} #${eid}).` +
        (out.detail.shortfall > 0 ? ` Saldo sudah terpakai: hutang Rp ${out.detail.shortfall.toLocaleString('id-ID')} tercatat, tindak lanjuti.` : ''),
      dedupeKey: `refund:${kind}:${eid}:alert` });
  }
  return out;
}

/** Verifikasi manual atomik. entityType: agent_topup|customer_topup|invoice|voucher_order */
function decideManualPayment(dbIn, { entityType, entityId, decision, actor, reason } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  require('./moneyAudit34Service').assertNotMaintenance(db, 'verifikasi manual pembayaran');
  try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
  const eid = require('../utils/moneyStatus').strictPositiveId44(entityId) ?? 0; // Audit44 #7
  const approve = decision === 'approve';
  if (!approve && decision !== 'reject') throw moneyError('Keputusan wajib approve/reject.', 400);
  if (!Number.isSafeInteger(eid) || eid <= 0) throw moneyError('ID tidak valid.', 400);
  const actorName = String(actor?.name || '').trim();
  if (!actorName) throw moneyError('Pelaku (actor) wajib tercatat.', 400);
  const why = String(reason || '').trim().slice(0, 500);
  if (!approve && why.length < 3) throw moneyError('Alasan tolak wajib diisi (minimal 3 karakter).', 400);
  if (approve) {
    // Anomali 26 Des #2: approve manual/auto e-wallet juga
    // ditahan bila refund order ini mendahului lunas.
    const guard = guardPaidAgainstPendingReversal(db,
      { kind: entityType, entityId: eid });
    if (guard.blocked) {
      const e = moneyError('Approve ditahan: refund/chargeback order ini masuk sebelum lunas dan masih Money Review mendesak; selesaikan review refund dulu, saldo/tagihan tidak dikredit.', 409);
      e.reversalReview = true; throw e;
    }
  }
  let out = null;
  const runDecide = () => db.transaction(() => {
    if (entityType === 'agent_topup' || entityType === 'customer_topup') {
      const table = entityType === 'agent_topup' ? 'agent_topup_requests' : 'customer_topup_requests';
      const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(eid);
      if (!row) throw moneyError('Pengajuan topup tidak ditemukan.', 404);
      // Audit33 T3: approve hanya jalur manual/bukti submitted.
      // Pending gateway belum bayar TIDAK bisa approve saldo gratis;
      // kredit gateway hanya callback sah. Reject tetap boleh
      // (membatalkan pengajuan, tanpa kredit).
      if (approve) {
        const lane = require('./moneyAudit33Service').classifyTopupLane(row);
        if (!lane.approvable) {
          const e = moneyError('Approve ditolak: ' + lane.reason, 409);
          e.gatewayPending = lane.lane === 'gateway'; e.lane = lane.lane; throw e;
        }
      }
      let amt = strictMoney(row.amount, { min: 1 });
      if (amt === null) throw moneyError('Nominal topup tidak valid.', 409);
      // Kredit konsisten callback: total_amount/credit_amount =
      // amount + kode unik (seller membayar total itu).
      try {
        const pl = typeof row.payment_payload === 'string'
          ? JSON.parse(row.payment_payload || '{}') : (row.payment_payload || {});
        const total = strictMoney(pl.total_amount ?? pl.credit_amount ?? row.qris_amount_unique, { min: 1 });
        const uniqRaw43 = pl.unique_code ?? row.qris_unique_code;
        const uniq = strictMoney(uniqRaw43, { min: 0 }) || 0;
        if (total !== null && (total === amt || total === amt + uniq)) amt = total;
        else if (total === null && uniq >= 1 && uniq <= 999) {
          // Audit43 integrasi: bukti manual approved berkode unik
          // membuktikan nominal penuh (kas qris_unique menghitung
          // kode yang sama); saldo dikredit penuh dasar+kode,
          // bukan dasar saja lalu refund penuh menguranginya.
          amt = amt + uniq;
        }
      } catch (_) {}
      const newStatus = approve ? 'paid' : 'rejected';
      // Auto-approve notifikasi e-wallet (nominal unik cocok)
      // bukan verifikasi manual manusia: label/log wajib jujur.
      const ewalletAuto = approve && String(actor?.type || '')
        .trim().toLowerCase() === 'ewallet';
      if (!approve && row.proof_hash) {
        try { require('./moneyAudit34Service').releaseProofHash(db, {
          hash: row.proof_hash, actor: actorName,
          reason: 'bukti ditolak: ' + (why || 'verifikasi manual') }); } catch (_) {}
      }
      const claim = db.prepare(`UPDATE ${table} SET status=?, paid_at=CASE WHEN ?='paid' THEN (NOW_LOCAL()) ELSE paid_at END,
        updated_at=(NOW_LOCAL()) ${hasCol(db, table, 'proof_status') ? ", proof_status=?" : ''}
        WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`)
        .run(...(hasCol(db, table, 'proof_status')
          ? [newStatus, newStatus, approve ? 'approved' : 'rejected', eid]
          : [newStatus, newStatus, eid]));
      if (claim.changes !== 1) {
        const e = moneyError(`Pengajuan sudah diproses (status ${row.status}); tidak dikredit/ditolak ulang.`, 409);
        e.alreadyDecided = true; throw e;
      }
      let balance = null;
      if (approve) {
        try { require('./moneyAudit35Service').recordTopupCreditAmount(db, table, eid, amt); } catch (_) {}
      }
      if (approve && entityType === 'agent_topup') {
        const agent = db.prepare('SELECT balance FROM agents WHERE id=?').get(row.agent_id);
        if (!agent) throw moneyError('Seller tidak ditemukan.', 404);
        const before = strictMoney(agent.balance, { min: 0, max: Number.MAX_SAFE_INTEGER });
        if (before === null) throw moneyError('Saldo seller belum terbaca utuh.', 409);
        // Audit33 R4: hutang open di-offset dari topup ini dulu.
        const offset = require('./moneyAudit33Service').offsetOpenDebts(db,
          { ownerType: 'agent', ownerId: row.agent_id, creditAmount: amt, actorName });
        const after = before + offset.creditAfterOffset;
        if (db.prepare('UPDATE agents SET balance=? WHERE id=? AND balance=?').run(after, row.agent_id, before).changes !== 1)
          throw moneyError('Saldo seller berubah bersamaan.', 409);
        if (tableExists(db, 'agent_transactions')) {
          const hasSrc35 = hasCol(db, 'agent_transactions', 'source');
          db.prepare(hasSrc35
            ? `INSERT INTO agent_transactions (agent_id, type, amount_invoice, amount_buy, amount_sell, fee, balance_before, balance_after, note, source, created_at)
                VALUES (?, 'topup', ?, ?, ?, 0, ?, ?, ?, ?, (NOW_LOCAL()))`
            : `INSERT INTO agent_transactions (agent_id, type, amount_invoice, amount_buy, amount_sell, fee, balance_before, balance_after, note, created_at)
                VALUES (?, 'topup', ?, ?, ?, 0, ?, ?, ?, (NOW_LOCAL()))`)
            .run(...(hasSrc35
              ? [row.agent_id, amt, amt, amt, before, after,
                (ewalletAuto
                  ? `Topup disetujui otomatis dari notifikasi e-wallet cocok nominal unik #${eid} oleh ${actorName}`
                  : `Topup manual terverifikasi #${eid} oleh ${actorName}`) +
                `${why ? ': ' + why : ''}` +
                (offset.offsetTotal > 0 ? ` | offset hutang Rp ${offset.offsetTotal.toLocaleString('id-ID')}` : ''),
                ewalletAuto ? 'ewallet_auto' : 'manual_verified']
              : [row.agent_id, amt, amt, amt, before, after,
                (ewalletAuto
                  ? `Topup disetujui otomatis dari notifikasi e-wallet cocok nominal unik #${eid} oleh ${actorName}`
                  : `Topup manual terverifikasi #${eid} oleh ${actorName}`) +
                `${why ? ': ' + why : ''}` +
                (offset.offsetTotal > 0 ? ` | offset hutang Rp ${offset.offsetTotal.toLocaleString('id-ID')}` : '')]));
        }
        balance = { before, after };
      }
      if (approve && entityType === 'customer_topup') {
        const cust = db.prepare('SELECT balance FROM customers WHERE id=?').get(row.customer_id);
        if (!cust) throw moneyError('Pelanggan tidak ditemukan.', 404);
        const before = strictMoney(cust.balance ?? 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
        if (before === null) throw moneyError('Saldo pelanggan belum terbaca utuh.', 409);
        const offset = require('./moneyAudit33Service').offsetOpenDebts(db,
          { ownerType: 'customer', ownerId: row.customer_id, creditAmount: amt, actorName });
        const after = before + offset.creditAfterOffset;
        if (db.prepare('UPDATE customers SET balance=? WHERE id=? AND COALESCE(balance,0)=?').run(after, row.customer_id, before).changes !== 1)
          throw moneyError('Saldo pelanggan berubah bersamaan.', 409);
        balance = { before, after };
      }
      audit(db, { action: ewalletAuto ? 'EWALLET_AUTO_TOPUP_APPROVE'
          : (approve ? 'MANUAL_TOPUP_APPROVE' : 'MANUAL_TOPUP_REJECT'), entity_type: entityType,
        entity_id: String(eid), actor_type: actor.type || 'admin', actor_name: actorName,
        details: { amount: amt, reason: why, balance } });
      out = { changes: 1, entityType, entityId: eid, status: newStatus, amount: amt, balance, row,
        ewalletAuto, approvalLabel: ewalletAuto
          ? 'Disetujui otomatis dari notifikasi e-wallet cocok nominal unik'
          : (approve ? 'Diverifikasi manual' : 'Ditolak manual') };
      return;
    }
    if (entityType === 'invoice') {
      const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(eid);
      if (!inv) throw moneyError('Tagihan tidak ditemukan.', 404);
      if (!approve) {
        const claim = hasCol(db, 'invoices', 'proof_status')
          ? db.prepare(`UPDATE invoices SET proof_status='rejected' WHERE id=?
              AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
              AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted','')`).run(eid)
          : { changes: 0 };
        if (!claim.changes) throw moneyError('Bukti bayar tagihan sudah diproses / tagihan tidak unpaid.', 409);
        try { require('./moneyAudit34Service').releaseProofHashForEntity(db, {
          entityType: 'invoice', entityId: eid, actor: actorName,
          reason: 'bukti ditolak: ' + why }); } catch (_) {}
        audit(db, { action: 'MANUAL_PROOF_REJECT', entity_type: 'invoice', entity_id: String(eid),
          actor_type: actor.type || 'admin', actor_name: actorName, details: { reason: why } });
        out = { changes: 1, entityType, entityId: eid, status: 'unpaid', proofStatus: 'rejected' };
        return;
      }
      // Audit33 T3: approve bukti hanya bila bukti submitted.
      if (!String(inv.proof_url || '').trim() ||
          !['pending', 'submitted'].includes(String(inv.proof_status || '').trim().toLowerCase()))
        throw moneyError('Approve ditolak: bukti bayar tagihan belum submitted.', 409);
      if (hasCol(db, 'invoices', 'proof_status')) {
        const claim = db.prepare(`UPDATE invoices SET proof_status='approved' WHERE id=?
          AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
          AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted')`).run(eid);
        if (!claim.changes) throw moneyError('Bukti bayar tagihan sudah diproses / tagihan tidak unpaid.', 409);
      }
      const billing = require('./billingService');
      const paid = billing.markAsPaid(eid, `Manual terverifikasi ${actorName}`,
        'Bukti bayar diverifikasi manual' + (why ? ': ' + why : ''),
        { type: actor.type || 'admin', name: actorName });
      if (!paid.changes) throw moneyError(paid.alreadyPaid ? 'Tagihan sudah lunas; tidak dilunaskan ulang.' : (paid.error || 'Pelunasan gagal.'), 409);
      audit(db, { action: 'MANUAL_PROOF_APPROVE', entity_type: 'invoice', entity_id: String(eid),
        actor_type: actor.type || 'admin', actor_name: actorName, details: { reason: why, amount: inv.amount } });
      out = { changes: 1, entityType, entityId: eid, status: 'paid', amount: inv.amount };
      return;
    }
    if (entityType === 'voucher_order') {
      const row = db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(eid);
      if (!row) throw moneyError('Order voucher tidak ditemukan.', 404);
      if (approve && (!String(row.proof_url || '').trim() ||
          !['pending', 'submitted'].includes(String(row.proof_status || '').trim().toLowerCase())))
        throw moneyError('Approve ditolak: bukti bayar voucher belum submitted (order gateway menunggu callback).', 409);
      const newStatus = approve ? 'paid' : 'cancelled';
      const claim = db.prepare(`UPDATE public_voucher_orders SET status=?,
        paid_at=CASE WHEN ?='paid' THEN (NOW_LOCAL()) ELSE paid_at END, updated_at=(NOW_LOCAL())
        ${hasCol(db, 'public_voucher_orders', 'proof_status') ? ', proof_status=?' : ''}
        WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`)
        .run(...(hasCol(db, 'public_voucher_orders', 'proof_status')
          ? [newStatus, newStatus, approve ? 'approved' : 'rejected', eid]
          : [newStatus, newStatus, eid]));
      if (claim.changes !== 1) throw moneyError(`Order voucher sudah diproses (status ${row.status}).`, 409);
      if (!approve) { try { require('./moneyAudit34Service').releaseProofHashForEntity(db, {
        entityType: 'voucher_order', entityId: eid, actor: actorName,
        reason: 'bukti ditolak: ' + why }); } catch (_) {} }
      audit(db, { action: approve ? 'MANUAL_PROOF_APPROVE' : 'MANUAL_PROOF_REJECT', entity_type: 'voucher_order',
        entity_id: String(eid), actor_type: actor.type || 'admin', actor_name: actorName,
        details: { reason: why, amount: row.price } });
      out = { changes: 1, entityType, entityId: eid, status: newStatus, amount: row.price,
        needsFulfillment: approve, row };
      return;
    }
    throw moneyError('Jenis verifikasi manual tidak dikenal: ' + entityType, 400);
  })();
  try { require('./billingService').withDeferredPaidEffects(runDecide); }
  catch (e) { if (e && /withDeferredPaidEffects/.test(String(e.message))) runDecide(); else throw e; }
  return out;
}

/** Bayar tagihan pakai saldo pelanggan, atomik, sekali. */
function payInvoiceWithCustomerBalance(dbIn, { customerId, invoiceId, actor } = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  require('./moneyAudit34Service').assertNotMaintenance(db, 'bayar tagihan pakai saldo');
  const cid = require('../utils/moneyStatus').strictPositiveId44(customerId); // Audit46 #7
  const iid = require('../utils/moneyStatus').strictPositiveId44(invoiceId);
  if (cid === null || iid === null)
    throw moneyError('ID pelanggan/tagihan tidak valid.', 400);
  let out = null;
  const runPayBalance = () => db.transaction(() => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(iid);
    if (!inv) throw moneyError('Tagihan tidak ditemukan.', 404);
    if (Number(inv.customer_id) !== cid) throw moneyError('Tagihan bukan milik pelanggan ini.', 403);
    if (String(inv.status || '').trim().toLowerCase() !== 'unpaid')
      throw moneyError('Tagihan tidak berstatus belum bayar.', 409);
    const amt = strictMoney(inv.amount, { min: 1 });
    if (amt === null) throw moneyError('Nominal tagihan tidak valid.', 409);
    const cust = db.prepare('SELECT id, name, balance FROM customers WHERE id=?').get(cid);
    if (!cust) throw moneyError('Pelanggan tidak ditemukan.', 404);
    const before = strictMoney(cust.balance ?? 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    if (before === null) throw moneyError('Saldo pelanggan belum terbaca utuh.', 409);
    if (before < amt) throw moneyError(`Saldo tidak cukup (saldo Rp ${before.toLocaleString('id-ID')}, tagihan Rp ${amt.toLocaleString('id-ID')}).`, 409);
    const after = before - amt;
    if (db.prepare('UPDATE customers SET balance=? WHERE id=? AND COALESCE(balance,0)=?').run(after, cid, before).changes !== 1)
      throw moneyError('Saldo berubah bersamaan; coba lagi.', 409);
    const orderId = `BALANCE-${iid}-${crypto.randomBytes(6).toString('hex')}`;
    db.prepare(`INSERT INTO customer_topup_requests (customer_id, amount, payment_gateway, payment_order_id, payment_reference, payment_payload, status, paid_at, created_at, updated_at)
      VALUES (?,?, 'CUSTOMER_BALANCE', ?, ?, ?, 'paid', (NOW_LOCAL()), (NOW_LOCAL()), (NOW_LOCAL()))`)
      .run(cid, -amt, orderId, `Bayar tagihan #${iid} pakai saldo`,
        JSON.stringify({ invoiceId: iid, before, after, actor: actor?.name || 'Pelanggan' }));
    const billing = require('./billingService');
    const paid = billing.markAsPaid(iid, 'Saldo pelanggan',
      'Dibayar pakai saldo pelanggan' + (actor?.name ? ` oleh ${actor.name}` : ''),
      { type: actor?.type || 'customer', name: actor?.name || cust.name || 'Pelanggan',
        expectedCustomerId: cid, expectedAmount: amt });
    if (!paid.changes) throw moneyError(paid.error || 'Tagihan berubah saat dibayar; saldo tidak dipotong.', 409);
    audit(db, { action: 'PAY_INVOICE_CUSTOMER_BALANCE', entity_type: 'invoice', entity_id: String(iid),
      actor_type: actor?.type || 'customer', actor_name: actor?.name || cust.name || 'Pelanggan',
      details: { customerId: cid, amount: amt, before, after } });
    out = { changes: 1, invoiceId: iid, customerId: cid, amount: amt, balanceBefore: before, balanceAfter: after, orderId };
  })();
  try { require('./billingService').withDeferredPaidEffects(runPayBalance); }
  catch (e) { if (e && /withDeferredPaidEffects/.test(String(e.message))) runPayBalance(); else throw e; }
  return out;
}

module.exports = { reverseGatewayPayment, decideManualPayment,
  payInvoiceWithCustomerBalance, deductBalance,
  pendingReversalReview, guardPaidAgainstPendingReversal };
