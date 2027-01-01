'use strict';
/**
 * Gudang/tugas/pengeluaran v194 lingkup 2 (Imam) di atas sistem
 * existing (inventory_items/stock/logs, tech_stock_reports,
 * expenses) — bukan sistem dobel. Satu data asli: web + APK admin
 * membaca tabel yang sama.
 *
 * - dropcore roll/meter (1 roll = 1000m, sisa tampil roll utuh+meter)
 * - kategori gudang & pengeluaran lengkap + admin tambah kategori
 * - pengeluaran rinci, beli stok masuk gudang satu input,
 *   pengeluaran lapangan teknisi foto bukti -> verifikasi admin,
 *   tolak beralasan mengembalikan/menghapus stok tepat sekali
 * - nilai stok + biaya per tugas khusus admin utama
 * - admin utama bebas edit/hapus stok+pengeluaran kapan saja
 *   (termasuk lama) dengan alasan + riwayat siapa/kapan/dari-jadi;
 *   teknisi/kasir tidak edit sesudah verifikasi
 * - laporan harian/bulanan per kategori/teknisi CSV/PDF
 * - offline anti-dobel: client_ref idempotent (isi beda = 409)
 * Tidak menyentuh pembayaran/auto-lunas/QRIS/webhook/MikroTik.
 */
const P = require('../utils/gudangV194Policy');
const { validateFinanceEntry } = require('../utils/financeValidation');

class GudangError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}
function fail(code, msg) { throw new GudangError(code, msg); }
function asInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}
function clean(v, max = 500) { return String(v ?? '').trim().slice(0, max); }
function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
function addCol(db, table, column, definition) {
  if (!tableExists(db, table)) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
function todayWib() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** Migrasi aditif idempotent; data lama tidak diubah/dihapus. */
function ensureGudangV194Schema(db) {
  // Item meteran + harga beli acuan.
  addCol(db, 'inventory_items', 'roll_meters', 'INTEGER DEFAULT 1000');
  addCol(db, 'inventory_items', 'purchase_price', 'INTEGER DEFAULT 0');
  // Batch stok: kaitan pengeluaran beli stok (tolak = hapus tepat sekali).
  addCol(db, 'inventory_stock', 'expense_id', 'INTEGER');
  addCol(db, 'inventory_stock', 'holder_technician_id', 'INTEGER');
  // Log: nilai + nasib barang lama + kaitan pengeluaran.
  addCol(db, 'inventory_logs', 'unit_price', 'INTEGER DEFAULT 0');
  addCol(db, 'inventory_logs', 'total_value', 'INTEGER DEFAULT 0');
  addCol(db, 'inventory_logs', 'disposition', "TEXT DEFAULT ''");
  addCol(db, 'inventory_logs', 'expense_id', 'INTEGER');
  addCol(db, 'inventory_logs', 'ticket_id', 'INTEGER');
  addCol(db, 'inventory_logs', 'technician_id', 'INTEGER');
  addCol(db, 'inventory_logs', 'client_ref', "TEXT DEFAULT ''");
  // Pengeluaran rinci.
  addCol(db, 'expenses', 'paid_to', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'cash_source', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'photo_path', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'ticket_id', 'INTEGER');
  addCol(db, 'expenses', 'customer_id', 'INTEGER');
  addCol(db, 'expenses', 'technician_id', 'INTEGER');
  addCol(db, 'expenses', 'recorded_by_id', 'INTEGER');
  addCol(db, 'expenses', 'recorded_by_role', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'recorded_by_name', "TEXT DEFAULT 'Admin'");
  addCol(db, 'expenses', 'verification_status', "TEXT DEFAULT 'verified'");
  addCol(db, 'expenses', 'verification_note', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'verified_by', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'verified_at', 'DATETIME');
  addCol(db, 'expenses', 'client_ref', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'stock_item_id', 'INTEGER');
  addCol(db, 'expenses', 'stock_quantity', 'INTEGER DEFAULT 0');
  addCol(db, 'expenses', 'stock_unit', "TEXT DEFAULT ''");
  addCol(db, 'expenses', 'stock_unit_price', 'INTEGER DEFAULT 0');
  addCol(db, 'expenses', 'stock_removed_at', 'DATETIME');
  addCol(db, 'expenses', 'row_version', 'INTEGER DEFAULT 1');
  // Laporan stok teknisi: kategori tugas + barang lama + biaya.
  addCol(db, 'tech_stock_reports', 'task_category', "TEXT DEFAULT ''");
  addCol(db, 'tech_stock_report_items', 'old_item_disposition', "TEXT DEFAULT ''");
  addCol(db, 'tech_stock_report_items', 'old_item_note', "TEXT DEFAULT ''");
  addCol(db, 'tech_stock_report_items', 'unit_price', 'INTEGER DEFAULT 0');
  addCol(db, 'tech_stock_report_items', 'total_cost', 'INTEGER DEFAULT 0');
  addCol(db, 'tech_stock_report_items', 'old_prev_status', "TEXT DEFAULT ''");
  addCol(db, 'tech_stock_report_items', 'old_prev_customer_id', 'INTEGER');
  addCol(db, 'tech_stock_report_items', 'old_item_reversed_at', 'DATETIME');
  db.exec(`
    CREATE TABLE IF NOT EXISTS gudang_change_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL, -- inventory_item|inventory_stock|expense|inventory_category|expense_category
      entity_id INTEGER,
      action TEXT NOT NULL, -- create|update|delete|verify|reject|opname
      actor_role TEXT DEFAULT '',
      actor_name TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      before_json TEXT DEFAULT '',
      after_json TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_gudang_history_entity
      ON gudang_change_history(entity_type, entity_id, id);
    CREATE INDEX IF NOT EXISTS idx_gudang_history_created
      ON gudang_change_history(created_at);
  `);
  if (tableExists(db, 'expenses')) {
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_client_ref
        ON expenses(client_ref)
        WHERE client_ref IS NOT NULL AND client_ref != ''`);
    } catch (_) { /* duplikat lama tidak memblokir start */ }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_expenses_verify
      ON expenses(verification_status, date)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_expenses_tech
      ON expenses(technician_id, date)`);
  }
  seedCategories(db);
}

/** Kategori lengkap Imam; kategori lama berbarang tidak dihapus. */
function seedCategories(db) {
  if (tableExists(db, 'inventory_categories')) {
    const ins = db.prepare(
      'INSERT OR IGNORE INTO inventory_categories (name, description) VALUES (?, ?)');
    for (const name of P.WAREHOUSE_CATEGORIES) ins.run(name, '');
  }
  if (tableExists(db, 'expense_categories')) {
    const ins = db.prepare(
      'INSERT OR IGNORE INTO expense_categories (name, description) VALUES (?, ?)');
    for (const name of P.EXPENSE_CATEGORIES) ins.run(name, '');
  }
}

