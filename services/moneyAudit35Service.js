'use strict';
/**
 * Audit35 kelompok UANG+TEKNISI — pagar terpusat di atas
 * moneyAudit32/33/34. Prinsip sama: ambigu = review, sekali saja,
 * efek hanya sesudah terbukti, jujur status, tidak menebak.
 */
const core = require('./moneyAudit32Service');
const m34 = require('./moneyAudit34Service');
const { strictMoney, moneyError, tableExists, hasCol } = core;
const moneyStatus42 = require('../utils/moneyStatus');

const _schemaCache = new WeakMap();
function ensureSchema35(dbIn, opts = {}) {
  const db = core.getDb(dbIn);
  m34.ensureSchema34(db);
  if (!opts.force && _schemaCache.has(db)) return _schemaCache.get(db);
  const warnings = [];
  const execSafe = (sql, label) => {
    try { db.exec(sql); } catch (e) { warnings.push({ label, error: String(e.message || e) }); }
  };
  // T9 klaim Telegram processing->done persisten.
  execSafe(`CREATE TABLE IF NOT EXISTS telegram_action_claims (
    claim_key TEXT PRIMARY KEY, status TEXT DEFAULT 'processing',
    command TEXT DEFAULT '', chat_id TEXT DEFAULT '',
    claimed_at_ms INTEGER DEFAULT 0, finished_at_ms INTEGER DEFAULT 0,
    result TEXT DEFAULT '')`, 'telegram-claims');
  // S14 sisa antrean rekonsiliasi restore persisten (lanjut sesi berikut).
  execSafe(`CREATE TABLE IF NOT EXISTS restore_recon_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe_key TEXT UNIQUE,
    kind TEXT DEFAULT '', entity_id TEXT DEFAULT '', amount INTEGER,
    at TEXT DEFAULT '', backup_name TEXT DEFAULT '',
    status TEXT DEFAULT 'pending', created_at DATETIME DEFAULT (NOW_LOCAL()))`,
    'restore-recon');
  // BUKA blokir brute-force: peta pesan peringatan + dedupe + daftar.
  execSafe(`CREATE TABLE IF NOT EXISTS brute_alert_messages (
    message_id TEXT PRIMARY KEY, ip TEXT DEFAULT '', mac TEXT DEFAULT '',
    router_id TEXT DEFAULT '', status TEXT DEFAULT 'blocked',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'brute-alert-map');
  execSafe(`CREATE TABLE IF NOT EXISTS brute_unblock_claims (
    claim_key TEXT PRIMARY KEY, status TEXT DEFAULT 'processing',
    phone TEXT DEFAULT '', created_at_ms INTEGER DEFAULT 0,
    finished_at_ms INTEGER DEFAULT 0, result TEXT DEFAULT '')`, 'brute-unblock-claims');
  execSafe(`CREATE TABLE IF NOT EXISTS brute_unblock_pending (
    phone TEXT PRIMARY KEY, items_json TEXT DEFAULT '[]',
    created_at_ms INTEGER DEFAULT 0)`, 'brute-unblock-pending');
  // S17 campaign broadcast bot per pelanggan/nomor.
  execSafe(`CREATE TABLE IF NOT EXISTS broadcast_campaign_claims (
    claim_key TEXT PRIMARY KEY, campaign TEXT DEFAULT '',
    customer_id TEXT DEFAULT '', phone TEXT DEFAULT '',
    status TEXT DEFAULT 'claimed', created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME DEFAULT (NOW_LOCAL()))`, 'broadcast-campaign');
  const addCol = (table, col, ddl) => {
    if (tableExists(db, table) && !hasCol(db, table, col))
      execSafe(`ALTER TABLE ${table} ADD COLUMN ${ddl}`, `${table}.${col}`);
  };
  // T5 nominal persis terkredit topup (dasar + kode unik).
  addCol('customer_topup_requests', 'credit_amount', 'credit_amount INTEGER');
  addCol('agent_topup_requests', 'credit_amount', 'credit_amount INTEGER');
  // S18 isi event e-wallet untuk deteksi ID dipakai ulang.
  addCol('ewallet_event_claims', 'fingerprint', "fingerprint TEXT DEFAULT ''");
  addCol('ewallet_event_claims', 'amount', 'amount INTEGER');
  addCol('ewallet_event_claims', 'service', "service TEXT DEFAULT ''");
  // T6 settle hutang: dibayar vs diikhlaskan + metode.
  addCol('money_debts', 'settled_amount', 'settled_amount INTEGER DEFAULT 0');
  addCol('money_debts', 'forgiven_amount', 'forgiven_amount INTEGER DEFAULT 0');
  addCol('money_debts', 'settlement_method', "settlement_method TEXT DEFAULT ''");
  // T6 settle batch idempotency dialog + fingerprint.
  addCol('batch_settlements', 'idempotency_key', "idempotency_key TEXT DEFAULT ''");
  addCol('batch_settlements', 'fingerprint', "fingerprint TEXT DEFAULT ''");
  // Audit37 #1: metode setor piutang batch tercatat.
  addCol('batch_settlements', 'method', "method TEXT DEFAULT ''");
  // Audit37 #4: riwayat settle hutang per dialog (kunci
  // idempotensi + fingerprint) agar retry pelunasan SEBAGIAN
  // tidak mengurangi hutang/kas/saldo dua kali. Kunci kosong
  // disimpan NULL (UNIQUE mengizinkan banyak NULL) untuk
  // panggilan internal lama tanpa kunci dialog.
  execSafe(`CREATE TABLE IF NOT EXISTS debt_settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT, debt_id INTEGER NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0, forgiven_amount INTEGER DEFAULT 0,
    remaining_amount INTEGER DEFAULT 0, fully_settled INTEGER DEFAULT 0,
    method TEXT DEFAULT '', actor TEXT DEFAULT '', note TEXT DEFAULT '',
    balance_after INTEGER, idempotency_key TEXT UNIQUE,
    fingerprint TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'debt-settlements');
  // S16 sumber topup seller terstruktur (bukan kata di note).
  addCol('agent_transactions', 'source', "source TEXT DEFAULT ''");
  const out = { warnings };
  _schemaCache.set(db, out);
  return out;
}
function tx(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn)();
  return fn();
}
/** Audit di DB yang sama (atomik dengan mutasi): tabel
 * audit_trail/audit_logs bila ada; selain itu layanan audit.
 * Detail tidak boleh memuat rahasia. */
function logMoneyAudit(db, data) {
  const details = JSON.stringify(data.details || {}).slice(0, 4000);
  if (tableExists(db, 'audit_trail')) {
    const cols = core.columns(db, 'audit_trail');
    const fields = ['action', 'entity_type', 'entity_id', 'actor_type', 'actor_name', 'details']
      .filter((c) => cols.has(c));
    const vals = { action: data.action, entity_type: data.entity_type,
      entity_id: String(data.entity_id ?? ''), actor_type: data.actor_type || 'admin',
      actor_name: data.actor_name || '', details };
    db.prepare(`INSERT INTO audit_trail (${fields.join(',')})
      VALUES (${fields.map(() => '?').join(',')})`).run(...fields.map((f) => vals[f]));
    return true;
  }
  if (tableExists(db, 'audit_logs')) {
    const cols = core.columns(db, 'audit_logs');
    const fields = ['action', 'entity_type', 'entity_id', 'actor_type', 'actor_name', 'details']
      .filter((c) => cols.has(c));
    const vals = { action: data.action, entity_type: data.entity_type,
      entity_id: String(data.entity_id ?? ''), actor_type: data.actor_type || 'admin',
      actor_name: data.actor_name || '', details };
    db.prepare(`INSERT INTO audit_logs (${fields.join(',')})
      VALUES (${fields.map(() => '?').join(',')})`).run(...fields.map((f) => vals[f]));
    return true;
  }
  try {
    return require('./auditTrailService').logAuditTrail(data) !== false;
  } catch (_) { return true; }
}

/* ---------- T4 maintenance: satu pintu mutasi uang ---------- */
function assertMoneyMutationAllowed(dbIn, kind = 'mutasi uang') {
  return m34.assertNotMaintenance(core.getDb(dbIn), kind);
}
/** Audit35 integrasi: status maintenance AMAN untuk banner admin
 * web/APK (hanya active/alasan/mulai/nama backup; tanpa pelaku).
 * Pemanggil wajib membatasi ke sesi admin/kasir atau API admin:
 * fungsi ini tidak untuk publik/peran lain. Tabel belum ada /
 * DB belum terbaca = {active:false} jujur tidak mengarang. */
function publicMaintenanceState(dbIn) {
  try {
    const st = m34.maintenanceState(core.getDb(dbIn));
    if (!st || st.active !== true) return { active: false };
    return { active: true, reason: String(st.reason || ''),
      startedAt: String(st.startedAt || ''),
      backupName: String(st.backupName || '') };
  } catch (_) { return { active: false }; }
}

/* ---------- T5 credit_amount persis terkredit ---------- */
function recordTopupCreditAmount(dbIn, table, id, creditAmount) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  if (!['customer_topup_requests', 'agent_topup_requests'].includes(table)) return { changes: 0 };
  if (!hasCol(db, table, 'credit_amount')) return { changes: 0 };
  const amt = strictMoney(creditAmount, { min: 1 });
  if (amt === null) return { changes: 0 };
  const r = db.prepare(`UPDATE ${table} SET credit_amount=? WHERE id=?`).run(amt, id);
  return { changes: r.changes, creditAmount: amt };
}
/** Nominal terkredit baris topup: kolom credit_amount didahulukan,
 * lalu payload total_amount/credit_amount, lalu qris_amount_unique
 * hanya bila konsisten dasar+kode, terakhir amount dasar. */
function topupCreditedAmount(row) {
  if (!row) return null;
  let payload = {};
  try {
    payload = typeof row.payment_payload === 'string'
      ? JSON.parse(row.payment_payload || '{}') : (row.payment_payload || {});
  } catch (_) {}
  const base = strictMoney(row.amount, { min: 1 });
  if (base === null) return null;
  // Audit44 #4: credit_amount TIDAK dipercaya membabi buta.
  // Wajib rupiah bulat persis dasar, atau dasar+kode unik
  // 1-999 yang sama dengan kode tersimpan/payload. Nilai
  // pecahan/teks/lebih besar dari dasar+999/selisih beda kode
  // = nominal terkredit belum terbaca (review), bukan ditebak
  // dari payload/dasar dan bukan dasar refund karangan.
  if (row.credit_amount !== undefined && row.credit_amount !== null &&
      row.credit_amount !== '') {
    const col = strictMoney(row.credit_amount, { min: 1 });
    if (col === null) return null;
    const codeRaw44 = payload.unique_code ?? row.qris_unique_code;
    const code44 = strictMoney(codeRaw44, { min: 0 });
    if (codeRaw44 !== undefined && codeRaw44 !== null && codeRaw44 !== '' &&
        (code44 === null || code44 > 999)) return null;
    const diff44 = col - base;
    if (diff44 === 0) return col;
    if (diff44 >= 1 && diff44 <= 999 &&
        (!code44 || diff44 === code44)) return col;
    return null;
  }
  const uniqRaw = payload.unique_code ?? row.qris_unique_code;
  const uniq = strictMoney(uniqRaw, { min: 0 });
  // Audit43 #1: kode unik rusak/di luar 1-999 tidak ditebak 0;
  // nominal terkredit belum terbaca = review, bukan dasar saja
  // (refund dasar menyisakan kode unik gratis di saldo).
  if (uniqRaw !== undefined && uniqRaw !== null && uniqRaw !== '' &&
      (uniq === null || uniq > 999)) return null;
  const code = uniq || 0;
  const total = strictMoney(payload.total_amount ?? payload.credit_amount, { min: 1 });
  if (total !== null) {
    return (total === base || (code > 0 && total === base + code)) ? total : null;
  }
  const qrisTotal = strictMoney(row.qris_amount_unique, { min: 1 });
  if (qrisTotal !== null) {
    return (code > 0 && qrisTotal === base + code) ? qrisTotal : null;
  }
  // Baris lama: qris_amount_unique/payload total hilang tetapi
  // kode unik tersimpan. Kredit topup manual/QRIS memang total
  // dasar+kode, jadi nominal penuh diturunkan persis, bukan
  // jatuh ke dasar.
  return code > 0 ? base + code : base;
}

