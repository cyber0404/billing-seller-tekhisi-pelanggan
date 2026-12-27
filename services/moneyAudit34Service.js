'use strict';
/**
 * Audit34 kelompok UANG+TEKNISI WEB — pagar terpusat di atas
 * moneyAudit32/33. Semua fungsi DB menerima db eksplisit agar
 * teruji fixture lokal. Prinsip: ambigu = review, tidak kredit
 * tebakan, efek hanya sesudah commit, sekali saja, jujur status.
 */
const crypto = require('crypto');
const core = require('./moneyAudit32Service');
const m33 = require('./moneyAudit33Service');
const { strictMoney, moneyError, tableExists, hasCol } = core;
const moneyStatus42 = require('../utils/moneyStatus');

const _schemaCache = new WeakMap();
function ensureSchema34(dbIn, opts = {}) {
  const db = core.getDb(dbIn); core.ensureMoneyAudit32Schema(db);
  if (!opts.force && _schemaCache.has(db)) return _schemaCache.get(db);
  const warnings = [];
  const execSafe = (sql, label) => { try { db.exec(sql); } catch (e) { warnings.push({ label, error: String(e.message || e) }); } };
  execSafe(`CREATE TABLE IF NOT EXISTS money_maintenance_lock (
    id INTEGER PRIMARY KEY CHECK (id=1), active INTEGER DEFAULT 0,
    reason TEXT DEFAULT '', started_at DATETIME, started_by TEXT DEFAULT '',
    backup_name TEXT DEFAULT '', backup_at TEXT DEFAULT '')`, 'maintenance');
  execSafe(`CREATE TABLE IF NOT EXISTS cash_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT DEFAULT '',
    amount INTEGER NOT NULL DEFAULT 0, entity_type TEXT DEFAULT '',
    entity_id TEXT DEFAULT '', dedupe_key TEXT UNIQUE, note TEXT DEFAULT '',
    proven INTEGER DEFAULT 1, created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'cash-ledger');
  execSafe(`CREATE TABLE IF NOT EXISTS ewallet_event_claims (
    claim_key TEXT PRIMARY KEY, status TEXT DEFAULT 'processing',
    result TEXT DEFAULT '', claimed_at_ms INTEGER DEFAULT 0,
    finished_at_ms INTEGER DEFAULT 0, entity_type TEXT DEFAULT '',
    entity_id TEXT DEFAULT '')`, 'ewallet-claims');
  execSafe(`CREATE TABLE IF NOT EXISTS promo_quota_returns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER,
    invoice_id INTEGER, actor TEXT DEFAULT '', reason TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'promo-returns');
  execSafe(`CREATE TABLE IF NOT EXISTS proof_hash_releases (
    id INTEGER PRIMARY KEY AUTOINCREMENT, proof_hash TEXT DEFAULT '',
    actor TEXT DEFAULT '', reason TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'proof-releases');
  const addCol = (table, col, ddl) => {
    if (tableExists(db, table) && !hasCol(db, table, col))
      execSafe(`ALTER TABLE ${table} ADD COLUMN ${ddl}`, `${table}.${col}`);
  };
  addCol('invoices', 'paid_event_no', 'paid_event_no INTEGER DEFAULT 0');
  addCol('invoices', 'promo_marker', "promo_marker TEXT DEFAULT ''");
  addCol('public_voucher_orders', 'idempotency_fingerprint', "idempotency_fingerprint TEXT DEFAULT ''");
  addCol('proof_hash_registry', 'status', "status TEXT DEFAULT 'claimed'");
  addCol('proof_hash_registry', 'released_by', "released_by TEXT DEFAULT ''");
  addCol('proof_hash_registry', 'release_reason', "release_reason TEXT DEFAULT ''");
  addCol('cash_in', 'row_version', 'row_version INTEGER DEFAULT 1');
  addCol('expenses', 'row_version', 'row_version INTEGER DEFAULT 1');
  addCol('voucher_batches', 'settlement_difference', 'settlement_difference INTEGER DEFAULT 0');
  const out = { warnings };
  _schemaCache.set(db, out);
  return out;
}
function tx(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn)();
  return fn();
}

/* ---------- F3 maintenance lock restore ---------- */
function beginMaintenance(dbIn, { reason = 'restore database', actor = '', backupName = '', backupAt = '' } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const cur = db.prepare('SELECT * FROM money_maintenance_lock WHERE id=1').get();
  if (cur && Number(cur.active) === 1)
    throw moneyError('Mode pemeliharaan restore sudah aktif; tunggu proses sebelumnya selesai.', 409);
  db.prepare(`INSERT INTO money_maintenance_lock (id, active, reason, started_at, started_by, backup_name, backup_at)
    VALUES (1,1,?,(NOW_LOCAL()),?,?,?)
    ON CONFLICT(id) DO UPDATE SET active=1, reason=excluded.reason,
      started_at=(NOW_LOCAL()), started_by=excluded.started_by,
      backup_name=excluded.backup_name, backup_at=excluded.backup_at`)
    .run(String(reason).slice(0, 300), String(actor).slice(0, 120),
      String(backupName).slice(0, 200), String(backupAt).slice(0, 40));
  return maintenanceState(db);
}
function endMaintenance(dbIn) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  db.prepare('UPDATE money_maintenance_lock SET active=0 WHERE id=1').run();
  return maintenanceState(db);
}
function maintenanceState(dbIn) {
  const db = core.getDb(dbIn);
  if (!tableExists(db, 'money_maintenance_lock')) return { active: false };
  const r = db.prepare('SELECT * FROM money_maintenance_lock WHERE id=1').get();
  if (!r || Number(r.active) !== 1) return { active: false };
  return { active: true, reason: r.reason || '', startedAt: r.started_at || '',
    startedBy: r.started_by || '', backupName: r.backup_name || '', backupAt: r.backup_at || '' };
}
/** Tolak callback/pembayaran/cron/WA uang selama restore. */
function assertNotMaintenance(dbIn, kind = 'pembayaran') {
  const st = maintenanceState(dbIn);
  if (st.active) {
    // Audit40 integrasi: alasan mentah server (Inggris + nama
    // berkas cadangan) tidak bocor ke seller/teknisi/kolektor/
    // pelanggan; banner admin tetap menampilkan alasan terjemahan.
    const e = moneyError(`Sistem sedang pemeliharaan pemulihan basis data; ${kind} ditolak sementara, coba lagi sesudah selesai. Tidak ada uang yang diproses.`, 503);
    e.maintenance = true;
    // Audit41: penolakan maintenance terbukti sebelum efek apa
    // pun; kunci idempotency pemanggil aman dilepas untuk retry.
    e.definiteNoEffect = true; throw e;
  }
  return true;
}
const MONEY_SCHEMA_TABLES = ['customers', 'invoices', 'users', 'packages', 'agents',
  'agent_transactions', 'customer_topup_requests', 'agent_topup_requests',
  'public_voucher_orders', 'money_review_queue', 'money_reversals', 'money_debts',
  // Audit41: tabel kas + kolektor wajib ada di backup yang direstore;
  // hilang = kas/riwayat kolektor hilang diam-diam sesudah restore.
  'cash_in', 'expenses', 'cash_ledger', 'collector_payment_requests',
  // Audit42 #10: seluruh tabel uang kritis. Backup lama yang
  // belum punya tabel ini ditolak jujur sebelum restore, bukan
  // direstore lalu donasi/voucher/setor/idempotency hilang.
  'public_donation_orders', 'voucher_batches', 'vouchers',
  'batch_settlements', 'debt_settlements', 'money_idempotency_keys',
  'webhook_payment_notifs', 'agent_hotspot_prices', 'voucher_packages',
  'collectors', 'cashier_money_ledger'];
function validateMoneySchema(db) {
  const missing = MONEY_SCHEMA_TABLES.filter((t) => !tableExists(db, t));
  const colChecks = [['invoices', 'amount'], ['invoices', 'status'],
    ['customers', 'balance'], ['agents', 'balance'],
    ['cash_in', 'amount'], ['cash_in', 'date'],
    ['expenses', 'amount'], ['expenses', 'date'],
    ['cash_ledger', 'amount'], ['cash_ledger', 'kind'],
    ['collector_payment_requests', 'amount'],
    ['collector_payment_requests', 'status'],
    ['collector_payment_requests', 'collector_id'],
    ['money_debts', 'amount'], ['money_debts', 'status'],
    ['money_debts', 'owner_type'], ['money_debts', 'owner_id'],
    ['public_donation_orders', 'amount'], ['public_donation_orders', 'status'],
    ['voucher_batches', 'price'], ['voucher_batches', 'status'],
    ['voucher_batches', 'settlement_status'],
    ['vouchers', 'batch_id'], ['vouchers', 'code'], ['vouchers', 'status'],
    ['batch_settlements', 'batch_id'], ['batch_settlements', 'amount'],
    ['debt_settlements', 'debt_id'], ['debt_settlements', 'amount'],
    ['money_idempotency_keys', 'scope_key'],
    ['money_idempotency_keys', 'fingerprint'],
    ['money_idempotency_keys', 'state'],
    ['money_idempotency_keys', 'updated_at'],
    ['webhook_payment_notifs', 'parsed_amount'],
    ['webhook_payment_notifs', 'matched_invoice_id'],
    ['agent_hotspot_prices', 'agent_id'],
    ['agent_hotspot_prices', 'buy_price'],
    ['agent_hotspot_prices', 'sell_price'],
    ['voucher_packages', 'profile_name'], ['voucher_packages', 'price'],
    ['collectors', 'is_active'], ['collectors', 'auto_approve'],
    ['cashier_money_ledger', 'amount'], ['cashier_money_ledger', 'kind'],
    ['public_voucher_orders', 'price'], ['public_voucher_orders', 'status'],
    ['agent_transactions', 'agent_id'], ['agent_transactions', 'type'],
    ['packages', 'price'], ['packages', 'billing_type']];
  const missingCols = colChecks.filter(([t, c]) => tableExists(db, t) && !hasCol(db, t, c))
    .map(([t, c]) => `${t}.${c}`);
  return { ok: missing.length === 0 && missingCols.length === 0, missing, missingCols };
}
/** Pembayaran sesudah titik backup: wajib rekonsiliasi sesudah restore. */
function paymentsAfterBackup(dbIn, backupAt, opts = {}) {
  const db = core.getDb(dbIn);
  const since = String(backupAt || '');
  if (!since) return [];
  // Audit35 S14: cakupan luas + tanpa LIMIT 500 yang menghilangkan
  // data; pagination eksplisit hanya bila pemanggil meminta.
  const limit = Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : null;
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const out = [];
  const seen36 = new Set();
  const q = (table, label, amountExpr, atExpr, where) => {
    if (!tableExists(db, table)) return;
    try {
      const rows = db.prepare(`SELECT id, ${amountExpr} AS amount, ${atExpr} AS at
        FROM ${table} WHERE ${where} AND ${atExpr} > ? ORDER BY id ASC`).all(since);
      for (const r of rows) {
        // Audit36 #11: query tumpang-tindih (mis. topup pelanggan
        // + manual_balance_customer baris sama) tidak dobel.
        const entityKey = table + ':' + r.id;
        if (seen36.has(entityKey)) continue;
        seen36.add(entityKey);
        out.push({ kind: label, id: r.id, amount: r.amount, at: r.at });
      }
    } catch (_) {}
  };
  const paid = "LOWER(TRIM(COALESCE(status,'')))";
  // Audit43 #4: nominal rekonsiliasi = nominal PENUH diterima
  // (credit_amount / qris_amount_unique konsisten / dasar+kode
  // unik), bukan dasar saja. Kolom yang tidak ada di skema lama
  // tidak disebut agar query tidak gagal lalu tertelan catch.
  const fullAmt43 = (table, baseCol) => {
    const parts = [];
    if (hasCol(db, table, 'credit_amount')) {
      // Audit44 #4: credit_amount rekonsiliasi wajib bulat dan
      // konsisten dasar/kode unik, sama topupCreditedAmount.
      const codeCond44 = hasCol(db, table, 'qris_unique_code')
        ? `AND (COALESCE(qris_unique_code,0)=0
            OR credit_amount - ${baseCol} = qris_unique_code)` : '';
      parts.push(`CASE WHEN credit_amount > 0
        AND credit_amount = CAST(credit_amount AS INTEGER)
        AND (credit_amount = ${baseCol}
          OR credit_amount - ${baseCol} BETWEEN 1 AND 999)
        ${codeCond44} THEN credit_amount END`);
    }
    if (hasCol(db, table, 'qris_amount_unique') &&
        hasCol(db, table, 'qris_unique_code'))
      parts.push(`CASE WHEN qris_unique_code BETWEEN 1 AND 999
        AND qris_unique_code = CAST(qris_unique_code AS INTEGER)
        AND qris_amount_unique = ${baseCol} + qris_unique_code
        THEN qris_amount_unique END`);
    if (hasCol(db, table, 'qris_unique_code'))
      parts.push(`CASE WHEN qris_unique_code BETWEEN 1 AND 999
        AND qris_unique_code = CAST(qris_unique_code AS INTEGER)
        THEN ${baseCol} + qris_unique_code END`);
    parts.push(baseCol);
    return `COALESCE(${parts.join(', ')})`;
  };
  q('invoices', 'invoice', fullAmt43('invoices', 'amount'), 'COALESCE(paid_at, created_at)', `${paid} IN ('paid','lunas')`);
  q('customer_topup_requests', 'customer_topup', fullAmt43('customer_topup_requests', 'amount'), 'COALESCE(paid_at, created_at)', `${paid} IN ('paid','lunas','success')`); // Audit45 #4
  q('agent_topup_requests', 'agent_topup', fullAmt43('agent_topup_requests', 'amount'), 'COALESCE(paid_at, created_at)', `${paid} IN ('paid','lunas','success')`); // Audit45 #4
  q('public_voucher_orders', 'voucher_order', fullAmt43('public_voucher_orders', 'price'), 'COALESCE(paid_at, fulfilled_at, created_at)', `${paid} IN ('paid','lunas','success','fulfilling','fulfilled') /* Audit46 #5 */`);
  q('public_donation_orders', 'donation', fullAmt43('public_donation_orders', 'amount'), 'COALESCE(paid_at, created_at)', `${paid} IN ('paid','lunas','success')`);
  q('cash_in', 'cash_in', 'amount', 'COALESCE(created_at, date)', '1=1');
  q('expenses', 'expense', 'amount', 'COALESCE(created_at, date)', '1=1');
  q('cash_ledger', 'cash_ledger', 'amount', 'created_at', '1=1');
  q('batch_settlements', 'batch_settlement', 'amount', 'created_at', '1=1');
  q('voucher_batches', 'voucher_batch_physical',
    hasCol(db, 'voucher_batches', 'price') ? 'price' : '0', 'created_at',
    "LOWER(TRIM(COALESCE(settlement_status,'')))='physical_unsettled'");
  q('money_debts', 'debt_settlement',
    hasCol(db, 'money_debts', 'settled_amount') ? 'settled_amount' : 'amount',
    'COALESCE(settled_at, created_at)', `${paid}='settled'`);
  // Saldo manual: topup manual admin + ledger saldo seller.
  // Audit43 #4: kolom benar customer_topup_requests =
  // payment_gateway (bukan payment_method) dan
  // agent_transactions = amount_buy/amount_sell (tidak ada kolom
  // amount). Query lama gagal senyap di catch sehingga topup
  // manual sesudah titik backup hilang dari rekonsiliasi.
  const custGw43 = hasCol(db, 'customer_topup_requests', 'payment_gateway')
    ? 'payment_gateway'
    : (hasCol(db, 'customer_topup_requests', 'payment_method')
      ? 'payment_method' : null);
  if (custGw43) q('customer_topup_requests', 'manual_balance_customer',
    fullAmt43('customer_topup_requests', 'amount'),
    'COALESCE(paid_at, created_at)',
    `${paid} IN ('paid','lunas','success') AND UPPER(TRIM(COALESCE(${custGw43},''))) LIKE 'MANUAL%'`); // Audit45 #4
  // Ledger topup seller: manual saja (source manual*). Baris
  // gateway sudah terwakili agent_topup_requests, jangan dobel.
  // Legacy tanpa source: hanya bila tidak ada request paid yang
  // cocok agent+nominal penuh+tanggal (uang yang sama).
  const agentSrc43 = hasCol(db, 'agent_transactions', 'source')
    ? "LOWER(TRIM(COALESCE(source,''))) LIKE 'manual%'" : null;
  const agentLegacy43 = tableExists(db, 'agent_topup_requests')
    ? `NOT EXISTS (SELECT 1 FROM agent_topup_requests r
        WHERE r.agent_id = agent_transactions.agent_id
          AND LOWER(TRIM(COALESCE(r.status,''))) IN ('paid','lunas','success') /* Audit45 #4 */
          AND date(COALESCE(r.paid_at, r.created_at)) = date(agent_transactions.created_at)
          AND (r.amount = agent_transactions.amount_buy
            ${hasCol(db, 'agent_topup_requests', 'credit_amount') ? 'OR r.credit_amount = agent_transactions.amount_buy' : ''}
            ${hasCol(db, 'agent_topup_requests', 'qris_amount_unique') ? 'OR r.qris_amount_unique = agent_transactions.amount_buy' : ''}
            ${hasCol(db, 'agent_topup_requests', 'qris_unique_code') ? 'OR r.amount + COALESCE(r.qris_unique_code,0) = agent_transactions.amount_buy' : ''}))`
    : '1=1';
  q('agent_transactions', 'manual_balance_agent',
    'COALESCE(NULLIF(amount_buy,0), amount_sell)', 'created_at',
    "LOWER(TRIM(COALESCE(type,''))) IN ('topup','adjustment','manual_topup','credit')"
    + (agentSrc43 ? ` AND (${agentSrc43} OR (TRIM(COALESCE(source,''))='' AND ${agentLegacy43}))`
      : ` AND ${agentLegacy43}`));
  q('money_reversals', 'money_reversal', 'amount', 'created_at', '1=1');
  // Audit41: uang kolektor sesudah titik backup (pending = tunai
  // sudah di tangan kolektor, approved = sudah dilunaskan) wajib
  // masuk daftar rekonsiliasi restore, status ternormalisasi.
  q('collector_payment_requests', 'collector_payment', 'amount',
    hasCol(db, 'collector_payment_requests', 'decided_at')
      ? "CASE WHEN " + paid + "='approved' THEN COALESCE(decided_at, created_at) ELSE created_at END"
      : 'created_at',
    paid + " IN ('pending','approved')");
  out.sort((a, b) => String(a.at).localeCompare(String(b.at)) || Number(a.id) - Number(b.id));
  return limit === null ? out : out.slice(offset, offset + limit);
}

/* ---------- F2/S26 dedupe perintah uang WA/Telegram ---------- */
function waMoneyDedupeKey({ phone = '', chatId = '', messageId = '', command = '' } = {}) {
  const who = String(chatId || phone || '').replace(/\s+/g, '');
  return 'wa-money34:' + core.fingerprint([who, String(messageId || ''), String(command || '').toLowerCase()]);
}
/**
 * Klaim dedupe HANYA sesudah rate-limit lolos: pesan yang kena
 * rate-limit tidak membakar messageId (boleh kirim ulang sah).
 */
function claimWaMoneyCommand(dbIn, { phone, chatId, messageId, command, rateLimitPassed } = {}) {
  if (!String(messageId || '').trim())
    return { claimed: false, reason: 'tanpa-message-id', message: 'Pesan tanpa ID unik; perintah uang ditahan agar tidak dobel.' };
  if (rateLimitPassed !== true)
    return { claimed: false, reason: 'rate-limit', burned: false,
      message: 'Terlalu cepat; tunggu sebentar lalu kirim ulang perintah yang sama.' };
  const db = core.getDb(dbIn); ensureSchema34(db);
  const key = waMoneyDedupeKey({ phone, chatId, messageId, command });
  const claimed = core.claimDedupe(db, key, { kind: 'wa_money_command',
    entityType: String(command || ''), entityId: String(chatId || phone || '') });
  return { claimed, key, duplicate: !claimed,
    message: claimed ? '' : 'Perintah ini sudah pernah diproses (pesan sama), tidak dijalankan ulang.' };
}
function claimTelegramMoneyUpdate(dbIn, { updateId, chatId, command, rateLimitPassed } = {}) {
  if (updateId === undefined || updateId === null || String(updateId).trim() === '')
    return { claimed: false, reason: 'tanpa-update-id', message: 'Update Telegram tanpa ID; perintah uang ditahan.' };
  if (rateLimitPassed !== true)
    return { claimed: false, reason: 'rate-limit', burned: false, message: 'Terlalu cepat; kirim ulang.' };
  const db = core.getDb(dbIn); ensureSchema34(db);
  const key = 'tg-money34:' + core.fingerprint([String(chatId || ''), String(updateId), String(command || '').toLowerCase()]);
  const claimed = core.claimDedupe(db, key, { kind: 'telegram_money_command',
    entityType: String(command || ''), entityId: String(chatId || '') });
  return { claimed, key, duplicate: !claimed,
    message: claimed ? '' : 'Perintah Telegram ini sudah pernah diproses, tidak dijalankan ulang.' };
}

/* ---------- S26/T6 nominal ketat + target ambigu ---------- */
/** Nominal rupiah ketikan manusia: digit / pemisah ribuan sah saja.
 * 50rb, -5000, 1e6, 50,5, 50.5 -> null (bukan 50/5000/16). */
function parseStrictRupiahInput(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 && raw <= core.MAX_MONEY ? raw : null;
  let s = String(raw ?? '').trim().toLowerCase().replace(/^rp\.?\s*/, '').replace(/\s+/g, '');
  if (!s || !/^\d[\d.,]*$/.test(s)) return null;
  if (/^\d+$/.test(s)) { const n = Number(s); return Number.isSafeInteger(n) && n > 0 && n <= core.MAX_MONEY ? n : null; }
  if (/^\d{1,3}([.]\d{3})+$/.test(s)) { const n = Number(s.replace(/\./g, '')); return n > 0 && n <= core.MAX_MONEY ? n : null; }
  return null;
}
/** Angka target WA seller: bisa ID invoice ATAU ID pelanggan. */
function resolveSellerPayTarget(dbIn, rawTarget) {
  const db = core.getDb(dbIn);
  const s = String(rawTarget ?? '').trim();
  const explicitInv = s.match(/^(?:inv(?:oice)?[-\s#]?)(\d+)$/i);
  const explicitCust = s.match(/^(?:pelanggan|customer|cust|id)[-\s#]?(\d+)$/i);
  const plain = s.match(/^(\d+)$/);
  const num = Number((explicitInv || explicitCust || plain || [])[1]);
  if (!Number.isSafeInteger(num) || num <= 0)
    return { ok: false, ambiguous: false, message: 'Format belum jelas. Pakai: bayar inv-<id tagihan> atau bayar pelanggan-<id pelanggan>.' };
  const inv = tableExists(db, 'invoices')
    ? db.prepare('SELECT id, customer_id, amount, status FROM invoices WHERE id=?').get(num) : null;
  const cust = tableExists(db, 'customers')
    ? db.prepare('SELECT id, name FROM customers WHERE id=?').get(num) : null;
  if (explicitInv) return inv ? { ok: true, kind: 'invoice', invoice: inv }
    : { ok: false, message: `Tagihan inv-${num} tidak ditemukan.` };
  if (explicitCust) return cust ? { ok: true, kind: 'customer', customer: cust }
    : { ok: false, message: `Pelanggan ${num} tidak ditemukan.` };
  if (inv && cust && Number(inv.customer_id) !== num)
    return { ok: false, ambiguous: true,
      message: `Angka ${num} ambigu: bisa tagihan inv-${num} atau pelanggan ${num}. Tulis jelas: bayar inv-${num} atau bayar pelanggan-${num}.` };
  if (inv) return { ok: true, kind: 'invoice', invoice: inv };
  if (cust) return { ok: true, kind: 'customer', customer: cust };
  return { ok: false, message: `Tagihan/pelanggan ${num} tidak ditemukan.` };
}
/** Kandidat seller ambigu: jangan ambil yang pertama. */
function resolveUniqueCandidate(rows, label = 'seller') {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return { ok: false, message: `${label} tidak ditemukan.` };
  if (list.length > 1) return { ok: false, ambiguous: true,
    message: `Ditemukan ${list.length} ${label} yang cocok; sebut username/ID persis agar tidak salah orang.` };
  return { ok: true, row: list[0] };
}

/* ---------- T5 satu fungsi pusat tambah saldo + offset hutang ---------- */
function creditBalanceWithDebtOffset(dbIn, { ownerType, ownerId, amount, actorName = 'Admin',
  source = 'manual', dedupeKey = '', note = '', recordCash = true, cashProven = true,
  cashKind = '' } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  assertNotMaintenance(db, 'topup saldo');
  const isAgent = ownerType === 'agent';
  if (!isAgent && ownerType !== 'customer') throw moneyError('Jenis pemilik saldo tidak dikenal.', 400);
  const oid = require('../utils/moneyStatus').strictPositiveId44(ownerId) ?? 0; // ID ketat: 1e2/true/[1] ditolak
  const amt = strictMoney(amount, { min: 1 });
  if (!Number.isSafeInteger(oid) || oid <= 0) throw moneyError('ID pemilik saldo tidak valid.', 400);
  if (amt === null) throw moneyError('Nominal topup tidak valid (wajib rupiah utuh).', 400);
  const table = isAgent ? 'agents' : 'customers';
  let out = null;
  tx(db, () => {
    if (dedupeKey) {
      const claimed = core.claimDedupe(db, 'credit34:' + dedupeKey,
        { kind: 'credit_balance', entityType: ownerType, entityId: String(oid) });
      if (!claimed) { out = { claimed: false, duplicate: true }; return; }
    }
    const owner = db.prepare(`SELECT balance FROM ${table} WHERE id=?`).get(oid);
    if (!owner) throw moneyError('Pemilik saldo tidak ditemukan.', 404);
    const before = strictMoney(owner.balance ?? 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    if (before === null) throw moneyError('Saldo pemilik belum terbaca utuh.', 409);
    const offset = m33.offsetOpenDebts(db, { ownerType, ownerId: oid, creditAmount: amt, actorName });
    const after = before + offset.creditAfterOffset;
    if (!Number.isSafeInteger(after)) throw moneyError('Saldo melebihi batas aman.', 409);
    const upd = db.prepare(`UPDATE ${table} SET balance=? WHERE id=? AND COALESCE(balance,0)=?`)
      .run(after, oid, before);
    if (upd.changes !== 1) throw moneyError('Saldo berubah bersamaan; muat ulang.', 409);
    // Ledger sisa kredit (yang benar-benar masuk saldo) + offset.
    if (isAgent && tableExists(db, 'agent_transactions')) {
      // Audit35 S16: sumber terstruktur, bukan kata di note.
      const src35 = ['gateway','manual_verified','cash_verified'].includes(String(source||'').toLowerCase())
        ? String(source).toLowerCase()
        : (cashProven ? 'manual_verified' : 'manual_unproven');
      try { require('./moneyAudit35Service').ensureSchema35(db); } catch (_) {}
      const hasSrc35 = hasCol(db, 'agent_transactions', 'source');
      db.prepare(hasSrc35
        ? `INSERT INTO agent_transactions (agent_id, type, amount_buy, amount_sell, fee,
            balance_before, balance_after, note, source, created_at) VALUES (?, 'topup', ?, ?, 0, ?, ?, ?, ?, (NOW_LOCAL()))`
        : `INSERT INTO agent_transactions (agent_id, type, amount_buy, amount_sell, fee,
            balance_before, balance_after, note, created_at) VALUES (?, 'topup', ?, ?, 0, ?, ?, ?, (NOW_LOCAL()))`)
        .run(...(hasSrc35
          ? [oid, amt, offset.creditAfterOffset, before, after,
             `Topup ${source} oleh ${actorName}${offset.offsetTotal > 0 ? ` | offset hutang Rp ${offset.offsetTotal.toLocaleString('id-ID')}, sisa masuk saldo Rp ${offset.creditAfterOffset.toLocaleString('id-ID')}` : ''}${note ? ' | ' + String(note).slice(0, 200) : ''}`, src35]
          : [oid, amt, offset.creditAfterOffset, before, after,
             `Topup ${source} oleh ${actorName}${offset.offsetTotal > 0 ? ` | offset hutang Rp ${offset.offsetTotal.toLocaleString('id-ID')}, sisa masuk saldo Rp ${offset.creditAfterOffset.toLocaleString('id-ID')}` : ''}${note ? ' | ' + String(note).slice(0, 200) : ''}`]));
    }
    if (!isAgent && tableExists(db, 'customer_topup_requests')) {
      db.prepare(`INSERT INTO customer_topup_requests (customer_id, amount, payment_gateway,
        payment_reference, payment_payload, status, paid_at, created_at, updated_at)
        VALUES (?,?, 'MANUAL_TOPUP', ?, ?, 'paid', (NOW_LOCAL()), (NOW_LOCAL()), (NOW_LOCAL()))`)
        .run(oid, amt, `Topup ${source} oleh ${actorName}`,
          JSON.stringify({ source, creditAfterOffset: offset.creditAfterOffset, offsetTotal: offset.offsetTotal }));
    }
    if (recordCash) recordCashLedger(db, { kind: cashKind || (isAgent ? 'agent_topup' : 'customer_topup'),
      amount: amt, entityType: ownerType, entityId: oid, proven: cashProven,
      dedupeKey: dedupeKey ? 'cash:' + dedupeKey : '',
      note: `Topup ${source} ${ownerType} #${oid} oleh ${actorName}` });
    out = { claimed: true, ownerType, ownerId: oid, amount: amt,
      creditAfterOffset: offset.creditAfterOffset, offsetTotal: offset.offsetTotal,
      applied: offset.applied, balanceBefore: before, balanceAfter: after };
  });
  return out;
}

