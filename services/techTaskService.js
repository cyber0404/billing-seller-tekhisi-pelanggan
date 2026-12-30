'use strict';
/* Halaman Tugas Teknisi (admin): mengawal tiket yang sama dengan
   Keluhan Pelanggan menurut SOP Teknisi WiFi. Isi keluhan konsumen
   tidak pernah diubah di sini; yang diatur hanya penugasan
   teknisi, prioritas, status, jadwal/jenis tugas umum (gerbang
   laporan stok + checklist SOP penyelesaian tetap berlaku). */
const db = require('../config/database');
const ticketSvc = require('./ticketService');
const sop = require('../utils/techTaskSop');
const { savedChecklistForTicket, configuredExtraLabels, checklistTemplateForTicket } = require('../utils/techSopChecklist');

function tableExists(name) {
  try {
    return !!db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch (_) { return false; }
}
function ticketColumns() {
  try { return new Set(db.prepare('PRAGMA table_info(tickets)').all().map(c => c.name)); }
  catch (_) { return new Set(); }
}
function parsePhotoList(raw) {
  let list = raw;
  if (typeof list === 'string') {
    if (!list.trim()) return [];
    try { list = JSON.parse(list); } catch (_) { list = [list]; }
  }
  if (!Array.isArray(list)) return [];
  return list.map(v => sop.safePhotoPath(
    typeof v === 'string' ? v : (v && (v.file_path || v.path || v.url))))
    .filter(Boolean);
}

function enrichTasks(tasks) {
  if (!tasks.length) return tasks;
  const ids = tasks.map(t => Number(t.id));
  const marks = ids.map(() => '?').join(',');
  const photosBy = new Map(); const materialsBy = new Map(); const eventsBy = new Map();
  if (tableExists('tech_ticket_photos')) {
    for (const p of db.prepare(
      `SELECT ticket_id, phase, file_path, captured_at, created_at, lat, lng
         FROM tech_ticket_photos WHERE ticket_id IN (${marks})
        ORDER BY created_at ASC, id ASC`).all(...ids)) {
      const safe = sop.safePhotoPath(p.file_path);
      if (!safe) continue;
      if (!photosBy.has(p.ticket_id)) photosBy.set(p.ticket_id, []);
      photosBy.get(p.ticket_id).push({ ...p, file_path: safe });
    }
  }
  if (tableExists('tech_ticket_materials')) {
    for (const m of db.prepare(
      `SELECT m.ticket_id, m.technician_id, m.quantity, m.unit, m.note,
              COALESCE(i.name, m.note, 'Bahan') AS item_name
         FROM tech_ticket_materials m
         LEFT JOIN inventory_items i ON i.id = m.item_id
        WHERE m.ticket_id IN (${marks}) ORDER BY m.id ASC`).all(...ids)) {
      if (!materialsBy.has(m.ticket_id)) materialsBy.set(m.ticket_id, []);
      materialsBy.get(m.ticket_id).push(m);
    }
  }
  if (tableExists('tech_ticket_events')) {
    for (const e of db.prepare(
      `SELECT ticket_id, technician_id, event_type, note, lat, lng, created_at
         FROM tech_ticket_events WHERE ticket_id IN (${marks})
        ORDER BY created_at ASC, id ASC`).all(...ids)) {
      if (!eventsBy.has(e.ticket_id)) eventsBy.set(e.ticket_id, []);
      eventsBy.get(e.ticket_id).push(e);
    }
  }
  let stockReportIds = new Set();
  try {
    const valid = require('./techStockReportService').validTicketStockReport;
    stockReportIds = new Set(ids.filter(id => { try { return valid(id); } catch (_) { return false; } }));
  } catch (_) {}
  const extraLabels = (() => { try { return configuredExtraLabels(); } catch (_) { return []; } })();

  for (const t of tasks) {
    const photos = photosBy.get(t.id) || [];
    t.before_photos = photos.filter(p => p.phase === 'before');
    t.after_photos = photos.filter(p => p.phase === 'after');
    t.other_photos = photos.filter(p => !['before', 'after'].includes(p.phase));
    t.before_photo_count = t.before_photos.length;
    t.after_photo_count = t.after_photos.length;
    t.customer_photo_list = parsePhotoList(t.customer_photos);
    t.legacy_photo_list = parsePhotoList(t.photos);
    t.materials = materialsBy.get(t.id) || [];
    t.events = eventsBy.get(t.id) || [];
    t.has_technician_evidence =
      t.events.some(e => e.technician_id) || t.materials.length > 0;
    const located = [...t.events].reverse()
      .find(e => sop.validLatLng(e.lat, e.lng)) ||
      [...photos].reverse().find(p => sop.validLatLng(p.lat, p.lng));
    t.last_lat = located ? Number(located.lat) : null;
    t.last_lng = located ? Number(located.lng) : null;
    t.has_stock_report = stockReportIds.has(Number(t.id));
    t.kind = sop.normalizeTaskKind(t.category, t);
    t.kind_label = sop.taskKindLabel(t.category, t);
    t.is_consumer = sop.isConsumerTicket(t);
    t.priority_key = sop.normalizePriority(t.priority);
    t.priority_label = sop.priorityLabel(t.priority);
    t.status_key = sop.normalizeStatus(t.status);
    t.status_label = ticketSvc.ticketStatusLabel(t.status);
    t.checklist_saved = !!String(t.checklist_json || '').trim();
    try {
      // Checklist sesuai jenis: keluhan 8+ekstra, umum 5.
      const saved = savedChecklistForTicket(t.checklist_json, t, extraLabels);
      t.checklist = saved.checklist.length ? saved.checklist
        : checklistTemplateForTicket(t, extraLabels);
      t.checklist_type = saved.checklistType;
    } catch (_) {
      t.checklist = checklistTemplateForTicket(t, extraLabels);
    }
    t.sop_report = sop.sopReportSummary(t);
  }
  return tasks;
}

function filterTasks(filters = {}) {
  const status = sop.normalizeStatus(filters.status || 'all');
  let tasks = ticketSvc.getAllTickets(
    (!status || status === 'all') ? null : status);
  const technicianId = sop.strictPositiveId(filters.technician_id, 'Teknisi');
  if (technicianId) tasks = tasks.filter(t => Number(t.technician_id) === technicianId);
  if (filters.unassigned === '1') {
    tasks = tasks.filter(t => !t.technician_id && sop.isActiveStatus(t.status));
  }
  const priority = String(filters.priority || '').trim();
  if (priority) {
    const wanted = sop.parsePriorityStrict(priority);
    tasks = tasks.filter(t => sop.normalizePriority(t.priority) === wanted);
  }
  const kind = String(filters.kind || '').trim().toLowerCase();
  if (kind) {
    if (!sop.TASK_KIND_KEYS.includes(kind)) throw new Error('Jenis tugas filter tidak valid.');
    tasks = tasks.filter(t => sop.normalizeTaskKind(t.category, t) === kind);
  }
  const q = String(filters.q || '').trim().toLowerCase();
  if (q) {
    tasks = tasks.filter(t => [t.id, t.customer_name, t.customer_phone,
      t.customer_address, t.subject, t.message, t.technician_name,
      sop.taskKindLabel(t.category, t), sop.priorityLabel(t.priority),
      ticketSvc.ticketStatusLabel(t.status), t.category]
      .some(v => String(v || '').toLowerCase().includes(q)));
  }
  return tasks;
}

function listTechTasksPage(filters = {}) {
  const all = filterTasks(filters);
  const perPage = Math.min(50, Math.max(5,
    parseInt(filters.per_page, 10) || 25));
  const pages = Math.max(1, Math.ceil(all.length / perPage));
  const page = Math.min(pages, Math.max(1, parseInt(filters.page, 10) || 1));
  const tasks = enrichTasks(all.slice((page - 1) * perPage, page * perPage));
  return { tasks, total: all.length, page, pages, perPage };
}
function listTechTasks(filters = {}) {
  return listTechTasksPage({ ...filters, page: 1, per_page: 50 }).tasks;
}

/* Statistik SELALU total semua tugas, bukan hasil filter. */
function techTaskStats() {
  const rows = ticketSvc.getAllTickets(null);
  const active = rows.filter(t => sop.isActiveStatus(t.status));
  let sopComplete = 0;
  // Kelengkapan SOP dihitung dari bukti nyata per tiket; daftar
  // halaman tetap ringan karena hanya 25 kartu yang dirender.
  const enriched = enrichTasks(rows.map(t => ({ ...t })));
  sopComplete = enriched.filter(t => t.sop_report && t.sop_report.complete).length;
  return {
    total: rows.length,
    active: active.length,
    unassigned: active.filter(t => !t.technician_id).length,
    urgent: active.filter(t => sop.normalizePriority(t.priority) === 'urgent').length,
    consumer: rows.filter(t => sop.isConsumerTicket(t)).length,
    general: rows.filter(t => !sop.isConsumerTicket(t)).length,
    sopComplete
  };
}

function assertTechnicianAssignable(technicianId, existing) {
  if (!technicianId) return;
  // Teknisi lama yang sudah terpasang boleh dipertahankan walau
  // kini nonaktif (tidak dilepas diam-diam); penugasan BARU ke
  // teknisi nonaktif ditolak.
  if (existing && Number(existing.technician_id || 0) === Number(technicianId)) {
    const row = db.prepare('SELECT id FROM technicians WHERE id = ?').get(technicianId);
    if (!row) throw new Error('Teknisi yang dipilih tidak ditemukan. Penugasan lama tidak diubah.');
    return;
  }
  ticketSvc.assertActiveTechnician(technicianId);
}

/* Atur penugasan/prioritas/status (+ jadwal/jenis tugas umum).
   Subjek, pesan, dan pelanggan keluhan konsumen tidak disentuh.
   Atomik: satu transaksi, gagal = tidak ada yang berubah. */
function updateTechTask(id, input = {}) {
  const ticketId = sop.strictPositiveId(id, 'Tugas');
  if (!ticketId) throw new Error('Tugas/tiket tidak ditemukan.');
  const run = db.transaction(() => {
    const existing = ticketSvc.getTicketById(ticketId);
    if (!existing) throw new Error('Tugas/tiket tidak ditemukan.');
    const beforeStatus = sop.normalizeStatus(existing.status);
    if (input.expected_updated_at &&
        String(input.expected_updated_at) !== String(existing.updated_at || '')) {
      throw new Error('Tugas ini baru diubah admin lain. Muat ulang halaman agar tidak menimpa perubahan terbaru.');
    }
    const status = input.status === undefined || String(input.status).trim() === ''
      ? beforeStatus : sop.normalizeStatus(input.status);
    if (beforeStatus === 'cancelled') {
      // Batal terminal: tidak bisa dihidupkan/diubah lagi dari
      // halaman tugas. Buat tugas baru bila pekerjaan dilanjutkan.
      const e = new Error('Tugas ini sudah dibatalkan dan tidak bisa dihidupkan atau diubah lagi. Buat tugas baru bila pekerjaan dilanjutkan.');
      e.statusCode = 409; e.code = 'TICKET_CANCELLED';
      throw e;
    }
    if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(status)) {
      throw new Error('Status tugas tidak valid: ' + input.status);
    }
    const technicianId = input.technician_id === undefined
      ? (existing.technician_id ? Number(existing.technician_id) : null)
      : sop.strictPositiveId(input.technician_id, 'Teknisi');
    assertTechnicianAssignable(technicianId, existing);
    const priority = sop.parsePriorityStrict(input.priority, existing.priority);
    // Buka lagi tugas selesai wajib alasan (anti WA selesai dobel
    // tanpa jejak); simpan tanpa perubahan bukan pembukaan ulang.
    const reopening = sop.isDoneStatus(beforeStatus) && !sop.isDoneStatus(status);
    const reopenReason = String(input.reopen_reason || '').trim();
    if (reopening && reopenReason.length < 5) {
      throw new Error('Membuka lagi tugas yang sudah selesai wajib alasan (minimal 5 karakter).');
    }
    // Jadwal/jenis hanya tugas umum; keluhan konsumen tidak diubah.
    const isConsumer = sop.isConsumerTicket(existing);
    let kind = sop.normalizeTaskKind(existing.category, existing);
    let scheduledAt = existing.scheduled_at || null;
    let scheduledPast = false;
    if (!isConsumer && input.kind !== undefined &&
        String(input.kind).trim() !== '') {
      const kindRaw = String(input.kind).trim().toLowerCase();
      if (!sop.TASK_KIND_KEYS.includes(kindRaw) || kindRaw === 'keluhan') {
        throw new Error('Jenis tugas tidak valid.');
      }
      kind = kindRaw;
    }
    if (!isConsumer && input.scheduled_at !== undefined) {
      const parsed = sop.parseScheduledAt(input.scheduled_at);
      scheduledAt = parsed.scheduledAt;
      scheduledPast = parsed.scheduledPast;
    }
    // Melepas teknisi saat sedang dikerjakan mengembalikan tugas
    // ke pool terbuka, bukan hilang dari daftar teknisi.
    const effectiveStatus = (!technicianId && status === 'in_progress')
      ? 'open' : status;
    const changed =
      effectiveStatus !== beforeStatus ||
      Number(technicianId || 0) !== Number(existing.technician_id || 0) ||
      priority !== sop.normalizePriority(existing.priority) ||
      kind !== sop.normalizeTaskKind(existing.category, existing) ||
      String(scheduledAt || '') !== String(existing.scheduled_at || '');
    const priorityChanged = priority !== sop.normalizePriority(existing.priority);
    const scheduleChanged = !isConsumer &&
      String(scheduledAt || '') !== String(existing.scheduled_at || '');
    if (!changed) {
      return { before: existing, after: existing, changed: false,
        reopening: false, reopenReason: '', scheduledPast: false,
        priorityChanged: false, scheduleChanged: false };
    }
    // Gerbang stok/checklist di ticketService; dalam transaksi
    // yang sama dengan prioritas/jadwal/jenis.
    ticketSvc.updateTicketStatus(ticketId, effectiveStatus, technicianId);
    const cols = ticketColumns();
    const sets = []; const values = [];
    if (cols.has('priority')) { sets.push('priority = ?'); values.push(priority); }
    if (!isConsumer && cols.has('category')) { sets.push('category = ?'); values.push(kind); }
    if (!isConsumer && cols.has('scheduled_at')) {
      sets.push('scheduled_at = ?'); values.push(scheduledAt);
    }
    if (!isConsumer && cols.has('due_at')) {
      sets.push('due_at = ?'); values.push(scheduledAt);
    }
    if (reopening && cols.has('checklist_json')) {
      // Bukti penyelesaian lama tidak dipakai ulang diam-diam:
      // checklist wajib dicentang ulang teknisi.
      sets.push("checklist_json = ''");
    }
    if (sets.length) {
      db.prepare(`UPDATE tickets SET ${sets.join(', ')}, updated_at = (NOW_LOCAL()) WHERE id = ?`)
        .run(...values, ticketId);
    }
    if (reopening) {
      // Penanda penyelesaian kedua: bahan lama yang sama tidak
      // dipotong lagi saat selesai ulang (techService).
      try {
        require('./techService').markTicketReopened(
          ticketId, reopenReason, technicianId);
      } catch (_) {}
    }
    return { before: existing, after: ticketSvc.getTicketById(ticketId),
      changed: true, reopening, reopenReason, scheduledPast,
      priorityChanged, scheduleChanged };
  });
  return run();
}

