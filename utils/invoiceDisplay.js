'use strict';
/* Label tampilan kolom "Dibayar Oleh" + catatan tagihan.
   Data tersimpan tidak diubah (jalur pembayaran tidak disentuh);
   teks debug/Inggris lama diterjemahkan dan potongan debug
   (ref/token/idempotency/JSON/false) tidak ditampilkan. */

const KOSONG = /^(|-|false|true|null|undefined|nan|\[object object\]|n\/a)$/i;

function bersihDasar(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return '';
  let s = String(v).replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (KOSONG.test(s)) return '';
  if (/^[{[]/.test(s)) return ''; /* JSON mentah bukan label manusia */
  return s;
}

/* Potongan debug di dalam catatan: "ref=...", "token: ...",
   idempotency key, payload, dsb. dibuang per segmen. */
function segmenDebug(s) {
  return /(^|\b)(ref|reference|trx|transaction[_ ]?id|order[_ ]?id|external[_ ]?id|idempotency|token|payload|debug|signature|hash|uuid|request[_ ]?id|trace[_ ]?id)\s*[:=]/i
    .test(s) || /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(s);
}

function terjemahkan(s) {
  let out = s;
  out = out.replace(/^paid via whatsapp command(\s*\(nominal[^)]*\))?$/i,
    'Dibayar lewat perintah WhatsApp');
  out = out.replace(/^paid via telegram command(\s*\(nominal[^)]*\))?$/i,
    'Dibayar lewat perintah Telegram');
  out = out.replace(/^otomatis via webhook\s+(.+)$/i,
    'Otomatis lewat $1');
  out = out.replace(/^via\s+(admin|kasir|kolektor)\s+apk(?:\s+native)?\s*\(([^)]+)\)$/i,
    '$1 lewat aplikasi ($2)');
  out = out.replace(/^via\s+(admin|kasir|kolektor)\s+apk(?:\s+native)?$/i,
    '$1 lewat aplikasi');
  out = out.replace(/^via\s+kolektor\s+(.+)$/i, 'Kolektor $1');
  out = out.replace(/^agent\s+/i, 'Seller ');
  out = out.replace(/^wa bot admin$/i, 'Admin lewat WhatsApp');
  out = out.replace(/^admin wa bot$/i, 'Admin lewat WhatsApp');
  out = out.replace(/^telegram bot admin$/i, 'Admin lewat Telegram');
  out = out.replace(/^admin telegram bot$/i, 'Admin lewat Telegram');
  out = out.replace(/^gateway\s+/i, 'Otomatis lewat ');
  out = out.replace(/\bwebhook\b/gi, 'notifikasi otomatis');
  return out.trim();
}

function paidByLabel(value) {
  const s = bersihDasar(value);
  if (!s) return '-';
  /* Nama orang yang kebetulan mengandung kata debug tidak dibuang
     utuh; hanya label yang seluruhnya potongan debug. */
  if (segmenDebug(s) && !/\s/.test(s.replace(/[:=].*$/, ''))) return '-';
  return terjemahkan(s) || '-';
}

function invoiceNotesLabel(value) {
  const raw = bersihDasar(value);
  if (!raw) return '';
  const bagian = raw.split(/\s*\|\s*/)
    .map((x) => bersihDasar(x))
    .filter(Boolean)
    .filter((x) => !segmenDebug(x))
    .map(terjemahkan)
    .filter(Boolean);
  /* Segmen sama berulang (catatan ditempel tiap lunas lagi)
     tampil sekali. */
  const unik = [...new Set(bagian.map((x) => x.toLowerCase()))]
    .map((k) => bagian.find((x) => x.toLowerCase() === k));
  return unik.join(' • ');
}

module.exports = { paidByLabel, invoiceNotesLabel };
