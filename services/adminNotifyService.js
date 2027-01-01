/**
 * Notifikasi Admin GobesNet (v144) — satu antrean anti-dobel untuk APK Admin:
 * bayar, tiket baru, pengingat tiket belum selesai >4 jam, offline massal,
 * router mati/pulih, absen teknisi,
 * laporan selesai, pelanggan baru, isolir, backup gagal, WA putus/pulih,
 * login gagal/brute force, stok kritis/habis/pulih, laporan stok teknisi,
 * teknisi keluar area tugas / kembali ke area tugas, baterai HP teknisi
 * rendah/kritis/pulih, GPS teknisi mati/tidak terkirim/pulih, GPS palsu teknisi.
 * Sumber nyata: soundbox_events, tickets, tech_monitor_events, attendance,
 * tech_daily_reports, customers, audit_trail, status WA, umur backup.
 * Dedupe lewat dedupe_key UNIQUE; baseline pertama tidak membanjiri event lama
 * (scanner hanya mengambil baris sesudah watermark yang disimpan).
 *
 * Routing Imam 22-23 Des: SEMUA notifikasi masuk Telegram lewat
 * telegramGuard + aplikasi. WA admin + Telegram + aplikasi:
 * absen teknisi, tiket selain laporan selesai, laporan harian
 * teknisi, pendaftaran baru, laporan selesai, pembayaran apa
 * pun; pelanggan/pendaftar ikut WA untuk tiket/pendaftaran
 * mereka. Darurat/monitoring WA HANYA empat: tiket >1 hari
 * (1x/tiket/hari), stok kritis (1x masuk kritis/habis +
 * ringkasan harian) + laporan stok menunggu verifikasi
 * (1x/laporan), brute-force (langsung, dedupe IP/kejadian),
 * e-wallet belum cocok menumpuk >=5 (ringkasan 1x/hari/naik
 * besar). Darurat gangguan massal (satu gabungan), offline/
 * pulih, monitoring lain Telegram + aplikasi saja. Scanner
 * di sini cadangan jalur langsung: WA hanya diantre bila
 * notifikasi aplikasi baru dibuat scanner (dedupe yang sama),
 * jadi tidak dobel dengan jalur langsung.
 *
 * Matriks popup per role (utils/notificationMatrix, disaring di
 * server saat list/badge/riwayat): Admin semua tetapi popup +
 * bunyi hanya kritis gangguan (info lain badge/riwayat);
 * Teknisi tugas/tiket/absen/darurat/gangguan tanpa nominal;
 * Kasir pembayaran/tagihan/setoran/top-up tanpa gangguan;
 * Seller hanya penjualan/saldo/top-up/PPPoE/stok miliknya.
 */
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const ticketAge = require('../utils/ticketAgeReminder');
const techGeofence = require('./techGeofenceService');
const techBattery = require('./techBatteryService');
const techGpsAlert = require('./techGpsAlertService');
const techGpsIntegrity = require('./techGpsIntegrityService');
const { parseBooleanSetting } = require('../utils/backupSchedule');
const ewalletLog = require('../utils/ewalletLog');
const matrix = require('../utils/notificationMatrix');

// Tanggal WIB dari timestamp scan (dedupe ringkasan harian).
function wibDate(now = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(now));
  } catch (_) { return new Date(now).toISOString().slice(0, 10); }
}
/**
 * Keputusan ringkasan e-wallet belum cocok (Imam 23 Des): hanya
 * bila menumpuk >=5, 1x/hari, atau perubahan besar naik >=5 dari
 * ringkasan terakhir. Membaca jumlah saja; matching/pembayaran
 * tidak disentuh.
 */
function ewalletSummaryDecision({ count, date, last }) {
  const c = Number(count) || 0;
  if (c < 5) return { notify: false, reason: 'belum menumpuk (<5)' };
  if (!last || last.date !== date) return { notify: true, reason: 'ringkasan harian' };
  if (c - (Number(last.count) || 0) >= 5) return { notify: true, reason: 'naik besar >=5' };
  return { notify: false, reason: 'sudah diringkas hari ini, kenaikan belum besar' };
}
function waAdmin(dedupeBase, type, title, body) {
  try {
    return require('./techWaNotifyService').enqueueWhatsAppAdmins({
      dedupeBase, type, message: `${title}\n\n${body}` });
  } catch (e) {
    logger.warn('[AdminNotify] WA admin ' + type + ' gagal antre: ' + e.message);
    return { whatsappQueued: 0 };
  }
}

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
      created_at DATETIME DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
    CREATE TABLE IF NOT EXISTS admin_notify_stock_state (
      item_id INTEGER PRIMARY KEY,
      available INTEGER NOT NULL DEFAULT 0,
      min_stock INTEGER NOT NULL DEFAULT 0,
      is_critical INTEGER NOT NULL DEFAULT 0,
      updated_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS admin_notify_customer_state (
      customer_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL DEFAULT '',
      updated_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS admin_notify_telegram_outbox (
      dedupe_key TEXT PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'internal',
      severity TEXT NOT NULL DEFAULT 'info',
      title TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      immediate INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_ts INTEGER NOT NULL DEFAULT 0,
      created_ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS admin_notification_reads (
      role TEXT NOT NULL,
      actor_id INTEGER NOT NULL DEFAULT 0,
      last_read_id INTEGER NOT NULL DEFAULT 0,
      updated_ts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (role, actor_id)
    );
  `);
  // Migrasi audit 15: fingerprint isi Telegram. DB lama ditambah
  // kolom tanpa menyentuh data; kegagalan migrasi tidak mematikan
  // notifikasi (fingerprint dihitung ulang dari isi saat flush).
  try {
    const cols = db.prepare("PRAGMA table_info(admin_notify_telegram_outbox)").all();
    if (cols.length && !cols.some(c => c.name === 'fingerprint')) {
      db.exec("ALTER TABLE admin_notify_telegram_outbox ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''");
    }
    const ncols = db.prepare("PRAGMA table_info(admin_notifications)").all();
    if (ncols.length && !ncols.some(c => c.name === 'tg_fingerprint')) {
      db.exec("ALTER TABLE admin_notifications ADD COLUMN tg_fingerprint TEXT NOT NULL DEFAULT ''");
    }
  } catch (_) {}
  tablesReady = true;
}
function telegramFingerprint(type, severity, title, text, immediate) {
  return crypto.createHash('sha256').update(JSON.stringify([
    String(type || ''), String(severity || 'info'), String(title || ''),
    String(text || ''), immediate === true || immediate === 1 ? 1 : 0
  ]), 'utf8').digest('hex').slice(0, 32);
}
const KNOWN_ROLES = new Set(['admin', 'tech', 'cashier', 'seller', 'collector']);
function strictRole(role) {
  const r = matrix.normalizeRole(role);
  return KNOWN_ROLES.has(r) ? r : null; // kosong/asing = tertutup, bukan admin
}
function strictActorId(actorId) { return matrix.intId(actorId) || 0; }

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

// Semua notifikasi aplikasi internal wajib punya salinan Telegram.
// Jalur detail (absen/tiket/darurat/laporan) memakai telegramDedupeKey
// yang sama dengan pesan detailnya, jadi lengkap tanpa dobel.
// login_failed detailnya dikirim watchdog (Telegram + WA brute-force);
// salinan generik di sini tetap dikirim bila kunci detail tidak ada.
function notify(ev) {
  ensureTables();
  if (!ev || typeof ev !== 'object') return false;
  const payload = { ...(ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) };
  let dedupeKey = String(ev.dedupeKey || '').trim().slice(0, 300);
  let type = String(ev.type || 'internal').trim().slice(0, 80) || 'internal';
  if (!dedupeKey) return false;
  const title = String(ev.title || '').slice(0, 500);
  const body = String(ev.body || '').slice(0, 4000);
  const speech = String(ev.speech || ev.title || '').slice(0, 2000);
  const severity = String(ev.severity || 'info').slice(0, 30);
  const ts = Number.isSafeInteger(ev.ts) && ev.ts > 0 ? ev.ts : Date.now();
  if (matrix.isSellerVoucherSaleNotif(type, payload, dedupeKey)) {
    const txId = matrix.firstValidId(payload, ['txId', 'tx_id', 'transactionId', 'transaction_id']) ||
      matrix.intId(String(dedupeKey).match(/agent-voucher-sale:(\d+)/)?.[1]);
    if (txId) {
      payload.txId = txId;
      payload.sellerVoucherSale = true;
      dedupeKey = `payment:agent-voucher-sale:${txId}`;
      type = 'seller_voucher_sale';
    }
  }
  if (!payload.deepLink) payload.deepLink = matrix.deepLinkFor(type, payload, 'admin');
  if (!payload.category) payload.category = matrix.categoryOf(type, payload);
  let payloadJson = '{}';
  try { payloadJson = JSON.stringify(payload).slice(0, 20000); } catch (_) { payloadJson = '{}'; }
  const tgBaseKey = String(ev.telegramDedupeKey || ('admin-notify:' + dedupeKey)).slice(0, 300);
  const tgText = String(ev.telegramText || [title, body].filter(Boolean).join('\n')).slice(0, 8000);
  const fingerprint = telegramFingerprint(type, severity, title, tgText, ev.immediate === true);
  // Anomali 26 Des #1: SATU kejadian (dedupeKey sama) = SATU
  // popup/Telegram/WA. Isi/fingerprint berbeda pada panggilan
  // ulang TIDAK membuat kunci Telegram baru (dulu dobel);
  // panggilan pertama yang menang, ulangan ditelan dedupe.
  const tgKey = tgBaseKey;
  let created = false;
  let outboxQueued = false;
  const tx = db.transaction(() => {
    const existing = db.prepare(
      'SELECT id, tg_fingerprint FROM admin_notifications WHERE dedupe_key = ?').get(dedupeKey);
    if (!existing) {
      const info = db.prepare(`
        INSERT OR IGNORE INTO admin_notifications
          (dedupe_key, type, title, body, speech, severity, payload_json, created_ts, tg_fingerprint)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(dedupeKey, type, title, body, speech, severity, payloadJson, ts, fingerprint);
      created = info.changes > 0;
    }
    if (ev.telegram === false || !tgText.trim()) return;
    const prevFingerprint = existing ? String(existing.tg_fingerprint || '') : '';
    if (existing && prevFingerprint) {
      // Kejadian ini sudah pernah diantre Telegram (isi sama
      // ATAU beda): jangan antre/kirim kedua. Outbox yang masih
      // pending tetap dikirim flush berkala; yang sudah terhapus
      // berarti terbukti terkirim. Fingerprint lama TIDAK
      // ditimpa agar ulangan berikutnya tetap tertelan.
      return;
    }
    if (existing && !prevFingerprint) {
      // Baris lama sebelum kolom fingerprint: catat sidik isi
      // pertama ini lalu antre sekali di bawah.
      db.prepare('UPDATE admin_notifications SET tg_fingerprint = ? WHERE dedupe_key = ?')
        .run(fingerprint, dedupeKey);
    }
    const info = db.prepare(`INSERT OR IGNORE INTO admin_notify_telegram_outbox
      (dedupe_key, type, severity, title, text, immediate, attempts, next_retry_ts, created_ts, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`)
      .run(tgKey, type, severity, title, tgText, ev.immediate === true ? 1 : 0, ts, fingerprint);
    outboxQueued = info.changes > 0;
    // Outbox kunci sama sudah ada (kejadian sama dari jalur
    // lain): isi pertama dipertahankan, tidak ditimpa/dobel.
  });
  tx();
  if (outboxQueued) flushTelegramOutbox(tgKey);
  return created;
}

