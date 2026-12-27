'use strict';
// Klasifikasi tampilan log notifikasi e-wallet. TIDAK mengubah ingest,
// parsing, atau matching pembayaran; hanya membaca kolom yang sudah ada.
const MATCH_FIELDS = [
  'matched_invoice_id',
  'matched_voucher_order_id',
  'matched_donation_order_id',
  'matched_topup_request_id'
];

function isMatched(row) {
  return MATCH_FIELDS.some((f) => Number(row && row[f]) > 0);
}

function nonPaymentKind(content) {
  const text = String(content || '').toLowerCase();
  if (/\b(otp|kode verifikasi|verification code|kode keamanan|jangan berikan|login baru|perangkat baru|kata sandi|password)\b/.test(text)) {
    return 'keamanan/OTP';
  }
  if (/(promo|cashback|diskon|gratis|hadiah|undian|voucher belanja|bonus|penawaran)/.test(text)) {
    return 'promo';
  }
  if (/(transfer keluar|pembayaran berhasil|bayar berhasil|debit|penarikan|tarik tunai)/.test(text)) {
    return 'uang keluar';
  }
  return 'lainnya';
}

function classifyEwalletLog(row) {
  if (isMatched(row)) return { status: 'tercocok', label: 'Tercocok' };
  if (Number(row && row.parsed_ok) === 1) {
    return {
      status: 'belum_cocok',
      label: 'Belum cocok',
      detail: 'bisa transfer pribadi, nominal tidak dikenal, atau ambigu'
    };
  }
  const kind = nonPaymentKind(row && row.content);
  return { status: 'bukan_pembayaran', label: 'Bukan pembayaran', detail: kind, kind };
}

// Redaksi tampilan kode keamanan/OTP untuk permukaan NON-admin
// (kasir/teknisi/seller/portal/publik tetap tersamar).
// Keputusan Imam 2026-12-27: log e-wallet khusus admin tampil
// UTUH, jadi decorateEwalletLog bawaan tidak meredaksi; pemanggil
// non-admin wajib memakai { maskSensitive: true }.
function redactEwalletContent(row) {
  const content = String((row && row.content) || '');
  const cls = classifyEwalletLog(row);
  if (cls.status !== 'bukan_pembayaran' || cls.kind !== 'keamanan/OTP') return content;
  return content
    .replace(/\b\d{4,8}\b/g, '••••')
    .replace(/(kode|otp|password|kata sandi)(\s*[:=]?\s*)\S+/gi, '$1$2••••');
}

// Tampilan saja: notifikasi HP sering terkirim sebagai judul +
// teks yang diawali judul sama ("Transfer masuk Transfer masuk ...").
// Runtuhkan pengulangan frasa huruf murni di awal (1-6 kata, maks 3x);
// isi asli, klasifikasi, parsing, dan matching tidak diubah.
function dedupeEwalletTitle(content) {
  let text = String(content || '');
  for (let iter = 0; iter < 3; iter++) {
    const tokens = [...text.matchAll(/\S+/g)].map((m) => ({
      raw: m[0], start: m.index, end: m.index + m[0].length,
      norm: m[0].toLowerCase().replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')
    }));
    let cut = 0;
    for (let n = Math.min(6, Math.floor(tokens.length / 2)); n >= 1; n--) {
      const a = tokens.slice(0, n), b = tokens.slice(n, n * 2);
      if (!a.every((t) => /^\p{L}+$/u.test(t.norm))) continue;
      if (n === 1 && a[0].norm.length < 3) continue;
      if (a.map((t) => t.norm).join(' ') === b.map((t) => t.norm).join(' ')) {
        cut = a[n - 1].end;
        break;
      }
    }
    if (!cut) break;
    text = text.slice(cut).replace(/^[\s:;|•·-]+/, '');
  }
  return text;
}

// Tampilan saja: notifikasi yang sama terkirim berulang (audit
// 2026-12-23: dobel 3x) diruntuhkan jadi satu baris berlabel
// duplicate_count. Data, ingest, dan matching tidak diubah.
// Hanya baris identik (layanan+isi+nominal+hasil cocok) dalam
// jendela 10 menit dari baris terbaru kelompoknya yang digabung;
// transfer sama nominal di waktu lain tetap tampil sendiri.
function dedupeEwalletRows(rows, windowMs = 10 * 60 * 1000) {
  const out = [];
  const groups = new Map();
  for (const row of rows || []) {
    const key = [
      String(row.service || '').trim().toLowerCase(),
      String(row.content || '').trim().replace(/\s+/g, ' ').toLowerCase(),
      String(row.parsed_amount ?? ''),
      MATCH_FIELDS.map((f) => Number(row[f] || 0)).join('/')
    ].join('|');
    const at = Date.parse(String(row.created_at || '').replace(' ', 'T'));
    const group = groups.get(key);
    if (group && Number.isFinite(at) && Number.isFinite(group.at) &&
        Math.abs(group.at - at) <= windowMs) {
      group.row.duplicate_count = Number(group.row.duplicate_count || 1) + 1;
      continue;
    }
    const kept = { ...row, duplicate_count: 1 };
    out.push(kept);
    groups.set(key, { row: kept, at });
  }
  return out;
}

function decorateEwalletLog(row, opts = {}) {
  const cls = classifyEwalletLog(row);
  // Bawaan = tampilan admin utama: isi utuh termasuk kode
  // keamanan/OTP (Imam 2026-12-27). Non-admin: maskSensitive.
  const isi = opts && opts.maskSensitive
    ? redactEwalletContent(row)
    : String((row && row.content) || '');
  return {
    ...row,
    log_status: cls.status,
    log_status_label: cls.label,
    log_status_detail: cls.detail || null,
    content_display: dedupeEwalletTitle(isi)
  };
}

const STATUS_SQL = {
  tercocok: `(${MATCH_FIELDS.map((f) => `COALESCE(${f},0) > 0`).join(' OR ')})`,
  belum_cocok: `(parsed_ok = 1 AND ${MATCH_FIELDS.map((f) => `COALESCE(${f},0) = 0`).join(' AND ')})`,
  bukan_pembayaran: `(COALESCE(parsed_ok,0) <> 1 AND ${MATCH_FIELDS.map((f) => `COALESCE(${f},0) = 0`).join(' AND ')})`,
  pembayaran: `(parsed_ok = 1)`
};

module.exports = {
  MATCH_FIELDS,
  STATUS_SQL,
  isMatched,
  nonPaymentKind,
  classifyEwalletLog,
  redactEwalletContent,
  dedupeEwalletTitle,
  dedupeEwalletRows,
  decorateEwalletLog
};
