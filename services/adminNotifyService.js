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
    CREATE TABLE IF NOT EXISTS admin_notification_reads (
      role TEXT NOT NULL,
      actor_id INTEGER NOT NULL DEFAULT 0,
      last_read_id INTEGER NOT NULL DEFAULT 0,
      updated_ts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (role, actor_id)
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

// Semua notifikasi aplikasi internal wajib punya salinan Telegram.
// Jalur detail (absen/tiket/darurat/laporan) memakai telegramDedupeKey
// yang sama dengan pesan detailnya, jadi lengkap tanpa dobel.
// login_failed detailnya dikirim watchdog (Telegram + WA brute-force);
// salinan generik di sini tetap dikirim bila kunci detail tidak ada.
function notify(ev) {
  ensureTables();
  // Payload selalu membawa kategori + deep link halaman terkait
  // agar ketuk popup/riwayat membuka halaman yang benar di
  // web/APK; penyaringan role + popup kritis di presentForRole.
  const payload = { ...(ev.payload || {}) };
  // Satu penjualan voucher seller = satu baris popup: kunci kanonis
  // per tx walau pemanggil memakai tipe/kunci berbeda (payment lama
  // vs seller_voucher_sale), agar seller/admin tidak popup dobel.
  let dedupeKey = ev.dedupeKey;
  let type = ev.type;
  if (matrix.isSellerVoucherSaleNotif(type, payload, dedupeKey)) {
    const txId = Number(payload.txId) ||
      Number(String(dedupeKey || '').match(/agent-voucher-sale:(\d+)/)?.[1]) || null;
    if (txId) {
      payload.txId = txId;
      payload.sellerVoucherSale = true;
      dedupeKey = `payment:agent-voucher-sale:${txId}`;
      type = 'seller_voucher_sale';
    }
  }
  if (!payload.deepLink) payload.deepLink = matrix.deepLinkFor(type, payload, 'admin');
  if (!payload.category) payload.category = matrix.categoryOf(type, payload);
  const info = db.prepare(`
    INSERT OR IGNORE INTO admin_notifications
      (dedupe_key, type, title, body, speech, severity, payload_json, created_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dedupeKey, type, ev.title || '', ev.body || '', ev.speech || ev.title || '',
    ev.severity || 'info', JSON.stringify(payload), ev.ts || Date.now());
  const created = info.changes > 0;
  if (created && ev.telegram !== false) {
    try {
      require('../utils/telegramGuard').enqueue({
        dedupeKey: ev.telegramDedupeKey || ('admin-notify:' + dedupeKey),
        type,
        severity: ev.severity || 'info',
        title: ev.title || '',
        immediate: ev.immediate === true,
        text: ev.telegramText || [ev.title, ev.body].filter(Boolean).join('\n')
      });
    } catch (e) {
      logger.warn('[AdminNotify] antre Telegram gagal (tanpa fallback WA): ' + e.message);
    }
  }
  return created;
}

function rupiah(n) {
  return 'Rp' + Math.round(Number(n) || 0).toLocaleString('id-ID');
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
function notifyAttendance(row, action, ts = Date.now()) {
  if (!row || !row.id) return false;
  const masuk = action === 'in' || action === 'checkin' || action === 'attendance_in';
  const name = String(row.employee_name || 'Teknisi').replace(/\s+/g, ' ').trim() || 'Teknisi';
  const rawTime = masuk ? row.check_in_time : row.check_out_time;
  const clock = attendanceClock(rawTime, ts);
  return notify({
    dedupeKey: masuk ? `attendance_in:${row.id}` : `attendance_out:${row.id}:${rawTime || clock}`,
    type: masuk ? 'attendance_in' : 'attendance_out',
    severity: 'info',
    title: masuk ? `📍 Absen masuk: ${name}` : `🏁 Absen pulang: ${name}`,
    body: `${name} absen ${masuk ? 'masuk' : 'pulang'} pukul ${clock.replace('.', ':')} WIB.`,
    speech: `Teknisi ${name} absen ${masuk ? 'masuk' : 'pulang'} pukul ${clock} WIB.`,
    telegramDedupeKey: `tech-notify:attendance:${row.id}:${masuk ? 'checkin' : 'checkout'}`,
    payload: {
      attendanceId: Number(row.id),
      employeeId: row.employee_id ?? null,
      employeeName: name,
      action: masuk ? 'in' : 'out',
      time: rawTime || null,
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
        if (['security_alert', 'network_recovery', 'morning_briefing', 'test'].includes(r.type)) {
          // Sudah dibuat langsung jalur detail (watchdog/outage/briefing)
          // sebagai aplikasi + Telegram; scanner tidak membuat salinan
          // salah label pembayaran. Uji speaker bukan notifikasi.
        } else {
          // Selaraskan kunci dengan notifikasi pembayaran langsung
          // (payment:invoice:<id> / payment:voucher:<id>) agar scanner
          // cadangan tidak dobel Telegram/aplikasi/WA admin.
          const titleId = String(r.title || '').match(/#(\d+)/)?.[1];
          const payKey = r.type === 'invoice' && titleId ? `payment:invoice:${titleId}`
            : r.type === 'voucher' && titleId ? `payment:voucher:${titleId}`
            : `payment:soundbox:${r.id}`;
          const createdPay = notify({ ts: now,
            dedupeKey: payKey, telegramDedupeKey: payKey,
            type: 'payment', severity: 'info', immediate: true,
            title: `💰 ${r.title || 'Pembayaran masuk'}`,
            body: r.speech_text || `${r.customer_name || ''} ${rupiah(r.amount)}`.trim(),
            speech: r.speech_text || 'Pembayaran masuk diterima.',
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
        SELECT t.id, t.subject, t.message, t.priority, t.is_emergency, t.emergency_group_id, c.name AS customer_name
        FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
        WHERE t.id > ? ORDER BY t.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        // Tiket darurat massal berkelompok: cukup SATU notifikasi kritis
        // gabungan lewat event emergency_mass, bukan bunyi per pelanggan.
        if (r.is_emergency && r.emergency_group_id) {
          setState('wm_tickets', String(r.id), now);
          continue;
        }
        const createdTicketNew = notify({ ts: now,
          dedupeKey: `ticket_new:${r.id}`, type: 'ticket_new',
          severity: r.is_emergency ? 'critical' : 'warning',
          title: `${r.is_emergency ? '🚨 Tiket darurat' : '🎫 Tiket gangguan baru'} #${r.id}`,
          body: `${r.customer_name || 'Pelanggan'}: ${r.subject || ''} ${r.message || ''}`.trim(),
          speech: `Tiket gangguan baru. Pelanggan ${r.customer_name || 'tanpa nama'}. ${r.subject || ''}`,
          payload: { ticketId: r.id }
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
      SELECT t.id, t.completed_at, t.completion_notes, c.name AS customer_name,
             c.phone AS customer_phone, tech.name AS tech_name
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
          telegramDedupeKey: `tech-notify:ticket:${r.id}:completed`,
          title: `✅ Laporan pengerjaan selesai #${r.id}`,
          body: `${r.customer_name || 'Pelanggan'} oleh ${r.tech_name || 'teknisi'}: ${r.completion_notes || ''}`.trim(),
          speech: `Laporan pengerjaan selesai. Pelanggan ${r.customer_name || 'tanpa nama'}, oleh teknisi ${r.tech_name || ''}.`,
          payload: { ticketId: r.id }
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
            techWa.notifyTicketCompleted({
              ticket: { id: r.id, completed_at: r.completed_at },
              techName: r.tech_name || 'Teknisi', extra: {} });
          }
        } catch (e) {
          logger.warn('[AdminNotify] WA laporan selesai cadangan #' + r.id + ': ' + e.message);
        }
      }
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
  try {
    const wm = watermark('wm_monitor', maxIdOf('tech_monitor_events'), now);
    if (wm !== null) {
      const rows = db.prepare(
        `SELECT * FROM tech_monitor_events WHERE id > ? AND type IN ('mass_offline','mass_online','router_down','router_up','pon_full','emergency_mass')
         ORDER BY id ASC LIMIT 100`).all(wm);
      let maxSeen = wm;
      const all = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM tech_monitor_events').get();
      if (all) maxSeen = all.id;
      for (const r of rows) {
        push({
          dedupeKey: `monitor:${r.id}`, type: r.type,
          telegramDedupeKey: r.type === 'emergency_mass'
            ? `tech-notify:emergency:${(() => { try { return JSON.parse(r.payload_json || '{}').groupId || r.id; } catch (_) { return r.id; } })()}`
            : undefined,
          severity: r.severity || 'warning',
          title: r.title, body: r.body,
          speech: r.type === 'emergency_mass' ? `Darurat gangguan massal dilaporkan teknisi. ${String(r.title || '').replace(/[^A-Za-z0-9 ]/g, '')}. Mohon segera ditindaklanjuti.`
            : r.type === 'mass_offline' ? 'Gangguan massal terdeteksi. Banyak pelanggan offline bersamaan.'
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
        if (notifyAttendance(r, 'in', now)) {
          created.push('attendance_in');
          try {
            require('./techWaNotifyService').notifyAttendance({
              attendanceId: r.id, type: 'checkin', techName: r.employee_name,
              time: r.check_in_time, lat: r.check_in_lat, lng: r.check_in_lng,
              note: r.check_in_note, photoPath: r.check_in_photo });
          } catch (_) {}
        }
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
        if (notifyAttendance(r, 'out', now)) {
          created.push('attendance_out');
          try {
            require('./techWaNotifyService').notifyAttendance({
              attendanceId: r.id, type: 'checkout', techName: r.employee_name,
              time: r.check_out_time, lat: r.check_out_lat, lng: r.check_out_lng,
              note: r.check_out_note, photoPath: r.check_out_photo,
              durationMinutes: r.work_duration_minutes });
          } catch (_) {}
        }
      }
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
          speech: `Laporan kegiatan harian teknisi ${r.tech_name || ''} sudah masuk.`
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
        `SELECT * FROM audit_trail WHERE id > ? AND action LIKE '%BRUTE%'
         ORDER BY id ASC LIMIT 100`).all(wm);
      const all = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM audit_trail').get();
      // Audit brute adalah catatan, bukan sumber notifikasi kedua.
      // Watchdog membuat satu admin_notifications per insiden.
      if (all) setState('wm_audit', String(all.id), now);
    }
  } catch (e) { logger.warn('[AdminNotify] audit: ' + e.message); }

  // ── WA putus/pulih ──
  try {
    const wa = await getWhatsAppStatus();
    const prev = getState('wa_connection', '');
    if (!wa.enabled) {
      // WA dimatikan sengaja oleh admin bukan bot putus.
      if (prev !== 'disabled') setState('wa_connection', 'disabled', now);
    } else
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

  // ── Backup basi >36 jam: beri tahu juga saat backup otomatis NONAKTIF.
  // Nonaktif bukan alasan diam — justru itu penyebab basi yang harus
  // terlihat. Dedupe harian agar tidak spam.
  try {
    const enabled = parseBooleanSetting(getSetting('auto_backup_enabled', true), true);
    const last = latestBackup();
    const day = new Date(now).toISOString().slice(0, 10);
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
        const used = String(r.usage_status || 'used') !== 'none';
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
          if (String(r.status || 'pending') === 'pending') {
            waAdmin(`stock-report:${r.id}`, 'stock_report_new', title, body);
          }
        }
        setState('wm_tech_stock_reports', String(r.id), now);
      }
    }
  } catch (e) { logger.warn('[AdminNotify] laporan stok: ' + e.message); }

  // ── Serah terima stok bawaan teknisi (ambil dari gudang / kembalikan) ──
  try {
    const wm = watermark('wm_tech_stock_holdings', maxIdOf('inventory_logs'), now);
    if (wm !== null) {
      const rows = db.prepare(`
        SELECT l.id, l.type, l.quantity, l.remaining_stock, l.actor, l.note,
               i.name AS item_name, i.unit AS unit, tech.name AS tech_name
        FROM inventory_logs l
        LEFT JOIN inventory_items i ON i.id = l.item_id
        LEFT JOIN technicians tech ON tech.id = l.technician_id
        WHERE l.id > ? AND l.type IN ('tech_issue', 'tech_return')
        ORDER BY l.id ASC LIMIT 100`).all(wm);
      for (const r of rows) {
        const taken = r.type === 'tech_issue';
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
      if (!rows.length) setState('wm_tech_stock_holdings', String(maxIdOf('inventory_logs')), now);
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
             COALESCE(SUM(CASE WHEN s.status = 'available' THEN s.quantity ELSE 0 END), 0) AS available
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
}

async function getWhatsAppStatus() {
  const enabledRaw = getSetting('whatsapp_enabled', false);
  const enabled = enabledRaw === true || String(enabledRaw) === 'true';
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
  return matrix.presentForRole(role || 'admin', base, actorId, now);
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
  const r = matrix.normalizeRole(role) || 'admin';
  let cursor = Number(afterId) || 0;
  const data = [];
  let scanned = 0;
  let deferredFirstId = null;
  while (data.length < lim && scanned < 5000) {
    const rows = db.prepare(
      `SELECT * FROM admin_notifications
       WHERE id > ? AND created_ts > 0 ORDER BY id ASC LIMIT ?`
    ).all(cursor, Math.min(500, lim * 2));
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.id;
      scanned++;
      if (visibleRow(row, r, actorId)) {
        const mapped = mapRow(row, r, actorId, now);
        // Popup normal jam tenang ditunda sampai pagi, bukan hilang:
        // baris ditahan dari halaman polling ini dan cursor tidak
        // melewatinya, jadi polling sesudah 06.00 mengirimnya.
        // Kritis gangguan tetap tembus malam ini (dedupeKey sama
        // bila terkirim ulang selama cursor tertahan). Admin info
        // memang badge/riwayat saja, tidak ikut ditahan.
        if (r !== 'admin' && mapped.popup.deferred && mapped.popup.holdUntil > now) {
          if (deferredFirstId === null) deferredFirstId = row.id;
        } else {
          data.push(mapped);
          if (data.length >= lim) break;
        }
      }
    }
    if (rows.length < Math.min(500, lim * 2)) break;
  }
  if (deferredFirstId !== null) cursor = Math.min(cursor, deferredFirstId - 1);
  return { data, cursor, latestNotificationId: latestNotificationId(),
    badge: badgeCount(r, actorId) };
}
function listNotifications(afterId = 0, limit = 100, role = 'admin', actorId = null) {
  return listNotificationsPage(afterId, limit, role, actorId).data;
}
function listNotificationHistory(limit = 100, role = 'admin', actorId = null) {
  ensureTables();
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  const r = matrix.normalizeRole(role) || 'admin';
  const data = [];
  let cursor = null;
  let scanned = 0;
  while (data.length < lim && scanned < 5000) {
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
  const r = matrix.normalizeRole(role) || 'admin';
  const row = db.prepare(
    'SELECT last_read_id FROM admin_notification_reads WHERE role = ? AND actor_id = ?'
  ).get(r, Number(actorId) || 0);
  return row ? Number(row.last_read_id) || 0 : 0;
}
function markNotificationsRead(role, actorId, upToId) {
  ensureTables();
  const r = matrix.normalizeRole(role) || 'admin';
  const target = Math.min(Number(upToId) || latestNotificationId(), latestNotificationId());
  const next = Math.max(lastReadId(r, actorId), target);
  db.prepare(`INSERT INTO admin_notification_reads (role, actor_id, last_read_id, updated_ts)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(role, actor_id) DO UPDATE SET
      last_read_id = excluded.last_read_id, updated_ts = excluded.updated_ts`)
    .run(r, Number(actorId) || 0, next, Date.now());
  return { lastReadId: next, badge: badgeCount(r, actorId) };
}
/** Badge = notifikasi terlihat role ini sesudah terakhir dibaca. */
function badgeCount(role = 'admin', actorId = null, sinceId = null) {
  ensureTables();
  const r = matrix.normalizeRole(role) || 'admin';
  const since = sinceId === null || sinceId === undefined
    ? lastReadId(r, actorId) : Number(sinceId) || 0;
  let cursor = since;
  let count = 0;
  let scanned = 0;
  while (scanned < 5000) {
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

module.exports = {
  start, scanOnce, notify, notifyAttendance, recentAttendanceEvents,
  listNotifications, listNotificationsPage, listNotificationHistory,
  badgeCount, lastReadId, markNotificationsRead,
  latestNotificationId, getWhatsAppStatus, latestBackup,
  _internals: { ensureTables, getState, setState, wibDate, ewalletSummaryDecision }
};
