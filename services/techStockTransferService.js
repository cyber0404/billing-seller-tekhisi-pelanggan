'use strict';
/**
 * Stok bawaan per teknisi + serah terima antar teknisi.
 *
 * Model sama dengan laporan pemakaian (techStockReportService):
 * barang bawaan = baris inventory_stock status 'with_technician' +
 * holder_technician_id. Tidak ada saldo terpisah yang bisa selisih.
 * - Bekal dari gudang / kembali ke gudang: techStockHoldingService.
 * - Serah terima: pengirim mengajukan (jumlah dicadangkan selama pending
 *   agar tidak dijanjikan dua kali), penerima wajib menerima/menolak di
 *   aplikasinya. Pemegang hanya berpindah saat diterima, satu transaksi
 *   bersama catatan inventory_logs. Tolak/batal = pemegang tidak berubah.
 * - Keputusan hanya sekali; clientTransferId idempotent untuk retry offline.
 */

class TechStockTransferError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}
function fail(code, msg) { throw new TechStockTransferError(code, msg); }
function asInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}
// Audit43 #9: status transfer legacy dinormalkan.
const normStatus43 = (v) => String(v || '').trim().toLowerCase()
  .replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
const normStatusSql43 = (col) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'__','_'),'__','_')`;
function cleanText(v, max) { return String(v || '').trim().slice(0, max); }
function tableExists(db, name) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
function addColumnIfMissing(db, table, column, definition) {
  if (!tableExists(db, table)) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function ensureTechStockTransferSchema(db) {
  addColumnIfMissing(db, 'inventory_stock', 'holder_technician_id', 'INTEGER');
  // Audit 20: keputusan idempoten per clientOpId+akun (crash sesudah
  // efek, sync ulang tidak 409 blocked).
  addColumnIfMissing(db, 'tech_stock_transfers', 'decision_client_op_id', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'tech_stock_transfers', 'decided_by_technician_id', 'INTEGER');
  addColumnIfMissing(db, 'tech_stock_transfers', 'decided_by_admin', 'INTEGER DEFAULT 0');
  addColumnIfMissing(db, 'inventory_logs', 'technician_id', 'INTEGER');
  addColumnIfMissing(db, 'inventory_logs', 'client_ref', "TEXT DEFAULT ''");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tech_stock_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
      to_technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending', -- pending|accepted|rejected|cancelled
      note TEXT DEFAULT '',
      client_transfer_id TEXT,
      decision_note TEXT DEFAULT '',
      decided_at DATETIME,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(from_technician_id, client_transfer_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tech_stock_transfers_from
      ON tech_stock_transfers(from_technician_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_tech_stock_transfers_to
      ON tech_stock_transfers(to_technician_id, status, created_at);
    CREATE TABLE IF NOT EXISTS tech_stock_transfer_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id INTEGER NOT NULL REFERENCES tech_stock_transfers(id) ON DELETE CASCADE,
      item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
      stock_id INTEGER REFERENCES inventory_stock(id) ON DELETE SET NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit TEXT DEFAULT 'pcs',
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_tech_stock_transfer_items_transfer
      ON tech_stock_transfer_items(transfer_id);
  `);
}

