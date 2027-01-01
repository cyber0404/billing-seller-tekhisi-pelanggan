'use strict';

/*
 * Hapus pelanggan PERMANEN (keputusan Imam 2026-12-25: "saya ingin ada hapus").
 *
 * Jalur lama "Nonaktifkan" TIDAK diubah maknanya. Service ini jalur baru,
 * khusus admin, konfirmasi ketik nama, secret PPPoE MikroTik dihapus +
 * sesi aktif diputus + diverifikasi, lalu baris pelanggan dihapus.
 *
 * Riwayat tagihan/tiket/collector/topup/usage IKUT TERHAPUS dari laporan
 * (jujur di UI). Sebelum dihapus, snapshotnya disimpan permanen di
 * deleted_customers_archive UTUH termasuk nomor HP/NIK/tanggal
 * lahir/password (keputusan Imam 2026-12-27: arsip khusus admin
 * utama, jalur hapus permanen sendiri khusus admin; tidak ada
 * jalur kasir/teknisi/seller/portal/publik membaca arsip ini).
 *
 * Pagar uang/barang: saldo bukan nol, pembayaran pending (collector/topup/
 * bukti bayar/PPOB), dan stok inventaris terpasang MEMBLOKIR hapus.
 * Username dipakai pelanggan lain / profil AP voucher memblokir hapus secret.
 *
 * Riwayat nominal QRIS (qris_amount_history) BUKAN penahan: penerima BC
 * hampir pasti punya barisnya. Baris pelanggan yang dihapus dibersihkan
 * dalam transaksi final yang sama dan nominalnya masuk karantina
 * unique_amount_quarantine (mekanisme uniqueCodeService) sampai akhir
 * masa riwayatnya, agar QR lama yang dibayar terlambat tidak mengkredit
 * pelanggan lain yang kebetulan diberi nominal sama.
 */

