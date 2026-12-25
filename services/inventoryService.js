/**
 * Service: Manajemen Inventaris / Gudang (Warehouse)
 * Sistem Pelacakan Stok, Pemasukan, Pengeluaran & Sisa Stok Terintegrasi
 */
const db = require('../config/database');
const { logger } = require('../config/logger');
const techHoldings = require('./techStockHoldingService');

// ─── DEFAULT CATEGORIES SEEDER ───────────────────────────────────────────
function seedDefaultCategories() {
  try {
    const count = db.prepare('SELECT count(*) as c FROM inventory_categories').get().c;
    if (count === 0) {
      const defaults = [
        ['Router & ONT', 'Modem ONT GPON/EPON, Router WiFi, Access Point, Wireless Bridge'],
        ['Kabel & Drop Core', 'Kabel Fiber Optic Drop Core 1-2 Core, Kabel LAN UTP Cat5e/Cat6'],
        ['Aksesoris Fiber Optic', 'Patchcord, Pigtail, Adapter SC, ODP, OTB, Roset FO, Joint Closure, Protection Sleeve'],
        ['Aksesoris LAN & Jaringan', 'Konektor RJ45, Switch Hub, Barrel LAN, Faceplate, Modular Jack'],
        ['Aksesoris Tiang & Outdoor', 'Klem Buaya, Span Wartel, Hook S, Stainless Band, Bracket Tiang'],
        ['Power & Adaptor', 'Adaptor 12V 1A/2A, POE Injector, UPS Mini DC, Kabel Power']
      ];
      const insert = db.prepare('INSERT OR IGNORE INTO inventory_categories (name, description) VALUES (?, ?)');
      defaults.forEach(([name, desc]) => insert.run(name, desc));
    }
  } catch (e) {
    logger.error('Failed to seed default inventory categories: ' + e.message);
  }
}


const STOCK_CONDITIONS = ['new', 'used', 'good', 'broken', 'damaged', 'refurbished'];
// Audit42 #8: penolakan validasi/duplikat adalah TERMINAL
// (400/409 pasti, antrean/klien jangan retry membabi buta),
// bukan crash 500 karena data null/tipe salah.
function inventoryFail(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.terminal = true;
  throw e;
}
function itemDataObject(data, label = 'Data barang') {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    inventoryFail(400, label + ' tidak valid. Isi formulir barang lalu simpan lagi.');
  }
  return data;
}
function itemTextField(value, label, { required = false, fallback = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) inventoryFail(400, label + ' wajib diisi');
    return fallback;
  }
  if (typeof value !== 'string') {
    inventoryFail(400, label + ' tidak valid. Isi dengan teks biasa.');
  }
  const text = value.trim();
  if (required && !text) inventoryFail(400, label + ' wajib diisi');
  return text || fallback;
}
const normalizeItemKeyPart = (v) => String(v || '').trim()
  .toLowerCase().replace(/\s+/g, ' ');
function assertItemNotDuplicate(name, brand, model, exceptId) {
  const key = [name, brand, model].map(normalizeItemKeyPart).join('\u0001');
  const rows = db.prepare(
    'SELECT id, name, brand, model FROM inventory_items').all();
  const dup = rows.find((r) => Number(r.id) !== Number(exceptId || 0) &&
    [r.name, r.brand, r.model].map(normalizeItemKeyPart).join('\u0001') === key);
  if (dup) {
    inventoryFail(409,
      'Barang "' + name + '"' +
      (brand ? ' merek ' + brand : '') +
      (model ? ' model ' + model : '') +
      ' sudah ada di gudang. Pakai barang yang sudah ada, jangan dobel.');
  }
}
function validQty(raw, label = 'Jumlah') {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) inventoryFail(400, label + ' wajib angka bulat lebih dari 0. Isian tidak diubah diam-diam.');
  return n;
}
function validCondition(raw, fallback = 'new') {
  const c = String(raw || fallback).trim().toLowerCase();
  if (!STOCK_CONDITIONS.includes(c)) inventoryFail(400, 'Kondisi barang tidak dikenal: ' + c);
  return c;
}
function validPrice(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) inventoryFail(400, 'Harga wajib angka Rp0 atau lebih.');
  return n;
}
function assertCategoryExists(categoryId) {
  if (categoryId === undefined || categoryId === null || String(categoryId).trim() === '') return null;
  const id = Number(categoryId);
  if (!Number.isInteger(id) || id <= 0 || !db.prepare('SELECT id FROM inventory_categories WHERE id = ?').get(id)) {
    inventoryFail(400, 'Kategori barang tidak ditemukan. Muat ulang daftar kategori.');
  }
  return id;
}
function assertCategoryNameFree(name, exceptId) {
  const row = db.prepare('SELECT id FROM inventory_categories WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))').get(name);
  if (row && Number(row.id) !== Number(exceptId || 0)) {
    inventoryFail(409, 'Kategori "' + name + '" sudah ada. Pakai kategori yang sudah ada, jangan dobel.');
  }
}

