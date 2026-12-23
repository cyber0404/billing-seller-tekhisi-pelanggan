const db = require('../config/database');

// Pengaman terakhir: penyelesaian tiket teknisi wajib didahului laporan
// stok sah (bahan terpakai atau deklarasi tidak pakai bahan berfoto).
function assertStockReportBeforeComplete(ticketId, nextStatus) {
  const finalStatus = String(nextStatus || '').trim().toLowerCase();
  if (!['resolved', 'closed'].includes(finalStatus)) return;
  const ticket = db.prepare('SELECT id, status, technician_id, checklist_json FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (['resolved', 'closed'].includes(String(ticket.status || '').toLowerCase())) return;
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
    throw new Error('Tiket tidak bisa diselesaikan tanpa laporan stok: kirim bahan terpakai atau deklarasi tidak pakai bahan beserta foto bukti.');
  }
  // Checklist SOP baku wajib lengkap (semua item dicentang teknisi).
  require('../utils/techSopChecklist').assertSavedSopChecklistComplete(ticket.checklist_json);
}

function authenticate(username, password) {
  const tech = db.prepare('SELECT * FROM technicians WHERE username = ? AND password = ? AND is_active = 1').get(username, password);
  return tech;
}

function getTechById(id) {
  return db.prepare('SELECT id, username, name, phone, area FROM technicians WHERE id = ?').get(id);
}

function getTechStats(techId) {
  const total = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ?").get(techId).count;
  const inProgress = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND status = 'in_progress'").get(techId).count;
  const resolved = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND status = 'resolved'").get(techId).count;
  
  let open = 0;
  if (techId) {
    const filter = getTechAreaWhere(techId, 'c');
    if (filter.isRestricted) {
      open = db.prepare(`
        SELECT COUNT(*) as count 
        FROM tickets t 
        JOIN customers c ON t.customer_id = c.id 
        WHERE t.status = 'open' AND ${filter.where}
      `).get(...filter.params).count;
    } else {
      open = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE status = 'open'").get().count;
    }
  } else {
    open = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE status = 'open'").get().count;
  }

  return { total, open, inProgress, resolved };
}

/**
 * Helper untuk membatasi query berdasarkan wilayah tugas teknisi.
 * Jika teknisi ditentukan wilayahnya (misal: "pegagan"):
 * - Teknisi HANYA bisa melihat/mengambil tiket & pelanggan di wilayahnya sendiri.
 * Jika teknisi tidak ditentukan wilayahnya (kosong / "semua" / bebas):
 * - Teknisi bisa menangani tiket di semua wilayah.
 */
function getTechAreaWhere(technician, tableAlias = 'c') {
  let tech = technician;
  if (typeof technician === 'number' || typeof technician === 'string') {
    tech = db.prepare('SELECT id, area FROM technicians WHERE id = ?').get(Number(technician));
  }
  const rawArea = String(tech?.area || '').trim();
  const areas = rawArea.split(',')
    .map(a => a.trim().toLowerCase())
    .filter(a => a.length > 0 && a !== 'semua' && a !== 'all');

  if (areas.length > 0) {
    const placeholders = areas.map(() => '?').join(', ');
    const where = `LOWER(TRIM(${tableAlias}.area)) IN (${placeholders})`;
    return { where, params: areas, isRestricted: true, areas };
  } else {
    return { where: '1=1', params: [], isRestricted: false, areas: [] };
  }
}

/**
 * Validasi apakah teknisi berhak mengakses pelanggan/wilayah tertentu.
 */
function canTechAccessCustomer(technician, customer) {
  if (!technician) return false;
  let tech = technician;
  if (typeof technician === 'number' || typeof technician === 'string') {
    tech = db.prepare('SELECT id, area FROM technicians WHERE id = ?').get(Number(technician));
  }
  const rawArea = String(tech?.area || '').trim();
  const areas = rawArea.split(',')
    .map(a => a.trim().toLowerCase())
    .filter(a => a.length > 0 && a !== 'semua' && a !== 'all');

  if (areas.length > 0) {
    const custArea = String(customer?.area || '').trim().toLowerCase();
    if (!custArea) return false;
    return areas.includes(custArea);
  }
  return true;
}

function getAssignedTickets(techId) {
  return db.prepare(`
    SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
    FROM tickets t 
    JOIN customers c ON t.customer_id = c.id 
    WHERE t.technician_id = ? AND t.status != 'resolved'
    ORDER BY t.created_at DESC
  `).all(techId);
}

function getOpenTickets(techId = null) {
  if (techId) {
    const filter = getTechAreaWhere(techId, 'c');
    if (filter.isRestricted) {
      return db.prepare(`
        SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
        FROM tickets t 
        JOIN customers c ON t.customer_id = c.id 
        WHERE t.status = 'open' AND ${filter.where}
        ORDER BY t.created_at DESC
      `).all(...filter.params);
    }
  }

  return db.prepare(`
    SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
    FROM tickets t 
    JOIN customers c ON t.customer_id = c.id 
    WHERE t.status = 'open'
    ORDER BY t.created_at DESC
  `).all();
}

function getResolvedTickets(techId) {
  return db.prepare(`
    SELECT t.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
    FROM tickets t 
    JOIN customers c ON t.customer_id = c.id 
    WHERE t.technician_id = ? AND t.status = 'resolved'
    ORDER BY t.updated_at DESC LIMIT 50
  `).all(techId);
}