/** Kirim outbox Telegram; hapus hanya bila antrean terbukti menerima. */
function flushTelegramOutbox(onlyKey = null, now = Date.now()) {
  ensureTables();
  let rows = [];
  try {
    rows = onlyKey
      ? db.prepare('SELECT * FROM admin_notify_telegram_outbox WHERE dedupe_key = ?').all(onlyKey)
      : db.prepare(`SELECT * FROM admin_notify_telegram_outbox
          WHERE next_retry_ts <= ? ORDER BY created_ts ASC LIMIT 100`).all(now);
  } catch (_) { return 0; }
  let done = 0;
  for (const row of rows) {
    let proven = false;
    try {
      const guard = require('../utils/telegramGuard');
      // enqueueNow = antrean persisten terbukti; enqueue batch
      // in-memory bisa hilang saat proses mati sebelum flush.
      const enqueue = typeof guard.enqueueNow === 'function'
        ? guard.enqueueNow : guard.enqueue;
      const r = enqueue({
        dedupeKey: row.dedupe_key, type: row.type,
        severity: row.severity, title: row.title,
        immediate: row.immediate === 1, text: row.text
      });
      proven = Boolean(r && (r.queued === true || r.duplicate === true));
    } catch (e) {
      logger.warn('[AdminNotify] antre Telegram gagal, outbox dipertahankan ' +
        '(tanpa fallback WA): ' + e.message);
    }
    if (proven) {
      // Hapus hanya baris yang sama persis (fingerprint+attempts):
      // isi baru yang masuk selama flush tidak ikut terhapus.
      const del = db.prepare(`DELETE FROM admin_notify_telegram_outbox
        WHERE dedupe_key = ? AND fingerprint = ? AND attempts = ?`)
        .run(row.dedupe_key, String(row.fingerprint || ''), Number(row.attempts || 0));
      if (del.changes > 0) done++;
    } else {
      const attempts = Number(row.attempts || 0) + 1;
      db.prepare(`UPDATE admin_notify_telegram_outbox
        SET attempts = ?, next_retry_ts = ?
        WHERE dedupe_key = ? AND fingerprint = ? AND attempts = ?`)
        .run(attempts, now + Math.min(attempts, 15) * 60 * 1000,
          row.dedupe_key, String(row.fingerprint || ''), Number(row.attempts || 0));
    }
  }
  return done;
}

function rupiah(n) {
  // Audit46 #2: nominal teks ribuan Indonesia ('150.000')
  // bukan 150.
  const v = typeof n === 'string' && /^\d{1,3}(\.\d{3})+$/.test(n.trim())
    ? Number(n.trim().replace(/\./g, '')) : Number(n);
  return 'Rp' + Math.round(v || 0).toLocaleString('id-ID');
}

function attendanceClock(value, ts = Date.now()) {
  const m = String(value || '').match(/(\d{2}):(\d{2})/);
  if (m) return `${m[1]}.${m[2]}`;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(ts)).replace(':', '.');
}

/**
 * Event absen dibuat LANGSUNG oleh route sesudah baris attendance
 * tersimpan, bukan menunggu scanner 60 detik. Scanner tetap menjadi
 * cadangan untuk jalur lama; dedupe_key yang sama memastikan notifikasi
 * aplikasi + suara NOC hanya sekali. Detail absen WA admin +
 * Telegram lewat techWaNotifyService; di sini tidak dobel.
 */
