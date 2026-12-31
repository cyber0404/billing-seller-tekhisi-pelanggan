'use strict';
/**
 * GPS real-time teknisi + rute tugas terdekat.
 *
 * Privasi/keamanan:
 * - Titik hanya diterima dari akun teknisi yang sudah absen masuk
 *   (gerbang absensi di routes/customerAPI.js) dan hanya dibaca admin utama.
 * - Kasir/pelanggan/teknisi lain tidak mendapat daftar lokasi teknisi.
 * - Riwayat dipangkas 7 hari; titik lama (offline queue) tidak menimpa
 *   titik yang lebih baru.
 */
let defaultDb = null;
const techGeofence = require('./techGeofenceService');
const techGpsIntegrity = require('./techGpsIntegrityService');

const ONLINE_MS = 90 * 1000;
const STALE_MS = 5 * 60 * 1000;
const HISTORY_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Heartbeat APK: titik terakhir maks 10 menit, umur eksplisit
// pointAgeMs wajib konsisten dengan recordedAtMs (toleransi
// selisih jam HP vs server 5 menit, sama MAX_FUTURE_MS).
const MAX_HEARTBEAT_POINT_AGE_MS = 10 * 60 * 1000;
const POINT_AGE_SKEW_MS = 5 * 60 * 1000;
// ETA jujur tanpa API rute berbayar: jarak lurus GPS dikali faktor jalan
// pedesaan, kecepatan asumsi motor wajar. Selalu diberi rentang + label
// perkiraan, dan hanya dari GPS segar (<=5 menit) yang sedang tracking.
const ETA_ROAD_FACTOR = 1.35;
const ETA_DEFAULT_SPEED_KMH = 30;
const ETA_MIN_SPEED_KMH = 20;
const ETA_MAX_SPEED_KMH = 40;
const ETA_FRESH_MS = STALE_MS;