/* ---------- T7 guard generate tagihan pusat ---------- */
function invoiceGenerationGuard({ customer, pkg, allowActivation = false } = {}) {
  if (!customer) return { ok: false, reason: 'pelanggan-tidak-ada', message: 'Pelanggan tidak ditemukan.' };
  const status = String(customer.status || '').trim().toLowerCase();
  // Audit45 #3: alias legacy dinormalkan satu definisi pusat.
  const canonical45 = moneyStatus42.normalizeCustomerStatusAlias45(customer.status);
  const allowed = allowActivation ? ['active', 'ditangguhkan', 'suspended', 'isolated']
    : ['active', 'ditangguhkan'];
  if (!canonical45 || !allowed.includes(canonical45))
    return { ok: false, reason: 'status-nonaktif', message: `Pelanggan berstatus ${status || '-'}; tagihan baru tidak diterbitkan.` };
  if (!pkg) return { ok: false, reason: 'paket-tidak-ada', message: 'Paket pelanggan tidak ditemukan.' };
  // Keputusan Imam 25 Des 2026: paket nonaktif = paket lama.
  // Pelanggan lama yang sudah di paket itu TETAP bisa generate
  // tagihan (banyak pelanggan di paket lama); paket nonaktif
  // hanya tidak ditawarkan ke pelanggan baru/pindah paket
  // (guard pasang baru di techPortal/customerAPI tetap jalan).
  if (moneyStatus42.isPrepaidBillingType(pkg.billing_type))
    return { ok: false, reason: 'prepaid', message: 'Pelanggan prabayar; masa aktif diatur expired_at, bukan tagihan pascabayar.' };
  const price = strictMoney(pkg.price, { min: 0 });
  if (price === null)
    return { ok: false, reason: 'harga-rusak', message: 'Harga paket tidak valid; tagihan Rp0 lunas TIDAK dibuat. Perbaiki harga paket dulu.' };
  if (pkg.promo_price !== null && pkg.promo_price !== undefined && pkg.promo_price !== '' &&
      strictMoney(pkg.promo_price, { min: 0 }) === null)
    return { ok: false, reason: 'promo-rusak', message: 'Harga promo paket tidak valid; tagihan tidak diterbitkan.' };
  const usedRaw = customer.promo_cycles_used;
  const used = strictMoney(usedRaw ?? 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
  return { ok: true, price, promoUsedValid: used !== null,
    // promo_cycles_used negatif/rusak: kuota dianggap HABIS,
    // bukan nol (promo tidak mengulang gratis).
    promoUsedEffective: used === null ? Number.MAX_SAFE_INTEGER : used };
}

/* ---------- T8/T14 paid event + efek sesudah commit ---------- */
function bumpPaidEventNo(dbIn, invoiceId) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  if (!hasCol(db, 'invoices', 'paid_event_no')) return 1;
  const r = db.prepare(`UPDATE invoices SET paid_event_no=COALESCE(paid_event_no,0)+1 WHERE id=?`).run(invoiceId);
  if (r.changes !== 1) return 1;
  const row = db.prepare('SELECT paid_event_no FROM invoices WHERE id=?').get(invoiceId);
  return Math.max(1, Number(row?.paid_event_no || 1));
}
function invoicePaidDedupeKey(invoiceId, paidEventNo) {
  return `payment:invoice:${invoiceId}:${Math.max(1, Number(paidEventNo) || 1)}`;
}
/** Rollback prepaid hanya masa yang benar ditambah pembayaran ini. */
function prepaidRollbackDays({ amount, durationDays, renewedDays } = {}) {
  if (!(Number(amount) > 0)) return 0; // Rp0/tidak perpanjang
  const renewed = strictMoney(renewedDays, { min: 0 });
  if (renewed !== null) return renewed;
  const dur = strictMoney(durationDays, { min: 1 });
  return dur === null ? 0 : dur;
}

