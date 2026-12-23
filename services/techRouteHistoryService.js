'use strict';
/**
 * Riwayat rute teknisi per hari (titik GPS jam kerja).
 *
 * Titik hanya dicatat dari API teknisi yang sudah absen masuk
 * (gerbang absensi di routes/customerAPI.js) + titik absen masuk/pulang.
 * Anti-spam: kiriman ulang idempotent (client_ref), titik terlalu rapat
 * (<20 detik dan <15 m dari titik terakhir) tidak disimpan lagi.
 * Ringkasan harian: jarak tempuh (haversine, lompatan GPS tidak masuk
 * akal >150 km/jam tidak dihitung), durasi, titik awal/akhir, jeda
 * terlama, dan titik berhenti (>=10 menit dalam radius 75 m).
 */

class TechRouteHistoryError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
function fail(statusCode, message) {
  throw new TechRouteHistoryError(statusCode, message);
}
function asInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}
function cleanText(value, max) {
  return String(value || '').trim().slice(0, max);
}

const SOURCES = new Set([
  'gps', 'checkin', 'checkout', 'ticket', 'photo', 'emergency', 'manual'
]);

function ensureTechRouteHistorySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tech_route_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      technician_id INTEGER NOT NULL,
      route_date TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      accuracy_m REAL,
      speed_mps REAL,
      heading_deg REAL,
      source TEXT NOT NULL DEFAULT 'gps',
      ticket_id INTEGER,
      note TEXT DEFAULT '',
      client_ref TEXT DEFAULT '',
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE INDEX IF NOT EXISTS idx_tech_route_points_day
      ON tech_route_points(technician_id, route_date, recorded_at, id);
    CREATE INDEX IF NOT EXISTS idx_tech_route_points_date
      ON tech_route_points(route_date, technician_id);
  `);
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tech_route_points_client_ref
      ON tech_route_points(technician_id, client_ref)
      WHERE client_ref IS NOT NULL AND client_ref != ''`);
  } catch (_) { /* duplikat lama tidak memblokir */ }
}

/** Tanggal WIB (Asia/Jakarta) dari epoch ms: 'YYYY-MM-DD'. */
function wibDateOf(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(ms));
  const get = t => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function todayWib(nowMs = Date.now()) {
  return wibDateOf(nowMs);
}
function validDateText(value) {
  const s = cleanText(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return s;
}

/**
 * Waktu titik -> epoch ms. Terima epoch ms/detik, ISO, atau
 * 'YYYY-MM-DD HH:mm:ss' yang dianggap waktu WIB (server lokal).
 */
function parseRecordedAt(value, nowMs = Date.now()) {
  if (value === null || value === undefined || value === '') return nowMs;
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value).trim())) {
    const n = Number(value);
    return n < 1e12 ? n * 1000 : n;
  }
  const s = String(value).trim();
  const local = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (local) {
    const [, y, mo, d, h, mi, sec] = local;
    const probe = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +(sec || 0)));
    if (probe.getUTCFullYear() !== +y || probe.getUTCMonth() !== +mo - 1 ||
        probe.getUTCDate() !== +d || +h > 23 || +mi > 59 || +(sec || 0) > 59) {
      fail(400, 'Waktu titik GPS tidak valid.');
    }
    // WIB = UTC+7 tetap (tanpa DST).
    return Date.UTC(+y, +mo - 1, +d, +h - 7, +mi, +(sec || 0));
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) fail(400, 'Waktu titik GPS tidak valid.');
  return parsed;
}
function formatWib(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date(ms));
  const get = t => parts.find(p => p.type === t).value;
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`;
}

function haversineM(a, b) {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180;
  const la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function validateCoords(latRaw, lngRaw) {
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180 ||
      (lat === 0 && lng === 0)) {
    fail(400, 'Koordinat GPS tidak valid.');
  }
  return { lat, lng };
}
function optionalNumber(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name));
}
/**
 * Titik satu hari dari dua sumber yang sudah ada di aplikasi:
 * - tech_route_points (absen masuk/pulang + batch offline rute);
 * - tech_location_history (GPS real-time APK, services/techLocationService).
 * Digabung + dedupe agar admin melihat satu riwayat rute utuh per hari.
 */
function pointsForDay(db, technicianId, date) {
  ensureTechRouteHistorySchema(db);
  const own = db.prepare(`
    SELECT id, technician_id, route_date, recorded_at, lat, lng, accuracy_m,
           speed_mps, heading_deg, source, ticket_id, note
    FROM tech_route_points
    WHERE technician_id = ? AND route_date = ?
    ORDER BY recorded_at ASC, id ASC
  `).all(technicianId, date);
  let live = [];
  if (tableExists(db, 'tech_location_history')) {
    const [y, m, d] = date.split('-').map(Number);
    const startMs = Date.UTC(y, m - 1, d, -7, 0, 0);
    const endMs = startMs + 24 * 60 * 60 * 1000;
    live = db.prepare(`
      SELECT id, technician_id, lat, lng, accuracy_m, speed_mps, heading_deg,
             recorded_at_ms
      FROM tech_location_history
      WHERE technician_id = ? AND recorded_at_ms >= ? AND recorded_at_ms < ?
      ORDER BY recorded_at_ms ASC, id ASC
    `).all(technicianId, startMs, endMs).map(row => ({
      id: null,
      technician_id: row.technician_id,
      route_date: date,
      recorded_at: formatWib(Number(row.recorded_at_ms)),
      lat: row.lat,
      lng: row.lng,
      accuracy_m: row.accuracy_m,
      speed_mps: row.speed_mps,
      heading_deg: row.heading_deg,
      source: 'gps',
      ticket_id: null,
      note: ''
    }));
  }
  const seen = new Set();
  return [...own, ...live]
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at) ||
      Number(a.id || 0) - Number(b.id || 0) ||
      Number(a.lat) - Number(b.lat) || Number(a.lng) - Number(b.lng))
    .filter(point => {
      const key = `${point.recorded_at}|${Number(point.lat).toFixed(6)}|${Number(point.lng).toFixed(6)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}