function recordHistory(db, { entityType, entityId, action, actor, reason, before, after }) {
  db.prepare(`INSERT INTO gudang_change_history
    (entity_type, entity_id, action, actor_role, actor_name, reason,
     before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(entityType, entityId ?? null, action,
      clean(actor?.role, 40), clean(actor?.name, 200) || 'Admin',
      clean(reason, 1000),
      before ? JSON.stringify(before).slice(0, 8000) : '',
      after ? JSON.stringify(after).slice(0, 8000) : '');
}
/** Riwayat perubahan khusus admin utama. */
function listChangeHistory(db, actor, options = {}) {
  ensureGudangV194Schema(db);
  if (!P.canSeeMoney(actor?.role)) {
    fail(403, 'Riwayat perubahan gudang/pengeluaran khusus admin utama.');
  }
  const limit = Math.min(500, Math.max(1, asInt(options.limit) || 100));
  const where = ['1=1']; const params = [];
  if (options.entityType) { where.push('entity_type = ?'); params.push(clean(options.entityType, 60)); }
  if (asInt(options.entityId)) { where.push('entity_id = ?'); params.push(asInt(options.entityId)); }
  return db.prepare(`SELECT * FROM gudang_change_history
    WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...params, limit)
    .map(r => ({ ...r,
      before: safeJson(r.before_json), after: safeJson(r.after_json) }));
}
function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch (_) { return null; } }

function actorOf(input = {}) {
  const a = input.actor && typeof input.actor === 'object' ? input.actor : {};
  return {
    role: clean(a.role ?? input.actorRole ?? input.actor_role, 40).toLowerCase(),
    name: clean(a.name ?? input.actorName ?? input.actor_name, 200),
    id: asInt(a.id ?? input.actorId ?? input.actor_id),
    technicianId: asInt(a.technicianId ?? input.technicianId ?? input.technician_id),
  };
}
function requireAdmin(actor, what) {
  if (!P.canSeeMoney(actor.role)) fail(403, what + ' khusus admin utama.');
}
function requireReason(reason, what) {
  const r = clean(reason, 1000);
  if (r.length < 3) fail(400, 'Alasan wajib diisi untuk ' + what + ' (tercatat di riwayat admin).');
  return r;
}

// ─── Nilai stok & biaya tugas (admin saja) ────────────────────────
function stockValue(db, actor) {
  ensureGudangV194Schema(db);
  requireAdmin(actor, 'Nilai stok');
  const rows = db.prepare(`
    SELECT i.id, i.name, i.unit, i.roll_meters,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_')='available' THEN s.quantity ELSE 0 END),0) AS gudang_qty,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_')='with_technician' THEN s.quantity ELSE 0 END),0) AS bawaan_qty,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') IN ('available','with_technician')
        THEN s.quantity * COALESCE(NULLIF(s.price,0), i.purchase_price, 0) ELSE 0 END),0) AS value
    FROM inventory_items i
    LEFT JOIN inventory_stock s ON s.item_id = i.id
    GROUP BY i.id ORDER BY i.name ASC`).all();
  const items = rows.map(r => {
    const metered = P.isMeteredItem(r);
    return { ...r, metered,
      display: metered
        ? P.metersDisplay(Number(r.gudang_qty), r.roll_meters).label
        : Number(r.gudang_qty) + ' ' + (r.unit || 'pcs'),
      value: Number(r.value || 0) };
  });
  return { items, totalValue: items.reduce((s, i) => s + i.value, 0) };
}
function taskCost(db, actor, { ticketId, reportId } = {}) {
  ensureGudangV194Schema(db);
  requireAdmin(actor, 'Biaya per tugas');
  const tid = asInt(ticketId); const rid = asInt(reportId);
  if (!tid && !rid) fail(400, 'ticketId/reportId wajib ada.');
  const rows = db.prepare(`
    SELECT ri.*, i.name AS item_name, r.ticket_id, r.status AS report_status
    FROM tech_stock_report_items ri
    JOIN tech_stock_reports r ON r.id = ri.report_id
    LEFT JOIN inventory_items i ON i.id = ri.item_id
    WHERE ${rid ? 'ri.report_id = ?' : 'r.ticket_id = ?'}
      AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(r.status,''))),'-','_'),' ','_') != 'rejected'
      AND TRIM(COALESCE(ri.old_item_disposition,'')) = ''
    ORDER BY ri.id ASC`).all(rid || tid);
  const items = rows.map(r => {
    // Biaya dari harga beli batch alokasi bila tercatat, else
    // unit_price laporan, else harga beli item.
    let unitPrice = Number(r.unit_price || 0);
    if (!unitPrice) {
      const alloc = db.prepare(`
        SELECT COALESCE(NULLIF(s.price,0), i.purchase_price, 0) AS p
        FROM tech_stock_report_allocations a
        LEFT JOIN inventory_stock s ON s.id = a.stock_id
        LEFT JOIN inventory_items i ON i.id = ?
        WHERE a.report_item_id = ? ORDER BY a.id ASC LIMIT 1`).get(r.item_id, r.id);
      unitPrice = Number(alloc?.p || 0);
    }
    const total = Number(r.total_cost || 0) || unitPrice * Number(r.quantity || 0);
    return { ...r, unit_price: unitPrice, total_cost: total };
  });
  return { ticketId: tid, reportId: rid, items,
    totalCost: items.reduce((s, i) => s + i.total_cost, 0) };
}

// ─── Template Pemasangan Baru ─────────────────────────────────────
function installTemplate(db) {
  ensureGudangV194Schema(db);
  const items = db.prepare(`SELECT i.*, c.name AS category_name,
      COALESCE((SELECT SUM(quantity) FROM inventory_stock s
        WHERE s.item_id=i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_')='available'),0) AS stock_available
    FROM inventory_items i LEFT JOIN inventory_categories c ON c.id=i.category_id
    ORDER BY i.name ASC`).all();
  return P.INSTALL_TEMPLATE.map(t => {
    const found = items.find(i => t.match.test(String(i.name || '')) &&
      // ties jangan tertukar patchcore, modem jangan tertukar router polos
      (t.key !== 'ties' || /ties|tis/i.test(i.name)));
    return { key: t.key, label: t.label, category: t.category,
      quantity: t.quantity, unit: t.unit,
      item_id: found ? found.id : null,
      item_name: found ? found.name : null,
      stock_available: found ? Number(found.stock_available || 0) : null,
      display: found && P.isMeteredItem(found)
        ? P.metersDisplay(Number(found.stock_available || 0), found.roll_meters).label
        : null,
      note: found ? 'Tinggal ubah jumlah bila perlu.'
        : 'Belum ada di gudang: tambah barang ' + t.label + ' dulu, template tidak mengarang stok.' };
  });
}

