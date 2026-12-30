'use strict';
/**
 * GPS teknisi WAJIB menyala selama absen masuk.
 *
 * Server tidak bisa membuktikan penyebab titik berhenti (GPS dimatikan,
 * izin lokasi dicabut, aplikasi tertutup, HP mati, atau jaringan putus),
 * jadi teks peringatan jujur menyebut "mati / tidak terkirim" beserta
 * kemungkinan penyebabnya, bukan menuduh teknisi mematikan GPS.
 *
 * Aturan anti-spam:
 * - Masa tenggang 5 menit sesudah absen masuk / titik terakhir
 *   (anti kedip jaringan sesaat).
 * - >5 menit tanpa titik segar: peringatan sekali (warning).
 * - >15 menit: kritis sekali (suara keras), diingatkan lagi paling
 *   cepat tiap 30 menit selama masih mati.
 * - Titik segar (<=90 detik) kembali: kabar pulih sekali, keadaan reset.
 * - Belum absen masuk / sudah absen pulang / teknisi nonaktif: diam dan
 *   keadaan lama dibersihkan, jadi tidak ada kabar pulih palsu besoknya.
 * Bukan notifikasi pembayaran: kasir tidak menerima tipe ini.
 */
let defaultDb = null;

const GRACE_MS = 5 * 60 * 1000;
const CRITICAL_MS = 15 * 60 * 1000;
const FRESH_MS = 90 * 1000;
const CRITICAL_REMINDER_MS = 30 * 60 * 1000;

function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name));
}

