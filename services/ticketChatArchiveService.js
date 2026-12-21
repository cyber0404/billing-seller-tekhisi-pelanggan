'use strict';
/**
 * Arsip chat per tiket.
 *
 * Chat aplikasi yang terikat ticket_id dikumpulkan menjadi satu arsip yang
 * bisa dicari admin, diekspor sebagai transkrip, dan di-snapshot agar tetap
 * utuh walau tiket selesai atau kemudian dihapus (FK chat lama memakai
 * ON DELETE SET NULL, jadi tanpa snapshot kaitan ke tiket bisa hilang).
 * Sumber utama: tech_chat_messages. Bila tabel chat pelanggan per tiket
 * tersedia, tabel itu ikut dibaca secara dinamis tanpa mengubah skema lain.
 */
const crypto = require('crypto');

const OPTIONAL_SOURCES = [
  'ticket_chat_messages',
  'tech_customer_chat_messages',
  'customer_ticket_chat_messages',
  'ticket_customer_chat_messages'
];

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch (_) { return false; }
}
function columnsOf(db, name) {
  try { return db.prepare(`PRAGMA table_info(${name})`).all().map(c => c.name); }
  catch (_) { return []; }
}
function pick(row, names, fallback = '') {
  for (const n of names) if (row && row[n] !== undefined && row[n] !== null && row[n] !== '') return row[n];
  return fallback;
}
function normalizeMessage(row, source) {
  return {
    id: Number(row.id) || 0,
    source,
    ticket_id: Number(pick(row, ['ticket_id'], 0)) || null,
    technician_id: Number(pick(row, ['technician_id'], 0)) || null,
    customer_id: Number(pick(row, ['customer_id'], 0)) || null,
    sender_role: String(pick(row, ['sender_role', 'sender_type', 'role'], 'unknown')),
    sender_id: Number(pick(row, ['sender_id'], 0)) || 0,
    sender_name: String(pick(row, ['sender_name', 'sender', 'name'], '') || ''),
    message: String(pick(row, ['message', 'message_text', 'text', 'body'], '') || ''),
    attachment_path: String(pick(row, ['attachment_path', 'attachment', 'file_path'], '') || ''),
    created_at: String(pick(row, ['created_at', 'sent_at'], '') || '')
  };
}
function readSource(db, table, ticketId) {
  if (!tableExists(db, table)) return [];
  const cols = columnsOf(db, table);
  if (!cols.includes('ticket_id')) return [];
  const rows = db.prepare(`SELECT * FROM ${table} WHERE ticket_id = ? ORDER BY id ASC`).all(ticketId);
  return rows.map(r => normalizeMessage(r, table));
}
function collectMessages(db, ticketId) {
  const all = [
    ...readSource(db, 'tech_chat_messages', ticketId),
    ...OPTIONAL_SOURCES.flatMap(t => readSource(db, t, ticketId))
  ];
  // Urut waktu, lalu sumber/id agar stabil.
  all.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
    || a.source.localeCompare(b.source) || a.id - b.id);
  return all;
}
function ensureArchiveTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_chat_archives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL UNIQUE,
      ticket_subject TEXT DEFAULT '',
      customer_name TEXT DEFAULT '',
      technician_name TEXT DEFAULT '',
      ticket_status TEXT DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      first_message_at TEXT DEFAULT '',
      last_message_at TEXT DEFAULT '',
      transcript_json TEXT NOT NULL DEFAULT '[]',
      transcript_hash TEXT NOT NULL DEFAULT '',
      archived_by TEXT DEFAULT '',
      archived_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_archives_updated
      ON ticket_chat_archives(updated_at DESC);
  `);
}
function ticketInfo(db, ticketId) {
  if (!tableExists(db, 'tickets')) return null;
  const cols = columnsOf(db, 'tickets');
  const hasCustomer = tableExists(db, 'customers') && cols.includes('customer_id');
  const hasTech = tableExists(db, 'technicians') && cols.includes('technician_id');
  const row = db.prepare(`
    SELECT t.*${hasCustomer ? ', c.name AS customer_name' : ", '' AS customer_name"}
           ${hasTech ? ', tech.name AS technician_name' : ", '' AS technician_name"}
    FROM tickets t
    ${hasCustomer ? 'LEFT JOIN customers c ON c.id = t.customer_id' : ''}
    ${hasTech ? 'LEFT JOIN technicians tech ON tech.id = t.technician_id' : ''}
    WHERE t.id = ?`).get(ticketId);
  return row || null;
}
function snapshotRow(db, ticketId) {
  ensureArchiveTable(db);
  return db.prepare('SELECT * FROM ticket_chat_archives WHERE ticket_id = ?').get(ticketId) || null;
}
function parseTranscript(row) {
  if (!row) return [];
  try { const v = JSON.parse(row.transcript_json || '[]'); return Array.isArray(v) ? v : []; }
  catch (_) { return []; }
}
function hashMessages(messages) {
  return crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}

/** Snapshot arsip tiket (idempotent: isi sama tidak mengubah hash). */
function archiveTicketChat(db, ticketId, opts = {}) {
  const id = Number(ticketId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('ticketId tidak valid.');
  ensureArchiveTable(db);
  const ticket = ticketInfo(db, id);
  const previous = snapshotRow(db, id);
  if (!ticket && !previous) throw new Error('Tiket tidak ditemukan.');
  const live = collectMessages(db, id);
  // Bila tiket sudah dihapus dan chat live kehilangan ticket_id, snapshot
  // lama dipertahankan apa adanya, tidak ditimpa kosong.
  const messages = live.length ? live : parseTranscript(previous);
  const hash = hashMessages(messages);
  db.prepare(`
    INSERT INTO ticket_chat_archives
      (ticket_id, ticket_subject, customer_name, technician_name, ticket_status,
       message_count, first_message_at, last_message_at, transcript_json,
       transcript_hash, archived_by, archived_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()), (NOW_LOCAL()))
    ON CONFLICT(ticket_id) DO UPDATE SET
      ticket_subject = excluded.ticket_subject,
      customer_name = excluded.customer_name,
      technician_name = excluded.technician_name,
      ticket_status = excluded.ticket_status,
      message_count = excluded.message_count,
      first_message_at = excluded.first_message_at,
      last_message_at = excluded.last_message_at,
      transcript_json = excluded.transcript_json,
      transcript_hash = excluded.transcript_hash,
      archived_by = excluded.archived_by,
      updated_at = (NOW_LOCAL())
  `).run(
    id,
    String(ticket?.subject || previous?.ticket_subject || ''),
    String(ticket?.customer_name || previous?.customer_name || ''),
    String(ticket?.technician_name || previous?.technician_name || ''),
    String(ticket?.status || previous?.ticket_status || ''),
    messages.length,
    messages[0]?.created_at || '',
    messages[messages.length - 1]?.created_at || '',
    JSON.stringify(messages),
    hash,
    String(opts.archivedBy || 'Admin').slice(0, 120)
  );
  return getTicketChatArchive(db, id, { includeAll: true });
}

/** Ambil arsip satu tiket; chat live digabung dengan snapshot lama. */
function getTicketChatArchive(db, ticketId, opts = {}) {
  const id = Number(ticketId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('ticketId tidak valid.');
  const ticket = ticketInfo(db, id);
  const snap = snapshotRow(db, id);
  if (!ticket && !snap) throw new Error('Tiket tidak ditemukan.');
  const live = collectMessages(db, id);
  const saved = parseTranscript(snap);
  const seen = new Set();
  const merged = [];
  for (const m of [...saved, ...live]) {
    const key = `${m.source}:${m.id}:${m.created_at}:${m.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(m);
  }
  merged.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
    || String(a.source).localeCompare(String(b.source)) || a.id - b.id);
  const q = String(opts.search || '').trim().toLowerCase();
  const filtered = q
    ? merged.filter(m => `${m.sender_name} ${m.sender_role} ${m.message}`.toLowerCase().includes(q))
    : merged;
  const limit = opts.includeAll ? filtered.length
    : Math.min(1000, Math.max(1, Number(opts.limit) || 500));
  const offset = Math.max(0, Number(opts.offset) || 0);
  return {
    ticket: ticket ? {
      id: ticket.id, subject: ticket.subject || '', status: ticket.status || '',
      customer_id: ticket.customer_id || null, customer_name: ticket.customer_name || '',
      technician_id: ticket.technician_id || null, technician_name: ticket.technician_name || '',
      created_at: ticket.created_at || '', updated_at: ticket.updated_at || ''
    } : {
      id, subject: snap.ticket_subject || '', status: snap.ticket_status || 'terhapus',
      customer_name: snap.customer_name || '', technician_name: snap.technician_name || '',
      created_at: '', updated_at: ''
    },
    archived: Boolean(snap),
    archived_at: snap?.archived_at || null,
    archived_by: snap?.archived_by || '',
    transcript_hash: snap?.transcript_hash || hashMessages(merged),
    total_messages: merged.length,
    filtered_messages: filtered.length,
    first_message_at: merged[0]?.created_at || '',
    last_message_at: merged[merged.length - 1]?.created_at || '',
    messages: filtered.slice(offset, offset + limit)
  };
}