// ─── Pengeluaran rinci ────────────────────────────────────────────
function expenseRow(db, id) {
  return db.prepare('SELECT * FROM expenses WHERE id = ?').get(asInt(id));
}
function normalizeExpenseInput(db, input, actor) {
  ensureGudangV194Schema(db);
  const categories = db.prepare('SELECT name FROM expense_categories')
    .all().map(r => r.name);
  const v = validateFinanceEntry({
    date: input.date || todayWib(),
    category: input.category,
    amount: input.amount,
    description: input.description ?? input.purpose ?? input.keperluan,
    payment_method: input.payment_method ?? input.paymentMethod ?? 'cash',
    vendor: input.vendor ?? input.paidTo ?? input.paid_to,
    receipt_number: input.receipt_number ?? input.receiptNumber,
    confirm_small: input.confirm_small ?? input.confirmSmall,
  }, { today: todayWib(), categories, label: 'pengeluaran' });
  if (!v.ok) fail(400, v.error);
  const paidTo = clean(input.paidTo ?? input.paid_to ?? input.vendor, 200);
  const cashSource = clean(input.cashSource ?? input.cash_source ??
    input.dariKas ?? input.dari_kas, 100);
  if (!paidTo) fail(400, 'Dibayar ke siapa wajib diisi.');
  if (!cashSource) fail(400, 'Dari kas mana wajib diisi (cth: Kas Utama, Kas Lapangan, Rekening).');
  const ticketId = asInt(input.ticketId ?? input.ticket_id);
  const customerId = asInt(input.customerId ?? input.customer_id);
  if (ticketId && tableExists(db, 'tickets') &&
      !db.prepare('SELECT id FROM tickets WHERE id=?').get(ticketId)) {
    fail(404, 'Tugas terkait tidak ditemukan.');
  }
  if (customerId && tableExists(db, 'customers') &&
      !db.prepare('SELECT id FROM customers WHERE id=?').get(customerId)) {
    fail(404, 'Pelanggan terkait tidak ditemukan.');
  }
  return { ...v.value, paid_to: paidTo, cash_source: cashSource,
    ticket_id: ticketId, customer_id: customerId,
    photo_path: clean(input.photoPath ?? input.photo_path, 1000) };
}

/**
 * Satu input pengeluaran; kategori Beli Stok + barang/jumlah/harga
 * satuan = stok gudang bertambah otomatis dalam transaksi sama.
 * Teknisi: pending + foto bukti wajib. Admin: langsung verified.
 */