/* ---------- T9 klaim e-wallet atomik ---------- */
const EWALLET_CLAIM_TTL_MS = 5 * 60 * 1000;
/**
 * Sidik jari isi (tanpa event ID) yang sudah terkredit TIDAK
 * permanen: hanya jendela anti-redelivery 24 jam. Pembayaran
 * sah berikutnya berteks/nominal sama (mis. voucher sama besok
 * atau bulan depan) boleh diproses lagi dan hanya terkredit
 * bila ada kandidat pending baru yang cocok. Event ID asli
 * tetap identitas permanen: credited tidak pernah dibuka lagi.
 */
const EWALLET_FINGERPRINT_CREDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
function claimEwalletEvent(dbIn, { eventId = '', fingerprintValue = '', nowMs = Date.now() } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const key = eventId ? 'event:' + String(eventId) : 'fp:' + String(fingerprintValue || '');
  if (key === 'fp:' || key === 'event:') return { claimed: false, reason: 'tanpa-kunci' };
  let out = null;
  tx(db, () => {
    const row = db.prepare('SELECT * FROM ewallet_event_claims WHERE claim_key=?').get(key);
    if (row && row.status === 'credited') {
      const creditedAtMs = Number(row.finished_at_ms || row.claimed_at_ms || 0);
      const fpWindowExpired = !eventId && creditedAtMs > 0 &&
        nowMs - creditedAtMs >= EWALLET_FINGERPRINT_CREDIT_WINDOW_MS;
      if (!fpWindowExpired) {
        out = { claimed: false, duplicate: true, status: 'credited', key };
        return;
      }
      // Jendela sidik jari lewat: jatuh ke klaim ulang di bawah.
    }
    if (row && row.status === 'processing' && nowMs - Number(row.claimed_at_ms || 0) < EWALLET_CLAIM_TTL_MS) {
      out = { claimed: false, duplicate: true, status: 'processing', key }; return;
    }
    // ambiguous/no_candidate/failed/basi: boleh proses ulang aman.
    db.prepare(`INSERT INTO ewallet_event_claims (claim_key, status, claimed_at_ms)
      VALUES (?,'processing',?) ON CONFLICT(claim_key) DO UPDATE SET
      status='processing', claimed_at_ms=excluded.claimed_at_ms, result=''`).run(key, nowMs);
    out = { claimed: true, key };
  });
  return out;
}
function finishEwalletEvent(dbIn, key, result, { entityType = '', entityId = '', nowMs = Date.now() } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const status = ['credited', 'ambiguous', 'no_candidate', 'failed'].includes(result) ? result : 'failed';
  const r = db.prepare(`UPDATE ewallet_event_claims SET status=?, result=?, finished_at_ms=?,
    entity_type=?, entity_id=? WHERE claim_key=? AND status='processing'`)
    .run(status, status, nowMs, String(entityType || ''), String(entityId ?? ''), String(key || ''));
  return { changes: r.changes, status, consumed: status === 'credited' };
}