/* ---------- T6 settle hutang nominal+metode, bayar vs ikhlas ---------- */
const SETTLE_METHODS = ['tunai', 'transfer', 'qris', 'saldo', 'ikhlas'];
function settleDebt35(dbIn, { debtId, actor, note = '', amount, method, forgiven = false,
  idempotencyKey = '' } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  assertMoneyMutationAllowed(db, 'pelunasan hutang');
  const did = require('../utils/moneyStatus').strictPositiveId44(debtId) ?? 0; // Audit44 #7
  const actorName = String(actor?.name || actor || '').trim();
  if (!Number.isSafeInteger(did) || did <= 0) throw moneyError('ID hutang tidak valid.', 400);
  if (!actorName) throw moneyError('Pelaku pelunasan wajib tercatat.', 400);
  const m = String(method || '').trim().toLowerCase();
  if (!SETTLE_METHODS.includes(m))
    throw moneyError('Metode pelunasan wajib diisi (tunai/transfer/qris/saldo/ikhlas); hutang tidak dilunasi tanpa nominal+metode.', 400);
  const amt = strictMoney(amount, { min: 0 });
  if (amt === null) throw moneyError('Nominal pelunasan wajib rupiah utuh (0 hanya untuk ikhlas penuh).', 400);
  if (m === 'ikhlas' && amt !== 0)
    throw moneyError('Metode ikhlas nominalnya 0; bila ada uang masuk pakai tunai/transfer/qris.', 400);
  if (amt === 0 && m !== 'ikhlas' && forgiven !== true)
    throw moneyError('Nominal Rp0 hanya sah bila sisa hutang diikhlaskan eksplisit.', 400);
  // Audit37 #4: satu kunci per dialog pelunasan. Fingerprint
  // isi inti (hutang+nominal+metode+ikhlas+pelaku; catatan
  // bebas tidak ikut agar retry sesudah hasil tak pasti tetap
  // dikenali walau catatan diedit).
  const idemKey37 = String(idempotencyKey || '').trim().slice(0, 160);
  const fp37 = core.fingerprint([did, amt, m, forgiven === true ? 1 : 0, actorName]);
  let out = null;
  tx(db, () => {
    // Retry dialog yang sama dicek SEBELUM status hutang:
    // pelunasan penuh yang sudah settled pun mengembalikan
    // hasil lama, bukan 409/dobel. Kunci sama isi beda = 409.
    if (idemKey37 && tableExists(db, 'debt_settlements')) {
      const prev = db.prepare(
        'SELECT * FROM debt_settlements WHERE idempotency_key=?').get(idemKey37);
      if (prev) {
        if (String(prev.fingerprint || '') !== fp37)
          throw moneyError('Kunci pelunasan yang sama dipakai dengan isi berbeda; muat ulang dialog pelunasan hutang.', 409);
        out = { changes: 0, duplicate: true, debtId: did,
          amount: Number(prev.amount), paidAmount: Number(prev.amount),
          forgivenAmount: Number(prev.forgiven_amount || 0),
          remaining: Number(prev.remaining_amount || 0),
          fullySettled: Number(prev.fully_settled || 0) === 1,
          method: String(prev.method || m),
          balanceBefore: null,
          balanceAfter: prev.balance_after === null || prev.balance_after === undefined
            ? null : Number(prev.balance_after),
          settlementId: Number(prev.id),
          message: 'Pelunasan ini sudah tercatat sebelumnya (retry dialog sama); tidak dicatat dobel.' };
        return;
      }
    }
    const debt = db.prepare('SELECT * FROM money_debts WHERE id=?').get(did);
    if (!debt) throw moneyError('Hutang tidak ditemukan.', 404);
    if (!require('../utils/moneyStatus').isDebtOpenStatus(debt.status)) {
      const e = moneyError(`Hutang sudah berstatus ${debt.status}; tidak dilunasi ulang.`, 409);
      e.alreadyDecided = true; throw e;
    }
    const owed = strictMoney(debt.amount, { min: 1 });
    if (owed === null) throw moneyError('Nominal hutang belum terbaca utuh; review manual.', 409);
    if (amt > owed)
      throw moneyError(`Nominal pelunasan Rp ${amt.toLocaleString('id-ID')} melebihi hutang Rp ${owed.toLocaleString('id-ID')}; kelebihan tidak dicatat diam-diam.`, 400);
    const remaining = owed - amt;
    const forgiveAmt = remaining > 0 && (forgiven === true || m === 'ikhlas') ? remaining : 0;
    const fully = remaining === 0 || forgiveAmt > 0;
    const prevPaid = strictMoney(debt.settled_amount, { min: 0 }) || 0;
    const prevForgiven = strictMoney(debt.forgiven_amount, { min: 0 }) || 0;
    const noteText = (String(note || '').trim() +
      ` | dibayar Rp ${amt.toLocaleString('id-ID')} via ${m}` +
      (forgiveAmt > 0 ? `, diikhlaskan Rp ${forgiveAmt.toLocaleString('id-ID')}` : '') +
      (!fully ? `, sisa hutang Rp ${remaining.toLocaleString('id-ID')}` : '')).slice(0, 500);
    // Audit36 #5: metode saldo WAJIB mendebit saldo pemilik
    // atomik di transaksi yang sama; saldo kurang/pemilik tak
    // terbaca = hutang tidak dilunasi.
    let balanceBefore = null; let balanceAfter = null;
    if (m === 'saldo' && amt > 0) {
      const ownerType = moneyStatus42.normalizeOwnerType(debt.owner_type);
      const ownerId = Number(debt.owner_id);
      const table = ownerType === 'agent' ? 'agents'
        : ownerType === 'customer' ? 'customers' : null;
      if (!table || !Number.isSafeInteger(ownerId) || ownerId <= 0 ||
          !tableExists(db, table) || !hasCol(db, table, 'balance'))
        throw moneyError('Pemilik saldo hutang belum terbaca; pelunasan via saldo ditolak, pakai metode lain/review manual.', 409);
      const owner = db.prepare(`SELECT balance FROM ${table} WHERE id=?`).get(ownerId);
      if (!owner) throw moneyError('Pemilik saldo hutang tidak ditemukan; pelunasan via saldo ditolak.', 404);
      balanceBefore = strictMoney(owner.balance ?? 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
      if (balanceBefore === null)
        throw moneyError('Saldo pemilik belum terbaca utuh; pelunasan via saldo ditolak.', 409);
      if (balanceBefore < amt)
        throw moneyError(`Saldo pemilik Rp ${balanceBefore.toLocaleString('id-ID')} tidak cukup untuk pelunasan Rp ${amt.toLocaleString('id-ID')}; hutang tidak dilunasi.`, 409);
      balanceAfter = balanceBefore - amt;
      const debit = db.prepare(
        `UPDATE ${table} SET balance=? WHERE id=? AND COALESCE(balance,0)=?`)
        .run(balanceAfter, ownerId, balanceBefore);
      if (debit.changes !== 1) throw moneyError('Saldo berubah bersamaan; muat ulang.', 409);
      // Ledger saldo pemilik (jejak debit, bukan kas riil baru).
      if (table === 'agents' && tableExists(db, 'agent_transactions')) {
        const cols = core.columns(db, 'agent_transactions');
        const fields = ['agent_id', 'type', 'amount_buy', 'amount_sell', 'fee',
          'balance_before', 'balance_after', 'note', 'source', 'created_at']
          .filter((c) => cols.has(c));
        const vals = { agent_id: ownerId, type: 'debt_settlement', amount_buy: 0,
          amount_sell: -amt, fee: 0, balance_before: balanceBefore,
          balance_after: balanceAfter,
          note: `Pelunasan hutang #${did} via saldo oleh ${actorName}`,
          source: 'debt_settlement', created_at: null };
        const expr = fields.map((f) => f === 'created_at' ? '(NOW_LOCAL())' : '?');
        db.prepare(`INSERT INTO agent_transactions (${fields.join(',')})
          VALUES (${expr.join(',')})`)
          .run(...fields.filter((f) => f !== 'created_at').map((f) => vals[f]));
      }
      if (table === 'customers' && tableExists(db, 'customer_topup_requests')) {
        const cols = core.columns(db, 'customer_topup_requests');
        if (cols.has('customer_id') && cols.has('amount')) {
          const fields = ['customer_id', 'amount', 'payment_gateway', 'payment_reference',
            'payment_payload', 'status', 'paid_at', 'created_at', 'updated_at']
            .filter((c) => cols.has(c));
          const vals = { customer_id: ownerId, amount: -amt,
            payment_gateway: 'DEBT_SETTLEMENT',
            payment_reference: `Pelunasan hutang #${did} via saldo oleh ${actorName}`,
            payment_payload: JSON.stringify({ debtId: did, balanceBefore, balanceAfter }),
            status: 'paid', paid_at: null, created_at: null, updated_at: null };
          const expr = fields.map((f) => ['paid_at', 'created_at', 'updated_at'].includes(f)
            ? '(NOW_LOCAL())' : '?');
          db.prepare(`INSERT INTO customer_topup_requests (${fields.join(',')})
            VALUES (${expr.join(',')})`)
            .run(...fields.filter((f) => !['paid_at', 'created_at', 'updated_at'].includes(f))
              .map((f) => vals[f]));
        }
      }
    }
    const upd = fully
      ? db.prepare(`UPDATE money_debts SET status='settled', settled_at=(NOW_LOCAL()),
          settled_by=?, settlement_note=?, settled_amount=?, forgiven_amount=?,
          settlement_method=? WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='open' AND amount=?`)
          .run(actorName, noteText, prevPaid + amt, prevForgiven + forgiveAmt, m, did, owed)
      : db.prepare(`UPDATE money_debts SET amount=?, settled_by=?, settlement_note=?,
          settled_amount=?, settlement_method=? WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='open' AND amount=?`)
          .run(remaining, actorName, noteText, prevPaid + amt, m, did, owed);
    if (upd.changes !== 1) throw moneyError('Hutang berubah bersamaan; muat ulang.', 409);
    // Audit37 #4: catat dialog ini atomik dengan mutasi hutang
    // (satu transaksi) — retry kunci yang sama berhenti di
    // pemeriksaan prev di atas, kas/saldo tidak dobel.
    let settlementId37 = null;
    if (tableExists(db, 'debt_settlements')) {
      const ins37 = db.prepare(`INSERT INTO debt_settlements
        (debt_id, amount, forgiven_amount, remaining_amount, fully_settled,
         method, actor, note, balance_after, idempotency_key, fingerprint)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(did, amt, forgiveAmt,
        fully ? 0 : remaining, fully ? 1 : 0, m, actorName,
        String(note || '').slice(0, 500), balanceAfter,
        idemKey37 || null, fp37);
      settlementId37 = Number(ins37.lastInsertRowid);
    }
    // Kas riil hanya uang yang benar masuk (bukan ikhlas/saldo).
    if (amt > 0 && ['tunai', 'transfer', 'qris'].includes(m)) {
      m34.recordCashLedger(db, { kind: 'debt_settlement', amount: amt,
        entityType: 'money_debt', entityId: did,
        dedupeKey: idemKey37 ? 'cash:debt-settle-idem:' + idemKey37
          : 'cash:debt-settle:' + did + ':' + (prevPaid + amt) + ':' + amt,
        note: `Pelunasan hutang #${did} via ${m} oleh ${actorName}` });
    }
    if (!logMoneyAudit(db, {
        action: fully ? 'MONEY_DEBT_SETTLED' : 'MONEY_DEBT_PARTIAL_PAID',
        entity_type: 'money_debt', entity_id: String(did),
        actor_type: actor?.type || 'admin', actor_name: actorName,
        details: { owed, paidAmount: amt, forgivenAmount: forgiveAmt,
          remaining: fully ? 0 : remaining, method: m, balanceBefore, balanceAfter,
          ownerType: moneyStatus42.normalizeOwnerType(debt.owner_type) || debt.owner_type, ownerTypeRaw: debt.owner_type, ownerId: debt.owner_id, note: String(note || '') } }))
      throw new Error('audit gagal');
    out = { changes: 1, debtId: did, amount: amt, paidAmount: amt,
      forgivenAmount: forgiveAmt, remaining: fully ? 0 : remaining,
      fullySettled: fully, method: m, balanceBefore, balanceAfter,
      settlementId: settlementId37 };
  });
  return out;
}

/* ---------- T7 voucher satuan: kas hanya tunai terbukti ---------- */
/**
 * Keputusan kas voucher satuan. sellerId>0 (physical_unsettled)
 * atau admin_stock tanpa pembeli tunai terbukti = stok/piutang,
 * BUKAN kas saat dibuat; kas masuk saat terjual/setor.
 * Kasir menjual langsung / pembeli tunai terbukti = kas.
 */
function voucherSingleCashDecision({ sellerId = 0, isCashier = false,
  buyerPhone = '', cashProven = false, settlementStatus = '' } = {}) {
  const st = String(settlementStatus || '').trim().toLowerCase();
  if (Number(sellerId) > 0 || st === 'physical_unsettled')
    return { recordCash: false, kind: 'piutang-seller',
      reason: 'Voucher atas nama seller = piutang fisik belum setor; kas dicatat saat setor, bukan saat dibuat.' };
  if (isCashier === true)
    return { recordCash: true, kind: 'kasir-tunai',
      reason: 'Kasir menjual langsung; uang tunai terbukti di kasir.' };
  if (cashProven === true && String(buyerPhone || '').trim())
    return { recordCash: true, kind: 'pembeli-tunai',
      reason: 'Pembeli tunai terbukti (nomor pembeli + konfirmasi tunai).' };
  return { recordCash: false, kind: 'stok-admin',
    reason: 'Stok admin belum terjual; kas dicatat saat terjual, bukan saat dibuat.' };
}
/** Piutang batch yang akan hilang bila batch dihapus. */
function batchReceivableDue(dbIn, batch) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  if (!batch) return 0;
  if (moneyStatus42.normalizeMoneyToken(batch.settlement_status) !== 'physical_unsettled') return 0;
  const qty = require('../utils/voucherSourceSummary').batchBillableVoucherQty(db, batch);
  const price = strictMoney(batch.price, { min: 0 }) || 0;
  let settled = 0;
  try {
    settled = tableExists(db, 'batch_settlements')
      ? Number(db.prepare('SELECT COALESCE(SUM(amount),0) t FROM batch_settlements WHERE batch_id=?')
          .get(batch.id).t) || 0 : 0;
  } catch (_) {}
  return Math.max(0, qty * price - settled);
}
function batchDeleteReceivableDecision({ receivableDue = 0, confirmReceivableWriteOff = false } = {}) {
  const due = Number(receivableDue) || 0;
  if (due > 0 && confirmReceivableWriteOff !== true)
    return { ok: false, needsConfirm: true, receivableDue: due,
      message: `Batch ini masih piutang seller Rp ${due.toLocaleString('id-ID')} belum setor. Menghapus batch akan menghapus/diikhlaskan piutang itu, dan penghapusan piutang akan tercatat. Centang persetujuan penghapusan piutang di dialog bila memang disengaja.` };
  return { ok: true, receivableDue: due, writeOff: due > 0 };
}
/** Catat penghapusan piutang batch (audit + review) sebelum batch hilang. */
function recordBatchReceivableWriteOff(dbIn, { batch, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  const due = batchReceivableDue(db, batch);
  if (!(due > 0)) return { recorded: false, receivableDue: 0 };
  const actorName = String(actor?.name || actor || 'Admin').trim();
  core.queueReview(db, { kind: 'batch_receivable_writeoff',
    entityType: 'voucher_batch', entityId: batch.id, amount: due,
    reason: `Piutang batch #${batch.id} Rp ${due.toLocaleString('id-ID')} dihapus bersama batch oleh ${actorName}: ${String(reason || '').slice(0, 300)}`,
    dedupeKey: 'batch-receivable-writeoff:' + batch.id });
  try {
    logMoneyAudit(db, {
      action: 'BATCH_RECEIVABLE_WRITEOFF', entity_type: 'voucher_batch',
      entity_id: String(batch.id), actor_type: actor?.type || 'admin',
      actor_name: actorName,
      details: { receivableDue: due, reason: String(reason || ''),
        settlementStatus: batch.settlement_status || '',
        agentId: batch.created_by_agent_id || null } });
  } catch (_) {}
  return { recorded: true, receivableDue: due };
}

/* ---------- T8 paket APK + settings sensitif ---------- */
function packagePriceDecision({ isCreate = false, oldPrice = null, newPrice,
  confirm = false, expectedPrice = undefined } = {}) {
  const np = strictMoney(newPrice, { min: 1 });
  if (np === null) return { ok: false, status: 400, message: 'Harga paket wajib rupiah utuh lebih dari 0.' };
  const confirmed = confirm === true || ['1', 'true', 'yes', 'on'].includes(String(confirm).toLowerCase());
  if (isCreate) {
    if (!confirmed)
      return { ok: false, status: 409, needsConfirm: true,
        message: `Membuat paket berharga Rp ${np.toLocaleString('id-ID')} wajib konfirmasi confirm_money_settings=1.` };
    return { ok: true, priceChanged: true, oldPrice: null, newPrice: np };
  }
  const op = strictMoney(oldPrice, { min: 0 });
  if (op === null) return { ok: false, status: 409, message: 'Harga paket lama belum terbaca; muat ulang.' };
  if (np === op) return { ok: true, priceChanged: false, oldPrice: op, newPrice: np };
  if (expectedPrice === undefined || expectedPrice === null || expectedPrice === '')
    return { ok: false, status: 409, needsExpectedPrice: true,
      message: `Harga paket berubah Rp ${op.toLocaleString('id-ID')} -> Rp ${np.toLocaleString('id-ID')}; kirim expected_price=${op} (harga yang Anda lihat) + confirm_money_settings=1.` };
  const exp = strictMoney(expectedPrice, { min: 0 });
  if (exp === null || exp !== op)
    return { ok: false, status: 409, stale: true,
      message: `Harga paket sudah berubah di server (sekarang Rp ${op.toLocaleString('id-ID')}, Anda melihat Rp ${exp === null ? '-' : exp.toLocaleString('id-ID')}); muat ulang sebelum mengubah harga.` };
  if (!confirmed)
    return { ok: false, status: 409, needsConfirm: true,
      message: `Perubahan harga paket Rp ${op.toLocaleString('id-ID')} -> Rp ${np.toLocaleString('id-ID')} wajib konfirmasi confirm_money_settings=1.` };
  return { ok: true, priceChanged: true, oldPrice: op, newPrice: np };
}
const SENSITIVE_SETTING_KEYS35 = [
  'qris_static_payload', 'qris_string', 'qris_payload', 'donation_qris_string', // Audit45 #1 alias QRIS
  'qris_static_enabled', 'qris_enabled', 'default_gateway',
  'bank_name', 'bank_account_number', 'bank_account_holder',
  'tripay_enabled', 'midtrans_enabled', 'xendit_enabled', 'duitku_enabled',
  'duitku_merchant_code', 'wa_send_paused', 'wa_guard_paused',
  // Audit35 T8 tambahan:
  'telegram_admin_id', 'public_base_url', 'hotspot_dns', 'telegram_enabled',
  'auto_isolate_enabled', 'whatsapp_enabled', 'whatsapp_broadcast_delay',
  'isolir_day',
  // Audit36 #8: secret/token + nomor admin WA + kredensial
  // admin/gateway/layanan wajib konfirmasi bila berubah.
  'telegram_bot_token', 'webhook_secret', 'voice_api_token',
  'fonnte_token', 'fonnte_webhook_secret', 'meta_access_token',
  'meta_verify_token', 'meta_app_secret', 'session_secret',
  'admin_password', 'admin_username', 'admin_api_key',
  'tripay_api_key', 'tripay_private_key', 'tripay_merchant_code',
  'midtrans_server_key', 'xendit_api_key', 'xendit_callback_token',
  'duitku_api_key', 'gemini_api_key', 'openai_api_key',
  'deepseek_api_key', 'groq_api_key', 'openrouter_api_key',
  'custom_ai_api_key', 'genieacs_password', 'mikrotik_password',
  'mikrotik_host', 'mikrotik_user', 'radius_secret', 'olt_password',
  'digiflazz_api_key', 'digiflazz_webhook_secret',
  'donation_qris_payload', 'donation_qris_enabled',
  'whatsapp_admin_numbers', 'whatsapp_owner_numbers',
  'whatsapp_noc_numbers', 'admins', 'admin_phone',
  'company_phone', 'company_whatsapp', 'wa_gateway_type',
  'meta_phone_number_id', 'security_auto_block_enabled',
  // Audit39 #3: broadcast tagihan otomatis (saklar, izin kirim,
  // templat) sama sensitifnya dengan pengaturan pembayaran:
  // berubah wajib konfirmasi + audit nama kunci.
  'whatsapp_auto_billing_enabled', 'whatsapp_billing_to_customer_enabled',
  'whatsapp_auto_billing_message', 'whatsapp_broadcast_paid_message',
  // Audit41: zona waktu menggeser jam isolir/broadcast/backup dan
  // saklar/jadwal backup otomatis menentukan ada/tidaknya cadangan;
  // berubah wajib konfirmasi + audit nama kunci (web + API sama).
  'timezone', 'auto_backup_enabled', 'auto_backup_schedule',
];
function normalizeSettingCompare(v) {
  if (v === true || v === 1 || v === '1' || v === 'true') return '1';
  if (v === false || v === 0 || v === '0' || v === 'false') return '0';
  if (Array.isArray(v)) {
    // Daftar nomor: urutan/format 08 vs 62 tidak palsu berubah.
    const items = v.map((x) => String(x ?? '').trim()).filter(Boolean);
    const digits = items.map((x) => x.replace(/\D/g, ''));
    if (items.length && digits.every((d) => d.length >= 9)) {
      return [...new Set(digits.map((d) => d.startsWith('0') ? '62' + d.slice(1) : d))]
        .sort().join(',');
    }
    return items.join(',');
  }
  const str = String(v ?? '').trim();
  // String daftar nomor koma vs array tersimpan: samakan.
  if (/^[+\d][\d\s,;+-]*$/.test(str) && /[,;]/.test(str)) {
    const parts = str.split(/[,;]/).map((x) => x.replace(/\D/g, '')).filter(Boolean);
    if (parts.length && parts.every((d) => d.length >= 9))
      return [...new Set(parts.map((d) => d.startsWith('0') ? '62' + d.slice(1) : d))]
        .sort().join(',');
  }
  return str;
}
const PHONE_SETTING_KEYS35 = new Set(['whatsapp_admin_numbers',
  'whatsapp_owner_numbers', 'whatsapp_noc_numbers', 'admins',
  'admin_phone', 'company_phone', 'company_whatsapp']);
function normalizePhoneSettingCompare(v) {
  const base = normalizeSettingCompare(v).replace(/[^\d,]/g, '');
  if (/^\d{9,}$/.test(base))
    return base.startsWith('0') ? '62' + base.slice(1) : base;
  return base;
}
function changedSensitiveSettings35(updates, current) {
  return SENSITIVE_SETTING_KEYS35.filter((k) => {
    if (!updates || updates[k] === undefined) return false;
    const norm = PHONE_SETTING_KEYS35.has(k)
      ? normalizePhoneSettingCompare : normalizeSettingCompare;
    // Nomor tunggal vs daftar satu nomor dianggap sama.
    const a = norm(Array.isArray(updates[k]) && updates[k].length === 1
      ? updates[k][0] : updates[k]);
    const cur = current ? current[k] : '';
    const b = norm(Array.isArray(cur) && cur.length === 1 ? cur[0] : cur);
    return a !== b;
  });
}

/* ---------- T9 klaim Telegram processing->done ---------- */
const TELEGRAM_CLAIM_TTL_MS = 5 * 60 * 1000;
function claimTelegramAction(dbIn, { updateId, callbackId, chatId, command,
  nowMs = Date.now() } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  assertMoneyMutationAllowed(db, 'perintah uang Telegram');
  const uniqueId = String(callbackId || updateId || '').trim();
  if (!uniqueId)
    return { claimed: false, reason: 'tanpa-id-unik',
      message: 'Perintah Telegram tanpa ID unik; ditahan agar tidak dobel.' };
  const key = 'tg35:' + core.fingerprint([String(chatId || ''), uniqueId,
    String(command || '').toLowerCase()]);
  let out = null;
  tx(db, () => {
    const row = db.prepare('SELECT * FROM telegram_action_claims WHERE claim_key=?').get(key);
    if (row && row.status === 'done') {
      out = { claimed: false, duplicate: true, status: 'done', key,
        message: 'Perintah ini sudah pernah diproses, tidak dijalankan ulang.' };
      return;
    }
    if (row && (row.status === 'uncertain' ||
        (row.status === 'processing' &&
          nowMs - Number(row.claimed_at_ms || 0) >= TELEGRAM_CLAIM_TTL_MS))) {
      // Audit36 #9: lewat TTL = hasil tidak pasti; perintah
      // yang sama tidak dieksekusi ulang.
      if (row.status !== 'uncertain')
        db.prepare("UPDATE telegram_action_claims SET status='uncertain', result='uncertain' WHERE claim_key=?").run(key);
      out = { claimed: false, duplicate: true, uncertain: true, status: 'uncertain', key,
        message: 'Hasil perintah ini tidak pasti (proses sebelumnya terputus); perintah yang sama tidak dijalankan ulang. Kirim perintah baru bila memang perlu.' };
      return;
    }
    if (row && row.status === 'processing') {
      out = { claimed: false, duplicate: true, status: 'processing', key,
        message: 'Perintah ini sedang diproses, tidak dijalankan dobel.' };
      return;
    }
    db.prepare(`INSERT INTO telegram_action_claims
      (claim_key, status, command, chat_id, claimed_at_ms)
      VALUES (?,'processing',?,?,?)
      ON CONFLICT(claim_key) DO UPDATE SET status='processing',
        claimed_at_ms=excluded.claimed_at_ms, result=''`)
      .run(key, String(command || ''), String(chatId || ''), nowMs);
    out = { claimed: true, key, status: 'processing' };
  });
  return out;
}
/** Efek terbukti -> done (terkonsumsi). Gagal terbukti tanpa efek
 * -> lepas (boleh kirim ulang sah). Uncertain -> tetap processing. */
function finishTelegramAction(dbIn, key, outcome) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  if (!key) return { changes: 0 };
  if (outcome === 'done') {
    const r = db.prepare(`UPDATE telegram_action_claims SET status='done',
      result='done', finished_at_ms=? WHERE claim_key=? AND status='processing'`)
      .run(Date.now(), String(key));
    return { changes: r.changes, status: 'done' };
  }
  if (outcome === 'no_effect') {
    const r = db.prepare(`DELETE FROM telegram_action_claims
      WHERE claim_key=? AND status='processing'`).run(String(key));
    return { changes: r.changes, status: 'released' };
  }
  if (outcome === 'uncertain') {
    const r = db.prepare(`UPDATE telegram_action_claims SET status='uncertain',
      result='uncertain', finished_at_ms=? WHERE claim_key=? AND status='processing'`)
      .run(Date.now(), String(key));
    return { changes: r.changes, status: 'uncertain' };
  }
  return { changes: 0, status: 'processing' };
}
/** Audit35 integrasi: klasifikasi error perintah Telegram.
 * Error validasi/penolakan SEBELUM efek (definiteNoEffect,
 * maintenance, paket nonaktif/tidak ditemukan/format salah)
 * = no_effect, klaim dilepas agar perintah yang sama bisa
 * dikirim ulang sesudah diperbaiki. Error lain (jaringan
 * MikroTik dsb, efek mungkin sudah terjadi) = uncertain,
 * klaim tetap processing agar tidak dobel. */
function telegramErrorOutcome(e) {
  if (!e) return 'uncertain';
  if (e.definiteNoEffect === true || e.maintenance === true) return 'no_effect';
  const code = String(e.code || '');
  if (['VOUCHER_PACKAGE_INACTIVE', 'VOUCHER_PACKAGE_UNVERIFIED'].includes(code))
    return 'no_effect';
  const msg = String(e.message || e || '');
  if (/tidak ditemukan|tidak valid|wajib|belum teridentifikasi|belum terbaca|nonaktif|format mikhmon|ambigu|tidak cukup|belum dikonfigurasi|tidak dilunasi|sedang pemeliharaan/i.test(msg))
    return 'no_effect';
  return 'uncertain';
}

/* ---------- S12 WA bayar nominal tak persis ---------- */
function waPayAmountDecision({ nominal, invoiceAmount } = {}) {
  const pay = strictMoney(nominal, { min: 1 });
  const due = strictMoney(invoiceAmount, { min: 1 });
  if (pay === null || due === null)
    return { ok: false, message: 'Nominal/tagihan belum terbaca utuh; tidak dicatat.' };
  if (pay < due)
    return { ok: false, shortage: due - pay,
      message: `Nominal Rp ${pay.toLocaleString('id-ID')} kurang Rp ${(due - pay).toLocaleString('id-ID')} dari tagihan Rp ${due.toLocaleString('id-ID')}, tidak dicatat.` };
  if (pay > due)
    return { ok: false, needsConfirm: true, excess: pay - due,
      message: `Nominal Rp ${pay.toLocaleString('id-ID')} melebihi tagihan Rp ${due.toLocaleString('id-ID')} sebesar Rp ${(pay - due).toLocaleString('id-ID')}. Kelebihan tidak hilang diam-diam: balas konfirmasi kelebihan masuk saldo pelanggan, atau catat kembalian tunai Rp ${(pay - due).toLocaleString('id-ID')} ke pembayar.` };
  return { ok: true, excess: 0 };
}
/** Catat kelebihan WA bayar ke saldo pelanggan (sekali per invoice+nominal). */
function creditWaPayExcess(dbIn, { customerId, invoiceId, excess, actorName = 'Admin WA' } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  const amt = strictMoney(excess, { min: 1 });
  if (amt === null) throw moneyError('Kelebihan nominal tidak valid.', 400);
  return m34.creditBalanceWithDebtOffset(db, { ownerType: 'customer',
    ownerId: customerId, amount: amt, actorName, source: 'wa-bayar-kelebihan',
    dedupeKey: 'wa-pay-excess:' + invoiceId + ':' + amt,
    note: 'Kelebihan bayar WA tagihan #' + invoiceId, cashProven: true,
    cashKind: 'wa_pay_excess' });
}

/** Audit36 #16: rencana bayaradmin multi-tagihan tertua dulu.
 * Nominal menutup 1..n tagihan; sisa di atas tagihan yang
 * ditutup = kelebihan (konfirmasi saldo/kembalian), tagihan
 * berikutnya tetap belum lunas dan disebut eksplisit. */
function waBayarAdminPlan(unpaid, nominal) {
  const pay = strictMoney(nominal, { min: 1 });
  const list = (Array.isArray(unpaid) ? unpaid : []).map((inv) => ({
    id: Number(inv.id), amount: strictMoney(inv.amount, { min: 1 }),
    period_month: inv.period_month, period_year: inv.period_year }));
  if (pay === null || !list.length || list.some((i) => !Number.isSafeInteger(i.id) || i.id <= 0 || i.amount === null))
    return { ok: false, message: 'Nominal/tagihan belum terbaca utuh; tidak dicatat.' };
  const totalDue = list.reduce((sum, i) => sum + i.amount, 0);
  if (pay < list[0].amount)
    return { ok: false, shortage: list[0].amount - pay, totalDue,
      message: `Nominal Rp ${pay.toLocaleString('id-ID')} kurang Rp ${(list[0].amount - pay).toLocaleString('id-ID')} dari tagihan tertua Rp ${list[0].amount.toLocaleString('id-ID')} (total tunggakan Rp ${totalDue.toLocaleString('id-ID')}), tidak dicatat.` };
  const invoices = [];
  let covered = 0;
  for (const inv of list) {
    if (covered + inv.amount > pay) break;
    invoices.push(inv); covered += inv.amount;
  }
  const excess = pay - covered;
  const remaining = list.slice(invoices.length);
  return { ok: excess === 0, needsConfirm: excess > 0, nominal: pay,
    invoices, covered, excess, totalDue, remaining,
    remainingTotal: remaining.reduce((sum, i) => sum + i.amount, 0),
    message: excess > 0
      ? `Nominal Rp ${pay.toLocaleString('id-ID')} menutup ${invoices.length} tagihan tertua Rp ${covered.toLocaleString('id-ID')}, kelebihan Rp ${excess.toLocaleString('id-ID')}` +
        (remaining.length ? `; masih ada ${remaining.length} tagihan belum lunas Rp ${remaining.reduce((a, i) => a + i.amount, 0).toLocaleString('id-ID')} (tidak ikut dilunasi).` : '.')
      : `Nominal persis menutup ${invoices.length} tagihan tertua Rp ${covered.toLocaleString('id-ID')}.` };
}
/** Audit36 #7: lunas + kelebihan SATU transaksi dengan snapshot
 * nominal. markPaid(invoice) wajib mengembalikan {changes:1};
 * gagal/berubah/kelebihan dobel = rollback semua. choice:
 * 'saldo' | 'kembalian' | null (tanpa kelebihan). */
function settleWaPayAtomic(dbIn, { customerId, invoices, nominal, excess = 0,
  choice = null, markPaid, actorName = 'Admin WA' } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  assertMoneyMutationAllowed(db, 'pembayaran WA');
  const pay = strictMoney(nominal, { min: 1 });
  const exc = strictMoney(excess, { min: 0 });
  const list = (Array.isArray(invoices) ? invoices : []).map((inv) => ({
    id: Number(inv.id), amount: strictMoney(inv.amount, { min: 1 }) }));
  if (pay === null || exc === null || !list.length ||
      list.some((i) => !Number.isSafeInteger(i.id) || i.id <= 0 || i.amount === null) ||
      typeof markPaid !== 'function')
    throw moneyError('Snapshot pembayaran WA tidak lengkap; tidak dicatat.', 400);
  const covered = list.reduce((sum, i) => sum + i.amount, 0);
  if (covered + exc !== pay)
    throw moneyError('Snapshot nominal berubah (tagihan + kelebihan tidak sama dengan nominal dibayar); ulangi perintah bayar.', 409);
  if (exc > 0 && !['saldo', 'kembalian'].includes(choice))
    throw moneyError('Kelebihan wajib pilihan saldo/kembalian.', 400);
  let out = null;
  tx(db, () => {
    for (const inv of list) {
      const paid = markPaid({ ...inv, customerId, expectedAmount: inv.amount });
      if (!paid || paid.changes !== 1)
        throw moneyError((paid && paid.error) ||
          'Tagihan #' + inv.id + ' sudah berubah; pembayaran dibatalkan semua, ulangi perintah bayar.', 409);
    }
    let excessResult = null;
    if (exc > 0 && choice === 'saldo') {
      excessResult = creditWaPayExcess(db, { customerId,
        invoiceId: list.map((i) => i.id).join('-'), excess: exc, actorName });
      if (!excessResult || excessResult.claimed === false)
        throw moneyError('Kelebihan sudah pernah tercatat; pembayaran dibatalkan agar tidak dobel, periksa saldo pelanggan.', 409);
    }
    if (exc > 0 && choice === 'kembalian') {
      // Kas masuk kelebihan dicatat bruto lalu kembalian keluar:
      // bersih kas = tagihan tertutup (Audit36 #3).
      const gross = m34.recordCashLedger(db, { kind: 'wa_pay_excess',
        amount: exc, entityType: 'invoice', entityId: list[0].id,
        dedupeKey: 'cash:wa-pay-excess-gross:' + list.map((i) => i.id).join('-') + ':' + exc,
        note: 'Kelebihan bayar WA (sebelum kembalian) tagihan ' + list.map((i) => '#' + i.id).join(',') });
      const change = m34.recordCashLedger(db, { kind: 'wa_pay_change',
        amount: -exc, entityType: 'invoice', entityId: list[0].id,
        dedupeKey: 'cash:wa-pay-change:' + list.map((i) => i.id).join('-') + ':' + exc,
        note: 'Kembalian tunai kelebihan bayar WA tagihan ' + list.map((i) => '#' + i.id).join(',') });
      if (!gross.recorded || !change.recorded)
        throw moneyError('Kembalian sudah pernah tercatat; pembayaran dibatalkan agar tidak dobel.', 409);
      excessResult = { gross, change };
    }
    out = { changes: list.length, invoices: list, covered, excess: exc,
      nominal: pay, choice, excessResult };
  });
  return out;
}
/** Audit36 #10: kunci campaign broadcast bot unik per perintah
 * terkonfirmasi (instanceId), bukan teks+jam yang menelan
 * broadcast sah kedua dengan teks sama. */
function broadcastBotCampaignKey({ action = 'broadcast', text = '', area = '',
  phone = '', instanceId = '' } = {}) {
  const inst = String(instanceId || '').trim();
  if (!inst) throw moneyError('Instance broadcast wajib ada agar broadcast sama tidak hilang diam-diam.', 400);
  return 'wa-' + String(action) + ':' +
    core.fingerprint([text, area || '', phone, inst]).slice(0, 32);
}
/** Audit36 #12: QR per pelanggan uncertain -> pesan utama tetap
 * menyusul (QR tidak diulang), held/gagal terbukti -> berhenti
 * dan diulang catch-up. */
function broadcastQrOutcome(error) {
  const msg = String(error?.message || error || '');
  if (/WA_GUARD_HELD/.test(msg)) return { action: 'stop-retry', uncertain: false, held: true };
  if (error && (error.uncertain === true || error.code === 'WA_SEND_UNCERTAIN') ||
      /uncertain|timeout|timed out|ECONNRESET|socket/i.test(msg))
    return { action: 'continue-main', uncertain: true, held: false };
  return { action: 'stop-retry', uncertain: false, held: false };
}

/* ---------- S14 rekonsiliasi restore ---------- */
/** Waktu isi backup dari metadata di dalam file backup (bukan mtime):
 * tabel backup_meta/app_settings bila ada, selain itu cap waktu
 * konten uang terbaru di dalam backup. */
function normalizeBackupTime(v) {
  const raw = String(v || '').trim();
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
  if (!m) return '';
  // Cap ISO UTC (Z) dikonversi ke dinding Asia/Jakarta agar
  // sebanding dengan NOW_LOCAL di DB.
  if (/Z$/i.test(raw)) {
    const d = new Date(raw);
    if (!isNaN(d.getTime())) {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
        minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d);
      const q = {}; for (const x of parts) q[x.type] = x.value;
      return `${q.year}-${q.month}-${q.day} ${q.hour}:${q.minute}:${q.second}`;
    }
  }
  return m[1] + ' ' + m[2];
}
function backupContentTime(backupDb) {
  if (!backupDb || typeof backupDb.prepare !== 'function') return '';
  try {
    if (tableExists(backupDb, 'backup_meta')) {
      const rows = backupDb.prepare(
        "SELECT key, value FROM backup_meta WHERE key IN ('created_at','backup_at')").all();
      // created_at didahulukan; nilai rusak diabaikan, bukan
      // dipakai sebagai titik backup palsu.
      for (const key of ['created_at', 'backup_at']) {
        const r = rows.find((x) => x.key === key);
        const v = r ? normalizeBackupTime(r.value) : '';
        if (v) return v;
      }
    }
    for (const t of ['app_settings', 'settings', 'app_setting']) {
      if (!tableExists(backupDb, t)) continue;
      const cols = core.columns(backupDb, t);
      const keyCol = cols.has('key') ? 'key' : cols.has('name') ? 'name' : null;
      const valCol = cols.has('value') ? 'value' : null;
      if (!keyCol || !valCol) continue;
      const r = backupDb.prepare(
        `SELECT ${valCol} AS v FROM ${t} WHERE ${keyCol} IN ('backup_created_at','last_backup_at') LIMIT 1`).get();
      if (r && r.v && normalizeBackupTime(r.v)) return normalizeBackupTime(r.v);
    }
  } catch (_) {}
  const probes = [
    ['invoices', 'COALESCE(paid_at, created_at)'],
    ['customer_topup_requests', 'COALESCE(paid_at, created_at)'],
    ['agent_topup_requests', 'COALESCE(paid_at, created_at)'],
    ['public_voucher_orders', 'COALESCE(paid_at, fulfilled_at, created_at)'],
    ['public_donation_orders', 'COALESCE(paid_at, created_at)'],
    ['cash_in', 'COALESCE(created_at, date)'],
    ['expenses', 'COALESCE(created_at, date)'],
    ['cash_ledger', 'created_at'],
    ['agent_transactions', 'created_at'],
    ['voucher_batches', 'created_at'],
    ['batch_settlements', 'created_at'],
    ['money_debts', 'COALESCE(settled_at, created_at)'],
  ];
  let best = '';
  for (const [table, expr] of probes) {
    if (!tableExists(backupDb, table)) continue;
    try {
      const r = backupDb.prepare(`SELECT MAX(${expr}) AS m FROM ${table}`).get();
      const v = normalizeBackupTime(r?.m || '');
      if (v && v > best) best = v;
    } catch (_) {}
  }
  return best;
}
/** Antrekan SEMUA rekonsiliasi: simpan persisten dulu, lalu drain
 * ke Money Review per batch; sisa tetap pending untuk dilanjutkan. */
