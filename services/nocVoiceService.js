'use strict';
/**
 * Data suara NOC TV (baca-saja) untuk APK Android TV.
 *
 * Satu sumber: angka jaringan/operasional diambil apa adanya dari
 * payload NOC yang sama dengan wallboard (nocService.getNocData,
 * yang di dalamnya memakai snapshot bersama Dashboard/NOC/APK) —
 * modul ini tidak menghitung ulang PPPoE/voucher/traffic/tiket dan
 * tidak menyentuh MikroTik. Satu-satunya bacaan tambahan adalah
 * SELECT tagihan PPPoE lunas (invoices status paid/lunas) untuk
 * pengumuman pembayaran + agregat 1 jam terakhir; logika
 * pembayaran tidak disentuh sama sekali (tanpa tulis apa pun).
 *
 * Teks suara (speechText) bersih dari IP/kode/simbol/angka mentah:
 * nominal dan hitungan diucapkan terbilang, nama pelanggan
 * dibersihkan dari IP/nomor/kode/simbol. Jam tenang 21.00-06.00
 * WIB ditandai server (quietHours.active + speak=false); APK
 * cukup menghormati tanda itu dan id anti-dobel tiap kejadian.
 */

const TIMEZONE = 'Asia/Jakarta';
const QUIET_START_HOUR = 21;
const QUIET_END_HOUR = 6;
const PAYMENT_FRESH_MS = 10 * 60 * 1000; // lebih tua = jangan dibunyikan susulan
const SUMMARY_STALE_MS = 3 * 60 * 1000; // snapshot NOC lebih tua = jangan dibunyikan
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
// Audit33 #12: bukti TV NOC aktif = poll endpoint suara ini
// segar (di memori proses; restart = belum terbukti, report HP
// tetap bunyi). Dipakai hourlyReportService agar suara admin
// HP senyap hanya bila TV terbukti aktif slot yang sama.
const TV_ACTIVE_WINDOW_MS = 5 * 60 * 1000;
let lastTvPollAt = 0;
function markTvPoll(now = Date.now()) {
  lastTvPollAt = Number(now) || Date.now();
  return lastTvPollAt;
}
function tvActiveRecently(now = Date.now(),
    windowMs = TV_ACTIVE_WINDOW_MS) {
  return lastTvPollAt > 0 && now - lastTvPollAt >= 0 &&
    now - lastTvPollAt <= windowMs;
}

// ── Waktu Asia/Jakarta ──────────────────────────────────────────
function jakartaParts(ms) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(ms)).reduce((a, p) => (a[p.type] = p.value, a), {});
  return {
    year: Number(parts.year), month: Number(parts.month),
    day: Number(parts.day), hour: Number(parts.hour) % 24,
    minute: Number(parts.minute), second: Number(parts.second)
  };
}
function pad2(n) { return String(n).padStart(2, '0'); }
// String waktu dinding Jakarta "YYYY-MM-DD HH:mm:ss" (format yang
// sama dengan paid_at di database, NOW_LOCAL) untuk perbandingan SQL.
function jakartaWallString(ms) {
  const p = jakartaParts(ms);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ` +
    `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}
