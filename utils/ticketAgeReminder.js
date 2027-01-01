'use strict';
/**
 * Pengingat tiket belum selesai > 4 jam (permintaan Imam 2026-12-21).
 * Umur dihitung dari tiket dibuat, atau dari jadwal bila tiket memang
 * dijadwalkan lebih lambat (tiket jadwal besok tidak diingatkan hari ini).
 * Eskalasi anti-spam: bunyi sekali di 4 jam, sekali lagi 8 jam, lalu
 * 24 jam dan tiap kelipatan 24 jam sesudahnya selama belum selesai.
 * Tiket darurat massal berkelompok digabung jadi satu pengingat per grup,
 * bukan bunyi per pelanggan.
 */
const FIRST_REMINDER_HOURS = 4;

function tierForAgeHours(ageHours) {
  const age = Number(ageHours);
  if (!Number.isFinite(age) || age < FIRST_REMINDER_HOURS) return null;
  if (age < 8) return 4;
  if (age < 24) return 8;
  return Math.floor(age / 24) * 24;
}

function formatAge(ageMinutes) {
  const mins = Math.max(0, Math.floor(Number(ageMinutes) || 0));
  if (mins >= 1440) {
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    return h ? `${d} hari ${h} jam` : `${d} hari`;
  }
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h} jam ${m} menit` : `${h} jam`;
  }
  return `${mins} menit`;
}

function ticketColumns(db) {
  try {
    return new Set(db.prepare('PRAGMA table_info(tickets)').all().map(c => c.name));
  } catch (_) { return new Set(); }
}

/**
 * Daftar tiket belum selesai yang umurnya sudah melewati ambang 4 jam.
 * Kolom opsional (jadwal/prioritas/darurat) dijaga PRAGMA agar database
 * lama / fixture uji yang belum termigrasi tidak membuat scanner error.
 */
function listStaleTickets(db, limit = 200) {
  const cols = ticketColumns(db);
  if (!cols.has('created_at') || !cols.has('status')) return [];
  const opt = (name, fallback) => cols.has(name) ? `t.${name}` : fallback;
  const effectiveStart = cols.has('scheduled_at')
    ? `CASE WHEN NULLIF(TRIM(t.scheduled_at), '') IS NOT NULL
              AND datetime(t.scheduled_at) IS NOT NULL
              AND datetime(t.scheduled_at) > datetime(t.created_at)
         THEN t.scheduled_at ELSE t.created_at END`
    : 't.created_at';
  const rows = db.prepare(`
    SELECT t.id, t.subject, t.status, t.created_at,
           ${opt('priority', "'normal'")} AS priority,
           ${opt('due_at', 'NULL')} AS due_at,
           ${opt('scheduled_at', 'NULL')} AS scheduled_at,
           ${opt('is_emergency', '0')} AS is_emergency,
           ${opt('emergency_group_id', "''")} AS emergency_group_id,
           ${cols.has('technician_id') ? 't.technician_id' : 'NULL'} AS technician_id,
           c.name AS customer_name, c.area AS customer_area,
           tech.name AS technician_name, tech.phone AS technician_phone,
           ${effectiveStart} AS effective_start,
           CAST(ROUND((julianday(NOW_LOCAL()) - julianday(${effectiveStart})) * 24 * 60) AS INTEGER) AS age_minutes
    FROM tickets t
    LEFT JOIN customers c ON c.id = t.customer_id
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status, ''))), '-', '_'), ' ', '_')
            IN ('open', 'in_progress', 'pending')
      AND ${effectiveStart} IS NOT NULL
      AND ROUND((julianday(NOW_LOCAL()) - julianday(${effectiveStart})) * 24 * 60) >= ${FIRST_REMINDER_HOURS * 60}
    ORDER BY age_minutes DESC
    LIMIT ?
  `).all(Math.min(500, Math.max(1, Number(limit) || 200)));
  return rows.map(r => ({
    ...r,
    ageHours: (Number(r.age_minutes) || 0) / 60,
    tierHours: tierForAgeHours((Number(r.age_minutes) || 0) / 60)
  })).filter(r => r.tierHours !== null);
}

/**
 * Gabungkan tiket darurat massal satu grup menjadi satu pengingat.
 * Tiket biasa tetap satu pengingat per tiket.
 */
function groupStaleTickets(rows) {
  const groups = new Map();
  for (const r of rows || []) {
    // Audit45 #2: is_emergency legacy + priority darurat.
    const emerg45 = r.is_emergency === true || r.is_emergency === 1 ||
      ['1','true','yes','ya','on','aktif','darurat','emergency']
        .includes(String(r.is_emergency ?? '').trim().toLowerCase()) ||
      ['darurat','emergency','urgent','kritis','critical']
        .includes(String(r.priority || '').trim().toLowerCase());
    const gid45 = String(r.emergency_group_id || '').trim();
    const isGroup = emerg45 && gid45 !== '' && gid45 !== '0' && gid45 !== '-';
    const key = isGroup ? `emergency:${r.emergency_group_id}` : `ticket:${r.id}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        isEmergencyGroup: isGroup,
        emergencyGroupId: isGroup ? String(r.emergency_group_id) : '',
        tickets: [],
        // Umur/tier memakai tiket tertua di grup (baris pertama = tertua
        // karena query urut age_minutes DESC).
        ageMinutes: Number(r.age_minutes) || 0,
        tierHours: r.tierHours,
        effectiveStart: r.effective_start || r.created_at || '',
        subject: r.subject || '',
        priority: r.priority || 'normal',
        isEmergency: emerg45 // Audit45 #2
      });
    }
    const g = groups.get(key);
    g.tickets.push(r);
    if ((Number(r.age_minutes) || 0) > g.ageMinutes) {
      g.ageMinutes = Number(r.age_minutes) || 0;
      g.tierHours = r.tierHours;
      g.effectiveStart = r.effective_start || r.created_at || '';
    }
  }
  return [...groups.values()];
}

