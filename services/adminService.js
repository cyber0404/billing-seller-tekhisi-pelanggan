const db = require('../config/database');

/**
 * Nama orang yang tersimpan terkuotasi literal (mis. '"Budi"' atau "'Budi'"
 * dari impor/tempel) dibersihkan: buang pasangan kuotasi pembungkus saja,
 * kuotasi di tengah nama (julukan) tidak disentuh.
 */
function cleanPersonName(value) {
  let s = String(value == null ? '' : value).trim();
  while (s.length >= 2 &&
      ((s[0] === '"' && s[s.length - 1] === '"') ||
       (s[0] === "'" && s[s.length - 1] === "'") ||
       (s[0] === '\u201c' && s[s.length - 1] === '\u201d'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * TECHNICIANS
 */
function cleanNameRows(rows) {
  return (rows || []).map((r) => (r && r.name ? { ...r, name: cleanPersonName(r.name) } : r));
}

function getAllTechnicians() {
  return cleanNameRows(db.prepare('SELECT * FROM technicians ORDER BY created_at DESC').all());
}

function createTechnician(data) {
  const stmt = db.prepare('INSERT INTO technicians (username, password, name, phone, area) VALUES (?, ?, ?, ?, ?)');
  return stmt.run(data.username, data.password, cleanPersonName(data.name), data.phone || '', data.area || '');
}

function parseBoolInt(val, defaultVal = 0) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (val === true || val === 1 || val === '1' || val === 'true' || val === 'on' || val === 'yes') return 1;
  if (val === false || val === 0 || val === '0' || val === 'false' || val === 'off' || val === 'no') return 0;
  return Boolean(val) ? 1 : 0;
}

function updateTechnician(id, data) {
  const submitted = String(data.password || '');
  const existing = submitted ? null : db.prepare('SELECT password FROM technicians WHERE id = ?').get(id);
  const stmt = db.prepare('UPDATE technicians SET username = ?, password = ?, name = ?, phone = ?, area = ?, is_active = ? WHERE id = ?');
  return stmt.run(data.username, submitted || (existing && existing.password) || '', cleanPersonName(data.name), data.phone || '', data.area || '', parseBoolInt(data.is_active, 1), id);
}

function deleteTechnician(id) {
  return db.prepare('DELETE FROM technicians WHERE id = ?').run(id);
}

/**
 * CASHIERS
 */
function getAllCashiers() {
  return cleanNameRows(db.prepare('SELECT * FROM cashiers ORDER BY created_at DESC').all());
}

function createCashier(data) {
  const stmt = db.prepare('INSERT INTO cashiers (username, password, name, phone) VALUES (?, ?, ?, ?)');
  return stmt.run(data.username, data.password, cleanPersonName(data.name), data.phone || '');
}

function updateCashier(id, data) {
  const submitted = String(data.password || '');
  const existing = submitted ? null : db.prepare('SELECT password FROM cashiers WHERE id = ?').get(id);
  const stmt = db.prepare('UPDATE cashiers SET username = ?, password = ?, name = ?, phone = ?, is_active = ? WHERE id = ?');
  return stmt.run(data.username, submitted || (existing && existing.password) || '', cleanPersonName(data.name), data.phone || '', parseBoolInt(data.is_active, 1), id);
}

function deleteCashier(id) {
  return db.prepare('DELETE FROM cashiers WHERE id = ?').run(id);
}

function authenticateCashier(username, password) {
  return db.prepare('SELECT * FROM cashiers WHERE username = ? AND password = ? AND is_active = 1').get(username, password);
}

function getAllCollectors() {
  return cleanNameRows(db.prepare('SELECT * FROM collectors ORDER BY created_at DESC').all());
}

function createCollector(data) {
  return db
    .prepare(
      'INSERT INTO collectors (username, password, name, phone, area, is_active, auto_approve) VALUES (?, ?, ?, ?, ?, 1, ?)'
    )
    .run(
      String(data.username || '').trim(),
      String(data.password || ''),
      cleanPersonName(data.name),
      String(data.phone || '').trim(),
      String(data.area || '').trim(),
      parseBoolInt(data.auto_approve, 0)
    );
}

function updateCollector(id, data) {
  // Password tidak ditanam di halaman edit: kosong = password tersimpan tetap.
  const submitted = String(data.password || '');
  const existing = submitted ? null : db.prepare('SELECT password FROM collectors WHERE id = ?').get(id);
  const stmt = db.prepare('UPDATE collectors SET username = ?, password = ?, name = ?, phone = ?, area = ?, is_active = ?, auto_approve = ? WHERE id = ?');
  return stmt.run(
    String(data.username || '').trim(),
    submitted || (existing && existing.password) || '',
    cleanPersonName(data.name),
    String(data.phone || '').trim(),
    String(data.area || '').trim(),
    parseBoolInt(data.is_active, 1),
    parseBoolInt(data.auto_approve, 0),
    id
  );
}

function deleteCollector(id) {
  return db.prepare('DELETE FROM collectors WHERE id = ?').run(id);
}

function authenticateCollector(username, password) {
  return db.prepare('SELECT * FROM collectors WHERE username = ? AND password = ? AND is_active = 1').get(username, password);
}

module.exports = {
  cleanPersonName,
  getAllTechnicians,
  createTechnician,
  updateTechnician,
  deleteTechnician,
  getAllCashiers,
  createCashier,
  updateCashier,
  deleteCashier,
  authenticateCashier,
  getAllCollectors,
  createCollector,
  updateCollector,
  deleteCollector,
  authenticateCollector
};