function createExpense(db, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  const isAdmin = P.canSeeMoney(actor.role);
  const isTech = ['technician', 'tech', 'teknisi'].includes(actor.role);
  if (!isAdmin && !isTech) fail(403, 'Pengeluaran hanya dicatat admin utama atau teknisi lapangan.');
  const technicianId = isTech ? (actor.technicianId || actor.id) : asInt(input.technicianId ?? input.technician_id);
  if (isTech && !technicianId) fail(400, 'Akun teknisi belum terbaca.');
  const data = normalizeExpenseInput(db, input, actor);
  if (isTech && !data.photo_path) {
    fail(400, 'Pengeluaran lapangan teknisi wajib foto bukti.');
  }
  const clientRef = clean(input.clientRef ?? input.client_ref ??
    input.clientOpId ?? input.idempotency_key, 200);
  const scopedRef = clientRef
    ? ('expense:' + actor.role + ':' + (technicianId || actor.id || 'admin') +
       ':' + clientRef).slice(0, 240) : '';

  // Beli stok: barang existing atau barang baru satu input.
  const wantStock = data.category.toLowerCase() === 'beli stok' &&
    (input.stockItemId ?? input.stock_item_id ?? input.itemId ?? input.item_id ??
     input.stockItemName ?? input.stock_item_name ??
     input.newItemName ?? input.new_item_name);
  let stockPlan = null;
  if (data.category.toLowerCase() === 'beli stok' && !wantStock &&
      input.stockQuantity !== undefined) {
    fail(400, 'Beli Stok wajib pilih barang gudang agar stok masuk otomatis.');
  }
  if (wantStock) {
    let item = null;
    const itemId = asInt(input.stockItemId ?? input.stock_item_id ??
      input.itemId ?? input.item_id);
    if (itemId) item = db.prepare('SELECT * FROM inventory_items WHERE id=?').get(itemId);
    if (itemId && !item) fail(404, 'Barang gudang untuk Beli Stok tidak ditemukan.');
    const newName = clean(input.stockItemName ?? input.stock_item_name ?? input.newItemName ?? input.new_item_name, 200);
    const metered = item ? P.isMeteredItem(item)
      : /drop\s*core|dropcore/i.test(newName) ||
        ['meter', 'roll'].includes(clean(input.stockUnit ?? input.stock_unit, 20).toLowerCase());
    let qty;
    if (metered) {
      const conv = P.quantityToMeters({
        rolls: input.rolls ?? input.stockRolls ?? input.stock_rolls,
        meters: input.meters ?? input.stockMeters ?? input.stock_meters,
        quantity: input.stockQuantity ?? input.stock_quantity ??
          input.quantity, unitInput: input.stockUnit ?? input.stock_unit ??
          input.unitInput ?? input.unit_input,
      }, item || { roll_meters: input.rollMeters ?? input.roll_meters });
      if (!conv.ok) fail(400, conv.message);
      qty = conv.meters;
    } else {
      qty = asInt(input.stockQuantity ?? input.stock_quantity ?? input.quantity);
      if (!qty || qty <= 0) fail(400, 'Jumlah stok yang dibeli wajib angka bulat lebih dari 0.');
    }
    let unitPrice = asInt(input.stockUnitPrice ?? input.stock_unit_price ??
      input.unitPrice ?? input.unit_price);
    // Harga per roll untuk dropcore dikonversi ke per meter persis.
    const priceUnit = clean(input.priceUnit ?? input.price_unit, 20).toLowerCase();
    const rollsInput = asInt(input.rolls ?? input.stockRolls ?? input.stock_rolls);
    if (metered && unitPrice && (priceUnit === 'roll' ||
        (rollsInput && !input.stockQuantity && !input.stock_quantity &&
         unitPrice * rollsInput === data.amount && qty === rollsInput * P.ROLL_METERS))) {
      const per = P.rollMetersOf(item || {});
      if (unitPrice % per !== 0) {
        fail(400, 'Harga per roll tidak habis dibagi ' + per +
          ' meter; isi harga per meter agar nilai stok persis.');
      }
      unitPrice = unitPrice / per;
    }
    if (unitPrice === null || unitPrice < 0) {
      if (data.amount % qty !== 0) {
        fail(400, 'Total beli tidak habis dibagi jumlah stok; isi harga satuan agar nilai stok persis.');
      }
      unitPrice = data.amount / qty;
    }
    if (unitPrice * qty !== data.amount) {
      fail(400, 'Total pengeluaran Rp' + data.amount.toLocaleString('id-ID') +
        ' tidak sama dengan jumlah x harga satuan Rp' +
        (unitPrice * qty).toLocaleString('id-ID') + '. Periksa lagi, belum dicatat.');
    }
    stockPlan = { item, itemId, newName, qty, unitPrice, metered,
      categoryName: clean(input.stockCategory ?? input.stock_category ?? input.newItemCategory ?? input.new_item_category, 100),
      unit: metered ? 'meter' : clean(input.stockUnit ?? input.stock_unit, 20) || (item?.unit || 'pcs'),
      serial: clean(input.serialNumber ?? input.serial_number ?? input.stockSerialNumber ?? input.stock_serial_number, 200) };
    if (stockPlan.serial && qty !== 1) {
      fail(400, 'Barang berserial wajib dicatat 1 unit per nomor seri.');
    }
  }

  const run = db.transaction(() => {
    if (scopedRef) {
      const prior = db.prepare('SELECT * FROM expenses WHERE client_ref=?').get(scopedRef);
      if (prior) {
        if (Number(prior.amount) !== data.amount ||
            String(prior.category) !== data.category ||
            String(prior.description) !== data.description ||
            String(prior.date) !== data.date) {
          fail(409, 'clientRef pengeluaran sudah dipakai untuk catatan berbeda.');
        }
        return { expense: prior, duplicate: true,
          stock: prior.stock_item_id
            ? { item_id: prior.stock_item_id, quantity: prior.stock_quantity } : null };
      }
    }
    const status = isAdmin ? 'verified' : 'pending';
    const ins = db.prepare(`INSERT INTO expenses
      (date, category, amount, description, vendor, payment_method,
       receipt_number, recorded_by_role, recorded_by_name, paid_to,
       cash_source, photo_path, ticket_id, customer_id, technician_id,
       recorded_by_id, verification_status, verified_by, verified_at,
       client_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(data.date, data.category, data.amount, data.description,
        data.paid_to, data.payment_method, data.receipt_number,
        actor.role, actor.name || (isAdmin ? 'Admin' : 'Teknisi'),
        data.paid_to, data.cash_source, data.photo_path,
        data.ticket_id, data.customer_id, technicianId,
        actor.id, status, isAdmin ? (actor.name || 'Admin') : '',
        isAdmin ? db.prepare('SELECT (NOW_LOCAL()) AS t').get().t : null,
        scopedRef);
    const expenseId = Number(ins.lastInsertRowid);
    let stock = null;
    if (stockPlan) {
      let itemId = stockPlan.itemId;
      if (!itemId) {
        let categoryId = null;
        const catName = stockPlan.categoryName || 'Lainnya';
        const cat = db.prepare(
          'SELECT id FROM inventory_categories WHERE LOWER(TRIM(name))=LOWER(TRIM(?))')
          .get(catName);
        categoryId = cat ? cat.id : Number(db.prepare(
          'INSERT INTO inventory_categories (name, description) VALUES (?, ?)')
          .run(catName, '').lastInsertRowid);
        itemId = Number(db.prepare(`INSERT INTO inventory_items
          (category_id, name, brand, model, unit, min_stock, description,
           roll_meters, purchase_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(categoryId, stockPlan.newName,
            clean(input.stockBrand ?? input.stock_brand, 100),
            clean(input.stockModel ?? input.stock_model, 100),
            stockPlan.unit,
            asInt(input.minStock ?? input.min_stock) ?? (stockPlan.metered ? 500 : 5),
            '', P.ROLL_METERS, stockPlan.unitPrice).lastInsertRowid);
      } else {
        db.prepare(`UPDATE inventory_items SET purchase_price=?
          WHERE id=?`).run(stockPlan.unitPrice, itemId);
        if (stockPlan.metered) {
          db.prepare("UPDATE inventory_items SET unit='meter' WHERE id=?").run(itemId);
        }
      }
      if (stockPlan.serial) {
        const dup = db.prepare(
          'SELECT id FROM inventory_stock WHERE serial_number=?').get(stockPlan.serial);
        if (dup) fail(409, 'Serial Number "' + stockPlan.serial + '" sudah terdaftar.');
      }
      const stockIns = db.prepare(`INSERT INTO inventory_stock
        (item_id, serial_number, quantity, condition, location, status,
         price, supplier, note, expense_id)
        VALUES (?, ?, ?, 'new', 'Gudang Utama', 'available', ?, ?, ?, ?)`)
        .run(itemId, stockPlan.serial || null, stockPlan.qty,
          stockPlan.unitPrice, data.paid_to,
          'Beli stok pengeluaran #' + expenseId + ': ' + data.description,
          expenseId);
      const remaining = Number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS s
        FROM inventory_stock WHERE item_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='available'`)
        .get(itemId).s || 0);
      db.prepare(`INSERT INTO inventory_logs
        (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
         reference_no, note, unit_price, total_value, expense_id, ticket_id,
         technician_id, client_ref)
        VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(itemId, Number(stockIns.lastInsertRowid), stockPlan.qty, remaining,
          actor.name || 'Admin', data.paid_to, 'BELI-STOK-' + expenseId,
          'Beli stok masuk gudang otomatis: ' + data.description,
          stockPlan.unitPrice, data.amount, expenseId, data.ticket_id,
          technicianId, scopedRef ? scopedRef + ':stock' : '');
      db.prepare(`UPDATE expenses SET stock_item_id=?, stock_quantity=?,
        stock_unit=?, stock_unit_price=? WHERE id=?`)
        .run(itemId, stockPlan.qty, stockPlan.unit, stockPlan.unitPrice, expenseId);
      const itemRow = db.prepare('SELECT * FROM inventory_items WHERE id=?').get(itemId);
      stock = { item_id: itemId, item_name: itemRow.name,
        stock_id: Number(stockIns.lastInsertRowid),
        quantity: stockPlan.qty, unit: stockPlan.unit,
        unit_price: stockPlan.unitPrice, remaining_stock: remaining,
        display: stockPlan.metered
          ? P.metersDisplay(remaining, itemRow.roll_meters).label : null };
    }
    const expense = expenseRow(db, expenseId);
    recordHistory(db, { entityType: 'expense', entityId: expenseId,
      action: 'create', actor, reason: data.description,
      before: null, after: expense });
    return { expense, duplicate: false, stock };
  });
  return run();
}

