'use strict';
/**
 * Sapaan sopan pesan tiket keluhan ke pelanggan (perintah Imam).
 * Pola persis: "Assalamualaikum, selamat pagi/siang/sore/malam
 * Kak {nama}." Sapaan mengikuti jam WIB saat kirim, bukan zona
 * server. Nama kosong -> cukup "Kak" tanpa nama/null.
 */

const APOLOGY_SENTENCE =
  'Terima kasih, laporan Kakak sudah kami terima. Mohon maaf atas ' +
  'ketidaknyamanannya. Tim terkait akan segera mengeceknya dan ' +
  'mengabari perkembangannya. Mohon ditunggu ya, Kak.';

function jakartaHour(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false,
  }).formatToParts(d);
  const hour = Number(parts.find(p => p.type === 'hour')?.value);
  return Number.isInteger(hour) ? hour % 24 : null;
}

/** pagi 04.00-10.59, siang 11.00-14.59, sore 15.00-18.59,
 *  malam 19.00-03.59 (WIB). */
function waktuSapaan(date = new Date()) {
  const h = jakartaHour(date);
  if (h === null) return 'selamat pagi';
  if (h >= 4 && h < 11) return 'selamat pagi';
  if (h >= 11 && h < 15) return 'selamat siang';
  if (h >= 15 && h < 19) return 'selamat sore';
  return 'selamat malam';
}

function cleanName(name) {
  // Nama tersimpan kadang berkutip ("AYUNG"): tampil tanpa kutip.
  const n = String(name ?? '').trim().replace(/\s+/g, ' ')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim()
    // Audit46 #8: nama tersimpan "Kak Ani" tidak jadi
    // "Kak Kak Ani" di sapaan.
    .replace(/^(kak|kakak)\s+/i, '').trim();
  return (!n || /^(null|undefined|-|pelanggan|nama belum terbaca)$/i.test(n)) ? '' : n;
}

/** Status tiket bahasa sopan untuk pelanggan. */
function customerStatusLabel(status) {
  return {
    open: 'Sedang menunggu penanganan tim teknisi',
    in_progress: 'Sedang dikerjakan tim teknisi',
    pending: 'Sedang menunggu tindak lanjut tim kami',
    resolved: 'Selesai', done: 'Selesai', completed: 'Selesai',
    selesai: 'Selesai', closed: 'Ditutup', ditutup: 'Ditutup',
    // Audit45 #11: status Indonesia/camelCase sama label.
    baru: 'Sedang menunggu penanganan tim teknisi',
    menunggu: 'Sedang menunggu penanganan tim teknisi',
    antre: 'Sedang menunggu penanganan tim teknisi',
    antri: 'Sedang menunggu penanganan tim teknisi',
    dikerjakan: 'Sedang dikerjakan tim teknisi',
    sedang_dikerjakan: 'Sedang dikerjakan tim teknisi',
    on_progress: 'Sedang dikerjakan tim teknisi',
    inprogress: 'Sedang dikerjakan tim teknisi',
    proses: 'Sedang dikerjakan tim teknisi',
    dalam_proses: 'Sedang dikerjakan tim teknisi', // Audit46 #8
    sedang_proses: 'Sedang dikerjakan tim teknisi',
    berjalan: 'Sedang dikerjakan tim teknisi',
    tuntas: 'Selesai', selesai_dikerjakan: 'Selesai',
    tertunda: 'Sedang menunggu tindak lanjut tim kami',
    batal: 'Dibatalkan', cancelled: 'Dibatalkan',
    canceled: 'Dibatalkan', dibatalkan: 'Dibatalkan',
  }[String(status || '').trim()
    .replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
    .replace(/[\s\-.\/]+/g, '_').replace(/_+/g, '_')] ||
    'Sedang kami tindak lanjuti'; // Audit44 #11 'In Progress'
}

function sapaanPelanggan(name, date = new Date()) {
  const n = cleanName(name);
  return `Assalamualaikum, ${waktuSapaan(date)} Kak${n ? ' ' + n : ''}.`;
}