function fail(statusCode, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}
function num(v) {
  // Audit44 #12: boolean/array/spasi/'-6.2abc' bukan angka
  // (Number(true)=1 dulu jadi lat sah).
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // Audit45 #7: desimal koma Indonesia ('-6,2088',
  // '12,5') sama desimal titik; bentuk ribuan bertitik
  // tidak ditebak jadi koordinat.
  if (typeof v === 'string' &&
      /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(v.trim())) {
    const n = Number(v.trim().replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function clamp(v, min, max) {
  return v === null ? null : Math.min(max, Math.max(min, v));
}
// Audit42 #11: baterai hanya 0..100. Di luar rentang/tipe
// salah = belum terbaca (null), BUKAN di-clamp jadi 0/100
// yang memicu kritis/pulih palsu. Boolean bukan persen.
function parseBatteryPercent(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean' ||
      (typeof raw === 'string' && raw.trim() === '')) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  // Audit45 #7: baterai desimal koma ('5,5') terbaca.
  const n = typeof raw === 'number' ? raw
    : (/^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(raw.trim())
        ? Number(raw.trim().replace(',', '.')) : NaN);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n);
}
function parseBatteryCharging(raw) {
  if (raw === null || raw === undefined ||
      (typeof raw === 'string' && raw.trim() === '')) return null;
  if (raw === true || raw === 1) return 1;
  if (raw === false || raw === 0) return 0;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    // Audit46 #6: plugged/full/penuh = mengisi/penuh;
    // discharging/unplugged/tidak mengisi = tidak mengisi.
    const t = s.replace(/[\s-]+/g, '_');
    if (['true', '1', 'yes', 'ya', 'on', 'charging', 'mengisi', 'cas', 'dicas',
         'plugged', 'plugged_in', 'full', 'penuh', 'enabled', 'aktif'].includes(t)) return 1;
    if (['false', '0', 'no', 'tidak', 'off', 'not_charging', 'tidak_cas',
         'discharging', 'unplugged', 'tidak_mengisi', 'disabled', 'mati'].includes(t)) return 0;
  }
  return null;
}
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const rad = d => d * Math.PI / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}
function mapsUrl(lat, lng) {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${lat},${lng}`)}&travelmode=driving`;
}
function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name));
}
function columns(db, table) {
  if (!tableExists(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
}

function createService(db) {
  function ensureSchema() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tech_live_locations (
        technician_id INTEGER PRIMARY KEY REFERENCES technicians(id) ON DELETE CASCADE,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        accuracy_m REAL,
        speed_mps REAL,
        heading_deg REAL,
        provider TEXT DEFAULT '',
        battery_percent INTEGER,
        battery_charging INTEGER,
        is_mock INTEGER,
        gps_integrity_status TEXT DEFAULT 'trusted',
        gps_integrity_reasons TEXT DEFAULT '[]',
        elapsed_realtime_ms INTEGER,
        is_tracking INTEGER NOT NULL DEFAULT 1,
        recorded_at_ms INTEGER NOT NULL,
        received_at_ms INTEGER NOT NULL,
        updated_at DATETIME DEFAULT (NOW_LOCAL())
      );
      CREATE TABLE IF NOT EXISTS tech_location_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        technician_id INTEGER NOT NULL REFERENCES technicians(id) ON DELETE CASCADE,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        accuracy_m REAL,
        speed_mps REAL,
        heading_deg REAL,
        provider TEXT DEFAULT '',
        is_mock INTEGER,
        recorded_at_ms INTEGER NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tech_location_history_tech_time
        ON tech_location_history(technician_id, recorded_at_ms DESC);
    `);
    // Instalasi lama: kolom status mengisi daya untuk peringatan baterai.
    if (!columns(db, 'tech_live_locations').has('battery_charging')) {
      db.exec('ALTER TABLE tech_live_locations ADD COLUMN battery_charging INTEGER');
    }
    // Instalasi lama: bukti integritas GPS (mock location dsb.).
    for (const [col, ddl] of [
      ['is_mock', 'INTEGER'],
      ['gps_integrity_status', "TEXT DEFAULT 'trusted'"],
      ['gps_integrity_reasons', "TEXT DEFAULT '[]'"],
      ['elapsed_realtime_ms', 'INTEGER'],
      ['heartbeat', 'INTEGER'],
      ['point_age_ms', 'INTEGER']
    ]) {
      if (!columns(db, 'tech_live_locations').has(col)) {
        db.exec(`ALTER TABLE tech_live_locations ADD COLUMN ${col} ${ddl}`);
      }
    }
    if (!columns(db, 'tech_location_history').has('is_mock')) {
      db.exec('ALTER TABLE tech_location_history ADD COLUMN is_mock INTEGER');
    }
    techGpsIntegrity._withDb(db).ensureSchema();
  }

  function normalize(input = {}, nowMs = Date.now()) {
    // Audit46 #6: alias lon/long + koordinat gabungan
    // "lat,lng" (titik desimal) sama lat/lng terpisah.
    let lat = num(input.lat ?? input.latitude);
    let lng = num(input.lng ?? input.longitude ?? input.lon ?? input.long);
    if ((lat === null || lng === null) &&
        typeof (input.coords ?? input.coordinate ?? input.location) === 'string') {
      const parts = String(input.coords ?? input.coordinate ?? input.location)
        .split(/[,;]/).map((x) => num(x.trim()));
      if (parts.length === 2 && parts[0] !== null && parts[1] !== null) {
        lat = parts[0]; lng = parts[1];
      }
    }
    if (lat === null || lng === null || lat < -90 || lat > 90 ||
        lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
      throw fail(400, 'Koordinat GPS teknisi tidak valid.');
    }
    let recordedAtMs = num(input.recordedAtMs ?? input.recorded_at_ms ?? input.timestamp);
    // Audit46 #6: timestamp ISO teks terbaca sebagai waktu
    // titiknya, bukan diganti "sekarang" (titik lama tidak
    // menyamar segar).
    if (recordedAtMs === null &&
        typeof (input.recordedAt ?? input.recorded_at ?? input.timestamp) === 'string') {
      const parsed = Date.parse(String(
        input.recordedAt ?? input.recorded_at ?? input.timestamp).trim());
      if (Number.isFinite(parsed)) recordedAtMs = parsed;
    }
    if (recordedAtMs !== null && recordedAtMs < 100000000000) recordedAtMs *= 1000;
    // pointAgeMs + heartbeat dari APK (audit 14): diterima dan
    // DIVALIDASI, bukan diabaikan. Umur titik eksplisit agar
    // heartbeat titik lama tidak menyamar sebagai titik segar.
    const pointAgeRaw = input.pointAgeMs ?? input.point_age_ms;
    let pointAgeMs = pointAgeRaw === undefined || pointAgeRaw === null
      ? null : num(pointAgeRaw);
    if (pointAgeRaw !== undefined && pointAgeRaw !== null &&
        (pointAgeMs === null || pointAgeMs < 0 || pointAgeMs > MAX_AGE_MS)) {
      throw fail(400, 'Umur titik GPS (pointAgeMs) tidak valid.');
    }
    if (pointAgeMs !== null) pointAgeMs = Math.trunc(pointAgeMs);
    const heartbeatRaw = input.heartbeat;
    const hbToken = String(heartbeatRaw ?? '').trim().toLowerCase();
    const heartbeat = heartbeatRaw === true || heartbeatRaw === 1 ||
      ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'hidup'].includes(hbToken); // Audit46 #6
    if (heartbeatRaw !== undefined && heartbeatRaw !== null &&
        !heartbeat && heartbeatRaw !== false && heartbeatRaw !== 0 &&
        !['0', 'false', 'no', 'tidak', 'off', 'disabled', 'mati'].includes(hbToken)) {
      throw fail(400, 'Penanda heartbeat GPS tidak valid.');
    }
    if (recordedAtMs === null && pointAgeMs !== null) {
      recordedAtMs = nowMs - pointAgeMs;
    }
    if (recordedAtMs === null) recordedAtMs = nowMs;
    recordedAtMs = Math.trunc(recordedAtMs);
    if (recordedAtMs > nowMs + MAX_FUTURE_MS) {
      throw fail(400, 'Waktu GPS perangkat terlalu jauh di masa depan. Periksa jam HP teknisi.');
    }
    if (recordedAtMs < nowMs - MAX_AGE_MS) {
      throw fail(400, 'Titik GPS terlalu lama (lebih dari 24 jam) dan tidak dipakai sebagai posisi live.');
    }
    const serverPointAgeMs = Math.max(0, nowMs - recordedAtMs);
    if (pointAgeMs !== null &&
        Math.abs(pointAgeMs - serverPointAgeMs) > POINT_AGE_SKEW_MS) {
      throw fail(400, 'Umur titik GPS tidak cocok dengan waktu titiknya. Periksa jam HP teknisi.');
    }
    // Heartbeat teknisi diam: titik terakhir boleh berumur
    // >10 menit (posisi jujur basi, point_age_ms tetap umur
    // titiknya), tetapi kedatangan heartbeat tiap menit adalah
    // bukti GPS/aplikasi hidup di server (received_at_ms) dan
    // baterai dievaluasi dari heartbeat itu. Alarm GPS mati
    // memakai kesegaran heartbeat, bukan umur titik diam.
    // Batas 24 jam titik di atas tetap berlaku.
    // Audit46 #6: akurasi "12 m"/"12,5 meter" terbaca.
    const accuracyRaw46 = input.accuracyM ?? input.accuracy_m ?? input.accuracy;
    const accuracy = num(typeof accuracyRaw46 === 'string'
      ? accuracyRaw46.trim().replace(/\s*(m|meter|meters)$/i, '')
      : accuracyRaw46);
    if (accuracy !== null && (accuracy < 0 || accuracy > 5000)) {
      throw fail(400, 'Akurasi GPS tidak valid.');
    }
    const battery = parseBatteryPercent(
      input.batteryPercent ?? input.battery_percent ??
      input.batteryLevel ?? input.battery_level); // Audit44 #12 alias
    const batteryCharging = parseBatteryCharging(
      input.batteryCharging ?? input.battery_charging ??
      input.charging ?? input.isCharging);
    // Audit42 #5: alias mock sama absensi; nilai hadir tidak
    // dikenal ditolak, tidak dipercaya sebagai GPS asli.
    let isMock;
    try {
      isMock = require('../utils/attendanceRules').parseMockFlag(input);
    } catch (e) { throw fail(400, e.message); }
    const satellites = num(input.satellites ?? input.satelliteCount);
    let elapsedRealtimeMs = num(
      input.elapsedRealtimeMs ?? input.elapsed_realtime_ms ??
      (input.elapsedRealtimeNanos ? Number(input.elapsedRealtimeNanos) / 1000000 : null));
    if (elapsedRealtimeMs !== null) elapsedRealtimeMs = Math.trunc(elapsedRealtimeMs);
    return {
      lat, lng,
      accuracy_m: accuracy,
      speed_mps: clamp(num(input.speedMps ?? input.speed_mps ?? input.speed), 0, 100),
      heading_deg: clamp(num(input.headingDeg ?? input.heading_deg ?? input.heading), 0, 360),
      provider: String(input.provider || '').trim().slice(0, 40),
      battery_percent: battery,
      battery_charging: batteryCharging,
      is_mock: isMock,
      satellites: satellites === null ? null : Math.max(0, Math.trunc(satellites)),
      elapsed_realtime_ms: elapsedRealtimeMs,
      recorded_at_ms: recordedAtMs,
      received_at_ms: nowMs,
      heartbeat: heartbeat ? 1 : 0,
      point_age_ms: pointAgeMs === null ? serverPointAgeMs : pointAgeMs
    };
  }

  function record(technicianId, input = {}, nowMs = Date.now()) {
    ensureSchema();
    const techId = Math.trunc(num(technicianId) || 0);
    const tech = techId ? db.prepare(
      'SELECT id, name, is_active FROM technicians WHERE id = ?'
    ).get(techId) : null;
    if (!tech || !['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't'].includes(
        String(tech.is_active ?? '1').trim().toLowerCase())) {
      throw fail(401, 'Akun teknisi tidak ditemukan atau tidak aktif.');
    } // Audit44 #12 is_active legacy
    const p = normalize(input, nowMs);
    const previous = db.prepare(
      'SELECT * FROM tech_live_locations WHERE technician_id = ?'
    ).get(techId);
    // Audit41 #3: titik lama masa depan jauh (legacy/jam HP
    // salah) tidak mengunci titik baru yang sah selamanya.
    const previousFutureLegacy = previous &&
      Number(previous.recorded_at_ms) > nowMs + MAX_FUTURE_MS;
    if (previous && !previousFutureLegacy &&
        Number(previous.recorded_at_ms) > p.recorded_at_ms) {
      if (p.heartbeat && Number(previous.is_tracking ?? 1) === 1) {
        // Heartbeat titik sama/lebih lama: posisi tidak mundur,
        // tetapi kedatangan + baterai terbaru tercatat.
        db.prepare(`UPDATE tech_live_locations
          SET received_at_ms = ?, heartbeat = 1,
              battery_percent = COALESCE(?, battery_percent),
              battery_charging = COALESCE(?, battery_charging),
              point_age_ms = ?, updated_at = (NOW_LOCAL())
          WHERE technician_id = ?`)
          .run(nowMs, p.battery_percent, p.battery_charging,
            Math.max(0, nowMs - Number(previous.recorded_at_ms)), techId);
        const savedHb = db.prepare(
          'SELECT * FROM tech_live_locations WHERE technician_id = ?').get(techId);
        return { accepted: true, stale: false, heartbeat: true,
          quarantined: false,
          integrity: { quarantined: false, notify: null },
          location: decorate(savedHb, nowMs) };
      }
      return { accepted: false, stale: true, location: decorate(previous, nowMs) };
    }
    // Deteksi GPS palsu: titik mock/lompatan mustahil dikarantina,
    // tidak menimpa posisi tepercaya terakhir.
    const integrity = techGpsIntegrity._withDb(db)
      .evaluatePoint(tech, previousFutureLegacy ? null : previous, p, nowMs);
    if (integrity.quarantined) {
      return {
        accepted: false, stale: false, quarantined: true,
        integrity, location: previous ? decorate(previous, nowMs) : null
      };
    }

    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO tech_live_locations (
          technician_id, lat, lng, accuracy_m, speed_mps, heading_deg,
          provider, battery_percent, battery_charging, is_mock,
          gps_integrity_status, gps_integrity_reasons, elapsed_realtime_ms,
          heartbeat, point_age_ms,
          is_tracking, recorded_at_ms, received_at_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, (NOW_LOCAL()))
        ON CONFLICT(technician_id) DO UPDATE SET
          lat=excluded.lat, lng=excluded.lng, accuracy_m=excluded.accuracy_m,
          speed_mps=excluded.speed_mps, heading_deg=excluded.heading_deg,
          provider=excluded.provider, battery_percent=excluded.battery_percent,
          battery_charging=excluded.battery_charging,
          is_mock=excluded.is_mock,
          gps_integrity_status=excluded.gps_integrity_status,
          gps_integrity_reasons=excluded.gps_integrity_reasons,
          elapsed_realtime_ms=excluded.elapsed_realtime_ms,
          heartbeat=excluded.heartbeat,
          point_age_ms=excluded.point_age_ms,
          is_tracking=1, recorded_at_ms=excluded.recorded_at_ms,
          received_at_ms=excluded.received_at_ms, updated_at=(NOW_LOCAL())
      `).run(
        techId, p.lat, p.lng, p.accuracy_m, p.speed_mps, p.heading_deg,
        p.provider, p.battery_percent, p.battery_charging,
        p.is_mock === null ? null : p.is_mock ? 1 : 0,
        integrity.status, JSON.stringify(integrity.reasons || []),
        p.elapsed_realtime_ms, p.heartbeat, p.point_age_ms,
        p.recorded_at_ms, p.received_at_ms
      );

      const lastHistory = db.prepare(`
        SELECT lat, lng, recorded_at_ms FROM tech_location_history
        WHERE technician_id = ? ORDER BY recorded_at_ms DESC, id DESC LIMIT 1
      `).get(techId);
      const moved = !lastHistory ||
        haversineMeters(lastHistory.lat, lastHistory.lng, p.lat, p.lng) >= 10;
      const waited = !lastHistory ||
        p.recorded_at_ms - Number(lastHistory.recorded_at_ms) >= 60000;
      if (moved || waited) {
        db.prepare(`
          INSERT INTO tech_location_history (
            technician_id, lat, lng, accuracy_m, speed_mps, heading_deg,
            provider, is_mock, recorded_at_ms, received_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          techId, p.lat, p.lng, p.accuracy_m, p.speed_mps, p.heading_deg,
          p.provider, p.is_mock === null ? null : p.is_mock ? 1 : 0,
          p.recorded_at_ms, p.received_at_ms
        );
      }
      db.prepare('DELETE FROM tech_location_history WHERE recorded_at_ms < ?')
        .run(nowMs - HISTORY_KEEP_MS);
    });
    tx();
    const saved = db.prepare(
      'SELECT * FROM tech_live_locations WHERE technician_id = ?'
    ).get(techId);
    return { accepted: true, stale: false, quarantined: false, integrity, location: decorate(saved, nowMs) };
  }

  function stop(technicianId, nowMs = Date.now()) {
    ensureSchema();
    const techId = Math.trunc(num(technicianId) || 0);
    if (!techId) return { stopped: false };
    const result = db.prepare(`
      UPDATE tech_live_locations
      SET is_tracking = 0, received_at_ms = ?, updated_at = (NOW_LOCAL())
      WHERE technician_id = ?
    `).run(nowMs, techId);
    return { stopped: result.changes > 0 };
  }

  function decorate(row, nowMs = Date.now()) {
    if (!row || row.lat === null || row.lat === undefined) return null;
    const receivedAtMs = Number(row.received_at_ms || 0);
    // Status/umur dari waktu GPS direkam, bukan waktu server menerima:
    // titik lama yang baru terkirim tidak boleh tampil online.
    const recordedAtMs = Number(row.recorded_at_ms || 0) || receivedAtMs;
    const ageMs = Math.max(0, nowMs - recordedAtMs);
    const receivedAgeMs = Math.max(0, nowMs - receivedAtMs);
    const tracking = Number(row.is_tracking ?? 1) === 1;
    // GPS hidup = titik segar ATAU heartbeat tiba segar
    // (teknisi diam, titik lama). Umur posisi tetap ageMs.
    const heartbeatFresh = tracking && Number(row.heartbeat || 0) === 1 &&
      receivedAgeMs <= ONLINE_MS;
    const gpsAlive = tracking && (ageMs <= ONLINE_MS || heartbeatFresh);
    const status = !tracking ? 'stopped'
      : recordedAtMs > nowMs + MAX_FUTURE_MS ? 'future'
      : ageMs <= ONLINE_MS ? 'online'
      : ageMs <= STALE_MS ? 'stale'
      : 'offline';
    return {
      technician_id: Number(row.technician_id),
      lat: Number(row.lat),
      lng: Number(row.lng),
      accuracy_m: row.accuracy_m === null || row.accuracy_m === undefined ? null : Number(row.accuracy_m),
      speed_mps: row.speed_mps === null || row.speed_mps === undefined ? null : Number(row.speed_mps),
      speed_kmh: row.speed_mps === null || row.speed_mps === undefined
        ? null : Math.round(Number(row.speed_mps) * 3.6 * 10) / 10,
      heading_deg: row.heading_deg === null || row.heading_deg === undefined ? null : Number(row.heading_deg),
      provider: row.provider || '',
      is_mock: row.is_mock === null || row.is_mock === undefined
        ? null : Number(row.is_mock) === 1,
      gps_integrity_status: row.gps_integrity_status || 'trusted',
      gps_integrity_reasons: (() => {
        try { return JSON.parse(row.gps_integrity_reasons || '[]'); } catch (_) { return []; }
      })(),
      // Baris legacy di luar 0..100 = belum terbaca.
      battery_percent: parseBatteryPercent(row.battery_percent),
      battery_charging: parseBatteryCharging(row.battery_charging) === null
        ? null : parseBatteryCharging(row.battery_charging) === 1,
      // Audit43 #7: persen kosong + charging terbaca =
      // 'charging' (bukan belum terbaca total/kritis palsu).
      battery_level: parseBatteryCharging(row.battery_charging) === 1
        ? 'charging'
        : parseBatteryPercent(row.battery_percent) === null
        ? null
        : parseBatteryPercent(row.battery_percent) <= 10 ? 'critical'
        : parseBatteryPercent(row.battery_percent) <= 20 ? 'low' : 'normal',
      is_tracking: tracking,
      status,
      heartbeat: row.heartbeat === null || row.heartbeat === undefined
        ? null : Number(row.heartbeat) === 1,
      heartbeat_fresh: heartbeatFresh,
      heartbeat_age_seconds: Number(row.heartbeat || 0) === 1
        ? Math.round(receivedAgeMs / 1000) : null,
      gps_alive: gpsAlive,
      stationary: Boolean(heartbeatFresh && ageMs > ONLINE_MS),
      point_age_ms: ageMs,
      age_seconds: Math.round(ageMs / 1000),
      received_age_seconds: Math.round(receivedAgeMs / 1000),
      recorded_at_ms: Number(row.recorded_at_ms || 0),
      received_at_ms: receivedAtMs,
      recorded_at: new Date(Number(row.recorded_at_ms || receivedAtMs)).toISOString(),
      received_at: new Date(receivedAtMs).toISOString(),
      maps_url: mapsUrl(row.lat, row.lng)
    };
  }

  function openTasks(technicianId = null) {
    ensureSchema();
    const ticketCols = columns(db, 'tickets');
    const customerCols = columns(db, 'customers');
    if (!ticketCols.size || !customerCols.size) return [];
    const priority = ticketCols.has('priority') ? 't.priority' : "'normal'";
    const emergency = ticketCols.has('is_emergency') ? 't.is_emergency' : '0';
    const scheduled = ticketCols.has('scheduled_at') ? 't.scheduled_at' : 'NULL';
    const tripStarted = ticketCols.has('started_trip_at') ? 't.started_trip_at' : 'NULL';
    const arrived = ticketCols.has('arrived_at') ? 't.arrived_at' : 'NULL';
    const workStarted = ticketCols.has('work_started_at') ? 't.work_started_at' : 'NULL';
    const customerLat = customerCols.has('lat') ? 'c.lat' : 'NULL';
    const customerLng = customerCols.has('lng') ? 'c.lng' : 'NULL';
    const params = [];
    let whereTech = '';
    if (technicianId !== null && technicianId !== undefined) {
      whereTech = 'AND t.technician_id = ?';
      params.push(Number(technicianId));
    }
    return db.prepare(`
      SELECT t.id, t.customer_id, t.technician_id, t.subject, t.status,
             ${priority} AS priority, ${emergency} AS is_emergency,
             ${scheduled} AS scheduled_at, ${tripStarted} AS started_trip_at,
             ${arrived} AS arrived_at, ${workStarted} AS work_started_at, t.created_at,
             c.name AS customer_name, c.phone AS customer_phone,
             c.address AS customer_address, c.area AS customer_area,
             ${customerLat} AS customer_lat, ${customerLng} AS customer_lng,
             tech.name AS technician_name
      FROM tickets t
      LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status, ''))), '-', '_'), ' ', '_')
              IN ('open', 'in_progress', 'pending') ${whereTech}
      ORDER BY ${emergency} DESC, t.created_at ASC, t.id ASC
      LIMIT 200
    `).all(...params);
  }

  function taskPoint(task) {
    const lat = num(task.customer_lat);
    const lng = num(task.customer_lng);
    if (lat === null || lng === null || lat < -90 || lat > 90 ||
        lng < -180 || lng > 180 || (lat === 0 && lng === 0)) return null;
    return { lat, lng };
  }

  // Perkiraan waktu tiba dari satu titik GPS ke titik pelanggan.
  // Mengembalikan null bila GPS tidak segar/tidak tracking: lebih baik
  // bilang belum bisa diperkirakan daripada mengarang angka.
  function estimateEta(location, point, nowMs = Date.now()) {
    if (!location || !point) return null;
    if (!location.is_tracking) return null;
    // Audit39 #1: kesegaran ETA dari waktu GPS DIREKAM, bukan
    // waktu server menerima. Titik lama antrean offline yang
    // baru terkirim (received segar, recorded basi/offline)
    // tidak boleh menghasilkan ETA segar.
    const recordedAtMs = Number(location.recorded_at_ms || 0);
    const ageMs = Math.max(0, nowMs - recordedAtMs);
    if (!recordedAtMs || recordedAtMs > nowMs + MAX_FUTURE_MS ||
        ageMs > ETA_FRESH_MS ||
        location.status === 'offline' || location.status === 'stopped' ||
        location.status === 'future') {
      return null;
    }
    const straightM = haversineMeters(location.lat, location.lng, point.lat, point.lng);
    const roadM = Math.round(straightM * ETA_ROAD_FACTOR);
    const liveKmh = location.speed_kmh === null || location.speed_kmh === undefined
      ? null : Number(location.speed_kmh);
    // Kecepatan sesaat hanya dipakai bila masuk akal untuk motor di jalan
    // desa; berhenti/sangat pelan/terlalu kencang memakai asumsi wajar.
    const speedKmh = liveKmh !== null && liveKmh >= 10 && liveKmh <= 60
      ? Math.min(ETA_MAX_SPEED_KMH, Math.max(ETA_MIN_SPEED_KMH, liveKmh))
      : ETA_DEFAULT_SPEED_KMH;
    const minutesAt = kmh => Math.max(1, Math.ceil((roadM / 1000) / kmh * 60));
    const etaMinutes = roadM <= 200 ? 1 : minutesAt(speedKmh);
    const etaMin = roadM <= 200 ? 1 : Math.min(etaMinutes, minutesAt(ETA_MAX_SPEED_KMH));
    const etaMax = roadM <= 200 ? 3 : Math.max(etaMinutes, minutesAt(ETA_MIN_SPEED_KMH));
    return {
      eta_minutes: etaMinutes,
      eta_min_minutes: etaMin,
      eta_max_minutes: etaMax,
      eta_text: etaMin === etaMax
        ? `±${etaMinutes} menit lagi`
        : `±${etaMin}–${etaMax} menit lagi`,
      arrival_at: new Date(nowMs + etaMinutes * 60000).toISOString(),
      distance_m: straightM,
      road_distance_m: roadM,
      assumed_speed_kmh: Math.round(speedKmh),
      gps_age_seconds: Math.round(ageMs / 1000),
      basis: 'Perkiraan dari GPS teknisi terakhir dan jarak jalan perkiraan; ' +
        'bisa berubah karena jalan/kondisi di lapangan.'
    };
  }

  // ETA satu tiket untuk pelanggan/admin. Koordinat teknisi TIDAK ikut
  // dikembalikan: pelanggan cukup tahu perkiraan tiba, bukan posisi persis.
  function etaForTicket(ticketId, nowMs = Date.now()) {
    ensureSchema();
    const task = openTasks().find(t => Number(t.id) === Number(ticketId));
    if (!task) return null;
    const base = {
      ticket_id: Number(task.id),
      technician_id: task.technician_id ? Number(task.technician_id) : null,
      technician_name: task.technician_name || '',
      status: task.status || '',
      started_trip_at: task.started_trip_at || null,
      arrived_at: task.arrived_at || null
    };
    if (task.arrived_at || task.work_started_at) {
      return { ...base, state: 'arrived', eta_minutes: 0,
        eta_text: 'Teknisi sudah tiba di lokasi.', arrival_at: null };
    }
    if (!task.technician_id) {
      return { ...base, state: 'unassigned', eta_minutes: null,
        eta_text: 'Teknisi belum ditugaskan, perkiraan tiba belum ada.' };
    }
    if (!task.started_trip_at) {
      return { ...base, state: 'not_departed', eta_minutes: null,
        eta_text: 'Teknisi belum berangkat, perkiraan tiba belum ada.' };
    }
    const point = taskPoint(task);
    if (!point) {
      return { ...base, state: 'no_customer_gps', eta_minutes: null,
        eta_text: 'Teknisi sedang menuju lokasi; titik GPS pelanggan belum tercatat, ' +
          'jadi perkiraan tiba belum bisa dihitung.' };
    }
    const liveRow = db.prepare(
      'SELECT * FROM tech_live_locations WHERE technician_id = ?'
    ).get(Number(task.technician_id));
    const location = decorate(liveRow, nowMs);
    const eta = estimateEta(location, point, nowMs);
    if (!eta) {
      return { ...base, state: 'gps_stale', eta_minutes: null,
        eta_text: 'Teknisi sedang menuju lokasi; GPS teknisi belum segar, ' +
          'jadi perkiraan tiba belum bisa dihitung.' };
    }
    return { ...base, state: 'en_route', ...eta };
  }

  // ETA semua tiket terbuka satu pelanggan (portal/API pelanggan).
  function etaForCustomerTickets(customerId, nowMs = Date.now()) {
    ensureSchema();
    const cid = Math.trunc(num(customerId) || 0);
    if (!cid) return {};
    const out = {};
    for (const task of openTasks()) {
      if (Number(task.customer_id) !== cid) continue;
      const eta = etaForTicket(task.id, nowMs);
      if (eta) out[Number(task.id)] = eta;
    }
    return out;
  }

  function routeFor(technicianId, nowMs = Date.now()) {
    ensureSchema();
    const techId = Math.trunc(num(technicianId) || 0);
    const tech = db.prepare(
      'SELECT id, name, phone, area, is_active FROM technicians WHERE id = ?'
    ).get(techId);
    if (!tech) throw fail(404, 'Teknisi tidak ditemukan.');
    const liveRow = db.prepare(
      'SELECT * FROM tech_live_locations WHERE technician_id = ?'
    ).get(techId);
    const location = decorate(liveRow, nowMs);
    const tasks = openTasks(techId);
    const withPoint = [];
    const withoutPoint = [];
    for (const task of tasks) {
      const point = taskPoint(task);
      const base = {
        ticket_id: Number(task.id),
        customer_id: Number(task.customer_id),
        customer_name: task.customer_name || '',
        customer_phone: task.customer_phone || '',
        customer_address: task.customer_address || '',
        customer_area: task.customer_area || '',
        subject: task.subject || '',
        status: task.status || '',
        priority: task.priority || 'normal',
        is_emergency: Number(task.is_emergency || 0) === 1,
        scheduled_at: task.scheduled_at || null,
        lat: point ? point.lat : null,
        lng: point ? point.lng : null,
        maps_url: point ? mapsUrl(point.lat, point.lng) : null
      };
      if (point) withPoint.push(base); else withoutPoint.push(base);
    }

    // Urutan kunjungan nearest-neighbor dari posisi teknisi. Darurat tetap
    // didahulukan sebagai kelompok pertama, lalu rute terdekat di dalamnya.
    const ordered = [];
    if (location) {
      let cursor = { lat: location.lat, lng: location.lng };
      const remaining = [...withPoint];
      while (remaining.length) {
        remaining.sort((a, b) => {
          if (a.is_emergency !== b.is_emergency) return a.is_emergency ? -1 : 1;
          return haversineMeters(cursor.lat, cursor.lng, a.lat, a.lng) -
            haversineMeters(cursor.lat, cursor.lng, b.lat, b.lng);
        });
        const next = remaining.shift();
        const leg = haversineMeters(cursor.lat, cursor.lng, next.lat, next.lng);
        const directEta = estimateEta(location, next, nowMs);
        const legEta = estimateEta(
          { ...location, lat: cursor.lat, lng: cursor.lng }, next, nowMs);
        const previousCumulative = ordered.length
          ? Number(ordered[ordered.length - 1].cumulative_travel_minutes || 0) : 0;
        ordered.push({
          ...next,
          route_order: ordered.length + 1,
          distance_m: leg,
          distance_from_technician_m: haversineMeters(location.lat, location.lng, next.lat, next.lng),
          // ETA langsung dari posisi sekarang + ETA perjalanan kumulatif
          // mengikuti urutan rute (belum termasuk waktu pengerjaan di
          // pelanggan sebelumnya, jadi diberi label perjalanan saja).
          eta_minutes: directEta ? directEta.eta_minutes : null,
          eta_text: directEta ? directEta.eta_text : null,
          eta_arrival_at: directEta ? directEta.arrival_at : null,
          leg_travel_minutes: legEta ? legEta.eta_minutes : null,
          cumulative_travel_minutes: legEta
            ? previousCumulative + legEta.eta_minutes : null
        });
        cursor = next;
      }
    } else {
      ordered.push(...withPoint.map((task, i) => ({
        ...task, route_order: i + 1, distance_m: null, distance_from_technician_m: null
      })));
    }
    const totalDistanceM = location
      ? ordered.reduce((sum, task) => sum + Number(task.distance_m || 0), 0)
      : null;
    const routeMapsUrl = location && ordered.length
      ? 'https://www.google.com/maps/dir/?api=1&travelmode=driving' +
        `&origin=${encodeURIComponent(`${location.lat},${location.lng}`)}` +
        `&destination=${encodeURIComponent(`${ordered[ordered.length - 1].lat},${ordered[ordered.length - 1].lng}`)}` +
        (ordered.length > 1
          ? `&waypoints=${encodeURIComponent(ordered.slice(0, -1).map(t => `${t.lat},${t.lng}`).join('|'))}`
          : '')
      : null;
    return {
      technician: tech,
      location,
      route: ordered,
      tasks_without_gps: withoutPoint,
      nearest_task: ordered[0] || null,
      total_distance_m: totalDistanceM,
      route_maps_url: routeMapsUrl,
      generated_at: new Date(nowMs).toISOString()
    };
  }

  function listLive(nowMs = Date.now()) {
    ensureSchema();
    const attendanceExists = tableExists(db, 'attendance');
    // Skema absensi sangat lama belum punya check_out_time: panel GPS
    // tidak boleh mati total karenanya.
    const checkOutExpr = attendanceExists &&
      columns(db, 'attendance').has('check_out_time')
      ? 'a.check_out_time' : 'NULL';
    const rows = db.prepare(`
      SELECT tech.id AS technician_id, tech.name, tech.username, tech.phone,
             tech.area, tech.is_active,
             loc.lat, loc.lng, loc.accuracy_m, loc.speed_mps, loc.heading_deg,
             loc.provider, loc.battery_percent, loc.battery_charging, loc.is_mock,
             loc.gps_integrity_status, loc.gps_integrity_reasons, loc.is_tracking,
             loc.recorded_at_ms, loc.received_at_ms, loc.heartbeat,
             ${attendanceExists ? `(
               -- Audit38 #4: sesi aktif lewat tengah malam
               -- (masuk kemarin, belum pulang) tetap checked_in
               -- hari ini; baris hari ini hanya cadangan bila
               -- tidak ada sesi aktif. NOW_LOCAL = zona setting.
               SELECT CASE
                   WHEN LOWER(TRIM(COALESCE(a.status, ''))) = 'checked_in'
                     AND NULLIF(TRIM(${checkOutExpr}), '') IS NOT NULL
                   THEN 'checked_out'
                   WHEN LOWER(TRIM(COALESCE(a.status, ''))) = 'checked_in'
                     AND NULLIF(TRIM(${checkOutExpr}), '') IS NULL
                     AND date(a.check_in_time) < date(NOW_LOCAL())
                   THEN 'zombie'
                   ELSE LOWER(TRIM(COALESCE(a.status, ''))) END
                 FROM attendance a
               WHERE LOWER(TRIM(COALESCE(a.employee_type, ''))) = 'technician'
                 AND a.employee_id = tech.id
                 AND ((LOWER(TRIM(COALESCE(a.status, ''))) = 'checked_in'
                     AND NULLIF(TRIM(${checkOutExpr}), '') IS NULL
                     AND date(a.check_in_time) >= date(NOW_LOCAL(), '-1 day')
                     AND a.check_in_time <= datetime(NOW_LOCAL(), '+5 minutes'))
                   OR date(a.check_in_time) = date(NOW_LOCAL()))
               ORDER BY CASE WHEN LOWER(TRIM(COALESCE(a.status, ''))) = 'checked_in'
                   AND NULLIF(TRIM(${checkOutExpr}), '') IS NULL THEN 0 ELSE 1 END,
                 a.id DESC LIMIT 1
             )` : 'NULL'} AS attendance_status
      FROM technicians tech
      LEFT JOIN tech_live_locations loc ON loc.technician_id = tech.id
      ORDER BY tech.is_active DESC, tech.name ASC
    `).all();
    let geofenceByTech = new Map();
    try {
      geofenceByTech = techGeofence._withDb(db, { fromSettings: true }).statusByTechnician(nowMs);
    } catch (_) { /* panel GPS tetap tampil walau geofence belum siap */ }
    let integrityByTech = new Map();
    try {
      integrityByTech = techGpsIntegrity._withDb(db).statusByTechnician(nowMs);
    } catch (_) { /* panel GPS tetap tampil walau integritas belum siap */ }
    return rows.map(row => {
      const location = decorate(row, nowMs);
      const route = location ? routeFor(row.technician_id, nowMs) : null;
      return {
        technician_id: Number(row.technician_id),
        name: row.name,
        username: row.username,
        phone: row.phone || '',
        area: row.area || '',
        is_active: row.is_active === true || row.is_active === 1 || ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't'].includes(String(row.is_active ?? '1').trim().toLowerCase()), // Audit45 #4
        attendance_status: row.attendance_status || 'none',
        checked_in: String(row.attendance_status || '').trim().toLowerCase() === 'checked_in',
        location,
        gps_status: location ? location.status : 'never',
        nearest_task: route ? route.nearest_task : null,
        route_task_count: route ? route.route.length : 0,
        tasks_without_gps_count: route ? route.tasks_without_gps.length : 0,
        route_maps_url: route ? route.route_maps_url : null,
        geofence: geofenceByTech.get(Number(row.technician_id)) || null,
        gps_integrity: integrityByTech.get(Number(row.technician_id)) || null
      };
    });
  }

  // Payload tampilan web admin + APK admin (30 Des 2026): hanya field
  // yang benar-benar dipakai layar. Nomor HP teknisi/pelanggan, alamat
  // pelanggan, dan koordinat mentah tidak ikut terkirim; tombol Posisi/
  // Rute tetap lewat maps_url. listLive() utuh tetap untuk kebutuhan
  // internal server (rekomendasi teknisi terdekat).
  function listLiveDisplay(nowMs = Date.now()) {
    return listLive(nowMs).map(t => {
      const loc = t.location;
      const near = t.nearest_task;
      const geo = t.geofence;
      const integ = t.gps_integrity;
      return {
        technician_id: t.technician_id,
        name: t.name,
        checked_in: t.checked_in,
        gps_status: t.gps_status,
        location: loc ? {
          age_seconds: loc.age_seconds,
          heartbeat_fresh: loc.heartbeat_fresh,
          heartbeat_age_seconds: loc.heartbeat_age_seconds,
          gps_alive: loc.gps_alive,
          stationary: loc.stationary,
          accuracy_m: loc.accuracy_m,
          speed_kmh: loc.speed_kmh,
          battery_percent: loc.battery_percent,
          battery_charging: loc.battery_charging,
          maps_url: loc.maps_url
        } : null,
        nearest_task: near ? {
          customer_name: near.customer_name,
          subject: near.subject,
          distance_from_technician_m: near.distance_from_technician_m,
          eta_text: near.eta_text || null
        } : null,
        tasks_without_gps_count: t.tasks_without_gps_count,
        route_maps_url: t.route_maps_url,
        geofence: geo ? {
          phase: geo.phase,
          ticket_id: geo.ticket_id,
          distance_m: geo.distance_m,
          outside_minutes: geo.outside_minutes
        } : null,
        gps_integrity: integ ? {
          status: integ.status,
          active: integ.active,
          recovering: Boolean(integ.recovering),
          reasons: integ.reasons || []
        } : null
      };
    });
  }

  function nearestTechniciansForTicket(ticketId, nowMs = Date.now()) {
    ensureSchema();
    const task = openTasks().find(t => Number(t.id) === Number(ticketId));
    if (!task) throw fail(404, 'Tiket terbuka tidak ditemukan.');
    const point = taskPoint(task);
    if (!point) {
      return { ticket_id: Number(task.id), customer_name: task.customer_name || '', has_gps: false, technicians: [] };
    }
    const technicians = listLive(nowMs)
      .filter(t => t.is_active && t.checked_in && t.location &&
        !['stopped', 'future'].includes(t.location.status))
      .map(t => {
        const eta = estimateEta(t.location, point, nowMs);
        return {
          ...t,
          distance_m: haversineMeters(t.location.lat, t.location.lng, point.lat, point.lng),
          // Perkiraan bila berangkat sekarang; bukan janji ke pelanggan
          // sebelum teknisi benar-benar menekan berangkat.
          eta_if_depart_now_minutes: eta ? eta.eta_minutes : null,
          eta_if_depart_now_text: eta ? eta.eta_text : null
        };
      })
      .sort((a, b) => a.distance_m - b.distance_m);
    return {
      ticket_id: Number(task.id),
      customer_name: task.customer_name || '',
      customer_address: task.customer_address || '',
      has_gps: true,
      lat: point.lat,
      lng: point.lng,
      maps_url: mapsUrl(point.lat, point.lng),
      technicians
    };
  }

  function history(technicianId, limit = 200) {
    ensureSchema();
    const techId = Math.trunc(num(technicianId) || 0);
    const safeLimit = Math.min(1000, Math.max(1, Math.trunc(num(limit) || 200)));
    return db.prepare(`
      SELECT * FROM tech_location_history
      WHERE technician_id = ?
      ORDER BY recorded_at_ms DESC, id DESC
      LIMIT ?
    `).all(techId, safeLimit).reverse().map(row => decorate({
      ...row, is_tracking: 1, battery_percent: null, battery_charging: null
    }, Number(row.received_at_ms || row.recorded_at_ms)));
  }

  return {
    ensureSchema, record, stop, listLive, listLiveDisplay, routeFor,
    nearestTechniciansForTicket, history, etaForTicket, etaForCustomerTickets,
    _haversineMeters: haversineMeters, _estimateEta: estimateEta,
    _normalize: normalize, _decorate: decorate,
    _parseBatteryPercent: parseBatteryPercent,
    _parseBatteryCharging: parseBatteryCharging
  };
}

// Database utama dimuat malas: tes unit memakai _withDb(db sementara)
// tanpa membuat database/billing.db di paket GitHub.
const lazy = {};
for (const method of ['ensureSchema', 'record', 'stop', 'listLive', 'listLiveDisplay', 'routeFor', 'nearestTechniciansForTicket', 'history', 'etaForTicket', 'etaForCustomerTickets']) {
  lazy[method] = (...args) => {
    if (!defaultDb) defaultDb = require('../config/database');
    return createService(defaultDb)[method](...args);
  };
}
lazy._withDb = createService;
module.exports = lazy;
