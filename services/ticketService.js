const db = require('../config/database');
const { cleanPersonName } = require('./adminService');

// Nama teknisi/pelanggan lama bisa tersimpan terkuotasi literal
// (mis. '"Budi"'); tampilkan bersih tanpa mengubah data tersimpan.
function cleanTicketNames(row) {
  if (!row) return row;
  if (row.technician_name) row.technician_name = cleanPersonName(row.technician_name);
  if (row.customer_name) row.customer_name = cleanPersonName(row.customer_name);
  return row;
}
const cleanTicketRows = (rows) => (rows || []).map(cleanTicketNames);

function getAllTickets(status = null) {
  let query = `
    SELECT t.*, 
           CASE WHEN t.customer_id IS NULL OR t.customer_id = 0 THEN 'Tugas Umum / Pemeliharaan Admin' ELSE COALESCE(c.name, 'Pelanggan #' || t.customer_id) END as customer_name, 
           COALESCE(c.phone, '-') as customer_phone, 
           COALESCE(c.address, '-') as customer_address, 
           tech.name as technician_name
    FROM tickets t
    LEFT JOIN customers c ON (t.customer_id = c.id AND t.customer_id != 0)
    LEFT JOIN technicians tech ON t.technician_id = tech.id
  `;
  
  if (status && status !== 'all') {
    query += ` WHERE t.status = ? ORDER BY t.created_at DESC`;
    return cleanTicketRows(db.prepare(query).all(status));
  }
  
  query += ` ORDER BY CASE WHEN t.status = 'open' THEN 1 WHEN t.status = 'in_progress' THEN 2 ELSE 3 END, t.created_at DESC`;
  return cleanTicketRows(db.prepare(query).all());
}

function getTicketsByCustomerId(customerId) {
  return cleanTicketRows(db.prepare(`
    SELECT t.*, tech.name as technician_name
    FROM tickets t
    LEFT JOIN technicians tech ON t.technician_id = tech.id
    WHERE t.customer_id = ?
    ORDER BY t.created_at DESC
  `).all(customerId));
}

function getTicketById(id) {
  return cleanTicketNames(db.prepare(`
    SELECT t.*, 
           CASE WHEN t.customer_id IS NULL OR t.customer_id = 0 THEN 'Tugas Umum / Pemeliharaan Admin' ELSE COALESCE(c.name, 'Pelanggan #' || t.customer_id) END as customer_name, 
           COALESCE(c.phone, '-') as customer_phone, 
           COALESCE(c.address, '-') as customer_address, 
           tech.name as technician_name
    FROM tickets t
    LEFT JOIN customers c ON (t.customer_id = c.id AND t.customer_id != 0)
    LEFT JOIN technicians tech ON t.technician_id = tech.id
    WHERE t.id = ?
  `).get(id));
}

function createTicket(customerId, subject, message, extraData = {}) {
  const { customerPhotos, customerPhotoMetadata, technicianId, status } = extraData;
  const custId = (customerId && parseInt(customerId, 10) > 0) ? parseInt(customerId, 10) : 0;
  const techId = (technicianId && parseInt(technicianId, 10) > 0) ? parseInt(technicianId, 10) : null;
  const initialStatus = status || (techId ? 'in_progress' : 'open');
  
  return db.prepare(`
    INSERT INTO tickets (customer_id, subject, message, status, technician_id, customer_photos, customer_photo_metadata, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()), (NOW_LOCAL()))
  `).run(
    custId,
    subject,
    message,
    initialStatus,
    techId,
    customerPhotos || '',
    customerPhotoMetadata || ''
  );
}

function updateTicketStatus(id, status, technicianId = undefined) {
  if (technicianId !== undefined) {
    const techId = (technicianId && parseInt(technicianId, 10) > 0) ? parseInt(technicianId, 10) : null;
    return db.prepare(`
      UPDATE tickets 
      SET status = ?, technician_id = ?, updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(status, techId, id);
  } else {
    return db.prepare(`
      UPDATE tickets 
      SET status = ?, updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(status, id);
  }
}

function deleteTicket(id) {
  return db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
}

function getTicketStats() {
  const open = db.prepare("SELECT COUNT(*) as c FROM tickets WHERE status='open'").get().c;
  const inProgress = db.prepare("SELECT COUNT(*) as c FROM tickets WHERE status='in_progress'").get().c;
  const resolved = db.prepare("SELECT COUNT(*) as c FROM tickets WHERE status='resolved'").get().c;
  return { open, inProgress, resolved, total: open + inProgress + resolved };
}

module.exports = {
  getAllTickets,
  getTicketsByCustomerId,
  getTicketById,
  createTicket,
  updateTicketStatus,
  deleteTicket,
  getTicketStats
};
