const db = require('../config/database');
const { cleanPersonName } = require('./adminService');
const techTaskSop = require('../utils/techTaskSop');

// Nama teknisi/pelanggan lama bisa tersimpan terkuotasi literal
// (mis. '"Budi"'); tampilkan bersih tanpa mengubah data tersimpan.
function cleanTicketNames(row) {
  if (!row) return row;
  if (row.technician_name) row.technician_name = cleanPersonName(row.technician_name);
  if (row.customer_name) row.customer_name = cleanPersonName(row.customer_name);
  return row;
}
const cleanTicketRows = (rows) => (rows || []).map(cleanTicketNames);

// Definisi aktif teknisi sama techService (legacy 'aktif'/NULL aktif).
function technicianIsActive(v) {
  if (v === null || v === undefined) return true;
  return v === true || v === 1 ||
    ['1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t']
      .includes(String(v ?? '').trim().toLowerCase());
}
function assertActiveTechnician(technicianId) {
  const row = db.prepare('SELECT id, is_active FROM technicians WHERE id = ?')
    .get(technicianId);
  if (!row) throw new Error('Teknisi yang dipilih tidak ditemukan. Penugasan lama tidak diubah.');
  if (!technicianIsActive(row.is_active)) {
    throw new Error('Teknisi yang dipilih sudah nonaktif. Pilih teknisi aktif; penugasan lama tidak diubah.');
  }
  return row;
}

// Pengaman terakhir di lapisan service: tiket teknisi (perbaikan/
// pemasangan) tidak boleh berubah menjadi selesai sebelum laporan stok
// sah masuk, dari pintu mana pun fungsi ini dipanggil.
function assertStockReportBeforeComplete(ticketId, nextStatus, nextTechnicianId) {
  const finalStatus = techTaskSop.normalizeStatus(nextStatus);
  if (!['resolved', 'closed'].includes(finalStatus)) return;
  const gateCols = new Set(db.prepare('PRAGMA table_info(tickets)').all().map(c => c.name));
  const ticket = db.prepare(`SELECT id, status, technician_id, checklist_json,
    ${gateCols.has('customer_id') ? 'customer_id' : 'NULL AS customer_id'},
    ${gateCols.has('category') ? 'category' : "'' AS category"},
    ${gateCols.has('source') ? 'source' : "'' AS source"}
    FROM tickets WHERE id = ?`).get(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (techTaskSop.isDoneStatus(ticket.status)) return;
  // Audit 21 #5: melepas teknisi sambil menyelesaikan tidak
  // melewati stok/checklist. Tiket yang pernah/sedang
  // ditugaskan (teknisi lama) atau ditugaskan pada update ini
  // (teknisi baru) tetap wajib; hanya tiket yang tidak pernah
  // ditugaskan yang boleh ditutup admin tanpa gerbang teknisi.
  let technicianId = ticket.technician_id || nextTechnicianId;
  if (!technicianId) {
    // Sudah dilepas pada update sebelumnya tetapi pernah
    // dikerjakan teknisi (event/bahan tercatat): tetap wajib.
    try {
      const evidence = db.prepare(
        `SELECT 1 AS x FROM tech_ticket_events WHERE ticket_id = ?
           AND technician_id IS NOT NULL
         UNION ALL
         SELECT 1 AS x FROM tech_ticket_materials WHERE ticket_id = ?
         LIMIT 1`).get(ticket.id, ticket.id);
      if (evidence) technicianId = -1;
    } catch (_) {}
  }
  if (!technicianId) return;
  // Keputusan Imam: teknisi TANPA take foto. Screenshot RX/speedtest
  // tidak lagi mengunci penyelesaian; konfirmasi barang/laporan stok
  // simpel tanpa kamera yang wajib.
  // v194: Cek Jalur/Cek Gangguan tanpa stok tidak ditanya barang.
  const stockReq = require('../utils/gudangV194Policy')
    .taskStockRequirement(ticket.category, ticket);
  const valid = stockReq.askStock
    ? require('./techStockReportService').validTicketStockReport(ticket.id)
    : true;
  if (!valid) {
    throw new Error('Tiket teknisi belum bisa diselesaikan: ' + stockReq.message);
  }
  // Checklist sesuai jenis, SATU definisi admin = APK
  // (anomali teknisi 31 Des): berpelanggan (keluhan/perbaikan/
  // pemasangan) wajib checklist pelanggan 8 + ekstra; tanpa
  // pelanggan wajib checklist umum 5. Dulu admin bisa
  // menyelesaikan tugas umum tanpa checklist apa pun walau APK
  // mewajibkannya, dan perbaikan berpelanggan lolos checklist
  // pelanggan. Laporan stok tetap wajib di atas.
  const sop = require('../utils/techSopChecklist');
  sop.assertSavedChecklistForTicketComplete(
    ticket.checklist_json, ticket, sop.configuredExtraLabels());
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
    // Audit42 #1: filter selesai/ditutup mencakup legacy
    // done/completed/selesai/ditutup + kapital/spasi.
    const wanted = techTaskSop.normalizeStatus(status);
    if (wanted === 'resolved') {
      query += ` WHERE LOWER(TRIM(COALESCE(t.status,''))) IN ('resolved','done','completed','selesai') ORDER BY datetime(t.created_at) DESC, t.id DESC`;
      return cleanTicketRows(db.prepare(query).all());
    }
    if (wanted === 'closed') {
      query += ` WHERE LOWER(TRIM(COALESCE(t.status,''))) IN ('closed','ditutup') ORDER BY datetime(t.created_at) DESC, t.id DESC`;
      return cleanTicketRows(db.prepare(query).all());
    }
    query += ` WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') = ? ORDER BY datetime(t.created_at) DESC, t.id DESC`;
    return cleanTicketRows(db.prepare(query).all(wanted.replace(/[\s-]+/g, '_')));
  }

  query += ` ORDER BY CASE WHEN LOWER(TRIM(COALESCE(t.status,''))) = 'open' THEN 1 WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') = 'in_progress' THEN 2 WHEN LOWER(TRIM(COALESCE(t.status,''))) = 'pending' THEN 3 ELSE 4 END, datetime(t.created_at) DESC, t.id DESC`;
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
  // Pelanggan kosong/0 = tugas umum NULL (bukan pelanggan 0).
  // ID rusak (abc, 3abc, negatif, pelanggan terhapus) ditolak
  // dengan pesan manusiawi, bukan FOREIGN KEY mentah.
  let custId = null;
  if (!(customerId === null || customerId === undefined ||
        String(customerId).trim() === '' || String(customerId).trim() === '0')) {
    custId = techTaskSop.strictPositiveId(customerId, 'Pelanggan');
    if (!db.prepare('SELECT id FROM customers WHERE id = ?').get(custId)) {
      throw new Error('Pelanggan yang dipilih tidak ditemukan (mungkin sudah dihapus). Tiket tidak dibuat.');
    }
  }
  const techId = techTaskSop.strictPositiveId(technicianId, 'Teknisi');
  if (techId) assertActiveTechnician(techId);
  const initialStatus = techTaskSop.normalizeStatus(
    status || (techId ? 'in_progress' : 'open'));
  if (!['open', 'in_progress', 'pending'].includes(initialStatus)) {
    throw new Error('Tiket baru tidak bisa langsung selesai: teknisi wajib mengerjakan dan mengirim laporan stok dulu (ada bahan terpakai atau tidak pakai bahan).');
  }
  const cleanSubject = String(subject || '').trim();
  const cleanMessage = String(message || '').trim();
  if (!cleanSubject) throw new Error('Judul/subjek tiket wajib diisi.');
  if (cleanSubject.length > 200) throw new Error('Judul/subjek tiket maksimal 200 karakter.');
  if (!cleanMessage) throw new Error('Detail pesan tiket wajib diisi.');
  if (cleanMessage.length > 4000) throw new Error('Detail pesan tiket maksimal 4000 karakter.');

  return db.prepare(`
    INSERT INTO tickets (customer_id, subject, message, status, technician_id, customer_photos, customer_photo_metadata, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()), (NOW_LOCAL()))
  `).run(
    custId,
    cleanSubject,
    cleanMessage,
    initialStatus,
    techId,
    customerPhotos || '',
    customerPhotoMetadata || ''
  );
}

