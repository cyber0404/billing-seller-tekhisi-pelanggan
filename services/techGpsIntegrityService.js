'use strict';
/**
 * Deteksi GPS palsu teknisi.
 *
 * Bukti kuat:
 * - Android menandai titik sebagai mock location (Location.isMock /
 *   isFromMockProvider), atau provider bernama mock/fake.
 * - Lompatan posisi mustahil dari titik tepercaya terakhir, sesudah
 *   jarak dikurangi akurasi kedua titik (anti salah tuduh GPS meleset).
 * Titik kuat mencurigakan DIKARANTINA: tidak menimpa posisi live,
 * riwayat, geofence, ETA, atau rute. Posisi tepercaya terakhir tetap
 * tampil dan admin diperingatkan.
 *
 * Anti positif palsu / anti-flapping (30 Des 2026, keluhan Imam):
 * - Mock location (level 2, bukti Android) langsung diperingatkan.
 * - Mencurigakan level 1 (lompatan 220-400 km/jam / sinyal lemah)
 *   dikarantina diam-diam dulu; admin baru diperingatkan bila titik
 *   mencurigakan berikutnya mengonfirmasi. Satu glitch GPS yang
 *   langsung kembali normal tidak jadi alarm + kabar pulih.
 * - Pulih wajib 2 titik asli BERBEDA berturut-turut (heartbeat titik
 *   yang sama tidak dihitung dua kali), dan kabar pulih hanya bila
 *   episode itu memang pernah diperingatkan ke admin. Bergantian
 *   palsu/asli tiap titik tidak lagi jadi rentetan notifikasi+suara.
 *
 * Sinyal lemah (akurasi 0, satelit 0, kecepatan laporan mustahil)
 * hanya menandai "perlu dicek" bila terkumpul; satu sinyal lemah tidak
 * dipakai menuduh teknisi.
 */
let defaultDb = null;