function enqueueRestoreReconciliation(dbIn, items, { backupName = '' } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  let inserted = 0;
  tx(db, () => {
    // Audit36 #11: dedupe dalam daftar + restore ulang backup
    // yang sama mengaktifkan lagi antrean (review lama yang
    // sudah resolved tidak menelan rekonsiliasi baru).
    const seen = new Set();
    const ins = db.prepare(`INSERT INTO restore_recon_pending
      (dedupe_key, kind, entity_id, amount, at, backup_name, status)
      VALUES (?,?,?,?,?,?,'pending')
      ON CONFLICT(dedupe_key) DO UPDATE SET kind=excluded.kind,
        entity_id=excluded.entity_id, amount=excluded.amount,
        at=excluded.at, backup_name=excluded.backup_name,
        status='pending'`);
    for (const p of items || []) {
      const key = 'restore-recon:' + backupName + ':' + p.kind + ':' + p.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const before = db.prepare(
        'SELECT status FROM restore_recon_pending WHERE dedupe_key=?').get(key);
      ins.run(key, String(p.kind || ''), String(p.id ?? ''),
        strictMoney(p.amount, { min: -core.MAX_MONEY, max: core.MAX_MONEY }),
        String(p.at || ''), String(backupName || ''));
      if (!before || before.status !== 'pending') inserted++;
    }
  });
  const pending = Number(db.prepare(
    "SELECT COUNT(*) c FROM restore_recon_pending WHERE status='pending'").get()?.c || 0);
  return { inserted, pending };
}
function drainRestoreReconciliation(dbIn, { limit = 200 } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  const lim = Math.min(1000, Math.max(1, Number(limit) || 200));
  const rows = db.prepare(`SELECT * FROM restore_recon_pending
    WHERE status='pending' ORDER BY id ASC LIMIT ?`).all(lim);
  let queued = 0;
  for (const r of rows) {
    let dedupeKey = r.dedupe_key;
    try {
      const prev = db.prepare(
        'SELECT status FROM money_review_queue WHERE dedupe_key=?').get(dedupeKey);
      if (prev && String(prev.status || '') !== 'pending') {
        const c = Number(db.prepare(
          "SELECT COUNT(*) c FROM money_review_queue WHERE dedupe_key LIKE ?")
          .get(dedupeKey + '%')?.c || 0);
        dedupeKey = dedupeKey + ':again' + (c + 1);
      }
    } catch (_) {}
    core.queueReview(db, { kind: 'restore_reconciliation',
      entityType: r.kind, entityId: r.entity_id, amount: r.amount,
      reason: 'Transaksi ini terjadi sesudah titik backup yang direstore; periksa apakah uangnya sudah masuk dan catat ulang manual bila perlu.',
      dedupeKey });
    db.prepare("UPDATE restore_recon_pending SET status='queued' WHERE id=? AND status='pending'")
      .run(r.id);
    queued++;
  }
  const remaining = Number(db.prepare(
    "SELECT COUNT(*) c FROM restore_recon_pending WHERE status='pending'").get()?.c || 0);
  return { queued, remaining };
}