const TICKET_STATUSES = ['open', 'in_progress', 'pending', 'resolved', 'closed'];
function updateTicketStatus(id, status, technicianId = undefined) {
  const finalStatus = techTaskSop.normalizeStatus(status);
  if (!String(status || '').trim()) throw new Error('Status tiket wajib dipilih. Status lama tidak diubah.');
  if (!TICKET_STATUSES.includes(finalStatus)) {
    throw new Error('Status tiket tidak valid: ' + status);
  }
  const ticketId = techTaskSop.strictPositiveId(id, 'Tiket');
  const existingTicket = db.prepare('SELECT id, status FROM tickets WHERE id = ?').get(ticketId);
  if (!existingTicket) throw new Error('Tiket tidak ditemukan.');
  let techId = undefined;
  if (technicianId !== undefined) {
    techId = techTaskSop.strictPositiveId(technicianId, 'Teknisi');
    if (techId) assertActiveTechnician(techId);
  }
  assertStockReportBeforeComplete(ticketId, finalStatus, techId);
  status = finalStatus;
  // completed_at lama dipertahankan pada retry selesai legacy
  // (done/selesai) agar WA selesai tidak terkirim ulang.
  if (techId !== undefined) {
    return db.prepare(`
      UPDATE tickets
      SET status = ?, technician_id = ?,
          completed_at = CASE WHEN ? IN ('resolved','closed')
            THEN COALESCE(NULLIF(TRIM(completed_at), ''), (NOW_LOCAL())) ELSE NULL END,
          updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(status, techId, status, ticketId);
  }
  return db.prepare(`
    UPDATE tickets
    SET status = ?,
        completed_at = CASE WHEN ? IN ('resolved','closed')
          THEN COALESCE(NULLIF(TRIM(completed_at), ''), (NOW_LOCAL())) ELSE NULL END,
        updated_at = (NOW_LOCAL())
    WHERE id = ?
  `).run(status, status, ticketId);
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
  pending: 'Menunggu', resolved: 'Selesai', done: 'Selesai',
  completed: 'Selesai', selesai: 'Selesai',
  closed: 'Ditutup', ditutup: 'Ditutup'
};
function ticketStatusLabel(status) {
  return TICKET_STATUS_LABELS[techTaskSop.normalizeStatus(status)] || 'Status tidak dikenal';
}
function getTicketStats() {
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='open' THEN 1 ELSE 0 END) AS open,
      SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_')='in_progress' THEN 1 ELSE 0 END) AS inProgress,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('resolved','done','completed','selesai') THEN 1 ELSE 0 END) AS resolved,
      SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('closed','ditutup') THEN 1 ELSE 0 END) AS closed,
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
  technicianIsActive,
  assertActiveTechnician,
  TICKET_STATUS_LABELS,
  TICKET_STATUSES
};
