/* Audit42 #15: token uang legacy beda huruf/spasi tetap terhitung sekali. */
/**
 * ──────────────────────────────────────────────────────────────────────────────
 * Service: Morning Executive Briefing
 * ──────────────────────────────────────────────────────────────────────────────
 * Menyajikan ringkasan eksekutif harian kondisi operasional GobesNet & ISP:
 * 1. Tunggakan jatuh tempo saja (pemasukan/omzet perusahaan
 *    tidak masuk briefing, privasi perusahaan).
 * 2. Kesehatan Jaringan: Sesi PPPoE aktif di MikroTik, status ONT di ACS, dan redaman kritis.
 * 3. Keamanan: Rangkuman penangkalan brute force, auto-block status, dan blacklist.
 * 4. Layanan: Tiket komplain pelanggan yang masih open / in-progress.
 */

'use strict';

const db = require('../config/database');
const { logger } = require('../config/logger');
const { getSetting, getCurrentDateInTimezone } = require('../config/settingsManager');
const receivablePeriod = require('../utils/receivablePeriod');
const moneyPolicy = require('../utils/moneyRolePolicy');

function normalizeWaNumber(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('62')) return d;
  if (d.startsWith('0')) return '62' + d.slice(1);
  if (d.startsWith('8')) return '62' + d;
  return d;
}
/**
 * Routing briefing (Imam 22 Des): pagi 07.30 WhatsApp admin +
 * Telegram + aplikasi; sore 17.00 Telegram + aplikasi (tidak WA).
 * Telegram semua notifikasi harus ada, briefing tidak hilang.
 */
function briefingChannel(now = new Date(), tz = 'Asia/Jakarta') {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', hour12: false
  }).format(now)) % 24;
  return hour >= 12 ? 'telegram' : 'whatsapp';
}
function briefingSlot(now = new Date(), tz = 'Asia/Jakarta') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(now).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** Tanggal dinding Asia/Jakarta YYYY-MM-DD dari epoch/Date. */
function jakartaDateString(now = new Date()) {
  return new Date(now).toLocaleDateString('en-CA',
    { timeZone: 'Asia/Jakarta' });
}
/** Geser tanggal YYYY-MM-DD sebanyak hari (aritmetika UTC
 *  murni pada tanggal kalender, tanpa zona OS server). */
function addDaysDateString(dateStr, days) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + days * 86400000);
  return t.toISOString().slice(0, 10);
}
/** Batas dinding WIB [awal, akhir) untuk tanggal/bulan:
 *  kolom tersimpan NOW_LOCAL (dinding Jakarta), jadi batas
 *  eksplisit string dinding — bukan date()/strftime()/
 *  localtime zona OS (Audit34 #10). */
function wibDayBounds(dateStr) {
  return { start: `${dateStr} 00:00:00`,
    end: `${addDaysDateString(dateStr, 1)} 00:00:00` };
}
function wibMonthBounds(dateStr) {
  const [y, m] = String(dateStr).split('-').map(Number);
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const end = m === 12 ? `${y + 1}-01-01`
    : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return { start: `${start} 00:00:00`, end: `${end} 00:00:00` };
}
/** Data briefing seller dari db mana pun (uji perilaku):
 *  batas hari/bulan WIB eksplisit + reversal mengurangi
 *  omzet pada periode reversal (definisi kelompok uang,
 *  sama adminDashboardFinance). */
function querySellerBriefingData(dbx, agentId, dateWib) {
  const id = Number(agentId);
  const out = { balance: 0, todayCount: 0, todaySell: 0,
    yesterdayCount: 0, yesterdaySell: 0, monthCount: 0,
    monthSell: 0 };
  const agent = dbx.prepare(
    'SELECT balance FROM agents WHERE id=?').get(id);
  // Audit akhir WA: seller tidak ditemukan / saldo rusak =
  // belum terbaca (null), bukan Rp0 palsu.
  out.balance = agent && agent.balance !== null &&
    agent.balance !== undefined && agent.balance !== '' &&
    Number.isFinite(Number(agent.balance))
    ? Number(agent.balance) : null;
  const yesterday = addDaysDateString(dateWib, -1);
  const day = (dateStr) => {
    const b = wibDayBounds(dateStr);
    return dbx.prepare(`
      SELECT COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal'
          THEN -1 ELSE 1 END),0) c,
        COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal'
          THEN 1 ELSE 0 END),0) rev,
        COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal'
          THEN -amount_sell ELSE amount_sell END),0) sell
      FROM agent_transactions
      WHERE agent_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_') IN
        ('voucher_sale','voucher_sale_reversal')
        AND created_at >= ? AND created_at < ?`)
      .get(id, b.start, b.end);
  };
  const today = day(dateWib);
  const yday = day(yesterday);
  out.todayCount = today.c; out.todaySell = today.sell;
  out.todayReversal = today.rev || 0;
  out.yesterdayCount = yday.c; out.yesterdaySell = yday.sell;
  out.yesterdayReversal = yday.rev || 0;
  const mb = wibMonthBounds(dateWib);
  const month = dbx.prepare(`
    SELECT COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal'
        THEN -1 ELSE 1 END),0) c,
      COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_')='voucher_sale_reversal'
        THEN -amount_sell ELSE amount_sell END),0) sell
    FROM agent_transactions
    WHERE agent_id=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(type,''))),'-','_'),' ','_') IN
      ('voucher_sale','voucher_sale_reversal')
      AND created_at >= ? AND created_at < ?`)
    .get(id, mb.start, mb.end);
  out.monthCount = month.c; out.monthSell = month.sell;
  return out;
}

/** Audit39 #5: selesai kemarin dari completed_at (cadangan
 *  updated_at baris lama), bukan updated_at. */
function countClosedYesterday(dbx, start, end) {
  let doneExpr = 'updated_at';
  try {
    if (dbx.prepare('PRAGMA table_info(tickets)').all()
      .some((c) => c.name === 'completed_at')) {
      doneExpr = "COALESCE(NULLIF(TRIM(completed_at), ''), NULLIF(TRIM(updated_at), ''))";
    }
  } catch (_) {}
  const row = dbx.prepare(
    `SELECT COUNT(*) count FROM tickets
     WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(status, ''))),'-','_'),' ','_') IN ('closed','resolved','done','completed','selesai','ditutup')
       AND ${doneExpr} >= ? AND ${doneExpr} < ?`).get(start, end);
  return row ? row.count : 0;
}
/** Audit39 #4: absensi briefing per ORANG tanggal itu,
 *  termasuk sesi kemarin yang masih aktif/pulang hari ini;
 *  sesi ganda tidak dobel, pulang hanya bila tak ada aktif. */
function queryAttendanceToday(dbx, dateWib) {
  // Audit40 #6/#9: sama definisi report harian — hanya
  // teknisi AKTIF, sesi lewat tengah malam maksimal masuk
  // kemarin (zombie >1 hari tidak dihitung absen hari ini),
  // check_out '' = belum pulang.
  const rows = dbx.prepare(`
    SELECT att.id, att.employee_id, att.employee_name,
           att.check_in_time, att.check_out_time,
           att.work_duration_minutes, att.status
    FROM attendance att
    JOIN technicians tech ON tech.id = att.employee_id
      AND LOWER(TRIM(COALESCE(tech.is_active, '1')))
        IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')
    WHERE REPLACE(REPLACE(LOWER(TRIM(COALESCE(att.employee_type, ''))),'-','_'),' ','_')
        IN ('technician','teknisi','tech')
      AND (date(att.check_in_time) = ?
        OR (date(att.check_in_time) = date(?, '-1 day')
          AND (NULLIF(TRIM(att.check_out_time), '') IS NULL
            OR date(att.check_out_time) >= ?)))
    ORDER BY att.employee_id ASC, att.check_in_time ASC, att.id ASC
  `).all(dateWib, dateWib, dateWib);
  const agg = require('./attendanceService')
    .aggregateAttendanceRows(rows);
  return { total: agg.size,
    done: [...agg.values()].filter(a => a.done).length };
}

// Audit44 #7: slot legacy (' Sore '/evening/17:00/morning)
// + status store legacy (' Sent '/'PENDING') dinormalkan;
// dedupe tetap kunci kanonis pagi/sore.
function normalizeBriefingSlot44(v) {
  // Audit45 #8: slot Indonesia ('pagi hari','petang',
  // 'jam 17.00','7 pagi','17 sore') sama pagi/sore.
  const s = String(v ?? '').trim().toLowerCase()
    .replace(/[\s_-]+/g, '_').replace(/^jam_/, '');
  if (['sore', 'sore_hari', 'petang', 'evening', 'afternoon',
       '17', '17:00', '17.00', '17_sore', '5_sore', '17:00_wib',
       '17.00_wib'].includes(s)) return 'sore';
  if (['pagi', 'pagi_hari', 'morning', '07:30', '07.30',
       '7:30', '7.30', '7_pagi', '07_pagi', '07:30_wib',
       '07.30_wib'].includes(s)) return 'pagi';
  return null;
}
function normalizeBriefingStatus44(v) {
  // Audit45 #8: status Indonesia sama kanonis store;
  // 'terkirim' tidak dikirim ulang, 'ditahan' retry held.
  const s = String(v || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_').replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return ({
    terkirim: 'sent', sudah_terkirim: 'sent', selesai: 'sent',
    sukses: 'sent', berhasil: 'sent',
    menunggu: 'pending', sedang_dikirim: 'pending',
    proses: 'pending', antre: 'pending',
    ditahan: 'held', tertahan: 'held', menunggu_pagi: 'held',
    gagal: 'failed', gagal_kirim: 'failed',
    kedaluwarsa: 'expired', kadaluarsa: 'expired',
    lewat: 'expired',
    tidak_pasti: 'uncertain', belum_pasti: 'uncertain'
  })[s] || s;
}
/** Waktu slot briefing (pagi 07.30 / sore 17.00 WIB) sebagai
 *  Date; tanggal kosong = hari ini WIB. */
function slotDateTime(dateWib, slotName) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateWib || ''))
    ? dateWib : jakartaDateString();
  const hhmm = normalizeBriefingSlot44(slotName) === 'sore' ? '17:00:00' : '07:30:00';
  return new Date(`${date}T${hhmm}+07:00`);
}
/** Batas akhir jendela retry briefing.
 * Sore (admin/teknisi 17.00, seller khusus 20.00): WAJIB melewati
 * jam tenang 21.00-06.00 WIB. Jendela lama slot 17.00+9 jam =
 * 02.00 dini hari membuat briefing seller 20.00 yang tertahan
 * antrean/pause sampai masuk jam tenang kedaluwarsa SEBELUM jam
 * tenang berakhir (hilang, bukan tertunda). Sore kini berakhir
 * 07.15 WIB hari berikutnya (sebelum briefing pagi 07.30).
 * Pagi tetap slot+6 jam. */
function briefingExpiresAt(dateWib, slotName, role) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateWib || ''))
    ? dateWib : jakartaDateString();
  if (normalizeBriefingSlot44(slotName) === 'sore') {
    // Imam 31 Des: briefing MALAM seller yang tertahan tidak
    // dikirim basi besok pagi berlabel "hari ini/selamat
    // malam" saldo lama; kedaluwarsa akhir hari slot, pagi
    // berikutnya briefing pagi mencakup kemarin.
    if (['seller','teknisi','tech','technician']
        .includes(String(role || '').toLowerCase())) {
      return new Date(`${date}T23:59:59+07:00`).getTime();
    }
    return new Date(
      `${addDaysDateString(date, 1)}T07:15:00+07:00`).getTime();
  }
  return slotDateTime(date, slotName).getTime() +
    BRIEFING_WINDOW_MS;
}
/** Akhir jam tenang berikutnya (06.01 WIB bawaan) sesudah nowMs,
 * untuk menjadwalkan retry briefing yang ditahan jam tenang tepat
 * sesudah jam tenang selesai, bukan backoff acak yang bisa jatuh
 * sesudah jendela slot berakhir. Setting jam tenang kustom
 * dihormati lewat definisi waGuard yang sama. */