function normalizeConfirmName(value) {
  return String(value == null ? '' : value)
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function namesMatch(expected, typed) {
  const a = normalizeConfirmName(expected);
  const b = normalizeConfirmName(typed);
  return a.length > 0 && b.length > 0 && a === b;
}

class PermanentDeleteError extends Error {
  constructor(message, status = 409, code = 'permanent_delete_blocked') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function tableExists(db, name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function tableColumns(db, name) {
  if (!tableExists(db, name)) return [];
  return db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all().map((r) => r.name);
}
function countWhere(db, table, where, params) {
  if (!tableExists(db, table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table)} WHERE ${where}`).get(...params);
  return Number(row && row.n) || 0;
}

function ensureArchiveTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS deleted_customers_archive (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    customer_name TEXT NOT NULL,
    pppoe_username TEXT,
    router_id TEXT,
    status TEXT NOT NULL DEFAULT 'prepared',
    actor TEXT,
    counts_json TEXT,
    snapshot_json TEXT,
    mikrotik_json TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    deleted_at TEXT
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_deleted_customers_archive_customer ON deleted_customers_archive(customer_id)');
}

const HISTORY_TABLES = [
  'invoices', 'collector_payment_requests', 'tickets', 'customer_topup_requests',
  'customer_usage', 'public_ppob_orders', 'promo_quota_returns',
  'tech_monitor_presence', 'tech_monitor_transitions', 'tech_monitor_events',
  'admin_notify_customer_state', 'wa_manual_sends', 'broadcast_campaign_claims',
  'qris_amount_history',
  // Backup koreksi password PPPoE 1 Jan 2027: baris pelanggan
  // yang dihapus permanen ikut dihapus dalam transaksi final
  // yang sama (password lama tidak disalin ke arsip). Baris
  // pelanggan lain pada run yang sama tidak disentuh, jadi
  // rollback koreksi mereka tetap jalan.
  'pppoe_password_correction_backup',
];
// Tabel yang FK-nya SET NULL: barisnya tetap, hanya lepas dari pelanggan.
const SET_NULL_TABLES = [
  'agent_transactions', 'inventory_stock', 'wa_chat_messages',
  'ticket_chat_messages', 'tech_ticket_ratings', 'tech_stock_reports',
];
const SET_NULL_COLUMNS = {
  agent_transactions: ['customer_id'],
  inventory_stock: ['assigned_to_customer_id'],
  wa_chat_messages: ['customer_id'],
  ticket_chat_messages: ['customer_id'],
  tech_ticket_ratings: ['customer_id'],
  tech_stock_reports: ['customer_id'],
};
// Kolom historis snapshot keadaan stok sesudah alokasi; bukan FK
// dan tidak menahan hapus. Mengosongkannya merusak pembanding
// restore laporan stok, jadi sengaja dibiarkan sebagai riwayat.
const HISTORICAL_CUSTOMER_COLUMNS = new Set([
  'tech_stock_report_allocations.post_customer_id',
]);

function historyCounts(db, customerId) {
  const counts = {};
  for (const t of HISTORY_TABLES) {
    if (tableExists(db, t) && tableColumns(db, t).includes('customer_id')) {
      counts[t] = countWhere(db, t, 'customer_id = ?', [customerId]);
    }
  }
  if (tableExists(db, 'agent_transactions')) {
    counts.agent_transactions_set_null = countWhere(db, 'agent_transactions', 'customer_id = ?', [customerId]);
  }
  return counts;
}


/*
 * Audit relasi pelanggan dari skema yang benar-benar ada.
 * Tabel masa depan dengan FK ke customers ON DELETE CASCADE
 * atau SET NULL otomatis dikenal dan dibersihkan/dilepas dalam
 * transaksi final, tidak lagi memblokir seperti
 * pppoe_password_correction_backup sebelum terdaftar. Tabel
 * customer_id tanpa FK / FK RESTRICT tetap memblokir: menghapus
 * data tak dikenal membabi buta bisa menghilangkan uang/riwayat.
 */
function customerRelationPlan(db, customerId) {
  const handled = new Set();
  for (const t of HISTORY_TABLES) handled.add(`${t}.customer_id`);
  for (const [t, cols] of Object.entries(SET_NULL_COLUMNS)) {
    for (const c of cols) handled.add(`${t}.${c}`);
  }
  const plan = { deleteRows: [], setNull: [], blockers: [] };
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).all().map((r) => r.name);
  for (const table of tables) {
    if (table === 'customers' || table === 'deleted_customers_archive') continue;
    const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all();
    const colByName = new Map(cols.map((c) => [c.name, c]));
    let fks = [];
    try {
      fks = db.prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`).all();
    } catch (_) { fks = []; }
    const fkGroups = new Map();
    for (const fk of fks) {
      if (!fkGroups.has(fk.id)) fkGroups.set(fk.id, []);
      fkGroups.get(fk.id).push(fk);
    }
    const fkColumns = new Set();
    for (const group of fkGroups.values()) {
      for (const fk of group) {
        if (String(fk.table).toLowerCase() !== 'customers') continue;
        fkColumns.add(fk.from);
        if (handled.has(`${table}.${fk.from}`)) continue;
        const n = countWhere(db, table,
          `${JSON.stringify(fk.from)} = ?`, [customerId]);
        if (!n) continue;
        const action = String(fk.on_delete || '').toUpperCase();
        if (group.length === 1 && action === 'CASCADE') {
          plan.deleteRows.push({ table, column: fk.from, count: n });
        } else if (group.length === 1 && action === 'SET NULL' &&
            colByName.get(fk.from) && !colByName.get(fk.from).notnull) {
          plan.setNull.push({ table, column: fk.from, count: n });
        } else {
          plan.blockers.push({ table, column: fk.from, count: n,
            reason: `FK ON DELETE ${action || 'NO ACTION'}` });
        }
      }
    }
    for (const col of cols) {
      if (col.name !== 'customer_id' &&
          col.name !== 'assigned_to_customer_id') continue;
      if (handled.has(`${table}.${col.name}`) || fkColumns.has(col.name)) continue;
      if (HISTORICAL_CUSTOMER_COLUMNS.has(`${table}.${col.name}`)) continue;
      const n = countWhere(db, table,
        `${JSON.stringify(col.name)} = ?`, [customerId]);
      if (n > 0) {
        plan.blockers.push({ table, column: col.name, count: n,
          reason: 'customer_id tanpa FK yang dikenal' });
      }
    }
  }
  return plan;
}

function applyCustomerRelationPlan(db, customerId, plan) {
  const counts = {};
  for (const rel of plan.deleteRows) {
    const info = db.prepare(
      `DELETE FROM ${JSON.stringify(rel.table)} WHERE ${JSON.stringify(rel.column)} = ?`
    ).run(customerId);
    counts[`${rel.table}.${rel.column}_deleted`] = Number(info.changes) || 0;
  }
  for (const rel of plan.setNull) {
    const info = db.prepare(
      `UPDATE ${JSON.stringify(rel.table)} SET ${JSON.stringify(rel.column)} = NULL WHERE ${JSON.stringify(rel.column)} = ?`
    ).run(customerId);
    counts[`${rel.table}.${rel.column}_set_null`] = Number(info.changes) || 0;
  }
  return counts;
}