/* ---------- S15 Digiflazz mati eksplisit ---------- */
const DIGIFLAZZ_DISABLED = {
  status: 410,
  body: { success: false, disabled: true,
    message: 'Digiflazz/PPOB tidak digunakan lagi di GobesNet dan webhook-nya dimatikan permanen. Tidak ada saldo/status yang diubah.' },
};
/** Status terminal internal: sukses tidak boleh berbalik gagal/refund
 * diam-diam; perubahan terminal = review + klaim atomik ledger. */
function digiflazzTerminalDecision({ currentStatus, nextStatus, refunded } = {}) {
  const cur = String(currentStatus || '').trim().toLowerCase();
  const next = String(nextStatus || '').trim().toLowerCase();
  const terminal = ['sukses', 'success', 'gagal', 'failed'];
  if (terminal.includes(cur) && terminal.includes(next) && cur !== next &&
      !(cur === 'success' && next === 'sukses') && !(cur === 'sukses' && next === 'success') &&
      !(cur === 'failed' && next === 'gagal') && !(cur === 'gagal' && next === 'failed'))
    return { action: 'review', reason: 'status-terminal-berbalik',
      message: `Status Digiflazz terminal ${cur} tidak boleh berbalik ke ${next} otomatis; masuk Money Review, saldo tidak diubah.` };
  if (next === 'gagal' || next === 'failed') {
    if (Number(refunded) === 1) return { action: 'already-refunded' };
    return { action: 'refund-atomic-claim' };
  }
  return { action: 'apply' };
}