function technicianRow(db, id) {
  const row = db.prepare('SELECT id, name, is_active FROM technicians WHERE id = ?').get(id);
  if (!row) fail(404, 'Teknisi tidak ditemukan.');
  if (row.is_active === 0) fail(409, `Teknisi ${row.name} tidak aktif.`);
  return row;
}
function itemRow(db, id) {
  const row = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id);
  if (!row) fail(404, 'Barang inventory tidak ditemukan.');
  return row;
}
function holdingOf(db, technicianId, itemId) {
  return Number(db.prepare(`
    SELECT COALESCE(SUM(quantity),0) AS s FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' AND holder_technician_id = ?
  `).get(itemId, technicianId)?.s || 0);
}
function nonSerialHoldingOf(db, technicianId, itemId) {
  // Audit40 #1: bawaan campuran serial+non-serial. Transfer
  // tanpa stockId hanya boleh mengambil unit non-serial;
  // unit serial wajib dipilih stockId-nya agar serial yang
  // berpindah benar, bukan dihitung lalu diam-diam tertinggal.
  return Number(db.prepare(`
    SELECT COALESCE(SUM(quantity),0) AS s FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician'
      AND holder_technician_id = ?
      AND (serial_number IS NULL OR TRIM(serial_number) = '')
  `).get(itemId, technicianId)?.s || 0);
}
function reservedOf(db, technicianId, itemId, exceptTransferId = null, nonSerialOnly = false) {
  if (!tableExists(db, 'tech_stock_transfers')) return 0;
  return Number(db.prepare(`
    SELECT COALESCE(SUM(ti.quantity),0) AS s
    FROM tech_stock_transfers t
    JOIN tech_stock_transfer_items ti ON ti.transfer_id = t.id
    WHERE t.from_technician_id = ? AND ti.item_id = ? AND ${normStatusSql43('t.status')} = 'pending'
      AND (? IS NULL OR t.id != ?)
      AND (? = 0 OR ti.stock_id IS NULL)
  `).get(technicianId, itemId, exceptTransferId, exceptTransferId,
    nonSerialOnly ? 1 : 0)?.s || 0);
}
function reservedStockOf(db, technicianId, stockId, exceptTransferId = null) {
  if (!stockId || !tableExists(db, 'tech_stock_transfers')) return 0;
  return Number(db.prepare(`
    SELECT COALESCE(SUM(ti.quantity),0) AS s
    FROM tech_stock_transfers t
    JOIN tech_stock_transfer_items ti ON ti.transfer_id = t.id
    WHERE t.from_technician_id = ? AND ti.stock_id = ? AND ${normStatusSql43('t.status')} = 'pending'
      AND (? IS NULL OR t.id != ?)
  `).get(technicianId, stockId, exceptTransferId, exceptTransferId)?.s || 0);
}
function warehouseAvailable(db, itemId) {
  return Number(db.prepare(
    "SELECT COALESCE(SUM(quantity),0) AS s FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'"
  ).get(itemId)?.s || 0);
}
function logMovement(db, o) {
  if (!tableExists(db, 'inventory_logs')) return;
  db.prepare(`
    INSERT INTO inventory_logs
      (item_id, stock_id, type, quantity, remaining_stock, actor, recipient,
       reference_no, note, technician_id, client_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(o.itemId, o.stockId || null, o.type, o.quantity,
    warehouseAvailable(db, o.itemId), o.actor, o.recipient, o.reference,
    o.note, o.technicianId || null, o.clientRef || '');
}

/**
 * Pindahkan qty non-serial dari baris sumber (status+holder tertentu) ke
 * tujuan (status+holder). Batch dipecah seperlunya; total tidak berubah.
 */
function moveNonSerial(db, { itemId, qty, fromStatus, fromHolder, toStatus, toHolder, toLocation }) {
  const batches = db.prepare(`
    SELECT * FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = ?
      AND ((? IS NULL AND holder_technician_id IS NULL) OR holder_technician_id = ?)
      AND (serial_number IS NULL OR TRIM(serial_number) = '')
      AND quantity > 0
    ORDER BY created_at ASC, id ASC
  `).all(itemId, fromStatus, fromHolder, fromHolder);
  const free = batches.reduce((s, b) => s + Number(b.quantity || 0), 0);
  if (free < qty) return free;
  let need = qty;
  for (const batch of batches) {
    if (need <= 0) break;
    const take = Math.min(Number(batch.quantity || 0), need);
    if (take === Number(batch.quantity)) {
      db.prepare(`
        UPDATE inventory_stock
        SET status = ?, holder_technician_id = ?, location = ?, updated_at = (NOW_LOCAL())
        WHERE id = ?
      `).run(toStatus, toHolder, toLocation, batch.id);
    } else {
      db.prepare('UPDATE inventory_stock SET quantity = quantity - ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
        .run(take, batch.id);
      db.prepare(`
        INSERT INTO inventory_stock
          (item_id, serial_number, quantity, condition, location, status,
           holder_technician_id, price, supplier, note)
        VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(itemId, take, batch.condition || 'new', toLocation, toStatus,
        toHolder, batch.price || 0, batch.supplier || '', batch.note || '');
    }
    need -= take;
  }
  return free;
}
function parseItems(input = {}) {
  let items = input.items || input.materials || null;
  if (!items && (input.itemId || input.item_id || input.stockId || input.stock_id)) items = [input];
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch (_) { fail(400, 'items serah terima harus array JSON.'); }
  }
  if (!Array.isArray(items) || !items.length) fail(400, 'Serah terima wajib minimal satu barang dan jumlahnya.');
  if (items.length > 50) fail(400, 'Maksimal 50 barang per serah terima.');
  const merged = new Map();
  for (const raw of items) {
    const itemId = asInt(raw.itemId ?? raw.item_id);
    const stockId = asInt(raw.stockId ?? raw.stock_id);
    const qty = asInt(raw.quantity ?? raw.qty ?? (stockId ? 1 : null));
    if (!itemId && !stockId) fail(400, 'Setiap barang serah terima wajib itemId/stockId.');
    if (!qty || qty < 1 || qty > 100000) fail(400, 'Jumlah barang serah terima tidak valid.');
    const key = stockId ? `s:${stockId}` : `i:${itemId}`;
    const prev = merged.get(key) || { itemId, stockId, quantity: 0 };
    prev.quantity += qty;
    merged.set(key, prev);
  }
  return [...merged.values()];
}
function transferItems(db, transferId) {
  return db.prepare(`
    SELECT ti.*, i.name AS item_name, i.brand AS item_brand, i.model AS item_model,
           s.serial_number
    FROM tech_stock_transfer_items ti
    LEFT JOIN inventory_items i ON i.id = ti.item_id
    LEFT JOIN inventory_stock s ON s.id = ti.stock_id
    WHERE ti.transfer_id = ? ORDER BY ti.id ASC
  `).all(transferId);
}
function getTransfer(db, id) {
  ensureTechStockTransferSchema(db);
  const row = db.prepare(`
    SELECT t.*, f.name AS from_technician_name, tt.name AS to_technician_name
    FROM tech_stock_transfers t
    LEFT JOIN technicians f ON f.id = t.from_technician_id
    LEFT JOIN technicians tt ON tt.id = t.to_technician_id
    WHERE t.id = ?
  `).get(asInt(id));
  if (!row) return null;
  return { ...row, items: transferItems(db, row.id), duplicate: false };
}
function listBalances(db, technicianId = null) {
  ensureTechStockTransferSchema(db);
  const rows = db.prepare(`
    SELECT s.holder_technician_id AS technician_id, t.name AS technician_name,
           s.item_id, i.name AS item_name, i.brand AS item_brand,
           i.model AS item_model, i.unit, SUM(s.quantity) AS quantity,
           MAX(s.updated_at) AS updated_at
    FROM inventory_stock s
    JOIN technicians t ON t.id = s.holder_technician_id
    JOIN inventory_items i ON i.id = s.item_id
    WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician' AND s.quantity > 0
      AND (? IS NULL OR s.holder_technician_id = ?)
    GROUP BY s.holder_technician_id, s.item_id
    ORDER BY t.name ASC, i.name ASC
  `).all(technicianId, technicianId);
  return rows.map(r => {
    const reserved = reservedOf(db, r.technician_id, r.item_id);
    return { ...r, reserved_quantity: reserved,
      free_quantity: Math.max(0, Number(r.quantity) - reserved) };
  });
}
function listTransfers(db, options = {}) {
  ensureTechStockTransferSchema(db);
  const technicianId = asInt(options.technicianId ?? options.technician_id);
  const status = normStatus43(cleanText(options.status, 30));
  const limit = Math.min(500, Math.max(1, asInt(options.limit) || 100));
  const where = ['1=1']; const params = [];
  if (technicianId) {
    where.push('(t.from_technician_id = ? OR t.to_technician_id = ?)');
    params.push(technicianId, technicianId);
  }
  if (['pending', 'accepted', 'rejected', 'cancelled'].includes(status)) {
    where.push(`${normStatusSql43('t.status')} = ?`); params.push(status);
  }
  const rows = db.prepare(`
    SELECT t.*, f.name AS from_technician_name, tt.name AS to_technician_name
    FROM tech_stock_transfers t
    LEFT JOIN technicians f ON f.id = t.from_technician_id
    LEFT JOIN technicians tt ON tt.id = t.to_technician_id
    WHERE ${where.join(' AND ')}
    ORDER BY CASE ${normStatusSql43('t.status')} WHEN 'pending' THEN 0 ELSE 1 END, t.created_at DESC, t.id DESC
    LIMIT ?
  `).all(...params, limit);
  return rows.map(r => ({ ...r, items: transferItems(db, r.id) }));
}