/*
 * Pointer ticket_id tanpa FK ke tiket pelanggan ini. FK tiket
 * CASCADE/SET NULL (event/foto/material/chat/rating) ditangani
 * SQLite saat tiket dihapus; tabel berikut tidak punya FK,
 * jadi dibersihkan/dilepas eksplisit agar tidak yatim.
 */
function cleanTicketPointers(db, customerId) {
  const counts = {};
  if (!tableExists(db, 'tickets') ||
      !tableColumns(db, 'tickets').includes('customer_id')) return counts;
  const ownTickets = '(SELECT id FROM tickets WHERE customer_id = ?)';
  const deleteTables = ['ticket_chat_archives',
    'tech_ticket_assignment_versions'];
  for (const table of deleteTables) {
    if (!tableExists(db, table) ||
        !tableColumns(db, table).includes('ticket_id')) continue;
    const info = db.prepare(
      `DELETE FROM ${JSON.stringify(table)} WHERE ticket_id IN ${ownTickets}`
    ).run(customerId);
    if (info.changes) counts[`${table}_deleted`] = Number(info.changes) || 0;
  }
  const setNullTables = ['tech_route_points', 'tech_sync_operations',
    'inventory_logs'];
  for (const table of setNullTables) {
    if (!tableExists(db, table) ||
        !tableColumns(db, table).includes('ticket_id')) continue;
    const info = db.prepare(
      `UPDATE ${JSON.stringify(table)} SET ticket_id = NULL WHERE ticket_id IN ${ownTickets}`
    ).run(customerId);
    if (info.changes) counts[`${table}_ticket_set_null`] = Number(info.changes) || 0;
  }
  if (tableExists(db, 'tech_geofence_state') &&
      tableColumns(db, 'tech_geofence_state').includes('ticket_id')) {
    const cols = tableColumns(db, 'tech_geofence_state');
    const extra = [
      cols.includes('armed') ? 'armed = 0' : null,
      cols.includes('phase') ? "phase = 'inside'" : null,
      cols.includes('outside_since_ms') ? 'outside_since_ms = NULL' : null,
    ].filter(Boolean);
    const info = db.prepare(
      `UPDATE tech_geofence_state SET ticket_id = NULL${extra.length ? ', ' + extra.join(', ') : ''} WHERE ticket_id IN ${ownTickets}`
    ).run(customerId);
    if (info.changes) counts.tech_geofence_state_ticket_set_null = Number(info.changes) || 0;
  }
  return counts;
}

// Sama dengan uniqueCodeService: karantina pembebasan nominal 3 hari,
// riwayat QR tersebar berlaku 45 hari. Nominal riwayat yang dibersihkan
// dikarantina sampai akhir masa riwayatnya (bukan cuma 3 hari), karena
// QR lama masih bisa dibayar selama masa itu; batas atas 45 hari dari
// sekarang agar data kedaluwarsa rusak tidak mengunci nominal selamanya.
const QRIS_RELEASE_QUARANTINE_MS = 3 * 24 * 60 * 60 * 1000;
const QRIS_HISTORY_MAX_QUARANTINE_MS = 45 * 24 * 60 * 60 * 1000;

/**
 * Bersihkan riwayat nominal QR pelanggan ini + karantina nominalnya.
 * WAJIB dipanggil di dalam transaksi final, sebelum invoices dihapus
 * (baris riwayat lama customer_id=0 dikenali dari invoice anchor-nya,
 * dan nominal QR aktif di invoices ikut dikarantina walau baris
 * riwayatnya belum/tidak tercatat). Kegagalan apa pun melempar error
 * sehingga seluruh transaksi batal: tidak ada hapus setengah jalan
 * yang membebaskan nominal QR lama ke pelanggan lain.
 * @returns {number} jumlah nominal berbeda yang masuk karantina
 */