/* Tugas umum SOP tanpa pelanggan (customer_id NULL). Idempotent
   per client_request_id: klik dobel/retry tidak membuat dobel.
   Atomik: insert + kategori/prioritas/jadwal satu transaksi. */
function createGeneralTask(input = {}) {
  const data = sop.validateGeneralTaskInput(input);
  const run = db.transaction(() => {
    if (data.clientRequestId) {
      const cols0 = ticketColumns();
      if (cols0.has('client_ticket_id')) {
        const dup = db.prepare(
          `SELECT id FROM tickets WHERE source = 'admin-sop'
             AND client_ticket_id = ? ORDER BY id ASC LIMIT 1`)
          .get(data.clientRequestId);
        if (dup) {
          return { task: ticketSvc.getTicketById(dup.id), duplicate: true,
            scheduledPast: data.scheduledPast };
        }
      }
    }
    assertTechnicianAssignable(data.technicianId, null);
    const result = ticketSvc.createTicket(null, data.subject, data.message, {
      technicianId: data.technicianId,
      status: data.technicianId ? 'in_progress' : 'open'
    });
    const ticketId = Number(result.lastInsertRowid);
    const cols = ticketColumns();
    const sets = []; const values = [];
    if (cols.has('category')) { sets.push('category = ?'); values.push(data.kind); }
    if (cols.has('priority')) { sets.push('priority = ?'); values.push(data.priority); }
    if (cols.has('source')) { sets.push('source = ?'); values.push('admin-sop'); }
    if (cols.has('scheduled_at')) { sets.push('scheduled_at = ?'); values.push(data.scheduledAt); }
    if (cols.has('due_at')) { sets.push('due_at = ?'); values.push(data.scheduledAt); }
    if (cols.has('client_ticket_id') && data.clientRequestId) {
      sets.push('client_ticket_id = ?'); values.push(data.clientRequestId);
    }
    if (sets.length) {
      db.prepare(`UPDATE tickets SET ${sets.join(', ')}, updated_at = (NOW_LOCAL()) WHERE id = ?`)
        .run(...values, ticketId);
    }
    return { task: ticketSvc.getTicketById(ticketId), duplicate: false,
      scheduledPast: data.scheduledPast };
  });
  const out = run();
  // Kompatibilitas pemanggil lama yang mengira hasil = tiket.
  out.task.duplicate = out.duplicate;
  out.task.scheduledPast = out.scheduledPast;
  return out.task;
}