function startsWithGreeting(text) {
  // Audit44 #11 + Audit45 #11: varian ejaan salam (termasuk
  // emoji/tanda baca di depan, As-salamu, Wr. Wb.) tidak
  // didobel sapaan.
  return /^[\s\p{Extended_Pictographic}\uFE0F*_~`>"'“”‘’.,!:\-–—]*(?:assalamu['’‘`]?alaikum|assalamualaikum|asalamualaikum|assalamu\s+alaikum|as[-\s]salamu\s+alaikum|wa['’‘`]?alaikumussalam)\b/iu // Audit46 #8 apostrof lengkung
    .test(String(text || ''));
}

/**
 * Parser spintax {A|B|C} satu pintu (Audit33 #13): dipakai
 * whatsappService sebelum gateway apa pun (Baileys/Fonnte/
 * Meta) agar Fonnte/Meta tidak menerima literal {A|B}.
 * Variabel {{nama}}/{nama} tanpa pipa tidak disentuh.
 * Spintax bersarang diurai dari yang terdalam, maks 10 putaran.
 */
/**
 * Audit38 #9: kurung kurawal di dalam NILAI fakta (subjek/
 * nama/catatan pelanggan) bukan variabel/spintax template
 * dan tidak boleh terhapus/terpilih. Renderer menandai
 * kurung fakta; parser spintax pengirim memulihkannya
 * persis sesudah spintax template diurai.
 */
function protectFactBraces(value) {
  return String(value ?? '')
    .replace(/\u0002/g, '').replace(/\u0003/g, '')
    .replace(/\{/g, '\u0002{\u0003')
    .replace(/\}/g, '\u0002}\u0003');
}
function restoreFactBraces(text) {
  return String(text || '')
    .replace(/\u0002\{\u0003/g, '{')
    .replace(/\u0002\}\u0003/g, '}');
}
function parseSpintax(text, rng = Math.random) {
  // Kurung fakta ditahan sebagai placeholder selama parse.
  let out = String(text || '')
    .replace(/\u0002\{\u0003/g, '\u0004')
    .replace(/\u0002\}\u0003/g, '\u0005');
  for (let i = 0; i < 10; i++) {
    const next = out.replace(/\{([^{}|]+(?:\|[^{}|]+)+)\}/g,
      (m, choices) => {
        const arr = choices.split('|');
        const idx = Math.min(arr.length - 1,
          Math.max(0, Math.floor(rng() * arr.length)));
        return arr[idx].trim();
      });
    if (next === out) break;
    out = next;
  }
  return out.replace(/\u0004/g, '{').replace(/\u0005/g, '}');
}

/* Audit akhir WA: sapaan lama yang TIDAK lengkap (tanpa
 * selamat pagi/siang/sore/malam, tanpa Kak nama, atau waktu
 * sapaan salah jam) dinaikkan ke pola persis Imam, bukan
 * dipertahankan apa adanya. Hanya frasa sapaan di awal yang
 * diganti; sisa pesan (fakta/nominal/link) utuh. Jawaban
 * salam Wa'alaikumussalam bukan sapaan pembuka, dibiarkan. */
function stripIncompleteGreeting(body) {
  const m = String(body || '').match(
    /^[\s\p{Extended_Pictographic}\uFE0F*_~`>"'“”‘’.,!:\-–—]*(?:assalamu['’‘`]?alaikum|assalamualaikum|asalamualaikum|assalamu\s+alaikum|as[-\s]salamu\s+alaikum)(?:\s+warahmatullahi\s+wabarakatuh|\s+wr\.?\s*wb\.?)?(?:\s*,\s*selamat\s+(?:pagi|siang|sore|malam))?(?:\s*,?\s*(?:kakak|kak)(?:\s+([^.,!:\n]{1,40}?))?(?=[.,!:\n]|$))?\s*[.,!:]*\s*/iu);
  if (!m) return null;
  return { rest: String(body).slice(m[0].length).trim(),
    keptName: cleanName(m[1] || '') ||
      String(m[1] || '').trim() };
}

/** Tambah sapaan di awal bila belum diawali Assalamualaikum;
 *  sapaan yang sudah persis tidak didobel, sapaan tidak
 *  lengkap/salah waktu dinaikkan ke pola persis. */
function ensureGreeting(text, name, date = new Date()) {
  const body = String(text || '').trim();
  if (!startsWithGreeting(body)) {
    const greeting = sapaanPelanggan(name, date);
    return body ? `${greeting}\n\n${body}` : greeting;
  }
  if (/^[\s\p{Extended_Pictographic}\uFE0F*_~`>"'“”‘’.,!:\-–—]*wa['’‘`]?alaikumussalam\b/iu
      .test(body)) return body;
  const canon = body.match(
    /^Assalamualaikum, selamat (pagi|siang|sore|malam) Kak(?: ([^.\n]+))?\./);
  if (canon) {
    const want = waktuSapaan(date).replace('selamat ', '');
    if (canon[1] === want && (canon[2] || !cleanName(name))) {
      return body;
    }
    return body.replace(canon[0],
      sapaanPelanggan(cleanName(name) || canon[2] || '', date));
  }
  const stripped = stripIncompleteGreeting(body);
  if (!stripped) return body;
  const greeting = sapaanPelanggan(
    cleanName(name) || stripped.keptName, date);
  const rest = stripped.rest
    ? stripped.rest.charAt(0).toUpperCase() + stripped.rest.slice(1)
    : '';
  return rest ? `${greeting}\n\n${rest}` : greeting;
}

function hasApology(text) {
  return /mohon maaf atas ketidaknyamanannya/i.test(String(text || ''));
}

/** Unsur wajib pesan tiket diterima (struktur Imam): terima
 *  kasih laporan diterima + mohon maaf + tim segera mengecek
 *  dan mengabari perkembangan + mohon ditunggu + salam
 *  Tim Gobes Net. Template lama yang belum memuat unsur
 *  ditambahi unsur yang kurang saja, tanpa mendobel. */
const RECEIVED_ELEMENTS = [
  { re: /terima kasih[^.]*laporan[^.]*sudah kami terima/i,
    text: 'Terima kasih, laporan Kakak sudah kami terima.' },
  { re: /mohon maaf atas ketidaknyamanannya/i,
    text: 'Mohon maaf atas ketidaknyamanannya.' },
  { re: /tim terkait[^.]*segera mengecek/i,
    text: 'Tim terkait akan segera mengeceknya dan mengabari perkembangannya.' },
  { re: /mengabari perkembangannya/i, text: null },
  { re: /mohon ditunggu/i, text: 'Mohon ditunggu ya, Kak.' },
];