/** Verifikasi admin: setujui, atau tolak beralasan + stok kembali sekali. */
function verifyExpense(db, id, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  requireAdmin(actor, 'Verifikasi pengeluaran');
  const decision = clean(input.decision ?? input.status, 30).toLowerCase();
  if (!['verified', 'verify', 'approved', 'rejected', 'reject'].includes(decision)) {
    fail(400, 'Keputusan verifikasi harus verified atau rejected.');
  }
  const finalStatus = decision.startsWith('reject') ? 'rejected' : 'verified';
  const note = clean(input.note ?? input.reason ?? input.verificationNote, 1000);
  if (finalStatus === 'rejected' && note.length < 3) {
    fail(400, 'Alasan penolakan pengeluaran wajib diisi.');
  }
  const run = db.transaction(() => {
    const before = expenseRow(db, id);
    if (!before) fail(404, 'Pengeluaran tidak ditemukan.');
    const cur = clean(before.verification_status || 'verified', 30).toLowerCase();
    if (cur !== 'pending') {
      fail(409, 'Pengeluaran sudah ' + cur + ' dan tidak bisa diverifikasi ulang.');
    }
    const restored = []; const unrestored = [];
    if (finalStatus === 'rejected' && before.stock_item_id &&
        !before.stock_removed_at) {
      // Hapus stok beli tepat sekali: hanya sisa batch pengeluaran ini.
      const batches = db.prepare(
        'SELECT * FROM inventory_stock WHERE expense_id=? ORDER BY id ASC')
        .all(before.id);
      let removedQty = 0;
      for (const b of batches) {
        const st = clean(b.status, 40).toLowerCase().replace(/[\s-]+/g, '_');
        if (Number(b.quantity) > 0 && st === 'available' && !b.holder_technician_id) {
          removedQty += Number(b.quantity);
          db.prepare(`UPDATE inventory_stock SET quantity=0, status='out',
            updated_at=(NOW_LOCAL()) WHERE id=?`).run(b.id);
          restored.push({ stock_id: b.id, item_id: b.item_id,
            quantity: Number(b.quantity) });
        } else if (Number(b.quantity) > 0) {
          unrestored.push({ stock_id: b.id, item_id: b.item_id,
            quantity: Number(b.quantity), status: b.status,
            reason: 'stok beli sudah berpindah/terpakai; perlu penyesuaian manual admin' });
        }
      }
      if (removedQty > 0) {
        const remaining = Number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS s
          FROM inventory_stock WHERE item_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='available'`)
          .get(before.stock_item_id).s || 0);
        db.prepare(`INSERT INTO inventory_logs
          (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
           reference_no, note, expense_id, client_ref)
          VALUES (?, ?, 'out', ?, ?, ?, 'Gudang Utama', ?, ?, ?, ?)`)
          .run(before.stock_item_id, batches[0]?.id || null, -removedQty,
            remaining, actor.name || 'Admin', 'BELI-STOK-TOLAK-' + before.id,
            'Pengeluaran ditolak, stok beli dikeluarkan: ' + note,
            before.id, 'expense-reject:' + before.id);
      }
    }
    db.prepare(`UPDATE expenses SET verification_status=?, verification_note=?,
      verified_by=?, verified_at=(NOW_LOCAL()),
      stock_removed_at=CASE WHEN ?='rejected' THEN (NOW_LOCAL()) ELSE stock_removed_at END,
      row_version=COALESCE(row_version,1)+1 WHERE id=?`)
      .run(finalStatus, note, actor.name || 'Admin', finalStatus, before.id);
    const after = expenseRow(db, before.id);
    recordHistory(db, { entityType: 'expense', entityId: before.id,
      action: finalStatus === 'rejected' ? 'reject' : 'verify',
      actor, reason: note, before, after });
    return { expense: after, restored, unrestored };
  });
  return run();
}

/**
 * Edit pengeluaran: admin bebas kapan saja (termasuk lama/verified)
 * + alasan + riwayat; teknisi/kasir hanya pending miliknya.
 * Edit beli stok: jumlah/harga menyesuaikan batch + nilai gudang.
 */
function updateExpense(db, id, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  const run = db.transaction(() => {
    const before = expenseRow(db, id);
    if (!before) fail(404, 'Pengeluaran tidak ditemukan.');
    const isOwner = Number(before.technician_id || 0) > 0 &&
      Number(before.technician_id) ===
        Number(actor.technicianId || actor.id || 0);
    const perm = P.editPermission({ role: actor.role,
      status: before.verification_status, isOwner });
    if (!perm.ok) fail(403, perm.message);
    const reason = perm.admin
      ? requireReason(input.reason ?? input.edit_reason, 'mengubah pengeluaran')
      : clean(input.reason, 1000);
    const merged = {
      date: input.date ?? before.date,
      category: input.category ?? before.category,
      amount: input.amount ?? before.amount,
      description: input.description ?? input.purpose ?? before.description,
      payment_method: input.payment_method ?? input.paymentMethod ?? before.payment_method,
      paid_to: input.paidTo ?? input.paid_to ?? before.paid_to ?? before.vendor,
      cash_source: input.cashSource ?? input.cash_source ?? before.cash_source,
      photo_path: input.photoPath ?? input.photo_path ?? before.photo_path,
      ticket_id: input.ticketId ?? input.ticket_id ?? before.ticket_id,
      customer_id: input.customerId ?? input.customer_id ?? before.customer_id,
      confirm_small: input.confirm_small ?? input.confirmSmall ?? true,
    };
    if (!perm.admin && !merged.photo_path) {
      fail(400, 'Pengeluaran lapangan teknisi wajib foto bukti.');
    }
    const data = normalizeExpenseInput(db, merged, actor);
    // Beli stok terkait: sesuaikan batch bila jumlah/harga berubah.
    let stockAdjust = null;
    const newQtyRaw = input.stockQuantity ?? input.stock_quantity;
    if (before.stock_item_id) {
      const item = db.prepare('SELECT * FROM inventory_items WHERE id=?')
        .get(before.stock_item_id);
      let newQty = Number(before.stock_quantity || 0);
      if (newQtyRaw !== undefined && newQtyRaw !== null && String(newQtyRaw).trim() !== '') {
        if (item && P.isMeteredItem(item)) {
          const conv = P.quantityToMeters({ rolls: input.rolls, meters: input.meters,
            quantity: newQtyRaw, unitInput: input.stockUnit ?? input.stock_unit }, item);
          if (!conv.ok) fail(400, conv.message);
          newQty = conv.meters;
        } else {
          newQty = asInt(newQtyRaw);
          if (!newQty || newQty <= 0) fail(400, 'Jumlah stok beli wajib lebih dari 0.');
        }
      }
      let unitPrice = asInt(input.stockUnitPrice ?? input.stock_unit_price);
      if (unitPrice === null) {
        if (data.amount % newQty !== 0) {
          fail(400, 'Total baru tidak habis dibagi jumlah stok; isi harga satuan persis.');
        }
        unitPrice = data.amount / newQty;
      }
      if (unitPrice * newQty !== data.amount) {
        fail(400, 'Total pengeluaran tidak sama dengan jumlah x harga satuan.');
      }
      const batch = db.prepare(
        'SELECT * FROM inventory_stock WHERE expense_id=? ORDER BY id ASC LIMIT 1')
        .get(before.id);
      if (batch) {
        const delta = newQty - Number(before.stock_quantity || 0);
        const st = clean(batch.status, 40).toLowerCase().replace(/[\s-]+/g, '_');
        if (delta !== 0) {
          if (st !== 'available' || batch.holder_technician_id) {
            fail(409, 'Stok beli sudah berpindah/terpakai; jumlah tidak bisa diubah dari pengeluaran. Sesuaikan lewat opname gudang.');
          }
          if (Number(batch.quantity) + delta < 0) {
            fail(409, 'Sisa batch stok beli hanya ' + batch.quantity +
              '; pengurangan melebihi sisa (sebagian sudah terpakai).');
          }
          db.prepare(`UPDATE inventory_stock SET quantity=quantity+?,
            price=?, status=CASE WHEN quantity+? > 0 THEN 'available' ELSE 'out' END,
            updated_at=(NOW_LOCAL()) WHERE id=?`)
            .run(delta, unitPrice, delta, batch.id);
          const remaining = Number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS s
            FROM inventory_stock WHERE item_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='available'`)
            .get(before.stock_item_id).s || 0);
          db.prepare(`INSERT INTO inventory_logs
            (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
             reference_no, note, unit_price, total_value, expense_id)
            VALUES (?, ?, 'adjust', ?, ?, ?, 'Gudang Utama', ?, ?, ?, ?, ?)`)
            .run(before.stock_item_id, batch.id, delta, remaining,
              actor.name || 'Admin', 'BELI-STOK-EDIT-' + before.id,
              'Koreksi beli stok pengeluaran: ' + reason,
              unitPrice, data.amount, before.id);
        } else {
          db.prepare('UPDATE inventory_stock SET price=?, updated_at=(NOW_LOCAL()) WHERE id=?')
            .run(unitPrice, batch.id);
        }
        db.prepare('UPDATE inventory_items SET purchase_price=? WHERE id=?')
          .run(unitPrice, before.stock_item_id);
      }
      stockAdjust = { quantity: newQty, unit_price: unitPrice };
    }
    db.prepare(`UPDATE expenses SET date=?, category=?, amount=?, description=?,
      vendor=?, paid_to=?, cash_source=?, payment_method=?, photo_path=?,
      ticket_id=?, customer_id=?,
      stock_quantity=COALESCE(?, stock_quantity),
      stock_unit_price=COALESCE(?, stock_unit_price),
      row_version=COALESCE(row_version,1)+1 WHERE id=?`)
      .run(data.date, data.category, data.amount, data.description,
        data.paid_to, data.paid_to, data.cash_source, data.payment_method,
        data.photo_path, data.ticket_id, data.customer_id,
        stockAdjust ? stockAdjust.quantity : null,
        stockAdjust ? stockAdjust.unit_price : null, before.id);
    const after = expenseRow(db, before.id);
    recordHistory(db, { entityType: 'expense', entityId: before.id,
      action: 'update', actor, reason, before, after });
    return { expense: after, stockAdjust };
  });
  return run();
}