function briefingQuietEndAt(nowMs) {
  let endMinutes = 6 * 60;
  try {
    const waGuard = require('../utils/waGuard');
    endMinutes = waGuard.parseQuietMinutes(
      getSetting('wa_guard_quiet_end', 6), 6);
  } catch (_) {}
  // Dinding Jakarta = UTC+7 tetap (tanpa DST).
  const jakarta = new Date(nowMs + 7 * 3600 * 1000);
  const y = jakarta.getUTCFullYear();
  const m = jakarta.getUTCMonth();
  const d = jakarta.getUTCDate();
  const curMinutes = jakarta.getUTCHours() * 60 +
    jakarta.getUTCMinutes();
  const dayOffset = curMinutes < endMinutes ? 0 : 1;
  return Date.UTC(y, m, d + dayOffset,
    Math.floor(endMinutes / 60), (endMinutes % 60) + 1, 0) -
    7 * 3600 * 1000;
}

/* ── Claim WA briefing persisten (Audit34 #7) ──────────────
 * Status per dedupeKey: pending (sedang dikirim, lease),
 * sent, uncertain (hasil tak pasti / proses mati di tengah:
 * TIDAK dikirim ulang membabi buta), held (waGuard menahan:
 * pause/batas/jam tenang — terbukti BELUM terkirim, antre
 * persisten + retry terbatas saat pulih), failed (gagal
 * terbukti, retry terbatas), expired (lewat jendela slot).
 * Dulu claim boolean sebelum kirim: proses mati = briefing
 * hilang permanen; held tanpa retry juga hilang. */
const BRIEFING_STORE_KEY = 'briefing_sent_v2';
const BRIEFING_LEASE_MS = 10 * 60 * 1000;
const BRIEFING_MAX_ATTEMPTS = 12;
const BRIEFING_WINDOW_MS = 6 * 3600 * 1000;
function briefingStore(dbx) {
  const raw = dbx.getAppSetting(BRIEFING_STORE_KEY, {}) || {};
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw : {};
}
function saveBriefingStore(dbx, store, nowMs) {
  const cutoff = nowMs - 7 * 24 * 3600 * 1000;
  for (const [k, v] of Object.entries(store)) {
    const ts = v && Number(v.updatedAt);
    if (!Number.isFinite(ts) || ts < cutoff) delete store[k];
  }
  // Audit35 #3: saveAppSetting asli mengembalikan false saat
  // gagal (tidak throw). Return false WAJIB dianggap gagal:
  // dulu claim/settle mengira tersimpan, restart bisa WA
  // dobel (claim hilang) atau held hilang (settle hilang).
  // Return bukan true hanya diterima bila baca-balik terbukti
  // sama persis (stub lama yang menyimpan tanpa return).
  const result = dbx.saveAppSetting(BRIEFING_STORE_KEY, store);
  if (result === false) {
    throw new Error('saveAppSetting briefing mengembalikan false');
  }
  if (result !== true) {
    let back = null;
    try { back = dbx.getAppSetting(BRIEFING_STORE_KEY, null); }
    catch (_) { back = null; }
    if (JSON.stringify(back) !== JSON.stringify(store)) {
      throw new Error(
        'saveAppSetting briefing tidak terbukti tersimpan');
    }
  }
  return true;
}
/** Backoff retry briefing (Audit35 #6): held (pause/jam
 *  tenang/batas, terbukti belum terkirim) TIDAK membakar
 *  attempts; attempts hanya gagal kirim nyata (failed).
 *  nextRetryAt tidak pernah melewati expiresAt jendela slot:
 *  kesempatan terakhir tepat di batas jendela, sesudah itu
 *  expired jujur. */
const BRIEFING_HELD_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000,
  15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];
// Cap 30 menit: 12 attempts gagal nyata tetap muat di
// jendela slot 6 jam (1+5+15+30x8 = 261 menit).
const BRIEFING_FAILED_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000,
  15 * 60 * 1000, 30 * 60 * 1000];
function briefingNextRetryAt(statusIn, count, nowMs, expiresAt) {
  const status = normalizeBriefingStatus44(statusIn);
  const table = status === 'held'
    ? BRIEFING_HELD_BACKOFF_MS : BRIEFING_FAILED_BACKOFF_MS;
  const backoff = table[Math.min(Math.max(count - 1, 0),
    table.length - 1)];
  const at = nowMs + backoff;
  return expiresAt && expiresAt > nowMs
    ? Math.min(at, expiresAt) : at;
}
/** Klaim untuk mencoba kirim. Mengembalikan {action}:
 *  send | skip-sent | skip-pending | skip-uncertain |
 *  skip-expired | store-error. Entri v1 lama (boolean/ts)
 *  dianggap sent agar update tidak mengirim ulang. */
function claimBriefing(dbx, dedupeKey, meta, nowMs = Date.now()) {
  let store;
  try { store = briefingStore(dbx); } catch (_) {
    return { action: 'store-error' };
  }
  // Migrasi v1: kunci yang sudah terkirim versi lama.
  try {
    const v1 = dbx.getAppSetting('briefing_sent_v1', {}) || {};
    if (v1 && v1[dedupeKey] && !store[dedupeKey]) {
      store[dedupeKey] = { status: 'sent',
        updatedAt: Number(v1[dedupeKey]) || nowMs, attempts: 1 };
    }
  } catch (_) {}
  const cur = store[dedupeKey];
  if (cur && cur.status !== undefined) {
    cur.status = normalizeBriefingStatus44(cur.status);
  }
  const expiresAt = meta.expiresAt || (nowMs + BRIEFING_WINDOW_MS);
  if (cur) {
    if (cur.status === 'sent') return { action: 'skip-sent', cur };
    if (cur.status === 'uncertain') {
      return { action: 'skip-uncertain', cur };
    }
    if (cur.status === 'pending' &&
        nowMs - Number(cur.updatedAt || 0) < BRIEFING_LEASE_MS) {
      return { action: 'skip-pending', cur };
    }
    if (cur.status === 'pending') {
      // Lease lewat: proses mungkin mati DI TENGAH kirim.
      // Jujur uncertain, jangan kirim ulang membabi buta.
      cur.status = 'uncertain'; cur.updatedAt = nowMs;
      cur.text = undefined; cur.phone = undefined;
      cur.reason = 'proses berhenti di tengah pengiriman';
      try { saveBriefingStore(dbx, store, nowMs); }
      catch (e) {
        logger.error('[Briefing] Simpan status uncertain gagal: ' +
          e.message);
      }
      return { action: 'skip-uncertain', cur };
    }
    if ((cur.attempts || 0) >= BRIEFING_MAX_ATTEMPTS ||
        nowMs > expiresAt) {
      cur.status = 'expired'; cur.updatedAt = nowMs;
      cur.text = undefined; cur.phone = undefined;
      cur.nextRetryAt = undefined;
      try { saveBriefingStore(dbx, store, nowMs); }
      catch (e) {
        logger.error('[Briefing] Simpan status expired gagal: ' +
          e.message);
      }
      return { action: 'skip-expired', cur };
    }
    // Audit35 #6: backoff dihormati semua pemanggil (timer
    // 5 menit + cron 15 menit tidak menggandakan laju entry
    // yang sama); belum waktunya = skip-backoff, bukan claim.
    if (Number(cur.nextRetryAt) > nowMs) {
      return { action: 'skip-backoff', cur,
        nextRetryAt: Number(cur.nextRetryAt) };
    }
  } else if (nowMs > expiresAt) {
    return { action: 'skip-expired' };
  }
  // Audit35 #6: claim TIDAK menaikkan attempts. Attempts
  // hanya naik di settle 'failed' (gagal kirim nyata);
  // held berulang selama WA pause/jam tenang tidak lagi
  // menghabiskan 12 attempts dalam 45-60 menit lalu expired
  // sebelum jendela 6 jam berakhir.
  const entry = { status: 'pending',
    attempts: cur ? Number(cur.attempts) || 0 : 0,
    heldCount: cur ? Number(cur.heldCount) || 0 : 0,
    updatedAt: nowMs, expiresAt, nextRetryAt: undefined,
    phone: meta.phone, text: meta.text, role: meta.role,
    slotName: meta.slotName, dateWib: meta.dateWib };
  store[dedupeKey] = entry;
  try { saveBriefingStore(dbx, store, nowMs); }
  catch (_) { return { action: 'store-error' }; }
  return { action: 'send', entry };
}
function settleBriefing(dbx, dedupeKey, statusIn, reason,
    nowMs = Date.now()) {
  const status = normalizeBriefingStatus44(statusIn); // Audit44 #7
  try {
    const store = briefingStore(dbx);
    const cur = store[dedupeKey] || {};
    // Audit35 #6: attempts hanya gagal kirim nyata; held
    // dihitung terpisah untuk backoff saja.
    const attempts = (Number(cur.attempts) || 0) +
      (status === 'failed' ? 1 : 0);
    const heldCount = (Number(cur.heldCount) || 0) +
      (status === 'held' ? 1 : 0);
    const retryable = status === 'held' || status === 'failed';
    store[dedupeKey] = { ...cur, status, attempts, heldCount,
      reason: reason ? String(reason).slice(0, 200) : undefined,
      updatedAt: nowMs,
      nextRetryAt: retryable
        ? (() => {
            const backoffAt = briefingNextRetryAt(status,
              status === 'held' ? heldCount : attempts,
              nowMs, Number(cur.expiresAt) || 0);
            // Ditahan jam tenang: kesempatan berikut tepat sesudah
            // jam tenang berakhir (06.01 WIB), bukan backoff yang
            // berulang menabrak jam tenang lalu kedaluwarsa.
            if (status === 'held' &&
                /jam tenang/i.test(String(reason || ''))) {
              const quietEnd = briefingQuietEndAt(nowMs);
              const expires = Number(cur.expiresAt) || 0;
              return expires && expires > nowMs
                ? Math.min(Math.max(backoffAt, quietEnd), expires)
                : Math.max(backoffAt, quietEnd);
            }
            return backoffAt;
          })()
        : undefined,
      // Teks hanya disimpan selama masih bisa di-retry.
      text: retryable ? cur.text : undefined,
      phone: retryable ? cur.phone : undefined };
    // Audit35 #3: hasil settle sebenarnya dikembalikan;
    // save false = false (pemanggil wajib mencatatnya).
    return saveBriefingStore(dbx, store, nowMs) === true;
  } catch (e) {
    logger.error(`[Briefing] Settle ${status} tidak tersimpan: ` +
      e.message);
    return false;
  }
}


/** Gabung briefing seller: aplikasi tercatat + aktivasi fisik
 * Mikhmon comment seller (bySeller mergeVoucherOmzet anti dobel).
 * bySeller amount/count sudah total, jangan ditambah recorded lagi. */