/** Daftar arsip per tiket untuk admin (termasuk tiket yang belum di-snapshot). */
function listTicketChatArchives(db, opts = {}) {
  ensureArchiveTable(db);
  const q = String(opts.search || '').trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
  const rows = [];
  if (tableExists(db, 'tickets')) {
    const sources = ['tech_chat_messages', ...OPTIONAL_SOURCES]
      .filter(t => tableExists(db, t) && columnsOf(db, t).includes('ticket_id'));
    if (sources.length) {
      const hasCustomer = tableExists(db, 'customers');
      const hasTech = tableExists(db, 'technicians');
      const countExpr = sources.map(t =>
        `(SELECT COUNT(*) FROM ${t} m WHERE m.ticket_id = t.id)`).join(' + ');
      const firstExpr = sources.map(t =>
        `(SELECT MIN(created_at) FROM ${t} m WHERE m.ticket_id = t.id)`).join(', ');
      const lastExpr = sources.map(t =>
        `(SELECT MAX(created_at) FROM ${t} m WHERE m.ticket_id = t.id)`).join(', ');
      const existsExpr = sources.map(t =>
        `EXISTS (SELECT 1 FROM ${t} m WHERE m.ticket_id = t.id)`).join(' OR ');
      rows.push(...db.prepare(`
        SELECT t.id AS ticket_id, t.subject AS ticket_subject, t.status AS ticket_status,
               ${hasCustomer ? 'c.name' : "''"} AS customer_name,
               ${hasTech ? 'tech.name' : "''"} AS technician_name,
               (${countExpr}) AS message_count,
               (SELECT MIN(v) FROM (SELECT ${firstExpr} AS v)) AS first_message_at,
               (SELECT MAX(v) FROM (SELECT ${lastExpr} AS v)) AS last_message_at,
               a.archived_at, a.archived_by
        FROM tickets t
        ${hasCustomer ? 'LEFT JOIN customers c ON c.id = t.customer_id' : ''}
        ${hasTech ? 'LEFT JOIN technicians tech ON tech.id = t.technician_id' : ''}
        LEFT JOIN ticket_chat_archives a ON a.ticket_id = t.id
        WHERE ${existsExpr}
        ORDER BY last_message_at DESC`).all());
    }
  }
  const known = new Set(rows.map(r => Number(r.ticket_id)));
  for (const a of db.prepare('SELECT * FROM ticket_chat_archives ORDER BY updated_at DESC').all()) {
    if (known.has(Number(a.ticket_id))) continue;
    rows.push({
      ticket_id: a.ticket_id, ticket_subject: a.ticket_subject,
      ticket_status: a.ticket_status, customer_name: a.customer_name,
      technician_name: a.technician_name, message_count: a.message_count,
      first_message_at: a.first_message_at, last_message_at: a.last_message_at,
      archived_at: a.archived_at, archived_by: a.archived_by
    });
  }
  return rows
    .filter(r => !q || `${r.ticket_id} ${r.ticket_subject} ${r.customer_name} ${r.technician_name}`
      .toLowerCase().includes(q))
    .slice(0, limit)
    .map(r => ({ ...r, archived: Boolean(r.archived_at) }));
}

