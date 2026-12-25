const db = require('../config/database');
const moneyStatus42 = require('../utils/moneyStatus');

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

function parseBoolInt(val, defaultVal = 0, label = 'status aktif') {
  return moneyStatus42.strictMoneyBooleanInt(val, label, defaultVal);
}
function deactivatePerson42(table, id, label) {
  const row = db.prepare(`SELECT id, username, name, is_active FROM ${table} WHERE id=?`).get(id);
  if (!row) { const e = new Error(label + ' tidak ditemukan.'); e.statusCode = 404; throw e; }
  const wasActive = moneyStatus42.moneyBooleanInt(row.is_active, 0);
  const r = wasActive
    ? db.prepare(`UPDATE ${table} SET is_active=0 WHERE id=?`).run(id)
    : { changes: 0 };
  return { changes: r.changes, alreadyInactive: !wasActive,
    row: { ...row, is_active: wasActive } };
}

function updateTechnician(id, data) {
  const submitted = String(data.password || '');
  const existing = db.prepare('SELECT password, is_active FROM technicians WHERE id = ?').get(id);
  const stmt = db.prepare('UPDATE technicians SET username = ?, password = ?, name = ?, phone = ?, area = ?, is_active = ? WHERE id = ?');
  return stmt.run(data.username, submitted || (existing && existing.password) || '', cleanPersonName(data.name), data.phone || '', data.area || '', parseBoolInt(data.is_active, existing ? existing.is_active : 1, 'is_active teknisi'), id);
}

function deleteTechnician(id) {
  return db.prepare('DELETE FROM technicians WHERE id = ?').run(id);
}
/* Audit42 #3: hapus orang dari web = nonaktifkan, riwayat utuh. */
function deactivateTechnician(id) {
  return deactivatePerson42('technicians', id, 'Teknisi');
}

/**
 * CASHIERS
 */
function getAllCashiers() {
  // Audit46 #3: badge/form is_active legacy ya/tidak/0/false
  // satu definisi login (fail-closed), bukan truthy string.
  return cleanNameRows(db.prepare('SELECT * FROM cashiers ORDER BY created_at DESC').all())
    .map((r) => ({ ...r, is_active: moneyStatus42.isMoneyBooleanTrue(r.is_active) ? 1 : 0 }));
}

function createCashier(data) {
  const stmt = db.prepare('INSERT INTO cashiers (username, password, name, phone) VALUES (?, ?, ?, ?)');
  return stmt.run(data.username, data.password, cleanPersonName(data.name), data.phone || '');
}

function updateCashier(id, data) {
  const submitted = String(data.password || '');
  const existing = db.prepare('SELECT password, is_active FROM cashiers WHERE id = ?').get(id);
  const stmt = db.prepare('UPDATE cashiers SET username = ?, password = ?, name = ?, phone = ?, is_active = ? WHERE id = ?');
  return stmt.run(data.username, submitted || (existing && existing.password) || '', cleanPersonName(data.name), data.phone || '', parseBoolInt(data.is_active, existing ? existing.is_active : 1, 'is_active kasir'), id);
}

function deleteCashier(id) {
  return db.prepare('DELETE FROM cashiers WHERE id = ?').run(id);
}
/* Audit42 #3: hapus orang dari web = nonaktifkan, riwayat utuh. */
function deactivateCashier(id) {
  return deactivatePerson42('cashiers', id, 'Kasir');
}

function authenticateCashier(username, password) {
  return db.prepare(`SELECT * FROM cashiers WHERE username = ? AND password = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}` /* Audit45 #2 */).get(username, password);
}

function getAllCollectors() {
  // Audit46 #3: badge/form/filter is_active + auto_approve
  // legacy sama definisi login/auto-approve server.
  return cleanNameRows(db.prepare('SELECT * FROM collectors ORDER BY created_at DESC').all())
    .map((r) => ({ ...r,
      is_active: moneyStatus42.isMoneyBooleanTrue(r.is_active) ? 1 : 0,
      auto_approve: moneyStatus42.isMoneyBooleanTrue(r.auto_approve) ? 1 : 0 }));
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
      parseBoolInt(data.auto_approve, 0, 'auto_approve kolektor')
    );
}

function updateCollector(id, data) {
  // Password tidak ditanam di halaman edit: kosong = password tersimpan tetap.
  const submitted = String(data.password || '');
  const existing = db.prepare('SELECT password, is_active, auto_approve FROM collectors WHERE id = ?').get(id);
  const stmt = db.prepare('UPDATE collectors SET username = ?, password = ?, name = ?, phone = ?, area = ?, is_active = ?, auto_approve = ? WHERE id = ?');
  return stmt.run(
    String(data.username || '').trim(),
    submitted || (existing && existing.password) || '',
    cleanPersonName(data.name),
    String(data.phone || '').trim(),
    String(data.area || '').trim(),
    parseBoolInt(data.is_active, existing ? existing.is_active : 1, 'is_active kolektor'),
    parseBoolInt(data.auto_approve, existing ? existing.auto_approve : 0, 'auto_approve kolektor'),
    id
  );
}

function deleteCollector(id) {
  return db.prepare('DELETE FROM collectors WHERE id = ?').run(id);
}
/* Audit42 #3: hapus orang dari web = nonaktifkan, riwayat utuh. */
function deactivateCollector(id) {
  return deactivatePerson42('collectors', id, 'Kolektor');
}

function authenticateCollector(username, password) {
  return db.prepare(`SELECT * FROM collectors WHERE username = ? AND password = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}` /* Audit45 #2 */).get(username, password);
}

module.exports = {
  cleanPersonName,
  parseBoolInt,
  getAllTechnicians,
  createTechnician,
  updateTechnician,
  deleteTechnician,
  deactivateTechnician,
  getAllCashiers,
  createCashier,
  updateCashier,
  deleteCashier,
  deactivateCashier,
  authenticateCashier,
  getAllCollectors,
  createCollector,
  updateCollector,
  deleteCollector,
  deactivateCollector,
  authenticateCollector
};
