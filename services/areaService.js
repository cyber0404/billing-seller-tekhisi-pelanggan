const db = require('../config/database');
// Audit44 integrasi: wilayah hyphen/underscore/tab=spasi sama
// teknisi/kolektor/pelanggan (Audit44 #4) di master area juga:
// hitungan, duplikat, rename, rekonsiliasi tidak lagi 0/salah.
const { normalizeAreaName, areaSql } = require('./techService');

/**
 * Get all areas with customer and collector statistics
 */
function getAllAreas() {
  const sql = `
    SELECT a.*,
           (SELECT COUNT(*) FROM customers c WHERE ${areaSql('c.area')} = ${areaSql('a.name')}) as customer_count,
           (SELECT COUNT(*) FROM collectors col WHERE ${areaSql('col.area')} = ${areaSql('a.name')}) as collector_count,
           (SELECT COUNT(*) FROM technicians t WHERE ${areaSql('t.area')} = ${areaSql('a.name')}) as technician_count
    FROM areas a
    ORDER BY a.name ASC
  `;
  return db.prepare(sql).all();
}

/**
 * Get single area by ID
 */
function getAreaById(id) {
  return db.prepare('SELECT * FROM areas WHERE id = ?').get(id);
}

/**
 * Create new area
 */
function createArea(data) {
  const name = String(data.name || '').trim();
  if (!name) throw new Error('Nama Area / Wilayah tidak boleh kosong');

  const existing = db.prepare(`SELECT id FROM areas WHERE ${areaSql('name')} = ?`).get(normalizeAreaName(name));
  if (existing) throw new Error(`Area "${name}" sudah ada.`);

  const stmt = db.prepare('INSERT INTO areas (name, description) VALUES (?, ?)');
  return stmt.run(name, String(data.description || '').trim());
}

/**
 * Update existing area
 */
function updateArea(id, data) {
  const oldArea = getAreaById(id);
  if (!oldArea) throw new Error('Data Area tidak ditemukan');

  const newName = String(data.name || '').trim();
  if (!newName) throw new Error('Nama Area / Wilayah tidak boleh kosong');

  const existing = db.prepare(`SELECT id FROM areas WHERE ${areaSql('name')} = ? AND id != ?`).get(normalizeAreaName(newName), id);
  if (existing) throw new Error(`Nama Area "${newName}" sudah digunakan oleh area lain.`);

  const description = String(data.description || '').trim();

  // If area name changed, update references in customers, collectors, technicians
  if (oldArea.name !== newName) {
    db.prepare(`UPDATE customers SET area = ? WHERE ${areaSql('area')} = ?`).run(newName, normalizeAreaName(oldArea.name));
    db.prepare(`UPDATE collectors SET area = ? WHERE ${areaSql('area')} = ?`).run(newName, normalizeAreaName(oldArea.name));
    db.prepare(`UPDATE technicians SET area = ? WHERE ${areaSql('area')} = ?`).run(newName, normalizeAreaName(oldArea.name));
  }

  const stmt = db.prepare('UPDATE areas SET name = ?, description = ? WHERE id = ?');
  return stmt.run(newName, description, id);
}

/**
 * Delete area
 */
function deleteArea(id) {
  const area = getAreaById(id);
  if (!area) throw new Error('Data Area tidak ditemukan');

  return db.prepare('DELETE FROM areas WHERE id = ?').run(id);
}

/**
 * Rekonsiliasi area: pelanggan/kolektor yang areanya kosong atau tidak
 * ada di master area tidak boleh hilang dari hitungan (mis. total area
 * 156 dari 157 pelanggan — 1 tanpa area harus tampil apa adanya).
 * Kolektor area kosong berarti "Semua Area / Bebas" (sesuai form
 * kolektor), dipisah dari area teks yang tidak dikenal master.
 */
function getAreaReconciliation() {
  const one = (sql) => { try { return db.prepare(sql).get() || {}; } catch (_) { return {}; } };
  const cust = one(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN area IS NULL OR TRIM(area) = '' THEN 1 ELSE 0 END) AS empty_area,
      SUM(CASE WHEN area IS NOT NULL AND TRIM(area) != '' AND NOT EXISTS
        (SELECT 1 FROM areas a WHERE ${areaSql('a.name')} = ${areaSql('customers.area')})
        THEN 1 ELSE 0 END) AS unknown_area
    FROM customers`);
  const col = one(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN area IS NULL OR TRIM(area) = '' THEN 1 ELSE 0 END) AS empty_area,
      SUM(CASE WHEN area IS NOT NULL AND TRIM(area) != '' AND NOT EXISTS
        (SELECT 1 FROM areas a WHERE ${areaSql('a.name')} = ${areaSql('collectors.area')})
        THEN 1 ELSE 0 END) AS unknown_area
    FROM collectors`);
  const num = (v) => Number(v || 0);
  return {
    customersTotal: num(cust.total),
    customersEmptyArea: num(cust.empty_area),
    customersUnknownArea: num(cust.unknown_area),
    customersWithoutArea: num(cust.empty_area) + num(cust.unknown_area),
    collectorsTotal: num(col.total),
    collectorsAllAreas: num(col.empty_area),
    collectorsUnknownArea: num(col.unknown_area),
  };
}

module.exports = {
  getAllAreas,
  getAreaReconciliation,
  getAreaById,
  createArea,
  updateArea,
  deleteArea
};