function mergeSellerBriefingData(base, metrics, agentId, dateWib) {
  const out={...base, todayApp: base.todayCount, yesterdayApp: base.yesterdayCount};
  const vch=(metrics&&metrics.vouchers)||{};
  const by=vch.bySeller;
  const today=jakartaDateString(); const yesterday=addDaysDateString(today,-1);
  out.physicalAvailable=!!(vch.reportAvailable&&by);
  out.unparsedActivations=Number(vch.unparsedActivations||0);
  // Stok belum login per seller (comment hotspot Mikhmon+Billing):
  // tersedia hanya bila stok MikroTik terbaca; seller tanpa baris
  // = tidak ada stok atas namanya (0 tercatat), stok gagal = null.
  out.stockAvailable=!!(vch.stockAvailable&&Array.isArray(vch.stockBySeller));
  if(out.stockAvailable){
    const row=vch.stockBySeller.find(x=>Number(x.agentId)===Number(agentId));
    out.stockBelumLogin=row?Number(row.belumLogin||0):0;
    out.stockSudahLoginTerbaca=row?Number(row.sudahLoginTerbaca||0):0;
    out.stockUnmatchedBelumLogin=vch.stockUnmatched
      ? Number(vch.stockUnmatched.belumLogin||0) : null;
  } else {
    out.stockBelumLogin=null; out.stockSudahLoginTerbaca=null;
    out.stockUnmatchedBelumLogin=null;
  }
  if(!out.physicalAvailable) return out;
  const pick=(key)=>{
    const r=(by[key]||[]).find(x=>Number(x.agentId)===Number(agentId));
    const fisik=r?Number(r.fisikCount||0)+Number(r.generateActivationCount||0):0;
    // Sudah login gabungan: semua aktivasi report Mikhmon atas
    // nama seller hari itu, termasuk penjualan tercatat Billing
    // (anti-dobel omzet). Metrik lama tanpa loginCount jatuh ke
    // aktivasi belum tercatat saja.
    const login=r&&r.loginCount!==undefined&&r.loginCount!==null
      ? Number(r.loginCount||0) : fisik;
    const unmatchedRows=vch.unmatched&&Array.isArray(vch.unmatched[key])
      ? vch.unmatched[key] : null;
    return {
      count:r?Number(r.count||0):0, amount:r?Number(r.amount||0):0,
      fisikCount:fisik,
      generateCount:r?Number(r.generateTotalCount||0):0,
      recordedCount:r?Number(r.recordedCount||0):0,
      fisikOnlyCount:r?Number(r.fisikCount||0):0,
      generateActivationCount:r?Number(r.generateActivationCount||0):0,
      loginCount:login,
      loginFisikCount:r&&r.loginFisikCount!==undefined
        ? Number(r.loginFisikCount||0) : (r?Number(r.fisikCount||0):0),
      loginGenerateCount:r&&r.loginGenerateCount!==undefined
        ? Number(r.loginGenerateCount||0)
        : (r?Number(r.generateActivationCount||0):0),
      // Aktivasi belum cocok nama seller: jujur disebut, tidak
      // dipaksa ke seller mana pun dan tidak menyamar jadi 0.
      unmatchedCount:unmatchedRows
        ? unmatchedRows.reduce((a,g)=>a+Number(g.count||0),0) : null
    };
  };
  if(dateWib===today){const r=pick('today');out.todayCount=r.count;out.todaySell=r.amount;out.todayFisik=r.fisikCount;out.todayGenerate=r.generateCount;out.todayLogin=r.loginCount;out.todayLoginFisik=r.loginFisikCount;out.todayLoginGenerate=r.loginGenerateCount;out.todayUnmatched=r.unmatchedCount;out.todayRecorded=r.recordedCount;out.todayFisikOnly=r.fisikOnlyCount;out.todayGenerateActivation=r.generateActivationCount;}
  if(dateWib===today||dateWib===yesterday){const r=pick('yesterday');out.yesterdayCount=r.count;out.yesterdaySell=r.amount;out.yesterdayFisik=r.fisikCount;out.yesterdayGenerate=r.generateCount;out.yesterdayLogin=r.loginCount;out.yesterdayLoginFisik=r.loginFisikCount;out.yesterdayLoginGenerate=r.loginGenerateCount;out.yesterdayUnmatched=r.unmatchedCount;out.yesterdayRecorded=r.recordedCount;out.yesterdayFisikOnly=r.fisikOnlyCount;out.yesterdayGenerateActivation=r.generateActivationCount;}
  if(String(dateWib).slice(0,7)===today.slice(0,7)){const r=pick('month');out.monthCount=r.count;out.monthSell=r.amount;out.monthFisik=r.fisikCount;out.monthGenerate=r.generateCount;out.monthLogin=r.loginCount;out.monthLoginFisik=r.loginFisikCount;out.monthLoginGenerate=r.loginGenerateCount;out.monthUnmatched=r.unmatchedCount;out.monthRecorded=r.recordedCount;out.monthFisikOnly=r.fisikOnlyCount;out.monthGenerateActivation=r.generateActivationCount;}
  return out;
}


/** Briefing teknisi PRIBADI (Imam 31 Des, sesuaikan APK
 *  teknisi v189): tugas dia sendiri, bukan tiket semua
 *  orang. Gagal baca = null (belum terbaca), bukan 0. */
// Status legacy LENGKAP sama definisi techService
// (normalizeTicketStatus46): briefing tidak boleh mengecilkan
// tugas hanya karena status lama 'tertunda'/'inProgress'/
// 'selesai dikerjakan' dsb (anomali teknisi 31 Des).
const TECH_OPEN_STATUS = ['open','baru','new','menunggu','antre',
  'antri','belum_dikerjakan','belum_ditangani','assigned',
  'menunggu_teknisi'];
const TECH_PROGRESS_STATUS = ['in_progress','inprogress',
  'on_progress','progress','proses','dalam_proses','sedang_proses',
  'dikerjakan','sedang_dikerjakan','berjalan'];
const TECH_PENDING_STATUS = ['pending','tertunda','ditunda',
  'on_hold','hold','menunggu_tindak_lanjut'];
const TECH_ACTIVE_STATUS = [...TECH_OPEN_STATUS,
  ...TECH_PROGRESS_STATUS, ...TECH_PENDING_STATUS];
const TECH_DONE_STATUS = ['closed','resolved','done',
  'completed','selesai','ditutup','tuntas','finish','finished',
  'selesai_dikerjakan'];