const ATTENDANCE_ROLE_LABELS = {
  technician: 'Teknisi', cashier: 'Kasir', collector: 'Kolektor'
};
function notifyAttendance(row, action, ts = Date.now()) {
  if (!row || !row.id) return false;
  const act = String(action || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const masuk = ['in', 'checkin', 'check_in', 'attendance_in', 'masuk',
    'absen_masuk', 'attendance_checkin', 'hadir'].includes(
    act.replace(/\./g, '_')); // Audit46 #2
  // Audit43 #11: label grup absen legacy (' Technician ',
  // 'teknisi') tetap Teknisi, bukan Karyawan generik.
  const empRaw = String(row.employee_type || 'technician').trim().toLowerCase()
    .replace(/[\s-]+/g, '_');
  const employeeType = ({ teknisi: 'technician', tech: 'technician',
    teknisi_lapangan: 'technician', field_technician: 'technician',
    kasir: 'cashier', kolektor: 'collector' })[empRaw] || empRaw; // Audit46 #2
  const roleLabel = ATTENDANCE_ROLE_LABELS[employeeType] || 'Karyawan';
  const name = String(row.employee_name || roleLabel).replace(/\s+/g, ' ').trim() || roleLabel;
  const rawTime = masuk ? row.check_in_time : row.check_out_time;
  const clock = attendanceClock(rawTime, ts);
  // Audit 22 #7: rawTime absen offline = cap selfie; tandai
  // offline di badan/payload aplikasi + Telegram.
  const offline = parseBooleanSetting(masuk ? row.check_in_offline : row.check_out_offline, false); // Audit44 #2 'true'/'ya'
  return notify({
    dedupeKey: masuk ? `attendance_in:${row.id}` : `attendance_out:${row.id}:${rawTime || clock}`,
    type: masuk ? 'attendance_in' : 'attendance_out',
    severity: 'info',
    title: masuk ? `📍 Absen masuk ${roleLabel}: ${name}` : `🏁 Absen pulang ${roleLabel}: ${name}`,
    body: `${roleLabel} ${name} absen ${masuk ? 'masuk' : 'pulang'} pukul ${clock.replace('.', ':')} WIB.` +
      (offline ? ' Absen offline, jam tersebut waktu selfie.' : ''),
    speech: `${roleLabel} ${name} absen ${masuk ? 'masuk' : 'pulang'} pukul ${clock} WIB.` +
      (offline ? ' Absen offline, jam tersebut waktu selfie.' : ''),
    telegramDedupeKey: `tech-notify:attendance:${row.id}:${masuk ? 'checkin' : 'checkout'}`,
    payload: {
      attendanceId: Number(row.id),
      employeeType,
      employeeId: row.employee_id ?? null,
      employeeName: name,
      ...(employeeType === 'collector' ? { collectorId: row.employee_id ?? null } : {}),
      ...(employeeType === 'cashier' ? { cashierId: row.employee_id ?? null } : {}),
      action: masuk ? 'in' : 'out',
      time: rawTime || null,
      offline,
      clock
    },
    ts
  });
}

function recentAttendanceEvents(limit = 20) {
  ensureTables();
  const lim = Math.min(50, Math.max(1, Number(limit) || 20));
  return db.prepare(`
    SELECT * FROM admin_notifications
    WHERE type IN ('attendance_in', 'attendance_out') AND created_ts > 0
    ORDER BY id DESC LIMIT ?
  `).all(lim).reverse().map(mapRow);
}

/**
 * Watermark per sumber: pertama kali scanner jalan, watermark diset ke id
 * terbesar saat itu (baseline) agar riwayat lama tidak dibunyikan.
 */
// Audit44 #2: normalisasi token legacy scanner (kapital/
// spasi/strip) + alias peran absen, sama jalur langsung.
const normToken44 = (v) => String(v || '').trim().toLowerCase()
  .replace(/[\s\-.\/]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
// Audit45 #2: tipe darurat legacy/Indonesia + boolean
// is_emergency legacy. 'false'/'off' bukan darurat;
// priority darurat/urgent/kritis adalah darurat walau
// kolom boolean lama kosong.
const bool45 = (v) => v === true || v === 1 ||
  ['1', 'true', 'yes', 'ya', 'on', 'aktif', 'enabled', 'enable', 'hidup', 'nyala', 'iya', 'benar', 'y', 't']
    .includes(String(v ?? '').trim().toLowerCase());
const emergency45 = (r) => bool45(r && r.is_emergency) ||
  ['darurat', 'emergency', 'urgent', 'kritis', 'critical', 'tinggi']
    .includes(normToken44(r && r.priority));
const MONITOR_TYPE_ALIASES45 = {
  darurat_massal: 'emergency_mass', gangguan_massal: 'mass_offline',
  offline_massal: 'mass_offline', massal_offline: 'mass_offline',
  pulih_massal: 'mass_online', online_massal: 'mass_online',
  router_mati: 'router_down', mikrotik_mati: 'router_down',
  router_pulih: 'router_up', mikrotik_pulih: 'router_up',
  pon_penuh: 'pon_full', user_putus: 'user_offline',
  pelanggan_offline: 'user_offline', pelanggan_online: 'user_online',
  // Audit46 #2: alias monitor wajar lain.
  mikrotik_down: 'router_down', router_offline: 'router_down',
  mikrotik_up: 'router_up', router_online: 'router_up',
  olt_down: 'router_down', olt_mati: 'router_down',
  pelanggan_putus: 'user_offline', user_down: 'user_offline',
  pelanggan_pulih: 'user_online', user_up: 'user_online',
  darurat: 'emergency_mass', gangguan: 'mass_offline'
};
const monitorType45 = (v) => {
  const t = normToken44(v);
  return MONITOR_TYPE_ALIASES45[t] || t;
};
const normSql44 = (col) =>
  // Audit45 integrasi: titik/slash sama normToken44 JS
  // ('checked.out'/'tech.issue' tidak hilang dari scanner).
  `TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'.','_'),'/','_'),'__','_'),'__','_'),'_')`; // Audit46 #2 titik akhir
const EMPLOYEE_TYPES44 = "('technician','teknisi','tech','teknisi_lapangan','field_technician','cashier','kasir','collector','kolektor')"; // Audit46 #2
function watermark(key, maxId, now) {
  // Tabel hilang/error (maxId null): jangan baseline 0, tunggu
  // tabel terbukti ada agar riwayat lama tidak membanjir.
  if (maxId === null || maxId === undefined) return null;
  const max = Number.isSafeInteger(Number(maxId)) && Number(maxId) >= 0 ? Number(maxId) : 0;
  const raw = getState(key, '');
  // Audit44 #2: watermark legacy ' 12 ' / '12.0' / '"12"'
  // tetap watermark sah, bukan baseline ulang yang
  // melompati baris belum terpindai.
  const rawNorm = String(raw).trim().replace(/^"|"$/g, '');
  if (rawNorm === '' || !/^\d+(\.0+)?$/.test(rawNorm)) {
    // Pertama kali / state korup: baseline terkontrol ke max
    // terbukti, BUKAN 0 (korup tidak membanjiri event lama).
    setState(key, String(max), now);
    return null;
  }
  const wm = Number(rawNorm);
  if (!Number.isSafeInteger(wm) || wm > max) {
    // DB reset/restore: watermark melewati max nyata. Baseline
    // ulang ke max agar scanner tidak menunggu ID yang tak tercapai
    // dan event baru sesudah reset tetap terbaca.
    setState(key, String(max), now);
    return null;
  }
  return wm;
}
function maxIdOf(table) {
  try {
    const r = db.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM ${table}`).get();
    return r ? Number(r.id) || 0 : 0;
  } catch (_) { return null; } // beda dari tabel kosong (0)
}
function pruneNotifications(now = Date.now()) {
  // Retensi 180 hari, batch terbatas, baris terbaru (penanda
  // latest/cursor klien) tidak pernah dihapus.
  try {
    const cutoff = now - 180 * 24 * 3600 * 1000;
    const latest = latestNotificationId();
    db.prepare(`DELETE FROM admin_notifications WHERE id IN (
      SELECT id FROM admin_notifications
      WHERE created_ts > 0 AND created_ts < ? AND id < ?
      ORDER BY id ASC LIMIT 500)`).run(cutoff, latest);
  } catch (_) {}
}

let scanRunning = false;
async function scanOnce(now = Date.now()) {
  if (scanRunning) return []; // guard reentransi: interval+manual tidak tumpang tindih
  scanRunning = true;
  try {
  ensureTables();
  pruneNotifications(now);
  try { flushTelegramOutbox(null, now); } catch (_) {}
  // Aplikasi teknisi force-stop/lama tidak polling: admin
  // dikabari popup+bunyi sekali per episode (jam kerja saja).
  try { scanTechNotifStale(now); } catch (e) {
    logger.warn('[AdminNotify] polling teknisi basi: ' + e.message);
  }
  const created = [];
  const push = (ev) => { if (notify({ ts: now, ...ev })) created.push(ev.type); };

  // ── Bayar + login gagal (soundbox) ──
  try {
    const wm = watermark('wm_soundbox', maxIdOf('soundbox_events'), now);
    if (wm !== null) {
      const rows = db.prepare('SELECT * FROM soundbox_events WHERE id > ? ORDER BY id ASC LIMIT 100').all(wm);
      for (const r of rows) {
        // Audit45 #2: tipe darurat/monitoring di soundbox
        // bukan pembayaran (dulu 'emergency.mass' jadi
        // notifikasi + WA pembayaran palsu).
        // Audit46 #2: hanya tipe pembayaran sah yang jadi
        // notifikasi pembayaran. Stok/tiket/absen/login
        // gagal/isolir/pembayaran GAGAL di soundbox bukan
        // pembayaran masuk (dulu jadi WA pembayaran palsu).
        const sbNorm46 = normToken44(r.type);
        const sbPayment46 = ['payment', 'invoice', 'voucher', 'donation',
          'topup', 'pembayaran', 'pembayaran_masuk', 'tagihan_lunas',
          'invoice_paid', 'voucher_sold', 'voucher_terjual',
          'topup_saldo', 'isi_saldo', 'donasi', 'pppoe_payment',
          'payment_proof_admin'].includes(sbNorm46);
        if (!sbPayment46) {
          // Sudah dibuat langsung jalur detail (watchdog/outage/briefing)
          // sebagai aplikasi + Telegram; scanner tidak membuat salinan
          // salah label pembayaran. Uji speaker bukan notifikasi.
        } else {
          // Selaraskan kunci dengan notifikasi pembayaran langsung
          // (payment:invoice:<id> / payment:voucher:<id>) agar scanner
          // cadangan tidak dobel Telegram/aplikasi/WA admin.
          const titleId = String(r.title || '').match(/#(\d+)/)?.[1];
          const sbType45 = sbNorm46;
          const payKey = r.dedupe_key ? String(r.dedupe_key) : ['invoice', 'tagihan_lunas', 'invoice_paid'].includes(sbType45) && titleId ? `payment:invoice:${titleId}:1`
            : ['voucher', 'voucher_sold', 'voucher_terjual'].includes(sbType45) && titleId ? `payment:voucher:${titleId}`
            : `payment:soundbox:${r.id}`;
          const createdPay = notify({ ts: now,
            dedupeKey: payKey, telegramDedupeKey: payKey,
            type: 'payment', severity: 'info', immediate: true,
            title: `💰 ${r.title || 'Pembayaran masuk'}`,
            // Popup web/NOC admin wajib nama + nominal angka, bukan
            // hanya terbilang di speech_text. Payload membawa
            // amount + soundboxId agar klien bisa mengklaim
            // tepat-sekali antar jalur notifikasi vs soundbox.
            body: (() => {
              const base = r.speech_text ||
                `${r.customer_name || ''} ${rupiah(r.amount)}`.trim();
              return Number(r.amount) > 0 && !/Rp\s?[\d.]/.test(base)
                ? `${base} (${rupiah(r.amount)})` : base;
            })(),
            speech: r.speech_text || 'Pembayaran masuk diterima.',
            payload: {
              amount: Number(r.amount) || 0,
              customerName: r.customer_name || '',
              soundboxId: r.id
            },
            telegramText: `✅ *PEMBAYARAN MASUK*\n\n${r.speech_text || r.title || 'Pembayaran diterima.'}\n💰 *Nominal:* ${rupiah(r.amount)}`
          });
          if (createdPay) created.push('payment');
          // WA admin wajib untuk pembayaran; antrean dedupe per kunci
          // membuat panggilan cadangan ini tidak dobel bila jalur
          // langsung sudah mengantre.
          try {
            require('./techWaNotifyService').enqueuePaymentAdmins({
              dedupeBase: payKey, type: 'payment',
              message: `✅ *PEMBAYARAN MASUK*\n\n${r.speech_text || r.title || 'Pembayaran diterima.'}\n💰 *Nominal:* ${rupiah(r.amount)}`
            });
          } catch (_) {}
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
        SELECT t.id, t.technician_id, t.subject, t.message, t.priority, t.is_emergency, t.emergency_group_id, c.name AS customer_name
        FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
        WHERE t.id > ? ORDER BY t.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        // Tiket darurat massal berkelompok: cukup SATU notifikasi kritis
        // gabungan lewat event emergency_mass, bukan bunyi per pelanggan.
        const groupId45 = String(r.emergency_group_id ?? '').trim();
        if (emergency45(r) && groupId45 && groupId45 !== '0' && groupId45 !== '-') { // Audit45 #2
          setState('wm_tickets', String(r.id), now);
          continue;
        }
        const createdTicketNew = notify({ ts: now,
          dedupeKey: `ticket_new:${r.id}`, type: 'ticket_new',
          severity: emergency45(r) ? 'critical' : 'warning', // Audit45 #2
          title: `${emergency45(r) ? '🚨 Tiket darurat' : '🎫 Tiket gangguan baru'} #${r.id}`,
          body: `${r.customer_name || 'Pelanggan'}: ${r.subject || ''} ${r.message || ''}`.trim(),
          speech: `Tiket gangguan baru. Pelanggan ${r.customer_name || 'tanpa nama'}. ${r.subject || ''}`,
          payload: { ticketId: r.id, technicianId: Number(r.technician_id) || null, ticketPool: !(Number(r.technician_id) > 0) }
        });
        if (createdTicketNew) {
          created.push('ticket_new');
          // Cadangan WA tiket baru bila jalur langsung terlewat;
          // darurat massal sudah dilewati di atas (Telegram saja).
          try { require('./techWaNotifyService').notifyTicketNew({ ticketId: r.id, source: 'Scanner' }); } catch (_) {}
        }
        setState('wm_tickets', String(r.id), now);
      }
    }
    // Selesai: dedupe per tiket+completed_at (watermark waktu tidak cukup).
    const done = db.prepare(`
      SELECT t.id, t.technician_id, TRIM(t.completed_at) AS completed_at, t.completion_notes, c.name AS customer_name,
             c.phone AS customer_phone, tech.name AS tech_name
      FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
      LEFT JOIN technicians tech ON tech.id = t.technician_id
      WHERE ${normSql44('t.status')} IN ('resolved','closed','done','completed','selesai','ditutup','tuntas','selesai_dikerjakan','finished') -- Audit46 #2
        AND TRIM(COALESCE(t.completed_at,'')) != ''
        AND TRIM(t.completed_at) >= datetime('now', '-2 day')
      ORDER BY TRIM(t.completed_at) DESC, t.id DESC LIMIT 500`).all();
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
      // Audit42 #1: kunci baseline lama bisa membawa spasi
      // completed_at; normalisasi agar tidak notifikasi dobel.
      const baseline = new Set(getState('wm_ticket_done_baseline', '').replace(/^set:/, '').split(',').filter(Boolean)
        .map((k) => { const i = k.indexOf(':'); return i < 0 ? k.trim() : k.slice(0, i).trim() + ':' + k.slice(i + 1).trim(); }));
      // Kronologis dari halaman terbaru; baseline MAJU tiap scan
      // (gabung kunci terproses, maks 1000) agar >100 tiket selesai
      // dalam 2 hari tidak membuat yang terbaru kelaparan selamanya.
      for (const r of [...done].reverse()) {
        if (baseline.has(`${r.id}:${r.completed_at}`)) continue;
        push({
          dedupeKey: `report_done:ticket:${r.id}:${r.completed_at}`, type: 'report_done', severity: 'warning',
          telegramDedupeKey: `tech-notify:ticket:${r.id}:completed`,
          title: `✅ Laporan pengerjaan selesai #${r.id}`,
          body: `${r.customer_name || 'Pelanggan'} oleh ${r.tech_name || 'teknisi'}: ${r.completion_notes || ''}`.trim(),
          speech: `Laporan pengerjaan selesai. Pelanggan ${r.customer_name || 'tanpa nama'}, oleh teknisi ${r.tech_name || ''}.`,
          payload: { ticketId: r.id, technicianId: Number(r.technician_id) || null, ticketPool: !(Number(r.technician_id) > 0) }
        });
        // Cadangan WA laporan selesai (admin + pelanggan): bila jalur
        // penyelesaian tidak sempat mengantre WA (atau nomor admin
        // baru diisi), scanner mengantre di sini. Hanya bila baris WA
        // penerima yang seharusnya ada memang belum ada; baris
        // pending/sent/failed yang sudah ada tidak dihidupkan scanner
        // berulang (anti-spam), dedupe techWa menjaga tidak dobel.
        try {
          const techWa = require('./techWaNotifyService');
          techWa.ensureTable();
          const waCounts = db.prepare(`SELECT recipient_role, COUNT(*) c
            FROM tech_wa_notifications
            WHERE dedupe_key LIKE ? GROUP BY recipient_role`)
            .all(`ticket-completed-%:${r.id}:%`);
          const hasAdminWa = waCounts.some(x => x.recipient_role === 'admin_ticket');
          const hasCustomerWa = waCounts.some(x => x.recipient_role === 'customer');
          const adminMissing = !hasAdminWa && techWa.adminPhones({ includeLegacy: true }).length > 0;
          const customerMissing = !hasCustomerWa &&
            String(r.customer_phone || '').replace(/\D/g, '').length >= 9;
          if (adminMissing || customerMissing) {
            // Audit 23 #5: extra kosong di scanner; goodsConfirmation
            // dimuat techWaNotify dari event tiket tersimpan.
            techWa.notifyTicketCompleted({
              ticket: { id: r.id, completed_at: r.completed_at },
              techName: r.tech_name || 'Teknisi', extra: {} });
          }
        } catch (e) {
          logger.warn('[AdminNotify] WA laporan selesai cadangan #' + r.id + ': ' + e.message);
        }
      }
      const mergedDone = [];
      const seenDone = new Set();
      for (const k of [...done.map(r => `${r.id}:${r.completed_at}`), ...baseline]) {
        if (!seenDone.has(k)) { seenDone.add(k); mergedDone.push(k); }
        if (mergedDone.length >= 1000) break;
      }
      setState('wm_ticket_done_baseline', 'set:' + mergedDone.join(','), now);
    }
  } catch (e) { logger.warn('[AdminNotify] tiket: ' + e.message); }

  // ── Pengingat tiket belum selesai >4 jam (eskalasi 4/8/24 jam, lalu harian) ──
  // Bukan notifikasi pembayaran, jadi kasir tidak ikut menerima.
  // Admin + teknisi sama-sama tahu; darurat massal digabung per grup.
  try {
    for (const g of ticketAge.groupStaleTickets(ticketAge.listStaleTickets(db))) {
      const first = g.tickets[0];
      const ageLabel = ticketAge.formatAge(g.ageMinutes);
      const unassigned = g.tickets.every(t => !t.technician_id);
      const techNames = [...new Set(g.tickets.map(t => t.technician_name).filter(Boolean))];
      if (g.isEmergencyGroup) {
        const names = g.tickets.map(t => t.customer_name).filter(Boolean).slice(0, 3).join(', ');
        push({
          dedupeKey: ticketAge.dedupeBase(g), type: 'ticket_age_reminder', immediate: true,
          telegramDedupeKey: 'tech-notify:' + ticketAge.dedupeBase(g),
          severity: ticketAge.severityFor(g),
          title: `🚨 Darurat massal belum selesai ${ageLabel}`,
          body: `${g.tickets.length} tiket darurat masih belum selesai sesudah ${ageLabel}${names ? ` (${names}${g.tickets.length > 3 ? ', …' : ''})` : ''}. Teknisi: ${techNames.join(', ') || 'belum diambil'}. Mohon segera ditindaklanjuti.`,
          speech: `Peringatan. Gangguan darurat massal ${g.tickets.length} tiket belum selesai sesudah ${ageLabel}. Mohon segera ditindaklanjuti.`,
          payload: { emergencyGroupId: g.emergencyGroupId, ticketIds: g.tickets.map(t => t.id), ageMinutes: g.ageMinutes, tierHours: g.tierHours }
        });
      } else {
        // Tier 4 jam yang sudah dapat Telegram tiket terlambat tidak
        // dobel; aplikasi tetap masuk, eskalasi berikutnya Telegram lagi.
        let ageTelegram = true;
        if (g.tierHours === 4) {
          try {
            ageTelegram = !(
              db.prepare("SELECT 1 FROM telegram_notifications WHERE dedupe_key LIKE ? LIMIT 1")
                .get(`tech-notify:ticket:${first.id}:overdue:%`) ||
              db.prepare("SELECT 1 FROM tech_wa_notifications WHERE dedupe_key LIKE ? LIMIT 1")
                .get(`ticket:${first.id}:overdue:%`));
          } catch (_) {}
        }
        push({
          dedupeKey: ticketAge.dedupeBase(g), type: 'ticket_age_reminder', immediate: true,
          telegramDedupeKey: 'tech-notify:' + ticketAge.dedupeBase(g),
          telegram: ageTelegram,
          severity: ticketAge.severityFor(g),
          title: `⏰ Tiket #${first.id} belum selesai ${ageLabel}`,
          body: `${first.customer_name || 'Pelanggan'}${first.customer_area ? ` (${first.customer_area})` : ''}: ${first.subject || ''} — status ${first.status}, prioritas ${first.priority || 'normal'}, teknisi ${first.technician_name || 'belum diambil'}. Dibuat ${first.created_at}.`.trim(),
          speech: unassigned
            ? `Pengingat. Tiket pelanggan ${first.customer_name || 'tanpa nama'} belum selesai sesudah ${ageLabel} dan belum diambil teknisi. Mohon segera ditugaskan.`
            : `Pengingat. Tiket pelanggan ${first.customer_name || 'tanpa nama'} belum selesai sesudah ${ageLabel}. Teknisi ${first.technician_name || ''}, mohon ditindaklanjuti.`,
          payload: { ticketId: first.id, ageMinutes: g.ageMinutes, tierHours: g.tierHours }
        });
      }
    }
  } catch (e) { logger.warn('[AdminNotify] pengingat tiket >4 jam: ' + e.message); }

  // ── Offline massal + router mati/pulih (monitoring) ──
  // Pagination tuntas (audit 14): pindai SEMUA id sesudah watermark
  // per batch; watermark hanya maju ke id terakhir yang benar-benar
  // terpindai, bukan melompat ke MAX(id) melewati baris terfilter
  // ke-101 dst yang belum diproses.
  try {
    let wm = watermark('wm_monitor', maxIdOf('tech_monitor_events'), now);
    if (wm !== null) {
      const MONITOR_TYPES = new Set(['mass_offline', 'mass_online', 'router_down',
        'router_up', 'pon_full', 'emergency_mass', 'user_offline', 'user_online']);
      const TITLE_FALLBACK = {
        mass_offline: '🚨 Gangguan massal terdeteksi',
        mass_online: '🟢 Pelanggan pulih online kembali',
        router_down: '🚨 MikroTik mati/tidak terjangkau',
        router_up: '🟢 MikroTik pulih kembali',
        pon_full: '⚠️ PON penuh/hampir penuh',
        emergency_mass: '🚨 Darurat gangguan massal'
      };
      while (true) {
        const rows = db.prepare(
          'SELECT * FROM tech_monitor_events WHERE id > ? ORDER BY id ASC LIMIT 100').all(wm);
        if (!rows.length) break;
        for (const r of rows) {
          const mType45 = monitorType45(r.type); // Audit45 #2
          if (MONITOR_TYPES.has(mType45)) {
            const title = String(r.title || '').trim() || TITLE_FALLBACK[mType45] || 'Pemberitahuan monitoring';
            const body = String(r.body || '').trim() || title;
            let payload = {};
            try { payload = JSON.parse(r.payload_json || '{}') || {}; } catch (_) {}
            push({
              // user_offline/online: dedupe sama jalur langsung
              // monitor-user:* (pemulihan crash, bukan dobel).
              dedupeKey: (mType45 === 'user_offline' || mType45 === 'user_online')
                ? 'monitor-user:' + r.dedupe_key : `monitor:${r.id}`,
              type: mType45,
              telegramDedupeKey: mType45 === 'emergency_mass'
                ? `tech-notify:emergency:${payload.groupId || r.id}`
                : (mType45 === 'user_offline' || mType45 === 'user_online')
                  ? 'tech-monitor:' + r.dedupe_key : undefined,
              severity: ({ kritis: 'critical', darurat: 'critical',
                peringatan: 'warning', info: 'info' })[
                normToken44(r.severity)] || r.severity || 'warning', // Audit46 #2
              title, body,
              payload: { ...payload, monitorEventId: r.id, monitorType: mType45, monitorDedupeKey: r.dedupe_key },
              speech: mType45 === 'emergency_mass' ? `Darurat gangguan massal dilaporkan teknisi. ${title.replace(/[^A-Za-z0-9 ]/g, '')}. Mohon segera ditindaklanjuti.`
                 : mType45 === 'mass_offline' ? 'Gangguan massal terdeteksi. Banyak pelanggan offline bersamaan.'
                 : mType45 === 'router_down' ? `MikroTik mati atau tidak terjangkau. ${title.replace(/[^A-Za-z0-9 ]/g, '')}`
                 : mType45 === 'mass_online' ? 'Pelanggan yang sempat offline pulih online kembali.'
                 : mType45 === 'router_up' ? 'MikroTik pulih kembali terhubung.'
                : title.replace(/[^A-Za-z0-9 ]/g, '')
            });
          }
          wm = r.id;
          setState('wm_monitor', String(wm), now);
        }
        if (rows.length < 100) break;
      }
    }
  } catch (e) { logger.warn('[AdminNotify] monitor: ' + e.message); }

  // ── Setoran/pembayaran kolektor (notifikasi peran kolektor) ──
  // Belum ada pembuat event collector_deposit: scanner ini yang
  // membuatnya dari collector_payment_requests. Payload collectorId
  // membuat matriks hanya menampilkan ke kolektor pemiliknya
  // (Admin/Kasir tetap melihat setoran untuk persetujuan).
  // Baseline watermark + daftar keputusan lama: riwayat tidak
  // dibunyikan; keputusan pending->approved/rejected sesudah
  // baseline = satu event per keputusan (dedupe per id+status).
  try {
    // Audit41 #12: decided_at ''/spasi (legacy) memakai
    // created_at sebagai cadangan waktu keputusan, sama
    // payroll. Dulu '' >= datetime selalu salah sehingga
    // keputusan tidak pernah ternotifikasi.
    const decidedExpr = `COALESCE(NULLIF(TRIM(r.decided_at), ''),
      NULLIF(TRIM(r.created_at), ''))`;
    const canonCollector46 = (v) => ({ disetujui: 'approved',
      ditolak: 'rejected', menunggu: 'pending',
      menunggu_persetujuan: 'pending' })[normToken44(v)] ||
      normToken44(v); // Audit46 #2
    const decidedKey = (r) => `${r.id}:${canonCollector46(r.status)}`;
    const decidedRows = () => db.prepare(
      `SELECT r.*, c.name AS customer_name, col.name AS collector_name,
              ${decidedExpr} AS decided_effective_at
       FROM collector_payment_requests r
       LEFT JOIN customers c ON c.id = r.customer_id
       LEFT JOIN collectors col ON col.id = r.collector_id
       WHERE ${normSql44('r.status')} IN ('approved','rejected','disetujui','ditolak') -- Audit46 #2
         AND ${decidedExpr} IS NOT NULL
         AND datetime(${decidedExpr}) IS NOT NULL
         AND datetime(${decidedExpr}) >= datetime('now','localtime','-2 day')
       ORDER BY datetime(${decidedExpr}) DESC, r.id DESC LIMIT 500`).all();
    if (getState('wm_collector_decided_baseline', '') === '') {
      setState('wm_collector_decided_baseline',
        'set:' + decidedRows().map(decidedKey).join(','), now);
    }
    const decidedBaseline = new Set(
      getState('wm_collector_decided_baseline', '').replace(/^set:/, '')
        .split(',').filter(Boolean));
    const emitCollector = (r, statusRaw) => {
      const status = canonCollector46(statusRaw); // Audit46 #2
      const label = status === 'approved' ? 'disetujui'
        : status === 'rejected' ? 'ditolak' : 'menunggu persetujuan';
      push({
        dedupeKey: `collector_deposit:${r.id}:${status}`,
        type: 'collector_deposit', severity: 'info',
        title: `Setoran kolektor ${label}`,
        body: `${r.collector_name || 'Kolektor'} menyetor pembayaran ` +
          `${r.customer_name || 'pelanggan'} ${rupiah(r.amount)} (${label}).`,
        speech: `Setoran kolektor ${label}. Pelanggan ` +
          `${r.customer_name || ''} sebesar ${rupiah(r.amount)}.`,
        payload: {
          collectorId: Number(r.collector_id) || null,
          invoiceId: Number(r.invoice_id) || null,
          customerId: Number(r.customer_id) || null,
          amount: Number(r.amount) || 0, status
        }
      });
    };
    const wmCol = watermark('wm_collector_requests',
      maxIdOf('collector_payment_requests'), now);
    if (wmCol !== null) {
      const rows = db.prepare(
        `SELECT r.*, c.name AS customer_name, col.name AS collector_name
         FROM collector_payment_requests r
         LEFT JOIN customers c ON c.id = r.customer_id
         LEFT JOIN collectors col ON col.id = r.collector_id
         WHERE r.id > ? ORDER BY r.id ASC LIMIT 100`).all(wmCol);
      for (const r of rows) {
        emitCollector(r, String(r.status || 'pending'));
        setState('wm_collector_requests', String(r.id), now);
      }
    }
    const decided = decidedRows();
    for (const r of [...decided].reverse()) {
      if (decidedBaseline.has(decidedKey(r))) continue;
      emitCollector(r, String(r.status));
    }
    const mergedDecided = [];
    const seenDecided = new Set();
    for (const k of [...decided.map(decidedKey), ...decidedBaseline]) {
      if (!seenDecided.has(k)) { seenDecided.add(k); mergedDecided.push(k); }
      if (mergedDecided.length >= 1000) break;
    }
    setState('wm_collector_decided_baseline', 'set:' + mergedDecided.join(','), now);
  } catch (e) { logger.warn('[AdminNotify] kolektor: ' + e.message); }

  // ── Absen teknisi/kasir/kolektor masuk/pulang (cadangan scanner;
  // produsen langsung di route memakai dedupe yang sama) ──
  try {
    const attMax44 = maxIdOf('attendance');
    const wm = watermark('wm_attendance', attMax44, now);
    if (wm !== null) {
      const rows = db.prepare(
        `SELECT * FROM attendance WHERE id > ? AND ${normSql44('employee_type')} IN ${EMPLOYEE_TYPES44} ORDER BY id ASC LIMIT 100`).all(wm);
      // Audit44 #2: ekor baris non-absen sesudah baris cocok
      // terakhir tidak dipindai ulang selamanya; watermark
      // maju ke max SEBELUM query (baris baru sesudahnya
      // tidak ikut terlewat).
      if (!rows.length && attMax44 !== null) {
        setState('wm_attendance', String(attMax44), now);
      }
      for (const r of rows) {
        if (notifyAttendance(r, 'in', now)) {
          created.push('attendance_in');
          try {
            require('./techWaNotifyService').notifyAttendance({
              attendanceId: r.id, type: 'checkin', techName: r.employee_name,
              employeeType: r.employee_type, employeeName: r.employee_name,
              time: r.check_in_time, lat: r.check_in_lat, lng: r.check_in_lng,
              offline: parseBooleanSetting(r.check_in_offline, false), // Audit44 #2
              note: r.check_in_note, photoPath: r.check_in_photo });
          } catch (_) {}
        }
        setState('wm_attendance', String(r.id), now);
      }
    }
    // TERBARU dulu (DESC): LIMIT tertua membuat absen pulang
    // terbaru tidak pernah terpindai begitu >100 checkout dalam
    // 2 hari. Baseline MAJU tiap scan (gabung kunci yang sudah
    // diproses, pangkas 500 terbaru) agar tidak membengkak dan
    // tidak memproses ulang awalan yang sama selamanya; dedupe
    // notifyAttendance tetap pengaman kedua.
    const outs = db.prepare(
      `SELECT * FROM attendance
        WHERE ${normSql44('employee_type')} IN ${EMPLOYEE_TYPES44}
          AND ${normSql44('status')} IN ('checked_out','check_out','checkout','pulang','sudah_pulang','absen_pulang','keluar') -- Audit46 #2
          AND NULLIF(TRIM(check_out_time), '') IS NOT NULL
          AND datetime(check_out_time) >= datetime('now', '-2 day')
       ORDER BY check_out_time DESC, id DESC LIMIT 100`).all();
    if (getState('wm_attendance_out_baseline', '') === '') {
      setState('wm_attendance_out_baseline', 'set:' + outs.map(r => `${r.id}:${r.check_out_time}`).join(','), now);
    } else {
      const baseline = new Set(getState('wm_attendance_out_baseline', '').replace(/^set:/, '').split(',').filter(Boolean));
      // Proses kronologis (tertua dari halaman terbaru dulu).
      for (const r of [...outs].reverse()) {
        if (baseline.has(`${r.id}:${r.check_out_time}`)) continue;
        if (notifyAttendance(r, 'out', now)) {
          created.push('attendance_out');
          try {
            require('./techWaNotifyService').notifyAttendance({
              attendanceId: r.id, type: 'checkout', techName: r.employee_name,
              employeeType: r.employee_type, employeeName: r.employee_name,
              time: r.check_out_time, lat: r.check_out_lat, lng: r.check_out_lng,
              offline: parseBooleanSetting(r.check_out_offline, false), // Audit44 #2
              note: r.check_out_note, photoPath: r.check_out_photo,
              durationMinutes: r.work_duration_minutes });
          } catch (_) {}
        }
      }
      // Baseline maju: kunci halaman terbaru di depan, kunci lama
      // yang masih dalam jendela dipertahankan, total maks 500.
      const merged = [];
      const seenKeys = new Set();
      for (const k of [...outs.map(r => `${r.id}:${r.check_out_time}`), ...baseline]) {
        if (!seenKeys.has(k)) { seenKeys.add(k); merged.push(k); }
        if (merged.length >= 500) break;
      }
      setState('wm_attendance_out_baseline', 'set:' + merged.join(','), now);
    }
  } catch (e) { logger.warn('[AdminNotify] absen: ' + e.message); }

  // ── Laporan harian teknisi ──
  try {
    const wm = watermark('wm_daily_report', maxIdOf('tech_daily_reports'), now);
    if (wm !== null) {
      const rows = db.prepare(`
        SELECT r.id, r.technician_id, r.report_date, r.summary, r.obstacles, r.plan_tomorrow, tech.name AS tech_name
        FROM tech_daily_reports r LEFT JOIN technicians tech ON tech.id = r.technician_id
        WHERE r.id > ? ORDER BY r.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        const dailyHash = require('crypto').createHash('sha256')
          .update(String(r.summary || '') + '|' + String(r.obstacles || '') + '|' + String(r.plan_tomorrow || ''))
          .digest('hex').slice(0, 12);
        const createdDaily = notify({ ts: now,
          dedupeKey: `daily_report:${r.id}`, type: 'daily_report', severity: 'info',
          telegramDedupeKey: `tech-notify:daily-report:${r.technician_id}:${r.report_date}:${dailyHash}`,
          title: `📋 Laporan harian: ${r.tech_name || 'Teknisi'}`,
          body: `${r.report_date}: ${String(r.summary || '').slice(0, 200)}`,
          speech: `Laporan kegiatan harian teknisi ${r.tech_name || ''} sudah masuk.`,
          payload: { technicianId: Number(r.technician_id) || null, reportId: r.id }
        });
        if (createdDaily) {
          created.push('daily_report');
          try {
            require('./techWaNotifyService').notifyDailyReport({
              techId: r.technician_id, techName: r.tech_name,
              report: { id: r.id, report_date: r.report_date, summary: r.summary,
                obstacles: r.obstacles, plan_tomorrow: r.plan_tomorrow },
              stats: null });
          } catch (_) {}
        }
        setState('wm_daily_report', String(r.id), now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] laporan harian: ' + e.message); }

  // ── Pelanggan baru ──
  try {
    const wm = watermark('wm_customers', maxIdOf('customers'), now);
    if (wm !== null) {
      const rows = db.prepare(
        `SELECT c.id, c.name, c.area, c.pppoe_username, c.phone, c.address,
                c.notes, c.status, p.name AS package_name
         FROM customers c LEFT JOIN packages p ON p.id = c.package_id
         WHERE c.id > ? ORDER BY c.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        const createdCustomer = notify({ ts: now,
          dedupeKey: `customer_new:${r.id}`, type: 'customer_new', severity: 'info',
          title: `🆕 Pelanggan baru: ${r.name}`,
          body: `${r.name} (${r.pppoe_username || '-'}) area ${r.area || '-'}.`,
          speech: `Pelanggan baru terdaftar. ${r.name}.`,
          payload: { customerId: r.id }
        });
        if (createdCustomer) {
          created.push('customer_new');
          // WA pendaftaran hanya pendaftar online (penanda notes
          // rute /register), bukan pelanggan buatan admin/impor.
          if (String(r.notes || '').includes('Pendaftar Baru via Online')) {
            try {
              require('./techWaNotifyService').notifyNewRegistration({
                customerId: r.id, name: r.name, phone: r.phone,
                address: r.address, packageName: r.package_name || '' });
            } catch (_) {}
          }
        }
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
    const ISOLATED = new Set(['suspended', 'isolated', 'isolir', 'ditangguhkan',
      'terisolir', 'suspend', 'blocked', 'diblokir']); // Audit46 #2
    const ACTIVE46 = new Set(['active', 'aktif', 'enabled', 'hidup']);
    const tx = db.transaction(() => {
      for (const c of customers) {
        const status = normToken44(c.status || 'active'); // Audit46 #2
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
        if (!baseline && before !== undefined && ISOLATED.has(normToken44(before)) && ACTIVE46.has(status)) {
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
        `SELECT * FROM audit_trail WHERE id > ? AND action LIKE '%BRUTE%'
         ORDER BY id ASC LIMIT 100`).all(wm);
      const all = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM audit_trail').get();
      // Audit brute adalah catatan, bukan sumber notifikasi kedua.
      // Watchdog membuat satu admin_notifications per insiden.
      if (all) setState('wm_audit', String(all.id), now);
    }
  } catch (e) { logger.warn('[AdminNotify] audit: ' + e.message); }

  // ── WA putus/pulih ──
  // Debounce flapping (audit 14): perubahan koneksi wajib terlihat
  // sama pada 2 scan berjarak >=60 detik sebelum diumumkan; kedip
  // sesaat (reconnect/scan QR) tidak menjadi wa_down/wa_up spam.
  try {
    const wa = await getWhatsAppStatus();
    const prev = getState('wa_connection', '');
    if (!wa.enabled) {
      if (prev !== 'disabled') setState('wa_connection', 'disabled', now);
      setState('wa_connection_candidate', '', now);
    } else if (prev === '' || prev === 'disabled') {
      setState('wa_connection', wa.connection, now);
      setState('wa_connection_candidate', '', now);
    } else if (prev === wa.connection) {
      setState('wa_connection_candidate', '', now);
    } else {
      let cand = null;
      try { cand = JSON.parse(getState('wa_connection_candidate', '') || 'null'); } catch (_) {}
      if (!cand || cand.connection !== wa.connection) {
        setState('wa_connection_candidate',
          JSON.stringify({ connection: wa.connection, firstAt: now, scans: 1 }), now);
      } else if (now - Number(cand.firstAt || now) >= 60 * 1000) {
        if (prev === 'open' && wa.connection !== 'open') {
          push({
            dedupeKey: `wa_down:${cand.firstAt}`, type: 'wa_down', severity: 'critical',
            title: '🚨 WhatsApp bot putus',
            body: `Koneksi WhatsApp berubah dari terhubung menjadi ${wa.connection} dan tetap begitu pada scan berulang. Periksa menu WhatsApp / scan QR bila perlu.`,
            speech: 'Perhatian. WhatsApp bot putus dari server.'
          });
        } else if (wa.connection === 'open') {
          push({
            dedupeKey: `wa_up:${cand.firstAt}`, type: 'wa_up', severity: 'info',
            title: '🟢 WhatsApp bot terhubung kembali',
            body: `WhatsApp terhubung${wa.phoneNumber ? ' sebagai ' + wa.phoneNumber : ''}.`,
            speech: 'WhatsApp bot terhubung kembali.'
          });
        }
        setState('wa_connection', wa.connection, now);
        setState('wa_connection_candidate', '', now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] WA: ' + e.message); }

  // ── Backup basi >36 jam: beri tahu juga saat backup otomatis NONAKTIF.
  // Nonaktif bukan alasan diam — justru itu penyebab basi yang harus
  // terlihat. Dedupe harian agar tidak spam.
  try {
    const enabled = parseBooleanSetting(getSetting('auto_backup_enabled', true), true);
    const last = latestBackup();
    const day = wibDate(now); // tanggal WIB, bukan UTC
    if (!last || now - last.mtimeMs > 36 * 60 * 60 * 1000) {
      const ageHours = last ? Math.round(((now - last.mtimeMs) / 3600000) * 10) / 10 : null;
      push({
        dedupeKey: `backup_stale:${day}`, type: 'backup_failed', severity: 'critical',
        title: enabled ? '🚨 Backup terakhir sudah lama / gagal'
          : '🚨 Backup otomatis nonaktif, backup terakhir basi',
        body: last
          ? `Backup terbaru ${last.fileName} berumur ${ageHours} jam${enabled ? '' : ' dan backup otomatis nonaktif'}. Buka menu Backup & Pemulihan untuk mengaktifkan + backup lokal sekarang.`
          : `Belum ada file backup ditemukan${enabled ? '' : ' dan backup otomatis nonaktif'}. Buka menu Backup & Pemulihan.`,
        speech: enabled
          ? 'Peringatan. Backup terakhir sudah lama atau gagal. Segera periksa.'
          : 'Peringatan. Backup otomatis nonaktif dan backup terakhir sudah basi. Segera aktifkan.'
      });
    }
  } catch (e) { logger.warn('[AdminNotify] backup: ' + e.message); }

  // ── Laporan stok teknisi baru (menunggu verifikasi admin) ──
  try {
    const wm = watermark('wm_tech_stock_reports', maxIdOf('tech_stock_reports'), now);
    if (wm !== null) {
      const rows = db.prepare(`
        SELECT r.id, r.usage_status, r.note, r.ticket_id, r.status,
               tech.name AS tech_name,
               (SELECT COUNT(*) FROM tech_stock_report_items ri WHERE ri.report_id = r.id) AS item_count,
               (SELECT COALESCE(SUM(ri.quantity), 0) FROM tech_stock_report_items ri WHERE ri.report_id = r.id) AS total_qty
        FROM tech_stock_reports r
        LEFT JOIN technicians tech ON tech.id = r.technician_id
        WHERE r.id > ? ORDER BY r.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        const used = !['none', 'no_material', 'tidak_pakai', 'tidak_memakai',
          'tidak_memakai_bahan', 'tanpa_bahan', 'tidak_ada_bahan',
          'no_goods', 'kosong'].includes(normToken44(r.usage_status || 'used')); // Audit46 #2
        const title = `🧰 Laporan stok teknisi #${r.id} menunggu verifikasi`;
        const body = used
          ? `${r.tech_name || 'Teknisi'} melaporkan pemakaian ${r.item_count} macam barang (total ${r.total_qty})${r.ticket_id ? ' untuk tiket #' + r.ticket_id : ''}. Stok sudah berkurang; verifikasi foto & jumlah di Inventaris. ${r.note || ''}`.trim()
          : `${r.tech_name || 'Teknisi'} menyatakan tidak memakai bahan${r.ticket_id ? ' untuk tiket #' + r.ticket_id : ''}. Verifikasi di Inventaris.`;
        const createdReport = notify({ ts: now,
          dedupeKey: `stock_report_new:${r.id}`, type: 'stock_report_new', severity: 'warning',
          title, body,
          speech: used
            ? `Laporan stok teknisi baru dari ${r.tech_name || 'teknisi'}. Mohon diverifikasi.`
            : `Teknisi ${r.tech_name || ''} menyatakan tidak memakai bahan.`,
          payload: { stockReportId: r.id, ticketId: r.ticket_id || null }
        });
        if (createdReport) {
          created.push('stock_report_new');
          // WA admin 1x per laporan menunggu verifikasi (Imam 23 Des).
          if (['pending', 'menunggu', 'menunggu_verifikasi', 'waiting'].includes(
              normToken44(r.status || 'pending'))) { // Audit46 #2
            waAdmin(`stock-report:${r.id}`, 'stock_report_new', title, body);
          }
        }
        setState('wm_tech_stock_reports', String(r.id), now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] laporan stok: ' + e.message); }

  // ── Serah terima stok bawaan teknisi (ambil dari gudang / kembalikan) ──
  try {
    const holdMax44 = maxIdOf('inventory_logs');
    const wm = watermark('wm_tech_stock_holdings', holdMax44, now);
    if (wm !== null) {
      const rows = db.prepare(`
        SELECT l.id, l.type, l.quantity, l.remaining_stock, l.actor, l.note,
               i.name AS item_name, i.unit AS unit, tech.name AS tech_name
        FROM inventory_logs l
        LEFT JOIN inventory_items i ON i.id = l.item_id
        LEFT JOIN technicians tech ON tech.id = l.technician_id
        WHERE l.id > ? AND ${normSql44('l.type')} IN ('tech_issue', 'tech_return',
          'issue_to_tech', 'return_from_tech', 'serah_terima',
          'pengembalian_teknisi', 'ambil_stok', 'kembali_stok') -- Audit46 #2
        ORDER BY l.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        const taken = ['tech_issue', 'issue_to_tech', 'serah_terima',
          'ambil_stok'].includes(normToken44(r.type)); // Audit46 #2
        const qty = Math.abs(Number(r.quantity || 0));
        push({
          dedupeKey: `stock_holding:${r.id}`, type: 'stock_holding', severity: 'info',
          title: taken ? '🎒 Stok dibawa teknisi' : '📦 Stok kembali ke gudang',
          body: taken
            ? `${r.tech_name || 'Teknisi'} membawa ${qty} ${r.unit || 'pcs'} ${r.item_name || 'barang'} dari gudang (sisa gudang ${r.remaining_stock}). Lihat tab Stok per Teknisi di Inventaris.`
            : `${r.tech_name || 'Teknisi'} mengembalikan ${qty} ${r.unit || 'pcs'} ${r.item_name || 'barang'} ke gudang (gudang sekarang ${r.remaining_stock}).`,
          speech: taken
            ? `${r.tech_name || 'Teknisi'} membawa stok ${r.item_name || ''}.`
            : `${r.tech_name || 'Teknisi'} mengembalikan stok ${r.item_name || ''} ke gudang.`,
          payload: { inventoryLogId: r.id }
        });
        setState('wm_tech_stock_holdings', String(r.id), now);
      }
      // Watermark maju walau tidak ada baris serah terima, agar log lama
      // tidak dipindai ulang terus.
      // Audit44 #2: maju ke max SEBELUM query saja; max
      // segar sesudah query bisa melompati log serah yang
      // baru masuk di antara query dan pembacaan max.
      if (!rows.length && holdMax44 !== null) setState('wm_tech_stock_holdings', String(holdMax44), now);
    }
  } catch (e) { logger.warn('[AdminNotify] stok bawaan teknisi: ' + e.message); }

  // ── Stok kritis: transisi melewati ambang minimum ──
  // Baseline pertama tidak membanjiri per barang; sesudah itu WA admin
  // + Telegram + aplikasi sekali saat masuk kritis, sekali lagi saat
  // habis (0), lalu ringkasan harian bila masih kritis. Kabar pulih
  // Telegram + aplikasi saja. Pemakaian berikutnya yang masih kritis
  // tidak spam.
  try {
    const rows = db.prepare(`
      SELECT i.id, i.name, i.unit, COALESCE(i.min_stock, 5) AS min_stock,
             COALESCE(SUM(CASE WHEN TRIM(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_'),'.','_'),'_') IN ('available','tersedia','ready','in_stock','ada') THEN s.quantity ELSE 0 END), 0) AS available -- Audit46 #2
      FROM inventory_items i
      LEFT JOIN inventory_stock s ON s.item_id = i.id
      GROUP BY i.id`).all();
    const prevRows = db.prepare('SELECT * FROM admin_notify_stock_state').all();
    const prev = new Map(prevRows.map(r => [r.item_id, r]));
    const baseline = getState('stock_critical_baseline', '') === '';
    const upsert = db.prepare(`INSERT INTO admin_notify_stock_state
      (item_id, available, min_stock, is_critical, updated_ts) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET available=excluded.available,
        min_stock=excluded.min_stock, is_critical=excluded.is_critical,
        updated_ts=excluded.updated_ts`);
    const waStockEvents = [];
    const criticalItems = [];
    const tx = db.transaction(() => {
      for (const r of rows) {
        const available = Number(r.available) || 0;
        const minStock = Number(r.min_stock) || 0;
        const critical = available <= minStock;
        const before = prev.get(r.id);
        const unit = r.unit || 'pcs';
        if (critical) criticalItems.push({ name: r.name, available, minStock, unit });
        if (!baseline && critical && (!before || !before.is_critical)) {
          push({
            dedupeKey: `stock_critical:${r.id}:${available}:${now}`, type: 'stock_critical',
            severity: available <= 0 ? 'critical' : 'warning',
            title: available <= 0 ? `🚨 Stok habis: ${r.name}` : `⚠️ Stok kritis: ${r.name}`,
            body: `Sisa ${available} ${unit}, ambang minimum ${minStock} ${unit}. Segera pesan/isi ulang sebelum teknisi kehabisan di lapangan.`,
            speech: available <= 0
              ? `Perhatian. Stok ${r.name} habis. Segera isi ulang.`
              : `Stok ${r.name} kritis, sisa ${available} ${unit}.`,
            payload: { itemId: r.id, available, minStock }
          });
          waStockEvents.push({ dedupeBase: `stock-critical:${r.id}:${now}`,
            title: available <= 0 ? `🚨 Stok habis: ${r.name}` : `⚠️ Stok kritis: ${r.name}`,
            body: `Sisa ${available} ${unit}, ambang minimum ${minStock} ${unit}. Segera pesan/isi ulang sebelum teknisi kehabisan di lapangan.` });
        } else if (!baseline && critical && before && before.is_critical &&
                   available <= 0 && Number(before.available) > 0) {
          push({
            dedupeKey: `stock_critical:${r.id}:0:${now}`, type: 'stock_critical',
            severity: 'critical',
            title: `🚨 Stok habis: ${r.name}`,
            body: `Sisa 0 ${unit} (ambang minimum ${minStock} ${unit}). Teknisi tidak bisa memakai barang ini sampai diisi ulang.`,
            speech: `Perhatian. Stok ${r.name} habis. Segera isi ulang.`,
            payload: { itemId: r.id, available: 0, minStock }
          });
          waStockEvents.push({ dedupeBase: `stock-critical:${r.id}:0:${now}`,
            title: `🚨 Stok habis: ${r.name}`,
            body: `Sisa 0 ${unit} (ambang minimum ${minStock} ${unit}). Teknisi tidak bisa memakai barang ini sampai diisi ulang.` });
        } else if (!baseline && !critical && before && before.is_critical) {
          push({
            dedupeKey: `stock_recovered:${r.id}:${available}:${now}`, type: 'stock_recovered',
            severity: 'info',
            title: `🟢 Stok pulih: ${r.name}`,
            body: `Sisa ${available} ${unit}, sudah di atas ambang minimum ${minStock} ${unit}.`,
            speech: `Stok ${r.name} pulih, sisa ${available} ${unit}.`,
            payload: { itemId: r.id, available, minStock }
          });
        }
        upsert.run(r.id, available, minStock, critical ? 1 : 0, now);
      }
      if (baseline) setState('stock_critical_baseline', 'set', now);
    });
    tx();
    for (const ev of waStockEvents) waAdmin(ev.dedupeBase, 'stock_critical', ev.title, ev.body);
    // Ringkasan harian stok kritis: 1x/hari selama masih ada yang
    // kritis (termasuk stok lama saat baseline), WA + Telegram + aplikasi.
    if (criticalItems.length) {
      const day = wibDate(now);
      const list = criticalItems.slice(0, 20)
        .map(i => `• ${i.name}: sisa ${i.available} ${i.unit} (minimum ${i.minStock} ${i.unit})`).join('\n');
      const more = criticalItems.length > 20 ? `\n• …dan ${criticalItems.length - 20} barang lain` : '';
      const title = `⚠️ Ringkasan stok kritis ${day}`;
      const body = `${criticalItems.length} barang stok kritis/habis:\n${list}${more}\nPeriksa Inventaris dan isi ulang.`;
      const createdSummary = notify({ ts: now,
        dedupeKey: `stock_critical_summary:${day}`, type: 'stock_critical_summary',
        severity: 'warning', title, body,
        speech: `Ringkasan stok kritis. ${criticalItems.length} barang perlu diisi ulang.`,
        payload: { date: day, count: criticalItems.length } });
      if (createdSummary) {
        created.push('stock_critical_summary');
        waAdmin(`stock-critical-summary:${day}`, 'stock_critical_summary', title, body);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] stok kritis: ' + e.message); }

  // ── E-wallet belum cocok menumpuk: ringkasan jumlah saja ──
  // Hanya membaca jumlah webhook_payment_notifs belum cocok;
  // ingest/matching/pembayaran tidak disentuh.
  try {
    const row = db.prepare(
      `SELECT COUNT(*) AS c FROM webhook_payment_notifs WHERE ${ewalletLog.STATUS_SQL.belum_cocok}`).get();
    const count = Number(row?.c) || 0;
    const day = wibDate(now);
    let last = null;
    try { last = JSON.parse(getState('ewallet_unmatched_last', '') || 'null'); } catch (_) {}
    const decision = ewalletSummaryDecision({ count, date: day, last });
    if (decision.notify) {
      const title = '⚠️ E-wallet belum cocok menumpuk';
      const body = `${count} notifikasi pembayaran e-wallet belum cocok (bisa transfer pribadi/ambigu). Periksa Log E-Wallet untuk mencocokkan manual.`;
      const createdEwallet = notify({ ts: now,
        dedupeKey: `ewallet_unmatched_summary:${day}:${count}`,
        type: 'ewallet_unmatched_summary', severity: 'warning',
        title, body,
        speech: `E-wallet belum cocok menumpuk ${count} notifikasi. Mohon diperiksa.`,
        payload: { date: day, count } });
      if (createdEwallet) {
        created.push('ewallet_unmatched_summary');
        waAdmin(`ewallet-unmatched:${day}:${count}`, 'ewallet_unmatched_summary', title, body);
      }
      setState('ewallet_unmatched_last', JSON.stringify({ date: day, count }), now);
    }
  } catch (e) { logger.warn('[AdminNotify] e-wallet belum cocok: ' + e.message); }

  // ── Teknisi keluar area tugas (geofence GPS) ──
  // Radius 500 m dari titik tugas yang sudah tiba/mulai kerja, konfirmasi
  // keluar 3 menit, pengingat 30 menit, kabar kembali sekali. Perjalanan
  // menuju tugas dan GPS basi/akurat rendah tidak diperingatkan.
  // Bukan pembayaran: kasir tidak menerima tipe ini (filter peran API).
  try {
    techGeofence.evaluateAll(now, (ev) => {
      const before = created.length;
      push(ev);
      return created.length > before;
    });
  } catch (e) { logger.warn('[AdminNotify] geofence teknisi: ' + e.message); }

  // ── Baterai HP teknisi rendah/kritis/pulih ──
  // <=20% peringatan sekali, <=10% kritis (pengingat maks tiap 60 menit),
  // pulih saat mengisi daya / >=30%. Hanya teknisi absen masuk dengan GPS
  // segar; bukan pembayaran, jadi kasir tidak menerima tipe ini.
  try {
    techBattery.evaluateAll(now, (ev) => {
      const before = created.length;
      push(ev);
      return created.length > before;
    });
  } catch (e) { logger.warn('[AdminNotify] baterai teknisi: ' + e.message); }

  // ── GPS teknisi WAJIB menyala selama absen masuk ──
  // >5 menit tanpa titik segar peringatan sekali, >15 menit kritis
  // (pengingat maks tiap 30 menit), titik segar kembali kabar pulih
  // sekali. Belum absen/sudah pulang diam. Bukan pembayaran: kasir
  // tidak menerima tipe ini.
  try {
    techGpsAlert.evaluateAll(now, (ev) => {
      const before = created.length;
      push(ev);
      return created.length > before;
    });
  } catch (e) { logger.warn('[AdminNotify] GPS teknisi mati: ' + e.message); }

  // ── GPS palsu teknisi ──
  // Episode baru diperingatkan langsung dari endpoint titik; scanner
  // hanya mengingatkan maks tiap 30 menit selama titik mencurigakan
  // masih segar. Bukan pembayaran: kasir tidak menerima tipe ini.
  try {
    techGpsIntegrity.evaluateAll(now, (ev) => {
      const before = created.length;
      push(ev);
      return created.length > before;
    });
  } catch (e) { logger.warn('[AdminNotify] GPS palsu teknisi: ' + e.message); }

  return created;
  } finally { scanRunning = false; }
}

async function getWhatsAppStatus() {
  const enabled = require('../utils/backupSchedule')
    .parseBooleanSetting(getSetting('whatsapp_enabled', false), false);
  const gateway = String(getSetting('wa_gateway_type', 'baileys') || 'baileys').toLowerCase();
  if (gateway === 'fonnte') {
    const ok = Boolean(String(getSetting('fonnte_token', '') || '').trim());
    return { enabled, connection: ok ? 'open' : 'close', phoneNumber: null, connected: ok };
  }
  if (gateway === 'meta') {
    const ok = Boolean(String(getSetting('meta_wa_phone_number_id', '') || '').trim() &&
      String(getSetting('meta_wa_access_token', '') || '').trim());
    return { enabled, connection: ok ? 'open' : 'close', phoneNumber: null, connected: ok };
  }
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
  const isRealBackup = (lower) =>
    /^(billing_db_|billing_backup_|uploaded_db_).+\.(db|sqlite)$/.test(lower) ||
    /^gobesnet-backup-.+\.tar\.gz$/.test(lower);
  for (const file of fs.readdirSync(dir)) {
    if (file.startsWith('.')) continue;
    const lower = file.toLowerCase();
    if (!isRealBackup(lower)) continue;
    try {
      const st = fs.statSync(path.join(dir, file));
      if (!st.isFile() || st.size <= 0) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = { fileName: file, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      }
    } catch (_) {}
  }
  return best;
}

function mapRow(r, role = 'admin', actorId = null, now = Date.now()) {
  const base = {
    id: r.id, type: r.type, title: r.title, body: r.body, speech: r.speech,
    severity: r.severity, dedupeKey: r.dedupe_key,
    payload: (() => { try { return JSON.parse(r.payload_json || '{}'); } catch (_) { return {}; } })(),
    createdTs: r.created_ts
  };
  // Matriks per role: kategori, deep link ketuk popup, popup
  // kritis/bunyi/jam tenang/dedupe, nominal teknisi dibersihkan.
  const presented = matrix.presentForRole(strictRole(role) || 'customer', base, actorId, now);
  // Audit putaran 12: event non-kritis yang LAHIR di jam tenang
  // ditahan cursor sampai pagi, lalu tiba sebagai event "baru".
  // Tanpa tanda ini APK membunyikan semuanya satu-satu jam 06.00.
  // Tandai deferredQuiet + waktu asli + kapan boleh tampil, dan
  // matikan bunyi per-event; APK menampilkan popup senyap + satu
  // ringkasan pagi. Admin badge-saja tidak ikut ditunda.
  const roleNorm = strictRole(role) || 'customer';
  const createdTs = Number(base.createdTs) || 0;
  const deferredQuiet = roleNorm !== 'admin' && createdTs > 0 &&
    !/^hourly_report/.test(String(base.type || '').toLowerCase()) &&
    matrix.isQuietHours(createdTs) &&
    !matrix.isQuietExemptType(base.type) &&
    !matrix.isCriticalPopup(roleNorm, base.type, base.severity);
  presented.deferredQuiet = deferredQuiet;
  presented.originalCreatedTs = createdTs || null;
  if (deferredQuiet) {
    presented.heldUntil = matrix.quietHoldUntil(createdTs);
    if (presented.popup) {
      presented.popup.deferredQuiet = true;
      presented.popup.originalCreatedTs = createdTs;
      presented.popup.heldUntil = presented.heldUntil;
      if (!matrix.isQuietHours(now)) presented.popup.sound = false;
    }
  }
  return presented;
}
function visibleRow(r, role, actorId) {
  let payload = {};
  try { payload = JSON.parse(r.payload_json || '{}'); } catch (_) {}
  return matrix.roleCanSee(role, r.type, payload, actorId);
}
/**
 * Halaman notifikasi sesudah afterId, disaring matriks role di
 * server (Admin semua; Teknisi tugas/tiket/absen/darurat/
 * gangguan tanpa nominal; Kasir pembayaran/tagihan/setoran/
 * top-up tanpa gangguan; Seller hanya miliknya). Baris yang
 * tidak terlihat role ini dilewati tetapi cursor tetap maju
 * agar polling tidak macet di baris yang memang bukan haknya.
 */
function listNotificationsPage(afterId = 0, limit = 100, role = 'admin', actorId = null, now = Date.now()) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  const r = strictRole(role);
  if (!r) return { data: [], cursor: Number(afterId) || 0, latestNotificationId: latestNotificationId(), badge: 0 };
  let cursor = Number.isSafeInteger(Number(afterId)) && Number(afterId) >= 0 ? Number(afterId) : 0;
  const data = [];
  let scanned = 0;
  let heldCount = 0;
  // Audit 18 #1: cursor pindai (scanCursor) TIDAK lagi ditahan di
  // baris jam-tenang pertama. Dulu 1 held + 51 kritis dengan
  // limit 50 membuat halaman selalu berisi 50 kritis pertama yang
  // sama dan kritis ke-51 tidak pernah sampai (cursor mundur ke
  // held-1 tiap poll). Sekarang baris held IKUT dikirim sebagai
  // held/history-only (deferredQuiet + heldUntil dari mapRow):
  // APK mengantrekannya persisten (queueHeld) dan hanya sesudah
  // itu cursor APK maju melewatinya; gagal antre = cursor APK
  // tertahan di depannya dan halaman ini terkirim ulang.
  // scanCursor = seberapa jauh server memindai; cursor kirim =
  // id terakhir yang benar-benar masuk halaman (atau scanCursor
  // bila halaman kosong karena semua baris tak terlihat role ini).
  let sendCursor = cursor;
  while (data.length < lim && scanned < 50000) { // pindai berbatas, cursor tetap maju
    const batch = 500;
    const rows = db.prepare(
      `SELECT * FROM admin_notifications
       WHERE id > ? AND created_ts > 0 ORDER BY id ASC LIMIT ?`
    ).all(cursor, batch);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      scanned++;
      if (!visibleRow(row, r, actorId)) continue;
      const presented = mapRow(row, r, actorId, now);
      if (presented.deferredQuiet ||
          (presented.popup && presented.popup.holdUntil)) {
        // Held jam tenang: history-only malam ini, popup pagi
        // dari antrean persisten APK; bukan popup/suara sekarang.
        presented.historyOnly = true;
        heldCount++;
      }
      data.push(presented);
      sendCursor = row.id;
      if (data.length >= lim) break;
    }
    if (rows.length < batch) break;
  }
  // Halaman penuh: cursor kirim berhenti di baris terakhir yang
  // terkirim (baris tak terlihat sesudahnya dipindai poll berikut).
  // Halaman tidak penuh: semua baris terpindai sudah terkirim
  // atau memang bukan hak role ini, cursor boleh ke scanCursor.
  const finalCursor = data.length >= lim ? sendCursor : cursor;
  return { data, cursor: finalCursor, scanCursor: cursor, heldCount,
    latestNotificationId: latestNotificationId(),
    badge: badgeCount(r, actorId) };
}
function listNotifications(afterId = 0, limit = 100, role = 'admin', actorId = null) {
  return listNotificationsPage(afterId, limit, role, actorId).data;
}
/**
 * Baseline HP baru / login pertama teknisi (paket teknisi
 * 2027-01-01): event SEGAR (bawaan 24 jam terakhir) yang terlihat
 * role ini, urut naik, dengan cursor = id terbaru server.
 * Tanpa ini HP baru yang mulai dari afterId=0 menerima event
 * tertua dulu dan tugas segar terkubur di belakang halaman lama;
 * atau baseline langsung ke terbaru dan tugas segar terlewat.
 * Kontrak APK: login pertama/HP baru panggil sekali
 * GET /app/admin/notifications?fresh=1, tampilkan data segar,
 * simpan cursor, lanjut polling afterId=cursor seperti biasa.
 */
const FRESH_WINDOW_MS = 24 * 60 * 60 * 1000;
function listFreshNotificationsPage(limit = 100, role = 'tech',
  actorId = null, now = Date.now(), windowMs = FRESH_WINDOW_MS) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  const r = strictRole(role);
  const latest = latestNotificationId();
  if (!r) return { data: [], cursor: latest, latestNotificationId: latest,
    badge: 0, fresh: true, freshWindowMs: windowMs, heldCount: 0 };
  const sinceTs = now - Math.max(60 * 1000, Number(windowMs) || FRESH_WINDOW_MS);
  const picked = [];
  let cursor = null;
  let scanned = 0;
  let heldCount = 0;
  while (picked.length < lim && scanned < 50000) {
    const rows = cursor === null
      ? db.prepare(`SELECT * FROM admin_notifications
          WHERE created_ts > ? ORDER BY id DESC LIMIT 500`).all(sinceTs)
      : db.prepare(`SELECT * FROM admin_notifications
          WHERE created_ts > ? AND id < ? ORDER BY id DESC LIMIT 500`)
          .all(sinceTs, cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      scanned++;
      if (!visibleRow(row, r, actorId)) continue;
      const presented = mapRow(row, r, actorId, now);
      if (presented.deferredQuiet ||
          (presented.popup && presented.popup.holdUntil)) {
        presented.historyOnly = true;
        heldCount++;
      }
      picked.push(presented);
      if (picked.length >= lim) break;
    }
    if (rows.length < 500) break;
  }
  picked.reverse();
  return { data: picked, cursor: latest, scanCursor: latest,
    latestNotificationId: latest, badge: badgeCount(r, actorId),
    fresh: true, freshWindowMs: windowMs, freshSinceTs: sinceTs,
    heldCount };
}
function listNotificationHistory(limit = 100, role = 'admin', actorId = null, beforeId = 0) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  const r = strictRole(role);
  if (!r) return [];
  const data = [];
  // Audit 19 #6: paginasi riwayat mundur (beforeId) agar
  // baseline kritis APK memindai sampai umur segar habis,
  // bukan berhenti di 200 baris terbaru.
  const before = Number.isSafeInteger(Number(beforeId)) && Number(beforeId) > 0
    ? Number(beforeId) : null;
  let cursor = before;
  let scanned = 0;
  while (data.length < lim && scanned < 50000) { // riwayat berbatas
    const rows = cursor === null
      ? db.prepare(`SELECT * FROM admin_notifications
          WHERE created_ts > 0 ORDER BY id DESC LIMIT 500`).all()
      : db.prepare(`SELECT * FROM admin_notifications
          WHERE created_ts > 0 AND id < ? ORDER BY id DESC LIMIT 500`).all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      scanned++;
      if (visibleRow(row, r, actorId)) {
        // Riwayat tetap menampilkan popup yang ditunda jam tenang.
        data.push(mapRow(row, r, actorId));
        if (data.length >= lim) break;
      }
    }
    if (rows.length < 500) break;
  }
  return data;
}
function lastReadId(role, actorId) {
  ensureTables();
  const r = strictRole(role);
  if (!r) return 0;
  const row = db.prepare(
    'SELECT last_read_id FROM admin_notification_reads WHERE role = ? AND actor_id = ?'
  ).get(r, strictActorId(actorId));
  return row ? Number(row.last_read_id) || 0 : 0;
}
function markNotificationsRead(role, actorId, upToId) {
  ensureTables();
  const r = strictRole(role);
  if (!r) return { lastReadId: 0, badge: 0 };
  // upToId rusak TIDAK menandai semua terbaca.
  const target = matrix.intId(upToId)
    ? Math.min(matrix.intId(upToId), latestNotificationId())
    : lastReadId(r, actorId);
  const next = Math.max(lastReadId(r, actorId), target);
  db.prepare(`INSERT INTO admin_notification_reads (role, actor_id, last_read_id, updated_ts)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(role, actor_id) DO UPDATE SET
      last_read_id = excluded.last_read_id, updated_ts = excluded.updated_ts`)
    .run(r, strictActorId(actorId), next, Date.now());
  return { lastReadId: next, badge: badgeCount(r, actorId) };
}
/** Badge = notifikasi terlihat role ini sesudah terakhir dibaca. */
function badgeCount(role = 'admin', actorId = null, sinceId = null) {
  ensureTables();
  const r = strictRole(role);
  if (!r) return 0;
  const since = sinceId === null || sinceId === undefined
    ? lastReadId(r, actorId) : Number(sinceId) || 0;
  let cursor = since;
  let count = 0;
  let scanned = 0;
  while (scanned < 50000) { // badge berbatas (retensi menjaga tabel ramping)
    const rows = db.prepare(
      `SELECT id, type, payload_json FROM admin_notifications
       WHERE id > ? AND created_ts > 0 ORDER BY id ASC LIMIT 500`).all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      scanned++;
      if (visibleRow(row, r, actorId)) count++;
    }
    if (rows.length < 500) break;
  }
  return count;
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
  try { require('../utils/telegramGuard').start(); } catch (_) {}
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

/**
 * Kesehatan notifikasi HP teknisi (Imam 31 Des): APK teknisi
 * melaporkan izin notifikasi, bunyi channel, dan pengecualian
 * baterai lewat polling notifikasi. Masalah baru (transisi
 * sehat -> bermasalah) dikabari ke admin sekali per episode
 * (aplikasi + Telegram); pulih dicatat tanpa spam. Force stop
 * tidak bisa dilaporkan APK (aplikasi mati), tetapi ketahuan
 * dari laporan ini berhenti + terakhir terlihat GPS.
 */
function recordTechNotifHealth(technicianId, health = {}, now = Date.now()) {
  const techId = Number(technicianId);
  if (!Number.isSafeInteger(techId) || techId <= 0) return { recorded: false };
  const flag = (v) => v === true || v === 1 || v === '1' ||
    String(v || '').trim().toLowerCase() === 'true';
  const problems = [];
  if (health.notifPerm !== undefined && !flag(health.notifPerm)) {
    problems.push('izin notifikasi dimatikan');
  }
  if (health.notifChannel !== undefined && !flag(health.notifChannel)) {
    problems.push('bunyi notifikasi diturunkan di Pengaturan HP');
  }
  if (health.batteryExempt !== undefined && !flag(health.batteryExempt)) {
    problems.push('baterai dibatasi (aplikasi bisa dibunuh HP)');
  }
  if (health.notifMediaVolume !== undefined && !flag(health.notifMediaVolume)) {
    problems.push('volume media nol');
  }
  if (health.notifAlarmVolume !== undefined && !flag(health.notifAlarmVolume)) {
    problems.push('volume alarm nol');
  }
  if (health.notifDndBlocking !== undefined && flag(health.notifDndBlocking)) {
    problems.push('mode Jangan Ganggu menghalangi bunyi');
  }
  if (health.notifCriticalChannel !== undefined && !flag(health.notifCriticalChannel)) {
    problems.push('channel notifikasi kritis diturunkan');
  }
  const key = `tech_notif_health:${techId}`;
  const prev = getState(key, '');
  const current = problems.join('; ');
  setState(key, current || 'sehat', now);
  setState(`${key}:seen`, String(now), now);
  // Polling hidup lagi: episode lama-tidak-polling selesai
  // diam-diam (tanpa kabar pulih spam); berhenti lagi sesudah
  // ini adalah episode baru.
  setState(`tech_notif_stale:${techId}`, '', now);
  if (!problems.length) {
    return { recorded: true, problems, recovered: Boolean(prev && prev !== 'sehat') };
  }
  if (prev === current) return { recorded: true, problems, duplicate: true };
  let techName = 'Teknisi';
  try {
    const row = db.prepare('SELECT name FROM technicians WHERE id = ?').get(techId);
    if (row && row.name) techName = String(row.name);
  } catch (_) {}
  const title = `⚠️ Notifikasi HP teknisi ${techName} bermasalah`;
  const body = `${techName}: ${current}. Notifikasi tugas bisa tidak bunyi. ` +
    'Banner peringatan tampil di aplikasi teknisi sampai diperbaiki.';
  const created = notify({
    dedupeKey: `tech-notif-health:${techId}:${now}`,
    type: 'tech_notif_health', severity: 'warning', immediate: true,
    title, body,
    speech: `Notifikasi HP teknisi ${techName} bermasalah: ${current}.`,
    payload: { technicianId: techId, technicianName: techName }
  });
  return { recorded: true, problems, notified: created };
}

/**
 * Force-stop / lama tidak polling (anomali teknisi 31 Des):
 * APK yang di-force-stop tidak bisa melapor, jadi server yang
 * mengawasi. Teknisi AKTIF yang sedang absen masuk sah hari ini
 * (bukan nonaktif/belum absen/zombie) tetapi polling kesehatan
 * notifikasi berhenti >15 menit di jam kerja 07.00-21.00 WIB
 * dikabari ke admin popup + bunyi SEKALI per episode (basis =
 * polling terakhir / absen masuk, mana yang lebih akhir).
 * Polling hidup lagi menutup episode diam-diam. Jam tenang
 * tidak memicu; teknisi pulang/nonaktif keadaannya dibersihkan.
 */
const TECH_NOTIF_STALE_MS = 15 * 60 * 1000;
function scanTechNotifStale(now = Date.now()) {
  ensureTables();
  if (!matrix.isTechWorkHours(now)) {
    return { scanned: 0, notified: 0, quiet: true };
  }
  const wib = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23'
  }).format(new Date(now)).replace(',', '');
  const todayWib = wib.slice(0, 10);
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT tech.id AS technician_id, tech.name, att.check_in_time
      FROM technicians tech
      JOIN attendance att ON att.id = (
        SELECT a.id FROM attendance a
        WHERE LOWER(TRIM(COALESCE(a.employee_type,''))) IN
                ('technician','teknisi','tech')
          AND a.employee_id = tech.id
          AND LOWER(TRIM(COALESCE(a.status,''))) = 'checked_in'
          AND NULLIF(TRIM(a.check_out_time),'') IS NULL
          AND date(a.check_in_time) = ?
        ORDER BY a.id DESC LIMIT 1)
      WHERE LOWER(TRIM(COALESCE(tech.is_active,'1'))) IN
        ('1','true','yes','ya','on','aktif','enabled','enable',
         'hidup','nyala','iya','benar','y','t')
    `).all(todayWib);
  } catch (e) {
    logger.warn('[AdminNotify] scan polling teknisi basi gagal: ' + e.message);
    return { scanned: 0, notified: 0 };
  }
  let notified = 0;
  const candidateIds = new Set();
  for (const row of rows) {
    const techId = Number(row.technician_id);
    candidateIds.add(techId);
    const checkInMs = Date.parse(
      String(row.check_in_time || '').trim().replace(' ', 'T') + '+07:00');
    if (!Number.isFinite(checkInMs) || checkInMs > now + 5 * 60 * 1000) continue;
    const seen = Number(getState(`tech_notif_health:${techId}:seen`, '')) || 0;
    const basis = Math.max(seen, checkInMs);
    const ageMs = now - basis;
    if (ageMs <= TECH_NOTIF_STALE_MS) continue;
    const episodeKey = `tech_notif_stale:${techId}`;
    if (getState(episodeKey, '') === String(basis)) continue;
    const techName = String(row.name || 'Teknisi');
    const minutes = Math.max(16, Math.round(ageMs / 60000));
    const created = notify({
      dedupeKey: `tech-notif-stale:${techId}:${basis}`,
      type: 'tech_notif_stale', severity: 'warning', immediate: true,
      ts: now,
      title: `⚠️ Aplikasi teknisi ${techName} lama tidak terhubung`,
      body: `${techName} sedang absen masuk tetapi aplikasi teknisi ` +
        `sudah ${minutes} menit tidak polling ke server. Kemungkinan ` +
        'aplikasi di-force-stop/ditutup, HP mati, atau jaringan putus; ' +
        'notifikasi tugas bisa tidak sampai. Mohon hubungi teknisi ' +
        'agar membuka aplikasi GobesNet.',
      speech: `Aplikasi teknisi ${techName} sudah ${minutes} menit ` +
        'tidak terhubung ke server. Notifikasi tugas bisa tidak sampai.',
      payload: { technicianId: techId, technicianName: techName,
        ageMinutes: minutes }
    });
    setState(episodeKey, String(basis), now);
    if (created) notified++;
  }
  // Teknisi pulang/nonaktif/zombie: bersihkan episode lama agar
  // tidak ada peringatan susulan palsu besoknya.
  try {
    const staleKeys = db.prepare(
      "SELECT key FROM admin_notify_state WHERE key LIKE 'tech_notif_stale:%'")
      .all();
    for (const { key } of staleKeys) {
      const id = Number(String(key).split(':')[1]);
      if (!candidateIds.has(id)) {
        db.prepare('DELETE FROM admin_notify_state WHERE key = ?').run(key);
      }
    }
  } catch (_) {}
  return { scanned: rows.length, notified };
}

module.exports = {
  start, scanOnce, notify, notifyAttendance, recentAttendanceEvents,
  recordTechNotifHealth, scanTechNotifStale, TECH_NOTIF_STALE_MS,
  listNotifications, listNotificationsPage, listFreshNotificationsPage,
  FRESH_WINDOW_MS, listNotificationHistory,
  badgeCount, lastReadId, markNotificationsRead,
  latestNotificationId, getWhatsAppStatus, latestBackup,
  _internals: { ensureTables, getState, setState, wibDate, ewalletSummaryDecision, flushTelegramOutbox, watermark, maxIdOf, telegramFingerprint, pruneNotifications }
};
