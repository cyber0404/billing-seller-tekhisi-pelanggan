const db = require('../config/database');
const { stableStringify } = require('../utils/techAudit32Guard');
const techTaskSop = require('../utils/techTaskSop');
// Audit38 #8: metadata bukti dibandingkan/didedupe secara
// kanonis JSON (urutan kunci objek tidak mengubah bukti);
// metadata berbentuk teks JSON diurai dulu agar retry sync
// yang sama tidak ditolak/dianggap bukti baru.
function canonicalMetaKey(item) {
  let value = item;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch (_) { /* teks biasa */ }
  }
  return stableStringify(value);
}

// Tiket batal adalah terminal untuk SEMUA jalur teknisi:
// tidak bisa dihidupkan, berangkat/tiba/mulai, selesai, chat,
// stok, foto, checklist — termasuk antrean sync/offline yang
// tiba sesudah pembatalan. Satu pesan + kode yang sama.
function cancelledTicketError() {
  const e = new Error(
    'Tugas/tiket ini sudah dibatalkan admin dan tidak bisa ' +
    'dikerjakan lagi. Hubungi admin bila ini keliru.');
  e.statusCode = 409;
  e.code = 'TICKET_CANCELLED';
  return e;
}
function isCancelledTicket(rowOrStatus) {
  const status = rowOrStatus && typeof rowOrStatus === 'object'
    ? rowOrStatus.status : rowOrStatus;
  return normalizeTicketStatus46(status) === 'cancelled';
}
function assertTicketNotCancelled(rowOrStatus) {
  if (isCancelledTicket(rowOrStatus)) throw cancelledTicketError();
}

/**
 * Penanda penyelesaian kedua sesudah tugas dibuka lagi admin:
 * event 'reopened' sesudah event 'completed' terakhir. Bahan
 * yang sama persis dengan penyelesaian sebelumnya tidak
 * dipotong lagi; bahan tambahan hanya selisihnya yang dipotong
 * (dihitung pemanggil dari daftar bahan tersimpan).
 */
function ticketReopenState(ticketId) {
  try {
    const rows = db.prepare(
      `SELECT id, event_type, metadata_json, created_at
         FROM tech_ticket_events
        WHERE ticket_id = ? AND event_type IN ('completed', 'reopened')
        ORDER BY id ASC`).all(Number(ticketId));
    let cycle = 1;
    let reopenedAfterComplete = false;
    let lastReopen = null;
    for (const row of rows) {
      if (row.event_type === 'completed') reopenedAfterComplete = false;
      if (row.event_type === 'reopened') {
        cycle += 1;
        reopenedAfterComplete = true;
        lastReopen = row;
      }
    }
    return { cycle, reopenedAfterComplete, lastReopen };
  } catch (_) {
    return { cycle: 1, reopenedAfterComplete: false, lastReopen: null };
  }
}
function markTicketReopened(ticketId, reason, technicianId) {
  try {
    const cols = new Set(db.prepare(
      'PRAGMA table_info(tech_ticket_events)').all().map(c => c.name));
    if (!cols.size) return ticketReopenState(ticketId);
    const before = ticketReopenState(ticketId);
    if (before.reopenedAfterComplete) return before;
    db.prepare(
      `INSERT INTO tech_ticket_events
         (ticket_id, technician_id, event_type, note, metadata_json)
       VALUES (?, ?, 'reopened', ?, ?)`)
      .run(Number(ticketId), technicianId || null,
        String(reason || 'Dibuka lagi oleh admin').slice(0, 500),
        JSON.stringify({ completionCycle: before.cycle + 1,
          reopenReason: String(reason || '').slice(0, 300) }));
    return ticketReopenState(ticketId);
  } catch (_) { return ticketReopenState(ticketId); }
}