/* ---------- T10 satu definisi omzet bersih ---------- */
/** Omzet bersih = penjualan - reversal, reversal di periode reversal. */
function netOmzet({ sales = [], reversals = [], from = '', to = '' } = {}) {
  const inPeriod = (d) => { const s = String(d || '').slice(0, 10);
    return (!from || s >= from) && (!to || s <= to); };
  const saleTotal = sales.filter((r) => inPeriod(r.date || r.created_at))
    .reduce((s, r) => s + (strictMoney(r.amount ?? r.amount_sell, { min: 0 }) || 0), 0);
  const reversalTotal = reversals.filter((r) => inPeriod(r.date || r.created_at))
    .reduce((s, r) => s + Math.abs(strictMoney(r.amount ?? r.amount_sell, { min: 0, max: Number.MAX_SAFE_INTEGER }) || 0), 0);
  return { saleTotal, reversalTotal, net: saleTotal - reversalTotal };
}
/** Ranking seller: salin baris, cache omzet tidak termutasi. */
function rankSellers(rows) {
  return (rows || []).map((r) => ({ ...r }))
    .sort((a, b) => (Number(b.omzet ?? b.total ?? 0) - Number(a.omzet ?? a.total ?? 0)));
}
const NET_OMZET_SQL_NOTE = 'penjualan periode penjualan dikurangi reversal periode reversal';