const REMINDER_MS = 30 * 60 * 1000;
const EVENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const IMPOSSIBLE_KMH = 220;
const CRITICAL_KMH = 400;
// Pulih sesudah episode lama sekali (mis. besok pagi) dibersihkan
// diam-diam: kabar "GPS asli kembali" hanya untuk episode segar.
const RECOVERY_NOTIFY_MAX_AGE_MS = 60 * 60 * 1000;
const RECOVERY_TRUSTED_POINTS = 2;
const CONFIRM_WINDOW_MS = 10 * 60 * 1000;
const RECOVERY_MAX_POINT_AGE_MS = 5 * 60 * 1000;
const RECOVERY_MIN_SEPARATION_MS = 20 * 1000;

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function boolOrNull(v) {
  // Audit42 #5: sama parser absensi (kapital/spasi/yes/ya).
  if (v === null || v === undefined ||
      (typeof v === 'string' && v.trim() === '')) return null;
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'ya'].includes(s)) return true;
    if (['false', '0', 'no', 'tidak'].includes(s)) return false;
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
function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name));
}
function distanceLabel(m) {
  if (m === null || m === undefined) return 'jarak belum diketahui';
  return m < 1000 ? `${Math.round(m)} m`
    : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

function assessPoint(previous, point) {
  const reasons = [];
  const weak = [];
  let level = 0;
  let status = 'trusted';
  let impliedSpeedKmh = null;
  let jumpDistanceM = null;

  const provider = String(point.provider || '').trim().toLowerCase();
  if (point.is_mock === true) {
    level = 2;
    status = 'mock';
    reasons.push('Android menandai titik ini sebagai mock location (GPS palsu)');
  }
  if (/(^|[^a-z])(mock|fake|spoof)([^a-z]|$)/.test(provider)) {
    level = 2;
    status = 'mock';
    reasons.push(`provider lokasi bernama "${point.provider}"`);
  }

  if (previous && previous.lat !== null && previous.lat !== undefined &&
      Number(previous.is_tracking ?? 1) === 1) {
    const rawDistance = haversineMeters(
      Number(previous.lat), Number(previous.lng), point.lat, point.lng);
    const accuracyAllowance =
      Math.max(0, num(previous.accuracy_m) || 0) +
      Math.max(0, num(point.accuracy_m) || 0);
    jumpDistanceM = Math.max(0, rawDistance - accuracyAllowance);
    const dtMs = Number(point.recorded_at_ms) - Number(previous.recorded_at_ms || 0);
    if (jumpDistanceM >= 1000 && dtMs <= 0) {
      impliedSpeedKmh = Infinity;
    } else if (jumpDistanceM >= 1000 && dtMs > 0) {
      impliedSpeedKmh = Math.round((jumpDistanceM / 1000) / (dtMs / 3600000));
    }
    // Akurasi sangat buruk pada salah satu titik: jangan menuduh dari
    // lompatan saja, karena titiknya memang belum layak dipercaya.
    const accuracyTooPoor =
      (num(previous.accuracy_m) || 0) > 500 || (num(point.accuracy_m) || 0) > 500;
    if (!accuracyTooPoor && impliedSpeedKmh !== null &&
        impliedSpeedKmh > IMPOSSIBLE_KMH) {
      const jumpLevel = impliedSpeedKmh > CRITICAL_KMH ? 2 : 1;
      if (jumpLevel > level) level = jumpLevel;
      if (status !== 'mock') status = 'suspect';
      reasons.push(
        `posisi melompat ${distanceLabel(jumpDistanceM)} dengan kecepatan ` +
        `tersirat ${Number.isFinite(impliedSpeedKmh) ? impliedSpeedKmh + ' km/jam' : 'mustahil'} ` +
        'dari titik tepercaya terakhir');
    }
  }

  const speedMps = num(point.speed_mps);
  if (speedMps !== null && speedMps > 70) {
    weak.push(`kecepatan laporan ${Math.round(speedMps * 3.6)} km/jam tidak masuk akal untuk teknisi lapangan`);
  }
  if (point.accuracy_m !== null && point.accuracy_m !== undefined &&
      Number(point.accuracy_m) < 0.5 && provider === 'gps') {
    weak.push('akurasi GPS dilaporkan hampir sempurna (di bawah 0,5 m)');
  }
  if (point.satellites !== null && point.satellites !== undefined &&
      Number(point.satellites) === 0 && provider === 'gps' &&
      point.accuracy_m !== null && Number(point.accuracy_m) <= 10) {
    weak.push('provider GPS mengaku akurat tetapi satelit terbaca 0');
  }
  if (!reasons.length && weak.length >= 2) {
    level = 1;
    status = 'suspect';
    reasons.push(...weak);
  }

  return {
    status,
    level,
    reasons,
    weak_reasons: weak,
    quarantined: level > 0,
    implied_speed_kmh: impliedSpeedKmh === Infinity ? null : impliedSpeedKmh,
    jump_distance_m: jumpDistanceM,
    is_mock: point.is_mock === true
  };
}

function createService(db) {
  function ensureSchema() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tech_gps_integrity_state (
        technician_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'trusted',
        level INTEGER NOT NULL DEFAULT 0,
        reasons_json TEXT NOT NULL DEFAULT '[]',
        first_detected_ts INTEGER NOT NULL DEFAULT 0,
        last_detected_ts INTEGER NOT NULL DEFAULT 0,
        last_notified_ts INTEGER NOT NULL DEFAULT 0,
        suspect_count INTEGER NOT NULL DEFAULT 0,
        suspect_lat REAL,
        suspect_lng REAL,
        suspect_recorded_at_ms INTEGER,
        episode_notified INTEGER NOT NULL DEFAULT 0,
        trusted_count INTEGER NOT NULL DEFAULT 0,
        trusted_recorded_at_ms INTEGER,
        updated_ts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS tech_gps_integrity_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        technician_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        level INTEGER NOT NULL DEFAULT 0,
        reasons_json TEXT NOT NULL DEFAULT '[]',
        lat REAL,
        lng REAL,
        provider TEXT DEFAULT '',
        is_mock INTEGER,
        implied_speed_kmh REAL,
        jump_distance_m REAL,
        recorded_at_ms INTEGER,
        received_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tech_gps_integrity_events_tech_time
        ON tech_gps_integrity_events(technician_id, received_at_ms DESC);
    `);
    // Instalasi lama: kolom anti-flapping ditambah tanpa menyentuh data.
    const cols = new Set(db.prepare(
      'PRAGMA table_info(tech_gps_integrity_state)').all().map(r => r.name));
    for (const [col, ddl] of [
      ['episode_notified', 'INTEGER NOT NULL DEFAULT 0'],
      ['trusted_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['trusted_recorded_at_ms', 'INTEGER']
    ]) {
      if (!cols.has(col)) {
        db.exec(`ALTER TABLE tech_gps_integrity_state ADD COLUMN ${col} ${ddl}`);
      }
    }
  }

  function stateRow(techId) {
    ensureSchema();
    return db.prepare(
      'SELECT * FROM tech_gps_integrity_state WHERE technician_id = ?'
    ).get(techId) || null;
  }

  function decorateState(row, nowMs = Date.now()) {
    if (!row) return null;
    let reasons = [];
    try { reasons = JSON.parse(row.reasons_json || '[]'); } catch (_) {}
    return {
      status: row.status || 'trusted',
      level: Number(row.level || 0),
      reasons,
      first_detected_ts: Number(row.first_detected_ts || 0) || null,
      last_detected_ts: Number(row.last_detected_ts || 0) || null,
      suspect_count: Number(row.suspect_count || 0),
      suspect_lat: row.suspect_lat === null || row.suspect_lat === undefined
        ? null : Number(row.suspect_lat),
      suspect_lng: row.suspect_lng === null || row.suspect_lng === undefined
        ? null : Number(row.suspect_lng),
      active: Number(row.level || 0) > 0,
      // Satu titik asli sudah masuk, menunggu titik asli berbeda
      // berikutnya sebelum episode dinyatakan pulih.
      recovering: Number(row.level || 0) > 0 &&
        Number(row.trusted_count || 0) > 0,
      age_seconds: row.last_detected_ts
        ? Math.max(0, Math.round((nowMs - Number(row.last_detected_ts)) / 1000))
        : null
    };
  }

  function saveState(techId, values) {
    db.prepare(`
      INSERT INTO tech_gps_integrity_state (
        technician_id, status, level, reasons_json, first_detected_ts,
        last_detected_ts, last_notified_ts, suspect_count,
        suspect_lat, suspect_lng, suspect_recorded_at_ms,
        episode_notified, trusted_count, trusted_recorded_at_ms, updated_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(technician_id) DO UPDATE SET
        status=excluded.status, level=excluded.level,
        reasons_json=excluded.reasons_json,
        first_detected_ts=excluded.first_detected_ts,
        last_detected_ts=excluded.last_detected_ts,
        last_notified_ts=excluded.last_notified_ts,
        suspect_count=excluded.suspect_count,
        suspect_lat=excluded.suspect_lat, suspect_lng=excluded.suspect_lng,
        suspect_recorded_at_ms=excluded.suspect_recorded_at_ms,
        episode_notified=excluded.episode_notified,
        trusted_count=excluded.trusted_count,
        trusted_recorded_at_ms=excluded.trusted_recorded_at_ms,
        updated_ts=excluded.updated_ts
    `).run(
      techId, values.status, values.level, JSON.stringify(values.reasons || []),
      values.first_detected_ts || 0, values.last_detected_ts || 0,
      values.last_notified_ts || 0, values.suspect_count || 0,
      values.suspect_lat ?? null, values.suspect_lng ?? null,
      values.suspect_recorded_at_ms ?? null,
      values.episode_notified ? 1 : 0, values.trusted_count || 0,
      values.trusted_recorded_at_ms ?? null, values.updated_ts || Date.now()
    );
  }

  function notificationFor(tech, assessment, nowMs, reminder = false, firstDetectedTs = nowMs) {
    const critical = assessment.level >= 2;
    const reasonText = assessment.reasons.join('; ');
    return {
      dedupeKey: `tech_gps_fake:${tech.id}:${firstDetectedTs}:${reminder ? Math.floor(nowMs / REMINDER_MS) : 'awal'}`,
      type: 'tech_gps_fake',
      severity: critical ? 'critical' : 'warning',
      title: critical
        ? `🚨 GPS palsu terdeteksi: ${tech.name}`
        : `⚠️ GPS teknisi mencurigakan: ${tech.name}`,
      body: `GPS ${tech.name} ${reminder ? 'masih ' : ''}terdeteksi tidak wajar: ${reasonText}. ` +
        'Titik mencurigakan dikarantina dan tidak dipakai sebagai posisi live, rute, ETA, atau area tugas. ' +
        'Segera hubungi teknisi agar mematikan aplikasi GPS palsu/mock location dan menyalakan GPS asli.',
      speech: critical
        ? `Perhatian. GPS palsu terdeteksi pada teknisi ${tech.name}. Titik palsu dikarantina. Segera hubungi teknisi agar memakai GPS asli.`
        : `GPS teknisi ${tech.name} mencurigakan dan titiknya dikarantina. Mohon admin memeriksa.`,
      payload: {
        technicianId: Number(tech.id), status: assessment.status,
        level: assessment.level, reasons: assessment.reasons,
        impliedSpeedKmh: assessment.implied_speed_kmh,
        jumpDistanceM: assessment.jump_distance_m, reminder
      }
    };
  }

  /**
   * Nilai satu titik sebelum disimpan. Mengembalikan assessment +
   * notify (event admin) bila episode baru/eskalasi/pengingat/pulih.
   */
  function evaluatePoint(tech, previous, point, nowMs = Date.now()) {
    ensureSchema();
    const techId = Number(tech.id);
    const prevState = stateRow(techId);
    const prevLevel = prevState ? Number(prevState.level || 0) : 0;
    const assessment = assessPoint(previous, point);

    if (assessment.quarantined) {
      const firstDetected = prevLevel > 0 && prevState.first_detected_ts
        ? Number(prevState.first_detected_ts) : nowMs;
      const lastNotified = prevState ? Number(prevState.last_notified_ts || 0) : 0;
      // Konfirmasi level 1 harus berurutan dan segar: titik asli di
      // antaranya (recovering) atau jeda >10 menit memulai hitungan
      // lagi, dua glitch berjauhan tidak saling mengonfirmasi.
      const chainFresh = prevLevel > 0 &&
        Number(prevState.trusted_count || 0) === 0 &&
        nowMs - Number(prevState.last_detected_ts || 0) <= CONFIRM_WINDOW_MS;
      const suspectCount = (chainFresh
        ? Number(prevState.suspect_count || 0) : 0) + 1;
      const episodeNotified = prevLevel > 0 &&
        Number(prevState.episode_notified || 0) === 1;
      // Level 2 (mock/lompatan kritis) = bukti kuat, langsung kabari.
      // Level 1 = perlu konfirmasi titik mencurigakan kedua; satu
      // glitch tidak membunyikan alarm. Cooldown 30 menit antar alarm
      // (termasuk episode baru sesudah pulih) mencegah flap
      // mock/asli berpasangan jadi rentetan; panel tetap menampilkan
      // episode seketika dan scanner mengabari bila masih berlanjut
      // sesudah cooldown lewat.
      const confirmed = assessment.level >= 2 || suspectCount >= 2;
      const cooldownOk = !lastNotified || nowMs - lastNotified >= REMINDER_MS;
      const shouldNotify = confirmed && cooldownOk && (!episodeNotified ||
        assessment.level > prevLevel ||
        nowMs - lastNotified >= REMINDER_MS);
      const reminder = episodeNotified && assessment.level <= prevLevel;
      db.prepare(`
        INSERT INTO tech_gps_integrity_events (
          technician_id, status, level, reasons_json, lat, lng, provider,
          is_mock, implied_speed_kmh, jump_distance_m, recorded_at_ms,
          received_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        techId, assessment.status, assessment.level,
        JSON.stringify(assessment.reasons), point.lat, point.lng,
        point.provider || '', point.is_mock === null || point.is_mock === undefined
          ? null : point.is_mock ? 1 : 0,
        assessment.implied_speed_kmh, assessment.jump_distance_m,
        point.recorded_at_ms, nowMs
      );
      db.prepare('DELETE FROM tech_gps_integrity_events WHERE received_at_ms < ?')
        .run(nowMs - EVENT_KEEP_MS);
      saveState(techId, {
        status: assessment.status, level: Math.max(prevLevel, assessment.level),
        reasons: assessment.reasons, first_detected_ts: firstDetected,
        last_detected_ts: nowMs,
        last_notified_ts: shouldNotify ? nowMs : lastNotified,
        suspect_count: suspectCount,
        suspect_lat: point.lat, suspect_lng: point.lng,
        suspect_recorded_at_ms: point.recorded_at_ms,
        episode_notified: episodeNotified || shouldNotify,
        trusted_count: 0, trusted_recorded_at_ms: null,
        updated_ts: nowMs
      });
      return {
        ...assessment,
        notify: shouldNotify ? notificationFor(tech, assessment, nowMs, reminder, firstDetected) : null,
        state: decorateState(stateRow(techId), nowMs)
      };
    }

    if (prevLevel > 0) {
      // Anti-flapping: satu titik asli belum menutup episode.
      // Heartbeat titik yang sama (recorded_at sama) tidak dihitung
      // sebagai titik konfirmasi kedua.
      const prevTrustedRecorded = prevState.trusted_recorded_at_ms === null ||
        prevState.trusted_recorded_at_ms === undefined
        ? null : Number(prevState.trusted_recorded_at_ms);
      // Titik pemulih harus bermutu: direkam sesudah titik
      // mencurigakan terakhir (bukan antrean lama), segar saat
      // diterima, flag mock eksplisit false, akurasi layak, bukan
      // heartbeat, dan terpisah >=20 detik dari titik pemulih
      // sebelumnya. Titik yang tidak memenuhi tetap diterima
      // sebagai posisi bila masuk akal, hanya tidak menutup episode.
      const suspectRecorded = prevState.suspect_recorded_at_ms === null ||
        prevState.suspect_recorded_at_ms === undefined
        ? null : Number(prevState.suspect_recorded_at_ms);
      const pointAccuracy = num(point.accuracy_m);
      const qualifies = point.is_mock === false &&
        !point.heartbeat &&
        pointAccuracy !== null && pointAccuracy <= 500 &&
        nowMs - Number(point.recorded_at_ms) <= RECOVERY_MAX_POINT_AGE_MS &&
        (suspectRecorded === null ||
          Number(point.recorded_at_ms) > suspectRecorded);
      const isNewPoint = qualifies && (prevTrustedRecorded === null ||
        Number(point.recorded_at_ms) - prevTrustedRecorded >=
          RECOVERY_MIN_SEPARATION_MS);
      const trustedCount = Number(prevState.trusted_count || 0) +
        (isNewPoint ? 1 : 0);
      if (trustedCount < RECOVERY_TRUSTED_POINTS) {
        let prevReasons = [];
        try { prevReasons = JSON.parse(prevState.reasons_json || '[]'); } catch (_) {}
        saveState(techId, {
          status: prevState.status, level: prevLevel, reasons: prevReasons,
          first_detected_ts: Number(prevState.first_detected_ts || 0),
          last_detected_ts: Number(prevState.last_detected_ts || 0),
          last_notified_ts: Number(prevState.last_notified_ts || 0),
          suspect_count: 0,
          suspect_lat: prevState.suspect_lat, suspect_lng: prevState.suspect_lng,
          suspect_recorded_at_ms: prevState.suspect_recorded_at_ms,
          episode_notified: Number(prevState.episode_notified || 0) === 1,
          trusted_count: trustedCount,
          trusted_recorded_at_ms: isNewPoint
            ? point.recorded_at_ms : prevTrustedRecorded,
          updated_ts: nowMs
        });
        return {
          ...assessment, notify: null, recovering: true,
          state: decorateState(stateRow(techId), nowMs)
        };
      }
      // Episode tertutup. Kabar pulih hanya bila admin memang pernah
      // diperingatkan dan episodenya masih segar; glitch level 1 yang
      // tidak pernah dikabari pulih diam-diam.
      const episodeNotified = Number(prevState.episode_notified || 0) === 1;
      const lastDetected = Number(prevState.last_detected_ts || 0);
      const freshEpisode = lastDetected > 0 &&
        nowMs - lastDetected <= RECOVERY_NOTIFY_MAX_AGE_MS;
      const notify = episodeNotified && freshEpisode ? {
        dedupeKey: `tech_gps_fake_recovered:${techId}:${Number(prevState.first_detected_ts || nowMs)}`,
        type: 'tech_gps_fake_recovered', severity: 'info',
        title: `🟢 GPS asli teknisi kembali: ${tech.name}`,
        body: `Titik GPS ${tech.name} kembali masuk akal dan dipakai lagi sebagai posisi live. ` +
          'Episode GPS palsu/mencurigakan sebelumnya sudah berakhir.',
        speech: `GPS asli teknisi ${tech.name} kembali terpantau.`,
        payload: { technicianId: techId }
      } : null;
      saveState(techId, {
        status: 'trusted', level: 0, reasons: [],
        first_detected_ts: 0, last_detected_ts: 0,
        last_notified_ts: Number(prevState.last_notified_ts || 0),
        suspect_count: 0, suspect_lat: null, suspect_lng: null,
        suspect_recorded_at_ms: null, episode_notified: false,
        trusted_count: 0, trusted_recorded_at_ms: null, updated_ts: nowMs
      });
      return { ...assessment, notify, state: decorateState(stateRow(techId), nowMs) };
    }
    saveState(techId, {
      status: 'trusted', level: 0, reasons: [],
      first_detected_ts: 0, last_detected_ts: 0,
      last_notified_ts: prevState ? Number(prevState.last_notified_ts || 0) : 0,
      suspect_count: 0, suspect_lat: null, suspect_lng: null,
      suspect_recorded_at_ms: null, episode_notified: false,
      trusted_count: 0, trusted_recorded_at_ms: null, updated_ts: nowMs
    });
    return { ...assessment, notify: null, state: decorateState(stateRow(techId), nowMs) };
  }

  function statusByTechnician(nowMs = Date.now()) {
    ensureSchema();
    const out = new Map();
    for (const row of db.prepare('SELECT * FROM tech_gps_integrity_state').all()) {
      out.set(Number(row.technician_id), decorateState(row, nowMs));
    }
    return out;
  }

  // Pengingat scanner: hanya bila titik mencurigakan masih segar
  // (<=10 menit) dan pengingat terakhir >=30 menit. Bila titik berhenti,
  // peringatan GPS mati yang mengambil alih, bukan spam GPS palsu.
  function evaluateAll(nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    if (!tableExists(db, 'technicians')) return [];
    const rows = db.prepare(`
      SELECT s.*, tech.name
      FROM tech_gps_integrity_state s
      JOIN technicians tech ON tech.id = s.technician_id
      WHERE s.level > 0 AND LOWER(TRIM(COALESCE(tech.is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') -- Audit45 #4
    `).all();
    const results = [];
    for (const row of rows) {
      const fresh = nowMs - Number(row.last_detected_ts || 0) <= 10 * 60 * 1000;
      const due = nowMs - Number(row.last_notified_ts || 0) >= REMINDER_MS;
      // Episode level 1 yang belum terkonfirmasi tidak dikabari lewat
      // scanner, dan episode yang mulai pulih tidak diingatkan lagi.
      const notified = Number(row.episode_notified || 0) === 1;
      const recovering = Number(row.trusted_count || 0) > 0;
      // Episode terkonfirmasi yang alarmnya tertahan cooldown antar
      // episode tetap dikabari scanner sesudah cooldown lewat selama
      // titik mencurigakan masih segar; level 1 belum terkonfirmasi
      // tetap tidak dikabari.
      const confirmed = Number(row.level || 0) >= 2 ||
        Number(row.suspect_count || 0) >= 2;
      if (fresh && due && confirmed && !recovering) {
        let reasons = [];
        try { reasons = JSON.parse(row.reasons_json || '[]'); } catch (_) {}
        const assessment = {
          status: row.status, level: Number(row.level), reasons,
          implied_speed_kmh: null, jump_distance_m: null
        };
        const sent = emit(notificationFor(
          { id: row.technician_id, name: row.name }, assessment, nowMs,
          notified, Number(row.first_detected_ts || nowMs)));
        if (sent) {
          db.prepare(`
            UPDATE tech_gps_integrity_state
            SET last_notified_ts = ?, episode_notified = 1, updated_ts = ?
            WHERE technician_id = ?
          `).run(nowMs, nowMs, row.technician_id);
        }
        results.push({ technician_id: Number(row.technician_id), reminded: Boolean(sent) });
      } else {
        results.push({ technician_id: Number(row.technician_id), reminded: false });
      }
    }
    return results;
  }

  return {
    ensureSchema, evaluatePoint, evaluateAll, statusByTechnician,
    _assessPoint: assessPoint
  };
}

const lazy = {};
for (const method of ['ensureSchema', 'evaluatePoint', 'evaluateAll', 'statusByTechnician']) {
  lazy[method] = (...args) => {
    if (!defaultDb) defaultDb = require('../config/database');
    return createService(defaultDb)[method](...args);
  };
}
lazy._withDb = createService;
lazy._assessPoint = assessPoint;
lazy._boolOrNull = boolOrNull;
module.exports = lazy;