// ─── CATEGORIES ───────────────────────────────────────────────────────────
function getAllCategories() {
  seedDefaultCategories();
  return db.prepare(`
    SELECT c.*, 
           (SELECT count(*) FROM inventory_items i WHERE i.category_id = c.id) as item_count
    FROM inventory_categories c 
    ORDER BY c.name ASC
  `).all();
}

function createCategory(data) {
  itemDataObject(data, 'Data kategori');
  const name = itemTextField(data.name, 'Nama kategori', { required: true });
  const description = itemTextField(data.description, 'Keterangan kategori');
  assertCategoryNameFree(name, null);
  return db.prepare('INSERT INTO inventory_categories (name, description) VALUES (?, ?)').run(name, description);
}

function updateCategory(id, data) {
  itemDataObject(data, 'Data kategori');
  const name = itemTextField(data.name, 'Nama kategori', { required: true });
  const description = itemTextField(data.description, 'Keterangan kategori');
  assertCategoryNameFree(name, id);
  const res = db.prepare('UPDATE inventory_categories SET name = ?, description = ? WHERE id = ?').run(name, description, id);
  if (!res.changes) throw new Error('Kategori tidak ditemukan. Muat ulang daftar kategori.');
  return res;
}

function deleteCategory(id) {
  const itemsCount = db.prepare('SELECT count(*) as c FROM inventory_items WHERE category_id = ?').get(id)?.c || 0;
  if (itemsCount > 0) {
    throw new Error(`Tidak dapat menghapus kategori karena masih memiliki ${itemsCount} jenis barang terkait.`);
  }
  const res = db.prepare('DELETE FROM inventory_categories WHERE id = ?').run(id);
  if (!res.changes) throw new Error('Kategori tidak ditemukan. Muat ulang daftar kategori.');
  return res;
}

// ─── HELPER STOCK COUNT ───────────────────────────────────────────────────
function getItemAvailableStock(itemId) {
  const res = db.prepare(`
    SELECT COALESCE(SUM(quantity), 0) as total
    FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'
  `).get(itemId);
  return Number(res?.total || 0);
}

function getItemAssignedStock(itemId) {
  const res = db.prepare(`
    SELECT COALESCE(SUM(quantity), 0) as total
    FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'assigned'
  `).get(itemId);
  return Number(res?.total || 0);
}

function getItemBrokenStock(itemId) {
  const res = db.prepare(`
    SELECT COALESCE(SUM(quantity), 0) as total
    FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'broken'
  `).get(itemId);
  return Number(res?.total || 0);
}

// ─── ITEMS ───────────────────────────────────────────────────────────────
function getAllItems(search = '', categoryId = null) {
  seedDefaultCategories();
  techHoldings.ensureTechStockHoldingSchema(db);
  let query = `
    SELECT i.*, c.name as category_name, 
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available'), 0) as stock_available,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'assigned'), 0) as stock_assigned,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician'), 0) as stock_with_technician,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'broken'), 0) as stock_broken
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    WHERE 1=1
  `;
  const params = [];
  if (categoryId) {
    query += ' AND i.category_id = ?';
    params.push(categoryId);
  }
  if (search) {
    query += ' AND (i.name LIKE ? OR i.brand LIKE ? OR i.model LIKE ? OR c.name LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s);
  }
  query += ' ORDER BY i.name ASC';
  return db.prepare(query).all(...params);
}