function jakartaLabel(ms) {
  const p = jakartaParts(ms);
  return `${pad2(p.day)}/${pad2(p.month)}/${p.year} ` +
    `${pad2(p.hour)}.${pad2(p.minute)} WIB`;
}
// paid_at tersimpan sebagai waktu dinding lokal (NOW_LOCAL);
// tafsirkan sebagai Asia/Jakarta tanpa bergantung TZ proses server.
function parsePaidAtMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = String(value).trim();
  const naive = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!naive) {
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : null;
  }
  const wallAsUtc = Date.UTC(+naive[1], +naive[2] - 1, +naive[3],
    +naive[4], +naive[5], +(naive[6] || 0));
  const shown = jakartaParts(wallAsUtc);
  const shownAsUtc = Date.UTC(shown.year, shown.month - 1, shown.day,
    shown.hour, shown.minute, shown.second);
  return wallAsUtc - (shownAsUtc - wallAsUtc);
}
function isQuietHours(ms) {
  const h = jakartaParts(ms).hour;
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

// ── Terbilang & teks suara ──────────────────────────────────────
const BILANGAN = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam',
  'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];
function terbilang(n) {
  n = Math.floor(Number(n) || 0);
  if (n < 0) return 'minus ' + terbilang(Math.abs(n));
  if (n === 0) return 'nol';
  if (n < 12) return BILANGAN[n];
  if (n < 20) return terbilang(n - 10) + ' belas';
  if (n < 100) return terbilang(Math.floor(n / 10)) + ' puluh' +
    (n % 10 ? ' ' + terbilang(n % 10) : '');
  if (n < 200) return 'seratus' + (n - 100 ? ' ' + terbilang(n - 100) : '');
  if (n < 1000) return terbilang(Math.floor(n / 100)) + ' ratus' +
    (n % 100 ? ' ' + terbilang(n % 100) : '');
  if (n < 2000) return 'seribu' + (n - 1000 ? ' ' + terbilang(n - 1000) : '');
  if (n < 1000000) return terbilang(Math.floor(n / 1000)) + ' ribu' +
    (n % 1000 ? ' ' + terbilang(n % 1000) : '');
  if (n < 1000000000) return terbilang(Math.floor(n / 1000000)) + ' juta' +
    (n % 1000000 ? ' ' + terbilang(n % 1000000) : '');
  if (n < 1000000000000) return terbilang(Math.floor(n / 1000000000)) +
    ' miliar' + (n % 1000000000 ? ' ' + terbilang(n % 1000000000) : '');
  return terbilang(Math.floor(n / 1000000000000)) + ' triliun' +
    (n % 1000000000000 ? ' ' + terbilang(n % 1000000000000) : '');
}
function spokenRupiah(amount) {
  const n = Math.floor(Number(amount) || 0);
  return terbilang(Math.max(0, n)) + ' rupiah';
}
// Mbps satu desimal diucapkan kata: 12,5 -> "dua belas koma lima".
function spokenMbps(value) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return 'nol';
  const rounded = Math.round(v * 10) / 10;
  if (rounded <= 0) return 'kurang dari nol koma satu';
  const whole = Math.floor(rounded);
  const tenth = Math.round((rounded - whole) * 10);
  return terbilang(whole) + (tenth ? ' koma ' + terbilang(tenth) : '');
}

const SPEECH_CODE_WORDS = new Set(['odp', 'odc', 'olt', 'onu', 'ont', 'ap',
  'rt', 'rw', 'pon', 'vlan', 'pppoe', 'hotspot', 'voucher', 'qr', 'kode',
  'code', 'no', 'nomor', 'hp', 'wa', 'id', 'ip', 'mac', 'sn', 'user',
  'username', 'password']);
// Nama untuk diucapkan: buang IP/email/URL, token berkode (mengandung
// angka), kata kode jaringan, dan semua simbol. "BUDI 192.168.1.1
// ODP-04 #A1" -> "Budi". Kosong -> "pelanggan".
function sanitizeSpeechName(name) {
  const raw = String(name || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\S+@\S+/g, ' ')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?\b/g, ' ')
    .replace(/['’`]/g, '');
  const words = [];
  for (const token of raw.split(/\s+/)) {
    if (!token || /\d/.test(token)) continue; // token berkode/nomor
    for (const part of token.split(/[^A-Za-zÀ-ÖØ-öø-ÿ]+/)) {
      if (!part) continue;
      if (SPEECH_CODE_WORDS.has(part.toLowerCase())) continue;
      const word = part === part.toUpperCase() && part.length > 1
        ? part.charAt(0) + part.slice(1).toLowerCase()
        : part;
      words.push(word.slice(0, 20));
      if (words.length >= 4) break;
    }
    if (words.length >= 4) break;
  }
  return words.length ? words.join(' ') : 'pelanggan';
}

// ── Pembayaran PPPoE lunas ──────────────────────────────────────
function clampLimit(limit) {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, n);
}
// Id kejadian anti-dobel: stabil antar-poll/restart (bukan acak),
// unik per tagihan + waktu lunasnya. Tagihan yang dibatalkan lalu
// lunas lagi mendapat id baru karena paid_at berubah.
function paymentEventId(invoiceId, paidAtMs) {
  return `pppoe-payment-${invoiceId}-${paidAtMs}`;
}
function parsePaymentEventId(id) {
  const m = String(id || '').match(/^pppoe-payment-(\d+)-(\d+)$/);
  if (!m) return null;
  return { invoiceId: Number(m[1]), paidAtMs: Number(m[2]) };
}