/** Kunci anti-dobel stabil per tiket/grup + awal efektif + tier eskalasi. */
function dedupeBase(group) {
  const start = String(group.effectiveStart || '').replace(/\D/g, '');
  return group.isEmergencyGroup
    ? `ticket-age:emergency:${group.emergencyGroupId}:${start}:${group.tierHours}h`
    : `ticket-age:${group.tickets[0].id}:${start}:${group.tierHours}h`;
}

function severityFor(group) {
  // Suara keras hanya peringatan kritis: darurat, prioritas urgent,
  // atau sudah >= 24 jam belum selesai.
  if (group.isEmergency || group.tierHours >= 24 ||
      ['urgent','darurat','emergency','kritis','critical']
        .includes(String(group.priority || '').trim().toLowerCase())) return 'critical'; // Audit45 #2
  return 'warning';
}

/**
 * Teguran tiket belum dikerjakan (Imam 31 Des 2026): tiket yang
 * SUDAH ditugaskan ke teknisi tertentu tetapi statusnya masih
 * belum ditangani (open/baru/ditugaskan) selama >= 1 jam.
 * Status in_progress/pending = sudah bergerak, tidak ditegur.
 * Tiket darurat massal dikecualikan (pengingat grup yang ada).
 * Awal menunggu = paling akhir dari dibuat, jadwal (bila lebih
 * lambat), cap penugasan terakhir ke teknisi ini
 * (tech_ticket_assignment_versions), DAN jam absen masuk sah
 * hari ini (paket teknisi 2027-01-01): tiket yang dibuat/
 * ditugaskan sebelum teknisi absen dihitung sejak ia absen,
 * bukan sejak tiket dibuat. Penugasan ulang juga tidak langsung
 * ditegur memakai umur tiket lama.
 * Tier = jam penuh menunggu (1, 2, 3, ...): tepat sekali per
 * jam per tiket lewat dedupe tier.
 */
const IDLE_UNTOUCHED_STATUSES = ['open', 'new', 'assigned',
  'belum_ditangani', 'belum_dikerjakan', 'menunggu_teknisi'];

function idleTierForMinutes(waitMinutes) {
  const mins = Number(waitMinutes);
  if (!Number.isFinite(mins) || mins < 60) return null;
  return Math.floor(mins / 60);
}