/* ---------- S17 broadcast bot campaign claim per pelanggan ---------- */
function claimBroadcastCampaignRecipient(dbIn, { campaign, customerId, phone } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  // Dedupe nomor semua ejaan sama: 812… = 0812… = 62812….
  const normPhone = require('./moneyAudit33Service').normalizePhone(phone);
  const key = 'bcbot35:' + core.fingerprint([String(campaign || ''),
    String(customerId ?? ''), normPhone]);
  let out = null;
  tx(db, () => {
    const row = db.prepare('SELECT * FROM broadcast_campaign_claims WHERE claim_key=?').get(key);
    if (row && row.status === 'sent') { out = { claimed: false, duplicate: true, key }; return; }
    if (row && row.status === 'claimed') { out = { claimed: false, duplicate: true, uncertain: true, key }; return; }
    db.prepare(`INSERT INTO broadcast_campaign_claims
      (claim_key, campaign, customer_id, phone, status)
      VALUES (?,?,?,?,'claimed')
      ON CONFLICT(claim_key) DO UPDATE SET status='claimed', updated_at=(NOW_LOCAL())`)
      .run(key, String(campaign || ''), String(customerId ?? ''), normPhone);
    out = { claimed: true, key };
  });
  return out;
}
function settleBroadcastCampaignClaim(dbIn, key, outcome) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  if (!key) return { changes: 0 };
  if (outcome === 'sent') {
    const r = db.prepare(`UPDATE broadcast_campaign_claims SET status='sent',
      updated_at=(NOW_LOCAL()) WHERE claim_key=? AND status='claimed'`).run(String(key));
    return { changes: r.changes, status: 'sent' };
  }
  if (outcome === 'proven_failed') {
    const r = db.prepare(`UPDATE broadcast_campaign_claims SET status='failed_proven',
      updated_at=(NOW_LOCAL()) WHERE claim_key=? AND status='claimed'`).run(String(key));
    return { changes: r.changes, status: 'failed_proven' };
  }
  return { changes: 0, status: 'claimed' }; // uncertain: tetap claimed
}