function shapePayment(row, now, quiet) {
  const invoiceId = Number(row && (row.invoice_id ?? row.id));
  const paidAtMs = parsePaidAtMs(row && row.paid_at);
  if (!Number.isFinite(invoiceId) || invoiceId <= 0 || paidAtMs === null) {
    return null;
  }
  const amount = Math.max(0, Math.floor(Number(row.amount) || 0));
  const customerName = String(row.customer_name || '').trim().slice(0, 80) ||
    'Pelanggan';
  const speechName = sanitizeSpeechName(customerName);
  const ageMs = Math.max(0, now - paidAtMs);
  const fresh = paidAtMs - now <= 5 * 60 * 1000 && ageMs <= PAYMENT_FRESH_MS;
  return {
    id: paymentEventId(invoiceId, paidAtMs),
    type: 'pppoe-payment',
    customerName,
    speechName,
    amount,
    paidAt: new Date(paidAtMs).toISOString(),
    paidAtMs,
    paidAtLabel: jakartaLabel(paidAtMs),
    ageMs,
    fresh,
    // Bunyikan hanya pembayaran segar di luar jam tenang; yang
    // tertahan jam tenang tidak dibunyikan susulan pagi hari.
    speak: fresh && !quiet,
    speechText: 'Pembayaran PPPoE atas nama ' + speechName +
      (amount > 0 ? ' sebesar ' + spokenRupiah(amount) : '') +
      ' berhasil lunas.'
  };
}

// ── Ringkasan jam-an dari payload NOC yang sama ─────────────────
function numOrNull(v) {
  return v === null || v === undefined || v === '' ||
    !Number.isFinite(Number(v)) ? null : Number(v);
}

function buildSummary(nocData, paymentsLastHour, now, quiet) {
  const noc = nocData && typeof nocData === 'object' ? nocData : null;
  const clients = (noc && noc.clients) || {};
  const pppoeRaw = clients.pppoe || {};
  const voucherRaw = clients.hotspot || clients.voucher || {};
  const combined = noc && noc.traffic ? noc.traffic.combined : null;
  const operations = (noc && noc.operations) || {};

  const pppoeOnline = numOrNull(pppoeRaw.active);
  const pppoeOffline = numOrNull(pppoeRaw.offline);
  const pppoe = {
    online: pppoeOnline,
    offline: pppoeOffline,
    enabled: numOrNull(pppoeRaw.enabled),
    total: numOrNull(pppoeRaw.total),
    available: pppoeRaw.available === true &&
      pppoeOnline !== null && pppoeOffline !== null,
    stale: Boolean(pppoeRaw.stale)
  };
  const voucherOnline = numOrNull(voucherRaw.activeUsers);
  const voucher = {
    onlineUsers: voucherOnline,
    onlineSessions: numOrNull(voucherRaw.activeSessions),
    total: numOrNull(voucherRaw.total),
    available: voucherRaw.available === true && voucherOnline !== null,
    stale: Boolean(voucherRaw.stale)
  };
  const downloadMbps = combined ? numOrNull(combined.rxMbps) : null;
  const uploadMbps = combined ? numOrNull(combined.txMbps) : null;
  const trafficAvailable = Boolean(combined) &&
    combined.rateKnown !== false &&
    downloadMbps !== null && uploadMbps !== null;
  const traffic = {
    // RX gabungan = download, TX gabungan = upload (label NOC).
    downloadMbps: trafficAvailable ? downloadMbps : null,
    uploadMbps: trafficAvailable ? uploadMbps : null,
    available: trafficAvailable,
    complete: Boolean(combined && combined.complete),
    partial: trafficAvailable && !(combined && combined.complete),
    sampledAt: combined ? numOrNull(combined.sampledAt) : null
  };
  const openTickets = numOrNull(operations.openTickets);
  const tickets = {
    open: openTickets,
    stale24h: numOrNull(operations.staleTickets24h),
    available: openTickets !== null
  };
  const payHour = paymentsLastHour && typeof paymentsLastHour === 'object'
    ? {
      count: Math.max(0, Math.floor(Number(paymentsLastHour.count) || 0)),
      totalAmount: Math.max(0,
        Math.floor(Number(paymentsLastHour.totalAmount) || 0)),
      windowMinutes: 60,
      available: true
    }
    : { count: null, totalAmount: null, windowMinutes: 60, available: false };

  const nocTimestamp = noc ? numOrNull(noc.timestamp) : null;
  const nocAgeMs = nocTimestamp !== null
    ? Math.max(0, now - nocTimestamp) : null;
  const nocStale = nocAgeMs === null || nocAgeMs > SUMMARY_STALE_MS;

  const slotParts = jakartaParts(now);
  const sentences = [
    `Report jam ${pad2(slotParts.hour)}.00 WIB. Ringkasan jaringan Gobes Net.`];
  sentences.push(pppoe.available
    ? `PPPoE online ${terbilang(pppoe.online)} pelanggan, ` +
      `offline ${terbilang(pppoe.offline)} pelanggan.`
    : 'Data PPPoE belum terbaca.');
  sentences.push(voucher.available
    ? `User voucher online ${terbilang(voucher.onlineUsers)}.`
    : 'Data user voucher belum terbaca.');
  sentences.push(traffic.available
    ? `Traffic ${traffic.partial ? 'gabungan sebagian' : 'gabungan'} ` +
      `download ${spokenMbps(traffic.downloadMbps)} mega bit per detik, ` +
      `upload ${spokenMbps(traffic.uploadMbps)} mega bit per detik.`
    : 'Data traffic belum terbaca.');
  sentences.push(!tickets.available
    ? 'Data tiket belum terbaca.'
    : tickets.open > 0
      ? `Tiket terbuka ${terbilang(tickets.open)}.`
      : 'Tidak ada tiket terbuka.');
  sentences.push(!payHour.available
    ? 'Data pembayaran belum terbaca.'
    : payHour.count > 0
      ? `Pembayaran PPPoE lunas satu jam terakhir ` +
        `${terbilang(payHour.count)} pembayaran, total ` +
        `${spokenRupiah(payHour.totalAmount)}.`
      : 'Belum ada pembayaran PPPoE lunas dalam satu jam terakhir.');

  const p = jakartaParts(now);
  const anyAvailable = pppoe.available || voucher.available ||
    traffic.available || tickets.available || payHour.available;
  return {
    // Satu id per jam dinding Jakarta: APK membunyikan ringkasan
    // paling banyak sekali per id, walau poll berkali-kali.
    id: `noc-summary-${p.year}${pad2(p.month)}${pad2(p.day)}${pad2(p.hour)}`,
    // Slot sama persis report 1 jam HP (Audit33 #12).
    slotHour: p.hour,
    slotDate: `${p.year}-${pad2(p.month)}-${pad2(p.day)}`,
    generatedAt: now,
    snapshotId: noc && noc.snapshot ? (noc.snapshot.id || null) : null,
    nocTimestamp,
    nocAgeMs,
    nocStale,
    pppoe,
    voucher,
    traffic,
    tickets,
    paymentsLastHour: payHour,
    // Jangan bunyikan ringkasan basi/semua-belum-terbaca/jam
    // tenang. Umur slot sama report HP: hanya menit <30 slot
    // ini; TV yang baru menyala 07.45 tidak membunyikan
    // ringkasan slot 07.00 susulan (Audit33 #3/#12).
    speak: !quiet && !nocStale && anyAvailable && p.minute < 30,
    speechText: sentences.join(' ')
  };
}