/** Hapus pengeluaran: admin bebas; beli stok sisa batch ikut keluar. */
function deleteExpense(db, id, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  const run = db.transaction(() => {
    const before = expenseRow(db, id);
    if (!before) fail(404, 'Pengeluaran tidak ditemukan.');
    const isOwner = Number(before.technician_id || 0) > 0 &&
      Number(before.technician_id) ===
        Number(actor.technicianId || actor.id || 0);
    const perm = P.editPermission({ role: actor.role,
      status: before.verification_status, isOwner });
    if (!perm.ok) fail(403, perm.message);
    const reason = requireReason(input.reason ?? input.delete_reason,
      'menghapus pengeluaran');
    let removedQty = 0;
    if (before.stock_item_id && !before.stock_removed_at) {
      const batches = db.prepare(
        'SELECT * FROM inventory_stock WHERE expense_id=?').all(before.id);
      for (const b of batches) {
        const st = clean(b.status, 40).toLowerCase().replace(/[\s-]+/g, '_');
        if (Number(b.quantity) > 0 && st === 'available' && !b.holder_technician_id) {
          removedQty += Number(b.quantity);
          db.prepare(`UPDATE inventory_stock SET quantity=0, status='out',
            expense_id=NULL, updated_at=(NOW_LOCAL()) WHERE id=?`).run(b.id);
        } else {
          db.prepare('UPDATE inventory_stock SET expense_id=NULL WHERE id=?').run(b.id);
        }
      }
      if (removedQty > 0) {
        const remaining = Number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS s
          FROM inventory_stock WHERE item_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='available'`)
          .get(before.stock_item_id).s || 0);
        db.prepare(`INSERT INTO inventory_logs
          (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
           reference_no, note)
          VALUES (?, NULL, 'out', ?, ?, ?, 'Gudang Utama', ?, ?)`)
          .run(before.stock_item_id, -removedQty, remaining,
            actor.name || 'Admin', 'BELI-STOK-HAPUS-' + before.id,
            'Pengeluaran beli stok dihapus admin: ' + reason);
      }
    }
    recordHistory(db, { entityType: 'expense', entityId: before.id,
      action: 'delete', actor, reason, before, after: null });
    db.prepare('DELETE FROM expenses WHERE id=?').run(before.id);
    return { deleted: true, id: before.id, stockRemoved: removedQty };
  });
  return run();
}

// ─── Edit/hapus stok admin utama ──────────────────────────────────
function updateStockBatch(db, stockId, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  requireAdmin(actor, 'Edit stok');
  const reason = requireReason(input.reason, 'mengubah stok');
  const run = db.transaction(() => {
    const before = db.prepare('SELECT * FROM inventory_stock WHERE id=?')
      .get(asInt(stockId));
    if (!before) fail(404, 'Baris stok tidak ditemukan.');
    const item = db.prepare('SELECT * FROM inventory_items WHERE id=?')
      .get(before.item_id);
    let qty = Number(before.quantity);
    if (input.quantity !== undefined || input.rolls !== undefined ||
        input.meters !== undefined) {
      if (item && P.isMeteredItem(item) &&
          (input.rolls !== undefined || input.meters !== undefined ||
           input.unitInput || input.unit_input)) {
        const conv = P.quantityToMeters(input, item);
        if (!conv.ok && !(asInt(input.quantity) === 0)) fail(400, conv.message);
        qty = conv.ok ? conv.meters : 0;
      } else {
        qty = asInt(input.quantity);
        if (qty === null || qty < 0) fail(400, 'Jumlah stok wajib angka bulat 0 atau lebih.');
      }
    }
    if (clean(before.serial_number, 200) && qty > 1) {
      fail(400, 'Baris berserial wajib jumlah 1.');
    }
    const status = clean(input.status ?? before.status, 40).toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (!['available', 'with_technician', 'assigned', 'broken', 'lost', 'out']
        .includes(status)) fail(400, 'Status stok tidak dikenal: ' + status);
    const price = input.price === undefined ? Number(before.price || 0)
      : asInt(input.price);
    if (price === null || price < 0) fail(400, 'Harga beli wajib angka Rp0 atau lebih.');
    const holder = status === 'with_technician'
      ? asInt(input.holderTechnicianId ?? input.holder_technician_id ??
          before.holder_technician_id) : null;
    if (status === 'with_technician' && !holder) {
      fail(400, 'Stok bawaan wajib menyebut teknisi pembawa.');
    }
    const customerId = status === 'assigned'
      ? asInt(input.customerId ?? input.customer_id ??
          before.assigned_to_customer_id) : null;
    db.prepare(`UPDATE inventory_stock SET quantity=?, status=?, price=?,
      condition=?, location=?, holder_technician_id=?,
      assigned_to_customer_id=?, note=?, updated_at=(NOW_LOCAL())
      WHERE id=?`)
      .run(qty, status, price,
        clean(input.condition ?? before.condition, 40) || 'new',
        clean(input.location ?? before.location, 200) || 'Gudang Utama',
        holder, customerId,
        clean(input.note ?? before.note, 500), before.id);
    const remaining = Number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS s
      FROM inventory_stock WHERE item_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='available'`)
      .get(before.item_id).s || 0);
    db.prepare(`INSERT INTO inventory_logs
      (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
       reference_no, note, unit_price)
      VALUES (?, ?, 'adjust', ?, ?, ?, ?, 'EDIT-STOK', ?, ?)`)
      .run(before.item_id, before.id, qty - Number(before.quantity || 0),
        remaining, actor.name || 'Admin', status,
        'Edit stok admin: ' + reason, price);
    const after = db.prepare('SELECT * FROM inventory_stock WHERE id=?').get(before.id);
    recordHistory(db, { entityType: 'inventory_stock', entityId: before.id,
      action: 'update', actor, reason, before, after });
    return { stock: after, remaining_stock: remaining,
      display: item && P.isMeteredItem(item)
        ? P.metersDisplay(remaining, item.roll_meters).label : null };
  });
  return run();
}
function deleteStockBatch(db, stockId, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  requireAdmin(actor, 'Hapus stok');
  const reason = requireReason(input.reason ?? input.delete_reason, 'menghapus stok');
  const run = db.transaction(() => {
    const before = db.prepare('SELECT * FROM inventory_stock WHERE id=?')
      .get(asInt(stockId));
    if (!before) fail(404, 'Baris stok tidak ditemukan.');
    recordHistory(db, { entityType: 'inventory_stock', entityId: before.id,
      action: 'delete', actor, reason, before, after: null });
    db.prepare('DELETE FROM inventory_stock WHERE id=?').run(before.id);
    const remaining = Number(db.prepare(`SELECT COALESCE(SUM(quantity),0) AS s
      FROM inventory_stock WHERE item_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='available'`)
      .get(before.item_id).s || 0);
    db.prepare(`INSERT INTO inventory_logs
      (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
       reference_no, note) VALUES (?, NULL, 'adjust', ?, ?, ?, ?, 'HAPUS-STOK', ?)`)
      .run(before.item_id, -Number(before.quantity || 0), remaining,
        actor.name || 'Admin', clean(before.status, 40),
        'Hapus baris stok admin: ' + reason);
    return { deleted: true, id: before.id, remaining_stock: remaining };
  });
  return run();
}
/** Hapus barang termasuk stoknya: admin bebas + alasan + snapshot riwayat. */
function deleteItemAdmin(db, itemId, input = {}) {
  ensureGudangV194Schema(db);
  const actor = actorOf(input);
  requireAdmin(actor, 'Hapus barang gudang');
  const reason = requireReason(input.reason ?? input.delete_reason,
    'menghapus barang gudang');
  const run = db.transaction(() => {
    const before = db.prepare('SELECT * FROM inventory_items WHERE id=?')
      .get(asInt(itemId));
    if (!before) fail(404, 'Barang tidak ditemukan.');
    const stockRows = db.prepare(
      'SELECT * FROM inventory_stock WHERE item_id=?').all(before.id);
    recordHistory(db, { entityType: 'inventory_item', entityId: before.id,
      action: 'delete', actor, reason,
      before: { ...before, stock_rows: stockRows }, after: null });
    db.prepare('DELETE FROM inventory_stock WHERE item_id=?').run(before.id);
    db.prepare('DELETE FROM inventory_items WHERE id=?').run(before.id);
    return { deleted: true, id: before.id, stockRowsRemoved: stockRows.length };
  });
  return run();
}