// Pengaman terakhir: penyelesaian tiket teknisi wajib didahului
// konfirmasi barang/laporan stok sah (bahan terpakai atau deklarasi
// tidak pakai bahan) + checklist SOP termasuk label ekstra admin.
// Keputusan Imam: teknisi TANPA take foto tugas; screenshot RX/
// speedtest dan GPS tugas tidak mengunci penyelesaian (absen
// selfie tetap wajib di jalur absensi).
function assertStockReportBeforeComplete(ticketId, nextStatus) {
  const finalStatus = normalizeTicketStatus46(nextStatus); // Audit46 #4
  if (!['resolved', 'closed'].includes(finalStatus)) return;
  const gateCols = new Set(db.prepare('PRAGMA table_info(tickets)').all().map(c => c.name));
  const ticket = db.prepare(`SELECT id, status, technician_id, checklist_json,
    ${gateCols.has('customer_id') ? 'customer_id' : 'NULL AS customer_id'},
    ${gateCols.has('category') ? 'category' : "'' AS category"},
    ${gateCols.has('source') ? 'source' : "'' AS source"}
    FROM tickets WHERE id = ?`).get(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  assertTicketNotCancelled(ticket);
  if (['resolved', 'closed'].includes(normalizeTicketStatus46(ticket.status))) return; // Audit46 #4
  // v188: tiket pool belum diambil tidak bisa langsung
  // diselesaikan melewati ambil/berangkat/tiba/penerima.
  if (!ticket.technician_id) {
    throw new Error('Ambil tiket ini dulu dari antrean, lalu kerjakan tahap berangkat, tiba, dan selesai. Tiket pool tidak bisa langsung diselesaikan.');
  }
  const stockReq = require('../utils/gudangV194Policy')
    .taskStockRequirement(ticket.category, ticket);
  const valid = stockReq.askStock
    ? require('./techStockReportService').validTicketStockReport(ticket.id)
    : true;
  if (!valid) {
    throw new Error('Tiket tidak bisa diselesaikan tanpa konfirmasi barang/laporan stok: ' +
      stockReq.message + ' Foto tidak wajib.');
  }
  // Checklist sesuai jenis wajib lengkap: keluhan = pelanggan
  // 8 item + ekstra admin; tugas umum = umum 5 item (tanpa
  // PPPoE/SSID/HP pelanggan). Laporan stok tetap wajib di atas.
  const sop = require('../utils/techSopChecklist');
  sop.assertSavedChecklistForTicketComplete(
    ticket.checklist_json, ticket, sop.configuredExtraLabels());
}

// Audit45 #4: is_active legacy 'aktif'/'on'/'true' aktif;
// 'off'/'false'/'nonaktif'/'tidak' nonaktif (dulu Number('off')
// =NaN sehingga teknisi nonaktif bisa ambil tiket, dan
// 'aktif' gagal login karena is_active=1).
function techIsActive(v) {
  if (v === null || v === undefined) return true; // legacy default
  return v === true || v === 1 ||
    ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']
      .includes(String(v ?? '').trim().toLowerCase());
}
const TECH_ACTIVE_SQL = (col = 'is_active') =>
  `LOWER(TRIM(COALESCE(${col}, '1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')`;
function authenticate(username, password) {
  const tech = db.prepare(
    `SELECT * FROM technicians WHERE username = ? AND password = ?
       AND ${TECH_ACTIVE_SQL()}`).get(username, password);
  return tech;
}

function getTechById(id) {
  return db.prepare('SELECT id, username, name, phone, area FROM technicians WHERE id = ?').get(id);
}

// Audit41 #8: satu definisi status tiket. Aktif HANYA
// open/in_progress/pending (legacy kapital/spasi/strip
// dinormalkan); cancelled/done/kosong/tidak dikenal BUKAN
// tugas aktif. Audit42 #1: selesai legacy = resolved/closed/
// done/completed/selesai/ditutup (kapital/spasi dinormalkan).
// Audit46 #4: status Indonesia/camelCase/bertitik satu
// definisi JS+SQL (baru/menunggu=open, dikerjakan/dalam
// proses=in_progress, tertunda=pending, tuntas/selesai
// dikerjakan=resolved, batal=cancelled). Alias selesai
// tidak bisa melewati gerbang stok/checklist.
const TICKET_STATUS_ALIASES46 = {
  open: 'open', baru: 'open', new: 'open', menunggu: 'open',
  antre: 'open', antri: 'open', belum_dikerjakan: 'open',
  in_progress: 'in_progress', inprogress: 'in_progress',
  on_progress: 'in_progress', progress: 'in_progress',
  proses: 'in_progress', dalam_proses: 'in_progress',
  sedang_proses: 'in_progress', dikerjakan: 'in_progress',
  sedang_dikerjakan: 'in_progress', berjalan: 'in_progress',
  pending: 'pending', tertunda: 'pending', ditunda: 'pending',
  on_hold: 'pending', hold: 'pending',
  menunggu_tindak_lanjut: 'pending',
  resolved: 'resolved', done: 'resolved', completed: 'resolved',
  selesai: 'resolved', tuntas: 'resolved', finish: 'resolved',
  finished: 'resolved', selesai_dikerjakan: 'resolved',
  closed: 'closed', ditutup: 'closed',
  cancelled: 'cancelled', canceled: 'cancelled', cancel: 'cancelled',
  batal: 'cancelled', dibatalkan: 'cancelled'
};
function normalizeTicketStatus46(status) {
  const key = String(status || '').trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    .replace(/[\s\-.\/]+/g, '_').replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return TICKET_STATUS_ALIASES46[key] || key;
}
const ticketStatusSql = (col = 'status') =>
  `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), '-', '_'), ' ', '_'), '.', '_'), '/', '_'), '__', '_')`;
const statusInSql46 = (col, canonical) => {
  const keys = Object.keys(TICKET_STATUS_ALIASES46)
    .filter((k) => canonical.includes(TICKET_STATUS_ALIASES46[k]));
  return `${ticketStatusSql(col)} IN (${keys.map((k) => `'${k}'`).join(', ')})`;
};
const TICKET_OPEN_SQL = (col = 'status') => statusInSql46(col, ['open']);
const TICKET_ACTIVE_SQL = (col = 'status') =>
  statusInSql46(col, ['open', 'in_progress', 'pending']);
const TICKET_DONE_SQL = (col = 'status') =>
  statusInSql46(col, ['resolved', 'closed']);

function getTechStats(techId) {
  const total = db.prepare("SELECT COUNT(*) as count FROM tickets WHERE technician_id = ?").get(techId).count;
  // Tugas aktif saya = ditugaskan belum mulai (open) + proses + pending.
  // Pending tidak boleh hilang dari angka maupun daftar.
  const assigned = db.prepare(`SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND ${TICKET_ACTIVE_SQL()}`).get(techId).count;
  const inProgress = db.prepare(`SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND ${statusInSql46('status', ['in_progress'])}`).get(techId).count;
  const pending = db.prepare(`SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND ${statusInSql46('status', ['pending'])}`).get(techId).count;
  const resolved = db.prepare(`SELECT COUNT(*) as count FROM tickets WHERE technician_id = ? AND ${TICKET_DONE_SQL()}`).get(techId).count;
  
  let open = 0;
  if (techId) {
    const filter = getTechAreaWhere(techId, 'c');
    if (filter.isRestricted) {
      open = db.prepare(`
        SELECT COUNT(*) as count
        FROM tickets t
        LEFT JOIN customers c ON t.customer_id = c.id
        WHERE ${TICKET_OPEN_SQL('t.status')} AND (t.technician_id IS NULL OR t.technician_id = 0)
          AND (t.customer_id IS NULL OR t.customer_id = 0 OR (${filter.where}))
      `).get(...filter.params).count;
    } else {
      open = db.prepare(`SELECT COUNT(*) as count FROM tickets WHERE ${TICKET_OPEN_SQL()} AND (technician_id IS NULL OR technician_id = 0)`).get().count;
    }
  } else {
    open = db.prepare(`SELECT COUNT(*) as count FROM tickets WHERE ${TICKET_OPEN_SQL()} AND (technician_id IS NULL OR technician_id = 0)`).get().count;
  }

  return { total, open, assigned, inProgress, pending, resolved };
}

/**
 * Helper untuk membatasi query berdasarkan wilayah tugas teknisi.
 * Jika teknisi ditentukan wilayahnya (misal: "pegagan"):
 * - Teknisi HANYA bisa melihat/mengambil tiket & pelanggan di wilayahnya sendiri.
 * Jika teknisi tidak ditentukan wilayahnya (kosong / "semua" / bebas):
 * - Teknisi bisa menangani tiket di semua wilayah.
 */
// Audit43 #8: wilayah bebas 'Semua Area'/'Semua  Area'/
// 'semua-area/bebas'/'Semua Area / Bebas' = tanpa batas;
// nama wilayah spasi ganda/tab sama dengan spasi tunggal
// di sisi teknisi maupun pelanggan.
const normalizeAreaName = (v) => String(v || '').trim().toLowerCase()
  // Audit46 #4: kurung/tanda baca wilayah = spasi
  // ('Utara (Barat)' sama 'Utara Barat') JS+SQL.
  .replace(/[\s_\-.\/\\\u2013\u2014()\[\]:;]+/g, ' ').trim();
const FREE_AREAS = new Set(['', 'semua', 'all', 'bebas', 'semua area',
  'semua wilayah', 'semua area bebas', 'semua bebas', 'all areas',
  'seluruh area', 'seluruh wilayah', 'semua wilayah bebas', '*', '-']);
function techAreasOf(tech) {
  // Audit46 #4: daftar wilayah dipisah koma/titik koma/
  // pipa/& sama (bukan satu nama wilayah raksasa).
  return String(tech?.area || '').split(/[,;|&]+/)
    .map(normalizeAreaName)
    .filter(a => a.length > 0 && !FREE_AREAS.has(a));
}
// Audit44 #4: SQL sama persis normalizeAreaName JS:
// hyphen/underscore/tab = spasi, '/' ber-spasi, spasi
// ganda runtuh. Dulu pelanggan 'Utara-Barat' hilang dari
// daftar SQL walau canTechAccessCustomer JS mengizinkan.
// Audit45 #6: titik/slash/dash (termasuk en/em dash)=spasi,
// sama persis normalizeAreaName JS.
const areaSql = (col) => {
  // Audit46 #4: kurung wilayah = spasi, sama JS.
  let expr = `LOWER(TRIM(COALESCE(${col},'')))`;
  for (const ch of ['char(9)', "'-'", "'_'", "'/'", "'.'", "'\'",
                    "'–'", "'—'", "'('", "')'", "'['", "']'"]) {
    expr = `REPLACE(${expr},${ch},' ')`;
  }
  for (let i = 0; i < 4; i++) expr = `REPLACE(${expr},'  ',' ')`;
  return `TRIM(${expr})`;
};
function getTechAreaWhere(technician, tableAlias = 'c') {
  let tech = technician;
  if (typeof technician === 'number' || typeof technician === 'string') {
    tech = db.prepare('SELECT id, area FROM technicians WHERE id = ?').get(Number(technician));
  }
  const areas = techAreasOf(tech);
  if (areas.length > 0) {
    const placeholders = areas.map(() => '?').join(', ');
    const where = `${areaSql(tableAlias + '.area')} IN (${placeholders})`;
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
  const areas = techAreasOf(tech);
  if (areas.length > 0) {
    const custArea = normalizeAreaName(customer?.area);
    if (!custArea) return false;
    return areas.includes(custArea);
  }
  return true;
}

function getAssignedTickets(techId) {
  return db.prepare(`
    SELECT t.*, COALESCE(c.name, 'Tugas Umum / Pemeliharaan Admin') as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
    FROM tickets t
    LEFT JOIN customers c ON t.customer_id = c.id
    WHERE t.technician_id = ? AND (${TICKET_ACTIVE_SQL('t.status')}
      OR ${statusInSql46('t.status', ['cancelled'])})
    ORDER BY CASE WHEN ${statusInSql46('t.status', ['in_progress'])} THEN 0 WHEN ${statusInSql46('t.status', ['pending'])} THEN 1 WHEN ${TICKET_OPEN_SQL('t.status')} THEN 2 ELSE 3 END,
      t.created_at DESC
    LIMIT 100
  `).all(techId);
}

function getOpenTickets(techId = null) {
  if (techId) {
    const filter = getTechAreaWhere(techId, 'c');
    if (filter.isRestricted) {
      return db.prepare(`
        SELECT t.*, COALESCE(c.name, 'Tugas Umum / Pemeliharaan Admin') as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area
        FROM tickets t
        LEFT JOIN customers c ON t.customer_id = c.id
        WHERE ${TICKET_OPEN_SQL('t.status')} AND (t.technician_id IS NULL OR t.technician_id = 0)
          AND (t.customer_id IS NULL OR t.customer_id = 0 OR (${filter.where}))
        ORDER BY t.created_at DESC
      `).all(...filter.params);
    }
  }

  return db.prepare(`
    SELECT t.*, COALESCE(c.name, 'Tugas Umum / Pemeliharaan Admin') as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
    FROM tickets t
    LEFT JOIN customers c ON t.customer_id = c.id
    WHERE ${TICKET_OPEN_SQL('t.status')} AND (t.technician_id IS NULL OR t.technician_id = 0)
    ORDER BY t.created_at DESC
  `).all();
}

function getResolvedTickets(techId) {
  return db.prepare(`
    SELECT t.*, COALESCE(c.name, 'Tugas Umum / Pemeliharaan Admin') as customer_name, c.phone as customer_phone, c.address as customer_address, c.area as customer_area 
    FROM tickets t
    LEFT JOIN customers c ON t.customer_id = c.id
    WHERE t.technician_id = ? AND ${TICKET_DONE_SQL('t.status')}
    ORDER BY COALESCE(t.completed_at, t.updated_at) DESC LIMIT 50
  `).all(techId);
}

function takeTicket(ticketId, techId) {
  const validTechId = Number(techId);
  // Tidak ada fallback ke teknisi pertama: tiket wajib diambil akun
  // teknisi aktif yang sebenarnya (admin wajib menyebut technicianId).
  const tech = validTechId
    ? db.prepare('SELECT id, area, is_active FROM technicians WHERE id = ?').get(validTechId)
    : null;
  if (!tech || !techIsActive(tech.is_active)) { // Audit45 #4
    throw new Error('Teknisi tidak ditemukan atau tidak aktif.');
  }
  const ticket = db.prepare(`
    SELECT t.id, t.customer_id, t.status, t.technician_id, c.name as customer_name, c.area as customer_area 
    FROM tickets t 
    LEFT JOIN customers c ON t.customer_id = c.id 
    WHERE t.id = ?
  `).get(ticketId);
  if (!ticket) throw new Error('Tiket tidak ditemukan.');
  if (ticket.customer_id && !canTechAccessCustomer(tech, { area: ticket.customer_area })) {
    throw new Error(`Tiket ini berada di wilayah "${ticket.customer_area || 'Tanpa Area'}", di luar wilayah tugas Anda (${tech.area}).`);
  }
  const ticketStatus = normalizeTicketStatus46(ticket.status); // Audit46 #4
  assertTicketNotCancelled(ticket);
  const mine = Boolean(ticket.technician_id) &&
    Number(ticket.technician_id) === validTechId;
  // Audit 31: ambil ulang tiket MILIK SENDIRI idempotent.
  // Klik dobel/retry antrean offline sesudah tiket berjalan
  // (atau bahkan sudah selesai) bukan kesalahan dan tidak
  // mengubah apa pun; pemanggil menahan WA dari duplicate.
  // Dulu ditolak "diambil teknisi lain" padahal pemiliknya
  // teknisi yang sama, antrean offline macet mengulang.
  if (mine && ticketStatus !== 'open') {
    if (['in_progress', 'pending', 'resolved', 'closed'].includes(ticketStatus)) {
      return { techId: validTechId, duplicate: true, status: ticketStatus };
    }
    throw new Error('Status tiket tidak dikenal; tiket tidak diambil ulang.');
  }
  if (ticketStatus !== 'open' ||
      (ticket.technician_id && Number(ticket.technician_id) !== validTechId)) {
    throw new Error('Tiket sudah diambil oleh teknisi lain atau sudah selesai.');
  }
  // Klaim atomik: hanya dari status open + belum pemilik lain.
  const claimed = db.prepare(`
    UPDATE tickets SET technician_id = ?, status = 'in_progress', updated_at = (NOW_LOCAL())
    WHERE id = ? AND ${TICKET_OPEN_SQL()}
      AND (technician_id IS NULL OR technician_id = 0 OR technician_id = ?)
  `).run(validTechId, ticketId, validTechId);
  if (!claimed.changes) {
    // Kalah balapan dengan klaim sendiri (klik dobel bersamaan):
    // hasil akhirnya sama, laporkan duplicate, bukan gagal.
    const now = db.prepare(
      'SELECT status, technician_id FROM tickets WHERE id = ?').get(ticketId);
    const nowStatus = normalizeTicketStatus46(now?.status); // Audit46 #4
    if (now && Number(now.technician_id || 0) === validTechId &&
        ['in_progress', 'pending', 'resolved', 'closed'].includes(nowStatus)) {
      return { techId: validTechId, duplicate: true, status: nowStatus };
    }
    throw new Error('Tiket sudah diambil oleh teknisi lain atau sudah selesai.');
  }
  return { techId: validTechId, duplicate: false, status: 'in_progress' };
}

function updateTicketStatus(ticketId, techId, status, extraData = {}) {
  status = normalizeTicketStatus46(status); // Audit46 #4 alias -> baku
  if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(status)) {
    throw new Error('Status tiket tidak valid.');
  }
  assertStockReportBeforeComplete(ticketId, status);
  const ticketRow = db.prepare(`
    SELECT t.id, t.technician_id, t.customer_id, t.status, t.technician_notes,
      t.photos, t.photo_metadata, c.area AS customer_area
    FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id WHERE t.id = ?
  `).get(ticketId);
  if (!ticketRow) throw new Error('Tiket tidak ditemukan.');
  if (techId) {
    const tech = db.prepare('SELECT id, area, is_active FROM technicians WHERE id = ?').get(Number(techId));
    if (!tech || !techIsActive(tech.is_active)) throw new Error('Teknisi tidak ditemukan atau tidak aktif.'); // Audit45 #4
    if (ticketRow.technician_id && Number(ticketRow.technician_id) !== Number(techId)) {
      throw new Error('Tiket milik teknisi lain.');
    }
    if (ticketRow.customer_id && !canTechAccessCustomer(tech, { area: ticketRow.customer_area })) {
      throw new Error('Tiket berada di luar wilayah tugas Anda.');
    }
    // v188: teknisi tidak mengubah tiket pool langsung;
    // ambil dulu agar tahap perjalanan/penerima tercatat.
    if (!ticketRow.technician_id && status !== 'open') {
      throw new Error('Ambil tiket ini dulu dari antrean sebelum mengubah statusnya.');
    }
  }
  // Audit 31: tiket resolved/closed tidak bisa dibuka lagi
  // oleh teknisi. Dulu resolved -> open mengosongkan
  // completed_at, lalu penyelesaian berikutnya membuat
  // completed_at baru sehingga WA selesai terkirim dobel
  // (kunci dedupe per completed_at). Retry resolved/closed
  // tetap boleh (idempotent, completed_at stabil); kendala
  // berulang dibuatkan tiket baru. Penolakan di service
  // berarti semua pemanggil (web/API/legacy) berhenti
  // sebelum WA apa pun dikirim.
  const prevStatus = normalizeTicketStatus46(ticketRow.status); // Audit46 #4
  assertTicketNotCancelled(ticketRow);
  const prevDone42 = ['resolved', 'closed'].includes(prevStatus);
  if (prevDone42 && !['resolved', 'closed'].includes(status)) {
    const e = new Error(
      'Tiket sudah selesai dan tidak bisa dibuka lagi. ' +
      'Buat tiket baru bila kendala berulang.');
    e.statusCode = 409;
    throw e;
  }
  const { notes, photos, photoMetadata } = extraData;
  // Audit37 #3: retry resolved/closed boleh, tetapi catatan/
  // foto/metadata BARU sesudah tiket selesai adalah mutasi
  // bukti dan ditolak. Isi persis sama dengan tersimpan =
  // idempotent, tidak mengubah apa pun.
  if (prevDone42) {
    const parseArr37 = (v) => {
      if (Array.isArray(v)) return v;
      try {
        const parsed = JSON.parse(String(v || '[]'));
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) { return []; }
    };
    const storedPhotos = new Set(parseArr37(ticketRow.photos)
      .map((v) => String(v || '').trim()).filter(Boolean));
    const storedMeta = new Set(parseArr37(ticketRow.photo_metadata)
      .map((item) => canonicalMetaKey(item)));
    const notesChanged = notes !== undefined &&
      String(notes || '').trim() !== '' &&
      String(notes).trim() !==
        String(ticketRow.technician_notes || '').trim();
    const photosChanged = parseArr37(photos)
      .map((v) => String(v || '').trim()).filter(Boolean)
      .some((v) => !storedPhotos.has(v));
    const metaChanged = parseArr37(photoMetadata)
      .some((item) => !storedMeta.has(canonicalMetaKey(item)));
    if (notesChanged || photosChanged || metaChanged) {
      const e = new Error(
        'Tiket sudah selesai; catatan/foto bukti tidak bisa ' +
        'diubah lagi. Buat tiket baru bila kendala berulang.');
      e.statusCode = 409;
      throw e;
    }
  }

  // completed_at wajib stabil saat selesai: kunci dedupe WA laporan
  // selesai + scanner cadangan memakainya. Dulu jalur ini tidak
  // mengisinya sehingga dedupe memakai updated_at yang berubah tiap
  // retry (WA bisa dobel / scanner tidak melihat tiket selesai).
  const updates = ['status = ?', 'updated_at = (NOW_LOCAL())',
    `completed_at = CASE WHEN ? IN ('resolved','closed')
       THEN COALESCE(NULLIF(TRIM(completed_at), ''), (NOW_LOCAL())) ELSE NULL END`];
  const params = [status, status];
  
  if (techId) {
    updates.push('technician_id = COALESCE(technician_id, ?)');
    params.push(techId);
  }
  // Audit 29 #3: update status web/API tanpa catatan/foto baru
  // dulu menimpa technician_notes='' dan photos='[]' sehingga
  // catatan + foto lama hilang. Kosong = tidak mengubah;
  // foto baru DIGABUNG dengan foto lama (unik, urutan lama
  // dulu), bukan menggantikan.
  const parseJsonArray = (v) => {
    if (Array.isArray(v)) return v;
    try {
      const parsed = JSON.parse(String(v || '[]'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) { return []; }
  };
  if (notes !== undefined && String(notes || '').trim() !== '') {
    updates.push('technician_notes = ?');
    params.push(String(notes).trim());
  }
  if (photos !== undefined) {
    const incoming = parseJsonArray(photos)
      .map(v => String(v || '').trim()).filter(Boolean);
    if (incoming.length) {
      const merged = [...new Set([
        ...parseJsonArray(ticketRow.photos)
          .map(v => String(v || '').trim()).filter(Boolean),
        ...incoming])];
      updates.push('photos = ?');
      params.push(JSON.stringify(merged));
    }
  }
  if (photoMetadata !== undefined) {
    const incomingMeta = parseJsonArray(photoMetadata);
    if (incomingMeta.length) {
      const seenMeta = new Set();
      const mergedMeta = [];
      for (const item of [...parseJsonArray(ticketRow.photo_metadata),
          ...incomingMeta]) {
        const key = canonicalMetaKey(item);
        if (seenMeta.has(key)) continue;
        seenMeta.add(key);
        mergedMeta.push(item);
      }
      updates.push('photo_metadata = ?');
      params.push(JSON.stringify(mergedMeta));
    }
  }
  
  params.push(ticketId);
  // Penjaga atomik audit 31: balapan selesai-vs-buka-lagi tidak
  // boleh membuka tiket yang baru saja resolved/closed.
  let sql = `UPDATE tickets SET ${updates.join(', ')} WHERE id = ?
    AND NOT ${statusInSql46('status', ['cancelled'])}
    AND (NOT ${TICKET_DONE_SQL()}
      OR ? IN ('resolved','closed'))`; // Audit46 #4 + v187 batal terminal atomik
  params.push(status);
  if (techId) {
    sql += ' AND (technician_id IS NULL OR technician_id = 0 OR technician_id = ?)';
    params.push(Number(techId));
  }
  const updated = db.prepare(sql).run(...params);
  if (!updated.changes) {
    const now = db.prepare('SELECT status FROM tickets WHERE id = ?').get(ticketId);
    if (now && isCancelledTicket(now)) throw cancelledTicketError();
    if (now && ['resolved', 'closed'].includes(normalizeTicketStatus46(now.status)) &&
        !['resolved', 'closed'].includes(status)) {
      const e = new Error(
        'Tiket sudah selesai dan tidak bisa dibuka lagi. ' +
        'Buat tiket baru bila kendala berulang.');
      e.statusCode = 409;
      throw e;
    }
    throw new Error('Tiket milik teknisi lain.');
  }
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
  normalizeAreaName,
  areaSql,
  techIsActive,
  TECH_ACTIVE_SQL,
  techAreasOf,
  normalizeTicketStatus46, statusInSql46,
  getTechStats,
  getAssignedTickets,
  getOpenTickets,
  getResolvedTickets,
  takeTicket,
  updateTicketStatus,
  isCancelledTicket, assertTicketNotCancelled, cancelledTicketError,
  ticketReopenState, markTicketReopened,
  assertStockReportBeforeComplete,
  getAllTechnicians,
  createTechnician
};