/**
 * Rakit payload suara dari payload NOC + baris pembayaran yang
 * sudah dibaca. Murni (tanpa jaringan/DB) agar bisa diuji fixture.
 * payments terurut naik (urutan bunyi: lama -> baru).
 */
function buildNocVoicePayload(input = {}) {
  const now = Number.isFinite(Number(input.now)) && Number(input.now) > 0
    ? Number(input.now) : Date.now();
  const quiet = isQuietHours(now);
  const limit = clampLimit(input.limit);
  const after = parsePaymentEventId(input.afterId);

  const seen = new Set();
  const payments = [];
  for (const row of Array.isArray(input.paymentRows) ? input.paymentRows : []) {
    const shaped = shapePayment(row, now, quiet);
    if (!shaped || seen.has(shaped.id)) continue;
    if (after && (shaped.paidAtMs < after.paidAtMs ||
        (shaped.paidAtMs === after.paidAtMs &&
          Number(shaped.id.split('-')[2]) <= after.invoiceId))) {
      continue;
    }
    seen.add(shaped.id);
    payments.push(shaped);
  }
  payments.sort((a, b) => (a.paidAtMs - b.paidAtMs) ||
    a.id.localeCompare(b.id, undefined, { numeric: true }));
  const trimmed = after ? payments.slice(0, limit) : payments.slice(-limit);

  const summary = buildSummary(input.nocData, input.paymentsLastHour,
    now, quiet);
  const paymentsAvailable = input.paymentsAvailable !== false &&
    Boolean(input.paymentsLastHour);
  return {
    ok: Boolean(input.nocData) || paymentsAvailable,
    generatedAt: now,
    generatedAtIso: new Date(now).toISOString(),
    timezone: TIMEZONE,
    quietHours: {
      active: quiet,
      startHour: QUIET_START_HOUR,
      endHour: QUIET_END_HOUR,
      label: '21.00-06.00 WIB'
    },
    speechAllowed: !quiet,
    noc: {
      available: Boolean(input.nocData),
      online: Boolean(input.nocData && input.nocData.ok),
      timestamp: summary.nocTimestamp,
      ageMs: summary.nocAgeMs,
      stale: summary.nocStale,
      snapshotId: summary.snapshotId
    },
    paymentsAvailable,
    payments: trimmed,
    latestPaymentId: trimmed.length ? trimmed[trimmed.length - 1].id : null,
    summary
  };
}