function cleanQrisHistoryAndQuarantine(db, customerId) {
  const nowMs = Date.now();
  // amount -> quarantined_until_ms (ambil yang paling lama)
  const untilByAmount = new Map();
  const addAmount = (rawAmount, rawExpiresMs) => {
    const amount = Number(rawAmount);
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    const expiresMs = Number(rawExpiresMs);
    let until = nowMs + QRIS_RELEASE_QUARANTINE_MS;
    if (Number.isFinite(expiresMs) && expiresMs > until) until = expiresMs;
    until = Math.min(until, nowMs + QRIS_HISTORY_MAX_QUARANTINE_MS);
    if (until > (untilByAmount.get(amount) || 0)) untilByAmount.set(amount, until);
  };

  const hasHistory = tableExists(db, 'qris_amount_history');
  const historyCols = hasHistory ? tableColumns(db, 'qris_amount_history') : [];
  const hasInvoices = tableExists(db, 'invoices');
  // Baris riwayat milik pelanggan ini; baris lama customer_id 0/kosong
  // hanya bila invoice anchor-nya milik pelanggan ini (baris pelanggan
  // lain tidak pernah disentuh).
  const ownHistoryWhere = historyCols.includes('customer_id')
    ? (historyCols.includes('invoice_id') && hasInvoices
      ? `(customer_id = ? OR (COALESCE(customer_id, 0) = 0 AND invoice_id IN
           (SELECT id FROM invoices WHERE customer_id = ?)))`
      : 'customer_id = ?')
    : null;
  const ownHistoryParams = ownHistoryWhere && ownHistoryWhere.includes('IN')
    ? [customerId, customerId] : [customerId];

  if (hasHistory && ownHistoryWhere && historyCols.includes('amount')) {
    const expiresCol = historyCols.includes('expires_at_ms') ? 'expires_at_ms' : 'NULL';
    const rows = db.prepare(
      `SELECT amount, ${expiresCol} AS expires_at_ms FROM qris_amount_history WHERE ${ownHistoryWhere}`
    ).all(...ownHistoryParams);
    for (const r of rows) addAmount(r.amount, r.expires_at_ms);
  }
  // Nominal QR aktif di tagihan pelanggan ini: sesudah tagihannya
  // terhapus nominal itu bebas, jadi ikut karantina pembebasan biasa.
  if (hasInvoices && tableColumns(db, 'invoices').includes('qris_amount_unique')) {
    const rows = db.prepare(
      'SELECT DISTINCT qris_amount_unique AS amount FROM invoices WHERE customer_id = ? AND qris_amount_unique IS NOT NULL'
    ).all(customerId);
    for (const r of rows) addAmount(r.amount, null);
  }

  if (untilByAmount.size > 0) {
    // Skema persis uniqueCodeService.ensureQuarantineTable; ditulis
    // langsung ke db transaksi ini (uniqueCodeService terikat db
    // global, memanggilnya di sini akan keluar dari transaksi).
    db.exec(`CREATE TABLE IF NOT EXISTS unique_amount_quarantine (
      amount INTEGER PRIMARY KEY,
      quarantined_until_ms INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      updated_at TEXT
    )`);
    const upsert = db.prepare(`INSERT INTO unique_amount_quarantine
        (amount, quarantined_until_ms, source, updated_at)
        VALUES (?, ?, ?, datetime('now','localtime'))
      ON CONFLICT(amount) DO UPDATE SET
        quarantined_until_ms = MAX(quarantined_until_ms, excluded.quarantined_until_ms),
        source = excluded.source, updated_at = excluded.updated_at`);
    for (const [amount, until] of untilByAmount) {
      upsert.run(amount, until, `customer-permanent-delete:${customerId}`);
    }
  }
  if (hasHistory && ownHistoryWhere) {
    db.prepare(`DELETE FROM qris_amount_history WHERE ${ownHistoryWhere}`)
      .run(...ownHistoryParams);
  }
  return untilByAmount.size;
}

/* Snapshot arsip UTUH khusus admin utama (Imam 2026-12-27):
   nomor HP, NIK, tanggal lahir, dan password operasional
   (PPPoE/hotspot/password kolom lama bila ada) disimpan apa
   adanya agar pelanggan yang terhapus permanen tetap bisa
   dikenali/dihubungi/dipasang lagi oleh admin. Allowlist
   eksplisit: kolom tak dikenal (foto/blob/token) tidak ikut. */