// ─── Laporan pengeluaran ──────────────────────────────────────────
function expenseReport(db, actor, options = {}) {
  ensureGudangV194Schema(db);
  requireAdmin(actor, 'Laporan pengeluaran');
  const from = clean(options.from, 10) || todayWib().slice(0, 8) + '01';
  const to = clean(options.to, 10) || todayWib();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
      from > to) fail(400, 'Periode laporan tidak valid (from <= to, YYYY-MM-DD).');
  const rows = db.prepare(`
    SELECT e.*, t.name AS technician_name, c.name AS customer_name,
      tk.subject AS ticket_subject
    FROM expenses e
    LEFT JOIN technicians t ON t.id = e.technician_id
    LEFT JOIN customers c ON c.id = e.customer_id
    LEFT JOIN tickets tk ON tk.id = e.ticket_id
    WHERE e.date BETWEEN ? AND ?
    ORDER BY e.date ASC, e.id ASC`).all(from, to);
  const verified = rows.filter(r =>
    clean(r.verification_status || 'verified', 30).toLowerCase() === 'verified');
  const pending = rows.filter(r =>
    clean(r.verification_status, 30).toLowerCase() === 'pending');
  const rejected = rows.filter(r =>
    clean(r.verification_status, 30).toLowerCase() === 'rejected');
  const group = (list, keyFn) => {
    const m = new Map();
    for (const r of list) {
      const k = keyFn(r);
      if (!m.has(k)) m.set(k, { key: k, count: 0, total: 0 });
      const g = m.get(k); g.count++; g.total += Number(r.amount || 0);
    }
    return [...m.values()].sort((a, b) => b.total - a.total);
  };
  return {
    from, to, rows,
    totalVerified: verified.reduce((s, r) => s + Number(r.amount || 0), 0),
    totalPending: pending.reduce((s, r) => s + Number(r.amount || 0), 0),
    totalRejected: rejected.reduce((s, r) => s + Number(r.amount || 0), 0),
    byCategory: group(verified, r => r.category),
    byTechnician: group(verified, r => r.technician_name ||
      (r.technician_id ? 'Teknisi #' + r.technician_id : 'Admin/Kas')),
    byDay: group(verified, r => r.date),
    byMonth: group(verified, r => String(r.date).slice(0, 7)),
  };
}
const REPORT_HEADERS = [
  { key: 'date', label: 'Tanggal' }, { key: 'category', label: 'Kategori' },
  { key: 'description', label: 'Keperluan' }, { key: 'amount', label: 'Jumlah (Rp)' },
  { key: 'paid_to', label: 'Dibayar ke' }, { key: 'cash_source', label: 'Dari kas' },
  { key: 'technician_name', label: 'Teknisi' },
  { key: 'ticket_id', label: 'Tugas' }, { key: 'customer_name', label: 'Pelanggan' },
  { key: 'verification_status', label: 'Status verifikasi' },
  { key: 'photo_path', label: 'Foto bukti' },
];
function expenseReportCsv(db, actor, options = {}) {
  const rep = expenseReport(db, actor, options);
  const rows = rep.rows.map(r => ({ ...r,
    paid_to: r.paid_to || r.vendor || '',
    technician_name: r.technician_name || '' }));
  return { report: rep, csv: P.toCsv(rows, REPORT_HEADERS) };
}
function expenseReportPdf(db, actor, options = {}) {
  const rep = expenseReport(db, actor, options);
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve({ report: rep, pdf: Buffer.concat(chunks) }));
    doc.on('error', reject);
    const rp = n => 'Rp' + Number(n || 0).toLocaleString('id-ID');
    doc.fontSize(16).text('Laporan Pengeluaran GobesNet', { align: 'center' });
    doc.fontSize(10).text('Periode ' + rep.from + ' s/d ' + rep.to +
      ' • Total terverifikasi ' + rp(rep.totalVerified) +
      ' • Pending ' + rp(rep.totalPending), { align: 'center' });
    doc.moveDown();
    doc.fontSize(11).text('Per kategori', { underline: true });
    for (const g of rep.byCategory) doc.fontSize(10).text(g.key + ': ' + rp(g.total) + ' (' + g.count + ' catatan)');
    doc.moveDown().fontSize(11).text('Per teknisi', { underline: true });
    for (const g of rep.byTechnician) doc.fontSize(10).text(g.key + ': ' + rp(g.total) + ' (' + g.count + ' catatan)');
    doc.moveDown().fontSize(11).text('Rincian', { underline: true });
    for (const r of rep.rows) {
      doc.fontSize(9).text(r.date + ' • ' + r.category + ' • ' + r.description +
        ' • ' + rp(r.amount) + ' • ke ' + (r.paid_to || r.vendor || '-') +
        ' • dari ' + (r.cash_source || '-') + ' • ' +
        (r.verification_status || 'verified'));
    }
    doc.end();
  });
}