/* ---------- S18 e-wallet event ID dipakai ulang ---------- */
// APK selalu mengirim event_id = hash isi+nominal, jadi
// pembayaran sah KEDUA yang identik (mis. nominal unik sama
// bulan berikutnya) membawa event_id yang sama persis.
// Retry antrean APK wajar (backoff maks ~30 menit, 20x,
// total hitungan jam) berada di dalam jendela ini: duplicate
// biasa tanpa kredit dobel dan tanpa review spam. Lewat
// jendela ini event identik yang sudah terkredit TIDAK lagi
// dibuang diam-diam: masuk Money Review + baris log (handler),
// tetap TIDAK dikredit otomatis.
const EWALLET_EVENT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
function jakartaDayKey35(nowMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(nowMs));
}
function claimEwalletEvent35(dbIn, { eventId = '', fingerprintValue = '',
  amount = null, service = '', contentText = '',
  nowMs = Date.now() } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  const key = eventId ? 'event:' + String(eventId) : 'fp:' + String(fingerprintValue || '');
  // Audit36 #6: baca keadaan SEBELUM klaim menimpa status.
  // Event sama nominal sama teks beda yang BELUM terkredit
  // (ambiguous/no_candidate/failed) boleh diproses ulang dan
  // fingerprint diperbarui, tidak macet di processing/review.
  // Yang sudah terkredit/processing dengan isi beda = review.
  const prev = (key && key !== 'fp:' && key !== 'event:')
    ? db.prepare('SELECT * FROM ewallet_event_claims WHERE claim_key=?').get(key) : null;
  const prevFp = prev ? String(prev.fingerprint || '') : '';
  const prevAmount = prev && prev.amount !== null && prev.amount !== undefined
    ? Number(prev.amount) : null;
  const prevStatus = prev ? String(prev.status || '') : '';
  const amt = amount === null || amount === undefined ? null : Number(amount);
  // Transisi sidik lama (timestamp dulu ikut teks): retry
  // event yang sama sesudah update membawa sidik bersih,
  // beda dari sidik lama tersimpan, padahal isi+nominal sama
  // persis (log lama = teks bersih + timestamp). Itu retry
  // notifikasi sama, bukan event dipakai ulang isi beda.
  let legacySameEvent = false;
  if (eventId && prev && prevFp && contentText && amt !== null &&
      prevAmount === amt && prevFp !== String(fingerprintValue || '')) {
    try {
      const cleanText = String(contentText).trim();
      const row = db.prepare(`SELECT service, content
        FROM webhook_payment_notifs
        WHERE event_id = ? AND parsed_amount = ? LIMIT 1`)
        .get(String(eventId), amt);
      const legacyContent = String((row && row.content) || '');
      legacySameEvent = Boolean(row) &&
        legacyContent.startsWith(cleanText + ' ') &&
        /^\d{10,}$/.test(legacyContent.slice(cleanText.length + 1)) &&
        core.fingerprint([row.service || '', legacyContent, amt]) === prevFp;
    } catch (_) { legacySameEvent = false; }
  }
  const different = Boolean(eventId) && prevFp && fingerprintValue &&
    !legacySameEvent &&
    (prevFp !== String(fingerprintValue) ||
      (prevAmount !== null && amt !== null && prevAmount !== amt));
  const reusable = ['ambiguous', 'no_candidate', 'failed'].includes(prevStatus);
  if (different && !reusable && prev) {
    core.queueReviewAndAlert(db, { kind: 'ewallet_event_id_reused',
      entityType: 'ewallet_event', entityId: String(eventId), amount: amt,
      reason: `Event ID e-wallet yang sama dipakai ulang dengan isi/nominal berbeda (sebelumnya Rp ${prevAmount === null ? '-' : prevAmount.toLocaleString('id-ID')}, sekarang Rp ${amt === null ? '-' : amt.toLocaleString('id-ID')}); pembayaran kedua TIDAK dikredit otomatis dan tidak ditandai duplicate biasa. Periksa manual.`,
      payload: { service: String(service || '') },
      dedupeKey: 'ewallet-event-reused:' + core.fingerprint([eventId, fingerprintValue, amt]) });
    return { claimed: false, duplicate: false, review: true, key,
      logDuplicate: true,
      status: prevStatus || 'processing',
      message: 'Event ID sama tetapi isi pembayaran berbeda; masuk Money Review.' };
  }
  // Rombak AliJaya: satu dedupe, satu jendela. Sidik jari isi
  // yang sama sudah terkredit lewat kunci lain (APK baru
  // event_id per waktu notifikasi) dalam 24 jam = bisa
  // pembayaran sah kedua: masuk Money Review + log, TIDAK
  // dikredit otomatis ke kandidat lain dan TIDAK hilang diam.
  if (fingerprintValue && prevStatus !== 'credited') {
    try {
      const twin = db.prepare(`SELECT * FROM ewallet_event_claims
        WHERE fingerprint = ? AND claim_key != ?
          AND status = 'credited'
          AND COALESCE(finished_at_ms, claimed_at_ms, 0) > ?
        ORDER BY COALESCE(finished_at_ms, claimed_at_ms, 0) DESC
        LIMIT 1`).get(String(fingerprintValue), key,
          nowMs - EWALLET_EVENT_RETRY_WINDOW_MS);
      if (twin) {
        const twinAt = Number(twin.finished_at_ms || twin.claimed_at_ms || 0);
        // Bedakan lewat event_id: event_id BEDA = notifikasi
        // berbeda (APK memberi event_id per waktu notifikasi),
        // jadi isi identik <15 menit pun bisa pembayaran sah
        // kedua -> Money Review + log, tidak hilang diam-diam.
        // Tanpa event_id pembeda (kirim ulang jalur sama /
        // twin retry notifikasi yang sama) <15 menit tetap
        // duplicate biasa.
        const twinEventId = String(twin.claim_key || '')
          .startsWith('event:') ? String(twin.claim_key).slice(6) : '';
        const distinctEvent = Boolean(eventId) && Boolean(twinEventId) &&
          String(eventId) !== twinEventId;
        if (!distinctEvent && twinAt > 0 && nowMs - twinAt < 15 * 60 * 1000)
          return { claimed:false, duplicate:true, review:false, key, status:'credited',
            message:'Kirim ulang notifikasi yang sama dalam 15 menit; duplicate biasa.' };
        try { core.queueReviewAndAlert(db, {
          kind: 'ewallet_duplicate_possible_second_payment',
          entityType: String(twin.entity_type || 'ewallet_event'),
          entityId: String(twin.entity_id || ''),
          amount: amt,
          reason: `Notifikasi e-wallet ${String(service || '').slice(0, 80) || 'tanpa nama layanan'} Rp ${amt === null ? '-' : amt.toLocaleString('id-ID')} identik persis dengan pembayaran yang sudah terkredit dalam 24 jam. Ini bisa pembayaran sah kedua; TIDAK dikredit otomatis dan tidak dibuang diam-diam. Periksa mutasi: bila uang masuk lagi, kredit/refund manual pembayaran kedua.`,
          payload: { service: String(service || '') },
          dedupeKey: 'ewallet-dup-review:fp:' +
            core.fingerprint([fingerprintValue,
              eventId ? 'event:' + String(eventId)
                : jakartaDayKey35(nowMs)]) }); } catch (_) {}
        return { claimed: false, duplicate: false, review: true, key,
          logDuplicate: true, status: 'credited',
          message: 'Notifikasi identik dengan pembayaran terkredit dalam 24 jam; masuk Money Review.' };
      }
    } catch (_) {}
  }
  // Transisi sidik jari lama: sebelum perbaikan, timestamp
  // APK ikut rawText/log/sidik jari pembayaran pertama yang
  // sudah terkredit, jadi sidik bersih pembayaran identik
  // kedua tidak menemukan twin di atas selama jendela 24 jam
  // sesudah update. Kenali dari log lama: isi = teks bersih
  // sekarang + spasi + timestamp angka, nominal/layanan sama,
  // klaimnya terbukti credited <24 jam, event beda. Hasilnya
  // sama seperti twin: Money Review + log, tidak auto-kredit
  // ke kandidat lain. Retry event yang sama tidak kena jalur
  // ini (duplicate biasa <15 menit di bawah).
  if (fingerprintValue && contentText && amt !== null &&
      prevStatus !== 'credited') {
    try {
      const cleanText = String(contentText).trim();
      const legacyRows = db.prepare(`SELECT service, content,
          event_id FROM webhook_payment_notifs
        WHERE parsed_amount = ? AND content LIKE ? ESCAPE '\\'
        ORDER BY id DESC LIMIT 20`)
        .all(amt, cleanText.replace(/[%_\\]/g, '\\$&') + ' %');
      for (const row of legacyRows || []) {
        const legacyContent = String(row.content || '');
        const suffix = legacyContent.slice(cleanText.length + 1);
        if (!legacyContent.startsWith(cleanText + ' ') ||
            !/^\d{10,}$/.test(suffix)) continue;
        if (String(row.service || '').trim().toLowerCase() !==
            String(service || '').trim().toLowerCase()) continue;
        const legacyEventId = String(row.event_id || '');
        if (eventId && legacyEventId &&
            String(eventId) === legacyEventId) continue;
        const legacyFp = core.fingerprint(
          [row.service || '', legacyContent, amt]);
        const legacyClaim = legacyEventId
          ? db.prepare(`SELECT * FROM ewallet_event_claims
              WHERE claim_key = ? AND status = 'credited'`)
            .get('event:' + legacyEventId)
          : db.prepare(`SELECT * FROM ewallet_event_claims
              WHERE fingerprint = ? AND status = 'credited'
              ORDER BY COALESCE(finished_at_ms, claimed_at_ms, 0) DESC
              LIMIT 1`).get(legacyFp);
        if (!legacyClaim) continue;
        const legacyAt = Number(legacyClaim.finished_at_ms ||
          legacyClaim.claimed_at_ms || 0);
        if (!(legacyAt > 0 &&
            nowMs - legacyAt < EWALLET_EVENT_RETRY_WINDOW_MS)) continue;
        try { core.queueReviewAndAlert(db, {
          kind: 'ewallet_duplicate_possible_second_payment',
          entityType: String(legacyClaim.entity_type || 'ewallet_event'),
          entityId: String(legacyClaim.entity_id || ''),
          amount: amt,
          reason: `Notifikasi e-wallet ${String(service || '').slice(0, 80) || 'tanpa nama layanan'} Rp ${amt.toLocaleString('id-ID')} identik persis dengan pembayaran yang sudah terkredit dalam 24 jam. Ini bisa pembayaran sah kedua; TIDAK dikredit otomatis dan tidak dibuang diam-diam. Periksa mutasi: bila uang masuk lagi, kredit/refund manual pembayaran kedua.`,
          payload: { service: String(service || '') },
          dedupeKey: 'ewallet-dup-review:fp:' +
            core.fingerprint([fingerprintValue,
              eventId ? 'event:' + String(eventId)
                : jakartaDayKey35(nowMs)]) }); } catch (_) {}
        return { claimed: false, duplicate: false, review: true, key,
          logDuplicate: true, status: 'credited',
          message: 'Notifikasi identik dengan pembayaran terkredit dalam 24 jam; masuk Money Review.' };
      }
    } catch (_) { /* tabel log lama tidak ada: twin sidik tetap jalan */ }
  }
  const claim = m34.claimEwalletEvent(db, { eventId, fingerprintValue, nowMs });
  if (!claim.claimed && eventId && claim.status === 'credited') {
    const creditedAt = prev ? Number(prev.finished_at_ms ||
      prev.claimed_at_ms || 0) : 0;
    // Satu jendela retry pendek: kirim ulang wajar <15 menit
    // duplicate biasa; sesudah itu event identik bisa
    // pembayaran sah kedua (APK lama event_id hash isi) ->
    // Money Review, tidak hilang diam-diam sampai 24 jam.
    const withinRetry = creditedAt > 0 &&
      nowMs - creditedAt < 15 * 60 * 1000;
    if (withinRetry) return claim; // retry wajar: duplicate, tanpa review/log baru
    // Terkredit lama (atau cap waktu tidak diketahui): bisa
    // pembayaran sah kedua berteks/nominal identik. Review
    // dedupe per event_id+hari WIB agar retry antrean hari
    // yang sama tidak spam; handler menulis baris log dedupe
    // isi+hari. Tidak dikredit otomatis.
    try { core.queueReviewAndAlert(db, {
      kind: 'ewallet_duplicate_possible_second_payment',
      entityType: prev ? String(prev.entity_type || 'ewallet_event') : 'ewallet_event',
      entityId: prev ? String(prev.entity_id || '') : String(eventId),
      amount: amt,
      reason: `Notifikasi e-wallet ${String(service || '').slice(0, 80) || 'tanpa nama layanan'} Rp ${amt === null ? '-' : amt.toLocaleString('id-ID')} identik persis (event sama) dengan pembayaran yang sudah terkredit lebih dari 15 menit lalu. Ini bisa pembayaran sah kedua; TIDAK dikredit otomatis dan tidak dibuang diam-diam. Periksa mutasi: bila uang masuk lagi, kredit/refund manual pembayaran kedua.`,
      payload: { service: String(service || ''), eventId: String(eventId) },
      dedupeKey: 'ewallet-dup-review:event:' +
        core.fingerprint([eventId, jakartaDayKey35(nowMs)]) }); } catch (_) {}
    return { ...claim, duplicate: false, review: true, logDuplicate: true,
      message: 'Notifikasi identik dengan pembayaran terkredit lebih dari 15 menit lalu; masuk Money Review untuk memastikan ini bukan pembayaran sah kedua.' };
  }
  if (!claim.claimed && !eventId && claim.status === 'credited') {
    // Dedupe sidik jari 24 jam: teks/nominal identik bisa
    // pembayaran sah KEDUA (tanpa event ID tidak bisa dibedakan
    // dari kirim ulang). Jangan blokir diam-diam: tidak
    // dikredit otomatis, tetapi masuk Money Review + alert
    // agar admin mencocokkan uang yang benar-benar masuk.
    // Dedupe antrean per sidik jari+jendela kredit mencegah
    // spam review dari kirim ulang berkali-kali.
    const creditedAt = prev ? Number(prev.finished_at_ms ||
      prev.claimed_at_ms || 0) : 0;
    try { core.queueReviewAndAlert(db, {
      kind: 'ewallet_duplicate_possible_second_payment',
      entityType: prev ? String(prev.entity_type || 'ewallet_event') : 'ewallet_event',
      entityId: prev ? String(prev.entity_id || '') : '',
      amount: amt,
      reason: `Notifikasi e-wallet ${String(service || '').slice(0, 80) || 'tanpa nama layanan'} Rp ${amt === null ? '-' : amt.toLocaleString('id-ID')} identik dengan pembayaran yang sudah terkredit dalam 24 jam. Ini bisa kirim ulang ATAU pembayaran sah kedua; tidak dikredit otomatis dan tidak dibuang diam-diam. Periksa mutasi: bila uang masuk dua kali, kredit/refund manual pembayaran kedua.`,
      payload: { service: String(service || '') },
      dedupeKey: 'ewallet-dup-review:' +
        core.fingerprint([fingerprintValue, creditedAt]) }); } catch (_) {}
    return { ...claim, duplicate: false, review: true, logDuplicate: true,
      message: 'Notifikasi identik dalam 24 jam; masuk Money Review untuk memastikan ini bukan pembayaran sah kedua.' };
  }
  if (claim.claimed && key) {
    try {
      db.prepare(`UPDATE ewallet_event_claims SET fingerprint=?, amount=?, service=?
        WHERE claim_key=?`).run(String(fingerprintValue || ''), amt,
        String(service || '').slice(0, 80), key);
    } catch (_) {}
    if (different && reusable) claim.reprocessed = true;
  }
  return claim;
}