function getItemById(id) {
  return db.prepare(`
    SELECT i.*, c.name as category_name,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available'), 0) as stock_available,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'assigned'), 0) as stock_assigned,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician'), 0) as stock_with_technician,
           COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'broken'), 0) as stock_broken
    FROM inventory_items i
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    WHERE i.id = ?
  `).get(id);
}

function getItemDetail(id) {
  const item = getItemById(id);
  if (!item) return null;

  techHoldings.ensureTechStockHoldingSchema(db);
  const stockList = db.prepare(`
    SELECT s.*, cust.name as customer_name, cust.pppoe_username as pppoe_user,
           tech.name as holder_name
    FROM inventory_stock s
    LEFT JOIN customers cust ON s.assigned_to_customer_id = cust.id
    LEFT JOIN technicians tech ON tech.id = s.holder_technician_id
    WHERE s.item_id = ?
    ORDER BY CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available' THEN 1
                  WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician' THEN 2
                  WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'assigned' THEN 3 ELSE 4 END, s.created_at DESC
  `).all(id);

  const logs = db.prepare(`
    SELECT l.*, s.serial_number
    FROM inventory_logs l
    LEFT JOIN inventory_stock s ON l.stock_id = s.id
    WHERE l.item_id = ?
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT 100
  `).all(id);

  return { item, stockList, logs };
}