/* ---------- T11/S15/S21 ledger kas riil ---------- */
function recordCashLedger(dbIn, { kind, amount, entityType = '', entityId = '',
  dedupeKey = '', note = '', proven = true, date = '', allowMaintenance = false } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  // Audit35 T4: ledger kas = mutasi uang; maintenance restore
  // menahan semua jalur yang belum guard di hulunya.
  if (!allowMaintenance) assertNotMaintenance(db, 'pencatatan kas');
  const amt = strictMoney(amount, { min: -core.MAX_MONEY, max: core.MAX_MONEY });
  if (amt === null || amt === 0) return { recorded: false, reason: 'nominal-nol/tidak-valid' };
  const dk = dedupeKey || core.fingerprint(['cash', kind, entityType, entityId, amt, note, Math.random()]);
  try {
    const r = date
      ? db.prepare(`INSERT INTO cash_ledger (kind, amount, entity_type, entity_id, dedupe_key, note, proven, created_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(String(kind || ''), amt, String(entityType || ''),
          String(entityId ?? ''), dk, String(note || '').slice(0, 500), proven ? 1 : 0, String(date))
      : db.prepare(`INSERT INTO cash_ledger (kind, amount, entity_type, entity_id, dedupe_key, note, proven)
          VALUES (?,?,?,?,?,?,?)`).run(String(kind || ''), amt, String(entityType || ''),
          String(entityId ?? ''), dk, String(note || '').slice(0, 500), proven ? 1 : 0);
    return { recorded: r.changes === 1, id: Number(r.lastInsertRowid), dedupeKey: dk };
  } catch (e) {
    if (/unique|constraint/i.test(String(e.message))) return { recorded: false, duplicate: true, dedupeKey: dk };
    throw e;
  }
}
function cashLedgerSummary(dbIn, from, to) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const rows = db.prepare(`SELECT kind, COALESCE(SUM(amount),0) total, COUNT(*) c
    FROM cash_ledger WHERE proven=1 AND substr(created_at,1,10) BETWEEN ? AND ?
    GROUP BY kind`).all(String(from), String(to));
  const byKind = {};
  let total = 0;
  for (const r of rows) { byKind[r.kind] = Number(r.total); total += Number(r.total); }
  const unproven = db.prepare(`SELECT COALESCE(SUM(amount),0) total FROM cash_ledger
    WHERE proven=0 AND substr(created_at,1,10) BETWEEN ? AND ?`).get(String(from), String(to));
  return { total, byKind, unprovenTotal: Number(unproven?.total || 0) };
}
/** Refund: balik jumlah benar terkredit; selisih tak persis = review. */
function refundAmountDecision({ creditedAmount, refundAmount, baseAmount, uniqueCode = 0 } = {}) {
  const credited = strictMoney(creditedAmount, { min: 1 });
  const refund = strictMoney(refundAmount, { min: 1 });
  if (credited === null || refund === null)
    return { action: 'review', reason: 'nominal-tidak-terbaca',
      message: 'Nominal terkredit/refund tidak terbaca utuh; masuk Money Review, tidak dibalik otomatis.' };
  const base = strictMoney(baseAmount, { min: 0 });
  const code = strictMoney(uniqueCode, { min: 0 }) || 0;
  // Audit43 #1: nominal PENUH dasar+kode unik (1-999) adalah
  // refund sah kelas yang sama untuk topup seller/pelanggan,
  // invoice, voucher, dan donasi, walau catatan terkredit lama
  // hanya menyimpan dasar. Refund dasar saja saat kode unik ada
  // TIDAK dibalik sebagian (kode unik tertinggal gratis).
  const fullNominal = base !== null && base > 0 && code >= 1 && code <= 999
    ? base + code : null;
  if (refund !== credited && refund !== fullNominal)
    return { action: 'review', reason: 'refund-tidak-persis-terkredit',
      credited, refund, fullNominal, difference: refund - credited,
      message: 'Refund tidak sama persis dengan nominal penuh terkredit (dasar + kode unik); masuk Money Review, tidak dibalik sebagian diam-diam.' };
  return { action: 'reverse', amount: refund,
    creditedAmount: credited, fullNominal,
    baseAmount: base, uniqueCode: code };
}

/* ---------- T12 hash bukti ---------- */
/** Klaim hash SESUDAH bukti pending tersimpan; ditolak bisa ulang. */
function claimProofHashAfterStored(dbIn, { hash, entityType, entityId, proofStored } = {}) {
  if (proofStored !== true)
    return { ok: false, reason: 'bukti-belum-tersimpan',
      message: 'Hash bukti tidak diklaim sebelum bukti tersimpan pending.' };
  const db = core.getDb(dbIn); ensureSchema34(db);
  const h = String(hash || '').trim().toLowerCase();
  if (!h) return { ok: true };
  const existing = db.prepare('SELECT * FROM proof_hash_registry WHERE proof_hash=?').get(h);
  if (existing) {
    const same = String(existing.entity_type) === String(entityType) &&
      String(existing.entity_id) === String(entityId);
    const released = String(existing.status || 'claimed') === 'released';
    if (same || released) {
      db.prepare(`UPDATE proof_hash_registry SET entity_type=?, entity_id=?, status='claimed',
        released_by='', release_reason='' WHERE proof_hash=?`)
        .run(String(entityType || ''), String(entityId ?? ''), h);
      return { ok: true, reclaimed: released };
    }
    return { ok: false, duplicateOther: true, message: 'Bukti yang sama sudah dipakai untuk pembayaran lain.' };
  }
  db.prepare('INSERT INTO proof_hash_registry (proof_hash, entity_type, entity_id, status) VALUES (?,?,?,?)')
    .run(h, String(entityType || ''), String(entityId ?? ''), 'claimed');
  return { ok: true };
}
function releaseProofHash(dbIn, { hash, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const actorName = String(actor?.name || actor || '').trim();
  const why = String(reason || '').trim();
  if (!actorName || why.length < 3)
    throw moneyError('Pelepasan hash bukti wajib pelaku + alasan tercatat.', 400);
  let out = null;
  tx(db, () => {
    const r = db.prepare(`UPDATE proof_hash_registry SET status='released',
      released_by=?, release_reason=? WHERE proof_hash=? AND COALESCE(status,'claimed')='claimed'`)
      .run(actorName, why.slice(0, 500), String(hash || '').trim().toLowerCase());
    if (r.changes === 1)
      db.prepare('INSERT INTO proof_hash_releases (proof_hash, actor, reason) VALUES (?,?,?)')
        .run(String(hash || '').trim().toLowerCase(), actorName, why.slice(0, 500));
    out = { changes: r.changes };
  });
  return out;
}

function releaseProofHashForEntity(dbIn, { entityType, entityId, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const kinds = { invoice: ['invoice'], voucher_order: ['voucher', 'voucher_order'],
    agent_topup: ['topup', 'agent_topup'], customer_topup: ['topup', 'customer_topup'] }[entityType] || [entityType];
  let changes = 0;
  for (const k of kinds) {
    const rows = db.prepare(`SELECT proof_hash FROM proof_hash_registry
      WHERE entity_type=? AND CAST(entity_id AS TEXT)=CAST(? AS TEXT)
        AND COALESCE(status,'claimed')='claimed'`).all(k, String(entityId));
    for (const r of rows) changes += releaseProofHash(db, { hash: r.proof_hash, actor, reason }).changes;
  }
  return { changes };
}

/* ---------- T13/S22 broadcast claim + QR ---------- */
function claimBroadcastRecipient(dbIn, { campaign, customerId, phone } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const normPhone = m33.normalizePhone(phone);
  const key = 'bc34:' + core.fingerprint([String(campaign || ''), String(customerId ?? ''), normPhone]);
  const claimed = core.claimDedupe(db, key, { kind: 'broadcast_recipient',
    entityType: String(campaign || ''), entityId: String(customerId ?? '') });
  return { claimed, key, phone: normPhone, duplicate: !claimed };
}
/** Lepas claim broadcast HANYA bila terbukti belum terkirim
 * (ditahan penjaga), agar kirim ulang sah tidak terblokir. */
/** Audit35 F2: lihat claim TANPA mengklaim (komposisi pesan). */
function peekBroadcastRecipient(dbIn, { campaign, customerId, phone } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const normPhone = m33.normalizePhone(phone);
  const key = 'bc34:' + core.fingerprint([String(campaign || ''), String(customerId ?? ''), normPhone]);
  const row = db.prepare('SELECT dedupe_key FROM money_dedupe_events WHERE dedupe_key=?').get(key);
  return { claimed: Boolean(row), key, phone: normPhone };
}
function releaseBroadcastClaim(dbIn, key) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const r = db.prepare(`DELETE FROM money_dedupe_events
    WHERE dedupe_key=? AND kind='broadcast_recipient'`).run(String(key || ''));
  return { changes: r.changes };
}
/** Alokasi kode unik gagal: JANGAN kirim QR nominal lama. */
function broadcastQrDecision({ allocated, amountUnique, totalDue } = {}) {
  const amt = strictMoney(amountUnique, { min: 1 });
  const due = strictMoney(totalDue, { min: 1 });
  if (allocated !== true || amt === null || due === null || amt < due || amt - due > 999)
    return { sendQr: false, honestText: true, queueAdminFailure: true,
      message: 'QRIS nominal unik belum berhasil dibuat; pesan dikirim tanpa QR (nominal lama tidak dipakai) dan kegagalan dicatat untuk admin.' };
  return { sendQr: true, amountUnique: amt };
}

/* ---------- S16/S17 order publik ---------- */
function shouldExpireVoucherOrder(row) {
  if (!row) return false;
  const proof = String(row.proof_status || '').trim().toLowerCase();
  const hasProof = Boolean(String(row.proof_url || '').trim());
  if (hasProof && ['submitted', 'pending'].includes(proof || 'submitted'))
    return false; // berbukti: menunggu verifikasi, bukan expire
  return String(row.status || '').trim().toLowerCase() === 'pending';
}
function voucherOrderIdempotencyDecision({ existing, fingerprintValue } = {}) {
  if (!existing) return { action: 'create' };
  const st = String(existing.status || '').trim().toLowerCase();
  if (existing.idempotency_fingerprint && fingerprintValue &&
      String(existing.idempotency_fingerprint) !== String(fingerprintValue))
    return { action: 'conflict', status: 409,
      message: 'Kunci idempotency sama tetapi isi pesanan berbeda; buat pesanan baru dengan kunci baru.' };
  if (st === 'pending')
    return { action: 'continue_pending', order: existing,
      message: 'Pesanan sebelumnya masih pending; lanjutkan pembayaran pesanan itu.' };
  if (st === 'fulfilled') return { action: 'return-existing', order: existing, message: 'Pesanan ini sudah terpenuhi; voucher sudah dibuat, tidak dibuat dobel.' };
  if (st === 'expired') return { action: 'return-existing', order: existing, message: 'Pesanan ini sudah kedaluwarsa; buat pesanan baru dengan kunci baru.' };
  return { action: 'return-existing', order: existing };
}
function voucherOrderFingerprint({ routerId, profileName, price, buyerPhone } = {}) {
  return core.fingerprint([routerId, profileName, price, m33.normalizePhone(buyerPhone)]);
}

/* ---------- S18 klaim link lintas metode ---------- */
function claimPaymentLinkAnyMethod(dbIn, { entityType, entityId, gateway, method, ttlMs = 120000, nowMs = Date.now() } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const key = `link-any:${entityType}:${entityId}`;
  let out = null;
  tx(db, () => {
    const row = db.prepare('SELECT * FROM payment_link_claims WHERE claim_key=?').get(key);
    if (row && Number(row.expires_at_ms) > nowMs && row.status === 'claimed') {
      out = { claimed: false, key, heldBy: { gateway: row.gateway, method: row.method },
        reason: 'Link pembayaran sedang dibuat untuk tagihan ini (metode apa pun); tunggu sebentar, tidak dibuat dua link paralel.' };
      return;
    }
    db.prepare(`INSERT INTO payment_link_claims (claim_key, entity_type, entity_id, gateway, method, status, expires_at_ms, updated_at)
      VALUES (?,?,?,?,?,'claimed',?,(NOW_LOCAL()))
      ON CONFLICT(claim_key) DO UPDATE SET gateway=excluded.gateway, method=excluded.method,
        status='claimed', expires_at_ms=excluded.expires_at_ms, updated_at=(NOW_LOCAL())`)
      .run(key, String(entityType || ''), String(entityId ?? ''),
        String(gateway || ''), String(method || ''), nowMs + ttlMs);
    out = { claimed: true, key };
  });
  return out;
}
function recordLinkSaveFailure(dbIn, { entityType, entityId, gateway, method, orderId, amount, error } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  return core.queueReviewAndAlert(db, { kind: 'payment_link_save_failed',
    entityType, entityId, orderId, amount,
    reason: `Link pembayaran terbuat di gateway tetapi gagal disimpan (${gateway || '-'}/${method || '-'}): ${String(error || '').slice(0, 200)}. Periksa manual, jangan buat link kedua sebelum jelas.`,
    payload: { gateway: gateway || '', method: method || '' },
    dedupeKey: 'link-save-failed:' + String(orderId || `${entityType}:${entityId}`) });
}

/* ---------- S19 callback mismatch -> Money Review sebab tepat ---------- */
const CALLBACK_REVIEW_KINDS = {
  mismatch: 'callback_amount_mismatch', unknown: 'callback_unknown_order',
  'already-paid': 'callback_already_paid', stale: 'callback_stale_link',
  superseded: 'callback_superseded_link', refund: 'gateway_refund_review',
};
function queueCallbackReview(dbIn, { cause, entityType, entityId, orderId, amount, gateway, detail } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const kind = CALLBACK_REVIEW_KINDS[String(cause || '').toLowerCase()] || 'callback_review';
  return core.queueReviewAndAlert(db, { kind, entityType, entityId, orderId, amount,
    reason: `Callback ${gateway || 'gateway'} sebab ${cause || 'tidak dikenal'}: ${String(detail || 'tidak dikredit otomatis, periksa manual.').slice(0, 300)}`,
    payload: { cause: String(cause || ''), gateway: gateway || '' },
    dedupeKey: `callback-review:${kind}:${orderId || entityId || ''}:${amount || ''}` });
}

/* ---------- S20 fakta Money Review (khusus admin utama) ---------- */
function maskPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length < 7) return d ? '***' : '';
  return d.slice(0, 4) + '***' + d.slice(-3);
}
function sanitizeReviewFacts(row = {}) {
  let payload = {};
  try { payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json || '{}') : (row.payload || {}); } catch (_) {}
  const base = strictMoney(row.base_amount ?? payload.baseAmount, { min: 0 });
  const uniq = strictMoney(row.unique_code ?? payload.uniqueCode, { min: 0 }) || 0;
  const total = strictMoney(row.amount, { min: 0 });
  return {
    id: row.id, kind: row.kind || '', entityType: row.entity_type || '',
    entityId: row.entity_id || '', orderId: row.order_id || '',
    ownerName: row.owner_name || payload.ownerName || '',
    buyerName: row.buyer_name || payload.buyerName || '',
    // Money Review khusus Admin: nomor HP utuh (Imam 2026-12-27).
    buyerPhone: row.buyer_phone || payload.buyerPhone || '',
    buyerPhoneMasked: row.buyer_phone || payload.buyerPhone || '',
    baseAmount: base, uniqueCode: uniq,
    totalTransfer: total !== null ? total : (base !== null ? base + uniq : null),
    method: row.method || payload.method || row.payment_gateway || '',
    at: row.created_at || row.at || '', reason: row.reason || '',
    status: row.status || 'pending',
    // Money Review hanya dibaca admin utama (restrictToAdmin):
    // payload mentah utuh ikut tampil (Imam 2026-12-27).
    payload,
    payload_json: typeof row.payload_json === 'string'
      ? row.payload_json : JSON.stringify(payload),
  };
}
/** Daftar topup per lane: gateway tertutup tidak menenggelamkan manual. */
function topupRequestsByLane(dbIn, { limitPerLane = 100 } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const lim = Math.min(200, Math.max(1, Number(limitPerLane) || 100));
  const lanes = { manual: [], gateway: [], unknown: [] };
  for (const [table, kind] of [['agent_topup_requests', 'agent_topup'],
      ['customer_topup_requests', 'customer_topup']]) {
    if (!tableExists(db, table)) continue;
    // Query per lane di SQL agar 200 gateway tidak menutup manual.
    const gwList = m33.GATEWAY_NAMES.map((g) => `'${g}'`).join(',');
    const manual = db.prepare(`SELECT *, '${kind}' AS entity_kind FROM ${table}
      WHERE LOWER(TRIM(COALESCE(status,'')))='pending'
        AND LOWER(TRIM(COALESCE(payment_gateway,''))) NOT IN (${gwList})
      ORDER BY id DESC LIMIT ?`).all(lim);
    const gateway = db.prepare(`SELECT *, '${kind}' AS entity_kind FROM ${table}
      WHERE LOWER(TRIM(COALESCE(status,'')))='pending'
        AND LOWER(TRIM(COALESCE(payment_gateway,''))) IN (${gwList})
      ORDER BY id DESC LIMIT ?`).all(lim);
    for (const r of manual) lanes[m33.classifyTopupLane(r).lane === 'manual' ? 'manual' : 'unknown'].push(r);
    for (const r of gateway) lanes.gateway.push(r);
  }
  return lanes;
}

/* ---------- S23 settings sensitif konfirmasi ---------- */
const SENSITIVE_SETTING_KEYS34 = [
  ...m33.SECRET_CONFIRM_KEYS,
  'fonnte_api_url', 'fonnte_base_url', 'fonnte_country_code', 'wa_gateway_type',
  'meta_phone_number_id', 'meta_waba_id', 'meta_business_account_id',
  'wa_business_number', 'whatsapp_business_number', 'business_phone',
  'qris_static_payload', 'donation_qris_payload', 'radius_secret',
  'qris_string', 'qris_payload', 'donation_qris_string', // Audit45 #1
  'wa_pause', 'whatsapp_pause', 'wa_guard_pause', 'pause_whatsapp',
];
function changedSensitiveSettings34(newSettings, getCurrent) {
  return [...new Set(SENSITIVE_SETTING_KEYS34)].filter((k) =>
    newSettings && newSettings[k] !== undefined &&
    String(newSettings[k]) !== String(getCurrent(k) ?? ''));
}

/* ---------- S24/S25 voucher uncertain + hapus batch ---------- */
function queueUncertainVoucher(dbIn, { source, code, routerId, profileName, amount, detail, dedupeKey } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  return core.queueReviewAndAlert(db, { kind: 'voucher_uncertain',
    entityType: 'voucher', entityId: String(code || ''), amount,
    reason: `Voucher ${source || ''} belum pasti di MikroTik (router ${routerId || '-'}, paket ${profileName || '-'}): ${String(detail || 'cek user MikroTik manual sebelum menjual/menghapus.').slice(0, 300)}`,
    payload: { source: source || '', routerId: routerId || null, profileName: profileName || '',
      checkMikrotik: true },
    dedupeKey: dedupeKey || ('voucher-uncertain:' + core.fingerprint([source, code, routerId, profileName])) });
}
function batchDeleteDecision({ mikrotikSynced, usedCount, confirmRisk } = {}) {
  if (mikrotikSynced !== true)
    return { ok: false, message: 'Status user MikroTik batch belum tersinkron; sinkron/cek dulu sebelum hapus.' };
  if (Number(usedCount) > 0 && confirmRisk !== true)
    return { ok: false, needsConfirm: true,
      message: `Batch punya ${usedCount} voucher terpakai di MikroTik; hapus butuh konfirmasi risiko eksplisit.` };
  return { ok: true };
}

/* ---------- S27 edit kas optimistic + audit satu transaksi ---------- */
function updateCashRowWithAudit(dbIn, { table, id: idRaw46, expectedVersion, fields, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const id = require('../utils/moneyStatus').strictPositiveId44(idRaw46); // Audit46 #7
  if (id === null) throw moneyError('ID baris kas tidak valid.', 400);
  assertNotMaintenance(db, 'edit kas');
  if (!['cash_in', 'expenses'].includes(table)) throw moneyError('Tabel kas tidak dikenal.', 400);
  const allowed = table === 'cash_in'
    ? ['date', 'category', 'amount', 'description', 'recorded_by_name', 'receipt_number', 'payment_method']
    : ['date', 'category', 'amount', 'description', 'payment_method', 'receipt_number', 'vendor'];
  const sets = [];
  const params = [];
  for (const k of allowed) {
    if (fields && fields[k] !== undefined) { sets.push(`${k}=?`); params.push(fields[k]); }
  }
  if (!sets.length) throw moneyError('Tidak ada perubahan kas.', 400);
  const actorName = String(actor?.name || actor || '').trim();
  if (!actorName) throw moneyError('Pelaku edit kas wajib tercatat.', 400);
  let out = null;
  tx(db, () => {
    const before = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    if (!before) throw moneyError('Baris kas tidak ditemukan.', 404);
    const ver = Number(before.row_version || 1);
    // Audit35 R19: row_version WAJIB dari client; tanpa versi
    // client lama bisa menimpa perubahan orang lain diam-diam.
    if (require('../utils/moneyStatus').strictPositiveId44(expectedVersion) !== ver) // Audit46 #7 versi boolean/array/1e2 ditolak
      throw moneyError('Versi data kas basi/belum dikirim (row_version wajib); muat ulang sebelum edit agar tidak menimpa perubahan orang lain.', 409);
    const r = db.prepare(`UPDATE ${table} SET ${sets.join(', ')}, row_version=COALESCE(row_version,1)+1
      WHERE id=? AND COALESCE(row_version,1)=?`).run(...params, id, ver);
    if (r.changes !== 1) throw moneyError('Data kas berubah bersamaan; edit dibatalkan.', 409);
    // Audit DI DALAM transaksi yang sama; gagal audit = rollback.
    let logged = true;
    try {
      logged = require('./auditTrailService').logAuditTrail({
        action: 'CASH_ROW_UPDATED', entity_type: table, entity_id: String(id),
        actor_type: actor?.type || 'admin', actor_name: actorName,
        details: { before: { amount: before.amount, category: before.category, date: before.date },
          fields, reason: String(reason || '').slice(0, 300), version: ver } });
    } catch (e) { if (tableExists(db, 'audit_trail') || tableExists(db, 'audit_logs')) throw e; }
    if (logged === false) throw new Error('Audit edit kas gagal; perubahan dibatalkan.');
    out = { changes: 1, version: ver + 1 };
  });
  return out;
}
function deleteCashRowWithAudit(dbIn, { table, id: idRaw46, expectedVersion, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const id = require('../utils/moneyStatus').strictPositiveId44(idRaw46); // Audit46 #7
  if (id === null) throw moneyError('ID baris kas tidak valid.', 400);
  assertNotMaintenance(db, 'hapus kas');
  if (!['cash_in', 'expenses'].includes(table)) throw moneyError('Tabel kas tidak dikenal.', 400);
  const actorName = String(actor?.name || actor || '').trim();
  if (!actorName || String(reason || '').trim().length < 3)
    throw moneyError('Hapus kas wajib pelaku + alasan.', 400);
  let out = null;
  tx(db, () => {
    const before = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    if (!before) throw moneyError('Baris kas tidak ditemukan.', 404);
    const ver = Number(before.row_version || 1);
    if (require('../utils/moneyStatus').strictPositiveId44(expectedVersion) !== ver) // Audit46 #7 versi boolean/array/1e2 ditolak
      throw moneyError('Versi data kas basi/belum dikirim (row_version wajib); muat ulang sebelum hapus agar tidak menghapus perubahan orang lain.', 409);
    let logged = true;
    try {
      logged = require('./auditTrailService').logAuditTrail({
        action: 'CASH_ROW_DELETED', entity_type: table, entity_id: String(id),
        actor_type: actor?.type || 'admin', actor_name: actorName,
        details: { snapshot: { amount: before.amount, category: before.category, date: before.date },
          reason: String(reason).slice(0, 300) } });
    } catch (e) { if (tableExists(db, 'audit_trail') || tableExists(db, 'audit_logs')) throw e; }
    if (logged === false) throw new Error('Audit hapus kas gagal; penghapusan dibatalkan.');
    const r = db.prepare(`DELETE FROM ${table} WHERE id=? AND COALESCE(row_version,1)=?`).run(id, ver);
    if (r.changes !== 1) throw moneyError('Data kas berubah bersamaan; hapus dibatalkan.', 409);
    out = { changes: 1 };
  });
  return out;
}

/* ---------- S28 kuota promo terstruktur ---------- */
function promoMarkerForInvoice(invoiceId, cycle) {
  return `promo:inv:${invoiceId}:cycle:${cycle}`;
}
/** Kuota pernah lunas tetap terpakai kecuali admin kembalikan beralasan. */
function returnPromoQuota(dbIn, { customerId, invoiceId, actor, reason } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const actorName = String(actor?.name || actor || '').trim();
  const why = String(reason || '').trim();
  if (!actorName || why.length < 3)
    throw moneyError('Pengembalian kuota promo wajib admin + alasan tercatat.', 400);
  let out = null;
  tx(db, () => {
    const cust = db.prepare('SELECT promo_cycles_used FROM customers WHERE id=?').get(customerId);
    if (!cust) throw moneyError('Pelanggan tidak ditemukan.', 404);
    const used = strictMoney(cust.promo_cycles_used ?? 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
    if (used === null || used <= 0) throw moneyError('Kuota promo terpakai tidak terbaca/nol; tidak dikembalikan.', 409);
    db.prepare('UPDATE customers SET promo_cycles_used=? WHERE id=? AND promo_cycles_used=?')
      .run(used - 1, customerId, cust.promo_cycles_used);
    db.prepare('INSERT INTO promo_quota_returns (customer_id, invoice_id, actor, reason) VALUES (?,?,?,?)')
      .run(customerId, invoiceId || null, actorName, why.slice(0, 500));
    out = { changes: 1, promoCyclesUsed: used - 1 };
  });
  return out;
}

/* ---------- F1 pemulihan fulfilling basi ---------- */
async function recoverStaleFulfilling(dbIn, { staleMinutes = 5, findUser, createUser, notifyBuyer, limit = 20 } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  assertNotMaintenance(db, 'pemulihan voucher fulfilling');
  if (!tableExists(db, 'public_voucher_orders')) return { checked: 0, recovered: 0, review: 0, notified: 0 };
  const rows = db.prepare(`SELECT * FROM public_voucher_orders
    WHERE LOWER(TRIM(COALESCE(status,'')))='fulfilling'
      AND updated_at < datetime((NOW_LOCAL()), ?)
    ORDER BY id ASC LIMIT ?`).all(`-${Math.max(1, Number(staleMinutes) || 5)} minutes`,
    Math.min(100, Math.max(1, Number(limit) || 20)));
  let recovered = 0; let review = 0; let notified = 0;
  for (const order of rows) {
    try {
      // Audit35 S13: kode lama saja BUKAN bukti. Fulfilled hanya
      // bila user lama terbukti ada ATAU create terverifikasi.
      let code = ''; let password = ''; let verified = false;
      let exists = null;
      if (typeof findUser === 'function') exists = await findUser(order);
      if (exists && (exists.code || exists.username)) {
        code = String(exists.code || exists.username);
        password = String(exists.password || order.voucher_password || code);
        verified = true;
      } else if (exists === true && String(order.voucher_code || '').trim()) {
        code = String(order.voucher_code).trim();
        password = String(order.voucher_password || code);
        verified = true;
      } else if (exists === false && typeof createUser === 'function') {
        const made = await createUser(order);
        if (made && (made.code || made.username)) {
          code = String(made.code || made.username);
          password = String(made.password || code);
          verified = true;
        }
      }
      if (!verified || !code)
        throw new Error('user MikroTik belum terbukti ada/terbuat (create tidak terverifikasi)');
      const r = db.prepare(`UPDATE public_voucher_orders SET status='fulfilled',
        voucher_code=?, voucher_password=?, fulfilled_at=(NOW_LOCAL()), updated_at=(NOW_LOCAL())
        WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling'`)
        .run(code, password || code, order.id);
      if (r.changes !== 1) throw new Error('order berubah bersamaan saat pemulihan');
      recovered++;
      // WA kode ke pembeli HANYA sesudah fulfilled terbukti,
      // dedupe per order di callback pemanggil.
      if (typeof notifyBuyer === 'function' && String(order.buyer_phone || '').trim()) {
        try {
          const sent = await notifyBuyer({ ...order, voucher_code: code, voucher_password: password || code });
          if (sent) notified++;
        } catch (e) {
          core.queueReview(db, { kind: 'voucher_recovery_wa_failed',
            entityType: 'voucher_order', entityId: order.id, amount: order.price,
            reason: `Voucher order #${order.id} sudah fulfilled terverifikasi tetapi WA kode ke pembeli belum terbukti terkirim (${String(e.message || e).slice(0, 160)}); kirim ulang manual dari admin.`,
            dedupeKey: 'fulfilling-wa-failed:' + order.id });
        }
      }
    } catch (e) {
      review++;
      core.queueReviewAndAlert(db, { kind: 'voucher_fulfilling_stuck',
        entityType: 'voucher_order', entityId: order.id, amount: order.price,
        reason: `Order voucher #${order.id} macet fulfilling; pemulihan belum membuktikan voucher di MikroTik (${String(e.message || e).slice(0, 160)}). Cek manual, jangan nyatakan sukses.`,
        payload: { routerId: order.router_id || null, profileName: order.profile_name || '' },
        dedupeKey: 'fulfilling-stuck:' + order.id });
    }
  }
  return { checked: rows.length, recovered, review, notified };
}
/** Callback ulang order fulfilling TANPA voucher terbukti != sukses. */
function fulfillingCallbackDecision(order) {
  if (!order) return { success: false, status: 'not-found' };
  const st = String(order.status || '').trim().toLowerCase();
  if (st === 'fulfilled' && String(order.voucher_code || '').trim())
    return { success: true, status: 'fulfilled', voucherCode: order.voucher_code };
  if (st === 'fulfilling')
    return { success: false, status: 'fulfilling', needsRecovery: true,
      message: 'Pembayaran diterima, voucher sedang dibuat/dipulihkan; belum bisa dinyatakan sukses sebelum voucher terbukti.' };
  return { success: false, status: st || 'unknown' };
}

