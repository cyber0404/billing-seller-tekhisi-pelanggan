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


// Audit43 #7: parser baterai ketat sama techLocationService.
function parseBatteryPercent43(raw) {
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
function parseBatteryCharging43(raw) {
  if (raw === null || raw === undefined ||
      (typeof raw === 'string' && raw.trim() === '')) return null;
  if (raw === true || raw === 1) return 1;
  if (raw === false || raw === 0) return 0;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    // Audit44 #6: alias cas legacy sama techLocation.
    const t = v.replace(/[\s-]+/g, '_'); // Audit46 #6
    if (['true', '1', 'yes', 'ya', 'on', 'charging', 'mengisi', 'cas', 'dicas',
         'plugged', 'plugged_in', 'full', 'penuh', 'enabled', 'aktif'].includes(t)) return 1;
    if (['false', '0', 'no', 'tidak', 'off', 'not_charging', 'tidak_cas',
         'discharging', 'unplugged', 'tidak_mengisi', 'disabled', 'mati'].includes(t)) return 0;
  }
  return null;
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
             ${locCols.has('heartbeat') ? 'loc.heartbeat' : 'NULL'} AS heartbeat,
             ${locCols.has('recorded_at_ms') ? 'loc.recorded_at_ms' : 'NULL AS recorded_at_ms'},
             ${attendanceExists ? `(
               SELECT a.status FROM attendance a
               WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(a.employee_type, ''))),'-','_'),' ','_') IN ('technician','teknisi','tech')
                 AND a.employee_id = tech.id
                 -- Audit41 #2: sama GPS, kandidat baterai =
                 -- sesi aktif terakhir (status + checkout kosong).
                 AND REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(a.status, ''))),'-','_'),' ','_'),'.','_') IN ('checked_in','check_in','masuk','sudah_masuk','absen_masuk','hadir')
                 AND NULLIF(TRIM(a.check_out_time), '') IS NULL
                 AND date(a.check_in_time) = date(NOW_LOCAL())
                 AND a.check_in_time <= datetime(NOW_LOCAL(), '+5 minutes')
               ORDER BY a.id DESC LIMIT 1
             )` : 'NULL'} AS attendance_status
      FROM technicians tech
      JOIN tech_live_locations loc ON loc.technician_id = tech.id
      WHERE LOWER(TRIM(COALESCE(tech.is_active, '1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')
    `).all().filter(row => {
      // Audit44 #6: is_tracking 'true'/'ya' tetap tracking;
      // 'false'/'0' berhenti. Status absen alias masuk.
      const trk = row.is_tracking ?? 1;
      const tracking = trk === true || trk === 1 ||
        ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']
          .includes(String(trk).trim().toLowerCase());
      if (!tracking) return false;
      if (attendanceExists &&
          !['checked_in', 'check_in', 'masuk', 'sudah_masuk',
            'absen_masuk', 'hadir'].includes(
            String(row.attendance_status || '').trim().toLowerCase()
              .replace(/[\s\-.]+/g, '_'))) return false; // Audit46 #6
      // Kesegaran baterai dari titik segar ATAU heartbeat
      // segar tiba di server (teknisi diam, titik lama):
      // persen baterai heartbeat adalah baterai sekarang.
      // Titik lama antrean offline tanpa heartbeat segar
      // tetap bukan baterai sekarang.
      const recorded = Number(row.recorded_at_ms || 0);
      const received = Number(row.received_at_ms || 0);
      const heartbeatFresh = Number(row.heartbeat || 0) === 1 &&
        received && nowMs - received <= FRESH_MS &&
        received <= nowMs + 5 * 60 * 1000;
      if (!heartbeatFresh &&
          (!recorded || nowMs - recorded > FRESH_MS ||
           recorded > nowMs + 5 * 60 * 1000)) return false;
      // Audit42 #11 + Audit43 #7: kosong/' '/'15%'/boolean/
      // di luar 0..100 = belum terbaca, BUKAN 0% kritis
      // (Number('')===0 dulu memicu kritis palsu).
      return parseBatteryPercent43(row.battery_percent) !== null;
    });
  }

  function evaluateRow(row, nowMs, emit) {
    const techId = Number(row.technician_id);
    const percent = parseBatteryPercent43(row.battery_percent);
    const charging = parseBatteryCharging43(row.battery_charging) === 1;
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

  // Audit40 #9: state baterai dibersihkan saat pulang/
  // nonaktif/zombie >1 hari, agar besoknya tidak ada kabar
  // pulih palsu atau peringatan rendah yang tertahan state
  // kemarin. GPS basi sesaat TIDAK membersihkan (anti spam).
  function dutyTechnicianIds() {
    if (!tableExists(db, 'technicians')) return [];
    if (!tableExists(db, 'attendance')) {
      return db.prepare(
        'SELECT id FROM technicians WHERE LOWER(TRIM(COALESCE(is_active, \'1\'))) IN (\'1\',\'true\',\'yes\',\'ya\',\'on\',\'aktif\',\'enabled\',\'enable\',\'hidup\',\'nyala\',\'iya\',\'benar\',\'y\',\'t\')').all()
        .map((r) => Number(r.id));
    }
    return db.prepare(`
      SELECT DISTINCT tech.id FROM technicians tech
      JOIN attendance att ON att.employee_id = tech.id
        AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(att.employee_type, ''))),'-','_'),' ','_') IN ('technician','teknisi','tech')
        AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(att.status, ''))),'-','_'),' ','_') IN ('checked_in','check_in','masuk')
        AND NULLIF(TRIM(att.check_out_time), '') IS NULL
        AND date(att.check_in_time) = date(NOW_LOCAL())
        AND att.check_in_time <= datetime(NOW_LOCAL(), '+5 minutes')
      WHERE LOWER(TRIM(COALESCE(tech.is_active, '1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')`).all().map((r) => Number(r.id));
  }
  function cleanupState() {
    const ids = dutyTechnicianIds();
    if (ids.length) {
      db.prepare(
        `DELETE FROM tech_battery_alert_state WHERE technician_id NOT IN (${ids.map(() => '?').join(',')})`
      ).run(...ids);
    } else {
      db.exec('DELETE FROM tech_battery_alert_state');
    }
  }

  function evaluateAll(nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    const results = candidates(nowMs).map(row => evaluateRow(row, nowMs, emit));
    cleanupState();
    return results;
  }

  function evaluateTechnician(technicianId, nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    const row = candidates(nowMs).find(r => Number(r.technician_id) === Number(technicianId));
    if (!row) {
      if (!dutyTechnicianIds().includes(Number(technicianId))) {
        db.prepare('DELETE FROM tech_battery_alert_state WHERE technician_id = ?')
          .run(Number(technicianId));
      }
      return null;
    }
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
lazy._parseBatteryPercent = parseBatteryPercent43;
lazy._parseBatteryCharging = parseBatteryCharging43;
lazy.LOW_PERCENT = LOW_PERCENT;
lazy.CRITICAL_PERCENT = CRITICAL_PERCENT;
lazy.RECOVERED_PERCENT = RECOVERED_PERCENT;
module.exports = lazy;