function createTransfer(db, input = {}) {
  ensureTechStockTransferSchema(db);
  const fromId = asInt(input.fromTechnicianId ?? input.from_technician_id ?? input.technicianId);
  const toId = asInt(input.toTechnicianId ?? input.to_technician_id);
  if (!fromId) fail(400, 'Pengirim serah terima wajib ada.');
  if (!toId) fail(400, 'Penerima serah terima wajib dipilih.');
  if (fromId === toId) fail(400, 'Serah terima ke diri sendiri tidak perlu dicatat.');
  const items = parseItems(input);
  const note = cleanText(input.note, 1000);
  const clientTransferId = cleanText(input.clientTransferId ?? input.client_transfer_id, 200) || null;
  return db.transaction(() => {
    if (clientTransferId) {
      const existing = db.prepare(
        'SELECT * FROM tech_stock_transfers WHERE from_technician_id = ? AND client_transfer_id = ?'
      ).get(fromId, clientTransferId);
      if (existing) {
        // Audit 32 #8: ID sama isi beda (penerima/catatan/
        // barang/jumlah) = 409, bukan duplikat sukses.
        const storedItems = transferItems(db, existing.id)
          .map((i) => ({ itemId: Number(i.item_id) || null,
            stockId: Number(i.stock_id) || null,
            quantity: Number(i.quantity) }))
          .sort((a, b) => String(a.stockId || a.itemId)
            .localeCompare(String(b.stockId || b.itemId)));
        const incomingItems = items
          .map((i) => ({ itemId: i.itemId || null,
            stockId: i.stockId || null, quantity: i.quantity }))
          .sort((a, b) => String(a.stockId || a.itemId)
            .localeCompare(String(b.stockId || b.itemId)));
        // Barang kiriman yang hanya menyebut stockId tersimpan
        // dengan itemId terisi dari stok; samakan sebelum banding.
        for (const inc of incomingItems) {
          if (!inc.itemId && inc.stockId) {
            const hit = storedItems.find((x) => x.stockId === inc.stockId);
            if (hit) inc.itemId = hit.itemId;
          }
        }
        const { payloadFingerprint } = require('../utils/techAudit32Guard');
        if (payloadFingerprint({ toId: Number(existing.to_technician_id),
              note: existing.note || '', items: storedItems }) !==
            payloadFingerprint({ toId, note, items: incomingItems })) {
          fail(409, 'clientTransferId sudah dipakai untuk serah terima dengan isi berbeda. Muat ulang data lalu kirim dengan ID baru bila ini serah terima lain.');
        }
        return { ...getTransfer(db, existing.id), duplicate: true };
      }
    }
    const from = technicianRow(db, fromId);
    technicianRow(db, toId);
    const resolved = items.map(({ itemId, stockId, quantity }) => {
      let stock = null;
      if (stockId) {
        stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockId);
        if (!stock) fail(404, 'Unit stok serah terima tidak ditemukan.');
        if (String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') !== 'with_technician' || Number(stock.holder_technician_id || 0) !== fromId) {
          fail(409, 'Unit stok itu tidak sedang dibawa pengirim.');
        }
        if (stock.serial_number && quantity !== 1) fail(400, 'Barang berserial diserahkan 1 unit per serial.');
        if (quantity > Number(stock.quantity)) fail(409, `Batch bawaan ini hanya ${stock.quantity}.`);
        itemId = stock.item_id;
      }
      const item = itemRow(db, itemId);
      if (stock) {
        const stockFree = Number(stock.quantity) - reservedStockOf(db, fromId, stock.id);
        if (stockFree < quantity) {
          fail(409, `Unit/batch ${item.name} ini bebas hanya ${Math.max(0, stockFree)} (${reservedStockOf(db, fromId, stock.id)} dicadangkan serah terima pending).`);
        }
      }
      return { itemId, stockId: stock ? stock.id : null, quantity, unit: item.unit || 'pcs', itemName: item.name };
    });
    // Agregat per barang + per stock: beberapa baris barang sama tidak
    // boleh masing-masing lolos padahal totalnya melebihi bawaan bebas.
    const byItem = new Map(); const byStock = new Map();
    for (const r of resolved) {
      byItem.set(r.itemId, (byItem.get(r.itemId) || 0) + r.quantity);
      if (r.stockId) byStock.set(r.stockId, (byStock.get(r.stockId) || 0) + r.quantity);
    }
    for (const r of resolved) {
      // Tanpa stockId, yang bisa berpindah hanya non-serial;
      // cadangan pending barang yang sama mengurangi bebasnya.
      // Baris stockId serial dinilai per unit di bawah, tetapi
      // total barang tetap tidak boleh melebihi bawaan bebas.
      const free = holdingOf(db, fromId, r.itemId) - reservedOf(db, fromId, r.itemId);
      if (free < byItem.get(r.itemId)) {
        fail(409, `Bawaan bebas ${from.name} untuk ${r.itemName} hanya ${Math.max(0, free)} ${r.unit}, total diminta serah ${byItem.get(r.itemId)}. Minta bekal admin dulu atau kurangi jumlah.`);
      }
      const nonSerialQty = resolved
        .filter((x) => x.itemId === r.itemId && !x.stockId)
        .reduce((sum, x) => sum + x.quantity, 0);
      if (nonSerialQty > 0) {
        const nonSerialFree = nonSerialHoldingOf(db, fromId, r.itemId) -
          reservedOf(db, fromId, r.itemId, null, true);
        if (nonSerialFree < nonSerialQty) {
          fail(409, `Bawaan ${r.itemName} ${from.name} campuran: unit tanpa serial bebas hanya ${Math.max(0, nonSerialFree)} ${r.unit}, diminta ${nonSerialQty} tanpa memilih unit. Unit berserial wajib dipilih stockId/serialnya satu per satu; serah terima tidak dibuat.`);
        }
      }
      if (r.stockId) {
        const stock = db.prepare('SELECT quantity FROM inventory_stock WHERE id = ?').get(r.stockId);
        const stockFree = Number(stock?.quantity || 0) - reservedStockOf(db, fromId, r.stockId);
        if (stockFree < byStock.get(r.stockId)) {
          fail(409, `Unit/batch ${r.itemName} ini bebas hanya ${Math.max(0, stockFree)}, total diminta ${byStock.get(r.stockId)}.`);
        }
      }
    }
    const info = db.prepare(`
      INSERT INTO tech_stock_transfers
        (from_technician_id, to_technician_id, status, note, client_transfer_id)
      VALUES (?, ?, 'pending', ?, ?)
    `).run(fromId, toId, note, clientTransferId);
    const transferId = Number(info.lastInsertRowid);
    const insert = db.prepare(
      'INSERT INTO tech_stock_transfer_items (transfer_id, item_id, stock_id, quantity, unit) VALUES (?, ?, ?, ?, ?)'
    );
    resolved.forEach(r => insert.run(transferId, r.itemId, r.stockId, r.quantity, r.unit));
    return getTransfer(db, transferId);
  })();
}