/* ---------- F4 guard isolir ---------- */
function isolationGuard(dbIn, customerId, { now = new Date(), allowManual = false } = {}) {
  const db = core.getDb(dbIn); ensureSchema34(db);
  const cust = db.prepare(`SELECT c.*, p.billing_type AS package_billing_type
    FROM customers c LEFT JOIN packages p ON p.id=c.package_id WHERE c.id=?`).get(customerId);
  if (!cust) return { ok: false, reason: 'tidak-ditemukan', message: 'Pelanggan tidak ditemukan.' };
  // Status 'aktif' sama aktifnya dengan 'active' (satu definisi
  // pusat); dulu pelanggan 'aktif' selalu lolos auto isolir.
  if (!moneyStatus42.isCustomerActiveStatus(cust.status))
    return { ok: false, reason: 'bukan-aktif', customer: cust,
      message: `Status pelanggan ${cust.status || '-'}; isolir otomatis dilewati.` };
  if (allowManual) return { ok: true, customer: cust, manual: true };
  try {
    const { getSetting, getWibNow } = require('../config/settingsManager');
    const parseBool = require('../utils/backupSchedule').parseBooleanSetting;
    if (!parseBool(getSetting('auto_isolate_enabled', true), true))
      return { ok:false, reason:'auto-isolate-disabled', customer:cust, message:'Isolir otomatis dimatikan di Pengaturan.' };
    if (moneyStatus42.moneyBooleanInt(cust.auto_isolate, 1) === 0)
      return { ok:false, reason:'customer-auto-isolate-disabled', customer:cust, message:'Isolir otomatis pelanggan ini dimatikan.' };
    now = getWibNow(now);
  } catch (_) {}
  const isPrepaid = moneyStatus42.isPrepaidBillingType(cust.package_billing_type);
  if (isPrepaid) {
    const exp = cust.expired_at ? new Date(String(cust.expired_at).replace(' ', 'T')) : null;
    if (!exp || isNaN(exp.getTime()) || exp.getTime() >= now.getTime())
      return { ok: false, reason: 'prepaid-belum-berakhir', customer: cust,
        message: 'Masa aktif prabayar belum berakhir; tidak diisolir.' };
    return { ok: true, customer: cust, prepaid: true };
  }
  const sched = require('../utils/isolirSchedule');
  let fallbackDay = 2;
  try { fallbackDay = require('../config/settingsManager').getSetting('isolir_day', 2); } catch (_) {}
  const curIdx = now.getFullYear() * 12 + (now.getMonth() + 1);
  const due = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount),0) total,
      MIN(period_year*12+period_month) oldest_idx FROM invoices
    WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND amount>0
      AND (period_year*12+period_month) <= ?`).get(customerId, curIdx);
  if (!due || Number(due.c) === 0)
    return { ok: false, reason: 'tidak-ada-tunggakan-tertagih', customer: cust,
      message: 'Tidak ada tunggakan tertagih (mungkin baru bayar); isolir dibatalkan.' };
  // Periode tunggakan tertua ikut dinilai: susulan sesudah
  // tanggal isolir (termasuk ganti bulan) langsung boleh pagi
  // hari; sebelum tanggal+pukul 12.00 WIB tetap tidak boleh.
  if (!sched.postpaidIsolationDue({ now, isolateDay: cust.isolate_day,
      fallbackDay, unpaidCount: Number(due.c),
      oldestUnpaidPeriodIndex: due.oldest_idx }))
    return { ok:false, reason:'belum-tanggal-jam-isolir', customer:cust,
      message:'Belum tanggal isolir pelanggan pukul 12.00 WIB; tidak diisolir.' };
  return { ok: true, customer: cust, dueCount: Number(due.c), dueTotal: Number(due.total) };
}

/* ---------- Teknisi web: slot17 ---------- */
function briefingSlotForHour(hour) {
  if (hour === 7) return 'pagi';
  if (hour === 17) return 'sore';
  return hour < 12 ? 'pagi' : 'sore';
}
function shouldHoldHourlyReport({ hour, briefingSoreCreated } = {}) {
  return Number(hour) === 17 && briefingSoreCreated === true;
}
function wibDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

module.exports = {
  ensureSchema34, beginMaintenance, endMaintenance, maintenanceState,
  assertNotMaintenance, validateMoneySchema, paymentsAfterBackup, MONEY_SCHEMA_TABLES,
  waMoneyDedupeKey, claimWaMoneyCommand, claimTelegramMoneyUpdate,
  parseStrictRupiahInput, resolveSellerPayTarget, resolveUniqueCandidate,
  creditBalanceWithDebtOffset, invoiceGenerationGuard,
  bumpPaidEventNo, invoicePaidDedupeKey, prepaidRollbackDays,
  claimEwalletEvent, finishEwalletEvent, EWALLET_CLAIM_TTL_MS,
  EWALLET_FINGERPRINT_CREDIT_WINDOW_MS,
  netOmzet, rankSellers, NET_OMZET_SQL_NOTE,
  recordCashLedger, cashLedgerSummary, refundAmountDecision,
  claimProofHashAfterStored, releaseProofHash, releaseProofHashForEntity,
  claimBroadcastRecipient, peekBroadcastRecipient, releaseBroadcastClaim, broadcastQrDecision,
  shouldExpireVoucherOrder, voucherOrderIdempotencyDecision, voucherOrderFingerprint,
  claimPaymentLinkAnyMethod, recordLinkSaveFailure,
  queueCallbackReview, CALLBACK_REVIEW_KINDS,
  maskPhone, sanitizeReviewFacts, topupRequestsByLane,
  SENSITIVE_SETTING_KEYS34, changedSensitiveSettings34,
  queueUncertainVoucher, batchDeleteDecision,
  updateCashRowWithAudit, deleteCashRowWithAudit,
  promoMarkerForInvoice, returnPromoQuota,
  recoverStaleFulfilling, fulfillingCallbackDecision,
  isolationGuard, briefingSlotForHour, shouldHoldHourlyReport, wibDateString,
};
