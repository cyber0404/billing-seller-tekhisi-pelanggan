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

// Redaksi tampilan saja untuk kode keamanan/OTP. Baris pembayaran terparse
// tidak diubah agar admin tetap bisa mencocokkan nominal/konten aslinya.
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

function decorateEwalletLog(row) {
  const cls = classifyEwalletLog(row);
  return {
    ...row,
    log_status: cls.status,
    log_status_label: cls.label,
    log_status_detail: cls.detail || null,
    content_display: dedupeEwalletTitle(redactEwalletContent(row))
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
  decorateEwalletLog
};
