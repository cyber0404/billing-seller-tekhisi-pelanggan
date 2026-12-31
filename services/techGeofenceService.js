'use strict';
/**
 * Peringatan teknisi keluar area tugas.
 *
 * Definisi yang dipakai (sengaja konservatif agar tidak salah tuduh):
 * - Area tugas = radius dari Pengaturan admin (bawaan 500 m) dari
 *   titik tugas yang sedang dikerjakan; peringatan bisa dimatikan
 *   admin dan lama konfirmasi diatur admin (bawaan 3 menit).
 *   Titik tugas diambil dari event "tiba/mulai kerja" teknisi bila ada;
 *   bila tidak ada, koordinat pelanggan.
 * - Hanya tiket in_progress yang teknisi sudah tiba/mulai kerja.
 *   Perjalanan menuju tugas (belum tiba) TIDAK dianggap keluar area.
 * - Bila pusatnya koordinat pelanggan, teknisi harus pernah teramati
 *   di dalam radius dulu (koordinat pelanggan bisa salah); sesudah itu
 *   keluar radius selama lama konfirmasi baru diperingatkan sekali.
 * - Masih di luar: pengingat paling cepat tiap 30 menit, bukan spam.
 * - Kembali <=90% radius: kabar kembali sekali. GPS basi (>5 menit),
 *   akurasi >100 m, belum absen, atau GPS berhenti: tidak ada transisi.
 * - Tiket selesai/dialihkan: state dibersihkan diam-diam.
 *
 * Event dikirim lewat callback emit(event) milik pemanggil
 * (adminNotifyService), service ini tidak mengimpor notifikasi agar
 * tidak melingkar dan mudah diuji dengan database sementara.
 */
let defaultDb = null;