function archiveCustomerSnapshot(c) {
  const utuh = (v) => (v === undefined || v === null || v === '' ? null : v);
  return {
    id: c.id,
    name: c.name,
    nik: utuh(c.nik),
    phone: utuh(c.phone),
    email: utuh(c.email),
    birth_date: utuh(c.birth_date || c.date_of_birth),
    pppoe_username: c.pppoe_username || null,
    pppoe_password: utuh(c.pppoe_password),
    hotspot_username: c.hotspot_username || null,
    hotspot_password: utuh(c.hotspot_password),
    password: utuh(c.password),
    mac_address: utuh(c.mac_address),
    static_ip: utuh(c.static_ip),
    router_id: c.router_id == null ? null : String(c.router_id),
    package_id: c.package_id == null ? null : c.package_id,
    status: c.status || null,
    area: c.area || null,
    address: c.address || null,
    balance: Number(c.balance) || 0,
    created_at: c.created_at || null,
  };
}

function invoiceSnapshot(db, customerId) {
  if (!tableExists(db, 'invoices')) return [];
  const cols = tableColumns(db, 'invoices');
  const wanted = ['id', 'period_month', 'period_year', 'amount', 'status', 'paid_at', 'created_at', 'invoice_number']
    .filter((c) => cols.includes(c));
  if (!wanted.length) return [];
  return db.prepare(`SELECT ${wanted.map((c) => JSON.stringify(c)).join(',')} FROM invoices WHERE customer_id = ? ORDER BY id`).all(customerId);
}

function assertNoBlockers(db, customer) {
  const id = customer.id;
  const balance = Number(customer.balance);
  if (!Number.isFinite(balance)) {
    throw new PermanentDeleteError('Saldo pelanggan belum terbaca. Hapus permanen dibatalkan agar uang tidak hilang diam-diam.');
  }
  if (balance !== 0) {
    throw new PermanentDeleteError(`Saldo pelanggan masih Rp ${balance.toLocaleString('id-ID')}. Kosongkan saldo dulu (refund/koreksi) sebelum hapus permanen.`);
  }
  if (tableExists(db, 'collector_payment_requests')) {
    const n = countWhere(db, 'collector_payment_requests',
      "customer_id = ? AND LOWER(COALESCE(status,'')) IN ('pending','submitted','waiting','menunggu')", [id]);
    if (n > 0) throw new PermanentDeleteError(`Masih ada ${n} pembayaran kolektor menunggu verifikasi. Selesaikan dulu sebelum hapus permanen.`);
  }
  if (tableExists(db, 'customer_topup_requests')) {
    const n = countWhere(db, 'customer_topup_requests',
      "customer_id = ? AND LOWER(COALESCE(status,'')) IN ('pending','submitted','waiting','menunggu')", [id]);
    if (n > 0) throw new PermanentDeleteError(`Masih ada ${n} top-up menunggu verifikasi. Selesaikan dulu sebelum hapus permanen.`);
  }
  // Kolom asli bukti bayar invoice = proof_status + proof_url
  // (moneyAudit32Service/customerPortal/adminPortal), BUKAN
  // payment_proof_status: nama salah itu membuat pagar ini tidak
  // pernah jalan di skema asli. Definisi pending sama antrean
  // verifikasi admin (proof_url terisi + pending/submitted);
  // pagar hapus lebih ketat: status pending saja sudah menahan
  // walau proof_url hilang, agar uang menunggu tidak terhapus.
  if (tableExists(db, 'invoices') && tableColumns(db, 'invoices').includes('proof_status')) {
    const n = countWhere(db, 'invoices',
      "customer_id = ? AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted','waiting','menunggu')", [id]);
    if (n > 0) throw new PermanentDeleteError(`Masih ada ${n} bukti pembayaran menunggu verifikasi. Selesaikan dulu sebelum hapus permanen.`);
  }
  // Bukti bayar top-up pending sama: status topup pending sudah
  // memblokir di atas, tetapi proof_status pending dengan status
  // topup berubah tetap uang menunggu verifikasi.
  if (tableExists(db, 'customer_topup_requests') &&
      tableColumns(db, 'customer_topup_requests').includes('proof_status')) {
    const n = countWhere(db, 'customer_topup_requests',
      "customer_id = ? AND LOWER(TRIM(COALESCE(proof_status,''))) IN ('pending','submitted','waiting','menunggu')", [id]);
    if (n > 0) throw new PermanentDeleteError(`Masih ada ${n} bukti top-up menunggu verifikasi. Selesaikan dulu sebelum hapus permanen.`);
  }
  if (tableExists(db, 'public_ppob_orders')) {
    const n = countWhere(db, 'public_ppob_orders',
      "customer_id = ? AND LOWER(COALESCE(status,'')) IN ('pending','submitted','waiting','menunggu','processing')", [id]);
    if (n > 0) throw new PermanentDeleteError(`Masih ada ${n} pesanan PPOB belum selesai. Selesaikan dulu sebelum hapus permanen.`);
  }
  if (tableExists(db, 'inventory_stock') && tableColumns(db, 'inventory_stock').includes('assigned_to_customer_id')) {
    const n = countWhere(db, 'inventory_stock', 'assigned_to_customer_id = ?', [id]);
    if (n > 0) throw new PermanentDeleteError(`Masih ada ${n} stok/perangkat terpasang atas nama pelanggan ini. Kembalikan/lepas dulu sebelum hapus permanen.`);
  }
  const username = String(customer.pppoe_username || '').trim();
  if (username) {
    const dup = db.prepare(
      "SELECT COUNT(*) AS n FROM customers WHERE id != ? AND LOWER(TRIM(COALESCE(pppoe_username,''))) = LOWER(?)"
    ).get(id, username);
    if (dup && Number(dup.n) > 0) {
      throw new PermanentDeleteError('Username PPPoE ini juga dipakai pelanggan lain. Secret tidak dihapus agar pelanggan lain tidak ikut putus.');
    }
    if (tableExists(db, 'voucher_ap_profiles') && tableColumns(db, 'voucher_ap_profiles').includes('secret_name')) {
      const ap = countWhere(db, 'voucher_ap_profiles', 'LOWER(TRIM(COALESCE(secret_name,\'\'))) = LOWER(?)', [username]);
      if (ap > 0) {
        throw new PermanentDeleteError('Username ini adalah secret AP voucher. Secret tidak dihapus agar AP voucher tidak ikut mati.');
      }
    }
  }
  // Relasi yang belum dikenal service ini: FK CASCADE/SET NULL
  // otomatis dikenal customerRelationPlan; sisanya jangan hapus
  // membabi buta agar tidak ada data yatim/uang hilang.
  const relationPlan = customerRelationPlan(db, id);
  if (relationPlan.blockers.length) {
    const b = relationPlan.blockers[0];
    throw new PermanentDeleteError(`Masih ada data terkait pelanggan ini di tabel ${b.table} (${b.count} baris, ${b.reason}) yang belum dikenal jalur hapus permanen. Hapus dibatalkan agar tidak ada data yatim.`);
  }
}