/** Daftar pengeluaran: admin semua, teknisi hanya miliknya. */
function listExpenses(db, actor, options = {}) {
  ensureGudangV194Schema(db);
  const limit = Math.min(500, Math.max(1, asInt(options.limit) || 100));
  const where = ['1=1']; const params = [];
  if (!P.canSeeMoney(actor.role)) {
    const techId = actor.technicianId || actor.id;
    if (!techId) fail(403, 'Daftar pengeluaran khusus admin/teknisi pemilik.');
    where.push('e.technician_id = ?'); params.push(techId);
  }
  const status = clean(options.status, 30).toLowerCase();
  if (['pending', 'verified', 'rejected'].includes(status)) {
    where.push("LOWER(TRIM(COALESCE(e.verification_status,'verified'))) = ?");
    params.push(status);
  }
  return db.prepare(`SELECT e.*, t.name AS technician_name,
      c.name AS customer_name, tk.subject AS ticket_subject
    FROM expenses e
    LEFT JOIN technicians t ON t.id=e.technician_id
    LEFT JOIN customers c ON c.id=e.customer_id
    LEFT JOIN tickets tk ON tk.id=e.ticket_id
    WHERE ${where.join(' AND ')} ORDER BY e.date DESC, e.id DESC LIMIT ?`)
    .all(...params, limit);
}

/**
 * Migrasi pertama: backup VACUUM INTO dulu (rotasi 1 berkas pola
 * existing ticketsCustomerNullableMigration), lalu skema aditif
 * idempotent. Sudah termigrasi = tanpa backup, tanpa perubahan.
 */
function migrateGudangV194(db, options = {}) {
  const needs = !tableExists(db, 'gudang_change_history') ||
    (tableExists(db, 'expenses') &&
     !db.prepare('PRAGMA table_info(expenses)').all()
       .some(c => c.name === 'verification_status'));
  if (!needs) { ensureGudangV194Schema(db); return { migrated: false, backupPath: null }; }
  let backupPath = null;
  if (options.backupDir) {
    const fs = require('fs'); const path = require('path');
    fs.mkdirSync(options.backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(options.backupDir,
      'billing-before-gudang-v194-' + stamp + '.db');
    db.prepare('VACUUM INTO ?').run(backupPath);
    if (!fs.existsSync(backupPath) || fs.statSync(backupPath).size === 0) {
      throw new Error('Backup database sebelum migrasi gudang v194 gagal dibuat.');
    }
    for (const name of fs.readdirSync(options.backupDir)) {
      if (name.startsWith('billing-before-gudang-v194-') &&
          name.endsWith('.db')) {
        const full = path.join(options.backupDir, name);
        if (full !== backupPath) { try { fs.unlinkSync(full); } catch (_) {} }
      }
    }
  }
  ensureGudangV194Schema(db);
  return { migrated: true, backupPath };
}

let defaultDb = null;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../config/database');
  return defaultDb;
}
function withDb(db) {
  return {
    ensureSchema: () => ensureGudangV194Schema(db),
    migrate: options => migrateGudangV194(db, options),
    seedCategories: () => seedCategories(db),
    listChangeHistory: (actor, o) => listChangeHistory(db, actor, o),
    stockValue: actor => stockValue(db, actor),
    taskCost: (actor, o) => taskCost(db, actor, o),
    installTemplate: () => installTemplate(db),
    createExpense: input => createExpense(db, input),
    verifyExpense: (id, input) => verifyExpense(db, id, input),
    updateExpense: (id, input) => updateExpense(db, id, input),
    deleteExpense: (id, input) => deleteExpense(db, id, input),
    updateStockBatch: (id, input) => updateStockBatch(db, id, input),
    deleteStockBatch: (id, input) => deleteStockBatch(db, id, input),
    deleteItemAdmin: (id, input) => deleteItemAdmin(db, id, input),
    expenseReport: (actor, o) => expenseReport(db, actor, o),
    expenseReportCsv: (actor, o) => expenseReportCsv(db, actor, o),
    expenseReportPdf: (actor, o) => expenseReportPdf(db, actor, o),
    listExpenses: (actor, o) => listExpenses(db, actor, o),
  };
}
module.exports = {
  GudangError, ensureGudangV194Schema, migrateGudangV194, seedCategories, recordHistory,
  listChangeHistory: (actor, o) => listChangeHistory(getDefaultDb(), actor, o),
  stockValue: actor => stockValue(getDefaultDb(), actor),
  taskCost: (actor, o) => taskCost(getDefaultDb(), actor, o),
  installTemplate: () => installTemplate(getDefaultDb()),
  createExpense: input => createExpense(getDefaultDb(), input),
  verifyExpense: (id, input) => verifyExpense(getDefaultDb(), id, input),
  updateExpense: (id, input) => updateExpense(getDefaultDb(), id, input),
  deleteExpense: (id, input) => deleteExpense(getDefaultDb(), id, input),
  updateStockBatch: (id, input) => updateStockBatch(getDefaultDb(), id, input),
  deleteStockBatch: (id, input) => deleteStockBatch(getDefaultDb(), id, input),
  deleteItemAdmin: (id, input) => deleteItemAdmin(getDefaultDb(), id, input),
  expenseReport: (actor, o) => expenseReport(getDefaultDb(), actor, o),
  expenseReportCsv: (actor, o) => expenseReportCsv(getDefaultDb(), actor, o),
  expenseReportPdf: (actor, o) => expenseReportPdf(getDefaultDb(), actor, o),
  listExpenses: (actor, o) => listExpenses(getDefaultDb(), actor, o),
  _withDb: withDb,
};