const DEFAULTS = {
  enabled: true,
  radiusM: 500,
  returnRadiusM: 450,
  confirmOutsideMs: 3 * 60 * 1000,
  reminderMs: 30 * 60 * 1000,
  maxGpsAgeMs: 5 * 60 * 1000,
  maxAccuracyM: 100
};

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const RADIUS_MIN_M = 50;
const RADIUS_MAX_M = 5000;
const CONFIRM_MIN_MINUTES = 1;
const CONFIRM_MAX_MINUTES = 60;
function parseBoolSetting(raw, fallback = true) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === false || raw === 0) return false;
  if (raw === true || raw === 1) return true;
  const v = String(raw).trim().toLowerCase();
  if (['false', '0', 'no', 'off', 'nonaktif', 'tidak'].includes(v)) return false;
  if (['true', '1', 'yes', 'ya', 'on', 'aktif'].includes(v)) return true;
  return fallback;
}
function parseBoundedInt(raw, min, max, fallback) {
  const n = typeof raw === 'number' ? raw
    : (/^\d+$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : NaN);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
// Kebijakan pagar area tugas dari Pengaturan admin. Nilai rusak/
// di luar rentang jatuh ke bawaan 500 m / 3 menit / aktif, tidak
// pernah mematikan atau melonggarkan diam-diam.
function policyFromSettings(settings = {}) {
  const radiusM = parseBoundedInt(
    settings.tech_task_geofence_radius_m, RADIUS_MIN_M, RADIUS_MAX_M, DEFAULTS.radiusM);
  const confirmMinutes = parseBoundedInt(
    settings.tech_task_geofence_confirm_minutes,
    CONFIRM_MIN_MINUTES, CONFIRM_MAX_MINUTES, 3);
  return {
    enabled: parseBoolSetting(settings.tech_task_geofence_enabled, true),
    radiusM,
    returnRadiusM: Math.round(radiusM * 0.9),
    confirmMinutes,
    confirmOutsideMs: confirmMinutes * 60 * 1000
  };
}
function validPoint(latRaw, lngRaw) {
  const lat = num(latRaw);
  const lng = num(lngRaw);
  if (lat === null || lng === null || lat < -90 || lat > 90 ||
      lng < -180 || lng > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}
function haversineMeters(a, b) {
  const R = 6371000;
  const rad = d => d * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}
function formatDistance(m) {
  if (m === null || m === undefined) return 'jarak belum diketahui';
  return m < 1000 ? `${Math.round(m)} m`
    : `${(m / 1000).toFixed(1).replace('.', ',')} km`;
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

function createService(db, options = {}) {
  const { settings, fromSettings, ...rest } = options;
  let policy = {};
  if (settings) policy = policyFromSettings(settings);
  else if (fromSettings) {
    try {
      const { getSettings } = require('../config/settingsManager');
      policy = policyFromSettings(getSettings());
    } catch (_) { policy = policyFromSettings({}); }
  }
  const cfg = { ...DEFAULTS, ...policy, ...rest };
  if (rest.radiusM !== undefined && rest.returnRadiusM === undefined) {
    cfg.returnRadiusM = Math.round(cfg.radiusM * 0.9);
  }

  function ensureSchema() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tech_geofence_state (
        technician_id INTEGER PRIMARY KEY,
        ticket_id INTEGER,
        phase TEXT NOT NULL DEFAULT 'inside',
        armed INTEGER NOT NULL DEFAULT 0,
        center_source TEXT NOT NULL DEFAULT '',
        distance_m INTEGER,
        outside_since_ms INTEGER,
        last_alerted_ms INTEGER,
        last_seen_ms INTEGER,
        updated_ts INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  function activeTasks(technicianId) {
    const ticketCols = columns(db, 'tickets');
    const customerCols = columns(db, 'customers');
    if (!ticketCols.size || !customerCols.size) return [];
    if (!ticketCols.has('arrived_at') && !ticketCols.has('work_started_at')) return [];
    const arrived = ticketCols.has('arrived_at') ? 't.arrived_at' : 'NULL';
    const started = ticketCols.has('work_started_at') ? 't.work_started_at' : 'NULL';
    const customerLat = customerCols.has('lat') ? 'c.lat' : 'NULL';
    const customerLng = customerCols.has('lng') ? 'c.lng' : 'NULL';
    const rows = db.prepare(`
      SELECT t.id, t.customer_id, t.subject, t.status,
             ${arrived} AS arrived_at, ${started} AS work_started_at,
             c.name AS customer_name, c.address AS customer_address,
             c.area AS customer_area,
             ${customerLat} AS customer_lat, ${customerLng} AS customer_lng
      FROM tickets t
      LEFT JOIN customers c ON c.id = t.customer_id
      WHERE t.technician_id = ?
        AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status, ''))), '-', '_'), ' ', '_') = 'in_progress'
        AND (${arrived} IS NOT NULL OR ${started} IS NOT NULL)
      ORDER BY t.id ASC
      LIMIT 20
    `).all(technicianId);

    const hasEvents = tableExists(db, 'tech_ticket_events');
    return rows.map(row => {
      let center = null;
      let centerSource = '';
      if (hasEvents) {
        const ev = db.prepare(`
          SELECT lat, lng FROM tech_ticket_events
          WHERE ticket_id = ? AND technician_id = ?
            AND event_type IN ('arrived', 'work_started')
            AND lat IS NOT NULL AND lng IS NOT NULL
          ORDER BY id DESC LIMIT 1
        `).get(row.id, technicianId);
        center = ev ? validPoint(ev.lat, ev.lng) : null;
        if (center) centerSource = 'event';
      }
      if (!center) {
        center = validPoint(row.customer_lat, row.customer_lng);
        if (center) centerSource = 'customer';
      }
      return { ...row, center, center_source: centerSource };
    }).filter(t => t.center);
  }

  function checkedIn(technicianId) {
    const attCols = columns(db, 'attendance');
    if (!attCols.has('employee_id') || !attCols.has('check_in_time')) return false;
    // Absen masuk kemarin tidak berlaku hari ini (zombie):
    // sama gerbang absen/listLive v187.
    const row = db.prepare(`
      SELECT status FROM attendance
      WHERE LOWER(TRIM(COALESCE(employee_type, ''))) = 'technician'
        AND employee_id = ?
        AND LOWER(TRIM(COALESCE(status, ''))) = 'checked_in'
        AND NULLIF(TRIM(check_out_time), '') IS NULL
        AND date(check_in_time) = date(NOW_LOCAL())
        AND check_in_time <= datetime(NOW_LOCAL(), '+5 minutes')
      ORDER BY id DESC LIMIT 1
    `).get(technicianId);
    return Boolean(row && String(row.status || '').trim().toLowerCase() === 'checked_in');
  }

  function saveState(state) {
    db.prepare(`
      INSERT INTO tech_geofence_state (
        technician_id, ticket_id, phase, armed, center_source, distance_m,
        outside_since_ms, last_alerted_ms, last_seen_ms, updated_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(technician_id) DO UPDATE SET
        ticket_id=excluded.ticket_id, phase=excluded.phase,
        armed=excluded.armed, center_source=excluded.center_source,
        distance_m=excluded.distance_m,
        outside_since_ms=excluded.outside_since_ms,
        last_alerted_ms=excluded.last_alerted_ms,
        last_seen_ms=excluded.last_seen_ms, updated_ts=excluded.updated_ts
    `).run(
      state.technician_id, state.ticket_id, state.phase, state.armed,
      state.center_source, state.distance_m, state.outside_since_ms,
      state.last_alerted_ms, state.last_seen_ms, state.updated_ts
    );
  }

  function statusOf(tech, state, extra = {}) {
    return {
      technician_id: Number(tech.id),
      technician_name: tech.name || '',
      phase: extra.phase || (state ? state.phase : 'no_active_task'),
      ticket_id: state && state.ticket_id ? Number(state.ticket_id) : null,
      customer_name: extra.customer_name || '',
      customer_area: extra.customer_area || '',
      subject: extra.subject || '',
      distance_m: state && state.distance_m !== null && state.distance_m !== undefined
        ? Number(state.distance_m) : null,
      radius_m: cfg.radiusM,
      enabled: cfg.enabled !== false,
      confirm_minutes: Math.round(cfg.confirmOutsideMs / 60000),
      outside_since_ms: state && state.outside_since_ms
        ? Number(state.outside_since_ms) : null,
      outside_minutes: state && state.outside_since_ms && extra.nowMs
        ? Math.max(0, Math.floor((extra.nowMs - Number(state.outside_since_ms)) / 60000))
        : 0,
      reason: extra.reason || '',
      updated_ts: state ? Number(state.updated_ts || 0) : null
    };
  }

  /**
   * Evaluasi satu teknisi. emit(event) -> boolean terkirim/dibuat.
   * Mengembalikan status geofence terkini untuk panel/API.
   */
  function evaluateTechnician(technicianId, nowMs = Date.now(), emit = null) {
    ensureSchema();
    const techId = Math.trunc(num(technicianId) || 0);
    const techCols = columns(db, 'technicians');
    const tech = techId && techCols.size
      ? db.prepare(`SELECT id, name,
          ${techCols.has('area') ? 'area' : "'' AS area"},
          ${techCols.has('is_active') ? 'is_active' : '1 AS is_active'}
        FROM technicians WHERE id = ?`).get(techId)
      : null;
    if (!tech) return null;
    const previous = db.prepare(
      'SELECT * FROM tech_geofence_state WHERE technician_id = ?'
    ).get(techId) || null;

    const clear = (reason) => {
      if (previous) {
        db.prepare('DELETE FROM tech_geofence_state WHERE technician_id = ?').run(techId);
      }
      return statusOf(tech, null, { nowMs, reason });
    };

    if (cfg.enabled === false) {
      if (previous) {
        db.prepare('DELETE FROM tech_geofence_state WHERE technician_id = ?').run(techId);
      }
      return statusOf(tech, null, { nowMs, reason: 'disabled_by_admin', phase: 'disabled' });
    }
    if (!['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't'].includes(String(tech.is_active ?? '1').trim().toLowerCase())) return clear('technician_inactive'); // Audit45 #4
    if (!checkedIn(techId)) return clear('not_checked_in');

    const tasks = activeTasks(techId);
    if (!tasks.length) return clear('no_active_task_with_gps');

    if (!tableExists(db, 'tech_live_locations')) {
      return statusOf(tech, previous, { nowMs, reason: 'gps_not_available' });
    }
    const locRow = db.prepare(
      'SELECT * FROM tech_live_locations WHERE technician_id = ?'
    ).get(techId);
    const point = locRow ? validPoint(locRow.lat, locRow.lng) : null;
    if (!locRow || !point || Number(locRow.is_tracking ?? 1) !== 1) {
      return statusOf(tech, previous, { nowMs, reason: 'gps_stopped' });
    }
    const receivedMs = Number(locRow.received_at_ms || 0);
    const recordedMs = Number(locRow.recorded_at_ms || receivedMs);
    // Kesegaran dari waktu titik DIREKAM, bukan diterima server:
    // heartbeat titik lama (received baru, recorded lama) tidak
    // boleh menyamar sebagai posisi segar untuk geofence.
    const freshestMs = recordedMs;
    if (!freshestMs || freshestMs > nowMs + 5 * 60 * 1000 ||
        nowMs - freshestMs > cfg.maxGpsAgeMs) {
      return statusOf(tech, previous, { nowMs, reason: 'gps_stale' });
    }
    const accuracy = num(locRow.accuracy_m);
    if (accuracy === null || accuracy > cfg.maxAccuracyM) {
      return statusOf(tech, previous, { nowMs, reason: 'gps_accuracy_low' });
    }

    // Tugas aktif terdekat menentukan area; di dalam radius tugas mana
    // pun berarti masih di area tugas.
    const measured = tasks.map(task => ({
      task,
      distance_m: haversineMeters(point, task.center)
    })).sort((a, b) => a.distance_m - b.distance_m);
    const nearest = measured[0];
    const task = nearest.task;
    const distance = nearest.distance_m;

    const sameTask = previous && Number(previous.ticket_id) === Number(task.id);
    const state = {
      technician_id: techId,
      ticket_id: Number(task.id),
      phase: sameTask ? previous.phase : 'inside',
      armed: sameTask ? Number(previous.armed || 0) : 0,
      center_source: task.center_source,
      distance_m: distance,
      outside_since_ms: sameTask ? previous.outside_since_ms : null,
      last_alerted_ms: sameTask ? previous.last_alerted_ms : null,
      last_seen_ms: freshestMs,
      updated_ts: nowMs
    };
    // Titik event tiba/mulai kerja adalah bukti teknisi pernah di lokasi,
    // jadi geofence langsung aktif. Koordinat pelanggan harus terbukti
    // pernah dimasuki teknisi dulu.
    if (task.center_source === 'event') state.armed = 1;

    const events = [];
    const fire = (ev) => {
      events.push(ev);
      if (typeof emit === 'function') {
        try { return emit(ev) !== false; } catch (_) { return false; }
      }
      return true;
    };

    if (distance <= cfg.returnRadiusM) {
      const wasAlerted = sameTask && previous.phase === 'outside' &&
        previous.outside_since_ms;
      state.phase = 'inside';
      state.armed = 1;
      state.outside_since_ms = null;
      state.last_alerted_ms = null;
      saveState(state);
      if (wasAlerted) {
        fire({
          dedupeKey: `tech_back_in_area:${techId}:${task.id}:${previous.outside_since_ms}`,
          type: 'tech_back_in_task_area',
          severity: 'info',
          title: `🟢 Teknisi kembali ke area tugas: ${tech.name}`,
          body: `${tech.name} kembali dalam radius ${cfg.radiusM} m tugas #${task.id} ` +
            `(${task.customer_name || 'pelanggan'}${task.customer_area ? ', ' + task.customer_area : ''}). ` +
            `Jarak sekarang ${formatDistance(distance)}.`,
          speech: `Teknisi ${tech.name} kembali ke area tugas pelanggan ${task.customer_name || ''}.`,
          payload: {
            technicianId: techId, ticketId: Number(task.id),
            customerName: task.customer_name || '', distanceM: distance,
            radiusM: cfg.radiusM
          }
        });
      }
      return { ...statusOf(tech, state, {
        nowMs, customer_name: task.customer_name,
        customer_area: task.customer_area, subject: task.subject
      }), events };
    }

    if (distance <= cfg.radiusM) {
      // Zona batas 90%-100% radius: anggap masih di area (anti kedip GPS),
      // tetapi belum cukup dekat untuk menyatakan "kembali" bila
      // sebelumnya sudah diperingatkan keluar.
      if (!(sameTask && previous.phase === 'outside')) {
        state.phase = 'inside';
        state.armed = 1;
        state.outside_since_ms = null;
        state.last_alerted_ms = null;
      }
      saveState(state);
      return { ...statusOf(tech, state, {
        nowMs, customer_name: task.customer_name,
        customer_area: task.customer_area, subject: task.subject,
        reason: state.phase === 'outside' ? 'near_boundary' : ''
      }), events };
    }

    // Di luar radius tugas.
    if (!state.armed) {
      state.phase = 'outside_unarmed';
      state.outside_since_ms = null;
      state.last_alerted_ms = null;
      saveState(state);
      return { ...statusOf(tech, state, {
        nowMs, customer_name: task.customer_name,
        customer_area: task.customer_area, subject: task.subject,
        reason: 'customer_gps_not_confirmed'
      }), events };
    }

    if (!sameTask || !previous.outside_since_ms ||
        !['outside_pending', 'outside'].includes(previous.phase)) {
      state.phase = 'outside_pending';
      state.outside_since_ms = freshestMs;
      state.last_alerted_ms = null;
      saveState(state);
      return { ...statusOf(tech, state, {
        nowMs, customer_name: task.customer_name,
        customer_area: task.customer_area, subject: task.subject,
        reason: 'confirming_outside'
      }), events };
    }

    const outsideForMs = Math.max(0, freshestMs - Number(previous.outside_since_ms));
    state.outside_since_ms = Number(previous.outside_since_ms);
    state.last_alerted_ms = previous.last_alerted_ms
      ? Number(previous.last_alerted_ms) : null;

    if (outsideForMs < cfg.confirmOutsideMs) {
      state.phase = 'outside_pending';
      saveState(state);
      return { ...statusOf(tech, state, {
        nowMs, customer_name: task.customer_name,
        customer_area: task.customer_area, subject: task.subject,
        reason: 'confirming_outside'
      }), events };
    }

    const firstAlert = previous.phase !== 'outside' || !state.last_alerted_ms;
    const reminderDue = !firstAlert &&
      nowMs - state.last_alerted_ms >= cfg.reminderMs;
    state.phase = 'outside';
    if (firstAlert || reminderDue) {
      const outsideMinutes = Math.max(1, Math.floor(outsideForMs / 60000));
      const sent = fire({
        dedupeKey: firstAlert
          ? `tech_out_of_area:${techId}:${task.id}:${state.outside_since_ms}`
          : `tech_out_of_area_reminder:${techId}:${task.id}:${state.outside_since_ms}:${Math.floor(nowMs / cfg.reminderMs)}`,
        type: 'tech_out_of_task_area',
        severity: 'warning',
        title: `⚠️ Teknisi keluar area tugas: ${tech.name}`,
        body: `${tech.name} terdeteksi ${formatDistance(distance)} dari titik tugas #${task.id} ` +
          `(${task.customer_name || 'pelanggan'}${task.customer_area ? ', ' + task.customer_area : ''}` +
          `${task.subject ? ' — ' + task.subject : ''}), di luar radius ${cfg.radiusM} m ` +
          `selama sekitar ${outsideMinutes} menit dan tiket belum selesai. ` +
          'Mohon dicek: mungkin ke ODP/beli bahan, atau perlu dihubungi.',
        speech: `Peringatan. Teknisi ${tech.name} keluar area tugas pelanggan ` +
          `${task.customer_name || ''}, jarak ${formatDistance(distance)}. Mohon dicek.`,
        payload: {
          technicianId: techId, ticketId: Number(task.id),
          customerName: task.customer_name || '',
          customerArea: task.customer_area || '',
          distanceM: distance, radiusM: cfg.radiusM,
          outsideSinceMs: state.outside_since_ms,
          outsideMinutes, reminder: !firstAlert
        }
      });
      if (sent) state.last_alerted_ms = nowMs;
    }
    saveState(state);
    return { ...statusOf(tech, state, {
      nowMs, customer_name: task.customer_name,
      customer_area: task.customer_area, subject: task.subject
    }), events };
  }

  function evaluateAll(nowMs = Date.now(), emit = null) {
    ensureSchema();
    if (!tableExists(db, 'technicians')) return [];
    const techCols = columns(db, 'technicians');
    const techs = db.prepare(
      `SELECT id FROM technicians ${techCols.has('is_active') ? "WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')" : ''} ORDER BY id ASC` // Audit45 #4
    ).all();
    const out = [];
    for (const t of techs) {
      try {
        const s = evaluateTechnician(t.id, nowMs, emit);
        if (s) out.push(s);
      } catch (_) { /* satu teknisi bermasalah tidak menghentikan yang lain */ }
    }
    return out;
  }

  function statusByTechnician(nowMs = Date.now()) {
    ensureSchema();
    if (!tableExists(db, 'technicians')) return new Map();
    const rows = db.prepare(`
      SELECT tech.id, tech.name, st.*
      FROM technicians tech
      LEFT JOIN tech_geofence_state st ON st.technician_id = tech.id
    `).all();
    const map = new Map();
    for (const row of rows) {
      const state = row.phase ? row : null;
      map.set(Number(row.id), statusOf(
        { id: row.id, name: row.name },
        cfg.enabled === false ? null : state,
        { nowMs, ...(cfg.enabled === false
          ? { phase: 'disabled', reason: 'disabled_by_admin' } : {}) }
      ));
    }
    return map;
  }

  return {
    ensureSchema, evaluateTechnician, evaluateAll, statusByTechnician,
    config: { ...cfg },
    _haversineMeters: haversineMeters,
    _formatDistance: formatDistance
  };
}

// Database utama dimuat malas: tes memakai _withDb(db sementara)
// tanpa membuat database/billing.db di paket GitHub.
const lazy = {};
for (const method of ['ensureSchema', 'evaluateTechnician', 'evaluateAll', 'statusByTechnician']) {
  lazy[method] = (...args) => {
    if (!defaultDb) defaultDb = require('../config/database');
    return createService(defaultDb, { fromSettings: true })[method](...args);
  };
}
lazy._withDb = createService;
lazy.DEFAULTS = DEFAULTS;
lazy.policyFromSettings = policyFromSettings;
lazy.RADIUS_MIN_M = RADIUS_MIN_M;
lazy.RADIUS_MAX_M = RADIUS_MAX_M;
lazy.CONFIRM_MIN_MINUTES = CONFIRM_MIN_MINUTES;
lazy.CONFIRM_MAX_MINUTES = CONFIRM_MAX_MINUTES;
lazy.config = { ...DEFAULTS };
module.exports = lazy;