function validMinStock(raw, fallback = 5) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) inventoryFail(400, 'Stok minimum wajib angka bulat 0 atau lebih.');
  return n;
}
function createItem(data) {
  itemDataObject(data);
  const name = itemTextField(data.name, 'Nama barang', { required: true });
  const brand = itemTextField(data.brand, 'Merek barang');
  const model = itemTextField(data.model, 'Model barang');
  const unit = itemTextField(data.unit, 'Satuan barang', { fallback: 'pcs' });
  const description = itemTextField(data.description, 'Keterangan barang');
  assertItemNotDuplicate(name, brand, model, null);
  return db.prepare(`
    INSERT INTO inventory_items (category_id, name, brand, model, unit, min_stock, description)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    assertCategoryExists(data.category_id),
    name, brand, model, unit,
    validMinStock(data.min_stock, 5),
    description
  );
}

function updateItem(id, data) {
  itemDataObject(data);
  const prev = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id);
  if (!prev) inventoryFail(404, 'Barang tidak ditemukan. Muat ulang daftar barang.');
  const finalName = data.name === undefined
    ? String(prev.name || '').trim()
    : itemTextField(data.name, 'Nama barang', { required: true });
  if (!finalName) inventoryFail(400, 'Nama barang wajib diisi');
  const finalBrand = data.brand === undefined
    ? String(prev.brand || '').trim()
    : itemTextField(data.brand, 'Merek barang');
  const finalModel = data.model === undefined
    ? String(prev.model || '').trim()
    : itemTextField(data.model, 'Model barang');
  const finalUnit = data.unit === undefined
    ? (String(prev.unit || '').trim() || 'pcs')
    : itemTextField(data.unit, 'Satuan barang', { fallback: 'pcs' });
  const finalDescription = data.description === undefined
    ? String(prev.description || '')
    : itemTextField(data.description, 'Keterangan barang');
  assertItemNotDuplicate(finalName, finalBrand, finalModel, id);
  const res = db.prepare(`
    UPDATE inventory_items
    SET category_id = ?, name = ?, brand = ?, model = ?, unit = ?, min_stock = ?, description = ?
    WHERE id = ?
  `).run(
    data.category_id === undefined ? prev.category_id : assertCategoryExists(data.category_id),
    finalName, finalBrand, finalModel, finalUnit,
    validMinStock(data.min_stock, prev.min_stock ?? 5),
    finalDescription,
    id
  );
  if (!res.changes) throw new Error('Barang tidak ditemukan. Muat ulang daftar barang.');
  return res;
}

function deleteItem(id) {
  const stockCount = db.prepare('SELECT count(*) as c FROM inventory_stock WHERE item_id = ?').get(id)?.c || 0;
  if (stockCount > 0) {
    throw new Error(`Tidak dapat menghapus barang karena masih ada ${stockCount} data stok terkait. Silakan sesuaikan atau kosongkan stok terlebih dahulu.`);
  }
  const res = db.prepare('DELETE FROM inventory_items WHERE id = ?').run(id);
  if (!res.changes) throw new Error('Barang tidak ditemukan. Muat ulang daftar barang.');
  return res;
}

// ─── SERIAL NUMBERS ───────────────────────────────────────────────────────
function getAvailableSerialNumbers(itemId) {
  return db.prepare(`
    SELECT id, serial_number, condition, location, note
    FROM inventory_stock
    WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available' AND serial_number IS NOT NULL AND TRIM(serial_number) != ''
    ORDER BY serial_number ASC
  `).all(itemId);
}

// ─── STOCK TRANSACTIONS ───────────────────────────────────────────────────

/**
 * 1. INPUT STOK MASUK (IN)
 * Menambah stok barang dan mencatat saldo sisa stok akhir secara presisi
 */
function addStock(data, actor = 'Admin') {
  const { item_id, serial_number, quantity, condition, location, price, supplier, reference_no, note } = data;
  if (!item_id) throw new Error('Pilih barang terlebih dahulu');
  
  const item = getItemById(item_id);
  if (!item) throw new Error('Data barang tidak ditemukan');

  const cleanSn = serial_number ? serial_number.trim() : '';
  const qty = cleanSn ? 1 : validQty(quantity, 'Jumlah stok masuk');
  const condIn = validCondition(condition, 'new');
  const priceIn = validPrice(price);

  const run = db.transaction(() => {
    let stockId = null;

    if (cleanSn) {
      // Cek duplikasi SN
      const existing = db.prepare('SELECT id, status FROM inventory_stock WHERE serial_number = ?').get(cleanSn);
      if (existing) {
        throw new Error(`Serial Number "${cleanSn}" sudah pernah terdaftar di sistem (Status: ${existing.status})!`);
      }

      const res = db.prepare(`
        INSERT INTO inventory_stock (item_id, serial_number, quantity, condition, location, status, price, supplier, note)
        VALUES (?, ?, 1, ?, ?, 'available', ?, ?, ?)
      `).run(item_id, cleanSn, condIn, location || 'Gudang Utama', priceIn, supplier || '', note || '');
      stockId = res.lastInsertRowid;
    } else {
      // Non-serial item
      const res = db.prepare(`
        INSERT INTO inventory_stock (item_id, serial_number, quantity, condition, location, status, price, supplier, note)
        VALUES (?, NULL, ?, ?, ?, 'available', ?, ?, ?)
      `).run(item_id, qty, condIn, location || 'Gudang Utama', priceIn, supplier || '', note || '');
      stockId = res.lastInsertRowid;
    }

    // Hitung sisa stok tersedia saat ini
    const remainingStock = getItemAvailableStock(item_id);

    // Catat log stok masuk lengkap dengan sisa stok
    const logNote = note || (cleanSn ? `Stok Masuk SN: ${cleanSn}` : `Stok Masuk (+${qty} ${item.unit})`);
    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, type, quantity, remaining_stock, actor, recipient, reference_no, note)
      VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?)
    `).run(
      item_id,
      stockId,
      qty,
      remainingStock,
      actor || 'Admin',
      supplier || 'Gudang Utama',
      reference_no || '',
      logNote
    );

    return { stockId, remainingStock };
  });

  return run();
}

/**
 * 2. PENGELUARAN BARANG (OUT / ISSUE)
 * Mengeluarkan barang untuk instalasi baru, perbaikan, pemakaian teknisi, atau rusak
 * Mengurangi stok secara otomatis dan mencatat sisa stok akhir
 */