function ensureReceivedElements(text) {
  let body = String(text || '').trim();
  const missing = [];
  for (const el of RECEIVED_ELEMENTS) {
    if (!el.re.test(body) && el.text) missing.push(el.text);
  }
  // Unsur kabari perkembangan menempel kalimat tim mengecek.
  if (!/mengabari perkembangannya/i.test(body) &&
      !missing.some(t => /mengabari perkembangannya/.test(t))) {
    missing.push('Kami akan mengabari perkembangannya.');
  }
  if (missing.length) {
    const block = missing.join(' ');
    const lines = body.split('\n');
    if (lines.length && startsWithGreeting(lines[0])) {
      const rest = lines.slice(1).join('\n').trim();
      body = [lines[0].trim(), '', block,
        ...(rest ? ['', rest] : [])].join('\n');
    } else {
      body = body ? `${block}\n\n${body}` : block;
    }
  }
  if (!/salam,?\s*\n?\s*tim gobes net/i.test(body)) {
    body = body ? `${body}\n\nSalam,\nTim Gobes Net`
      : 'Salam,\nTim Gobes Net';
  }
  return body;
}

/** Alias lama: pesan tiket diterima memuat unsur Imam tepat sekali. */
function ensureApology(text) {
  return ensureReceivedElements(text);
}

/**
 * Render template tiket yang bisa diedit Imam di menu
 * WhatsApp > Templat Pesan. Variabel: {sapaan} sapaan lengkap,
 * {waktu_sapaan} mis. "selamat sore", {nama} nama pelanggan,
 * plus variabel tiket dari pemanggil ({tiket}, {subjek},
 * {status}, {teknisi}, {rincian}, dst). Bentuk {{...}} juga
 * diterima agar sejalan template WA lain.
 */
/** Buang variabel tak dikenal {{var}}/{var}; hanya spasi di
 *  sekitar bekas variabel itu yang dirapikan, isi lain persis. */
function stripUnknownVars(text) {
  const MARK = '\u0001';
  let out = String(text || '')
    .replace(/\{\{[a-zA-Z0-9_]+\}\}|\{[a-zA-Z0-9_]+\}/g, MARK);
  out = out
    .replace(new RegExp('[ \t]*' + MARK + '[ \t]*(?=[,.;:!?])', 'g'), '')
    .replace(new RegExp('[ \t]+' + MARK + '[ \t]+', 'g'), ' ')
    .replace(new RegExp('^' + MARK + '[ \t]*', 'gm'), '')
    .replace(new RegExp('[ \t]*' + MARK + '$', 'gm'), '')
    .split(MARK).join('');
  return out;
}

function renderTicketTemplate(template, vars = {}, date = new Date()) {
  const name = cleanName(vars.nama);
  const all = {
    ...vars,
    nama: name,
    waktu_sapaan: waktuSapaan(date),
    sapaan: sapaanPelanggan(name, date),
  };
  // Typo kapital di template tersimpan dirapikan.
  let out = String(template || '')
    .replace(/TEDITEKSI|TEDETEKSI/g, 'terdeteksi');
  // Audit38 #9: nilai fakta ditahan sentinel selama
  // strip variabel tak dikenal; kurung di nilai tidak
  // terhapus dan tidak jadi spintax pengirim.
  const factValues = [];
  for (const [key, value] of Object.entries(all)) {
    const v = value === null || value === undefined ? '' : String(value);
    const token = `\u0006${factValues.length}\u0007`;
    factValues.push(v);
    out = out.split(`{{${key}}}`).join(token)
      .split(`{${key}}`).join(token);
  }
  const restoreFacts = (text) => text.replace(
    /\u0006(\d+)\u0007/g,
    (_m, i) => protectFactBraces(factValues[Number(i)] || ''));
  // Spintax lama {{A|B}} didukung eksplisit -> {A|B} untuk
  // parser pengirim, tidak hilang diam (Audit34 #9).
  out = out.replace(/\{\{([^{}|]+(?:\|[^{}|]+)+)\}\}/g, '{$1}');
  // Variabel tak dikenal dibuang, bukan tampil mentah ke
  // pelanggan; spasi/tanda baca rincian lain tidak digabung.
  out = stripUnknownVars(out);
  out = restoreFacts(out.replace(/\n{3,}/g, '\n\n').trim());
  out = ensureGreeting(out, name, date);
  // Balasan tiket pendek tetap berpenutup (Audit33 #15).
  if (out && !hasClosing(out)) out = `${out}\n\nSalam,\nTim Gobes Net`;
  return out;
}

const DEFAULT_TICKET_TEMPLATES = {
  whatsapp_ticket_new_message:
    '{sapaan}\n\n' +
    APOLOGY_SENTENCE + '\n\n' +
    '🎫 Tiket: #{tiket} — {subjek}\n' +
    '📌 Status: {status}\n' +
    '🛠️ Teknisi: {teknisi}\n\n' +
    'Salam,\nTim Gobes Net',
  whatsapp_ticket_assigned_message:
    '{sapaan}\n\n' +
    'Mohon maaf atas ketidaknyamanannya. Laporan Kakak sudah kami ' +
    'tugaskan kepada teknisi kami untuk segera dicek.\n\n' +
    '🎫 Tiket: #{tiket} — {subjek}\n' +
    '🛠️ Teknisi: {teknisi}\n\n' +
    'Teknisi akan menghubungi atau mendatangi Kakak sesuai antrean. ' +
    'Terima kasih atas kesabarannya; bila ada tambahan informasi, ' +
    'silakan balas pesan ini.\n\nSalam,\nTim Gobes Net',
  whatsapp_ticket_status_message:
    '{sapaan}\n\n' +
    'Mohon maaf atas ketidaknyamanannya. Kami sampaikan perkembangan ' +
    'laporan Kakak.\n\n' +
    '🎫 Tiket: #{tiket} — {subjek}\n' +
    '📌 Status: {status}\n' +
    '{rincian}\n\n' +
    'Terima kasih atas kesabarannya. Bila masih ada kendala, ' +
    'silakan balas pesan ini atau hubungi admin Gobes Net.' +
    '\n\nSalam,\nTim Gobes Net',
  whatsapp_ticket_completed_message:
    '{sapaan}\n\n' +
    'Terima kasih atas kesabarannya, dan mohon maaf atas ' +
    'ketidaknyamanan yang Kakak alami. Pekerjaan teknisi Gobes Net ' +
    'sudah selesai. ✅\n\n' +
    '{rincian}\n\n' +
    'Bila masih ada kendala, silakan balas pesan ini atau hubungi ' +
    'admin Gobes Net. Beri penilaian teknisi: ketik ' +
    '*nilai #{tiket} 5 komentar* (bintang 1-5). Terima kasih.' +
    '\n\nSalam,\nTim Gobes Net',
};