/* Batalkan tugas umum yang belum dikerjakan (bukan hapus riwayat
   keluhan konsumen). Status cancelled, bukti tetap tersimpan. */
function cancelGeneralTask(id, reason) {
  const ticketId = sop.strictPositiveId(id, 'Tugas');
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 5) {
    throw new Error('Alasan membatalkan tugas wajib diisi (minimal 5 karakter).');
  }
  const run = db.transaction(() => {
    const existing = ticketSvc.getTicketById(ticketId);
    if (!existing) throw new Error('Tugas/tiket tidak ditemukan.');
    if (sop.isConsumerTicket(existing)) {
      throw new Error('Keluhan konsumen tidak dibatalkan dari Tugas Teknisi; gunakan menu Keluhan Pelanggan.');
    }
    if (sop.normalizeStatus(existing.status) === 'cancelled') {
      return { before: existing, after: existing, changed: false };
    }
    if (sop.isDoneStatus(existing.status)) {
      throw new Error('Tugas yang sudah selesai tidak bisa dibatalkan.');
    }
    db.prepare(`UPDATE tickets SET status = 'cancelled',
      technician_notes = CASE WHEN TRIM(COALESCE(technician_notes,'')) = ''
        THEN ? ELSE technician_notes || ' | Batal: ' || ? END,
      updated_at = (NOW_LOCAL()) WHERE id = ?`)
      .run('Batal: ' + cleanReason.slice(0, 300), cleanReason.slice(0, 300), ticketId);
    return { before: existing, after: ticketSvc.getTicketById(ticketId), changed: true };
  });
  return run();
}

module.exports = { listTechTasks, listTechTasksPage, techTaskStats,
  updateTechTask, createGeneralTask, cancelGeneralTask };
