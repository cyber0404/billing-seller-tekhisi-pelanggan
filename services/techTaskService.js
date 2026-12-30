'use strict';
/* Halaman Tugas Teknisi (admin): mengawal tiket yang sama dengan
   Keluhan Pelanggan menurut SOP Teknisi WiFi. Isi keluhan konsumen
   tidak pernah diubah di sini; yang diatur hanya penugasan
   teknisi, prioritas, dan status (gerbang laporan stok + checklist
   SOP penyelesaian tetap berlaku lewat ticketService). */
const db = require('../config/database');
const ticketSvc = require('./ticketService');
const sop = require('../utils/techTaskSop');
const { savedSopChecklist, configuredExtraLabels, sopChecklistTemplate } = require('../utils/techSopChecklist');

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

function listTechTasks(filters = {}) {
  const status = String(filters.status || 'all').trim().toLowerCase();
  let tasks = ticketSvc.getAllTickets(status === 'all' ? null : status);
  const technicianId = parseInt(filters.technician_id, 10) || 0;
  if (technicianId) tasks = tasks.filter(t => Number(t.technician_id) === technicianId);
  if (filters.unassigned === '1') tasks = tasks.filter(t => !t.technician_id);
  const priority = String(filters.priority || '').trim().toLowerCase();
  if (priority) tasks = tasks.filter(t => sop.normalizePriority(t.priority) === priority);
  const kind = String(filters.kind || '').trim().toLowerCase();
  if (kind) tasks = tasks.filter(t => sop.normalizeTaskKind(t.category, t) === kind);
  const q = String(filters.q || '').trim().toLowerCase();
  if (q) {
    tasks = tasks.filter(t => [t.id, t.customer_name, t.customer_phone,
      t.subject, t.message, t.technician_name]
      .some(v => String(v || '').toLowerCase().includes(q)));
  }
  if (!tasks.length) return tasks;

  const ids = tasks.map(t => Number(t.id));
  const marks = ids.map(() => '?').join(',');
  const photosBy = new Map(); const materialsBy = new Map(); const eventsBy = new Map();
  if (tableExists('tech_ticket_photos')) {
    for (const p of db.prepare(
      `SELECT ticket_id, phase, file_path, captured_at, created_at, lat, lng
         FROM tech_ticket_photos WHERE ticket_id IN (${marks})
        ORDER BY created_at ASC, id ASC`).all(...ids)) {
      if (!photosBy.has(p.ticket_id)) photosBy.set(p.ticket_id, []);
      photosBy.get(p.ticket_id).push(p);
    }
  }
  if (tableExists('tech_ticket_materials')) {
    for (const m of db.prepare(
      `SELECT m.ticket_id, m.quantity, m.unit, m.note,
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
      `SELECT ticket_id, event_type, note, lat, lng, created_at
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
    t.materials = materialsBy.get(t.id) || [];
    t.events = eventsBy.get(t.id) || [];
    const located = [...t.events].reverse().find(e => e.lat != null && e.lng != null)
      || [...photos].reverse().find(p => p.lat != null && p.lng != null);
    t.last_lat = located ? located.lat : null;
    t.last_lng = located ? located.lng : null;
    t.has_stock_report = stockReportIds.has(Number(t.id));
    try {
      t.checklist = savedSopChecklist(t.checklist_json, extraLabels).checklist || [];
      if (!t.checklist.length) {
        t.checklist = [...sopChecklistTemplate(),
          ...extraLabels.map(label => ({ label, done: false }))];
      }
    } catch (_) { t.checklist = sopChecklistTemplate(); }
    t.kind = sop.normalizeTaskKind(t.category, t);
    t.kind_label = sop.taskKindLabel(t.category, t);
    t.is_consumer = sop.isConsumerTicket(t);
    t.priority_label = sop.priorityLabel(t.priority);
    t.status_label = ticketSvc.ticketStatusLabel(t.status);
    t.sop_report = sop.sopReportSummary(t);
  }
  return tasks;
}

function techTaskStats(tasks) {
  const list = tasks || [];
  const active = list.filter(t => ['open', 'in_progress', 'pending']
    .includes(String(t.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_')));
  return {
    total: list.length,
    active: active.length,
    unassigned: active.filter(t => !t.technician_id).length,
    urgent: active.filter(t => sop.normalizePriority(t.priority) === 'urgent').length,
    consumer: list.filter(t => t.is_consumer).length,
    general: list.filter(t => !t.is_consumer).length,
    sopComplete: list.filter(t => t.sop_report && t.sop_report.complete).length
  };
}

// Atur penugasan/prioritas/status saja. Subjek, pesan, dan pelanggan
// keluhan konsumen tidak disentuh sama sekali.
function updateTechTask(id, input = {}) {
  const ticketId = parseInt(id, 10);
  const existing = ticketSvc.getTicketById(ticketId);
  if (!existing) throw new Error('Tugas/tiket tidak ditemukan.');
  const status = String(input.status || existing.status || '').trim().toLowerCase();
  const technicianId = input.technician_id === undefined ? undefined
    : ((input.technician_id && parseInt(input.technician_id, 10) > 0)
      ? parseInt(input.technician_id, 10) : null);
  const priority = sop.normalizePriority(input.priority || existing.priority);
  // Status+penugasan dulu (gerbang stok/checklist di ticketService):
  // bila ditolak, prioritas lama juga tidak berubah.
  ticketSvc.updateTicketStatus(ticketId, status, technicianId);
  const cols = ticketColumns();
  if (cols.has('priority')) {
    db.prepare('UPDATE tickets SET priority = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
      .run(priority, ticketId);
  }
  return { before: existing, after: ticketSvc.getTicketById(ticketId) };
}

// Tugas umum SOP (cek jalur, pemeliharaan, stok, dll) tanpa
// pelanggan. Keluhan konsumen tetap dibuat dari menu keluhan.
function createGeneralTask(input = {}) {
  const data = sop.validateGeneralTaskInput(input);
  if (data.technicianId &&
      !db.prepare('SELECT id FROM technicians WHERE id = ?').get(data.technicianId)) {
    throw new Error('Teknisi yang dipilih tidak ditemukan.');
  }
  const result = ticketSvc.createTicket(0, data.subject, data.message, {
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
  if (sets.length) {
    db.prepare(`UPDATE tickets SET ${sets.join(', ')}, updated_at = (NOW_LOCAL()) WHERE id = ?`)
      .run(...values, ticketId);
  }
  return ticketSvc.getTicketById(ticketId);
}

module.exports = { listTechTasks, techTaskStats, updateTechTask, createGeneralTask };