/**
 * Catat satu titik rute. Mengembalikan { saved, duplicate, throttled, point }.
 * Titik peristiwa (checkin/checkout/ticket/emergency) tidak kena throttle.
 */
function recordPoint(db, input = {}, options = {}) {
  ensureTechRouteHistorySchema(db);
  const nowMs = options.nowMs || Date.now();
  const technicianId = asInt(input.technicianId ?? input.technician_id);
  if (!technicianId) fail(400, 'technicianId wajib ada untuk riwayat rute.');
  const { lat, lng } = validateCoords(
    input.lat ?? input.latitude, input.lng ?? input.longitude);
  const recordedMs = parseRecordedAt(
    input.recordedAt ?? input.recorded_at ?? input.capturedAt ?? input.timestamp, nowMs);
  if (recordedMs > nowMs + 10 * 60 * 1000) {
    fail(400, 'Waktu titik GPS di masa depan, periksa jam HP.');
  }
  if (recordedMs < nowMs - 30 * 24 * 60 * 60 * 1000) {
    fail(400, 'Titik GPS lebih dari 30 hari tidak dicatat lagi.');
  }
  const sourceRaw = cleanText(input.source, 30).toLowerCase();
  const source = SOURCES.has(sourceRaw) ? sourceRaw : 'gps';
  const clientRef = cleanText(input.clientRef ?? input.client_ref, 120);
  if (clientRef) {
    const existing = db.prepare(
      'SELECT * FROM tech_route_points WHERE technician_id = ? AND client_ref = ?'
    ).get(technicianId, clientRef);
    if (existing) return { saved: false, duplicate: true, throttled: false, point: existing };
  }
  const routeDate = wibDateOf(recordedMs);
  const recordedAt = formatWib(recordedMs);
  if (source === 'gps') {
    // Titik offline out-of-order tetap masuk pada posisi waktunya;
    // throttle hanya terhadap tetangga waktu terdekat (sebelum/sesudah).
    const merged = pointsForDay(db, technicianId, routeDate);
    for (const neighbor of merged) {
      const nMs = parseRecordedAt(neighbor.recorded_at, nowMs);
      const gapSec = Math.abs(recordedMs - nMs) / 1000;
      if (gapSec >= 20) continue;
      const distM = haversineM({ lat: neighbor.lat, lng: neighbor.lng }, { lat, lng });
      if (distM < 15) {
        return { saved: false, duplicate: false, throttled: true, point: neighbor };
      }
    }
  }
  const info = db.prepare(`
    INSERT INTO tech_route_points
      (technician_id, route_date, recorded_at, lat, lng, accuracy_m,
       speed_mps, heading_deg, source, ticket_id, note, client_ref)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    technicianId, routeDate, recordedAt, lat, lng,
    optionalNumber(input.accuracy ?? input.accuracy_m ?? input.accuracyM, 0, 100000),
    optionalNumber(input.speed ?? input.speed_mps ?? input.speedMps, 0, 200),
    optionalNumber(input.heading ?? input.heading_deg ?? input.headingDeg, 0, 360),
    source,
    asInt(input.ticketId ?? input.ticket_id),
    cleanText(input.note, 300),
    clientRef
  );
  const point = db.prepare('SELECT * FROM tech_route_points WHERE id = ?')
    .get(Number(info.lastInsertRowid));
  return { saved: true, duplicate: false, throttled: false, point };
}

/** Catat banyak titik sekaligus (sinkron offline APK), maks 500. */
function recordPoints(db, technicianId, points, options = {}) {
  if (!Array.isArray(points) || points.length === 0) {
    fail(400, 'Daftar titik GPS kosong.');
  }
  if (points.length > 500) fail(400, 'Terlalu banyak titik GPS sekaligus (maks 500).');
  const sortKey = p => {
    try {
      return parseRecordedAt(
        p?.recordedAt ?? p?.recorded_at ?? p?.capturedAt ?? p?.captured_at ?? p?.timestamp,
        options.nowMs || Date.now());
    } catch (_) { return Number.POSITIVE_INFINITY; }
  };
  const sorted = [...points].sort((a, b) => sortKey(a) - sortKey(b));
  let saved = 0; let duplicate = 0; let throttled = 0; let rejected = 0;
  const errors = [];
  for (const p of sorted) {
    try {
      const r = recordPoint(db, { ...(p || {}), technicianId }, options);
      if (r.saved) saved++;
      else if (r.duplicate) duplicate++;
      else throttled++;
    } catch (e) {
      rejected++;
      if (errors.length < 5) errors.push(e.message);
    }
  }
  return { saved, duplicate, throttled, rejected, errors };
}

function summarizePoints(points) {
  const summary = {
    point_count: points.length,
    distance_m: 0,
    distance_km: 0,
    duration_minutes: 0,
    moving_minutes: 0,
    stopped_minutes: 0,
    max_gap_minutes: 0,
    gps_jumps_ignored: 0,
    start_at: points.length ? points[0].recorded_at : null,
    end_at: points.length ? points[points.length - 1].recorded_at : null,
    start: points.length ? { lat: points[0].lat, lng: points[0].lng } : null,
    end: points.length
      ? { lat: points[points.length - 1].lat, lng: points[points.length - 1].lng }
      : null,
    stops: []
  };
  if (points.length < 2) return summary;
  const ms = points.map(p => parseRecordedAt(p.recorded_at));
  summary.duration_minutes = Math.round((ms[ms.length - 1] - ms[0]) / 60000);
  let movingSec = 0;
  for (let i = 1; i < points.length; i++) {
    const gapSec = Math.max(0, (ms[i] - ms[i - 1]) / 1000);
    summary.max_gap_minutes = Math.max(
      summary.max_gap_minutes, Math.round(gapSec / 60));
    const distM = haversineM(points[i - 1], points[i]);
    const speedKmh = gapSec > 0 ? (distM / gapSec) * 3.6 : Infinity;
    if (speedKmh > 150) {
      // Lompatan GPS (sinyal loncat) tidak dihitung sebagai jarak tempuh.
      summary.gps_jumps_ignored++;
      continue;
    }
    summary.distance_m += distM;
    if (distM >= 25) movingSec += gapSec;
  }
  summary.distance_m = Math.round(summary.distance_m);
  summary.distance_km = Math.round(summary.distance_m / 10) / 100;
  summary.moving_minutes = Math.round(movingSec / 60);
  summary.stopped_minutes = Math.max(
    0, summary.duration_minutes - summary.moving_minutes);
  // Titik berhenti: rangkaian titik dalam radius 75 m selama >=10 menit.
  let clusterStart = 0;
  for (let i = 1; i <= points.length; i++) {
    const within = i < points.length &&
      haversineM(points[clusterStart], points[i]) <= 75;
    if (!within) {
      const minutes = (ms[i - 1] - ms[clusterStart]) / 60000;
      if (minutes >= 10 && i - 1 > clusterStart) {
        summary.stops.push({
          lat: points[clusterStart].lat,
          lng: points[clusterStart].lng,
          from_at: points[clusterStart].recorded_at,
          until_at: points[i - 1].recorded_at,
          minutes: Math.round(minutes)
        });
      }
      clusterStart = i;
    }
  }
  return summary;
}


/** Rute satu teknisi pada satu tanggal (default hari ini WIB). */
function getDailyRoute(db, options = {}) {
  ensureTechRouteHistorySchema(db);
  const technicianId = asInt(options.technicianId ?? options.technician_id);
  if (!technicianId) fail(400, 'technicianId wajib ada.');
  const date = validDateText(options.date) || todayWib(options.nowMs);
  const tech = db.prepare('SELECT id, name FROM technicians WHERE id = ?')
    .get(technicianId);
  if (!tech) fail(404, 'Teknisi tidak ditemukan.');
  const points = pointsForDay(db, technicianId, date);
  return {
    technician_id: technicianId,
    technician_name: tech.name,
    date,
    points,
    summary: summarizePoints(points)
  };
}

/** Ringkasan semua teknisi pada satu tanggal (untuk admin). */
function listDailySummaries(db, options = {}) {
  ensureTechRouteHistorySchema(db);
  const date = validDateText(options.date) || todayWib(options.nowMs);
  const techs = db.prepare(`
    SELECT id, name, is_active FROM technicians ORDER BY name ASC
  `).all();
  return techs.map(tech => {
    const points = pointsForDay(db, tech.id, date);
    return {
      technician_id: tech.id,
      technician_name: tech.name,
      is_active: tech.is_active,
      date,
      summary: summarizePoints(points)
    };
  });
}

/** Titik terakhir tiap teknisi hari ini (pantau posisi terakhir). */
function latestPointsToday(db, options = {}) {
  ensureTechRouteHistorySchema(db);
  const date = validDateText(options.date) || todayWib(options.nowMs);
  const techs = db.prepare('SELECT id, name FROM technicians ORDER BY name ASC').all();
  const out = [];
  for (const tech of techs) {
    const points = pointsForDay(db, tech.id, date);
    if (!points.length) continue;
    const last = points[points.length - 1];
    out.push({
      technician_id: tech.id,
      technician_name: tech.name,
      recorded_at: last.recorded_at,
      lat: last.lat,
      lng: last.lng,
      accuracy_m: last.accuracy_m,
      source: last.source
    });
  }
  return out;
}

/** Hapus titik lebih lama dari N hari (default 180) — retensi riwayat. */
function pruneOldPoints(db, keepDays = 180, options = {}) {
  ensureTechRouteHistorySchema(db);
  const days = Math.max(30, Math.min(730, asInt(keepDays) || 180));
  const cutoff = wibDateOf((options.nowMs || Date.now()) - days * 24 * 60 * 60 * 1000);
  const info = db.prepare(
    'DELETE FROM tech_route_points WHERE route_date < ?'
  ).run(cutoff);
  return { deleted: Number(info.changes || 0), cutoff, keep_days: days };
}

module.exports = {
  TechRouteHistoryError,
  ensureTechRouteHistorySchema,
  recordPoint,
  recordPoints,
  getDailyRoute,
  listDailySummaries,
  latestPointsToday,
  pruneOldPoints,
  summarizePoints,
  pointsForDay,
  haversineM,
  todayWib,
  validDateText,
  parseRecordedAt,
  formatWib
};
