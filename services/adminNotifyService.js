/**
 * Notifikasi Admin GobesNet (v144) — satu antrean anti-dobel untuk APK Admin:
 * bayar, tiket baru, offline massal, router mati/pulih, absen teknisi,
 * laporan selesai, pelanggan baru, isolir, backup gagal, WA putus/pulih,
 * login gagal/brute force.
 * Sumber nyata: soundbox_events, tickets, tech_monitor_events, attendance,
 * tech_daily_reports, customers, audit_trail, status WA, umur backup.
 * Dedupe lewat dedupe_key UNIQUE; baseline pertama tidak membanjiri event lama
 * (scanner hanya mengambil baris sesudah watermark yang disimpan).
 */
const fs = require('fs');
const path = require('path');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');

let tablesReady = false;
function ensureTables() {
  if (tablesReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      speech TEXT NOT NULL DEFAULT '',
      severity TEXT NOT NULL DEFAULT 'info',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_notif_ts ON admin_notifications(created_ts);
    CREATE TABLE IF NOT EXISTS admin_notify_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS soundbox_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      speech_text TEXT NOT NULL,
      amount INTEGER DEFAULT 0,
      customer_name TEXT DEFAULT '',
      is_read INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE TABLE IF NOT EXISTS audit_trail (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      actor_type TEXT NOT NULL DEFAULT 'system',
      actor_id TEXT,
      actor_name TEXT,
      details TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at DATETIME DEFAULT (NOW_LOCAL())
    );
    CREATE TABLE IF NOT EXISTS admin_notify_customer_state (
      customer_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL DEFAULT '',
      updated_ts INTEGER NOT NULL DEFAULT 0
    );
  `);
  tablesReady = true;
}

function getState(key, fallback = '') {
  ensureTables();
  const r = db.prepare('SELECT value FROM admin_notify_state WHERE key = ?').get(key);
  return r ? r.value : fallback;
}
function setState(key, value, now = Date.now()) {
  ensureTables();
  db.prepare(`INSERT INTO admin_notify_state (key, value, updated_ts) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_ts=excluded.updated_ts`)
    .run(key, String(value), now);
}

function notify(ev) {
  ensureTables();
  const info = db.prepare(`
    INSERT OR IGNORE INTO admin_notifications
      (dedupe_key, type, title, body, speech, severity, payload_json, created_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ev.dedupeKey, ev.type, ev.title || '', ev.body || '', ev.speech || ev.title || '',
    ev.severity || 'info', JSON.stringify(ev.payload || {}), ev.ts || Date.now());
  return info.changes > 0;
}

function rupiah(n) {
  return 'Rp' + Math.round(Number(n) || 0).toLocaleString('id-ID');
}

/**
 * Watermark per sumber: pertama kali scanner jalan, watermark diset ke id
 * terbesar saat itu (baseline) agar riwayat lama tidak dibunyikan.
 */
function watermark(key, maxId, now) {
  const raw = getState(key, '');
  if (raw === '') {
    setState(key, String(maxId || 0), now);
    return null; // baseline
  }
  return Number(raw) || 0;
}
function maxIdOf(table) {
  try {
    const r = db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM ${table}`).get();
    return r ? r.id : 0;
  } catch (_) { return 0; }
}

async function scanOnce(now = Date.now()) {
  ensureTables();
  const created = [];
  const push = (ev) => { if (notify({ ts: now, ...ev })) created.push(ev.type); };

  // ── Bayar + login gagal (soundbox) ──
  try {
    const wm = watermark('wm_soundbox', maxIdOf('soundbox_events'), now);
    if (wm !== null) {
      const rows = db.prepare('SELECT * FROM soundbox_events WHERE id > ? ORDER BY id ASC LIMIT 100').all(wm);
      for (const r of rows) {
        if (r.type === 'security_alert') {
          push({
            dedupeKey: `login_failed:soundbox:${r.id}`, type: 'login_failed', severity: 'critical',
            title: '🚨 Login gagal / brute force',
            body: r.speech_text || r.title,
            speech: 'Peringatan keamanan. Terdeteksi percobaan login gagal atau brute force.'
          });
        } else {
          push({
            dedupeKey: `payment:soundbox:${r.id}`, type: 'payment', severity: 'info',
            title: `💰 ${r.title || 'Pembayaran masuk'}`,
            body: r.speech_text || `${r.customer_name || ''} ${rupiah(r.amount)}`.trim(),
            speech: r.speech_text || 'Pembayaran masuk diterima.'
          });
        }
        setState('wm_soundbox', String(r.id), now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] soundbox: ' + e.message); }

  // ── Tiket baru + laporan selesai (tiket) ──
  try {
    const wm = watermark('wm_tickets', maxIdOf('tickets'), now);
    if (wm !== null) {
      const rows = db.prepare(`
        SELECT t.id, t.subject, t.message, t.priority, t.is_emergency, c.name AS customer_name
        FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
        WHERE t.id > ? ORDER BY t.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        push({
          dedupeKey: `ticket_new:${r.id}`, type: 'ticket_new',
          severity: r.is_emergency ? 'critical' : 'warning',
          title: `${r.is_emergency ? '🚨 Tiket darurat' : '🎫 Tiket gangguan baru'} #${r.id}`,
          body: `${r.customer_name || 'Pelanggan'}: ${r.subject || ''} ${r.message || ''}`.trim(),
          speech: `Tiket gangguan baru. Pelanggan ${r.customer_name || 'tanpa nama'}. ${r.subject || ''}`,
          payload: { ticketId: r.id }
        });
        setState('wm_tickets', String(r.id), now);
      }
    }
    // Selesai: dedupe per tiket+completed_at (watermark waktu tidak cukup).
    const done = db.prepare(`
      SELECT t.id, t.completed_at, t.completion_notes, c.name AS customer_name, tech.name AS tech_name
      FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE t.status IN ('resolved','closed') AND t.completed_at IS NOT NULL
        AND t.completed_at >= datetime('now', '-2 day')
      ORDER BY t.completed_at ASC LIMIT 100`).all();
    // Baseline: pertama kali, tandai semua yang sudah selesai tanpa event.
    if (getState('wm_ticket_done_baseline', '') === '') {
      for (const r of done) {
        db.prepare(`INSERT OR IGNORE INTO admin_notifications
          (dedupe_key, type, title, body, speech, severity, payload_json, created_ts)
          VALUES (?, 'report_done', '', '', '', 'info', '{}', 0)`)
          .run(`report_done:ticket:${r.id}:${r.completed_at}`);
      }
      // Hapus penanda baseline kosong agar tidak tampil di riwayat.
      db.prepare("DELETE FROM admin_notifications WHERE created_ts = 0 AND type = 'report_done'").run();
      // Simpan daftar dedupe baseline di state agar tidak jadi event.
      setState('wm_ticket_done_baseline', 'set:' + done.map(r => `${r.id}:${r.completed_at}`).join(','), now);
    } else {
      const baseline = new Set(getState('wm_ticket_done_baseline', '').replace(/^set:/, '').split(',').filter(Boolean));
      for (const r of done) {
        if (baseline.has(`${r.id}:${r.completed_at}`)) continue;
        push({
          dedupeKey: `report_done:ticket:${r.id}:${r.completed_at}`, type: 'report_done', severity: 'info',
          title: `✅ Laporan pengerjaan selesai #${r.id}`,
          body: `${r.customer_name || 'Pelanggan'} oleh ${r.tech_name || 'teknisi'}: ${r.completion_notes || ''}`.trim(),
          speech: `Laporan pengerjaan selesai. Pelanggan ${r.customer_name || 'tanpa nama'}, oleh teknisi ${r.tech_name || ''}.`,
          payload: { ticketId: r.id }
        });
      }
    }
  } catch (e) { logger.warn('[AdminNotify] tiket: ' + e.message); }

  // ── Offline massal + router mati/pulih (monitoring) ──
  try {
    const wm = watermark('wm_monitor', maxIdOf('tech_monitor_events'), now);
    if (wm !== null) {
      const rows = db.prepare(
        `SELECT * FROM tech_monitor_events WHERE id > ? AND type IN ('mass_offline','mass_online','router_down','router_up','pon_full')
         ORDER BY id ASC LIMIT 100`).all(wm);
      let maxSeen = wm;
      const all = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM tech_monitor_events').get();
      if (all) maxSeen = all.id;
      for (const r of rows) {
        push({
          dedupeKey: `monitor:${r.id}`, type: r.type,
          severity: r.severity || 'warning',
          title: r.title, body: r.body,
          speech: r.type === 'mass_offline' ? 'Gangguan massal terdeteksi. Banyak pelanggan offline bersamaan.'
            : r.type === 'router_down' ? `MikroTik mati atau tidak terjangkau. ${r.title.replace(/[^A-Za-z0-9 ]/g, '')}`
            : r.type === 'mass_online' ? 'Pelanggan yang sempat offline pulih online kembali.'
            : r.type === 'router_up' ? 'MikroTik pulih kembali terhubung.'
            : r.title.replace(/[^A-Za-z0-9 ]/g, '')
        });
      }
      setState('wm_monitor', String(maxSeen), now);
    }
  } catch (e) { logger.warn('[AdminNotify] monitor: ' + e.message); }

  // ── Absen teknisi masuk/pulang ──
  try {
    const wm = watermark('wm_attendance', maxIdOf('attendance'), now);
    if (wm !== null) {
      const rows = db.prepare(
        `SELECT * FROM attendance WHERE id > ? AND employee_type = 'technician' ORDER BY id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        push({
          dedupeKey: `attendance_in:${r.id}`, type: 'attendance_in', severity: 'info',
          title: `📍 Absen masuk: ${r.employee_name}`,
          body: `${r.employee_name} absen masuk pukul ${String(r.check_in_time || '').slice(11, 16)}.`,
          speech: `Teknisi ${r.employee_name} absen masuk.`
        });
        setState('wm_attendance', String(r.id), now);
      }
    }
    const outs = db.prepare(
      `SELECT * FROM attendance WHERE employee_type = 'technician' AND status = 'checked_out'
         AND check_out_time IS NOT NULL AND check_out_time >= datetime('now', '-2 day')
       ORDER BY check_out_time ASC LIMIT 100`).all();
    if (getState('wm_attendance_out_baseline', '') === '') {
      setState('wm_attendance_out_baseline', 'set:' + outs.map(r => `${r.id}:${r.check_out_time}`).join(','), now);
    } else {
      const baseline = new Set(getState('wm_attendance_out_baseline', '').replace(/^set:/, '').split(',').filter(Boolean));
      for (const r of outs) {
        if (baseline.has(`${r.id}:${r.check_out_time}`)) continue;
        push({
          dedupeKey: `attendance_out:${r.id}:${r.check_out_time}`, type: 'attendance_out', severity: 'info',
          title: `🏁 Absen pulang: ${r.employee_name}`,
          body: `${r.employee_name} absen pulang pukul ${String(r.check_out_time || '').slice(11, 16)}.`,
          speech: `Teknisi ${r.employee_name} absen pulang.`
        });
      }
    }
  } catch (e) { logger.warn('[AdminNotify] absen: ' + e.message); }

  // ── Laporan harian teknisi ──
  try {
    const wm = watermark('wm_daily_report', maxIdOf('tech_daily_reports'), now);
    if (wm !== null) {
      const rows = db.prepare(`
        SELECT r.id, r.report_date, r.summary, tech.name AS tech_name
        FROM tech_daily_reports r LEFT JOIN technicians tech ON tech.id = r.technician_id
        WHERE r.id > ? ORDER BY r.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        push({
          dedupeKey: `daily_report:${r.id}`, type: 'daily_report', severity: 'info',
          title: `📋 Laporan harian: ${r.tech_name || 'Teknisi'}`,
          body: `${r.report_date}: ${String(r.summary || '').slice(0, 200)}`,
          speech: `Laporan kegiatan harian teknisi ${r.tech_name || ''} sudah masuk.`
        });
        setState('wm_daily_report', String(r.id), now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] laporan harian: ' + e.message); }

  // ── Pelanggan baru ──
  try {
    const wm = watermark('wm_customers', maxIdOf('customers'), now);
    if (wm !== null) {
      const rows = db.prepare(
        'SELECT id, name, area, pppoe_username FROM customers WHERE id > ? ORDER BY id ASC LIMIT 100').all(wm);
      for (const r of rows) {
        push({
          dedupeKey: `customer_new:${r.id}`, type: 'customer_new', severity: 'info',
          title: `🆕 Pelanggan baru: ${r.name}`,
          body: `${r.name} (${r.pppoe_username || '-'}) area ${r.area || '-'}.`,
          speech: `Pelanggan baru terdaftar. ${r.name}.`,
          payload: { customerId: r.id }
        });
        setState('wm_customers', String(r.id), now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] pelanggan baru: ' + e.message); }

  // ── Isolir: transisi status pelanggan ──
  try {
    const customers = db.prepare('SELECT id, name, status FROM customers').all();
    const prevRows = db.prepare('SELECT customer_id, status FROM admin_notify_customer_state').all();
    const prev = new Map(prevRows.map(r => [r.customer_id, r.status]));
    const baseline = prevRows.length === 0;
    const upsert = db.prepare(`INSERT INTO admin_notify_customer_state (customer_id, status, updated_ts)
      VALUES (?, ?, ?) ON CONFLICT(customer_id) DO UPDATE SET status=excluded.status, updated_ts=excluded.updated_ts`);
    const ISOLATED = new Set(['suspended', 'isolated', 'isolir', 'ditangguhkan']);
    const tx = db.transaction(() => {
      for (const c of customers) {
        const status = String(c.status || 'active').toLowerCase();
        const before = prev.get(c.id);
        if (!baseline && before !== undefined && before !== status && ISOLATED.has(status)) {
          push({
            dedupeKey: `isolated:${c.id}:${now}`, type: 'isolated', severity: 'warning',
            title: `⛔ Pelanggan terisolir: ${c.name}`,
            body: `${c.name} kini berstatus terisolir.`,
            speech: `Pelanggan ${c.name} terisolir.`,
            payload: { customerId: c.id }
          });
        }
        if (!baseline && before !== undefined && ISOLATED.has(before) && status === 'active') {
          push({
            dedupeKey: `unisolated:${c.id}:${now}`, type: 'unisolated', severity: 'info',
            title: `🟢 Isolir dibuka: ${c.name}`,
            body: `${c.name} aktif kembali.`,
            speech: `Isolir pelanggan ${c.name} dibuka, aktif kembali.`,
            payload: { customerId: c.id }
          });
        }
        upsert.run(c.id, status, now);
      }
    });
    tx();
  } catch (e) { logger.warn('[AdminNotify] isolir: ' + e.message); }

  // ── Login gagal dari audit trail ──
  try {
    const wm = watermark('wm_audit', maxIdOf('audit_trail'), now);
    if (wm !== null) {
      const rows = db.prepare(
        `SELECT * FROM audit_trail WHERE id > ? AND (action LIKE '%BRUTE%' OR action LIKE '%LOGIN_FAIL%' OR action LIKE '%FAILED_LOGIN%')
         ORDER BY id ASC LIMIT 100`).all(wm);
      const all = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM audit_trail').get();
      for (const r of rows) {
        push({
          dedupeKey: `login_failed:audit:${r.id}`, type: 'login_failed', severity: 'critical',
          title: '🚨 Login gagal / brute force',
          body: `${r.action} ${r.details || ''}`.trim().slice(0, 300),
          speech: 'Peringatan keamanan. Terdeteksi percobaan login gagal atau brute force.'
        });
      }
      if (all) setState('wm_audit', String(all.id), now);
    }
  } catch (e) { logger.warn('[AdminNotify] audit: ' + e.message); }

  // ── WA putus/pulih ──
  try {
    const wa = await getWhatsAppStatus();
    const prev = getState('wa_connection', '');
    if (prev === '') {
      setState('wa_connection', wa.connection, now);
    } else if (prev !== wa.connection) {
      if (prev === 'open' && wa.connection !== 'open') {
        push({
          dedupeKey: `wa_down:${now}`, type: 'wa_down', severity: 'critical',
          title: '🚨 WhatsApp bot putus',
          body: `Koneksi WhatsApp berubah dari terhubung menjadi ${wa.connection}. Periksa menu WhatsApp / scan QR bila perlu.`,
          speech: 'Perhatian. WhatsApp bot putus dari server.'
        });
      } else if (wa.connection === 'open') {
        push({
          dedupeKey: `wa_up:${now}`, type: 'wa_up', severity: 'info',
          title: '🟢 WhatsApp bot terhubung kembali',
          body: `WhatsApp terhubung${wa.phoneNumber ? ' sebagai ' + wa.phoneNumber : ''}.`,
          speech: 'WhatsApp bot terhubung kembali.'
        });
      }
      setState('wa_connection', wa.connection, now);
    }
  } catch (e) { logger.warn('[AdminNotify] WA: ' + e.message); }

  // ── Backup gagal/terlambat: backup otomatis aktif tapi file terbaru >36 jam ──
  try {
    const enabled = getSetting('auto_backup_enabled', true);
    if (enabled === true || String(enabled) === 'true') {
      const last = latestBackup();
      const day = new Date(now).toISOString().slice(0, 10);
      if (!last || now - last.mtimeMs > 36 * 60 * 60 * 1000) {
        push({
          dedupeKey: `backup_stale:${day}`, type: 'backup_failed', severity: 'critical',
          title: '🚨 Backup terakhir sudah lama / gagal',
          body: last
            ? `Backup terbaru ${last.fileName} berumur lebih dari 36 jam. Periksa menu Backup & Recovery.`
            : 'Belum ada file backup ditemukan. Periksa menu Backup & Recovery.',
          speech: 'Peringatan. Backup terakhir sudah lama atau gagal. Segera periksa.'
        });
      }
    }
  } catch (e) { logger.warn('[AdminNotify] backup: ' + e.message); }

  return created;
}

async function getWhatsAppStatus() {
  const enabledRaw = getSetting('whatsapp_enabled', false);
  const enabled = enabledRaw === true || String(enabledRaw) === 'true';
  try {
    const mod = await import('./whatsappBot.mjs');
    const st = mod.whatsappStatus || {};
    return {
      enabled,
      connection: String(st.connection || 'close'),
      phoneNumber: st.phoneNumber || null,
      connected: String(st.connection || '') === 'open'
    };
  } catch (_) {
    return { enabled, connection: 'unknown', phoneNumber: null, connected: false };
  }
}

function latestBackup() {
  const dir = path.join(__dirname, '..', 'backups');
  if (!fs.existsSync(dir)) return null;
  let best = null;
  for (const file of fs.readdirSync(dir)) {
    if (file.startsWith('.')) continue;
    const lower = file.toLowerCase();
    if (!(lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.json') || lower.endsWith('.tar.gz'))) continue;
    try {
      const st = fs.statSync(path.join(dir, file));
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = { fileName: file, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      }
    } catch (_) {}
  }
  return best;
}

function listNotifications(afterId = 0, limit = 100) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  return db.prepare(
    'SELECT * FROM admin_notifications WHERE id > ? AND created_ts > 0 ORDER BY id ASC LIMIT ?'
  ).all(Number(afterId) || 0, lim).map(mapRow);
}
function listNotificationHistory(limit = 100) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  return db.prepare(
    'SELECT * FROM admin_notifications WHERE created_ts > 0 ORDER BY id DESC LIMIT ?'
  ).all(lim).map(mapRow);
}
function mapRow(r) {
  return {
    id: r.id, type: r.type, title: r.title, body: r.body, speech: r.speech,
    severity: r.severity,
    payload: (() => { try { return JSON.parse(r.payload_json || '{}'); } catch (_) { return {}; } })(),
    createdTs: r.created_ts
  };
}
function latestNotificationId() {
  ensureTables();
  const r = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM admin_notifications').get();
  return r ? r.id : 0;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  const tick = async () => {
    try { await scanOnce(); } catch (e) {
      try { logger.warn('[AdminNotify] scan: ' + e.message); } catch (_) {}
    }
  };
  const first = setTimeout(tick, 15000);
  if (first.unref) first.unref();
  const timer = setInterval(tick, 60 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = {
  start, scanOnce, notify, listNotifications, listNotificationHistory,
  latestNotificationId, getWhatsAppStatus, latestBackup,
  _internals: { ensureTables, getState, setState }
};
