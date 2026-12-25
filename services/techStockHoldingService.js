'use strict';
/**
 * Stok per teknisi (barang bawaan): jelas barang dibawa siapa.
 *
 * Modelnya memakai inventory_stock yang sama agar total selalu sinkron:
 * - status 'available'       = di Gudang Utama;
 * - status 'with_technician' = dibawa teknisi (holder_technician_id);
 * - status 'assigned'        = terpasang di pelanggan.
 *
 * Serah terima gudang <-> teknisi hanya memindahkan status/kepemilikan,
 * tidak mengubah total stok. Laporan pemakaian teknisi memotong stok
 * bawaannya dulu, kekurangannya dari gudang (lihat techStockReportService).
 * clientRef membuat kiriman ulang (offline/retry APK) idempotent.
 */

class TechStockHoldingError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
function fail(statusCode, message) {
  throw new TechStockHoldingError(statusCode, message);
}
function asInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}
// Audit43 #9
const normStatus43 = (v) => String(v || '').trim().toLowerCase()
  .replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
const normStatusSql43 = (col) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'__','_'),'__','_')`;
function cleanText(value, max) {
  return String(value || '').trim().slice(0, max);
}
function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}
function columnsOf(db, table) {
  if (!tableExists(db, table)) return [];
  return db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
}
function addColumnIfMissing(db, table, column, definition) {
  if (!tableExists(db, table)) return;
  if (!columnsOf(db, table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureTechStockHoldingSchema(db) {
  addColumnIfMissing(db, 'inventory_stock', 'holder_technician_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_logs', 'ticket_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_logs', 'technician_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_logs', 'client_ref', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'inventory_logs', 'stock_report_id', 'INTEGER');
  if (tableExists(db, 'inventory_stock')) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_inventory_stock_holder
      ON inventory_stock(status, holder_technician_id, item_id)`);
  }
  if (tableExists(db, 'inventory_logs')) {
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_logs_client_ref
        ON inventory_logs(client_ref)
        WHERE client_ref IS NOT NULL AND client_ref != ''`);
    } catch (_) { /* indeks sudah dibuat database.js; duplikat lama tidak memblokir */ }
  }
}

function gudangStock(db, itemId) {
  return Number(db.prepare(
    "SELECT COALESCE(SUM(quantity),0) AS s FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'"
  ).get(itemId).s || 0);
}
function holdingStock(db, technicianId, itemId) {
  ensureTechStockHoldingSchema(db);
  return Number(db.prepare(`
    SELECT COALESCE(SUM(quantity),0) AS s FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' AND holder_technician_id = ?
  `).get(itemId, technicianId).s || 0);
}

/** Daftar bawaan, terkelompok per teknisi + barang (serial dirinci). */
function listHoldings(db, options = {}) {
  ensureTechStockHoldingSchema(db);
  const technicianId = asInt(options.technicianId ?? options.technician_id);
  const where = ["REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician'", 's.quantity > 0'];
  const params = [];
  if (technicianId) { where.push('s.holder_technician_id = ?'); params.push(technicianId); }
  const rows = db.prepare(`
    SELECT s.holder_technician_id AS technician_id,
           t.name AS technician_name,
           s.item_id, i.name AS item_name, i.brand AS item_brand,
           i.model AS item_model, i.unit AS unit,
           COALESCE(SUM(s.quantity),0) AS quantity,
           MIN(s.created_at) AS since_at,
           MAX(s.updated_at) AS updated_at
    FROM inventory_stock s
    LEFT JOIN technicians t ON t.id = s.holder_technician_id
    LEFT JOIN inventory_items i ON i.id = s.item_id
    WHERE ${where.join(' AND ')}
    GROUP BY s.holder_technician_id, s.item_id
    ORDER BY technician_name ASC, item_name ASC
  `).all(...params);
  const unitWhere = ["REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician'", 'quantity > 0'];
  const unitParams = [];
  if (technicianId) { unitWhere.push('holder_technician_id = ?'); unitParams.push(technicianId); }
  const units = db.prepare(`
    SELECT id AS stock_id, item_id, holder_technician_id AS technician_id,
           serial_number, quantity, condition, location, updated_at
    FROM inventory_stock
    WHERE ${unitWhere.join(' AND ')}
    ORDER BY holder_technician_id ASC, item_id ASC, id ASC
  `).all(...unitParams);
  return rows.map(row => ({
    ...row,
    quantity: Number(row.quantity || 0),
    unit: row.unit || 'pcs',
    units: units.filter(u =>
      Number(u.technician_id) === Number(row.technician_id) &&
      Number(u.item_id) === Number(row.item_id)),
    serial_numbers: units
      .filter(u => Number(u.technician_id) === Number(row.technician_id) &&
        Number(u.item_id) === Number(row.item_id) && u.serial_number)
      .map(u => u.serial_number)
  }));
}

/** Ringkasan per teknisi untuk admin: siapa membawa apa saja. */
function summaryByTechnician(db) {
  const holdings = listHoldings(db);
  const byTech = new Map();
  for (const h of holdings) {
    const key = Number(h.technician_id || 0);
    if (!byTech.has(key)) {
      byTech.set(key, {
        technician_id: h.technician_id,
        technician_name: h.technician_name || 'Teknisi tidak dikenal',
        item_kinds: 0,
        total_quantity: 0,
        items: []
      });
    }
    const entry = byTech.get(key);
    entry.item_kinds += 1;
    entry.total_quantity += Number(h.quantity || 0);
    entry.items.push(h);
  }
  return [...byTech.values()].sort((a, b) =>
    String(a.technician_name).localeCompare(String(b.technician_name), 'id-ID'));
}

function reservedQty(db, technicianId, itemId, stockId = null) {
  if (!tableExists(db, 'tech_stock_transfers')) return 0;
  const col = stockId ? 'ti.stock_id' : 'ti.item_id';
  return Number(db.prepare(`
    SELECT COALESCE(SUM(ti.quantity),0) AS s FROM tech_stock_transfers t
    JOIN tech_stock_transfer_items ti ON ti.transfer_id = t.id
    WHERE t.from_technician_id = ? AND ${col} = ? AND ${normStatusSql43('t.status')} = 'pending'
  `).get(technicianId, stockId || itemId)?.s || 0);
}
function technicianRow(db, technicianId) {
  const cols = columnsOf(db, 'technicians');
  const row = db.prepare('SELECT * FROM technicians WHERE id = ?').get(technicianId);
  if (!row) fail(404, 'Teknisi tidak ditemukan.');
  if (cols.includes('is_active') && !['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't'].includes(String(row.is_active ?? '1').trim().toLowerCase())) { // Audit45 #4
    fail(409, `Teknisi ${row.name || ''} sedang nonaktif, stok tidak bisa diserahkan.`.trim());
  }
  return row;
}

/**
 * Pindahkan stok gudang <-> bawaan teknisi.
 * direction: 'issue' (gudang -> teknisi) | 'return' (teknisi -> gudang).
 */
function transferHolding(db, input = {}, direction) {
  ensureTechStockHoldingSchema(db);
  const isIssue = direction === 'issue';
  const technicianId = asInt(input.technicianId ?? input.technician_id);
  if (!technicianId) fail(400, 'technicianId wajib ada untuk stok per teknisi.');
  const tech = technicianRow(db, technicianId);
  const techName = cleanText(tech.name, 200) || 'Teknisi';
  const itemIdInput = asInt(input.itemId ?? input.item_id);
  const stockIdInput = asInt(input.stockId ?? input.stock_id);
  const serial = cleanText(input.serialNumber ?? input.serial_number, 200);
  if (!itemIdInput && !stockIdInput && !serial) {
    fail(400, 'Pilih barang dulu (itemId/stockId/serialNumber).');
  }
  let qty = asInt(input.quantity ?? input.qty ?? 1);
  if (!qty || qty < 1 || qty > 100000) fail(400, 'Jumlah barang tidak valid.');
  if (serial) qty = 1;
  const actor = cleanText(input.actor, 200) || 'Admin';
  const note = cleanText(input.note ?? input.purpose ?? input.reason, 1000);
  const clientRefRaw = cleanText(input.clientRef ?? input.client_ref ?? input.clientOpId, 200);
  const clientRef = clientRefRaw
    ? `tech-holding-${direction}:${technicianId}:${clientRefRaw}`.slice(0, 240)
    : '';
  const logType = isIssue ? 'tech_issue' : 'tech_return';

  const run = db.transaction(() => {
    if (clientRef) {
      const prior = db.prepare(
        'SELECT * FROM inventory_logs WHERE client_ref = ?'
      ).get(clientRef);
      if (prior) {
        const priorItem = itemIdInput || prior.item_id;
        if (prior.type !== logType ||
            Number(prior.technician_id || 0) !== technicianId ||
            Number(prior.item_id || 0) !== Number(priorItem || 0) ||
            Math.abs(Number(prior.quantity || 0)) !== qty) {
          fail(409, 'clientRef serah terima stok sudah dipakai untuk transaksi lain.');
        }
        // Audit 32 #8: ID sama isi beda = 409 (catatan eksplisit
        // dan serial unit ikut sidik payload).
        if (note && String(prior.note || '') !== note) {
          fail(409, 'clientRef serah terima stok sudah dipakai untuk transaksi dengan catatan berbeda.');
        }
        if (serial) {
          const priorStock = prior.stock_id
            ? db.prepare('SELECT serial_number FROM inventory_stock WHERE id = ?')
              .get(prior.stock_id) : null;
          if (!priorStock ||
              String(priorStock.serial_number || '').trim() !== serial) {
            fail(409, 'clientRef serah terima stok sudah dipakai untuk unit serial lain.');
          }
        }
        const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(prior.item_id);
        return {
          duplicate: true, direction, technician_id: technicianId,
          technician_name: techName, item_id: prior.item_id,
          item_name: item ? item.name : 'Barang', unit: item ? (item.unit || 'pcs') : 'pcs',
          quantity: qty,
          gudang_available: gudangStock(db, prior.item_id),
          holding_quantity: holdingStock(db, technicianId, prior.item_id)
        };
      }
    }

    // Audit35 integrasi: serah terima stok baru ditolak selama
    // maintenance restore; duplikat clientRef lama di atas tetap
    // diakui (tidak memindah stok lagi).
    try {
      require('./moneyAudit34Service')
        .assertNotMaintenance(db, 'serah terima stok teknisi');
    } catch (maintErr) { fail(503, maintErr.message); }
    let stock = null;
    if (stockIdInput) stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockIdInput);
    else if (serial) stock = db.prepare('SELECT * FROM inventory_stock WHERE serial_number = ?').get(serial);
    if ((stockIdInput || serial) && !stock) fail(404, 'Unit stok tidak ditemukan.');
    const itemId = itemIdInput || stock.item_id;
    const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(itemId);
    if (!item) fail(404, 'Barang inventory tidak ditemukan.');
    if (stock && Number(stock.item_id) !== Number(itemId)) {
      fail(400, 'Unit stok tidak cocok dengan barang.');
    }

    const sourceStatus = isIssue ? 'available' : 'with_technician';
    const sourceLabel = isIssue ? 'gudang' : `bawaan ${techName}`;
    let movedStockId = stock ? stock.id : null;

    // Baris tujuan non-serial digabung agar bawaan/gudang tidak pecah
    // menjadi banyak baris kecil setiap serah terima.
    const mergeTarget = (condition) => {
      if (isIssue) {
        return db.prepare(`
          SELECT * FROM inventory_stock
          WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician'
            AND holder_technician_id = ?
            AND (serial_number IS NULL OR TRIM(serial_number) = '')
            AND COALESCE(condition,'new') = ?
          ORDER BY id ASC LIMIT 1
        `).get(itemId, technicianId, condition || 'new');
      }
      return db.prepare(`
        SELECT * FROM inventory_stock
        WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'
          AND (serial_number IS NULL OR TRIM(serial_number) = '')
          AND COALESCE(condition,'new') = ?
        ORDER BY id ASC LIMIT 1
      `).get(itemId, condition || 'new');
    };
    const creditTarget = (amount, condition, fromRow) => {
      const target = mergeTarget(condition);
      if (target) {
        db.prepare('UPDATE inventory_stock SET quantity = quantity + ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
          .run(amount, target.id);
        return target.id;
      }
      const info = db.prepare(`
        INSERT INTO inventory_stock
          (item_id, serial_number, quantity, condition, location, status,
           holder_technician_id, price, supplier, note)
        VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        itemId, amount, condition || 'new',
        isIssue ? `Dibawa Teknisi: ${techName}` : 'Gudang Utama',
        isIssue ? 'with_technician' : 'available',
        isIssue ? technicianId : null,
        Number(fromRow?.price || 0), fromRow?.supplier || '',
        note || (isIssue ? `Diserahkan ke teknisi ${techName}` : `Dikembalikan ${techName} ke gudang`)
      );
      return Number(info.lastInsertRowid);
    };
    const debitRow = (row, amount) => {
      if (Number(row.quantity) > amount) {
        db.prepare('UPDATE inventory_stock SET quantity = quantity - ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
          .run(amount, row.id);
      } else {
        db.prepare(`
          UPDATE inventory_stock
          SET quantity = 0, status = 'out', holder_technician_id = NULL,
              assigned_to_customer_id = NULL, updated_at = (NOW_LOCAL())
          WHERE id = ?
        `).run(row.id);
      }
    };

    if (!isIssue) {
      const reserved = reservedQty(db, technicianId, itemId);
      const holding = holdingStock(db, technicianId, itemId);
      if (reserved > 0 && holding - reserved < qty) {
        fail(409, `Bawaan bebas ${item.name} hanya ${Math.max(0, holding - reserved)} (${reserved} dicadangkan serah terima pending), tidak bisa dikembalikan ke gudang dulu.`);
      }
      if (stock && Number(stock.quantity) - reservedQty(db, technicianId, itemId, stock.id) < qty) {
        fail(409, `Unit/batch ${item.name} ini sedang dicadangkan serah terima pending.`);
      }
    }
    if (stock) {
      if (String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') !== sourceStatus ||
          (!isIssue && Number(stock.holder_technician_id || 0) !== technicianId)) {
        fail(409, isIssue
          ? `Unit stok ${item.name} statusnya ${stock.status}, tidak ada di gudang.`
          : `Unit stok ${item.name} tidak sedang dibawa ${techName}.`);
      }
      if (stock.serial_number) {
        if (qty !== 1) fail(400, 'Barang berserial hanya bisa dipindah 1 unit per serial.');
        db.prepare(`
          UPDATE inventory_stock
          SET status = ?, holder_technician_id = ?, location = ?,
              assigned_to_customer_id = NULL, updated_at = (NOW_LOCAL())
          WHERE id = ?
        `).run(
          isIssue ? 'with_technician' : 'available',
          isIssue ? technicianId : null,
          isIssue ? `Dibawa Teknisi: ${techName}` : 'Gudang Utama',
          stock.id
        );
      } else {
        if (Number(stock.quantity) < qty) {
          fail(409, `Batch stok ini hanya ${stock.quantity}, tidak cukup untuk ${qty}.`);
        }
        debitRow(stock, qty);
        movedStockId = creditTarget(qty, stock.condition, stock);
      }
    } else {
      const batches = db.prepare(`
        SELECT * FROM inventory_stock
        WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = ?
          ${isIssue ? '' : 'AND holder_technician_id = ?'}
          AND (serial_number IS NULL OR TRIM(serial_number) = '')
        ORDER BY created_at ASC, id ASC
      `).all(...(isIssue ? [itemId, sourceStatus] : [itemId, sourceStatus, technicianId]));
      const movable = batches.reduce((sum, b) => sum + Number(b.quantity || 0), 0);
      if (movable < qty) {
        const serialCount = Number(db.prepare(`
          SELECT COUNT(*) AS c FROM inventory_stock
          WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = ?
            ${isIssue ? '' : 'AND holder_technician_id = ?'}
            AND serial_number IS NOT NULL AND TRIM(serial_number) != ''
        `).get(...(isIssue ? [itemId, sourceStatus] : [itemId, sourceStatus, technicianId])).c || 0);
        fail(409, serialCount > 0 && movable === 0
          ? `Stok ${item.name} di ${sourceLabel} berserial; pilih serialNumber unit yang dipindah.`
          : `Stok ${item.name} di ${sourceLabel} tidak cukup: ada ${movable} ${item.unit || 'pcs'}, diminta ${qty}.`);
      }
      let need = qty;
      for (const batch of batches) {
        if (need <= 0) break;
        const take = Math.min(Number(batch.quantity || 0), need);
        if (take <= 0) continue;
        debitRow(batch, take);
        movedStockId = creditTarget(take, batch.condition, batch);
        need -= take;
      }
    }

    const gudang = gudangStock(db, itemId);
    const holding = holdingStock(db, technicianId, itemId);
    db.prepare(`
      INSERT INTO inventory_logs
        (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
         reference_no, note, technician_id, client_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      itemId, movedStockId, logType, isIssue ? -qty : qty, gudang, actor,
      isIssue ? `Teknisi: ${techName}` : 'Gudang Utama',
      isIssue ? `BAWAAN-TEKNISI-${technicianId}` : `KEMBALI-GUDANG-${technicianId}`,
      note || (isIssue
        ? `${qty} ${item.unit || 'pcs'} ${item.name} diserahkan ke ${techName} (stok bawaan)`
        : `${qty} ${item.unit || 'pcs'} ${item.name} dikembalikan ${techName} ke gudang`),
      technicianId, clientRef
    );
    return {
      duplicate: false, direction, technician_id: technicianId,
      technician_name: techName, item_id: itemId, item_name: item.name,
      unit: item.unit || 'pcs', quantity: qty, stock_id: movedStockId,
      serial_number: serial || (stock && stock.serial_number) || null,
      gudang_available: gudang, holding_quantity: holding
    };
  });
  return run();
}

let defaultDb = null;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../config/database');
  return defaultDb;
}

module.exports = {
  TechStockHoldingError,
  ensureTechStockHoldingSchema,
  listHoldings: options => listHoldings(getDefaultDb(), options),
  summaryByTechnician: () => summaryByTechnician(getDefaultDb()),
  holdingStock: (technicianId, itemId) => holdingStock(getDefaultDb(), technicianId, itemId),
  gudangStock: itemId => gudangStock(getDefaultDb(), itemId),
  issueToTechnician: input => transferHolding(getDefaultDb(), input, 'issue'),
  returnFromTechnician: input => transferHolding(getDefaultDb(), input, 'return'),
  _withDb: db => ({
    ensureSchema: () => ensureTechStockHoldingSchema(db),
    list: options => listHoldings(db, options),
    summary: () => summaryByTechnician(db),
    holdingStock: (technicianId, itemId) => holdingStock(db, technicianId, itemId),
    gudangStock: itemId => gudangStock(db, itemId),
    issue: input => transferHolding(db, input, 'issue'),
    returnToGudang: input => transferHolding(db, input, 'return')
  })
};
