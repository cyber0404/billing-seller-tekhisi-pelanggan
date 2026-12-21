'use strict';
/**
 * Peringatan baterai HP teknisi rendah.
 *
 * Sumber: battery_percent + battery_charging yang ikut titik GPS real-time
 * (hanya selama absen masuk). Ambang:
 * - <=20% dan tidak mengisi daya: peringatan sekali (warning).
 * - <=10% dan tidak mengisi daya: kritis sekali, diingatkan lagi paling
 *   cepat tiap 60 menit selama masih kritis (suara keras hanya kritis).
 * - Pulih: sedang mengisi daya atau baterai >=30% -> kabar pulih sekali,
 *   keadaan direset. Naik ke 21-29% tanpa cas tidak mereset (histeresis
 *   anti kedip di sekitar ambang).
 * GPS basi (>5 menit), tidak tracking, belum absen masuk, baterai tidak
 * terbaca, atau teknisi nonaktif: diam, tidak mengarang keadaan.
 * Bukan notifikasi pembayaran: kasir tidak menerima tipe ini.
 */
let defaultDb = null;

const LOW_PERCENT = 20;
const CRITICAL_PERCENT = 10;
const RECOVERED_PERCENT = 30;
const FRESH_MS = 5 * 60 * 1000;
const CRITICAL_REMINDER_MS = 60 * 60 * 1000;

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
      CREATE TABLE IF NOT EXISTS tech_battery_alert_state (
        technician_id INTEGER PRIMARY KEY,
        level INTEGER NOT NULL DEFAULT 0,
        last_percent INTEGER,
        last_notified_ts INTEGER NOT NULL DEFAULT 0,
        updated_ts INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  function levelFor(percent, charging) {
    if (percent === null || percent === undefined) return null;
    if (charging) return 0;
    if (percent <= CRITICAL_PERCENT) return 2;
    if (percent <= LOW_PERCENT) return 1;
    return 0;
  }

  // Baris teknisi yang layak dievaluasi sekarang.
  function candidates(nowMs) {
    if (!tableExists(db, 'tech_live_locations') || !tableExists(db, 'technicians')) return [];
    const locCols = columns(db, 'tech_live_locations');
    if (!locCols.has('battery_percent')) return [];
    const chargingCol = locCols.has('battery_charging') ? 'loc.battery_charging' : 'NULL';
    const attendanceExists = tableExists(db, 'attendance');
    return db.prepare(`
      SELECT tech.id AS technician_id, tech.name, tech.is_active,
             loc.battery_percent, ${chargingCol} AS battery_charging,
             loc.is_tracking, loc.received_at_ms,
             ${attendanceExists ? `(
               SELECT a.status FROM attendance a
               WHERE a.employee_type = 'technician' AND a.employee_id = tech.id
                 AND date(a.check_in_time) = date(NOW_LOCAL())
               ORDER BY a.id DESC LIMIT 1
             )` : 'NULL'} AS attendance_status
      FROM technicians tech
      JOIN tech_live_locations loc ON loc.technician_id = tech.id
      WHERE tech.is_active = 1
    `).all().filter(row => {
      if (Number(row.is_tracking ?? 1) !== 1) return false;
      if (attendanceExists &&
          (!row.attendance_status || row.attendance_status === 'checked_out')) return false;
      const received = Number(row.received_at_ms || 0);
      if (!received || nowMs - received > FRESH_MS) return false;
      return row.battery_percent !== null && row.battery_percent !== undefined;
    });
  }

  function evaluateRow(row, nowMs, emit) {
    const techId = Number(row.technician_id);
    const percent = Math.round(Number(row.battery_percent));
    const charging = Number(row.battery_charging || 0) === 1;
    const name = row.name || 'Teknisi';
    const prev = db.prepare(
      'SELECT * FROM tech_battery_alert_state WHERE technician_id = ?'
    ).get(techId);
    const prevLevel = prev ? Number(prev.level || 0) : 0;
    const lastNotified = prev ? Number(prev.last_notified_ts || 0) : 0;
    const save = (level, notifiedTs) => db.prepare(`
      INSERT INTO tech_battery_alert_state
        (technician_id, level, last_percent, last_notified_ts, updated_ts)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(technician_id) DO UPDATE SET
        level=excluded.level, last_percent=excluded.last_percent,
        last_notified_ts=excluded.last_notified_ts, updated_ts=excluded.updated_ts
    `).run(techId, level, percent, notifiedTs, nowMs);

    const recovered = charging || percent >= RECOVERED_PERCENT;
    if (recovered) {
      if (prevLevel > 0) {
        emit({
          dedupeKey: `tech_battery_recovered:${techId}:${nowMs}`,
          type: 'tech_battery_recovered', severity: 'info',
          title: `🟢 Baterai HP teknisi pulih: ${name}`,
          body: charging
            ? `HP ${name} sedang mengisi daya, baterai ${percent}%. GPS dan laporan tetap bisa berjalan.`
            : `Baterai HP ${name} sudah ${percent}%, di atas ambang aman.`,
          speech: `Baterai HP teknisi ${name} pulih, ${percent} persen.`,
          payload: { technicianId: techId, batteryPercent: percent, charging }
        });
      }
      save(0, lastNotified);
      return { technician_id: techId, percent, charging, level: 0, phase: 'recovered' };
    }

    const level = levelFor(percent, charging);
    if (level === 0) {
      // 21-29% tanpa cas: pertahankan level lama (histeresis), diam.
      save(prevLevel, lastNotified);
      return { technician_id: techId, percent, charging, level: prevLevel, phase: 'hysteresis' };
    }

    const escalated = level > prevLevel;
    const reminderDue = level === 2 && prevLevel === 2 &&
      nowMs - lastNotified >= CRITICAL_REMINDER_MS;
    if (escalated || reminderDue) {
      const critical = level === 2;
      emit({
        dedupeKey: `tech_battery_low:${techId}:${level}:${nowMs}`,
        type: 'tech_battery_low',
        severity: critical ? 'critical' : 'warning',
        title: critical
          ? `🚨 Baterai HP teknisi kritis: ${name} ${percent}%`
          : `🪫 Baterai HP teknisi rendah: ${name} ${percent}%`,
        body: critical
          ? `Baterai HP ${name} tinggal ${percent}% dan tidak mengisi daya. GPS, foto bukti, dan laporan bisa terputus. Segera hubungi teknisi agar mengecas / ganti powerbank.`
          : `Baterai HP ${name} tinggal ${percent}% dan tidak mengisi daya. Ingatkan teknisi mengecas sebelum kritis agar GPS dan laporan tidak terputus.`,
        speech: critical
          ? `Perhatian. Baterai HP teknisi ${name} kritis, tinggal ${percent} persen. Segera hubungi teknisi.`
          : `Baterai HP teknisi ${name} rendah, tinggal ${percent} persen.`,
        payload: { technicianId: techId, batteryPercent: percent, charging: false, level }
      });
      save(level, nowMs);
      return { technician_id: techId, percent, charging, level, phase: critical ? 'critical' : 'low' };
    }

    save(Math.max(prevLevel, level), lastNotified);
    return { technician_id: techId, percent, charging, level: Math.max(prevLevel, level), phase: 'already_notified' };
  }

  function evaluateAll(nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    return candidates(nowMs).map(row => evaluateRow(row, nowMs, emit));
  }

  function evaluateTechnician(technicianId, nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    const row = candidates(nowMs).find(r => Number(r.technician_id) === Number(technicianId));
    if (!row) return null;
    return evaluateRow(row, nowMs, emit);
  }

  return { ensureSchema, evaluateAll, evaluateTechnician, _levelFor: levelFor };
}

const lazy = {};
for (const method of ['ensureSchema', 'evaluateAll', 'evaluateTechnician']) {
  lazy[method] = (...args) => {
    if (!defaultDb) defaultDb = require('../config/database');
    return createService(defaultDb)[method](...args);
  };
}
lazy._withDb = createService;
lazy.LOW_PERCENT = LOW_PERCENT;
lazy.CRITICAL_PERCENT = CRITICAL_PERCENT;
lazy.RECOVERED_PERCENT = RECOVERED_PERCENT;
module.exports = lazy;