function issueStock(data, actor = 'Admin') {
  const { item_id, stock_id, serial_number, quantity, type, customer_id, recipient, reference_no, note } = data;
  if (!item_id) throw new Error('Pilih barang terlebih dahulu');

  const item = getItemById(item_id);
  if (!item) throw new Error('Data barang tidak ditemukan');

  const availableStock = getItemAvailableStock(item_id);
  if (availableStock <= 0) {
    throw new Error(`Stok ${item.name} saat ini kosong (0 ${item.unit})!`);
  }

  const issueType = type || (customer_id ? 'assigned' : 'out'); // 'out', 'assigned', 'broken', 'loss'
  if (!['out', 'assigned', 'broken', 'loss'].includes(issueType)) {
    throw new Error('Jenis stok keluar tidak dikenal: ' + issueType);
  }
  if (customer_id && !db.prepare('SELECT id FROM customers WHERE id = ?').get(Number(customer_id))) {
    throw new Error('Pelanggan tujuan stok keluar tidak ditemukan.');
  }
  if (issueType === 'assigned' && !customer_id && !String(recipient || '').trim()) {
    throw new Error('Stok keluar terpasang wajib menyebut pelanggan atau penerima.');
  }

  const run = db.transaction(() => {
    let stockIdTarget = stock_id ? Number(stock_id) : null;
    let qtyToDeduct = 1;

    // A. JIKA DITARGETKAN KE SERIAL NUMBER SPESIFIK ATAU STOCK_ID SPESIFIK
    if (serial_number && !stockIdTarget) {
      const row = db.prepare('SELECT id, status FROM inventory_stock WHERE item_id = ? AND serial_number = ?').get(item_id, serial_number.trim());
      if (!row) throw new Error(`Serial Number "${serial_number}" tidak ditemukan untuk barang ini`);
      if (String(row.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') !== 'available') throw new Error(`Barang SN "${serial_number}" statusnya "${row.status}", tidak dapat dikeluarkan!`);
      stockIdTarget = row.id;
    }

    if (stockIdTarget) {
      const stock = db.prepare('SELECT * FROM inventory_stock WHERE id = ?').get(stockIdTarget);
      if (!stock) throw new Error('Data unit stok tidak ditemukan');
      if (Number(stock.item_id) !== Number(item_id)) {
        throw new Error('Unit stok yang dipilih bukan milik barang ini. Muat ulang daftar stok.');
      }
      if (String(stock.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') !== 'available') throw new Error(`Unit stok ini statusnya "${stock.status}", tidak tersedia`);
      if (quantity !== undefined && quantity !== null && String(quantity).trim() !== '' &&
          validQty(quantity, 'Jumlah stok keluar') !== Number(stock.quantity || 1)) {
        throw new Error('Jumlah keluar unit terpilih adalah ' + Number(stock.quantity || 1) +
          ' ' + item.unit + ', tidak sama dengan isian. Periksa lagi, stok tidak diubah.');
      }

      const targetStatus = (customer_id || issueType === 'assigned') ? 'assigned' : (issueType === 'broken' ? 'broken' : 'out');
      const targetCustomer = customer_id ? Number(customer_id) : null;

      db.prepare(`
        UPDATE inventory_stock
        SET status = ?, assigned_to_customer_id = ?, holder_technician_id = NULL,
            updated_at = (NOW_LOCAL())
        WHERE id = ?
      `).run(targetStatus, targetCustomer, stockIdTarget);

      qtyToDeduct = stock.quantity || 1;
    } else {
      // B. BARANG NON-SERIAL / PENGURANGAN KUANTITAS (FIFO)
      qtyToDeduct = validQty(quantity, 'Jumlah stok keluar');
      if (qtyToDeduct > availableStock) {
        throw new Error(`Stok tidak mencukupi! Tersedia di gudang: ${availableStock} ${item.unit}, diminta keluar: ${qtyToDeduct} ${item.unit}`);
      }

      // Ambil batch stok yang available terurut dari yang paling lama masuk (FIFO)
      const batches = db.prepare(`
        SELECT id, quantity
        FROM inventory_stock
        WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'
          AND (serial_number IS NULL OR TRIM(serial_number) = '')
        ORDER BY created_at ASC, id ASC
      `).all(item_id);
      const fifoQty = batches.reduce((sum, b) => sum + Number(b.quantity || 0), 0);
      if (fifoQty < qtyToDeduct) {
        throw new Error(`Stok ${item.name} tanpa serial di gudang hanya ${fifoQty} ${item.unit}; unit berserial wajib dipilih serial number-nya.`);
      }

      let needed = qtyToDeduct;
      for (const b of batches) {
        if (needed <= 0) break;
        if (b.quantity <= needed) {
          db.prepare("UPDATE inventory_stock SET quantity = 0, status = 'out', updated_at = (NOW_LOCAL()) WHERE id = ?").run(b.id);
          needed -= b.quantity;
        } else {
          db.prepare("UPDATE inventory_stock SET quantity = quantity - ?, updated_at = (NOW_LOCAL()) WHERE id = ?").run(needed, b.id);
          needed = 0;
          break;
        }
      }
    }

    // Hitung sisa stok tersedia setelah pengeluaran
    const remainingStock = getItemAvailableStock(item_id);

    // Keterangan penerima (teknisi / pelanggan)
    let finalRecipient = recipient ? recipient.trim() : '';
    if (customer_id && !finalRecipient) {
      const cust = db.prepare('SELECT name, pppoe_username as pppoe_user FROM customers WHERE id = ?').get(customer_id);
      if (cust) finalRecipient = `Pelanggan: ${cust.name} (${cust.pppoe_user || '-'})`;
    }
    if (!finalRecipient) finalRecipient = 'Teknisi / Operasional';

    const logNote = note || `Pengeluaran Barang (-${qtyToDeduct} ${item.unit})`;

    // Catat log pengeluaran dengan sisa stok
    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, type, quantity, remaining_stock, actor, recipient, reference_no, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item_id,
      stockIdTarget,
      issueType,
      -qtyToDeduct,
      remainingStock,
      actor || 'Admin',
      finalRecipient,
      reference_no || '',
      logNote
    );

    return { qtyDeducted: qtyToDeduct, remainingStock };
  });

  return run();
}

/**
 * 3. PENYESUAIAN STOK (STOCK OPNAME / ADJUSTMENT)
 * Menyesuaikan data sistem dengan fisik gudang dan mencatat selisih & saldo akhir
 */
function adjustStock(data, actor = 'Admin') {
  const { item_id, actual_quantity, note } = data;
  if (!item_id) throw new Error('Pilih barang terlebih dahulu');
  
  const item = getItemById(item_id);
  if (!item) throw new Error('Data barang tidak ditemukan');

  if (!String(note || '').trim()) throw new Error('Opname wajib alasan/catatan. Stok tidak diubah.');
  const actualQty = Number(actual_quantity);
  if (!Number.isInteger(actualQty) || actualQty < 0) {
    throw new Error('Jumlah stok fisik wajib angka bulat 0 atau lebih. Desimal tidak dipotong diam-diam.');
  }

  const currentAvailable = getItemAvailableStock(item_id);
  const diff = actualQty - currentAvailable;

  if (diff === 0) {
    return { diff: 0, remainingStock: actualQty, message: 'Jumlah stok sudah sesuai, tidak ada perubahan.' };
  }

  const serialAvailable = db.prepare(
    "SELECT COUNT(*) AS c FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available' AND serial_number IS NOT NULL AND TRIM(serial_number) != ''"
  ).get(item_id)?.c || 0;
  if (diff > 0 && serialAvailable > 0) {
    throw new Error('Barang ini punya unit berserial. Selisih opname lebih tidak boleh ditambah tanpa serial; masukkan lewat Stok Masuk per serial.');
  }
  if (diff < 0) {
    const nonSerialQty = db.prepare(
      "SELECT COALESCE(SUM(quantity),0) AS q FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available' AND (serial_number IS NULL OR TRIM(serial_number) = '')"
    ).get(item_id)?.q || 0;
    if (Number(nonSerialQty) < Math.abs(diff)) {
      throw new Error('Opname belum bisa diterapkan: stok tanpa serial hanya ' + Number(nonSerialQty) +
        ' ' + item.unit + ', selisih kurang ' + Math.abs(diff) + '. Unit berserial yang hilang wajib dikeluarkan per serial agar stok akhir benar-benar ' + actualQty + '.');
    }
  }
  const run = db.transaction(() => {
    if (diff > 0) {
      // Stok fisik lebih banyak dari sistem -> Tambah selisih ke stok
      db.prepare(`
        INSERT INTO inventory_stock (item_id, serial_number, quantity, condition, location, status, note)
        VALUES (?, NULL, ?, 'new', 'Gudang Utama', 'available', ?)
      `).run(item_id, diff, note || 'Penyesuaian Fisik (Opname)');
    } else {
      // Stok fisik lebih sedikit dari sistem -> Kurangi selisih dari stok yang ada
      let neededToReduce = Math.abs(diff);
      const batches = db.prepare(`
        SELECT id, quantity FROM inventory_stock
        WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available'
          AND (serial_number IS NULL OR TRIM(serial_number) = '')
        ORDER BY created_at ASC, id ASC
      `).all(item_id);

      for (const b of batches) {
        if (neededToReduce <= 0) break;
        if (b.quantity <= neededToReduce) {
          db.prepare("UPDATE inventory_stock SET quantity = 0, status = 'out', updated_at = (NOW_LOCAL()) WHERE id = ?").run(b.id);
          neededToReduce -= b.quantity;
        } else {
          db.prepare("UPDATE inventory_stock SET quantity = quantity - ?, updated_at = (NOW_LOCAL()) WHERE id = ?").run(neededToReduce, b.id);
          neededToReduce = 0;
          break;
        }
      }
    }

    const afterQty = getItemAvailableStock(item_id);
    if (afterQty !== actualQty) {
      throw new Error('Opname gagal mencapai stok fisik: sistem ' + afterQty + ', fisik ' + actualQty + '. Perubahan dibatalkan.');
    }
    const logNote = note || `Stock Opname (Penyesuaian Fisik: ${diff > 0 ? '+' : ''}${diff} ${item.unit})`;

    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, type, quantity, remaining_stock, actor, recipient, reference_no, note)
      VALUES (?, NULL, 'adjust', ?, ?, ?, 'Stock Opname', 'OPNAME', ?)
    `).run(
      item_id,
      diff,
      actualQty,
      actor || 'Admin',
      logNote
    );

    return { diff, remainingStock: actualQty };
  });

  return run();
}

/**
 * 4. PENGEMBALIAN BARANG (RETURN / COPOTAN)
 * Barang bekas / copotan dari pelanggan atau sisa pemakaian lapangan dikembalikan ke gudang
 */
function returnStock(data, actor = 'Admin') {
  const { item_id, serial_number, quantity, condition, customer_id, returned_by, note } = data;
  if (!item_id) throw new Error('Pilih barang terlebih dahulu');

  const item = getItemById(item_id);
  if (!item) throw new Error('Data barang tidak ditemukan');

  const cleanSn = serial_number ? serial_number.trim() : '';
  const qty = cleanSn ? 1 : validQty(quantity, 'Jumlah barang kembali');
  const cond = validCondition(condition, 'used');
  const returnStatus = (cond === 'broken' || cond === 'damaged') ? 'broken' : 'available';
  if (customer_id && !db.prepare('SELECT id FROM customers WHERE id = ?').get(Number(customer_id))) {
    throw new Error('Pelanggan asal barang kembali tidak ditemukan.');
  }

  const run = db.transaction(() => {
    let stockId = null;

    if (cleanSn) {
      const existing = db.prepare('SELECT id, item_id, status FROM inventory_stock WHERE serial_number = ?').get(cleanSn);
      if (existing) {
        if (Number(existing.item_id) !== Number(item_id)) {
          throw new Error('Serial Number "' + cleanSn + '" milik barang lain. Pilih barang yang benar, stok tidak diubah.');
        }
        if (String(existing.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'available') {
          throw new Error('Serial Number "' + cleanSn + '" sudah ada di gudang (available). Tidak bisa dikembalikan dua kali.');
        }
        // Kembalikan unit yang sudah ada ke gudang; rusak masuk broken, bukan available.
        db.prepare(`
          UPDATE inventory_stock
          SET status = ?, condition = ?, assigned_to_customer_id = NULL,
              holder_technician_id = NULL, location = 'Gudang Utama', updated_at = (NOW_LOCAL()), note = ?
          WHERE id = ?
        `).run(returnStatus, cond, note || 'Pengembalian / Copotan', existing.id);
        stockId = existing.id;
      } else {
        const res = db.prepare(`
          INSERT INTO inventory_stock (item_id, serial_number, quantity, condition, location, status, note)
          VALUES (?, ?, 1, ?, 'Gudang Utama', ?, ?)
        `).run(item_id, cleanSn, cond, returnStatus, note || 'Pengembalian / Copotan');
        stockId = res.lastInsertRowid;
      }
    } else {
      const res = db.prepare(`
        INSERT INTO inventory_stock (item_id, serial_number, quantity, condition, location, status, note)
        VALUES (?, NULL, ?, ?, 'Gudang Utama', ?, ?)
      `).run(item_id, qty, cond, returnStatus, note || 'Pengembalian / Copotan');
      stockId = res.lastInsertRowid;
    }

    const remainingStock = getItemAvailableStock(item_id);

    let returner = returned_by ? returned_by.trim() : '';
    if (customer_id && !returner) {
      const cust = db.prepare('SELECT name FROM customers WHERE id = ?').get(customer_id);
      if (cust) returner = `Copotan dari: ${cust.name}`;
    }
    if (!returner) returner = 'Teknisi Lapangan';

    const logNote = note || (cleanSn ? `Pengembalian SN: ${cleanSn} (${cond})` : `Pengembalian (+${qty} ${item.unit})`);

    db.prepare(`
      INSERT INTO inventory_logs (item_id, stock_id, type, quantity, remaining_stock, actor, recipient, reference_no, note)
      VALUES (?, ?, 'return', ?, ?, ?, ?, 'RETURN', ?)
    `).run(
      item_id,
      stockId,
      qty,
      remainingStock,
      actor || 'Admin',
      returner,
      logNote
    );

    return { stockId, remainingStock };
  });

  return run();
}

/**
 * 5. RIWAYAT PERGERAKAN STOK (INVENTORY LOGS)
 */
function getInventoryLogs(options = {}) {
  const limit = options.limit ? parseInt(options.limit, 10) : 100;
  const itemId = options.itemId ? Number(options.itemId) : null;
  const type = options.type ? options.type.trim() : null;
  const search = options.search ? options.search.trim() : null;

  let query = `
    SELECT l.*, 
           i.name as item_name, 
           i.unit as item_unit, 
           i.brand as item_brand, 
           i.model as item_model,
           c.name as category_name, 
           s.serial_number
    FROM inventory_logs l
    LEFT JOIN inventory_items i ON l.item_id = i.id
    LEFT JOIN inventory_categories c ON i.category_id = c.id
    LEFT JOIN inventory_stock s ON l.stock_id = s.id
    WHERE 1=1
  `;
  const params = [];

  if (itemId) {
    query += ' AND l.item_id = ?';
    params.push(itemId);
  }
  if (type) {
    query += ' AND l.type = ?';
    params.push(type);
  }
  if (search) {
    query += ' AND (i.name LIKE ? OR s.serial_number LIKE ? OR l.recipient LIKE ? OR l.note LIKE ? OR l.reference_no LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s);
  }

  query += ' ORDER BY l.created_at DESC, l.id DESC LIMIT ?';
  params.push(limit);

  return db.prepare(query).all(...params);
}

/**
 * 6. STATISTIK GUDANG
 */
function getInventoryStats() {
  seedDefaultCategories();
  const totalItems = db.prepare('SELECT count(*) as c FROM inventory_items').get()?.c || 0;
  const totalCategories = db.prepare('SELECT count(*) as c FROM inventory_categories').get()?.c || 0;
  
  const stockSummary = db.prepare(`
    SELECT 
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available' THEN quantity ELSE 0 END), 0) as available,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'assigned' THEN quantity ELSE 0 END), 0) as assigned,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' THEN quantity ELSE 0 END), 0) as with_technician,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'broken' THEN quantity ELSE 0 END), 0) as broken
    FROM inventory_stock
  `).get();

  const lowStockCount = db.prepare(`
    SELECT count(*) as c FROM (
      SELECT i.id
      FROM inventory_items i
      LEFT JOIN inventory_stock s ON s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available'
      GROUP BY i.id
      HAVING COALESCE(SUM(s.quantity), 0) <= i.min_stock
    )
  `).get()?.c || 0;

  return {
    total_items: totalItems,
    total_categories: totalCategories,
    total_stock_available: Number(stockSummary?.available || 0),
    total_stock_assigned: Number(stockSummary?.assigned || 0),
    total_stock_with_technician: Number(stockSummary?.with_technician || 0),
    total_stock_broken: Number(stockSummary?.broken || 0),
    low_stock_count: lowStockCount
  };
}

module.exports = {
  seedDefaultCategories,
  getAllCategories, createCategory, updateCategory, deleteCategory,
  getAllItems, getItemById, getItemDetail, createItem, updateItem, deleteItem,
  getAvailableSerialNumbers, getItemAvailableStock, getItemAssignedStock, getItemBrokenStock,
  addStock, issueStock, adjustStock, returnStock,
  getInventoryLogs, getInventoryStats
};
