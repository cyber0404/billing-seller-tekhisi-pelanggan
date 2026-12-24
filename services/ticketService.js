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

// Pengaman terakhir di lapisan service: tiket teknisi (perbaikan/
// pemasangan) tidak boleh berubah menjadi selesai sebelum laporan stok
// sah masuk, dari pintu mana pun fungsi ini dipanggil.
function assertStockReportBeforeComplete(ticketId, nextStatus, nextTechnicianId) {
  const finalStatus = String(nextStatus || '').trim().toLowerCase();
  if (!['resolved', 'closed'].includes(finalStatus)) return;
  const ticket = db.prepare('SELECT id, status, technician_id, checklist_json FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (['resolved', 'closed'].includes(String(ticket.status || '').toLowerCase())) return;
  const technicianId = nextTechnicianId === undefined ? ticket.technician_id : nextTechnicianId;
  if (!technicianId) return;
  const evidenceRows = db.prepare(
    "SELECT phase FROM tech_ticket_photos WHERE ticket_id = ? AND phase IN ('rx','speedtest') GROUP BY phase"
  ).all(ticket.id);
  const evidencePhases = new Set(evidenceRows.map(r => r.phase));
  const missingEvidence = [];
  if (!evidencePhases.has('rx')) missingEvidence.push('screenshot RX/redaman');
  if (!evidencePhases.has('speedtest')) missingEvidence.push('screenshot speed test');
  if (missingEvidence.length) {
    throw new Error(`Tiket teknisi belum bisa diselesaikan: ${missingEvidence.join(' dan ')} wajib masuk dulu sesudah pemasangan/perbaikan.`);
  }
  const valid = require('./techStockReportService').validTicketStockReport(ticket.id);
  if (!valid) {
    throw new Error('Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu (ada bahan terpakai atau tidak pakai bahan).');
  }
  // Checklist SOP baku wajib lengkap (semua item dicentang teknisi).
  require('../utils/techSopChecklist').assertSavedSopChecklistComplete(ticket.checklist_json);
}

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
    query += ` WHERE t.status = ? ORDER BY datetime(t.created_at) DESC, t.id DESC`;
    return cleanTicketRows(db.prepare(query).all(status));
  }
  
  query += ` ORDER BY CASE WHEN t.status = 'open' THEN 1 WHEN t.status = 'in_progress' THEN 2 WHEN t.status = 'pending' THEN 3 ELSE 4 END, datetime(t.created_at) DESC, t.id DESC`;
  return cleanTicketRows(db.prepare(query).all());
}

function getTicketsByCustomerId(customerId) {
  return cleanTicketRows(db.prepare(`
    SELECT t.*, tech.name as technician_name
    FROM tickets t
    LEFT JOIN technicians tech ON t.technician_id = tech.id
    WHERE t.customer_id = ?
    ORDER BY datetime(t.created_at) DESC, t.id DESC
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
  const initialStatus = String(status || (techId ? 'in_progress' : 'open')).trim().toLowerCase();
  if (!['open', 'in_progress', 'pending'].includes(initialStatus)) {
    throw new Error('Tiket baru tidak bisa langsung selesai: teknisi wajib mengerjakan dan mengirim laporan stok dulu (ada bahan terpakai atau tidak pakai bahan).');
  }
  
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
  const finalStatus = String(status || '').trim().toLowerCase();
  if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(finalStatus)) {
    throw new Error('Status tiket tidak valid.');
  }
  assertStockReportBeforeComplete(id, finalStatus,
    technicianId === undefined ? undefined
      : ((technicianId && parseInt(technicianId, 10) > 0) ? parseInt(technicianId, 10) : null));
  status = finalStatus;
  if (technicianId !== undefined) {
    const techId = (technicianId && parseInt(technicianId, 10) > 0) ? parseInt(technicianId, 10) : null;
    return db.prepare(`
      UPDATE tickets 
      SET status = ?, technician_id = ?,
          completed_at = CASE WHEN ? IN ('resolved','closed')
            THEN COALESCE(completed_at, (NOW_LOCAL())) ELSE NULL END,
          updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(status, techId, status, id);
  } else {
    return db.prepare(`
      UPDATE tickets 
      SET status = ?,
          completed_at = CASE WHEN ? IN ('resolved','closed')
            THEN COALESCE(completed_at, (NOW_LOCAL())) ELSE NULL END,
          updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(status, status, id);
  }
}

// Edit subjek/pesan tiket (admin). Validasi sama seperti buat tiket:
// keduanya wajib terisi; status/penugasan tidak disentuh di sini.
function updateTicketContent(id, { subject, message } = {}) {
  const cleanSubject = String(subject || '').trim().slice(0, 200);
  const cleanMessage = String(message || '').trim().slice(0, 4000);
  if (!cleanSubject) throw new Error('Subjek keluhan wajib diisi.');
  if (!cleanMessage) throw new Error('Detail pesan keluhan wajib diisi.');
  const result = db.prepare(
    'UPDATE tickets SET subject = ?, message = ?, updated_at = (NOW_LOCAL()) WHERE id = ?'
  ).run(cleanSubject, cleanMessage, id);
  if (!result.changes) throw new Error('Tiket tidak ditemukan.');
  return result;
}

function deleteTicket(id) {
  return db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
}

const TICKET_STATUS_LABELS = {
  open: 'Belum Ditangani', in_progress: 'Sedang Dikerjakan',
  pending: 'Menunggu', resolved: 'Selesai', closed: 'Ditutup'
};
function ticketStatusLabel(status) {
  return TICKET_STATUS_LABELS[String(status || '').trim().toLowerCase()] || 'Status tidak dikenal';
}
function getTicketStats() {
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN LOWER(status)='open' THEN 1 ELSE 0 END) AS open,
      SUM(CASE WHEN LOWER(status)='in_progress' THEN 1 ELSE 0 END) AS inProgress,
      SUM(CASE WHEN LOWER(status)='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN LOWER(status)='resolved' THEN 1 ELSE 0 END) AS resolved,
      SUM(CASE WHEN LOWER(status)='closed' THEN 1 ELSE 0 END) AS closed,
      COUNT(*) AS total
    FROM tickets`).get() || {};
  const stats = {
    open: Number(row.open || 0), inProgress: Number(row.inProgress || 0),
    pending: Number(row.pending || 0), resolved: Number(row.resolved || 0),
    closed: Number(row.closed || 0), total: Number(row.total || 0)
  };
  stats.active = stats.open + stats.inProgress + stats.pending;
  stats.completed = stats.resolved + stats.closed;
  stats.unknown = Math.max(0, stats.total - stats.active - stats.completed);
  return stats;
}

module.exports = {
  getAllTickets,
  getTicketsByCustomerId,
  getTicketById,
  createTicket,
  updateTicketStatus,
  updateTicketContent,
  deleteTicket,
  getTicketStats,
  ticketStatusLabel,
  TICKET_STATUS_LABELS
};