// check_in_time disimpan sebagai waktu lokal WIB "YYYY-MM-DD HH:mm:ss".
function parseLocalMs(value) {
  if (!value) return null;
  const text = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(text)
    ? text.replace(' ', 'T') + '+07:00'
    : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function ageLabel(ageMs) {
  const minutes = Math.max(1, Math.round(ageMs / 60000));
  if (minutes < 60) return `${minutes} menit`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} jam ${rest} menit` : `${hours} jam`;
}

function createService(db) {
  function ensureSchema() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tech_gps_alert_state (
        technician_id INTEGER PRIMARY KEY,
        level INTEGER NOT NULL DEFAULT 0,
        last_notified_ts INTEGER NOT NULL DEFAULT 0,
        updated_ts INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  // Teknisi aktif yang sedang absen masuk hari ini (wajib GPS menyala).
  function candidates() {
    if (!tableExists(db, 'technicians') || !tableExists(db, 'attendance')) return [];
    const hasLoc = tableExists(db, 'tech_live_locations');
    const locCols = hasLoc ? db.prepare(
      'PRAGMA table_info(tech_live_locations)').all().map(c => c.name) : [];
    const hasRecorded = locCols.includes('recorded_at_ms');
    const hasHeartbeat = locCols.includes('heartbeat');
    return db.prepare(`
      SELECT tech.id AS technician_id, tech.name,
             att.check_in_time,
             ${hasLoc ? `loc.is_tracking, loc.received_at_ms, ${hasRecorded ? 'loc.recorded_at_ms' : 'NULL AS recorded_at_ms'}, ${hasHeartbeat ? 'loc.heartbeat' : 'NULL AS heartbeat'}` : 'NULL AS is_tracking, NULL AS received_at_ms, NULL AS recorded_at_ms, NULL AS heartbeat'}
      FROM technicians tech
      JOIN attendance att ON att.id = (
        SELECT a.id FROM attendance a
        WHERE LOWER(TRIM(COALESCE(a.employee_type, ''))) = 'technician'
          AND a.employee_id = tech.id
          -- Audit41 #2: kandidat = sesi AKTIF terakhir saja.
          -- Baris hari ini yang sudah pulang tidak menutupi
          -- sesi aktif lain, dan checked_in yang check-out-nya
          -- sudah terisi bukan kandidat.
          AND LOWER(TRIM(COALESCE(a.status, ''))) = 'checked_in'
          AND NULLIF(TRIM(a.check_out_time), '') IS NULL
          AND date(a.check_in_time) = date(NOW_LOCAL())
          AND a.check_in_time <= datetime(NOW_LOCAL(), '+5 minutes')
        ORDER BY a.id DESC LIMIT 1
      )
      ${hasLoc ? 'LEFT JOIN tech_live_locations loc ON loc.technician_id = tech.id' : ''}
      WHERE LOWER(TRIM(COALESCE(tech.is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') -- Audit45 #4
        AND LOWER(TRIM(COALESCE(att.status, ''))) = 'checked_in'
        AND NULLIF(TRIM(att.check_out_time), '') IS NULL
        AND date(att.check_in_time) = date(NOW_LOCAL())
        AND att.check_in_time <= datetime(NOW_LOCAL(), '+5 minutes')
    `).all();
  }

  function evaluateRow(row, nowMs, emit) {
    const techId = Number(row.technician_id);
    const name = row.name || 'Teknisi';
    const checkInMs = parseLocalMs(row.check_in_time);
    // Audit39 #1: segar dari recorded_at, bukan received_at;
    // titik lama yang baru terkirim bukan GPS real-time.
    let receivedMs = row.recorded_at_ms === null || row.recorded_at_ms === undefined
      ? null : Number(row.recorded_at_ms);
    const serverReceivedMs = Number(row.received_at_ms || 0) || null;
    const tracking = receivedMs !== null && Number(row.is_tracking ?? 1) === 1;
    const prev = db.prepare(
      'SELECT * FROM tech_gps_alert_state WHERE technician_id = ?'
    ).get(techId);
    const prevLevel = prev ? Number(prev.level || 0) : 0;
    const lastNotified = prev ? Number(prev.last_notified_ts || 0) : 0;
    const save = (level, notifiedTs) => db.prepare(`
      INSERT INTO tech_gps_alert_state
        (technician_id, level, last_notified_ts, updated_ts)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(technician_id) DO UPDATE SET
        level=excluded.level, last_notified_ts=excluded.last_notified_ts,
        updated_ts=excluded.updated_ts
    `).run(techId, level, notifiedTs, nowMs);

    // Titik masa depan jauh = jam HP salah, bukan bukti GPS
    // menyala selamanya (zombie masa depan).
    if (tracking && receivedMs > nowMs + 5 * 60 * 1000) {
      // Audit41 #3: titik masa depan legacy yang DITERIMA
      // server sudah lama bukan bukti GPS menyala: umur
      // dihitung dari waktu server menerima, lalu eskalasi
      // basi biasa berjalan. Baru diterima = jam HP salah,
      // diam sesaat (future_point).
      if (!serverReceivedMs || nowMs - serverReceivedMs <= GRACE_MS) {
        save(prevLevel, lastNotified);
        return { technician_id: techId, level: prevLevel,
          phase: 'future_point', reason: 'future_point',
          age_ms: 0 };
      }
      receivedMs = serverReceivedMs;
    }
    // Titik segar ATAU heartbeat segar tiba di server:
    // teknisi diam >5 menit dengan heartbeat tiap menit
    // BUKAN GPS mati. Umur titik diam tidak memicu alarm.
    const heartbeatFresh = tracking && Number(row.heartbeat || 0) === 1 &&
      serverReceivedMs && nowMs - serverReceivedMs <= FRESH_MS;
    if (tracking && (nowMs - receivedMs <= FRESH_MS || heartbeatFresh)) {
      if (prevLevel > 0) {
        emit({
          dedupeKey: `tech_gps_recovered:${techId}:${nowMs}`,
          type: 'tech_gps_recovered', severity: 'info',
          title: `🟢 GPS teknisi menyala lagi: ${name}`,
          body: `GPS ${name} kembali terkirim dan terpantau real-time. Terima kasih, tetap nyalakan GPS selama bertugas.`,
          speech: `GPS teknisi ${name} menyala lagi dan kembali terpantau.`,
          payload: { technicianId: techId }
        });
      }
      save(0, lastNotified);
      return { technician_id: techId, level: 0, phase: heartbeatFresh && nowMs - receivedMs > FRESH_MS ? 'stationary_heartbeat' : 'online', age_ms: Math.max(0, nowMs - receivedMs), heartbeat_age_ms: serverReceivedMs ? Math.max(0, nowMs - serverReceivedMs) : null };
    }

    // Umur tanpa titik segar dihitung dari titik terakhir, atau dari
    // absen masuk bila titik belum pernah masuk / pelacakan berhenti
    // sebelum absen masuk.
    const basisMs = tracking
      ? (Number(row.heartbeat || 0) === 1 && serverReceivedMs
          ? Math.max(receivedMs || 0, serverReceivedMs)
          : receivedMs)
      : Math.max(checkInMs || 0, receivedMs || 0) || null;
    const reason = receivedMs === null ? 'never_sent'
      : !tracking ? 'tracking_stopped' : 'stale';
    const ageMs = basisMs === null ? 0 : Math.max(0, nowMs - basisMs);

    if (ageMs <= GRACE_MS) {
      // Masa tenggang / histeresis: pertahankan level lama, diam.
      save(prevLevel, lastNotified);
      return { technician_id: techId, level: prevLevel, phase: 'grace', reason, age_ms: ageMs };
    }

    const level = ageMs > CRITICAL_MS ? 2 : 1;
    const escalated = level > prevLevel;
    const reminderDue = level === 2 && prevLevel === 2 &&
      nowMs - lastNotified >= CRITICAL_REMINDER_MS;
    if (escalated || reminderDue) {
      const critical = level === 2;
      const label = ageLabel(ageMs);
      emit({
        dedupeKey: `tech_gps_off:${techId}:${level}:${nowMs}`,
        type: 'tech_gps_off',
        severity: critical ? 'critical' : 'warning',
        title: critical
          ? `🚨 GPS teknisi mati ${label}: ${name}`
          : `📡 GPS teknisi tidak terkirim ${label}: ${name}`,
        body: `GPS ${name} wajib menyala selama bertugas, tetapi tidak ada titik segar sejak ${label} lalu. ` +
          'Kemungkinan GPS dimatikan, izin lokasi dicabut, aplikasi tertutup, HP mati, atau jaringan putus. ' +
          'Segera hubungi teknisi agar menyalakan GPS dan membuka aplikasi GobesNet.',
        speech: critical
          ? `Perhatian. GPS teknisi ${name} mati sejak ${label} lalu. GPS wajib menyala selama bertugas. Segera hubungi teknisi.`
          : `GPS teknisi ${name} tidak terkirim sejak ${label} lalu. GPS wajib menyala selama bertugas.`,
        payload: {
          technicianId: techId, level, reason,
          ageMinutes: Math.round(ageMs / 60000), reminder: reminderDue
        }
      });
      save(level, nowMs);
      return { technician_id: techId, level, phase: critical ? 'critical' : 'warning', reason, age_ms: ageMs };
    }

    save(Math.max(prevLevel, level), lastNotified);
    return { technician_id: techId, level: Math.max(prevLevel, level), phase: 'already_notified', reason, age_ms: ageMs };
  }

  function evaluateAll(nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    const rows = candidates();
    const results = rows.map(row => evaluateRow(row, nowMs, emit));
    // Teknisi yang sudah pulang/nonaktif: bersihkan keadaan lama diam-diam.
    const ids = rows.map(r => Number(r.technician_id));
    if (ids.length) {
      db.prepare(
        `DELETE FROM tech_gps_alert_state WHERE technician_id NOT IN (${ids.map(() => '?').join(',')})`
      ).run(...ids);
    } else {
      db.exec('DELETE FROM tech_gps_alert_state');
    }
    return results;
  }

  function evaluateTechnician(technicianId, nowMs = Date.now(), emit = () => true) {
    ensureSchema();
    const row = candidates().find(r => Number(r.technician_id) === Number(technicianId));
    if (!row) {
      db.prepare('DELETE FROM tech_gps_alert_state WHERE technician_id = ?')
        .run(Number(technicianId));
      return { technician_id: Number(technicianId), level: 0, phase: 'not_on_duty' };
    }
    return evaluateRow(row, nowMs, emit);
  }

  return { ensureSchema, evaluateAll, evaluateTechnician, _parseLocalMs: parseLocalMs, _ageLabel: ageLabel };
}

const lazy = {};
for (const method of ['ensureSchema', 'evaluateAll', 'evaluateTechnician']) {
  lazy[method] = (...args) => {
    if (!defaultDb) defaultDb = require('../config/database');
    return createService(defaultDb)[method](...args);
  };
}
lazy._withDb = createService;
lazy.GRACE_MS = GRACE_MS;
lazy.CRITICAL_MS = CRITICAL_MS;
module.exports = lazy;
