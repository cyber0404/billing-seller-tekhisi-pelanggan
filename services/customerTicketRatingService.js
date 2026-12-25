'use strict';
/**
 * Penilaian pelanggan sesudah tiket selesai.
 *
 * Aturan anti manipulasi:
 * - hanya pelanggan pemilik tiket yang boleh menilai;
 * - tiket wajib sudah resolved/closed;
 * - satu tiket hanya satu penilaian, kiriman ulang tidak mengubah nilai;
 * - nilai rendah (1-2) wajib alasan agar admin bisa menindaklanjuti.
 * Teknisi/admin tidak memakai service ini untuk mengisi atas nama pelanggan.
 */
const db = require('../config/database');

let schemaReady = false;
function ensureSchema() {
  if (schemaReady) return;
  const ticketCols = db.prepare('PRAGMA table_info(tickets)').all();
  if (ticketCols.length) {
    const add = (name, definition) => {
      if (!ticketCols.some(c => c.name === name)) {
        db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${definition}`);
      }
    };
    add('rating_stars', 'INTEGER');
    add('rating_comment', "TEXT DEFAULT ''");
    add('rated_at', 'DATETIME');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS tech_ticket_ratings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      stars INTEGER NOT NULL,
      comment TEXT DEFAULT '',
      rated_by TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_tech_ratings_tech
      ON tech_ticket_ratings(technician_id, created_at);
  `);
  schemaReady = true;
}

function ratingError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  return err;
}

function cleanComment(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
}

function parseStars(value) {
  const stars = Number(value);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
    throw ratingError(400, 'Bintang penilaian harus 1 sampai 5.');
  }
  return stars;
}

function getRating(ticketId) {
  ensureSchema();
  return db.prepare('SELECT * FROM tech_ticket_ratings WHERE ticket_id = ?')
    .get(Number(ticketId)) || null;
}

function latestRateableTicket(customerId) {
  ensureSchema();
  return db.prepare(`
    SELECT t.*, tech.name AS technician_name
    FROM tickets t
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    LEFT JOIN tech_ticket_ratings r ON r.ticket_id = t.id
    WHERE t.customer_id = ?
      AND LOWER(TRIM(COALESCE(t.status, ''))) IN ('resolved', 'closed', 'done', 'completed', 'selesai', 'ditutup')
      AND r.id IS NULL
    ORDER BY COALESCE(t.completed_at, t.updated_at, t.created_at) DESC, t.id DESC
    LIMIT 1
  `).get(Number(customerId)) || null;
}

function submitCustomerRating({ customerId, ticketId, stars, comment = '', source = 'customer_portal' } = {}) {
  ensureSchema();
  const custId = Number(customerId);
  const tid = Number(ticketId);
  if (!Number.isInteger(custId) || custId <= 0) {
    throw ratingError(401, 'Login pelanggan diperlukan untuk memberi penilaian.');
  }
  if (!Number.isInteger(tid) || tid <= 0) {
    throw ratingError(400, 'Tiket yang dinilai tidak valid.');
  }
  const value = parseStars(stars);
  const note = cleanComment(comment);
  if (value <= 2 && note.length < 5) {
    throw ratingError(400, 'Untuk penilaian 1-2 bintang, mohon tulis alasannya agar admin bisa menindaklanjuti.');
  }
  const ratedBy = ['customer_portal', 'customer_api', 'customer_whatsapp'].includes(source)
    ? source : 'customer_portal';

  const run = db.transaction(() => {
    const ticket = db.prepare(`
      SELECT t.*, c.name AS customer_name, tech.name AS technician_name
      FROM tickets t
      LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE t.id = ?
    `).get(tid);
    if (!ticket || Number(ticket.customer_id) !== custId) {
      // Jangan bocorkan tiket pelanggan lain.
      throw ratingError(404, 'Tiket tidak ditemukan untuk akun Anda.');
    }
    if (!['resolved','closed','done','completed','selesai','ditutup'].includes(String(ticket.status || '').trim().toLowerCase())) {
      throw ratingError(409, 'Penilaian hanya bisa diberikan sesudah tiket selesai dikerjakan.');
    }

    const existing = getRating(tid);
    if (existing) {
      // Selaraskan kolom ringkas tiket bila data lama belum sinkron,
      // tetapi nilai pertama tidak boleh diubah oleh kiriman berikutnya.
      db.prepare(`
        UPDATE tickets
        SET rating_stars = ?, rating_comment = ?, rated_at = COALESCE(rated_at, ?)
        WHERE id = ?
      `).run(existing.stars, existing.comment || '', existing.created_at || null, tid);
      return { rating: existing, ticket, duplicate: true, needsFollowUp: Number(existing.stars) <= 2 };
    }

    const info = db.prepare(`
      INSERT INTO tech_ticket_ratings
        (ticket_id, technician_id, customer_id, stars, comment, rated_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(tid, ticket.technician_id || null, custId, value, note, ratedBy);
    db.prepare(`
      UPDATE tickets
      SET rating_stars = ?, rating_comment = ?, rated_at = (NOW_LOCAL()),
          updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(value, note, tid);
    const rating = db.prepare('SELECT * FROM tech_ticket_ratings WHERE id = ?')
      .get(info.lastInsertRowid);
    return { rating, ticket, duplicate: false, needsFollowUp: value <= 2 };
  });
  return run();
}

module.exports = {
  ensureSchema,
  getRating,
  latestRateableTicket,
  submitCustomerRating,
  _internals: { parseStars, cleanComment }
};