/** Hanya penerima menerima/menolak; pengirim/admin membatalkan. Sekali saja. */
function decideTransfer(db, transferId, input = {}) {
  ensureTechStockTransferSchema(db);
  const id = asInt(transferId);
  const decision = normStatus43(cleanText(input.decision || input.status, 30));
  const map = { accept: 'accepted', accepted: 'accepted', terima: 'accepted',
    reject: 'rejected', rejected: 'rejected', tolak: 'rejected',
    cancel: 'cancelled', cancelled: 'cancelled', canceled: 'cancelled', batal: 'cancelled' };
  const finalStatus = map[decision];
  if (!finalStatus) fail(400, 'Keputusan serah terima harus accepted, rejected, atau cancelled.');
  const actorTechId = asInt(input.actorTechnicianId ?? input.technicianId);
  const isAdmin = input.isAdmin === true;
  const decisionNote = cleanText(input.note ?? input.decisionNote, 1000);
  const clientOpId = cleanText(input.clientOpId ?? input.client_op_id, 200);
  if (finalStatus === 'rejected' && decisionNote.length < 3) {
    fail(400, 'Alasan penolakan serah terima wajib diisi agar pengirim tahu koreksinya.');
  }
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM tech_stock_transfers WHERE id = ?').get(id);
    if (!row) fail(404, 'Serah terima stok tidak ditemukan.');
    // Wewenang dicek juga untuk hasil duplikat: akun lain tidak
    // bisa mengklaim keputusan orang lain sebagai suksesnya.
    if (finalStatus === 'cancelled') {
      if (!isAdmin && actorTechId !== Number(row.from_technician_id)) {
        fail(403, 'Hanya pengirim atau admin yang bisa membatalkan serah terima.');
      }
    } else if (actorTechId !== Number(row.to_technician_id)) {
      fail(403, 'Hanya teknisi penerima yang bisa menerima/menolak serah terima ini.');
    }
    if (normStatus43(row.status) !== 'pending') {
      // Idempoten audit 20: keputusan SAMA + clientOpId SAMA +
      // akun pemutus SAMA = hasil lama dikembalikan (crash sesudah
      // efek/sync ulang), stok tidak dipindah dua kali. Keputusan
      // beda/clientOpId beda/akun beda tetap 409.
      const sameActor = isAdmin
        ? Number(row.decided_by_admin || 0) === 1
        : actorTechId !== null &&
          Number(row.decided_by_technician_id || 0) === actorTechId;
      if (normStatus43(row.status) === finalStatus && clientOpId &&
          String(row.decision_client_op_id || '') === clientOpId &&
          sameActor &&
          String(row.decision_note || '') === decisionNote) {
        return { ...getTransfer(db, id), duplicate: true };
      }
      fail(409, `Serah terima sudah ${row.status} dan tidak bisa diproses ulang.`);
    }
    const items = transferItems(db, id);
    if (finalStatus === 'accepted') {
      const from = technicianRow(db, row.from_technician_id);
      const to = technicianRow(db, row.to_technician_id);
      const needByItem = new Map(); const needByStock = new Map();
      for (const item of items) {
        needByItem.set(item.item_id, (needByItem.get(item.item_id) || 0) + Number(item.quantity));
        if (item.stock_id) needByStock.set(item.stock_id, (needByStock.get(item.stock_id) || 0) + Number(item.quantity));
      }
      for (const item of items) {
        const free = holdingOf(db, row.from_technician_id, item.item_id) -
          reservedOf(db, row.from_technician_id, item.item_id, id);
        if (free < needByItem.get(item.item_id)) {
          fail(409, `Bawaan bebas ${from.name} untuk ${item.item_name || 'barang'} tinggal ${Math.max(0, free)}; serah terima tidak bisa diterima.`);
        }
        if (!item.stock_id) {
          const needNonSerial = items
            .filter((x) => x.item_id === item.item_id && !x.stock_id)
            .reduce((sum, x) => sum + Number(x.quantity), 0);
          const nonSerialFree = nonSerialHoldingOf(
            db, row.from_technician_id, item.item_id) -
            reservedOf(db, row.from_technician_id, item.item_id, id, true);
          if (nonSerialFree < needNonSerial) {
            fail(409, `Unit tanpa serial ${item.item_name || 'barang'} bebas tinggal ${Math.max(0, nonSerialFree)}, diminta ${needNonSerial}; unit berserial tidak ikut berpindah tanpa dipilih. Serah terima tetap pending, tidak diterima sebagian.`);
          }
        }
        if (item.stock_id) {
          const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(item.stock_id);
          const stockFree = Number(stock?.quantity || 0) -
            reservedStockOf(db, row.from_technician_id, item.stock_id, id);
          if (!stock || String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') !== 'with_technician' ||
              Number(stock.holder_technician_id || 0) !== Number(row.from_technician_id) ||
              stockFree < needByStock.get(item.stock_id)) {
            fail(409, `Unit ${item.item_name || 'barang'} sudah tidak dibawa bebas oleh ${from.name}; serah terima tidak bisa diterima.`);
          }
        }
      }
      for (const item of items) {
        if (item.stock_id) {
          const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(item.stock_id);
          if (stock.serial_number && String(stock.serial_number).trim() &&
              Number(stock.quantity) !== 1) {
            // Baris serial lama berqty >1: memecah 1 unit akan
            // menduplikasi/menghilangkan serial. Gagal jujur.
            fail(409, `Baris stok berserial ${item.item_name || 'barang'} jumlahnya ${stock.quantity}, tidak wajar untuk satu serial. Perbaiki data stok dulu; serah terima tetap pending.`);
          }
          if (Number(item.quantity) === Number(stock.quantity)) {
            db.prepare(`
              UPDATE inventory_stock SET holder_technician_id = ?, location = ?,
                updated_at = (NOW_LOCAL()) WHERE id = ?
            `).run(row.to_technician_id, `Teknisi: ${to.name}`, stock.id);
          } else {
            db.prepare('UPDATE inventory_stock SET quantity = quantity - ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
              .run(Number(item.quantity), stock.id);
            db.prepare(`
              INSERT INTO inventory_stock (item_id, serial_number, quantity, condition, location, status, holder_technician_id, price, supplier, note)
              VALUES (?, NULL, ?, ?, ?, 'with_technician', ?, ?, ?, ?)
            `).run(item.item_id, Number(item.quantity), stock.condition || 'new',
              `Teknisi: ${to.name}`, row.to_technician_id, stock.price || 0,
              stock.supplier || '', stock.note || '');
          }
        } else {
          const movedFrom = moveNonSerial(db, { itemId: item.item_id, qty: Number(item.quantity),
            fromStatus: 'with_technician', fromHolder: row.from_technician_id,
            toStatus: 'with_technician', toHolder: row.to_technician_id,
            toLocation: `Teknisi: ${to.name}` });
          if (movedFrom < Number(item.quantity)) {
            fail(409, `Unit tanpa serial ${item.item_name || 'barang'} tidak cukup saat diterima; serah terima tetap pending, tidak ada barang yang diakui berpindah.`);
          }
        }
        logMovement(db, { itemId: item.item_id, stockId: item.stock_id,
          type: 'tech_transfer', quantity: 0, actor: from.name,
          recipient: `Teknisi: ${to.name}`, reference: `SERAH-TERIMA-${id}`,
          note: `Serah terima stok ${from.name} -> ${to.name}: ${item.item_name || 'Barang'} x${item.quantity} ${item.unit || 'pcs'}${item.serial_number ? ' SN ' + item.serial_number : ''}${row.note ? ' — ' + row.note : ''}`,
          technicianId: row.to_technician_id,
          clientRef: `tech-stock-transfer:${id}:${item.id}` });
      }
    }
    db.prepare(`
      UPDATE tech_stock_transfers
      SET status = ?, decision_note = ?, decided_at = (NOW_LOCAL()), updated_at = (NOW_LOCAL()),
          decision_client_op_id = ?, decided_by_technician_id = ?,
          decided_by_admin = ?
      WHERE id = ? AND ${normStatusSql43('status')} = 'pending'
    `).run(finalStatus, decisionNote, clientOpId,
      isAdmin ? null : actorTechId, isAdmin ? 1 : 0, id);
    return getTransfer(db, id);
  })();
}