function listIdleAssignedTickets(db, limit = 200) {
  const cols = ticketColumns(db);
  if (!cols.has('created_at') || !cols.has('status') ||
      !cols.has('technician_id')) return [];
  const opt = (name, fallback) => cols.has(name) ? `t.${name}` : fallback;
  let hasAssignVer = false;
  try {
    hasAssignVer = Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tech_ticket_assignment_versions'").get());
  } catch (_) {}
  const assignStart = hasAssignVer
    ? `(SELECT av.updated_at FROM tech_ticket_assignment_versions av
         WHERE av.ticket_id = t.id AND av.technician_id = t.technician_id)`
    : 'NULL';
  const schedStart = cols.has('scheduled_at')
    ? `CASE WHEN NULLIF(TRIM(t.scheduled_at), '') IS NOT NULL
              AND datetime(t.scheduled_at) IS NOT NULL
              AND datetime(t.scheduled_at) > datetime(t.created_at)
         THEN t.scheduled_at ELSE NULL END`
    : 'NULL';
  // MAX teks datetime ISO sebanding urutannya. COALESCE wajib:
  // MAX multi-argumen SQLite jadi NULL bila ada argumen NULL.
  // att.check_in_time ikut: teguran dihitung sejak teknisi
  // absen sah, bukan sejak tiket dibuat/ditugaskan sebelum absen.
  const effectiveStart =
    `MAX(t.created_at, COALESCE(${schedStart}, t.created_at), ` +
    `COALESCE(${assignStart}, t.created_at), att.check_in_time)`;
  const emergencyWhere = cols.has('is_emergency')
    ? `AND LOWER(TRIM(COALESCE(t.is_emergency, '0'))) NOT IN
         ('1','true','yes','ya','on','aktif','darurat','emergency')`
    : '';
  // Anomali teknisi 31 Des: teguran HANYA teknisi aktif yang
  // sedang bertugas/absen sah hari ini. Teknisi nonaktif, belum
  // absen masuk, sudah pulang, atau sesi zombie (absen masuk
  // hari sebelumnya belum pulang) TIDAK ditegur.
  let hasAttendance = false;
  try {
    hasAttendance = Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attendance'").get());
  } catch (_) {}
  if (!hasAttendance) return [];
  const rows = db.prepare(`
    SELECT t.id, t.subject, t.status, t.created_at,
           ${opt('priority', "'normal'")} AS priority,
           ${opt('due_at', 'NULL')} AS due_at,
           ${opt('scheduled_at', 'NULL')} AS scheduled_at,
           ${opt('customer_id', 'NULL')} AS customer_id,
           ${opt('category', "''")} AS category,
           ${opt('source', "''")} AS source,
           t.technician_id,
           c.name AS customer_name, c.area AS customer_area,
           tech.name AS technician_name, tech.phone AS technician_phone,
           att.check_in_time AS check_in_time,
           ${effectiveStart} AS effective_start,
           CAST(ROUND((julianday(NOW_LOCAL()) - julianday(${effectiveStart})) * 24 * 60) AS INTEGER) AS wait_minutes
    FROM tickets t
    LEFT JOIN customers c ON c.id = t.customer_id
    JOIN technicians tech ON tech.id = t.technician_id
    JOIN attendance att ON att.id = (
      SELECT a.id FROM attendance a
      WHERE LOWER(TRIM(COALESCE(a.employee_type,''))) IN
              ('technician','teknisi','tech')
        AND a.employee_id = t.technician_id
        AND LOWER(TRIM(COALESCE(a.status,''))) = 'checked_in'
        AND NULLIF(TRIM(a.check_out_time),'') IS NULL
        AND date(a.check_in_time) = date(NOW_LOCAL())
        AND a.check_in_time <= datetime(NOW_LOCAL(), '+5 minutes')
      ORDER BY a.id DESC LIMIT 1)
    WHERE t.technician_id IS NOT NULL AND t.technician_id > 0
      AND LOWER(TRIM(COALESCE(tech.is_active,'1'))) IN
        ('1','true','yes','ya','on','aktif','enabled','enable',
         'hidup','nyala','iya','benar','y','t')
      AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status, ''))), '-', '_'), ' ', '_')
            IN (${IDLE_UNTOUCHED_STATUSES.map(() => '?').join(',')})
      ${emergencyWhere}
      AND ${effectiveStart} IS NOT NULL
      AND ROUND((julianday(NOW_LOCAL()) - julianday(${effectiveStart})) * 24 * 60) >= 60
    ORDER BY wait_minutes DESC
    LIMIT ?
  `).all(...IDLE_UNTOUCHED_STATUSES,
    Math.min(500, Math.max(1, Number(limit) || 200)));
  return rows.map(r => ({
    ...r,
    idleTier: idleTierForMinutes(r.wait_minutes)
  })).filter(r => r.idleTier !== null);
}

/** Kunci anti-dobel teguran: per tiket + teknisi + awal + tier jam. */
function idleDedupeBase(row) {
  const start = String(row.effective_start || row.created_at || '')
    .replace(/\D/g, '');
  return `ticket-idle:${row.id}:${row.technician_id}:${start}:${row.idleTier}h`;
}

module.exports = {
  FIRST_REMINDER_HOURS,
  tierForAgeHours,
  formatAge,
  listStaleTickets,
  groupStaleTickets,
  dedupeBase,
  severityFor,
  IDLE_UNTOUCHED_STATUSES,
  idleTierForMinutes,
  listIdleAssignedTickets,
  idleDedupeBase
};