/* ── Sapaan sopan SEMUA pesan WA/chat pelanggan (Imam) ─────────
 * Satu sumber jam WIB di atas. Konteks menentukan unsur sopan
 * yang wajib ada; unsur yang sudah ada di template lama/pesan
 * manual tidak didobel. Fakta (nominal/tanggal/kode/link)
 * tidak pernah diubah fungsi ini. */
const CUSTOMER_CONTEXT_ELEMENTS = {
  billing: [
    { re: /terima kasih/i, text: 'Terima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net.' },
    { re: /mohon[^.]*?(?:pembayaran|membayar|bayar|berkenan)/i,
      text: 'Mohon berkenan melakukan pembayaran sebelum jatuh tempo agar layanan Kakak tetap lancar.' },
  ],
  broadcast_paid: [
    { re: /terima kasih/i, text: 'Terima kasih sudah membayar tepat waktu, Kak.' },
  ],
  isolir: [
    { re: /mohon maaf atas ketidaknyamanannya/i,
      text: 'Mohon maaf atas ketidaknyamanannya, layanan Kakak saat ini terisolir sementara.' },
    { re: /terima kasih/i, text: 'Terima kasih atas pengertian Kakak.' },
  ],
  gangguan: [
    { re: /mohon maaf atas ketidaknyamanannya/i,
      text: 'Mohon maaf atas ketidaknyamanannya.' },
    { re: /terima kasih/i, text: 'Terima kasih atas kesabaran dan pengertian Kakak.' },
  ],
  payment_success: [
    { re: /terima kasih/i, text: 'Terima kasih, pembayaran Kakak sudah kami terima.' },
  ],
  voucher: [
    { re: /terima kasih/i, text: 'Terima kasih sudah membeli voucher Gobes Net, Kak.' },
  ],
  topup: [
    { re: /terima kasih/i, text: 'Terima kasih, Kak.' },
  ],
  registration: [
    { re: /terima kasih/i, text: 'Terima kasih sudah mendaftar di Gobes Net, Kak.' },
  ],
  otp: [
    { re: /(?:jangan|tidak boleh)[^.]*?(?:bagikan|berikan|membagikan)[^.]*?kode/i,
      text: 'Jangan bagikan kode ini kepada siapa pun, termasuk yang mengaku petugas Gobes Net.' },
  ],
  birthday: [
    { re: /terima kasih/i, text: 'Terima kasih sudah menjadi pelanggan setia Gobes Net, Kak.' },
  ],
  payment_failed: [
    { re: /mohon maaf atas ketidaknyamanannya/i,
      text: 'Mohon maaf atas ketidaknyamanannya.' },
    { re: /terima kasih/i, text: 'Terima kasih atas pengertian Kakak.' },
  ],
  wifi: [
    { re: /terima kasih/i, text: 'Terima kasih, Kak.' },
  ],
  promo: [
    { re: /terima kasih/i, text: 'Terima kasih atas kepercayaan Kakak menggunakan layanan Gobes Net.' },
  ],
  bot: [
    { re: /terima kasih/i, text: 'Terima kasih sudah menghubungi Gobes Net, Kak.' },
  ],
  broadcast: [
    { re: /terima kasih/i, text: 'Terima kasih atas perhatian Kakak.' },
  ],
  general: [
    { re: /terima kasih/i, text: 'Terima kasih, Kak.' },
  ],
  manual: [],
  ticket: [],
  // Briefing pegawai: penyemangat kerja, bukan bahasa pelanggan.
  briefing: [
    { re: /semangat/i,
      text: 'Semangat bekerja hari ini, jaga keselamatan dan kesehatan. Terima kasih atas kerja keras Kakak untuk Gobes Net.' },
  ],
  briefing_admin: [
    { re: /terima kasih/i,
      text: 'Terima kasih atas perhatian dan arahan Kakak untuk Gobes Net.' },
  ],
  briefing_teknisi: [
    { re: /semangat/i,
      text: 'Semangat bekerja hari ini, jaga keselamatan dan kesehatan. Terima kasih atas kerja keras Kakak untuk Gobes Net.' },
  ],
  briefing_seller: [
    { re: /semangat/i,
      text: 'Semangat berjualan hari ini, semoga laris dan berkah. Terima kasih sudah menjadi mitra Gobes Net.' },
  ],
};
/* Briefing sore (Audit33 #11): bukan "semangat bekerja hari
 * ini", melainkan terima kasih + istirahat per peran. */