const techStatusSql = (col, list) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${col},''))),'-','_'),' ','_'),'.','_'),'/','_') IN (${list.map(x=>`'${x}'`).join(',')})`;
function queryTechBriefingData(dbx, techId, dateWib) {
  const id = Number(techId);
  const out = { area: null, active: null, scheduledToday: null,
    doneToday: null, areaOpen: null, attendance: null,
    activeCount: null, scheduledTodayCount: null,
    doneTodayCount: null, areaOpenCount: null,
    overdue: null, overdueCount: null };
  const techCols = dbx.prepare(
    'PRAGMA table_info(technicians)').all().map(c => c.name);
  const tech = dbx.prepare(`SELECT id, name${techCols.includes('area') ? ', area' : ", '' AS area"}
    FROM technicians WHERE id=?`).get(id);
  if (!tech) return out;
  out.area = String(tech.area || '').trim();
  const tCols = dbx.prepare('PRAGMA table_info(tickets)')
    .all().map(c => c.name);
  const schedExpr = tCols.includes('scheduled_at')
    ? "COALESCE(NULLIF(TRIM(t.scheduled_at),''), NULLIF(TRIM(t.due_at),''))"
    : (tCols.includes('due_at') ? "NULLIF(TRIM(t.due_at),'')" : 'NULL');
  const doneExpr = tCols.includes('completed_at')
    ? "COALESCE(NULLIF(TRIM(t.completed_at),''), NULLIF(TRIM(t.updated_at),''))"
    : 't.updated_at';
  const base = `SELECT t.id, t.subject, t.status, t.customer_id,
      t.created_at,
      ${schedExpr} AS scheduled_at,
      COALESCE(c.name,'Tugas Umum') AS customer_name,
      COALESCE(c.area,'') AS customer_area
    FROM tickets t LEFT JOIN customers c ON c.id=t.customer_id`;
  // Hitungan UTUH terpisah dari daftar tampil (anomali 31 Des:
  // dulu count = panjang daftar LIMIT 20 sehingga tugas ke-21+
  // hilang dari angka briefing).
  const countWhere = (where, params) => Number(dbx.prepare(
    `SELECT COUNT(*) AS n FROM tickets t WHERE ${where}`)
    .get(...params).n) || 0;
  const activeWhere =
    `t.technician_id=? AND ${techStatusSql('t.status', TECH_ACTIVE_STATUS)}`;
  out.activeCount = countWhere(activeWhere, [id]);
  out.active = dbx.prepare(`${base}
    WHERE ${activeWhere}
    ORDER BY CASE WHEN ${techStatusSql('t.status', TECH_PROGRESS_STATUS)} THEN 0
      WHEN ${techStatusSql('t.status', TECH_PENDING_STATUS)} THEN 1 ELSE 2 END,
      t.created_at ASC LIMIT 20`).all(id);
  out.scheduledTodayCount = countWhere(
    `${activeWhere} AND substr(${schedExpr},1,10)=?`, [id, dateWib]);
  out.scheduledToday = dbx.prepare(`${base}
    WHERE ${activeWhere} AND substr(${schedExpr},1,10)=?
    ORDER BY t.created_at ASC LIMIT 20`).all(id, dateWib);
  // Tertunggak: tugas aktif yang jadwalnya (atau dibuatnya,
  // bila tanpa jadwal) sebelum hari ini — wajib tampil di
  // briefing, tidak tertutup tugas terjadwal hari ini.
  const overdueWhere = `${activeWhere} AND
    substr(COALESCE(${schedExpr}, t.created_at),1,10) < ?`;
  out.overdueCount = countWhere(overdueWhere, [id, dateWib]);
  out.overdue = dbx.prepare(`${base}
    WHERE ${overdueWhere}
    ORDER BY COALESCE(${schedExpr}, t.created_at) ASC LIMIT 20`)
    .all(id, dateWib);
  const b = wibDayBounds(dateWib);
  const doneWhere = `t.technician_id=? AND
    ${techStatusSql('t.status', TECH_DONE_STATUS)}
    AND ${doneExpr} >= ? AND ${doneExpr} < ?`;
  out.doneTodayCount = countWhere(doneWhere, [id, b.start, b.end]);
  out.doneToday = dbx.prepare(`${base}
    WHERE ${doneWhere}
    ORDER BY ${doneExpr} ASC LIMIT 20`).all(id, b.start, b.end);
  // Gangguan wilayahnya: tiket terbuka belum ada teknisi,
  // pelanggan di wilayah dia (sama saringan aplikasi
  // teknisi). Wilayah bebas/kosong = semua wilayah.
  let areas = [];
  try {
    areas = require('./techService').techAreasOf
      ? require('./techService').techAreasOf(tech) : [];
  } catch (_) {}
  if (!areas.length) {
    // techAreasOf tidak diekspor: normalisasi sama di sini.
    const norm = (v) => String(v || '').trim().toLowerCase()
      .replace(/[\s_\-.\/\\–—()\[\]:;]+/g, ' ').trim();
    const free = new Set(['','semua','all','bebas','semua area',
      'semua wilayah','semua area bebas','semua bebas',
      'all areas','seluruh area','seluruh wilayah','*','-']);
    areas = String(tech.area || '').split(/[,;|&]+/)
      .map(norm).filter(a => a && !free.has(a));
    out._norm = norm;
  }
  const unassigned = dbx.prepare(`${base}
    WHERE (t.technician_id IS NULL OR t.technician_id=0)
      AND ${techStatusSql('t.status', TECH_OPEN_STATUS)}
    ORDER BY t.created_at ASC`).all();
  const areaOpenAll = areas.length
    ? unassigned.filter(t => t.customer_id &&
        areas.includes((out._norm || ((v)=>String(v||'').trim().toLowerCase()))(t.customer_area)))
    : unassigned;
  out.areaOpenCount = areaOpenAll.length;
  out.areaOpen = areaOpenAll.slice(0, 100);
  delete out._norm;
  // Absen dirinya: sesi hari ini + sesi lama belum pulang
  // disebut tanggalnya jujur (zombie v189).
  const rows = dbx.prepare(`
    SELECT id, check_in_time, check_out_time FROM attendance
    WHERE employee_id=?
      AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(employee_type,''))),'-','_'),' ','_')
        IN ('technician','teknisi','tech')
      AND (date(check_in_time)=?
        OR date(check_out_time)=?
        OR (NULLIF(TRIM(check_out_time),'') IS NULL
          AND date(check_in_time) < ?))
    ORDER BY check_in_time ASC, id ASC`)
    .all(id, dateWib, dateWib, dateWib);
  const todayRows = rows.filter(r =>
    String(r.check_in_time).slice(0, 10) === dateWib);
  const openOld = rows.filter(r =>
    String(r.check_in_time).slice(0, 10) < dateWib &&
    !String(r.check_out_time || '').trim());
  // Jam hanya bila benar-benar terbaca HH:MM; tanggal saja /
  // kosong = null dan format tidak menulis "pukul null WIB".
  const clockOf = (v) => {
    const m = String(v || '').match(/(\d{2}):(\d{2})/);
    return m && Number(m[1]) <= 23 && Number(m[2]) <= 59
      ? `${m[1]}:${m[2]}` : null;
  };
  out.attendance = {
    checkedInToday: todayRows.length > 0,
    checkInTime: todayRows.length
      ? clockOf(todayRows[0].check_in_time) : null,
    checkedOutToday: rows.some(r =>
      String(r.check_out_time || '').slice(0, 10) === dateWib),
    checkOutTime: (() => { const r = rows.find(r =>
      String(r.check_out_time || '').slice(0, 10) === dateWib);
      return r ? clockOf(r.check_out_time) : null; })(),
    openSince: openOld.length
      ? String(openOld[0].check_in_time).slice(0, 10) : null
  };
  return out;
}
/** Satu baris kondisi jaringan jujur untuk teknisi. */
function techNetworkCondition(m) {
  const net = (m && m.network) || null;
  if (!net) return 'belum terbaca';
  const cat = net.categories || {};
  const readable = (cat.pppoeSecrets &&
      cat.pppoeSecrets.enabled !== null &&
      cat.pppoeSecrets.enabled !== undefined) ||
    net.acsAvailable || (m.olt && m.olt.total != null);
  if (!readable) return 'belum terbaca';
  const problems = [];
  if (net.acsConfigured && !net.acsAvailable)
    problems.push('ACS belum terhubung');
  if ((net.offlineAcs || 0) > 0)
    problems.push(`${net.offlineAcs} ONT offline`);
  if ((net.criticalCount || 0) > 0)
    problems.push(`${net.criticalCount} RX kritis/LOS segar`);
  if ((net.weakCount || 0) > 0)
    problems.push(`${net.weakCount} sinyal lemah`);
  if ((net.nocAlerts || []).length)
    problems.push(net.nocAlerts[0].message || 'alert jaringan');
  if (m.olt && (m.olt.offline || 0) > 0)
    problems.push(`${m.olt.offline} ONU OLT offline`);
  if (cat.apVoucher && !cat.apVoucher.available)
    problems.push('AP Voucher belum terbaca');
  return problems.length
    ? 'PERLU PERHATIAN — ' + problems.join(', ')
    : 'NORMAL';
}

class MorningBriefingService {

  /**
   * Mengumpulkan semua metrik operasional secara real-time
   */
  async collectBriefingMetrics() {
    const metrics = {
      timestamp: new Date(),
      invoices: { today: { count: 0, total: 0 }, yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 }, unpaid: { count: 0, total: 0 } },
      vouchers: { yesterday: { count: 0, total: 0 }, thisMonth: { count: 0, total: 0 } },
      network: { activePppoe: 0, categories: null, totalAcs: 0, onlineAcs: 0, offlineAcs: 0, criticalOptical: [], offlineOnt: [], offlineOntTotal: 0, criticalCount: 0, staleCritical: 0, rxUnknown: 0, weakCount: 0, losCount: 0, losFresh: 0, redamanOk: false, nocAlerts: [], acsConfigured: false, acsAvailable: false, acsPartial: false },
      security: { autoBlock: true, blockedIps: 0, blockedMacs: 0, attacksLast24h: 0 },
      tickets: { openCount: 0, sampleTickets: [], closedYesterday: 0 }, customers: { total: 0, active: 0, suspended: 0 }, system: { cpuLoad: '-', ramUsed: '-', diskUsed: '-' }, olt: null, newYesterday: 0, waConnected: null, backupOk: null
    };

    // 1. KEUANGAN & INVOICE — paid_at dinding Asia/Jakarta
    // (NOW_LOCAL setting); tanggal acuan Jakarta, bukan zona OS
    // server (Audit33 #6, server UTC tidak menggeser hari).
    try {
      const todayWib = new Date().toLocaleDateString('en-CA',
        { timeZone: 'Asia/Jakarta' });
      const yesterdayWib = addDaysDateString(todayWib, -1);
      const invRange = (b) => db.prepare(`
        SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total
        FROM invoices
        WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
          AND paid_at >= ? AND paid_at < ?
      `).get(b.start, b.end);
      const todayInv = invRange(wibDayBounds(todayWib));
      if (todayInv) metrics.invoices.today = todayInv;
      const yesterdayInv = invRange(wibDayBounds(yesterdayWib));
      if (yesterdayInv) metrics.invoices.yesterday = yesterdayInv;
      const thisMonthInv = invRange(wibMonthBounds(todayWib));
      if (thisMonthInv) metrics.invoices.thisMonth = thisMonthInv;

      const _split = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
      metrics.invoices.unpaid = { count: _split.dueCount, total: _split.dueAmount };
      metrics.invoices.unpaidFuture = { count: _split.futureCount, total: _split.futureAmount };
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal query invoice: ${err.message}`);
    }

    // 2. PENJUALAN VOUCHER HOTSPOT — sumber yang sama dengan web/APK/NOC:
    // seller + publik tercatat + aktivasi Mikhmon belum tercatat.
    // Nominal hanya metrik internal; pesan briefing ke pegawai tetap
    // tanpa nominal keuangan, cukup jumlah transaksi dan stok.
    try {
      // Satu fetch report Mikhmon saja (TANPA stok 7 ribuan user
      // hotspot: stok sisa tidak masuk briefing seller kata Imam,
      // menariknya hanya menambah risiko timeout -> belum terbaca).
      // Cache 30 detik dipakai bersama Dashboard/APK/NOC/laporan.
      const voucherSource = await Promise.race([
        require('./voucherOmzetService')
          .getVoucherSourceSummary({ includeStock: false }),
        new Promise(r => setTimeout(() => r(null), 25000))
      ]);
      if (voucherSource && voucherSource.omzet) {
        metrics.vouchers.today = {
          count: voucherSource.omzet.today.count,
          total: voucherSource.omzet.today.amount
        };
        metrics.vouchers.yesterday = {
          count: voucherSource.omzet.yesterday.count,
          total: voucherSource.omzet.yesterday.amount
        };
        metrics.vouchers.thisMonth = {
          count: voucherSource.omzet.month.count,
          total: voucherSource.omzet.month.amount
        };
        metrics.vouchers.partial = voucherSource.omzet.partial;
        metrics.vouchers.partialLabel = voucherSource.omzet.partialLabel;
        metrics.vouchers.source = voucherSource.omzet.source;
        metrics.vouchers.bySeller = voucherSource.omzet.bySeller;
        metrics.vouchers.unmatched = voucherSource.omzet.unmatched;
        metrics.vouchers.unparsedActivations = voucherSource.omzet.unparsedActivations || 0;
        metrics.vouchers.reportAvailable = voucherSource.omzet.reportAvailable;
        metrics.vouchers.stock = voucherSource.stock;
        metrics.vouchers.stockAvailable = !!(voucherSource.stock
          && voucherSource.stock.available);
        metrics.vouchers.stockBySeller = voucherSource.stock
          ? voucherSource.stock.bySeller : null;
        metrics.vouchers.stockUnmatched = voucherSource.stock
          ? voucherSource.stock.unmatchedSellerStock : null;
      } else {
        metrics.vouchers.partial = true;
        metrics.vouchers.partialLabel =
          'aktivasi Mikhmon belum terbaca';
        metrics.vouchers.reportAvailable = false;
        metrics.vouchers.stockAvailable = false;
      }
    } catch (_) {
      metrics.vouchers.partial = true;
      metrics.vouchers.partialLabel = 'aktivasi Mikhmon belum terbaca';
      metrics.vouchers.reportAvailable = false;
      metrics.vouchers.stockAvailable = false;
    }

    // 3. KESEHATAN JARINGAN (PPPOE MIKROTIK & ONT ACS)
    try {
      const mt = require('./mikrotikService');
      const activeMap = await mt.getActivePppoeSessionsMap().catch(() => new Map());
      metrics.network.activePppoe = activeMap ? activeMap.size : 0;
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal cek PPPoE MikroTik: ${err.message}`);
    }

    try {
      // Sumber ONT yang benar = ACS terkonfigurasi yang sama dengan NOC
      // (ACS eksternal/additional/builtin aktif). Tabel acs_devices lokal
      // TIDAK dipakai: saat ACS eksternal (GobesNet-ACS-Rust) yang hidup,
      // baris lokal basi menghasilkan angka salah seperti ONT 0/4.
      const nocSvc = require('./nocService');
      const acs = await Promise.race([
        nocSvc.getAcsStatsFresh(),
        new Promise(r => setTimeout(() => r(null), 8000))
      ]);
      if (acs) {
        metrics.network.acsConfigured = !!acs.configured;
        metrics.network.acsAvailable = !!acs.available;
        metrics.network.acsPartial = !!acs.partial;
        metrics.network.totalAcs = acs.total || 0;
        metrics.network.onlineAcs = acs.online || 0;
        metrics.network.offlineAcs = Math.max(0, (acs.total || 0) - (acs.online || 0));
        metrics.network.criticalCount = acs.critical || 0;
        metrics.network.staleCritical = acs.staleCritical || 0;
        metrics.network.rxUnknown = acs.rxUnknown || 0;
        metrics.network.weakCount = acs.weak ?? acs.rxWeak ?? 0;
        metrics.network.losCount = acs.losCount || 0;
        metrics.network.losFresh = acs.losFresh || 0;
        metrics.network.redamanOk = Boolean(acs.redamanOk);
      }
    } catch (err) {
      logger.warn(`[MorningBriefing] Gagal analisis perangkat ACS: ${err.message}`);
    }

    try {
      const nocSvc = require('./nocService');
      const noc = await Promise.race([
        nocSvc.getNocData(null, false),
        new Promise(r => setTimeout(() => r(null), 8000))
      ]);
      if (noc && noc.acs) {
        metrics.network.offlineOnt = (Array.isArray(noc.acs.longestOffline)
          ? noc.acs.longestOffline : []).map(d => ({
            ...d,
            displayLabel: d.displayLabel || d.customerName ||
              (d.locationName ? `AP ${d.locationName}` : '') ||
              d.secretName || 'Belum cocok akun PPPoE'
          }));
        metrics.network.offlineOntTotal = noc.acs.longestOfflineTotal ??
          metrics.network.offlineOnt.length;
        // Hanya kritis/LOS SEGAR yang jadi daftar briefing; yang
        // basi disebut terpisah sebagai staleCritical, tidak
        // menggelembungkan hitungan kritis (worstRxTotal lama
        // mencampur segar+basi).
        const freshWorst = Array.isArray(noc.acs.worstRxFresh)
          ? noc.acs.worstRxFresh
          : (Array.isArray(noc.acs.worstRx) ? noc.acs.worstRx : [])
              .filter(d => d && d.fresh !== false);
        metrics.network.criticalOptical = freshWorst
          .filter(d => d && (d.los || d.rx === 'LOS' ||
            (d.rx !== null && d.rx !== undefined &&
             Number.isFinite(Number(d.rx)) && Number(d.rx) <= -27)))
          .map(d => ({
            ...d,
            displayLabel: d.displayLabel || d.customerName ||
              (d.locationName ? `AP ${d.locationName}` : '') ||
              d.secretName || 'Belum cocok akun PPPoE',
            rx: (d.los || d.rx === 'LOS') ? 'LOS' : Number(d.rx)
          }));
        if (noc.acs.critical !== undefined && noc.acs.critical !== null) {
          metrics.network.criticalCount = noc.acs.critical;
        }
        metrics.network.weakCount = noc.acs.weak ?? noc.acs.rxWeak ??
          metrics.network.weakCount;
        metrics.network.losCount = noc.acs.losCount ?? metrics.network.losCount;
        metrics.network.losFresh = noc.acs.losFresh ?? metrics.network.losFresh;
        metrics.network.redamanOk = Boolean(noc.acs.redamanOk);
        // Alert port/PON dari alerts[] server yang sama dengan NOC.
        metrics.network.nocAlerts = (Array.isArray(noc.alerts) ? noc.alerts : [])
          .filter(a => ['interface-down', 'pon-full', 'pon-near',
            'pon-stale', 'pon-partial'].includes(a.type));
      }
      if (noc && noc.clients && noc.clients.categories) {
        metrics.network.categories = noc.clients.categories;
        if (noc.clients.pppoe && noc.clients.pppoe.active !== null) {
          metrics.network.activePppoe = noc.clients.pppoe.active;
        }
      }
    } catch (_) {}

    // 4. KEAMANAN & WATCHDOG
    try {
      const securityWatchdog = require('./securityWatchdogService');
      const secStatus = await securityWatchdog.getDetailedSecurityStatus().catch(() => ({}));
      metrics.security.autoBlock = secStatus.policy ? secStatus.policy.autoBlockEnabled : require('../utils/backupSchedule').parseBooleanSetting(getSetting('security_auto_block_enabled', true), true); // Audit44 #2
      metrics.security.blockedIps = secStatus.mikrotikBlockedIps ? secStatus.mikrotikBlockedIps.length : 0;
      metrics.security.blockedMacs = secStatus.mikrotikBlockedMacs ? secStatus.mikrotikBlockedMacs.length : 0;

      const attacks24h = db.prepare(`
        SELECT COUNT(*) as count 
        FROM audit_trail 
        WHERE action LIKE '%BRUTE_FORCE%' AND created_at >= datetime('now', '-24 hours')
      `).get();
      metrics.security.attacksLast24h = attacks24h ? attacks24h.count : 0;
    } catch (_) {}

    // 5. TIKET KOMPLAIN & GANGGUAN
    try {
      const openTix = db.prepare(`
        SELECT t.id, t.subject, t.status, COALESCE(c.name, 'Umum') as customer_name
        FROM tickets t
        LEFT JOIN customers c ON t.customer_id = c.id
        WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status, ''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('open', 'in_progress', 'pending')
        ORDER BY t.created_at DESC LIMIT 5
      `).all() || [];

      const totalOpenTix = db.prepare(`
        SELECT COUNT(*) as count FROM tickets WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status, ''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('open', 'in_progress', 'pending')
      `).get();

      metrics.tickets.openCount = totalOpenTix ? totalOpenTix.count : 0;
      metrics.tickets.sampleTickets = openTix;
    } catch (_) {}

    try {
      const c = db.prepare(`SELECT COUNT(*) total, SUM(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('active','aktif')) active, SUM(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('suspended','isolated','isolir','terisolir','ditangguhkan')) suspended FROM customers`).get(); // Audit44 #7 alias status
      if (c) metrics.customers = { total: c.total||0, active: c.active||0, suspended: c.suspended||0 };
      // Kemarin = tanggal WIB eksplisit (Audit34 #10), bukan
      // localtime zona OS server yang bisa UTC.
      const yb = wibDayBounds(addDaysDateString(
        jakartaDateString(), -1));
      metrics.tickets.closedYesterday =
        countClosedYesterday(db, yb.start, yb.end);
      const nc = db.prepare(`SELECT COUNT(*) count FROM customers WHERE created_at >= ? AND created_at < ?`).get(yb.start, yb.end); metrics.newYesterday = nc ? nc.count : 0;
      try { const mmdd = new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Jakarta'}).slice(5); metrics.birthdays = db.prepare("SELECT name,birth_date FROM customers WHERE substr(birth_date,6,5)=? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('active','aktif')").all(mmdd); } catch(e) { metrics.birthdays = []; }
      try {
        const todayWib = new Date().toLocaleDateString('en-CA',
          { timeZone: 'Asia/Jakarta' });
        metrics.attendanceToday = queryAttendanceToday(db, todayWib);
      } catch (_) { metrics.attendanceToday = null; }
    } catch (_) {}
    try {
      const oltSvc = require('./oltService');
      const all = await Promise.race([oltSvc.getAllOltsStats(true), new Promise(r=>setTimeout(()=>r(null),8000))]);
      // getAllOltsStats mengembalikan OBJEK agregat (bukan array): dulu
      // all[0] selalu undefined sehingga baris ONU OLT tidak pernah tampil
      // di briefing dan selisih ACS vs OLT tidak bisa dijelaskan.
      const o = Array.isArray(all) ? all[0] : all;
      if (o && Array.isArray(o.olts_summary) && o.olts_summary.length) {
        const pon={}; (o.onus||[]).forEach(u=>{const k=u.pon_port||u.port||'?'; pon[k]=(pon[k]||0)+(u.status==='online'||u.online?1:0)});
        // total null = belum terbaca (bukan 0 ONU).
        metrics.olt={total:o.onus_total ?? null,online:o.onus_online ?? null,offline:o.onus_offline ?? null,weak:o.onus_weak,pon,partial:Boolean(o.partial),stale:Boolean(o.stale)};
      }
    } catch (_) {}
    try {
      const os = require('os'); const fs = require('fs');
      metrics.system.cpuLoad = os.loadavg()[0].toFixed(2);
      const _hm = require('../utils/hostMemory').getHostMemory();
      metrics.system.ramUsed = (_hm.percent === null ? 'belum terbaca' : Math.round(_hm.percent) + '%');
      const st = fs.statfsSync('/'); metrics.system.diskUsed = Math.round((1 - st.bavail/st.blocks)*100) + '%';
    } catch (_) {}
    return metrics;
  }

  /**
   * Format metrik menjadi pesan Markdown Telegram yang rapi dan elegan
   */
  formatBriefingMessage(m, recipient = {}) {
    const tz = getSetting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta';
    const now = new Date();
    const dateStr = now.toLocaleDateString('id-ID', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const timeStr = now.toLocaleTimeString('id-ID', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).replace('.', ':');
    const problem = (m.network.acsConfigured && !m.network.acsAvailable) || (m.network.offlineAcs > 0) || ((m.network.criticalCount || m.network.criticalOptical.length) > 0) || ((m.network.weakCount || 0) > 0) || ((m.network.nocAlerts || []).length > 0) || (m.olt && m.olt.offline > 0);
    // Slot eksplisit dari cron menang atas jam berjalan:
    // briefing pagi yang terlambat jalan siang tetap pagi
    // (Audit34 #7), bukan berubah jadi sore.
    const sore = (recipient.slotName || recipient.slot)
      ? normalizeBriefingSlot44(recipient.slotName || recipient.slot) === 'sore'
      : Number(now.toLocaleString('en-US',{timeZone:tz,hour:'numeric',hour12:false})) >= 12;
    // Format rapi (Imam 26 Des): kondisi, jaringan ringkas
    // satu angka satu tempat, pelanggan, tunggakan saja
    // (pemasukan/omzet perusahaan DIHAPUS total dari briefing
    // WA+popup, privasi perusahaan), tugas, sistem, prioritas.
    // Angka dobel dibuang: transaksi/stok voucher, total user,
    // ONT belum dikonfigurasi, RX kritis 0.
    const roleEarly = String(recipient.role || 'teknisi').toLowerCase();
    const isAdminEarly = ['admin', 'owner', 'noc'].includes(roleEarly);
    const cust = m.customers || {};
    let msg = `${sore ? '🌇' : '☀️'} *BRIEFING ${sore ? 'SORE' : 'PAGI'} — GOBES NET*\n${dateStr} | ${timeStr} WIB\n${problem ? '🟡 *KONDISI: PERLU PERHATIAN*' : '🟢 *KONDISI: NORMAL*'}\n\n`;
    const cat = m.network.categories || {};
    msg += `📡 *JARINGAN*\n`;
    msg += cat.apVoucher && cat.apVoucher.available
      ? `• AP Voucher: *${cat.apVoucher.online}/${cat.apVoucher.enabled} online*${cat.voucherUsersOnline === null || cat.voucherUsersOnline === undefined ? '' : ` | user online *${cat.voucherUsersOnline}*`}\n`
      : `• AP Voucher: *belum terbaca*\n`;
    msg += cat.pppoeSecrets && cat.pppoeSecrets.enabled !== null && cat.pppoeSecrets.enabled !== undefined
      ? `• Secret PPPoE: *${cat.pppoeSecrets.online}/${cat.pppoeSecrets.enabled} online*\n`
      : `• Secret PPPoE: *${m.network.activePppoe} online*\n`;
    if (m.olt && m.olt.total !== null && m.olt.total !== undefined) {
      msg += `• ONU: *${m.olt.online}/${m.olt.total} online*${m.olt.weak ? ` | sinyal lemah *${m.olt.weak}*` : ''}${m.olt.stale ? ' (data terakhir)' : ''}\n`;
    } else if (m.network.acsConfigured && !m.network.acsAvailable) {
      msg += `• ONU: *belum terbaca (ACS belum terhubung)*\n`;
    } else if (m.network.acsAvailable) {
      msg += `• ONU: *${m.network.onlineAcs}/${m.network.totalAcs} online*${m.network.weakCount ? ` | sinyal lemah *${m.network.weakCount}*` : ''}\n`;
    }
    if ((m.network.criticalCount || 0) > 0) {
      msg += `• ⚠️ RX kritis/LOS segar: *${m.network.criticalCount}*${m.network.losFresh ? ` (LOS ${m.network.losFresh})` : ''}\n`;
      (m.network.criticalOptical || []).slice(0, 3).forEach((d, i) => {
        msg += `  ${i + 1}. ${d.customer || d.displayLabel || d.label || 'Belum cocok akun PPPoE'}: ${d.rx === 'LOS' ? '🔴 LOS' : d.rx + ' dBm'}\n`;
      });
    }
    (m.network.nocAlerts || []).slice(0, 3).forEach(a => { msg += `• ⚠️ ${a.message}\n`; });
    msg += `\n👥 *PELANGGAN*\n• Total *${cust.total ?? 0}* | aktif *${cust.active ?? 0}* | terisolir *${cust.suspended ?? 0}*\n• Pelanggan baru kemarin: *${m.newYesterday || 0}*\n`;
    if (isAdminEarly) {
      const rp = (n) => 'Rp' + Math.round(Number(n) || 0)
        .toLocaleString('id-ID');
      msg += `\n💰 *TUNGGAKAN*\n• Jatuh tempo: *${rp(m.invoices.unpaid.total)}* (${m.invoices.unpaid.count} tagihan)\n`;
    }
    msg += `\n🎫 *TUGAS HARI INI*\n• Tiket aktif: *${m.tickets.openCount}* | selesai kemarin: *${m.tickets.closedYesterday}*\n`;
    if (m.attendanceToday) msg += `• Absensi teknisi: *${m.attendanceToday.total} masuk* | *${m.attendanceToday.done} pulang*\n`;
    const ticketStatusLabel = { open: 'belum ditangani', in_progress: 'sedang dikerjakan', pending: 'menunggu', resolved: 'selesai', closed: 'ditutup' };
    (m.tickets.sampleTickets || []).slice(0, 3).forEach((t, i) => { msg += `${i + 1}. ${t.customer_name} — ${t.subject} (${ticketStatusLabel[String(t.status || '').toLowerCase()] || 'status tidak dikenal'})\n`; });
    msg += `\n🖥️ *SISTEM*\n• Server: CPU *${m.system.cpuLoad}* | RAM *${m.system.ramUsed}* | Disk *${m.system.diskUsed}*\n• Keamanan ${m.security.autoBlock ? 'aktif' : 'nonaktif'}, *${m.security.attacksLast24h} serangan* ditangkal 24 jam\n`;
    if (m.birthdays && m.birthdays.length) { msg += `\n🎂 *ULANG TAHUN HARI INI*\n`; m.birthdays.forEach(c => { msg += `• ${c.name}\n`; }); }
    msg += `\n📌 *PRIORITAS*\n${m.tickets.openCount ? '• Selesaikan tiket aktif\n' : '• Pantau jaringan, tidak ada tiket aktif\n'}${problem ? '• Tangani ONT/ONU offline dan RX kritis\n' : ''}`;
    msg += sore
      ? `\nTerima kasih atas kerja hari ini. Istirahat yang cukup, semoga besok jaringan tetap stabil. 🙏`
      : `\nSemoga hari ini lancar, jaringan stabil, dan semua pekerjaan selesai dengan baik. 🙏`;
    // Briefing pegawai (Owner/NOC/Teknisi) TANPA nominal keuangan:
    // saringan terakhir membuang baris Rp/omzet/saldo/tunggakan
    // walau metrik/format berubah di kemudian hari. Berlaku juga
    // untuk admin/owner: isi briefing memang tanpa nominal.
    const isAdminRole = ['admin', 'owner', 'noc']
      .includes(String(recipient.role || '').toLowerCase());
    const rincian = isAdminRole ? msg
      : moneyPolicy.stripMoneyFromBriefing(msg);
    // Sapaan penyemangat per peran (Imam): teknisi "Kak {nama}",
    // admin/owner sapaan sopan per peran. Template bisa diedit di
    // WhatsApp -> Templat Pesan; template lama ditambah sapaan
    // tanpa dobel oleh renderer.
    const role = String(recipient.role || 'teknisi').toLowerCase();
    const roleLabel = role === 'owner' ? 'Owner'
      : role === 'noc' ? 'NOC'
      : role === 'admin' ? 'Admin' : 'Teknisi';
    // Nama admin dari data pengguna bila ada (Audit33 #11):
    // recipient.name, lalu setting nama admin/owner/manajer.
    // Tanpa nama cukup "Kak", bukan "Kak Admin".
    const settingName = isAdminRole && recipient.name === undefined
      ? String(getSetting('admin_name', '') ||
          getSetting('owner_name', '') ||
          getSetting('company_manager', '') || '').trim()
      : '';
    const name = String(recipient.name || '').trim() || settingName ||
      (recipient.group ? 'Owner, NOC, dan Teknisi' : '');
    const templateKey = isAdminRole
      ? 'whatsapp_briefing_admin_message'
      : 'whatsapp_briefing_teknisi_message';
    const slotDate = slotDateTime(recipient.dateWib,
      normalizeBriefingSlot44(recipient.slotName || recipient.slot) ||
        (sore ? 'sore' : 'pagi'));
    try {
      return require('./whatsappService').renderCustomerTemplateMessage(
        templateKey, { nama: name, peran: roleLabel, rincian },
        { date: slotDate });
    } catch (_) {
      const greeting = require('../utils/ticketGreeting');
      return greeting.ensureCustomerMessage(rincian,
        { name, date: slotDate, context: isAdminRole ? 'briefing_admin'
          : 'briefing_teknisi' });
    }
  }

  /**
   * Menghasilkan teks briefing langsung
   */

  /**
   * Briefing seller: hanya data seller itu sendiri (penjualan
   * voucher sendiri, saldo sendiri). Query selalu agent_id = id
   * seller penerima; data seller/pelanggan lain tidak ikut.
   */
  sellerBriefingData(agentId, dateWib, metrics) {
    try {
      return mergeSellerBriefingData(querySellerBriefingData(db, agentId,
        dateWib || jakartaDateString()), metrics, agentId, dateWib || jakartaDateString());
    } catch (_) {
      // Audit akhir WA: query gagal = belum terbaca, bukan 0.
      return { balance: null, todayCount: null, todaySell: null,
        yesterdayCount: null, yesterdaySell: null,
        monthCount: null, monthSell: null };
    }
  }

  formatSellerBriefing(seller, slotName, dateWib, metrics) {
    const d = this.sellerBriefingData(seller.id, dateWib, metrics);
    const rp = (n) => n === null || n === undefined ||
        !Number.isFinite(Number(n)) ? 'belum terbaca'
      : 'Rp' + Math.round(Number(n)).toLocaleString('id-ID');
    const cnt = (n) => n === null || n === undefined ||
        !Number.isFinite(Number(n)) ? 'belum terbaca'
      : String(Math.max(0, Number(n)));
    // Contoh persis persetujuan Imam 1 Jan: briefing seller hanya
    // penjualan sehari gabungan Mikhmon+Billing (satu MikroTik,
    // nama seller sama di comment) + saldo aplikasi. Tanpa stok
    // sisa, tanpa rincian fisik/aplikasi terpisah. Report Mikhmon
    // belum terbaca = belum terbaca, bukan 0 palsu.
    const salesLine = (label, total, reversal, belumCocok) =>
      (total === null || total === undefined ||
        !Number.isFinite(Number(total)))
        ? `${label}: belum terbaca (report Mikhmon belum terbaca; ` +
          'bukan berarti 0 voucher)'
        : `${label}: ${cnt(total)} voucher` +
          (Number(reversal) > 0
            ? ` (sudah dikurangi ${Number(reversal)} pembatalan/reversal tercatat)`
            : '') +
          // Aktivasi yang belum cocok nama seller / baris report
          // rusak tidak boleh hilang diam-diam di balik angka
          // yang tampak lengkap (termasuk 0).
          (Number(belumCocok) > 0
            ? ` (belum termasuk ${Number(belumCocok)} aktivasi ` +
              'yang belum cocok nama seller/belum terbaca)'
            : '');
    const sore = normalizeBriefingSlot44(slotName) === 'sore';
    const nama = String(seller.name || '').trim();
    if (sore) {
      const penjualan = d.physicalAvailable ? d.todayCount : null;
      return [
        `Assalamualaikum, selamat malam Kak ${nama}.`,
        'Ini pesan sistem Billing Gobes Net.',
        '',
        'BRIEFING MALAM SELLER — GOBES NET',
        salesLine('Penjualan voucher hari ini', penjualan,
          d.todayReversal,
          Number(d.todayUnmatched || 0) + Number(d.unparsedActivations || 0)),
        `Saldo aplikasi Kakak: ${rp(d.balance)}`,
        '',
        'Catatan: penjualan sudah termasuk voucher Mikhmon dan Billing.',
        '',
        'Terima kasih sudah menjadi mitra Gobes Net, selamat beristirahat.',
        'Salam, Tim Gobes Net'
      ].join('\n');
    }
    const penjualan = d.physicalAvailable ? d.yesterdayCount : null;
    return [
      'Ini pesan sistem Billing Gobes Net.',
      '',
      `Assalamualaikum, selamat pagi Kak ${nama}.`,
      'Pagi baru, rezeki baru. Semangat berjualan hari ini, semoga laris manis dan berkah. Terima kasih sudah menjadi mitra Gobes Net, Kakak bagian penting dari kami.',
      '',
      'BRIEFING PAGI SELLER — GOBES NET',
      salesLine('Penjualan voucher kemarin', penjualan,
        d.yesterdayReversal,
        Number(d.yesterdayUnmatched || 0) + Number(d.unparsedActivations || 0)),
      `Saldo aplikasi Kakak: ${rp(d.balance)}`,
      '',
      'Catatan: penjualan sudah termasuk voucher Mikhmon dan Billing.',
      '',
      'Salam, Tim Gobes Net'
    ].join('\n');
  }

  techBriefingData(techId, dateWib, dbx) {
    try {
      return queryTechBriefingData(dbx || db, techId,
        dateWib || jakartaDateString());
    } catch (_) {
      return { area: null, active: null, scheduledToday: null,
        doneToday: null, areaOpen: null, attendance: null,
        activeCount: null, scheduledTodayCount: null,
        doneTodayCount: null, areaOpenCount: null,
        overdue: null, overdueCount: null };
    }
  }
  formatTechBriefing(tech, slotName, dateWib, metrics, dbx) {
    const d = this.techBriefingData(tech.id, dateWib, dbx);
    const sore = normalizeBriefingSlot44(slotName) === 'sore';
    const nama = String(tech.name || '').trim();
    // Angka UTUH dari COUNT server, bukan panjang daftar tampil
    // yang terpotong (anomali 31 Des).
    const cnt = (total, arr) => total !== null && total !== undefined
      ? String(total)
      : arr === null || arr === undefined
        ? 'belum terbaca' : String(arr.length);
    const statusKey = (s) => String(s || '').trim()
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
      .replace(/[\s\-.\/]+/g, '_');
    const label = {};
    for (const s of TECH_OPEN_STATUS) label[s] = 'belum ditangani';
    for (const s of TECH_PROGRESS_STATUS) label[s] = 'sedang dikerjakan';
    for (const s of TECH_PENDING_STATUS) label[s] = 'menunggu';
    const list = (arr, total, max = 5) => {
      const shown = (arr || []).slice(0, max);
      const lines = shown.map((t, i) =>
        `${i + 1}. ${t.customer_name} — ${t.subject}` +
        (label[statusKey(t.status)]
          ? ` (${label[statusKey(t.status)]})` : ''));
      const rest = (total !== null && total !== undefined
        ? Number(total) : (arr || []).length) - shown.length;
      if (rest > 0) lines.push(`…dan ${rest} tugas lain di aplikasi teknisi.`);
      return lines.join('\n');
    };
    const att = d.attendance;
    const pukul = (t) => t ? ` pukul ${t} WIB` : '';
    const absen = !att ? 'belum terbaca'
      : att.openSince
        ? `sesi ${att.openSince} belum absen pulang`
        : att.checkedOutToday
          ? `sudah absen pulang${pukul(att.checkOutTime)}`
          : att.checkedInToday
            ? (sore ? 'sudah absen masuk, belum absen pulang'
              : `sudah absen masuk${pukul(att.checkInTime)}`)
            : 'belum absen masuk';
    const net = (metrics && metrics.network) || {};
    const areaOpenTotal = d.areaOpenCount !== null &&
        d.areaOpenCount !== undefined
      ? d.areaOpenCount
      : d.areaOpen ? d.areaOpen.length : null;
    const gangguan = areaOpenTotal === null
      ? 'belum terbaca'
      : areaOpenTotal > 0
        ? `${areaOpenTotal} tiket belum ada teknisi`
        : (net.criticalCount || 0) > 0
          ? `${net.criticalCount} RX kritis`
          : 'tidak ada RX kritis';
    const overdueLine = d.overdueCount
      ? `Tugas tertunggak dari hari sebelumnya: ${d.overdueCount} tugas`
      : null;
    const kondisiRaw = techNetworkCondition(metrics);
    const kondisi = kondisiRaw === 'NORMAL' ? 'normal'
      : kondisiRaw === 'belum terbaca' ? 'belum terbaca'
      : 'perlu perhatian';
    if (sore) {
      return [
        'Ini pesan sistem Billing Gobes Net.',
        '',
        `Assalamualaikum, selamat sore Kak ${nama}.`,
        'Terima kasih atas kerja keras Kakak hari ini.',
        '',
        'BRIEFING SORE TEKNISI — GOBES NET',
        `Tugas Kakak selesai hari ini: ${cnt(d.doneTodayCount, d.doneToday)} tugas`,
        ...(d.doneToday && d.doneToday.length
          ? [list(d.doneToday, d.doneTodayCount)] : []),
        `Sisa tugas Kakak: ${cnt(d.activeCount, d.active)} tugas`,
        ...(overdueLine ? [overdueLine] : []),
        ...(d.overdue && d.overdue.length
          ? [list(d.overdue, d.overdueCount)] : []),
        ...(d.active && d.active.length && !d.overdueCount
          ? [list(d.active, d.activeCount)] : []),
        `Absensi Kakak: ${absen}`,
        `Gangguan wilayah Kakak: ${gangguan}`,
        `Kondisi jaringan: ${kondisi}`,
        '',
        'Jangan lupa absen pulang di aplikasi teknisi. Istirahat yang cukup.',
        'Salam, Tim Gobes Net'
      ].join('\n');
    }
    const hariIni = d.scheduledToday && d.scheduledToday.length
      ? d.scheduledToday : d.active;
    const hariIniCount = d.scheduledTodayCount
      ? d.scheduledTodayCount : d.activeCount;
    return [
      'Ini pesan sistem Billing Gobes Net.',
      '',
      `Assalamualaikum, selamat pagi Kak ${nama}.`,
      'Semangat bekerja hari ini, jaga keselamatan dan kesehatan.',
      '',
      'BRIEFING PAGI TEKNISI — GOBES NET',
      `Absensi Kakak: ${absen}`,
      `Total tugas aktif Kakak: ${cnt(d.activeCount, d.active)} tugas`,
      `Tugas Kakak hari ini: ${cnt(hariIniCount, hariIni)} tugas`,
      ...(hariIni && hariIni.length
        ? [list(hariIni, hariIniCount)] : []),
      ...(overdueLine ? [overdueLine] : []),
      ...(d.overdue && d.overdue.length
        ? [list(d.overdue, d.overdueCount)] : []),
      `Gangguan wilayah Kakak: ${gangguan}`,
      `Kondisi jaringan: ${kondisi}`,
      '',
      'Buka aplikasi teknisi untuk absen dan melihat tugas.',
      'Salam, Tim Gobes Net'
    ].join('\n');
  }
  async getFormattedBriefing(recipient = {}) {
    const metrics = await this.collectBriefingMetrics();
    return this.formatBriefingMessage(metrics, recipient);
  }

  /**
   * Mengirim briefing pagi 07.30 + sore admin/teknisi 17.00,
   * seller sore khusus 20.00 (Imam 25 Des):
   * ADMIN formal ringkas tunggakan saja, TEKNISI penyemangat tanpa
   * nominal, SELLER penyemangat jualan data sendiri. Saluran:
   * WA + popup aplikasi per peran (admin juga) + Telegram admin
   * tetap. Anti-dobel persisten per peran+pengguna+tanggal+
   * pagi/sore per saluran; retry/restart tidak dobel. WA lewat
   * waGuard existing (kategori briefing, jam tenang dihormati).
   */
  /**
   * opts (Audit34 #2/#7, cron kelompok uang): { slotName:
   * 'pagi'|'sore', dateWib: 'YYYY-MM-DD', metrics } slot
   * eksplisit menang atas jam berjalan (pagi terlambat tidak
   * jadi sore); metrik bersama dipakai apa adanya.
   * Injeksi uji: { db, sendWa, notify, recipients, techs,
   * sellers, nowMs, skipSoundbox }.
   */
  async sendMorningBriefing(opts = {}) {
    try {
      const dbx = opts.db || db;
      const nowMs = Number(opts.nowMs) || Date.now();
      const tz = getSetting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta';
      const channel = briefingChannel(new Date(nowMs), tz);
      const slotName = normalizeBriefingSlot44(opts.slotName) ||
        normalizeBriefingSlot44(opts.slot) ||
        (channel === 'telegram' ? 'sore' : 'pagi'); // Audit44 #7
      const onlyRoles = Array.isArray(opts.onlyRoles)
        ? opts.onlyRoles.map((r) => String(r).toLowerCase()) : null;
      const excludeRoles = Array.isArray(opts.excludeRoles)
        ? opts.excludeRoles.map((r) => String(r).toLowerCase()) : [];
      const roleWanted = (role) => {
        const r = String(role || '').toLowerCase();
        const group = ['owner','noc','admin'].includes(r) ? 'admin' : r;
        return (!onlyRoles || onlyRoles.includes(group) ||
          onlyRoles.includes(r)) && !excludeRoles.includes(group) &&
          !excludeRoles.includes(r);
      };
      const dateWib = /^\d{4}-\d{2}-\d{2}$/
          .test(String(opts.dateWib || ''))
        ? opts.dateWib : jakartaDateString(new Date(nowMs));
      logger.info(`[Briefing] Mempersiapkan briefing ${slotName} per peran (WA+popup+Telegram admin)...`);
      const metrics = opts.metrics ||
        await this.collectBriefingMetrics();
      const slot = `${dateWib} ${slotName === 'sore' ? '17:00' : '07:30'}`;
      let sent = 0, skipped = 0, held = 0, uncertain = 0;
      let failed = 0, settleFailed = 0;
      const recipientErrors = [];
      // Retry antrean held/failed slot sebelumnya dulu
      // (pause/batas pulih -> briefing tidak hilang).
      if (!opts._isRetry) {
        try {
          await this.retryPendingBriefings(opts);
        } catch (_) {}
      }

      const sendWhatsAppMessage = opts.sendWa ||
        require('./whatsappService').sendWhatsAppMessage;
      const adminNotify = opts.notify
        ? { notify: opts.notify }
        : require('./adminNotifyService');
      // Ringkasan popup khusus per peran (Audit33 #5): angka
      // kunci baris pertama, bukan potongan 6 baris sapaan.
      const { briefingPopupSummary } =
        require('../utils/notificationMatrix');

      // Penerima per peran. Satu nomor satu WA; peran tertinggi
      // menang (admin > teknisi > seller), nama dari data orangnya.
      const byPhone = new Map();
      // Satu nomor satu WA, peran tertinggi menang
      // (admin > teknisi > seller) apa pun urutan masuknya.
      // Nama TIDAK diwarisi dari peran lebih rendah: nomor
      // admin yang juga terdaftar seller/client (mis.
      // sellertest) tetap disapa sebagai admin, bukan nama
      // seller-nya (Imam 26 Des).
      const roleRank = (r) => ['owner', 'noc', 'admin']
          .includes(String(r || '').toLowerCase()) ? 3
        : ['teknisi', 'tech', 'technician']
          .includes(String(r || '').toLowerCase()) ? 2 : 1;
      const addRecipient = (rec) => {
        if (!rec.phone) return;
        const existing = byPhone.get(rec.phone);
        if (!existing) { byPhone.set(rec.phone, rec); return; }
        if (roleRank(rec.role) > roleRank(existing.role)) {
          byPhone.set(rec.phone, rec);
        }
      };
      const admins = getSetting('whatsapp_admin_numbers', []);
      const list = (Array.isArray(admins) ? admins
        : String(admins || '').split(/[,;\s]+/)).filter(Boolean);
      const targets = list.length ? list
        : [getSetting('admin_phone') || getSetting('company_phone')]
          .filter(Boolean);
      const ownerNums = new Set([getSetting('owner_phone'),
        getSetting('whatsapp_owner_number')].filter(Boolean)
        .map(normalizeWaNumber));
      const nocNums = new Set([].concat(getSetting('noc_phone') || [],
        getSetting('whatsapp_noc_numbers') || [])
        .flatMap((x) => String(x).split(/[,;\s]+/))
        .filter(Boolean).map(normalizeWaNumber));
      const adminSettingName = targets.length === 1
        ? String(getSetting('admin_name', '') ||
            getSetting('owner_name', '') ||
            getSetting('company_manager', '') || '').trim()
        : '';
      for (const phone of (Array.isArray(opts.recipients)
          ? [] : targets.map(normalizeWaNumber).filter(Boolean))) {
        addRecipient({ phone, name: adminSettingName,
          userKey: 'admin:' + phone,
          role: ownerNums.has(phone) ? 'owner'
            : nocNums.has(phone) ? 'noc' : 'admin' });
      }
      // Audit35 #1 FATAL: skema technicians TIDAK punya kolom
      // status (punya is_active); query lama error dan ditelan
      // daftar kosong sehingga popup/WA teknisi tidak pernah
      // dibuat. Audit35 #8: daftar popup = SEMUA teknisi aktif
      // (tanpa nomor tetap popup aplikasi), daftar WA hanya
      // yang bernomor (addRecipient menyaring phone kosong).
      // Error query penerima dicatat keras + dilaporkan di
      // hasil (recipientErrors/partial), tidak ditelan.
      let techs = Array.isArray(opts.techs) ? opts.techs : [];
      if (!Array.isArray(opts.techs)) {
        try {
          techs = dbx.prepare(`SELECT id, name, phone
            FROM technicians
            WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')`).all(); // Audit45 #4
        } catch (e) {
          recipientErrors.push('teknisi: ' + e.message);
          logger.error('[Briefing] Query penerima teknisi ' +
            'GAGAL, popup/WA teknisi tidak dibuat: ' + e.message);
        }
      }
      for (const t of techs) {
        addRecipient({ phone: normalizeWaNumber(t.phone),
          name: t.name || '', role: 'teknisi', techId: t.id,
          userKey: 'tech:' + t.id });
      }
      // Sama teknisi: popup seller semua aktif, WA bernomor saja.
      let sellers = Array.isArray(opts.sellers) ? opts.sellers : [];
      if (!Array.isArray(opts.sellers)) {
        try {
          sellers = dbx.prepare(`SELECT id, name, phone
            FROM agents
            WHERE LOWER(TRIM(COALESCE(is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t')`).all(); // Audit45 #4
        } catch (e) {
          recipientErrors.push('seller: ' + e.message);
          logger.error('[Briefing] Query penerima seller ' +
            'GAGAL, popup/WA seller tidak dibuat: ' + e.message);
        }
      }
      for (const a of sellers) {
        addRecipient({ phone: normalizeWaNumber(a.phone),
          name: a.name || '', role: 'seller', agentId: a.id,
          userKey: 'seller:' + a.id });
      }

      if (Array.isArray(opts.recipients)) {
        for (const rec of opts.recipients) addRecipient(rec);
      }
      const textFor = (rec) => rec.role === 'seller'
        ? this.formatSellerBriefing(
            { id: rec.agentId, name: rec.name }, slotName, dateWib, metrics)
        : ['teknisi','tech','technician'].includes(
            String(rec.role || '').toLowerCase())
          ? this.formatTechBriefing(
              { id: rec.techId, name: rec.name },
              slotName, dateWib, metrics, dbx)
          : this.formatBriefingMessage(metrics,
              { ...rec, slotName, dateWib });

      // Popup aplikasi per peran+pengguna (admin satu baris peran
      // admin; teknisi/seller per orang, payload pemilik wajib).
      const adminText = this.formatBriefingMessage(metrics,
        { role: 'admin', slotName, dateWib });
      try {
        const created = roleWanted('admin') && adminNotify.notify({
          dedupeKey: `briefing:admin:${dateWib}:${slotName}:popup`,
          telegramDedupeKey: `briefing-${slotName}:${dateWib}`,
          type: `briefing_admin_${slotName}`,
          severity: 'info', immediate: true,
          title: `${slotName === 'sore' ? '🌇' : '☀️'} Briefing ${slotName} Gobes Net`,
          body: briefingPopupSummary('admin', metrics, null, slotName),
          speech: `Briefing ${slotName} GobesNet sudah dibuat.`,
          payload: { slot, channel, date: dateWib, slotName,
            slotHour: slotName === 'sore' ? 17 : 7,
            tvActive: (() => { try {
              return require('./nocVoiceService')
                .tvActiveRecently(nowMs);
            } catch (_) { return false; } })() },
          telegramText: adminText
        });
        if (created) sent++; else skipped++;
      } catch (e) {
        failed++;
        logger.error('[Briefing] popup+Telegram admin gagal: ' + e.message);
      }
      for (const t of techs) {
        if (!roleWanted('teknisi')) break;
        try {
          const created = adminNotify.notify({
            dedupeKey: `briefing:tech:${t.id}:${dateWib}:${slotName}:popup`,
            type: `briefing_tech_${slotName}`,
            severity: 'info', telegram: false,
            title: `${slotName === 'sore' ? '🌇' : '☀️'} Briefing ${slotName} Teknisi`,
            body: this.formatTechBriefing(
              { id: t.id, name: t.name }, slotName, dateWib,
              metrics, dbx),
            speech: `Briefing ${slotName} teknisi sudah dibuat.`,
            payload: { technicianId: t.id, date: dateWib, slotName, slotHour: slotName === 'sore' ? 17 : 7 }
          });
          if (created) sent++; else skipped++;
        } catch (e) {
          failed++;
          logger.error('[Briefing] popup penerima gagal: ' +
            e.message);
        }
      }
      for (const a of sellers) {
        if (!roleWanted('seller')) break;
        try {
          const created = adminNotify.notify({
            dedupeKey: `briefing:seller:${a.id}:${dateWib}:${slotName}:popup`,
            type: `briefing_seller_${slotName}`,
            severity: 'info', telegram: false,
            title: slotName === 'sore'
              ? '🌙 Briefing malam Seller (20.00 WIB)'
              : '☀️ Briefing pagi Seller',
            body: this.formatSellerBriefing(
              { id: a.id, name: a.name }, slotName, dateWib, metrics),
            speech: slotName === 'sore'
              ? 'Briefing malam seller sudah dibuat.'
              : 'Briefing pagi seller sudah dibuat.',
            payload: { agentId: a.id, date: dateWib, slotName, slotHour: slotName === 'sore' ? 20 : 7 }
          });
          if (created) sent++; else skipped++;
        } catch (e) {
          failed++;
          logger.error('[Briefing] popup penerima gagal: ' +
            e.message);
        }
      }

      // WA pagi + sore semua peran, claim persisten
      // pending/sent/uncertain/held (Audit34 #7).
      const waGuard = require('../utils/waGuard');
      // Jendela retry per peran: sore melewati jam tenang sampai
      // 07.15 WIB besok (seller 20.00 tidak hilang kena jam tenang).
      const expiresAtFor = (role) =>
        briefingExpiresAt(dateWib, slotName, role);
      for (const rec of byPhone.values()) {
        if (!roleWanted(rec.role)) continue;
        const dedupeKey =
          `briefing:${rec.userKey}:${dateWib}:${slotName}:whatsapp`;
        const text = textFor(rec);
        const claim = claimBriefing(dbx, dedupeKey, {
          phone: rec.phone, text, role: rec.role,
          slotName, dateWib, expiresAt: expiresAtFor(rec.role) }, nowMs);
        if (claim.action !== 'send') {
          if (claim.action === 'skip-backoff') {
            // Masih antre held/failed, belum waktunya retry:
            // bukan terkirim, bukan gagal baru.
            held++;
          } else if (claim.action === 'store-error') {
            failed++;
            logger.error('[Briefing] Claim WA tidak tersimpan; ' +
              'kiriman ditahan agar tidak dobel.');
          } else {
            skipped++;
            if (claim.action === 'skip-uncertain') uncertain++;
          }
          continue;
        }
        // Audit35 #3: settle hasil sebenarnya diperiksa.
        const settle = (status, reason) => {
          if (!settleBriefing(dbx, dedupeKey, status, reason,
              nowMs)) {
            settleFailed++;
            logger.error('[Briefing] Settle ' + status +
              ' briefing tidak tersimpan; status persisten ' +
              'tidak terbukti, periksa penyimpanan.');
            return false;
          }
          return true;
        };
        try {
          const r = await sendWhatsAppMessage(rec.phone, text,
            { category: 'briefing', dedupeKey });
          if (!r || r.sent !== true) {
            throw new Error('WA briefing belum terbukti terkirim');
          }
          settle('sent', null);
          sent++;
        } catch (e) {
          if (waGuard.isHeldError(e)) {
            // Ditahan pause/batas/jam tenang: terbukti belum
            // terkirim -> antre persisten, retry saat pulih.
            settle('held', e.heldReason || e.message);
            held++;
            this._scheduleBriefingRetry(opts);
          } else if (waGuard.isUncertainError(e)) {
            settle('uncertain', e.message);
            uncertain++;
          } else {
            settle('failed', e.message);
            failed++;
            this._scheduleBriefingRetry(opts);
          }
          logger.warn(`[Briefing] Gagal WA briefing ${slotName} ${rec.role}: ${e.message}`);
        }
      }
      if (skipped) logger.info(`[Briefing] ${skipped} salinan dilewati: briefing ${slotName} ${dateWib} sudah terkirim (dedupe).`);
      if (held) logger.warn(`[Briefing] ${held} WA briefing ditahan penjaga; antre persisten, retry otomatis saat pulih.`);
      if (uncertain) logger.warn(`[Briefing] ${uncertain} WA briefing hasil tidak pasti; tidak dikirim ulang membabi buta, periksa manual.`);
      if (failed || recipientErrors.length) {
        logger.error(`[Briefing] Briefing ${slotName} SEBAGIAN GAGAL: ${failed} gagal, penerima error: ${recipientErrors.join('; ') || '-'}.`);
      }
      if (sent) logger.info(`[Briefing] Briefing ${slotName} terkirim/terantre (${sent} salinan WA+popup).`);
      else if (skipped && !held && !failed && !uncertain &&
          !recipientErrors.length) {
        logger.info(`[Briefing] Briefing ${slotName} sudah terkirim sebelumnya (dedupe), tidak dikirim ulang.`);
      } else if (!held) {
        logger.warn(`[Briefing] Briefing ${slotName} gagal terkirim.`);
      }

      try {
        if (opts.skipSoundbox) throw new Error('skip');
        // Audit35 #13: semua skipped dedupe (sent 0) BUKAN
        // gagal: briefing sudah terkirim sebelumnya, jangan
        // peringatan palsu "gagal dikirim". Held = ditahan
        // antre; gagal nyata/uncertain/penerima error saja
        // yang disebut gagal/perlu periksa.
        const speechText = (failed || recipientErrors.length)
          ? `Briefing ${slotName} GobesNet sebagian gagal dikirim; periksa koneksi WhatsApp, Telegram, dan data penerima.`
          : uncertain
            ? `Briefing ${slotName} GobesNet hasil pengirimannya tidak pasti; periksa manual agar tidak dobel.`
            : sent
              ? `Briefing ${slotName} GobesNet telah dikirim ke WhatsApp, Telegram admin, dan aplikasi per peran.`
              : held
                ? `Briefing ${slotName} GobesNet ditahan penjaga WhatsApp dan antre; akan dikirim otomatis saat pulih.`
                : skipped
                  ? `Briefing ${slotName} GobesNet sudah terkirim sebelumnya; tidak dikirim ulang agar tidak dobel.`
                  : `Briefing ${slotName} GobesNet gagal dikirim; periksa koneksi WhatsApp dan Telegram.`;
        const queueSoundbox = opts.soundbox ||
          require('./soundboxService').queueSoundboxEvent;
        queueSoundbox({
          type: 'morning_briefing',
          title: slotName === 'sore' ? 'Briefing Sore' : 'Morning Briefing',
          speechText,
          amount: 0,
          customerName: 'System'
        });
      } catch (_) {}

      const partial = failed > 0 || settleFailed > 0 ||
        recipientErrors.length > 0;
      return { ok: sent + skipped > 0, partial, sent, skipped,
        held, uncertain, failed, settleFailed, recipientErrors,
        slotName, dateWib, metrics };
    } catch (err) {
      logger.error(`[Briefing] Error eksekusi briefing: ${err.message}`);
      // Kontrak return selalu objek briefing (cron coalesce 17).
      const slotName = normalizeBriefingSlot44(opts.slotName) ||
        normalizeBriefingSlot44(opts.slot) || 'pagi'; // Audit44 #7
      return { ok: false, partial: true, sent: 0, skipped: 0, held: 0, uncertain: 0, failed: 1, settleFailed: 0, recipientErrors: [],
        slotName, dateWib: /^\d{4}-\d{2}-\d{2}$/.test(String(opts.dateWib || ''))
          ? opts.dateWib : jakartaDateString(new Date()),
        error: err.message };
    }
  }

  /** Jadwalkan retry held/failed (timer unref, satu saja).
   *  Audit35 #6: jeda mengikuti nextRetryAt backoff entry
   *  terdekat (dibatasi expiresAt di settle), bukan tetap
   *  5 menit yang berlomba dengan cron 15 menit. */
  _scheduleBriefingRetry(opts = {}) {
    if (this._briefingRetryTimer || opts._noTimer) return;
    let delayMs = 5 * 60 * 1000;
    try {
      const dbx = opts.db || db;
      const nowMs = Number(opts.nowMs) || Date.now();
      const dues = Object.values(briefingStore(dbx))
        .filter((e) => e && ['held', 'failed'].includes(normalizeBriefingStatus44(e.status)) &&
          Number(e.nextRetryAt) > nowMs)
        .map((e) => Number(e.nextRetryAt) - nowMs);
      if (dues.length) {
        delayMs = Math.min(...dues);
      }
    } catch (_) {}
    delayMs = Math.min(Math.max(delayMs, 1000), 60 * 60 * 1000);
    this._briefingRetryTimer = setTimeout(() => {
      this._briefingRetryTimer = null;
      this.retryPendingBriefings(opts).catch(() => {});
    }, delayMs);
    if (this._briefingRetryTimer.unref) {
      this._briefingRetryTimer.unref();
    }
  }

  /**
   * Retry antrean persisten held/failed yang masih dalam
   * jendela slot (Audit34 #7). Cron memanggil berkala; juga
   * dipanggil awal tiap briefing + timer backoff sesudah
   * held. Audit35 #6: mutex proses mencegah timer+cron
   * mengklaim entry yang sama bersamaan, dan claim
   * menghormati nextRetryAt backoff. Uncertain/pending-basi
   * tidak pernah dikirim ulang dari sini.
   */
  async retryPendingBriefings(opts = {}) {
    if (this._briefingRetryRunning) {
      return { retried: 0, sent: 0, held: 0, failed: 0,
        skipped: true, reason: 'retry briefing sedang berjalan' };
    }
    this._briefingRetryRunning = true;
    try {
      const dbx = opts.db || db;
      const nowMs = Number(opts.nowMs) || Date.now();
      let store;
      try { store = briefingStore(dbx); } catch (e) {
        logger.error('[Briefing] Baca antrean retry gagal: ' +
          e.message);
        return { retried: 0, sent: 0, held: 0, failed: 1,
          error: e.message };
      }
      const sendWhatsAppMessage = opts.sendWa ||
        require('./whatsappService').sendWhatsAppMessage;
      const waGuard = require('../utils/waGuard');
      let retried = 0, sentCount = 0, heldCount = 0;
      let failedCount = 0, settleFailed = 0, backoff = 0;
      for (const [dedupeKey, entry] of Object.entries(store)) {
        if (!entry || !['held', 'failed'].includes(normalizeBriefingStatus44(entry.status))) {
          continue;
        }
        if (!entry.phone || !entry.text) continue;
        // Entry lama (sebelum perbaikan) bisa memegang expiresAt
        // 02.00 yang memotong jam tenang: jendela sore dihitung
        // ulang dan yang lebih panjang menang, briefing seller
        // 20.00 yang masih antre tidak ikut kedaluwarsa.
        let rescuedExpiresAt = Math.max(
          Number(entry.expiresAt) || 0,
          briefingExpiresAt(entry.dateWib, entry.slotName,
            entry.role));
        // Entry seller/teknisi sore lama tidak dihidupkan
        // melewati akhir hari slot (teks basi "hari ini").
        if (['seller','teknisi','tech','technician']
            .includes(String(entry.role || '').toLowerCase()) &&
            normalizeBriefingSlot44(entry.slotName) === 'sore') {
          rescuedExpiresAt = Math.min(rescuedExpiresAt,
            briefingExpiresAt(entry.dateWib, entry.slotName,
              entry.role));
        }
        const claim = claimBriefing(dbx, dedupeKey, {
          phone: entry.phone, text: entry.text, role: entry.role,
          slotName: entry.slotName, dateWib: entry.dateWib,
          expiresAt: rescuedExpiresAt }, nowMs);
        if (claim.action === 'skip-backoff') { backoff++; continue; }
        if (claim.action !== 'send') continue;
        retried++;
        const settle = (status, reason) => {
          if (!settleBriefing(dbx, dedupeKey, status, reason,
              nowMs)) {
            settleFailed++;
            logger.error('[Briefing] Settle retry ' + status +
              ' tidak tersimpan.');
          }
        };
        try {
          const r = await sendWhatsAppMessage(entry.phone,
            entry.text, { category: 'briefing', dedupeKey });
          if (!r || r.sent !== true) {
            throw new Error('WA briefing belum terbukti terkirim');
          }
          settle('sent', null);
          sentCount++;
        } catch (e) {
          if (waGuard.isHeldError(e)) {
            settle('held', e.heldReason || e.message);
            heldCount++;
            this._scheduleBriefingRetry(opts);
          } else if (waGuard.isUncertainError(e)) {
            settle('uncertain', e.message);
            failedCount++;
          } else {
            settle('failed', e.message);
            failedCount++;
            this._scheduleBriefingRetry(opts);
          }
        }
      }
      if (retried) {
        logger.info(`[Briefing] Retry antrean WA: ${sentCount}/${retried} terkirim.`);
      }
      return { retried, sent: sentCount, held: heldCount,
        failed: failedCount, settleFailed, backoff };
    } finally {
      this._briefingRetryRunning = false;
    }
  }
}

module.exports = new MorningBriefingService();
module.exports._internals = { normalizeWaNumber, briefingSlot,
  briefingChannel, jakartaDateString, addDaysDateString,
  wibDayBounds, wibMonthBounds, querySellerBriefingData, mergeSellerBriefingData,
  countClosedYesterday, queryAttendanceToday,
  queryTechBriefingData, techNetworkCondition,
  slotDateTime, briefingExpiresAt, briefingQuietEndAt,
  claimBriefing, settleBriefing, briefingStore,
  normalizeBriefingSlot44, normalizeBriefingStatus44,
  saveBriefingStore, briefingNextRetryAt,
  BRIEFING_STORE_KEY, BRIEFING_MAX_ATTEMPTS, BRIEFING_WINDOW_MS };