function takeTicket(ticketId, techId) {
  const validTechId = Number(techId);
  // Tidak ada fallback ke teknisi pertama: tiket wajib diambil akun
  // teknisi aktif yang sebenarnya (admin wajib menyebut technicianId).
  const tech = validTechId
    ? db.prepare('SELECT id, area, is_active FROM technicians WHERE id = ?').get(validTechId)
    : null;
  if (!tech || Number(tech.is_active) === 0) {
    throw new Error('Teknisi tidak ditemukan atau tidak aktif.');
  }
  const ticket = db.prepare(`
    SELECT t.id, t.customer_id, t.status, t.technician_id, c.name as customer_name, c.area as customer_area 
    FROM tickets t 
    LEFT JOIN customers c ON t.customer_id = c.id 
    WHERE t.id = ?
  `).get(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (ticket.status !== 'open' || (ticket.technician_id && Number(ticket.technician_id) !== validTechId)) {
    throw new Error('Tiket sudah diambil oleh teknisi lain atau sudah selesai.');
  }
  if (ticket.customer_id && !canTechAccessCustomer(tech, { area: ticket.customer_area })) {
    throw new Error(`Tiket ini berada di wilayah "${ticket.customer_area || 'Tanpa Area'}", di luar wilayah tugas Anda (${tech.area}).`);
  }
  // Klaim atomik: hanya dari status open + belum pemilik lain.
  const claimed = db.prepare(`
    UPDATE tickets SET technician_id = ?, status = 'in_progress', updated_at = (NOW_LOCAL())
    WHERE id = ? AND status = 'open'
      AND (technician_id IS NULL OR technician_id = 0 OR technician_id = ?)
  `).run(validTechId, ticketId, validTechId);
  if (!claimed.changes) {
    throw new Error('Tiket sudah diambil oleh teknisi lain atau sudah selesai.');
  }
  return validTechId;
}

function updateTicketStatus(ticketId, techId, status, extraData = {}) {
  status = String(status || '').trim().toLowerCase();
  if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(status)) {
    throw new Error('Status tiket tidak valid.');
  }
  assertStockReportBeforeComplete(ticketId, status);
  const ticketRow = db.prepare(`
    SELECT t.id, t.technician_id, t.customer_id, c.area AS customer_area
    FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id WHERE t.id = ?
  `).get(ticketId);
  if (!ticketRow) throw new Error('Tiket tidak ditemukan.');
  if (techId) {
    const tech = db.prepare('SELECT id, area, is_active FROM technicians WHERE id = ?').get(Number(techId));
    if (!tech || Number(tech.is_active) === 0) throw new Error('Teknisi tidak ditemukan atau tidak aktif.');
    if (ticketRow.technician_id && Number(ticketRow.technician_id) !== Number(techId)) {
      throw new Error('Tiket milik teknisi lain.');
    }
    if (ticketRow.customer_id && !canTechAccessCustomer(tech, { area: ticketRow.customer_area })) {
      throw new Error('Tiket berada di luar wilayah tugas Anda.');
    }
  }
  const { notes, photos, photoMetadata } = extraData;
  
  // completed_at wajib stabil saat selesai: kunci dedupe WA laporan
  // selesai + scanner cadangan memakainya. Dulu jalur ini tidak
  // mengisinya sehingga dedupe memakai updated_at yang berubah tiap
  // retry (WA bisa dobel / scanner tidak melihat tiket selesai).
  const updates = ['status = ?', 'updated_at = (NOW_LOCAL())',
    `completed_at = CASE WHEN ? IN ('resolved','closed')
       THEN COALESCE(completed_at, (NOW_LOCAL())) ELSE NULL END`];
  const params = [status, status];
  
  if (techId) {
    updates.push('technician_id = COALESCE(technician_id, ?)');
    params.push(techId);
  }
  if (notes !== undefined) {
    updates.push('technician_notes = ?');
    params.push(notes);
  }
  if (photos !== undefined) {
    updates.push('photos = ?');
    params.push(photos);
  }
  if (photoMetadata !== undefined) {
    updates.push('photo_metadata = ?');
    params.push(photoMetadata);
  }
  
  params.push(ticketId);
  let sql = `UPDATE tickets SET ${updates.join(', ')} WHERE id = ?`;
  if (techId) {
    sql += ' AND (technician_id IS NULL OR technician_id = 0 OR technician_id = ?)';
    params.push(Number(techId));
  }
  const updated = db.prepare(sql).run(...params);
  if (!updated.changes) throw new Error('Tiket milik teknisi lain.');
}

// Admin helper
function getAllTechnicians() {
  return db.prepare('SELECT id, username, name, phone, area, is_active FROM technicians').all();
}

function createTechnician(data) {
  const stmt = db.prepare('INSERT INTO technicians (username, password, name, phone, area) VALUES (?, ?, ?, ?, ?)');
  return stmt.run(data.username, data.password, data.name, data.phone || '', data.area || '');
}

module.exports = {
  authenticate,
  getTechById,
  getTechAreaWhere,
  canTechAccessCustomer,
  getTechStats,
  getAssignedTickets,
  getOpenTickets,
  getResolvedTickets,
  takeTicket,
  updateTicketStatus,
  getAllTechnicians,
  createTechnician
};