function roleLabel(role) {
  return { tech: 'Teknisi', admin: 'Admin', customer: 'Pelanggan', pelanggan: 'Pelanggan' }[role] || role || 'Pengirim';
}
function formatTranscript(archive) {
  const t = archive.ticket || {};
  const lines = [
    'ARSIP CHAT PER TIKET — Gobes Net',
    `Tiket: #${t.id} ${t.subject || ''}`.trim(),
    `Pelanggan: ${t.customer_name || '-'}`,
    `Teknisi: ${t.technician_name || '-'}`,
    `Status tiket: ${t.status || '-'}`,
    `Jumlah pesan: ${archive.total_messages}`,
    `Hash transkrip: ${archive.transcript_hash}`,
    ''
  ];
  if (!archive.messages.length) lines.push('(Belum ada chat pada tiket ini.)');
  for (const m of archive.messages) {
    const who = m.sender_name || roleLabel(m.sender_role);
    lines.push(`[${m.created_at || '-'}] ${who} (${roleLabel(m.sender_role)}): ${m.message}`);
    if (m.attachment_path) lines.push(`  Lampiran: ${m.attachment_path}`);
  }
  lines.push('', 'Created by Cyber 004');
  return lines.join('\n') + '\n';
}

module.exports = {
  ensureArchiveTable, collectMessages, archiveTicketChat,
  getTicketChatArchive, listTicketChatArchives, formatTranscript
};