const BRIEFING_SORE_ELEMENTS = {
  briefing: [
    { re: /istirahat/i,
      text: 'Terima kasih atas kerja keras Kakak hari ini untuk Gobes Net. Istirahat yang cukup, jaga keselamatan dan kesehatan.' },
  ],
  briefing_admin: [
    { re: /istirahat/i,
      text: 'Terima kasih atas perhatian dan arahan Kakak hari ini untuk Gobes Net. Istirahat yang cukup, semoga sehat selalu.' },
  ],
  briefing_teknisi: [
    { re: /istirahat/i,
      text: 'Terima kasih atas kerja keras Kakak hari ini untuk Gobes Net. Istirahat yang cukup, jaga keselamatan dan kesehatan.' },
  ],
  briefing_seller: [
    { re: /istirahat/i,
      text: 'Terima kasih atas penjualan Kakak hari ini. Istirahat yang cukup, besok kita lanjutkan lagi dengan semangat.' },
  ],
};
function elementsForContext(context, date = new Date()) {
  const hour = jakartaHour(date);
  if (BRIEFING_SORE_ELEMENTS[context] && hour !== null && hour >= 15) {
    return BRIEFING_SORE_ELEMENTS[context];
  }
  return CUSTOMER_CONTEXT_ELEMENTS[context] || [];
}
/** Ganti kalimat penyemangat pagi template tersimpan menjadi
 *  unsur sore saat briefing sore dirender. */
function applyBriefingSoreWording(body, context, date = new Date()) {
  const hour = jakartaHour(date);
  if (!BRIEFING_SORE_ELEMENTS[context] || hour === null || hour < 15) {
    return body;
  }
  return String(body || '')
    .replace(/Semangat (?:bekerja|berjualan) hari ini[^.]*\./gi,
      BRIEFING_SORE_ELEMENTS[context][0].text)
    .replace(/Semoga hari ini lancar[^.]*\./gi,
      'Terima kasih atas kerja hari ini, istirahat yang cukup.');
}

/* Konteks tanpa penutup Salam Tim (kode keamanan tetap ringkas;
 * chat manual admin isinya milik admin, sapaan saja yang wajib).
 * Tiket TIDAK lagi dikecualikan (Audit33 #15): balasan tiket
 * pendek lewat util tetap berpenutup Salam Tim Gobes Net. */
const NO_CLOSING_CONTEXTS = new Set(['otp', 'manual', 'briefing', 'briefing_admin', 'briefing_teknisi', 'briefing_seller']);

function inferCustomerContext(text, hint = '') {
  const h = String(hint || '').trim().toLowerCase();
  const hintMap = {
    billing: 'billing', tagihan: 'billing', reminder: 'billing',
    broadcast_paid: 'broadcast_paid', paid_broadcast: 'broadcast_paid',
    isolir: 'isolir', isolated: 'isolir', suspend: 'isolir',
    gangguan: 'gangguan', maintenance: 'gangguan', darurat: 'gangguan',
    payment: 'payment_success', payment_success: 'payment_success',
    success: 'payment_success', lunas: 'payment_success',
    voucher: 'voucher', topup: 'topup', registration: 'registration',
    pendaftaran: 'registration', otp: 'otp', birthday: 'birthday',
    payment_failed: 'payment_failed', wifi: 'wifi', promo: 'promo',
    bot: 'bot', reply: 'bot', broadcast: 'broadcast',
    manual: 'manual', ticket: 'ticket', general: 'general',
    briefing: 'briefing', briefing_admin: 'briefing_admin',
    briefing_teknisi: 'briefing_teknisi',
    briefing_seller: 'briefing_seller',
  };
  if (hintMap[h]) {
    // Audit34 #9: hint eksplisit manual/broadcast FINAL —
    // isi manual admin / broadcast yang menyebut isolir,
    // voucher, pembayaran dsb tidak boleh dibelokkan
    // konteksnya oleh tebakan isi (unsur sopan berubah,
    // isi manual ikut diubah). Sapaan wajib tetap berlaku.
    return hintMap[h];
  }
  const t = String(text || '');
  if (/kode verifikasi|\(otp\)|\botp\b/i.test(t)) return 'otp';
  if (/terisolir|ditangguhkan|isolir/i.test(t)) return 'isolir';
  if (/gangguan|maintenance|pemeliharaan jaringan|info darurat|terdeteksi offline|koneksi.*terputus/i.test(t)) return 'gangguan';
  if (/selamat ulang tahun/i.test(t)) return 'birthday';
  if (/pendaftaran[^.]*sudah kami terima|selamat datang|terdaftar dan aktif/i.test(t)) return 'registration';
  // Audit34 #9: pembayaran SEBELUM voucher — bukti bayar yang
  // menyebut voucher adalah payment_success, bukan voucher.
  if (/pembayaran[^.]*?(?:gagal|kedaluwarsa|dibatalkan)|transaksi[^.]*gagal/i.test(t)) return 'payment_failed';
  if (/lunas|pembayaran[^.]*?(?:diterima|berhasil)|bukti pembayaran|struk/i.test(t)) return 'payment_success';
  if (/voucher/i.test(t)) return 'voucher';
  if (/top-?up|deposit saldo|penyesuaian saldo|saldo dompet/i.test(t)) return 'topup';
  if (/tagihan|jatuh tempo|tunggakan|belum bayar|belum lunas/i.test(t)) return 'billing';
  if (/ssid|password wi-?fi|sandi wi-?fi|nama wi-?fi/i.test(t)) return 'wifi';
  if (/promo/i.test(t)) return 'promo';
  return hintMap[h] || 'general';
}


