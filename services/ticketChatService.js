/**
 * Chat teknisi <-> pelanggan per tiket, admin melihat semuanya.
 *
 * Aturan akses (ditegakkan di service, bukan hanya UI):
 * - Pelanggan: hanya tiket miliknya sendiri.
 * - Teknisi: hanya tiket yang ditugaskan kepadanya. Tiket pool yang belum
 *   diambil tidak bisa dibaca/dichat teknisi mana pun sebelum diambil,
 *   agar percakapan pelanggan tidak terbuka ke semua teknisi.
 * - Admin utama: melihat SEMUA percakapan semua tiket dan boleh ikut
 *   membalas sebagai "Admin" (terlihat pelanggan + teknisi).
 * - Kasir tidak termasuk: kasir hanya notifikasi pembayaran.
 * Pesan tidak bisa diedit/dihapus pengirim (jejak pengawasan admin utuh).
 * Tiket closed = hanya baca. Kirim ulang offline idempotent clientMessageId.
 */
const db = require('../config/database');
const { detectProfanity, maskProfanity } = require('../utils/chatProfanity');

let schemaReady = false;
function ensureSchema() {
  if (schemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      technician_id INTEGER REFERENCES technicians(id) ON DELETE SET NULL,
      sender_role TEXT NOT NULL, -- customer|tech|admin
      sender_id INTEGER DEFAULT 0,
      sender_name TEXT DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      is_read_by_customer INTEGER DEFAULT 0,
      is_read_by_tech INTEGER DEFAULT 0,
      is_read_by_admin INTEGER DEFAULT 0,
      client_message_id TEXT,
      profanity_flagged INTEGER DEFAULT 0,
      profanity_words TEXT DEFAULT '',
      profanity_strong INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      UNIQUE(sender_role, sender_id, client_message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_ticket ON ticket_chat_messages(ticket_id, id);
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_customer ON ticket_chat_messages(customer_id, id);
    CREATE INDEX IF NOT EXISTS idx_ticket_chat_tech ON ticket_chat_messages(technician_id, id);
  `);
  // Migrasi database lama yang tabelnya sudah ada tanpa kolom kata kasar.
  const cols = db.prepare('PRAGMA table_info(ticket_chat_messages)').all().map(c => c.name);
  if (!cols.includes('profanity_flagged')) db.exec('ALTER TABLE ticket_chat_messages ADD COLUMN profanity_flagged INTEGER DEFAULT 0');
  if (!cols.includes('profanity_words')) db.exec("ALTER TABLE ticket_chat_messages ADD COLUMN profanity_words TEXT DEFAULT ''");
  if (!cols.includes('profanity_strong')) db.exec('ALTER TABLE ticket_chat_messages ADD COLUMN profanity_strong INTEGER DEFAULT 0');
  schemaReady = true;
}

function chatErr(status, message) {
  const e = new Error(message);
  e.status = status;
  e.statusCode = status;
  return e;
}
function intOrNull(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function getTicket(ticketId) {
  ensureSchema();
  const id = intOrNull(ticketId);
  if (!id) throw chatErr(400, 'ID tiket tidak valid.');
  const row = db.prepare(`
    SELECT t.*, c.name AS customer_name, tech.name AS technician_name
    FROM tickets t
    LEFT JOIN customers c ON c.id = t.customer_id
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    WHERE t.id = ?`).get(id);
  if (!row) throw chatErr(404, 'Tiket tidak ditemukan.');
  return row;
}

/** actor: { role: 'customer'|'tech'|'admin', id, name } */
function assertAccess(actor, ticket) {
  if (!actor || !actor.role) throw chatErr(401, 'Login diperlukan untuk chat tiket.');
  if (actor.role === 'admin') return;
  if (actor.role === 'customer') {
    if (Number(ticket.customer_id) !== Number(actor.id)) {
      throw chatErr(403, 'Chat ini bukan milik Anda.');
    }
    return;
  }
  if (actor.role === 'tech') {
    if (!ticket.technician_id || Number(ticket.technician_id) !== Number(actor.id)) {
      throw chatErr(403, 'Ambil tiket ini terlebih dahulu; chat pelanggan hanya untuk teknisi yang ditugaskan.');
    }
    return;
  }
  throw chatErr(403, 'Peran ini tidak dapat mengakses chat teknisi-pelanggan.');
}

function publicMessage(row, viewerRole) {
  if (!row) return null;
  return {
    id: row.id,
    ticketId: row.ticket_id,
    customerId: row.customer_id,
    technicianId: row.technician_id,
    senderRole: row.sender_role,
    senderId: row.sender_id,
    senderName: row.sender_name || (row.sender_role === 'admin' ? 'Admin'
      : row.sender_role === 'tech' ? 'Teknisi' : 'Pelanggan'),
    // Admin melihat teks asli sebagai bukti; pelanggan/teknisi melihat
    // versi tersamar agar kata kasar tidak diteruskan ke lawan bicara.
    message: (row.profanity_flagged && viewerRole !== 'admin')
      ? maskProfanity(row.message) : row.message,
    profanityFlagged: Boolean(row.profanity_flagged),
    profanityWords: viewerRole === 'admin'
      ? String(row.profanity_words || '').split(',').filter(Boolean) : [],
    profanityStrong: Boolean(row.profanity_strong),
    isReadByCustomer: Boolean(row.is_read_by_customer),
    isReadByTech: Boolean(row.is_read_by_tech),
    isReadByAdmin: Boolean(row.is_read_by_admin),
    createdAt: row.created_at,
    // snake_case untuk APK teknisi lama yang membaca field apa adanya
    ticket_id: row.ticket_id,
    sender_role: row.sender_role,
    sender_name: row.sender_name,
    created_at: row.created_at
  };
}

function unreadFor(actor, ticketId) {
  ensureSchema();
  const id = intOrNull(ticketId);
  if (!id) return 0;
  if (actor.role === 'admin') {
    return db.prepare(`SELECT COUNT(*) AS c FROM ticket_chat_messages
      WHERE ticket_id = ? AND sender_role != 'admin' AND is_read_by_admin = 0`).get(id).c;
  }
  if (actor.role === 'customer') {
    return db.prepare(`SELECT COUNT(*) AS c FROM ticket_chat_messages
      WHERE ticket_id = ? AND sender_role != 'customer' AND is_read_by_customer = 0`).get(id).c;
  }
  return db.prepare(`SELECT COUNT(*) AS c FROM ticket_chat_messages
    WHERE ticket_id = ? AND sender_role != 'tech' AND is_read_by_tech = 0`).get(id).c;
}

function listMessages(actor, ticketId, opts = {}) {
  const ticket = getTicket(ticketId);
  assertAccess(actor, ticket);
  const afterId = Math.max(0, parseInt(opts.afterId, 10) || 0);
  const limit = Math.min(200, Math.max(1, parseInt(opts.limit, 10) || 100));
  // Ambil halaman terakhir bila afterId=0 agar chat panjang tetap menampilkan
  // pesan terbaru; urutan tampil tetap lama -> baru.
  let rows;
  if (afterId > 0) {
    rows = db.prepare(`SELECT * FROM ticket_chat_messages
      WHERE ticket_id = ? AND id > ? ORDER BY id ASC LIMIT ?`).all(ticket.id, afterId, limit);
  } else {
    rows = db.prepare(`SELECT * FROM ticket_chat_messages
      WHERE ticket_id = ? ORDER BY id DESC LIMIT ?`).all(ticket.id, limit).reverse();
  }
  return {
    ticket: {
      id: ticket.id,
      subject: ticket.subject,
      status: ticket.status,
      customerId: ticket.customer_id,
      customerName: ticket.customer_name || 'Pelanggan',
      technicianId: ticket.technician_id || null,
      technicianName: ticket.technician_name || null,
      canChat: String(ticket.status || '').toLowerCase() !== 'closed'
    },
    messages: rows.map(r => publicMessage(r, actor.role)),
    unread: unreadFor(actor, ticket.id)
  };
}

function postMessage(actor, ticketId, input = {}) {
  const ticket = getTicket(ticketId);
  assertAccess(actor, ticket);
  if (String(ticket.status || '').toLowerCase() === 'closed') {
    throw chatErr(409, 'Tiket sudah ditutup; chat hanya bisa dibaca. Buat laporan baru bila masih ada kendala.');
  }
  const message = String(input.message || input.text || '').trim().slice(0, 4000);
  if (!message) throw chatErr(400, 'Pesan chat tidak boleh kosong.');
  const senderRole = actor.role;
  const senderId = senderRole === 'admin' ? 0 : Number(actor.id) || 0;
  const senderName = String(actor.name || '').trim().slice(0, 200)
    || (senderRole === 'admin' ? 'Admin' : senderRole === 'tech'
      ? (ticket.technician_name || 'Teknisi') : (ticket.customer_name || 'Pelanggan'));
  const clientMessageId = input.clientMessageId || input.client_message_id
    ? String(input.clientMessageId || input.client_message_id).slice(0, 200) : null;
  if (clientMessageId) {
    const dup = db.prepare(`SELECT * FROM ticket_chat_messages
      WHERE sender_role = ? AND sender_id = ? AND client_message_id = ?`)
      .get(senderRole, senderId, clientMessageId);
    if (dup) {
      if (Number(dup.ticket_id) !== Number(ticket.id)) {
        throw chatErr(409, 'clientMessageId sudah dipakai untuk tiket lain.');
      }
      return { message: publicMessage(dup, senderRole), duplicate: true, ticket };
    }
  }
  // Kata kasar tidak diblokir/dihapus (bukti pengawasan admin utuh),
  // tetapi ditandai dan admin langsung diberi notifikasi.
  const profanity = detectProfanity(message);
  const info = db.prepare(`
    INSERT INTO ticket_chat_messages
      (ticket_id, customer_id, technician_id, sender_role, sender_id, sender_name, message,
       is_read_by_customer, is_read_by_tech, is_read_by_admin, client_message_id,
       profanity_flagged, profanity_words, profanity_strong)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ticket.id, ticket.customer_id || null, ticket.technician_id || null,
    senderRole, senderId, senderName, message,
    senderRole === 'customer' ? 1 : 0,
    senderRole === 'tech' ? 1 : 0,
    senderRole === 'admin' ? 1 : 0,
    clientMessageId,
    profanity.flagged ? 1 : 0, profanity.words.join(','), profanity.strong ? 1 : 0);
  const row = db.prepare('SELECT * FROM ticket_chat_messages WHERE id = ?').get(info.lastInsertRowid);
  if (profanity.flagged && senderRole !== 'admin') {
    try {
      // Lazy require: hindari lingkaran require saat startup.
      // Tipe chat_profanity bukan pembayaran, jadi kasir tidak menerima.
      require('./adminNotifyService').notify({
        dedupeKey: `chat_profanity:${row.id}`,
        type: 'chat_profanity',
        severity: senderRole === 'tech' ? 'critical' : 'warning',
        title: senderRole === 'tech'
          ? '🚨 Kata kasar teknisi di chat pelanggan'
          : '⚠️ Kata kasar pelanggan di chat tiket',
        body: `${senderName} (${senderRole === 'tech' ? 'Teknisi' : 'Pelanggan'}) pada tiket #${ticket.id}`
          + `${ticket.customer_name ? ' a.n. ' + ticket.customer_name : ''}: terdeteksi "${profanity.words.join(', ')}". `
          + `Pesan: ${message.slice(0, 200)}`,
        // Suara tidak membacakan kata kasarnya.
        speech: senderRole === 'tech'
          ? `Peringatan. Kata kasar dari teknisi ${senderName} terdeteksi di chat pelanggan tiket nomor ${ticket.id}. Mohon segera diperiksa.`
          : `Peringatan. Kata kasar dari pelanggan terdeteksi di chat tiket nomor ${ticket.id}.`,
        payload: {
          ticketId: ticket.id, messageId: row.id, senderRole, senderName,
          customerName: ticket.customer_name || null,
          technicianName: ticket.technician_name || null,
          words: profanity.words, strong: profanity.strong
        }
      });
    } catch (_) { /* notifikasi gagal tidak boleh menggagalkan chat */ }
  }
  return {
    message: publicMessage(row, senderRole),
    duplicate: false,
    ticket,
    profanityWarning: profanity.flagged
      ? 'Pesan Anda mengandung kata kasar, telah ditandai, dan admin telah diberi tahu. Mohon gunakan bahasa yang sopan.'
      : null
  };
}

function markRead(actor, ticketId, upToId) {
  const ticket = getTicket(ticketId);
  assertAccess(actor, ticket);
  const upTo = intOrNull(upToId) || Number.MAX_SAFE_INTEGER;
  if (actor.role === 'admin') {
    db.prepare(`UPDATE ticket_chat_messages SET is_read_by_admin = 1
      WHERE ticket_id = ? AND sender_role != 'admin' AND id <= ?`).run(ticket.id, upTo);
  } else if (actor.role === 'customer') {
    db.prepare(`UPDATE ticket_chat_messages SET is_read_by_customer = 1
      WHERE ticket_id = ? AND sender_role != 'customer' AND id <= ?`).run(ticket.id, upTo);
  } else {
    db.prepare(`UPDATE ticket_chat_messages SET is_read_by_tech = 1
      WHERE ticket_id = ? AND sender_role != 'tech' AND id <= ?`).run(ticket.id, upTo);
  }
  return { unread: unreadFor(actor, ticket.id) };
}

/**
 * Semua percakapan untuk admin: satu baris per tiket yang pernah chat,
 * plus tiket aktif tanpa chat bila includeEmpty (agar admin bisa memulai).
 */
function listConversationsForAdmin(opts = {}) {
  ensureSchema();
  const limit = Math.min(200, Math.max(1, parseInt(opts.limit, 10) || 100));
  const q = String(opts.q || '').trim().slice(0, 100);
  const params = [];
  let where = opts.includeEmpty ? '1=1' : 'EXISTS (SELECT 1 FROM ticket_chat_messages m WHERE m.ticket_id = t.id)';
  if (q) {
    where += ` AND (c.name LIKE ? OR tech.name LIKE ? OR t.subject LIKE ? OR CAST(t.id AS TEXT) = ?)`;
    const like = `%${q.replace(/[%_]/g, '')}%`;
    params.push(like, like, like, q);
  }
  const rows = db.prepare(`
    SELECT t.id AS ticket_id, t.subject, t.status, t.customer_id, t.technician_id,
           t.created_at AS ticket_created_at, t.updated_at AS ticket_updated_at,
           c.name AS customer_name, c.phone AS customer_phone, c.area AS customer_area,
           tech.name AS technician_name,
           (SELECT COUNT(*) FROM ticket_chat_messages m WHERE m.ticket_id = t.id) AS message_count,
           (SELECT COUNT(*) FROM ticket_chat_messages m WHERE m.ticket_id = t.id
              AND m.sender_role != 'admin' AND m.is_read_by_admin = 0) AS unread_admin,
           (SELECT COUNT(*) FROM ticket_chat_messages m WHERE m.ticket_id = t.id
              AND m.profanity_flagged = 1) AS profanity_count,
           (SELECT m.message FROM ticket_chat_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
           (SELECT m.sender_role FROM ticket_chat_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_sender_role,
           (SELECT m.sender_name FROM ticket_chat_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_sender_name,
           (SELECT m.created_at FROM ticket_chat_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_at,
           (SELECT MAX(m.id) FROM ticket_chat_messages m WHERE m.ticket_id = t.id) AS last_message_id
    FROM tickets t
    LEFT JOIN customers c ON c.id = t.customer_id
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    WHERE ${where}
    ORDER BY COALESCE(last_message_id, 0) DESC, t.id DESC
    LIMIT ?`).all(...params, limit);
  const totalUnread = db.prepare(`SELECT COUNT(*) AS c FROM ticket_chat_messages
    WHERE sender_role != 'admin' AND is_read_by_admin = 0`).get().c;
  return { conversations: rows, totalUnread };
}

function unreadTotalForTech(technicianId) {
  ensureSchema();
  const id = intOrNull(technicianId);
  if (!id) return 0;
  return db.prepare(`SELECT COUNT(*) AS c FROM ticket_chat_messages m
    JOIN tickets t ON t.id = m.ticket_id
    WHERE t.technician_id = ? AND m.sender_role != 'tech' AND m.is_read_by_tech = 0`).get(id).c;
}
function unreadTotalForCustomer(customerId) {
  ensureSchema();
  const id = intOrNull(customerId);
  if (!id) return 0;
  return db.prepare(`SELECT COUNT(*) AS c FROM ticket_chat_messages
    WHERE customer_id = ? AND sender_role != 'customer' AND is_read_by_customer = 0`).get(id).c;
}

module.exports = {
  ensureSchema,
  getTicket,
  assertAccess,
  listMessages,
  postMessage,
  markRead,
  listConversationsForAdmin,
  unreadFor,
  unreadTotalForTech,
  unreadTotalForCustomer,
  publicMessage
};