function resolveRouterId(customer, getEffectiveRouterId) {
  const own = customer.router_id;
  if (own !== null && own !== undefined && String(own).trim() !== '') return own;
  if (typeof getEffectiveRouterId === 'function') {
    const eff = getEffectiveRouterId();
    if (eff !== null && eff !== undefined && String(eff).trim() !== '') return eff;
  }
  return null;
}

/**
 * @param {object} opts
 * @param {object} opts.db better-sqlite3 handle
 * @param {number} opts.id customer id
 * @param {string} opts.confirmName typed name
 * @param {string} [opts.actor]
 * @param {Function} opts.deleteSecretVerified async (username, routerId) => result
 * @param {Function} [opts.getEffectiveRouterId]
 * @param {Function} [opts.assertMaintenance] throws when maintenance active
 * @param {Function} [opts.audit] (db, info) => void, MUST throw on failure; runs inside final transaction
 */
async function deleteCustomerPermanent(opts) {
  const db = opts.db;
  const id = Number(opts.id);
  if (!Number.isInteger(id) || id <= 0) throw new PermanentDeleteError('ID pelanggan tidak terbaca.', 400, 'bad_id');
  ensureArchiveTable(db);

  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
  if (!customer) {
    const done = db.prepare(
      "SELECT * FROM deleted_customers_archive WHERE customer_id = ? AND status = 'deleted' ORDER BY id DESC LIMIT 1"
    ).get(id);
    if (done && namesMatch(done.customer_name, opts.confirmName)) {
      return { deleted: true, alreadyDeleted: true, id, name: done.customer_name };
    }
    throw new PermanentDeleteError('Pelanggan tidak ditemukan.', 404, 'not_found');
  }
  if (!String(customer.name || '').trim()) {
    throw new PermanentDeleteError('Nama pelanggan belum terbaca, hapus permanen dibatalkan.', 409, 'name_unreadable');
  }
  if (!namesMatch(customer.name, opts.confirmName)) {
    throw new PermanentDeleteError('Nama konfirmasi tidak sama persis dengan nama pelanggan. Hapus permanen dibatalkan.', 400, 'name_mismatch');
  }
  if (typeof opts.assertMaintenance === 'function') opts.assertMaintenance();
  assertNoBlockers(db, customer);

  const username = String(customer.pppoe_username || '').trim();
  const routerId = username ? resolveRouterId(customer, opts.getEffectiveRouterId) : null;
  if (username && (routerId === null || routerId === undefined || String(routerId).trim() === '')) {
    throw new PermanentDeleteError('Router pelanggan belum jelas, secret PPPoE tidak bisa dihapus dengan aman. Hapus permanen dibatalkan.');
  }

  // Arsip intent dulu (saga): bila MikroTik/DB gagal di tengah, jejaknya ada
  // dan proses bisa dilanjutkan, bukan dinyatakan sukses.
  const countsBefore = historyCounts(db, id);
  const snapshotBefore = { customer: archiveCustomerSnapshot(customer), invoices: invoiceSnapshot(db, id), counts: countsBefore };
  let archive = db.prepare(
    "SELECT * FROM deleted_customers_archive WHERE customer_id = ? AND status != 'deleted' ORDER BY id DESC LIMIT 1"
  ).get(id);
  if (archive) {
    db.prepare(`UPDATE deleted_customers_archive SET customer_name=?, pppoe_username=?, router_id=?, status='prepared',
      actor=?, counts_json=?, snapshot_json=? WHERE id=?`)
      .run(customer.name, username || null, routerId == null ? null : String(routerId),
        opts.actor || null, JSON.stringify(countsBefore), JSON.stringify(snapshotBefore), archive.id);
  } else {
    const info = db.prepare(`INSERT INTO deleted_customers_archive
      (customer_id, customer_name, pppoe_username, router_id, status, actor, counts_json, snapshot_json)
      VALUES (?,?,?,?, 'prepared', ?, ?, ?)`)
      .run(id, customer.name, username || null, routerId == null ? null : String(routerId),
        opts.actor || null, JSON.stringify(countsBefore), JSON.stringify(snapshotBefore));
    archive = { id: Number(info.lastInsertRowid) };
  }

  // MikroTik dulu, database terakhir.
  let mikrotik = { username: username || null, secretFound: false, secretRemoved: false, sessionsRemoved: 0, skippedNoUsername: !username };
  if (username) {
    try {
      const res = await opts.deleteSecretVerified(username, routerId);
      mikrotik = {
        username,
        secretFound: !!(res && res.found),
        secretRemoved: !!(res && res.removed),
        alreadyAbsent: !!(res && res.alreadyAbsent),
        sessionsRemoved: Number(res && res.sessionsRemoved) || 0,
      };
    } catch (err) {
      try {
        db.prepare("UPDATE deleted_customers_archive SET status='mikrotik_failed', mikrotik_json=? WHERE id=?")
          .run(JSON.stringify({ username, error: String(err && err.message || err).slice(0, 500) }), archive.id);
      } catch (_) { /* jejak gagal tidak boleh menutupi error asli */ }
      throw err;
    }
  }

  // Transaksi final: cek ulang semuanya sesudah await MikroTik.
  try {
    const runFinal = db.transaction(() => {
      if (typeof opts.assertMaintenance === 'function') opts.assertMaintenance();
      const fresh = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
      if (!fresh) {
        const done = db.prepare(
          "SELECT * FROM deleted_customers_archive WHERE customer_id = ? AND status = 'deleted' ORDER BY id DESC LIMIT 1"
        ).get(id);
        if (done) return { alreadyDeleted: true, name: done.customer_name };
        throw new PermanentDeleteError('Pelanggan sudah tidak ada, tetapi arsip hapus tidak ditemukan. Periksa manual.', 409, 'gone_no_archive');
      }
      if (!namesMatch(fresh.name, opts.confirmName)) {
        throw new PermanentDeleteError('Nama pelanggan berubah saat proses berjalan. Hapus permanen dibatalkan, ulangi konfirmasi.');
      }
      if (String(fresh.pppoe_username || '').trim().toLowerCase() !== username.toLowerCase()) {
        throw new PermanentDeleteError('Username PPPoE pelanggan berubah saat proses berjalan. Hapus permanen dibatalkan, ulangi.');
      }
      assertNoBlockers(db, fresh);
      const counts = historyCounts(db, id);
      // Riwayat QR dibersihkan + nominalnya dikarantina dalam transaksi
      // ini juga, sebelum tagihan dihapus; gagal = semua batal.
      counts.qris_amounts_quarantined = cleanQrisHistoryAndQuarantine(db, id);
      // Relasi FK masa depan CASCADE/SET NULL dibersihkan di
      // transaksi yang sama; blocker sudah dicek assertNoBlockers.
      Object.assign(counts, applyCustomerRelationPlan(
        db, id, customerRelationPlan(db, id)));
      // Pointer ticket_id tanpa FK sebelum tiketnya dihapus.
      Object.assign(counts, cleanTicketPointers(db, id));
      // Baris SET NULL dikenal: lepas eksplisit, jangan hanya
      // mengandalkan FK (skema lama bisa belum punya FK-nya).
      for (const [table, cols] of Object.entries(SET_NULL_COLUMNS)) {
        if (!tableExists(db, table)) continue;
        const existing = tableColumns(db, table);
        for (const col of cols) {
          if (!existing.includes(col)) continue;
          db.prepare(`UPDATE ${JSON.stringify(table)} SET ${JSON.stringify(col)} = NULL WHERE ${JSON.stringify(col)} = ?`).run(id);
        }
      }
      const snapshot = { customer: archiveCustomerSnapshot(fresh), invoices: invoiceSnapshot(db, id), counts };
      db.prepare(`UPDATE deleted_customers_archive SET customer_name=?, pppoe_username=?, router_id=?,
        status='deleted', actor=?, counts_json=?, snapshot_json=?, mikrotik_json=?,
        deleted_at=datetime('now','localtime') WHERE id=?`)
        .run(fresh.name, username || null, routerId == null ? null : String(routerId),
          opts.actor || null, JSON.stringify(counts), JSON.stringify(snapshot),
          JSON.stringify(mikrotik), archive.id);
      if (typeof opts.audit === 'function') {
        opts.audit(db, { id, name: fresh.name, username, counts, mikrotik, archiveId: archive.id });
      }
      // Hapus riwayat eksplisit (urutan FK aman), bukan mengandalkan CASCADE diam-diam.
      const del = (table) => {
        if (tableExists(db, table) && tableColumns(db, table).includes('customer_id')) {
          db.prepare(`DELETE FROM ${JSON.stringify(table)} WHERE customer_id = ?`).run(id);
        }
      };
      del('collector_payment_requests');
      del('invoices');
      del('tickets');
      del('customer_topup_requests');
      del('customer_usage');
      del('public_ppob_orders');
      del('promo_quota_returns');
      del('tech_monitor_presence');
      del('tech_monitor_transitions');
      del('tech_monitor_events');
      del('admin_notify_customer_state');
      del('wa_manual_sends');
      del('broadcast_campaign_claims');
      // Backup koreksi password pelanggan ini saja; pelanggan
      // lain pada run sama tetap bisa di-rollback.
      del('pppoe_password_correction_backup');
      const info = db.prepare('DELETE FROM customers WHERE id = ?').run(id);
      if (!info || info.changes !== 1) {
        throw new PermanentDeleteError('Baris pelanggan gagal dihapus. Semua dibatalkan.', 500, 'delete_failed');
      }
      return { alreadyDeleted: false, name: fresh.name, counts };
    });
    const out = runFinal();
    return {
      deleted: true,
      alreadyDeleted: !!out.alreadyDeleted,
      id,
      name: out.name,
      counts: out.counts || countsBefore,
      mikrotik,
      archiveId: archive.id,
    };
  } catch (err) {
    // Secret mungkin sudah terhapus tetapi DB batal: tandai jujur, bisa dilanjutkan.
    try {
      db.prepare("UPDATE deleted_customers_archive SET status='secret_removed_db_pending', mikrotik_json=? WHERE id=? AND status != 'deleted'")
        .run(JSON.stringify({ ...mikrotik, error: String(err && err.message || err).slice(0, 500) }), archive.id);
    } catch (_) { /* abaikan */ }
    if (username && mikrotik.secretRemoved) {
      err.message = `${err.message} Catatan: secret PPPoE di MikroTik SUDAH terhapus, data pelanggan belum terhapus. Ulangi hapus permanen untuk menyelesaikan.`;
    }
    throw err;
  }
}

module.exports = {
  normalizeConfirmName,
  namesMatch,
  PermanentDeleteError,
  ensureArchiveTable,
  historyCounts,
  customerRelationPlan,
  assertNoBlockers,
  deleteCustomerPermanent,
  archiveCustomerSnapshot,
};