const PAYMENT_SELECT = `
  SELECT i.id AS invoice_id, c.name AS customer_name,
         i.amount AS amount, i.paid_at AS paid_at
  FROM invoices i
  LEFT JOIN customers c ON c.id = i.customer_id
  WHERE LOWER(TRIM(COALESCE(i.status, ''))) IN ('paid', 'lunas')
    AND i.paid_at IS NOT NULL AND i.paid_at <= ?`;

/**
 * Ambil payload suara: payload NOC yang sama dengan wallboard
 * (cache/snapshot bersama di nocService) + SELECT pembayaran lunas.
 * deps (nocData/db/now) hanya untuk fixture tes; jalur produksi
 * memuat nocService/database secara lazy agar impor modul ini
 * tidak menyentuh DB/jaringan.
 */
async function getNocVoiceData(opts = {}) {
  const now = Number.isFinite(Number(opts.now)) && Number(opts.now) > 0
    ? Number(opts.now) : Date.now();
  const limit = clampLimit(opts.limit);
  const after = parsePaymentEventId(opts.afterId);
  // Poll produksi TV (tanpa fixture db/nocData) = bukti TV
  // aktif. Fixture tes tidak menandai kecuali eksplisit.
  if (opts.recordTvPoll === true ||
      (opts.db === undefined && opts.nocData === undefined)) {
    markTvPoll(now);
  }

  let nocData = opts.nocData !== undefined ? opts.nocData : null;
  if (opts.nocData === undefined) {
    try {
      nocData = await require('./nocService').getNocData(null);
    } catch (_) { nocData = null; }
  }

  let paymentRows = [];
  let paymentsLastHour = null;
  let paymentsAvailable = false;
  try {
    const db = opts.db || require('../config/database');
    const wallNow = jakartaWallString(now);
    const wallHourAgo = jakartaWallString(now - 60 * 60 * 1000);
    if (after) {
      const wallAfter = jakartaWallString(after.paidAtMs);
      paymentRows = db.prepare(PAYMENT_SELECT + `
        AND (i.paid_at > ? OR (i.paid_at = ? AND i.id > ?))
        ORDER BY i.paid_at ASC, i.id ASC LIMIT ?`)
        .all(wallNow, wallAfter, wallAfter, after.invoiceId, limit);
    } else {
      paymentRows = db.prepare(PAYMENT_SELECT + `
        ORDER BY i.paid_at DESC, i.id DESC LIMIT ?`)
        .all(wallNow, limit);
    }
    const agg = db.prepare(`
      SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS total
      FROM invoices
      WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('paid', 'lunas')
        AND paid_at > ? AND paid_at <= ?`).get(wallHourAgo, wallNow);
    paymentsLastHour = {
      count: Number(agg && agg.c) || 0,
      totalAmount: Number(agg && agg.total) || 0
    };
    paymentsAvailable = true;
  } catch (_) {
    paymentRows = [];
    paymentsLastHour = null;
    paymentsAvailable = false;
  }

  return buildNocVoicePayload({
    nocData, paymentRows, paymentsLastHour, paymentsAvailable,
    now, limit, afterId: opts.afterId
  });
}

module.exports = {
  getNocVoiceData,
  buildNocVoicePayload,
  markTvPoll,
  tvActiveRecently,
  // Diekspor untuk uji fixture lokal (fungsi murni).
  _internals: {
    terbilang, spokenRupiah, spokenMbps, sanitizeSpeechName,
    isQuietHours, jakartaWallString, jakartaLabel, parsePaidAtMs,
    paymentEventId, parsePaymentEventId, clampLimit,
    PAYMENT_FRESH_MS, SUMMARY_STALE_MS, MAX_LIMIT,
    TV_ACTIVE_WINDOW_MS,
    lastTvPollAt: () => lastTvPollAt,
    resetTvPoll: () => { lastTvPollAt = 0; }
  }
};