function pendingIncomingCount(db, technicianId) {
  ensureTechStockTransferSchema(db);
  return Number(db.prepare(
    `SELECT COUNT(*) AS c FROM tech_stock_transfers WHERE to_technician_id = ? AND ${normStatusSql43('status')} = 'pending'`
  ).get(technicianId)?.c || 0);
}

let defaultDb = null;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../config/database');
  return defaultDb;
}
module.exports = {
  TechStockTransferError,
  ensureTechStockTransferSchema,
  parseItems,
  createTransfer: input => createTransfer(getDefaultDb(), input),
  decideTransfer: (id, input) => decideTransfer(getDefaultDb(), id, input),
  listBalances: technicianId => listBalances(getDefaultDb(), technicianId),
  reservedOf: (technicianId, itemId, exceptId) => reservedOf(getDefaultDb(), technicianId, itemId, exceptId),
  reservedStockOf: (technicianId, stockId, exceptId) => reservedStockOf(getDefaultDb(), technicianId, stockId, exceptId),
  listTransfers: options => listTransfers(getDefaultDb(), options),
  getTransfer: id => getTransfer(getDefaultDb(), id),
  pendingIncomingCount: technicianId => pendingIncomingCount(getDefaultDb(), technicianId),
  _withDb: db => ({
    ensureSchema: () => ensureTechStockTransferSchema(db),
    create: input => createTransfer(db, input),
    decide: (id, input) => decideTransfer(db, id, input),
    balances: technicianId => listBalances(db, technicianId),
    list: options => listTransfers(db, options),
    get: id => getTransfer(db, id),
    pendingIncoming: technicianId => pendingIncomingCount(db, technicianId)
  })
};