/* Buang HANYA frasa sapaan lama (Yth./Halo/Selamat pagi/
 * spintax sapaan + sebutan/nama) yang kini dobel dengan sapaan
 * wajib di awal. Sisa kalimat pada baris yang sama dipertahankan
 * persis (Audit33 T1): nominal, kode unik, link, periode, dan
 * {{rincian}} pada baris pertama template satu baris tidak ikut
 * terhapus. Bila nama sapaan kosong (gabungan/template), nama
 * di sapaan lama dipertahankan sebagai baris Pelanggan agar
 * tidak salah/hilang nama. */
const GREETING_FACT_KEYWORDS = new Set([
  'tagihan', 'pembayaran', 'bayar', 'kode', 'link', 'periode',
  'rincian', 'total', 'jatuh', 'tempo', 'voucher', 'saldo',
  'internet', 'laporan', 'gangguan', 'terima', 'mohon', 'berikut',
  'info', 'paket', 'harga', 'nominal', 'username', 'password',
  'ssid', 'jadwal', 'kunjungan', 'pemasangan', 'aktivasi',
  // "Halo Ani Rp 50.123": Rp adalah awal nominal baris pertama,
  // bukan bagian nama; nominal tidak boleh pindah ke baris nama.
  'rp', 'idr'
]);
function stripGreetingPrefix(line) {
  let s = String(line || '').trim();
  let matched = false;
  // Spintax sapaan di awal: {Halo|Hai|Selamat pagi} ...
  let m = s.match(/^\{\{?([^{}|]+(?:\|[^{}|]+)+)\}?\}[\s,]*/);
  if (m && /\b(halo|hai|yth|selamat\s+(?:pagi|siang|sore|malam)|assalamu)/i.test(m[1])) {
    s = s.slice(m[0].length);
    matched = true;
  } else {
    m = s.match(/^(?:yth\.?|halo|hai|selamat\s+(?:pagi|siang|sore|malam))(?=[\s,!.:]|$)[\s,]*/i);
    if (!m) return null;
    s = s.slice(m[0].length);
    matched = true;
  }
  if (!matched) return null;
  // Sebutan generik opsional.
  let generic = false;
  m = s.match(/^(?:kakak|kak|bapak\/ibu|bp\/ibu|bapak|ibu|saudara(?:\/i)?|pelanggan(?:\s+setia)?(?:\s+gobes\s+net)?)\b[\s,]*/i);
  if (m) {
    generic = /bapak|ibu|pelanggan|saudara/i.test(m[0]);
    s = s.slice(m[0].length);
  }
  // "di tempat" sesudah Yth. Bapak/Ibu = generik, bukan nama.
  m = s.match(/^di\s+tempat\b[\s,]*/i);
  if (m) { s = s.slice(m[0].length); generic = true; }
  // Nama: {{nama}}/{nama}/*Nama*/maks 4 kata bukan fakta.
  let keptName = '';
  m = s.match(/^(\{\{?\s*nama\s*\}?\}|\*[^*]+\*)/i);
  if (m) {
    keptName = m[1].trim();
    s = s.slice(m[0].length);
  } else if (!generic || /^(?:kakak|kak)\b/i.test(line)) {
    const words = [];
    let rest = s;
    while (words.length < 4) {
      const wm = rest.match(/^([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'-]*)(?=[\s,!.:]|$)/);
      if (!wm) break;
      const w = wm[1];
      if (GREETING_FACT_KEYWORDS.has(w.toLowerCase())) break;
      // Kata nama harus diikuti pemisah sapaan atau kata nama
      // lain; berhenti bila kata berikut fakta/angka/link.
      const after = rest.slice(wm[0].length);
      const nextWord = (after.trim().match(/^([A-Za-zÀ-ÖØ-öø-ÿ]+)/) || [])[1];
      words.push(w);
      rest = after.replace(/^\s+/, ' ');
      if (/^[,!.:]/.test(after.trim()) || !nextWord ||
          GREETING_FACT_KEYWORDS.has(nextWord.toLowerCase())) {
        rest = after;
        break;
      }
      rest = after.trimStart();
    }
    // Nama hanya diambil bila sesudahnya pemisah [,!.:] atau
    // akhir baris atau fakta; kalau tidak, ini bukan sapaan
    // bernama (mis. "Halo semua pelanggan...") — kembalikan
    // kata-kata itu ke sisa agar tidak hilang.
    const afterTrim = rest.trimStart();
    if (words.length && (afterTrim === '' || /^[,!.:]/.test(afterTrim) ||
        GREETING_FACT_KEYWORDS.has(
          ((afterTrim.match(/^([A-Za-zÀ-ÖØ-öø-ÿ]+)/) || [])[1] || '')
            .toLowerCase()) ||
        /^(?:rp\.?\s*\d|\d|https?:\/\/|\{\{)/i.test(afterTrim))) {
      keptName = words.join(' ');
      s = rest;
    }
  }
  // Pemisah sapaan [,!.:] sesudah nama/sebutan dibuang sekali.
  s = s.replace(/^\s*[,!.:]\s*/, '').trim();
  // Audit39 #10: "Halo Ani, internet mati ..." adalah fakta/
  // keluhan, bukan frasa sapaan template. Sapaan lama hanya
  // dibuang bila sisanya bentuk template (berikut/terima/
  // mohon/info/rincian/tagihan/kosong dsb).
  if (/^(internet|wifi|wi-fi|koneksi|modem|ont|onu|lampu|los|mati|putus|lemot|gangguan|jaringan|sinyal|redaman)\b/i.test(s)) {
    return null;
  }
  return { rest: s, keptName };
}

function stripLegacyGreeting(body, greetingName) {
  const lines = String(body || '').split('\n');
  // Audit34 #9: sapaan lama hanya di awal pesan (2 baris
  // tak-kosong pertama: judul + sapaan). Kutipan pelanggan
  // di baris-baris berikutnya ("> Halo kak, internet mati",
  // riwayat chat) BUKAN sapaan lama dan tidak disentuh.
  let nonEmpty = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    nonEmpty++;
    if (nonEmpty > 2) break;
    if (/^[>\"“”'‘’]/.test(line)) continue; // kutipan: utuh
    // Audit39 #10: sesudah sapaan wajib/{{sapaan}}, baris
    // berikut adalah ISI/fakta (mis. subjek "Halo Ani,
    // internet mati") — bukan sapaan lama, jangan dipotong.
    if (startsWithGreeting(line)) break;
    if (/^\{\{?\s*sapaan\s*\}?\}/i.test(line)) break;
    const grouped = !greetingName && line.match(
      /^halo\s+([^,!]+,\s*[^,!]+),\s+([a-z][\s\S]*)$/i);
    if (grouped && !/\d|rp\.?\s*\d|https?:\/\//i.test(grouped[1])) {
      lines[i] = `👤 *Pelanggan:* ${grouped[1].trim()}`;
      lines.splice(i + 1, 0, '',
        grouped[2].charAt(0).toUpperCase() + grouped[2].slice(1));
      break;
    }
    const stripped = stripGreetingPrefix(line);
    if (!stripped) continue;
    const rest = stripped.rest
      ? stripped.rest.charAt(0).toUpperCase() + stripped.rest.slice(1)
      : '';
    if (greetingName) {
      lines[i] = rest;
    } else if (stripped.keptName) {
      lines[i] = `👤 *Pelanggan:* ${stripped.keptName}`;
      if (rest) lines.splice(i + 1, 0, '', rest);
    } else {
      lines[i] = rest;
    }
    break;
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function hasClosing(text) {
  return /salam,?\s*\n\s*(?:tim gobes net|admin\b)/i.test(String(text || '')) ||
    /\n\s*salam,?\s*$/i.test(String(text || ''));
}

/**
 * Pastikan pesan pelanggan diawali sapaan persis + unsur sopan
 * konteks yang kurang + penutup, masing-masing tepat sekali.
 * Sapaan manual yang sudah diawali Assalamualaikum dipertahankan.
 */
function ensureCustomerMessage(text, options = {}) {
  const context = inferCustomerContext(text, options.context || '');
  const date = options.date || new Date();
  // Audit34 #9: isi manual admin UTUH selain sapaan wajib di
  // awal — tidak di-strip sapaan lama di tengah, tidak
  // ditambah unsur sopan/penutup, spasi/kutipan persis.
  if (context === 'manual') {
    return ensureGreeting(String(text || '').trim(),
      options.name || '', date);
  }
  let body = options.greetingAlreadyPresent
    ? String(text || '').trim()
    : ensureGreeting(
      stripLegacyGreeting(String(text || '').trim(), options.name || ''),
      options.name || '', date);
  body = applyBriefingSoreWording(body, context, date);
  const elements = elementsForContext(context, date);
  const searchBody = options.searchText
    ? body + '\n' + String(options.searchText) : body;
  const missing = elements.filter((el) => !el.re.test(searchBody))
    .map((el) => el.text);
  if (missing.length) {
    const lines = body.split('\n');
    const rest = lines.slice(1).join('\n').trim();
    body = [lines[0].trim(), '', missing.join(' '),
      ...(rest ? ['', rest] : [])].join('\n');
  }
  if (!NO_CLOSING_CONTEXTS.has(context) && !hasClosing(body)) {
    body = `${body}\n\nSalam,\nTim Gobes Net`;
  }
  return body.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Rapikan template pelanggan tersimpan (editor/simpan/kirim):
 * diawali {{sapaan}}, sapaan lama Yth./Halo {{nama}} menjadi
 * baris Pelanggan (nama gabungan satu nomor tetap tampil di
 * isi), unsur sopan konteks yang kurang ditambah sekali.
 * Idempoten.
 */
function ensureCustomerTemplate(template, context = 'general') {
  const ctx = inferCustomerContext(template, context);
  let body = String(template || '').trim();
  if (!body) return body;
  // Sapaan lama di awal/sesudah judul (termasuk spintax) ->
  // hanya frasa sapaannya dibuang, sisa baris yang sama utuh
  // (Audit33 T1); nama menjadi baris Pelanggan.
  body = stripLegacyGreeting(body, '');
  if (!/^\{\{?\s*sapaan\s*\}?\}/i.test(body) &&
      !startsWithGreeting(body)) {
    body = `{{sapaan}}\n\n${body}`;
  } else if (startsWithGreeting(body) &&
      !/^[\s\p{Extended_Pictographic}\uFE0F*_~`>"'“”‘’.,!:\-–—]*wa['’‘`]?alaikumussalam\b/iu
        .test(body)) {
    // Audit akhir WA: sapaan keras di template tersimpan
    // (tanpa selamat/Kak nama, atau waktu pagi terkunci)
    // menjadi {{sapaan}} agar render mengikuti jam kirim +
    // nama penerima; sisa template utuh.
    const stripped = stripIncompleteGreeting(body);
    if (stripped) {
      const rest = stripped.rest
        ? stripped.rest.charAt(0).toUpperCase() +
          stripped.rest.slice(1) : '';
      body = rest ? `{{sapaan}}\n\n${rest}` : '{{sapaan}}';
    }
  }
  const elements = CUSTOMER_CONTEXT_ELEMENTS[ctx] || [];
  const missing = elements.filter((el) => !el.re.test(body))
    .map((el) => el.text);
  if (missing.length) {
    const lines = body.split('\n');
    const rest = lines.slice(1).join('\n').trim();
    body = [lines[0].trim(), '', missing.join(' '),
      ...(rest ? ['', rest] : [])].join('\n');
  }
  if (!NO_CLOSING_CONTEXTS.has(ctx) && !hasClosing(body)) {
    body = `${body}\n\nSalam,\nTim Gobes Net`;
  }
  return body.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Render template pelanggan: variabel {sapaan}/{{sapaan}},
 * {waktu_sapaan}/{{waktu_sapaan}}, {nama}/{{nama}} + variabel
 * pemanggil, lalu unsur sopan konteks dipastikan sekali.
 * Spintax {A|B} dibiarkan untuk parser spintax pengirim,
 * kecuali variabel sapaan yang sudah terisi di sini.
 */
function renderCustomerTemplate(template, vars = {}, context = 'general',
    date = new Date()) {
  const name = cleanName(vars.nama);
  const all = {
    ...vars,
    nama: name || vars.nama || '',
    waktu_sapaan: waktuSapaan(date),
    sapaan: sapaanPelanggan(name, date),
  };
  let out = String(template || '');
  const factValues = [];
  for (const [key, value] of Object.entries(all)) {
    const v = value === null || value === undefined ? '' : String(value);
    const token = `\u0006${factValues.length}\u0007`;
    factValues.push(v);
    out = out.split(`{{${key}}}`).join(token)
      .split(`{${key}}`).join(token);
  }
  // Spintax lama {{A|B}} didukung eksplisit -> {A|B} (Audit34
  // #9); dulu blanket {{...}} menghapusnya diam-diam.
  out = out.replace(/\{\{([^{}|]+(?:\|[^{}|]+)+)\}\}/g, '{$1}');
  // Variabel salah ketik/tak dikenal {{nama_var}} dibuang,
  // tidak tampil mentah (Audit33 #9). Spintax sah {A|B}
  // dipertahankan. Spasi ganda / spasi sebelum tanda baca
  // di dalam rincian (kutipan, kode, rincian admin) TIDAK
  // digabung/diubah: hanya bekas variabel yang dibuang yang
  // dirapikan (Audit34 #9).
  out = stripUnknownVars(out).replace(/\n{3,}/g, '\n\n');
  // Audit39 #10: token fakta dipertahankan selama sapaan
  // lama dibuang agar fakta awal "Halo ..." utuh; unsur
  // sopan dicek terhadap isi fakta lewat searchText.
  const sapaanIdx = Object.keys(all).indexOf('sapaan');
  const sapaanToken = sapaanIdx >= 0 ? `\u0006${sapaanIdx}\u0007` : '';
  const firstLine = out.split('\n').find(l => l.trim()) || '';
  const ensured = ensureCustomerMessage(out, {
    name, context, date, searchText: factValues.join('\n'),
    greetingAlreadyPresent: Boolean(sapaanToken &&
      firstLine.includes(sapaanToken)) });
  return ensured.replace(/\u0006(\d+)\u0007/g,
    (_m, i) => protectFactBraces(factValues[Number(i)] || ''));
}

const CUSTOMER_MESSAGE_GROUPS = [
  'broadcast_tagihan_tunggakan', 'broadcast_tagihan_lunas',
  'broadcast_gangguan_maintenance', 'broadcast_isolir',
  'pengingat_tagihan_jatuh_tempo', 'pembayaran_lunas_struk',
  'caption_qris', 'voucher_pembeli', 'topup_saldo_pelanggan',
  'pendaftaran_baru_pelanggan', 'otp', 'ulang_tahun',
  'tiket_keluhan', 'balasan_bot_wa', 'live_chat_wa_manual',
  'template_kasir_billing_isolir_success', 'pesan_manual_template',
  'pengingat_prabayar_expired', 'promo_broadcast',
  'wifi_ssid_password', 'pembayaran_gagal_kedaluwarsa',
  'donasi_ppob_pelanggan', 'chat_template_teknisi_apk',
  'briefing_admin', 'briefing_teknisi', 'briefing_seller',
  'report_jam_admin_teknisi',
];

module.exports = {
  APOLOGY_SENTENCE,
  DEFAULT_TICKET_TEMPLATES,
  jakartaHour,
  waktuSapaan,
  cleanName,
  customerStatusLabel,
  sapaanPelanggan,
  startsWithGreeting,
  ensureGreeting,
  ensureApology,
  ensureReceivedElements,
  renderTicketTemplate,
  CUSTOMER_CONTEXT_ELEMENTS,
  CUSTOMER_MESSAGE_GROUPS,
  inferCustomerContext,
  ensureCustomerMessage,
  ensureCustomerTemplate,
  renderCustomerTemplate,
  parseSpintax,
  protectFactBraces,
  restoreFactBraces,
  stripLegacyGreeting,
  elementsForContext,
  stripUnknownVars,
};