/* ---------- R20 resolve Money Review audit trail ---------- */
function resolveMoneyReview(dbIn, { id, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema35(db);
  // Audit40 #4: menyelesaikan Money Review ditahan selama
  // maintenance restore (keputusan uang tidak hilang/berubah
  // di tengah pemulihan); antrean tetap pending sesudahnya.
  m34.assertNotMaintenance(db, 'penyelesaian Money Review');
  const rid = require('../utils/moneyStatus').strictPositiveId44(id) ?? 0; // Audit44 #7
  const actorName = String(actor?.name || actor || '').trim();
  const why = String(reason || '').trim();
  if (!Number.isSafeInteger(rid) || rid <= 0) throw moneyError('ID review tidak valid.', 400);
  if (!actorName) throw moneyError('Pelaku penyelesaian review wajib tercatat.', 400);
  if (why.length < 3) throw moneyError('Alasan penyelesaian review wajib diisi.', 400);
  let out = null;
  tx(db, () => {
    const row = db.prepare('SELECT * FROM money_review_queue WHERE id=?').get(rid);
    if (!row) throw moneyError('Review tidak ditemukan.', 404);
    const r = db.prepare(`UPDATE money_review_queue SET status='resolved',
      resolved_at=(NOW_LOCAL()), resolved_by=?, resolution=?
      WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='pending'`).run(actorName, why.slice(0, 500), rid);
    if (r.changes !== 1) throw moneyError('Review sudah selesai sebelumnya.', 409);
    // Audit DI DALAM transaksi sama; gagal audit = rollback resolve.
    if (!logMoneyAudit(db, {
        action: 'MONEY_REVIEW_RESOLVED', entity_type: 'money_review',
        entity_id: String(rid), actor_type: actor?.type || 'admin',
        actor_name: actorName,
        details: { reviewId: rid, kind: row.kind || '',
          entityType: row.entity_type || '', entityId: row.entity_id || '',
          amount: row.amount ?? null, reason: why.slice(0, 500) } }))
      throw new Error('Audit penyelesaian review gagal; resolve dibatalkan.');
    out = { changes: 1, id: rid };
  });
  return out;
}

/* ---------- Teknisi: mapping device ambigu ---------- */
/** Resolusi pelanggan device: kandidat unik saja; duplikat
 * pppoe/tag ke pelanggan berbeda = mapping belum cocok. */
function resolveDeviceCustomer(customers, { pppoeUsername = '', tags = [] } = {}) {
  const list = Array.isArray(customers) ? customers : [];
  const pu = String(pppoeUsername || '').trim().toLowerCase();
  const tagSet = new Set((tags || []).map((t) => String(t || '').trim()).filter(Boolean));
  const matches = new Map();
  for (const c of list) {
    const cPu = String(c.pppoe_username || '').trim().toLowerCase();
    const cTag = String(c.genieacs_tag || '').trim();
    if ((pu && pu !== 'n/a' && pu !== '-' && cPu === pu) ||
        (cTag && tagSet.has(cTag))) matches.set(Number(c.id), c);
  }
  const unique = [...matches.values()];
  if (unique.length === 1)
    return { customer: unique[0], ambiguous: false, mappingStatus: 'cocok' };
  if (unique.length > 1)
    return { customer: null, ambiguous: true, matches: unique,
      mappingStatus: 'mapping belum cocok',
      message: 'Mapping belum cocok: username/tag sama dipakai lebih dari satu pelanggan; tidak ditebak.' };
  return { customer: null, ambiguous: false, mappingStatus: 'belum terikat' };
}
/** Migrasi aman unik genieacs_tag non-kosong: duplikat existing
 * tidak crash, dicatat; index unik hanya dibuat bila bersih. */
function ensureGenieacsTagUnique(dbIn) {
  const db = core.getDb(dbIn);
  if (!tableExists(db, 'customers') || !hasCol(db, 'customers', 'genieacs_tag'))
    return { ok: false, duplicates: [] };
  let duplicates = [];
  try {
    duplicates = db.prepare(`SELECT LOWER(TRIM(genieacs_tag)) AS tag, COUNT(*) c
      FROM customers WHERE TRIM(COALESCE(genieacs_tag,''))<>''
      GROUP BY LOWER(TRIM(genieacs_tag)) HAVING COUNT(*)>1`).all()
      .map((r) => ({ tag: r.tag, count: Number(r.c) }));
  } catch (_) {}
  if (duplicates.length) {
    try {
      core.queueReview(db, { kind: 'genieacs_tag_duplicate',
        entityType: 'customer', entityId: duplicates[0].tag,
        reason: `Tag GenieACS duplikat pada ${duplicates.length} tag (${duplicates.map((d) => d.tag + ' x' + d.count).join(', ')}); mapping device ditandai belum cocok dan index unik belum dipasang sampai admin merapikan.`,
        dedupeKey: 'genieacs-tag-dup:' + core.fingerprint(duplicates.map((d) => d.tag + ':' + d.count)) });
    } catch (_) {}
    return { ok: false, duplicates, indexCreated: false };
  }
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_genieacs_tag_unique
      ON customers (LOWER(TRIM(genieacs_tag)))
      WHERE TRIM(COALESCE(genieacs_tag,''))<>''`);
    return { ok: true, duplicates: [], indexCreated: true };
  } catch (e) {
    return { ok: false, duplicates, indexCreated: false, error: String(e.message || e) };
  }
}
/** Meta pagination devices API server. */
function devicesMeta({ total = 0, returned = 0, limit = 0, offset = 0,
  partial = false, failedServers = [], sourceTotal = null,
  sourceTruncated = false, searchApplied = false, searched = null,
  statusApplied = false } = {}) {
  const t = Math.max(0, Math.floor(Number(total) || 0));
  const r = Math.max(0, Math.floor(Number(returned) || 0));
  const off = Math.max(0, Math.floor(Number(offset) || 0));
  const lim = Math.max(0, Math.floor(Number(limit) || 0)) || r;
  const failed = Array.isArray(failedServers) ? failedServers : [];
  const isPartial = partial === true || failed.length > 0 ||
    sourceTruncated === true;
  const hasMore = lim > 0 && (off + r) < t;
  const page = lim > 0 ? Math.floor(off / lim) + 1 : 1;
  const totalPages = lim > 0 ? Math.max(1, Math.ceil(t / lim)) : 1;
  return { total: t, returned: r, limit: lim, offset: off,
    page, totalPages, hasMore, hasNext: hasMore,
    nextPage: hasMore ? page + 1 : null,
    nextOffset: hasMore ? off + r : null,
    // truncated = daftar yang diterima belum tentu lengkap:
    // masih ada halaman berikutnya ATAU sumber ACS terpotong
    // batas server (total di sini hanya subset yang terbaca).
    truncated: hasMore || sourceTruncated === true,
    partial: isPartial, failedServers: failed,
    sourceTotal: sourceTotal === null || sourceTotal === undefined
      ? null : Math.max(0, Math.floor(Number(sourceTotal) || 0)),
    sourceTruncated: sourceTruncated === true,
    searchApplied: searchApplied === true,
    statusApplied: statusApplied === true,
    searched: searched === null || searched === undefined
      ? null : Math.max(0, Math.floor(Number(searched) || 0)),
    // Cakupan pencarian jujur: hanya perangkat yang lolos
    // wilayah peran + terbaca dari ACS (bukan seluruh ONU
    // bila partial/sourceTruncated).
    searchScope: isPartial
      ? 'Pencarian hanya di perangkat wilayah Anda yang berhasil dibaca dari ACS; daftar sebagian, hasil kosong bukan bukti perangkat tidak ada.'
      : 'Pencarian di seluruh perangkat wilayah Anda yang terbaca dari ACS.' };
}

/* ---------- Teknisi: spintax sah saja ---------- */
/** Parser spintax bersama: hanya pola {A|B} sah yang diurai;
 * kurung bukan spintax ({nama}, {123}, JSON) dibiarkan utuh. */
function parseSpintax35(text, rng = Math.random) {
  // Audit38 #9: kurung fakta bertanda renderer ditahan.
  let out = String(text ?? '')
    .replace(/\u0002\{\u0003/g, '\u0004')
    .replace(/\u0002\}\u0003/g, '\u0005');
  for (let round = 0; round < 10; round++) {
    let changed = false;
    out = out.replace(/\{([^{}]+)\}/g, (match, inner) => {
      if (!inner.includes('|')) return match;
      const choices = inner.split('|');
      if (choices.length < 2 || choices.some((c) => c.trim() === '')) return match;
      // Pilihan berisi placeholder {{...}} / kode bukan spintax sah.
      if (choices.some((c) => /[{}$]/.test(c))) return match;
      changed = true;
      const idx = Math.min(choices.length - 1,
        Math.max(0, Math.floor(rng() * choices.length)));
      return choices[idx];
    });
    if (!changed) break;
  }
  return out.replace(/\u0004/g, '{').replace(/\u0005/g, '}');
}


/* Audit41: batas laju broadcast manual. Default aman Imam
 * 15 pesan/batch + 80/jam; menaikkan di atas default wajib
 * konfirmasi, di atas plafon keras ditolak (anti-spam WA).
 * Nilai rusak/pecahan/negatif tidak ditebak jadi default. */
const BROADCAST_RATE_DEFAULTS41 = { batchSize: 15, hourlyLimit: 80 };
const BROADCAST_RATE_CAPS41 = { batchSize: 50, hourlyLimit: 200 };
function broadcastRateDecision41({ batchSize, hourlyLimit, confirm } = {}) {
  const parse = (raw, label, def, cap) => {
    if (raw === undefined || raw === null || String(raw).trim() === '')
      return { value: def };
    if (!/^\d+$/.test(String(raw).trim()))
      return { error: label + ' wajib angka bulat 1-' + cap + '.' };
    const n = Number(String(raw).trim());
    if (!Number.isSafeInteger(n) || n < 1 || n > cap)
      return { error: label + ' wajib angka bulat 1-' + cap + '.' };
    return { value: n };
  };
  const b = parse(batchSize, 'batchSize', BROADCAST_RATE_DEFAULTS41.batchSize,
    BROADCAST_RATE_CAPS41.batchSize);
  if (b.error) return { ok: false, status: 400, message: b.error };
  const h = parse(hourlyLimit, 'hourlyLimit',
    BROADCAST_RATE_DEFAULTS41.hourlyLimit, BROADCAST_RATE_CAPS41.hourlyLimit);
  if (h.error) return { ok: false, status: 400, message: h.error };
  const raised = b.value > BROADCAST_RATE_DEFAULTS41.batchSize ||
    h.value > BROADCAST_RATE_DEFAULTS41.hourlyLimit;
  const confirmed = confirm === true ||
    ['1', 'true', 'on', 'yes'].includes(String(confirm || '').trim().toLowerCase());
  if (raised && !confirmed)
    return { ok: false, status: 409, confirmRequired: true,
      message: 'Menaikkan laju broadcast di atas aman (batch ' +
        BROADCAST_RATE_DEFAULTS41.batchSize + ', per jam ' +
        BROADCAST_RATE_DEFAULTS41.hourlyLimit + ') wajib konfirmasi ' +
        'pengaturan pembayaran. Broadcast tidak dijalankan.' };
  return { ok: true, batchSize: b.value, hourlyLimit: h.value,
    raised, defaults: { ...BROADCAST_RATE_DEFAULTS41 } };
}

module.exports = {
  broadcastRateDecision41, BROADCAST_RATE_DEFAULTS41, BROADCAST_RATE_CAPS41,
  ensureSchema35, assertMoneyMutationAllowed, publicMaintenanceState,
  recordTopupCreditAmount, topupCreditedAmount,
  settleDebt35, SETTLE_METHODS,
  voucherSingleCashDecision, batchReceivableDue,
  batchDeleteReceivableDecision, recordBatchReceivableWriteOff,
  packagePriceDecision, SENSITIVE_SETTING_KEYS35, changedSensitiveSettings35,
  claimTelegramAction, finishTelegramAction, telegramErrorOutcome, TELEGRAM_CLAIM_TTL_MS,
  waPayAmountDecision, creditWaPayExcess, waBayarAdminPlan, settleWaPayAtomic,
  broadcastBotCampaignKey, broadcastQrOutcome, logMoneyAudit,
  backupContentTime, enqueueRestoreReconciliation, drainRestoreReconciliation,
  DIGIFLAZZ_DISABLED, digiflazzTerminalDecision,
  claimBroadcastCampaignRecipient, settleBroadcastCampaignClaim,
  claimEwalletEvent35, EWALLET_EVENT_RETRY_WINDOW_MS, resolveMoneyReview,
  resolveDeviceCustomer, ensureGenieacsTagUnique, devicesMeta,
  parseSpintax35,
  ...require('./bruteUnblockService'),
};
