'use strict';
/**
 * Audit32 kelompok UANG — pagar terpusat.
 * Semua fungsi DB menerima db eksplisit (atau lazy config/database)
 * agar bisa diuji fixture in-memory dan dipanggil dari migrasi
 * config/database.js tanpa sirkular saat load.
 * Prinsip: idempoten persisten, tidak kredit dobel, saldo tidak
 * negatif diam-diam (kekurangan = hutang/review), ambigu = review
 * admin, bukan tebakan.
 */
const crypto = require('crypto');

const MAX_MONEY = 100000000; // Rp100 jt batas atas satu transaksi/notifikasi
const CASHIER_DAILY_CUSTOMER_BALANCE_MAX = 1000000; // per kasir per hari WIB
const CASHIER_DAILY_VOUCHER_MAX = 2000000; // nilai voucher satuan kasir/hari
const CASHIER_DAILY_VOUCHER_COUNT_MAX = 50;

function getDb(db) { return db || require('../config/database'); }
function tableExists(db, name) {
  try { return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name); }
  catch (_) { return false; }
}
function columns(db, table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => String(r.name))); }
  catch (_) { return new Set(); }
}
function hasCol(db, table, col) { return columns(db, table).has(col); }
function nowLocal(db) {
  try { const r = db.prepare('SELECT NOW_LOCAL() AS n').get(); if (r && r.n) return String(r.n); } catch (_) {}
  // Asia/Jakarta tegas, bukan zona OS.
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const p = {}; for (const x of parts) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
function strictMoney(raw, { min = 0, max = MAX_MONEY } = {}) {
  let n = null;
  if (typeof raw === 'number') n = Number.isSafeInteger(raw) ? raw : null;
  else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) { const v = Number(raw.trim()); n = Number.isSafeInteger(v) ? v : null; }
  if (n === null || n < min || n > max) return null;
  return n;
}
function moneyError(message, status = 409) {
  const e = new Error(message); e.statusCode = status; e.definiteNoEffect = true; return e;
}

/** Normalisasi kunci guard kasir: HEAD=GET, path lowercase, buang trailing slash (kecuali root), buang query, decode aman, runtuhkan // . */
function normalizeGuardKey(method, rawPath) {
  let m = String(method || 'GET').trim().toUpperCase();
  if (m === 'HEAD') m = 'GET';
  let p = String(rawPath || '/').split('?')[0].split('#')[0];
  try { p = decodeURIComponent(p); } catch (_) {}
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return `${m} ${p}`;
}

/**
 * Parser nominal MASUK e-wallet.
 * - Pilih nominal dekat kata masuk/diterima/transfer/kredit, bukan
 *   Rp pertama (saldo akhir/saldo Anda diabaikan).
 * - 50.123 dan 50,123 = 50123 (pemisah ribuan 3 digit).
 * - 50.000,00 / 50,00 = 50000/50 (desimal ,00/.00 saja);
 *   sen bukan nol ditolak (uang integer).
 * - Batas atas MAX_MONEY; ambigu dua nominal masuk beda = null.
 */
function parseRupiahToken(tok) {
  const t = String(tok || '').trim().replace(/\s/g, '');
  if (!/^\d[\d.,]*$/.test(t)) return null;
  let intPart = t;
  const dec = t.match(/^(.*)[.,](\d{1,2})$/);
  // 50,123 -> grup 3 digit = ribuan, bukan desimal.
  if (dec && !/^\d{1,3}([.,]\d{3})+$/.test(t)) {
    if (!/^0+$/.test(dec[2])) return null;
    intPart = dec[1];
  }
  if (/^\d{1,3}([.,]\d{3})+$/.test(intPart)) intPart = intPart.replace(/[.,]/g, '');
  else if (/[.,]/.test(intPart)) return null;
  if (!/^\d+$/.test(intPart)) return null;
  const n = Number(intPart);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_MONEY ? n : null;
}
function parseIncomingEwalletAmount(text) {
  // Normalisasi hanya bentuk tulisan nominal: spasi unicode,
  // zero-width, dan digit/tanda fullwidth tidak boleh memotong
  // kode buntut (Rp10.001 jangan terbaca Rp10.000/Rp10).
  const s = String(text || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\uFF10-\uFF19]/g, (ch) =>
      String(ch.charCodeAt(0) - 0xFF10))
    .replace(/\uFF0E/g, '.').replace(/\uFF0C/g, ',');
  if (!s.trim()) return null;
  const lower = s.toLowerCase();
  // Tolak arah keluar tegas bila tidak ada kata masuk.
  // "Pembayaran sukses/berhasil" dari sisi merchant = uang
  // masuk (arah tujuan "ke X" disaring classify -> review).
  const incomingWords = /(masuk|bertambah|diterima|terima|menerima|kredit|transfer\s+dari|pembayaran\s+(?:diterima|sukses|berhasil)|top\s*up(?:\s+saldo)?(?:\s+\w+){0,2}?\s+berhasil|berhasil\s+top\s*up|\bcr\s*[:\-]?\s*(?:rp|idr)|received|credited)/i;
  const outgoingWords = /(keluar|terkirim|kirim\s+ke|bayar\s+berhasil|debit|withdraw|tarik\s+tunai)/i;
  const amounts = [];
  const re = /(?:rp\.?\s*|idr\s*)?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const raw = m[0]; const tok = m[1];
    const hasRp = /rp|idr/i.test(raw);
    const val = parseRupiahToken(tok);
    if (val === null) continue;
    const start = Math.max(0, m.index - 60);
    const ctxBefore = lower.slice(start, m.index);
    const ctxAfter = lower.slice(m.index + raw.length, m.index + raw.length + 40);
    const ctx = ctxBefore + ' ' + ctxAfter;
    // "Saldo bertambah/masuk Rp..." (DANA dkk) adalah nominal
    // transaksi masuk, BUKAN saldo akhir: jangan dibuang sebagai
    // saldo. Yang dibuang hanya saldo akhir/Anda/sekarang/sisa.
    const tail45 = ctxBefore.slice(-45);
    const incomingPhraseAt = Math.max(
      tail45.search(/saldo(?:\s+[\w-]+){0,3}?\s+(?:bertambah|masuk|ditambah(?:kan)?)\b/),
      // "Top Up Saldo (DANA) Berhasil Rp..." / "Top up saldo
      // Rp... berhasil": kata saldo di sini label transaksi
      // masuk, bukan saldo akhir.
      tail45.search(/top\s*up\s+saldo(?:\s+[\w-]+){0,2}?\s+berhasil\b/),
      tail45.search(/top\s*up\s+saldo\s*$/),
      tail45.search(/\bke\s+saldo\s+(?:kamu|anda)\s*$/),
      tail45.search(/(?:bertambah|masuk|ditambah(?:kan)?)\s+(?:sebesar\s+)?$/));
    const balanceLabelAt = tail45.search(
      /(?:saldo\s+(?:akhir|kamu|anda|sekarang|terakhir|tersisa)|sisa\s+saldo|balance|sisa)\b/);
    // "ke saldo kamu Rp..." label saldo-kamu ada DI DALAM
    // frasa masuknya, jadi perbandingan posisi saja kalah.
    const isIncomingBalancePhrase =
      /\bke\s+saldo\s+(?:kamu|anda)\s*$/.test(tail45) ||
      (incomingPhraseAt >= 0 && incomingPhraseAt > balanceLabelAt);
    const isBalance = !isIncomingBalancePhrase &&
      /(saldo|balance|sisa)/.test(ctxBefore.slice(-35));
    // Label biaya/cashback/bonus HANYA membuang nominal yang
    // langsung dilabelinya ("cashback Rp1.000", "biaya admin
    // sebesar Rp2.500"). Embel-embel promo di kalimat lain
    // ("Bebas biaya admin! Saldo DANA bertambah Rp50.123")
    // tidak boleh ikut membuang nominal masuk yang asli.
    const isFee = /(?:biaya(?:\s+admin)?|fee|admin|cash\s*back|bonus|diskon|potongan)(?:\s+\w+){0,2}?\s*(?:sebesar\s*)?$/
      .test(ctxBefore.trimEnd());
    if (isBalance || isFee) continue;
    // Label total/nominal QRIS adalah nominal bruto berkode
    // buntut yang harus dicocokkan. Notifikasi detail dapat
    // memuat nominal neto/basis lebih dulu (mis. saldo masuk
    // Rp10.000, total QRIS 10001): nominal berlabel total
    // menang, bukan basis yang dipilih diam-diam.
    const isTotalLabel =
      /(?:total(?:\s+(?:pembayaran|bayar|transaksi|qris))?|nominal\s+qris|jumlah\s+(?:pembayaran|bayar|transaksi)|gross|bruto)(?:\s+\w+){0,2}?\s*(?::|=|sebesar)?\s*$/
        .test(ctxBefore.trimEnd());
    // Angka polos kecil tanpa Rp & tanpa kata masuk = bukan nominal (OTP/tanggal).
    if (!hasRp && !isTotalLabel && !incomingWords.test(ctx)) continue;
    if (!hasRp && val < 1000) continue;
    let score = hasRp ? 1 : 0;
    if (incomingWords.test(ctx)) score += 3;
    if (/(sebesar|nominal|jumlah|amount)/.test(ctx)) score += 2;
    if (isTotalLabel) score += 6;
    amounts.push({ val, score, index: m.index, isTotalLabel });
  }
  if (!amounts.length) return null;
  if (!incomingWords.test(lower) && outgoingWords.test(lower)) return null;
  amounts.sort((a, b) => b.score - a.score || a.index - b.index);
  const top = amounts[0];
  // Dua nominal berbeda yang sama-sama masuk akal = ambigu,
  // jangan memilih basis/neto diam-diam (kode buntut hilang).
  // Pengecualian hanya nominal berlabel total/nominal QRIS
  // yang skornya jelas di atas nominal lain: itu bruto
  // berkode buntut yang memang harus dicocokkan.
  const rival = amounts.find(a => a.val !== top.val &&
    a.score >= top.score - 2);
  if (rival && !top.isTotalLabel) return null;
  if (rival && rival.isTotalLabel) return null;
  return top.val;
}
/**
 * Teks tampak notifikasi uang MASUK (untuk antre Money Review
 * bila nominalnya gagal terbaca, bukan dibuang diam-diam)?
 * Promo/chat sudah disaring pemanggil; di sini wajib ada kata
 * masuk/bertambah/diterima + penanda nominal (Rp/IDR/angka).
 */
function looksLikeIncomingEwalletNotification(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  const lower = s.toLowerCase();
  const incoming = /(saldo\s+(?:[\w-]+\s+){0,3}?(?:bertambah|masuk|ditambah(?:kan)?)|uang\s+masuk|dana\s+masuk|transfer\s+masuk|pembayaran\s+(?:masuk|diterima|sukses|berhasil)|pembayaran\s+ke\b[^.]{0,60}\b(?:sukses|berhasil)|diterima\s+dari|menerima\s+(?:pembayaran|uang|transfer|dana)|kamu\s+(?:baru\s+saja\s+)?menerima|berhasil\s+menerima|top\s*up(?:\s+saldo)?(?:\s+\w+){0,2}?\s+berhasil|\bcr\s*[:\-]?\s*(?:rp\.?|idr)\s*\d|qris\s+(?:berhasil|sukses|masuk|diterima)|payment\s+received|credited)/i;
  if (!incoming.test(lower)) return false;
  if (/(pembayaran\s+gagal|transaksi\s+gagal|saldo\s+(?:kamu\s+)?tidak\s+cukup)/i.test(lower)) return false;
  return /(?:rp\.?|idr)\s*[\d.,]+/i.test(s) || /\d{4,}/.test(s);
}
/**
 * Satu sumber kebenaran frasa uang MASUK e-wallet (26 Des 2026):
 * wrapper webhook dan saringan promo/chat memakai klasifikasi
 * ini, bukan daftar frasa salinan yang bisa tertinggal dari
 * parser inti. Contoh yang wajib terbaca: "Saldo DANA
 * bertambah Rp50.123", "Saldo OVO kamu masuk Rp50.123" —
 * nama layanan di antara "saldo" dan "bertambah/masuk"
 * generik, bukan hanya "saldo bertambah"/"saldo kamu
 * bertambah".
 * Return { action, amount, strongIncoming, incomingApparent,
 * reason }:
 * - process: petunjuk masuk kuat + nominal jelas, aman lanjut
 *   pencocokan (promo hanya embel-embel sesudahnya tidak
 *   menghalangi).
 * - review: tampak uang masuk tetapi chat/BC, bersyarat
 *   promo, bertentangan arah keluar/gagal, atau nominal
 *   ambigu — JANGAN kredit otomatis, JANGAN hilang: pemanggil
 *   menulis log + Money Review.
 * - ignore_log: promo/chat murni tanpa petunjuk masuk jelas
 *   — tolak 422 tetapi pemanggil tetap menulis log.
 * - ignore: bukan pembayaran masuk (uang keluar/gagal/tanpa
 *   petunjuk), jalur normal pemanggil yang mencatat log.
 */
const STRONG_INCOMING_EWALLET = new RegExp([
  // saldo + nama layanan/kata lain (maks 3) + bertambah/masuk
  String.raw`\bsaldo(?:\s+[a-z0-9-]+){0,3}?\s+(?:bertambah|masuk|ditambah(?:kan)?)\b`,
  String.raw`\b(?:uang|dana|transfer|pembayaran)\s+(?:masuk|diterima)\b`,
  String.raw`\b(?:dana|transfer|uang)\s+diterima\b`,
  String.raw`\b(?:telah\s+)?diterima\s+dari\b`,
  String.raw`\bpembayaran\s+berhasil\s+diterima\b`,
  // Merchant: pembayaran sukses/berhasil tanpa tujuan "ke X"
  // (tujuan disaring terpisah -> review, bukan kredit).
  String.raw`\bpembayaran\s+(?:sukses|berhasil)\b`,
  String.raw`\b(?:kamu|berhasil)\s+(?:baru\s+saja\s+)?menerima\b`,
  String.raw`\bmenerima\s+(?:pembayaran|uang|transfer|dana)\b`,
  String.raw`\bterima\s+(?:uang|transfer)\b`,
  String.raw`\btransfer\s+dari\b`,
  String.raw`\btop\s*up(?:\s+saldo)?(?:\s+[a-z0-9-]+){0,2}?\s+berhasil\b`,
  String.raw`\bberhasil\s+top\s*up(?:\s+saldo)?\b`,
  String.raw`\bqris\b[^.]{0,40}\b(?:diterima|masuk|sukses|berhasil)\b`,
  String.raw`\b(?:diterima|masuk|sukses|berhasil)\b[^.]{0,40}\bqris\b`,
  String.raw`\bmasuk\s+ke\s+rekening\b`,
  String.raw`\bbertambah\s+(?:sebesar\s+)?(?:rp|idr)\b`,
  String.raw`\b(?:telah\s+|berhasil\s+)?ditambahkan\s+(?:sebesar\s+)?(?:rp|idr)\b`,
  String.raw`\bm-?transfer\b[^.]{0,60}\bcr\b`,
  // Kredit bank "CR Rp50.123" maupun tanpa spasi "CR Rp50.123"
  // / "CR:Rp50.123" (spasi sesudah Rp tidak wajib).
  String.raw`\bcr\s*[:\-]?\s*(?:rp\.?|idr)\s*\d`,
  String.raw`\bpayment\s+received\b`,
  String.raw`\bcredited\b`,
].join('|'), 'i');
const WEAK_INCOMING_EWALLET =
  /\b(?:diterima|masuk|kamu\s+dap(?:a|e)t|menambahkan|ditambahkan)\b/i;
const STRONG_OUTGOING_EWALLET = new RegExp([
  String.raw`\b(?:mengirim|terkirim|telah\s+dikirim|berhasil\s+kirim)\b`,
  String.raw`\btransfer\s+ke\b`,
  String.raw`\bbayar\s+ke\b`,
  String.raw`\b(?:pembelian|belanja|purchase)\b`,
  String.raw`\bkamu\s+membayar\b`,
  String.raw`\bberhasil\s+(?:membayar|bayar)\b`,
  String.raw`\btransaksi\s+keluar\b`,
  String.raw`\buang\s+keluar\b`,
  String.raw`\bsaldo\s+(?:[\w-]+\s+){0,2}?berkurang\b`,
  String.raw`\bdebit\b`,
  String.raw`\btarik\s+tunai\b`,
  String.raw`\bwithdraw(?:al)?\b`,
  String.raw`\bdikenakan\s+biaya\b`,
  String.raw`\btop\s*up\s+(?:game|pulsa|paket\s+data|listrik|token)\b`,
].join('|'), 'i');
const FAILED_EWALLET =
  /\b(?:pembayaran|transaksi)\s+gagal\b|\bgagal\s+bayar\b|\bsaldo\s+(?:\w+\s+){0,2}?tidak\s+(?:cukup|mencukupi)\b|\btidak\s+dapat\s+diproses\b/i;
// Pembayaran bertujuan arahnya ragu/keluar dari sisi
// pembayar: review, bukan kredit, bukan ignore. Urutan kata
// tidak boleh meloloskan: "Pembayaran ke Toko X berhasil",
// "Pembayaran berhasil ke Toko X", DAN nominal di tengah
// "Pembayaran berhasil Rp50.123 ke Toko X" / "Pembayaran
// Rp50.123 berhasil ke Toko X" semua bertujuan. Pengecualian
// tujuan saldo/rekening/akun/dompet sendiri atau ke kamu/anda
// = masuk jelas ("Pembayaran berhasil Rp50.123 ke saldo kamu"
// tetap process). Tanpa tujuan keluar, "Pembayaran
// sukses/berhasil Rp..." tetap process (merchant).
const EWALLET_AMOUNT_TOKEN =
  String.raw`(?:sebesar\s+)?(?:rp\.?|idr)?\s*[\d][\d.,]*`;
const EWALLET_OWN_DESTINATION =
  String.raw`(?!(?:saldo|dompet|rekening\s+(?:kamu|anda)|akun\s+(?:kamu|anda)|kamu|anda)\b)`;
const PAYMENT_DESTINATION_EWALLET = new RegExp([
  String.raw`\bpembayaran\s+(?:qris\s+)?(?:(?:sukses|berhasil|diterima)\s+)?(?:ke|kepada)\s+` +
    EWALLET_OWN_DESTINATION,
  String.raw`\bpembayaran\s+(?:qris\s+)?(?:sukses|berhasil|diterima)(?:\s+diterima)?[\s!.,:;-]*` +
    EWALLET_AMOUNT_TOKEN +
    String.raw`\s*[-,]?\s*(?:ke|kepada)\s+` + EWALLET_OWN_DESTINATION,
  String.raw`\bpembayaran\s+(?:qris\s+)?` + EWALLET_AMOUNT_TOKEN +
    String.raw`\s+(?:sukses|berhasil)\s+(?:ke|kepada)\s+` +
    EWALLET_OWN_DESTINATION,
  // Kelas sama: transfer/bayar berhasil bernominal ke pihak
  // lain adalah uang keluar, bukan masuk.
  String.raw`\b(?:transfer|bayar)\s+(?:sukses|berhasil)[\s!.,:;-]*` +
    EWALLET_AMOUNT_TOKEN +
    String.raw`\s*[-,]?\s*(?:ke|kepada)\s+` + EWALLET_OWN_DESTINATION,
].join('|'), 'i');
function classifyEwalletNotification(text, { promo = false, chat = false } = {}) {
  const s = String(text || '').replace(/\u00A0/g, ' ').trim();
  const lower = s.toLowerCase();
  const amount = s ? parseIncomingEwalletAmount(s) : null;
  const strongIncoming = STRONG_INCOMING_EWALLET.test(lower);
  const weakIncoming = WEAK_INCOMING_EWALLET.test(lower);
  const outgoing = STRONG_OUTGOING_EWALLET.test(lower);
  const failed = FAILED_EWALLET.test(lower);
  // Promo bersyarat SEBELUM nominal ("saldo bertambah hingga
  // Rp50.000 bila klaim", "klaim sekarang saldo bertambah
  // Rp...") bukan bukti uang masuk. Kata promo SESUDAH nominal
  // asli ("Saldo bertambah Rp50.123. Klaim cashback!") hanya
  // embel-embel dan tidak menghalangi proses.
  const firstAmountAt = lower.search(/(?:rp\.?|idr)\s*\d/);
  const beforeAmount = firstAmountAt >= 0 ? lower.slice(0, firstAmountAt) : lower;
  // "bila/jika/hingga" di mana pun membuat frasa masuk
  // bersyarat ("saldo bertambah Rp50.000 bila klaim");
  // kata ajakan promo hanya bersyarat bila sebelum nominal.
  const conditionalPromo = Boolean(promo) &&
    (/\b(?:hingga|sampai\s+dengan|bila|jika)\b/.test(lower) ||
     /\b(?:klaim|dapatkan|kesempatan|menangkan)\b/.test(beforeAmount));
  const paymentDestination = PAYMENT_DESTINATION_EWALLET.test(lower);
  const incomingApparent = strongIncoming || weakIncoming ||
    paymentDestination || looksLikeIncomingEwalletNotification(s);
  const clearIncoming = strongIncoming && amount !== null &&
    !outgoing && !failed && !conditionalPromo && !paymentDestination;
  let action;
  let reason;
  if (chat) {
    // BC/tagihan/chat yang diteruskan tidak pernah mengkredit
    // otomatis walau isinya meniru notifikasi pembayaran.
    if (amount !== null && incomingApparent) {
      action = 'review'; reason = 'chat_menyerupai_pembayaran_masuk';
    } else { action = 'ignore_log'; reason = 'chat_bukan_pembayaran_masuk'; }
  } else if (promo) {
    if (clearIncoming) { action = 'process'; reason = 'masuk_kuat_promo_embel'; }
    else if (incomingApparent && (amount !== null ||
        /(?:rp\.?|idr)\s*[\d.,]+/i.test(s))) {
      action = 'review'; reason = conditionalPromo
        ? 'promo_bersyarat_menyerupai_masuk' : 'promo_menyerupai_masuk_ambigu';
    } else { action = 'ignore_log'; reason = 'promo_murni'; }
  } else if (clearIncoming ||
      (amount !== null && weakIncoming && !outgoing && !failed &&
       !paymentDestination)) {
    action = 'process'; reason = 'masuk_jelas';
  } else if (incomingApparent && !failed &&
      (amount !== null || /(?:rp\.?|idr)\s*[\d.,]+/i.test(s))) {
    // Bertujuan/bertentangan arah keluar / nominal ambigu:
    // jangan kredit tebakan, jangan hilang.
    action = 'review'; reason = paymentDestination
      ? 'pembayaran_bertujuan_arah_ragu'
      : 'masuk_ambigu_atau_bertentangan';
  } else if (!failed && !outgoing && amount !== null && amount >= 1000) {
    // Notifikasi whitelist bernominal masuk akal tanpa petunjuk
    // arah: tidak boleh hilang diam-diam, tetapi juga tidak
    // dikredit tebakan — log + Money Review.
    action = 'review'; reason = 'nominal_tanpa_arah_jelas';
  } else { action = 'ignore'; reason = 'bukan_pembayaran_masuk'; }
  return { action, amount, strongIncoming, weakIncoming, outgoing,
    failed, conditionalPromo, incomingApparent, paymentDestination,
    reason };
}
/**
 * Teks isi notifikasi e-wallet dari payload webhook (body +
 * query): HANYA isi notifikasi, bukan metadata pengiriman.
 * APK mengirim timestamp = waktu notifikasi (postTime) dan
 * event_id per kejadian; keduanya TIDAK boleh masuk teks:
 * dulu timestamp ikut rawText sehingga sidik jari pembayaran
 * identik kedua berbeda, lolos dedupe 24 jam, dan bisa
 * auto-kredit ke kandidat lain bernominal sama. Identitas
 * kejadian tetap event_id; kesamaan isi dinilai dari teks
 * bersih ini (retry notifikasi sama <15 menit duplicate,
 * identik kedua event beda masuk Money Review).
 * Field rahasia/layanan/event/waktu/metadata dibuang; field
 * isi lain (title/content/text/message/dll) dipertahankan
 * urutan kirimnya, dedupe nilai persis sama.
 */
const EWALLET_METADATA_FIELDS = new Set([
  'service', 'app', 'packagename', 'package_name', 'package',
  'event_id', 'eventid', 'idempotency_key', 'idempotencykey',
  'timestamp', 'time', 'date', 'datetime', 'posttime',
  'post_time', 'posted_at', 'postedat', 'notification_time',
  'notificationtime', 'notif_time', 'received_at', 'sent_at',
  'created_at', 'updated_at', 'notification_id',
  'notification_key', 'sbn_key', 'key_id',
]);
function extractEwalletNotificationText(sources) {
  const texts = [];
  for (const src of (Array.isArray(sources) ? sources : [sources])) {
    if (typeof src === 'string') { texts.push(src); continue; }
    if (!src || typeof src !== 'object') continue;
    for (const key of Object.keys(src)) {
      const val = src[key];
      if (typeof val !== 'string' && typeof val !== 'number') continue;
      const kLc = key.toLowerCase();
      if (['secret', 'token', 'key', 'password', 'pass']
        .some((k) => kLc.includes(k))) continue;
      if (EWALLET_METADATA_FIELDS.has(kLc)) continue;
      texts.push(String(val));
    }
  }
  return Array.from(new Set(texts))
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');
}
function fingerprint(parts) {
  const norm = (Array.isArray(parts) ? parts : [parts]).map(x => String(x ?? '').trim().toLowerCase().replace(/\s+/g, ' ')).join('|');
  return crypto.createHash('sha256').update(norm).digest('hex');
}

/** Skema pagar Audit32. Idempoten; duplikat existing tidak crash: index dilewati + dicatat ke money_schema_warnings. */
const _schemaCache = new WeakMap();
function ensureMoneyAudit32Schema(dbIn, opts = {}) {
  const db = getDb(dbIn);
  // Audit33 R3: sekali per proses/koneksi. Drop/recreate trigger +
  // warning bengkak tiap operasi dihentikan; startup config/database
  // yang menjalankan pertama. force=true hanya migrasi/tes eksplisit.
  if (!opts.force && _schemaCache.has(db)) return _schemaCache.get(db);
  const warnings = [];
  const execSafe = (sql, label) => { try { db.exec(sql); } catch (e) { warnings.push({ label, error: String(e.message || e) }); } };
  execSafe(`CREATE TABLE IF NOT EXISTS money_schema_warnings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, detail TEXT,
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'warnings-table');
  execSafe(`CREATE TABLE IF NOT EXISTS money_dedupe_events (
    dedupe_key TEXT PRIMARY KEY, kind TEXT DEFAULT '', entity_type TEXT DEFAULT '',
    entity_id TEXT DEFAULT '', payload_hash TEXT DEFAULT '', result_json TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'dedupe');
  execSafe(`CREATE TABLE IF NOT EXISTS money_review_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT DEFAULT '', entity_type TEXT DEFAULT '',
    entity_id TEXT DEFAULT '', order_id TEXT DEFAULT '', amount INTEGER,
    reason TEXT DEFAULT '', payload_json TEXT DEFAULT '', status TEXT DEFAULT 'pending',
    dedupe_key TEXT UNIQUE, created_at DATETIME DEFAULT (NOW_LOCAL()),
    resolved_at DATETIME, resolved_by TEXT DEFAULT '', resolution TEXT DEFAULT '')`, 'review');
  execSafe(`CREATE TABLE IF NOT EXISTS money_reversals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, reversal_key TEXT UNIQUE NOT NULL,
    kind TEXT DEFAULT '', entity_type TEXT DEFAULT '', entity_id TEXT DEFAULT '',
    order_id TEXT DEFAULT '', amount INTEGER DEFAULT 0, status TEXT DEFAULT 'done',
    detail_json TEXT DEFAULT '', created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'reversals');
  execSafe(`CREATE TABLE IF NOT EXISTS money_debts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_type TEXT DEFAULT '', owner_id TEXT DEFAULT '',
    amount INTEGER NOT NULL DEFAULT 0, reason TEXT DEFAULT '', status TEXT DEFAULT 'open',
    dedupe_key TEXT UNIQUE, created_at DATETIME DEFAULT (NOW_LOCAL()),
    settled_at DATETIME, settled_by TEXT DEFAULT '')`, 'debts');
  execSafe(`CREATE TABLE IF NOT EXISTS payment_link_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, entity_type TEXT DEFAULT '', entity_id TEXT DEFAULT '',
    gateway TEXT DEFAULT '', method TEXT DEFAULT '', order_id TEXT DEFAULT '',
    link TEXT DEFAULT '', amount INTEGER, status TEXT DEFAULT 'active',
    expires_at TEXT DEFAULT '', created_at DATETIME DEFAULT (NOW_LOCAL()),
    superseded_at DATETIME, supersede_reason TEXT DEFAULT '')`, 'link-history');
  execSafe(`CREATE UNIQUE INDEX IF NOT EXISTS idx_plh_order ON payment_link_history(order_id) WHERE order_id <> ''`, 'link-order-unique');
  execSafe(`CREATE INDEX IF NOT EXISTS idx_plh_entity ON payment_link_history(entity_type, entity_id, status)`, 'link-entity');
  execSafe(`CREATE TABLE IF NOT EXISTS proof_hash_registry (
    proof_hash TEXT PRIMARY KEY, entity_type TEXT DEFAULT '', entity_id TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'proof-hash');
  execSafe(`CREATE TABLE IF NOT EXISTS cashier_money_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT, cashier_key TEXT DEFAULT '', kind TEXT DEFAULT '',
    entity_type TEXT DEFAULT '', entity_id TEXT DEFAULT '', amount INTEGER DEFAULT 0,
    dedupe_key TEXT UNIQUE, note TEXT DEFAULT '',
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'cashier-ledger');
  execSafe(`CREATE TABLE IF NOT EXISTS broadcast_send_log (
    dedupe_key TEXT PRIMARY KEY, phone TEXT DEFAULT '', period_key TEXT DEFAULT '',
    status TEXT DEFAULT 'claimed', payload_json TEXT DEFAULT '', period TEXT DEFAULT '',
    customer_ids TEXT DEFAULT '', updated_at DATETIME,
    created_at DATETIME DEFAULT (NOW_LOCAL()), sent_at DATETIME)`, 'broadcast-log');

  execSafe(`CREATE TABLE IF NOT EXISTS payment_link_claims (
    claim_key TEXT PRIMARY KEY, entity_type TEXT DEFAULT '', entity_id TEXT DEFAULT '',
    gateway TEXT DEFAULT '', method TEXT DEFAULT '', status TEXT DEFAULT 'claimed',
    expires_at_ms INTEGER DEFAULT 0, created_at DATETIME DEFAULT (NOW_LOCAL()),
    updated_at DATETIME)`, 'link-claims');
  execSafe(`CREATE TABLE IF NOT EXISTS batch_settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER NOT NULL,
    agent_id INTEGER, amount INTEGER NOT NULL DEFAULT 0, actor TEXT DEFAULT '',
    note TEXT DEFAULT '', dedupe_key TEXT UNIQUE,
    created_at DATETIME DEFAULT (NOW_LOCAL()))`, 'batch-settlements');

  // Kolom bantu (bila tabel ada).
  const addCol = (table, col, ddl) => {
    if (tableExists(db, table) && !hasCol(db, table, col)) execSafe(`ALTER TABLE ${table} ADD COLUMN ${ddl}`, `${table}.${col}`);
  };
  addCol('invoices', 'qris_snapshot_ids', 'qris_snapshot_ids TEXT');
  addCol('invoices', 'qris_snapshot_total', 'qris_snapshot_total INTEGER');
  addCol('invoices', 'payment_method', "payment_method TEXT DEFAULT ''");
  addCol('invoices', 'proof_url', "proof_url TEXT DEFAULT ''");
  addCol('invoices', 'proof_status', "proof_status TEXT DEFAULT ''");
  addCol('invoices', 'proof_hash', "proof_hash TEXT DEFAULT ''");
  addCol('customer_topup_requests', 'proof_url', "proof_url TEXT DEFAULT ''");
  addCol('customer_topup_requests', 'proof_status', "proof_status TEXT DEFAULT ''");
  addCol('customer_topup_requests', 'proof_hash', "proof_hash TEXT DEFAULT ''");
  addCol('agent_topup_requests', 'proof_url', "proof_url TEXT DEFAULT ''");
  addCol('agent_topup_requests', 'proof_status', "proof_status TEXT DEFAULT ''");
  addCol('agent_topup_requests', 'proof_hash', "proof_hash TEXT DEFAULT ''");
  addCol('public_voucher_orders', 'proof_status', "proof_status TEXT DEFAULT ''");
  addCol('public_voucher_orders', 'proof_hash', "proof_hash TEXT DEFAULT ''");
  addCol('customers', 'balance', 'balance INTEGER DEFAULT 0');
  addCol('voucher_batches', 'settlement_status', "settlement_status TEXT DEFAULT ''");
  addCol('voucher_batches', 'created_by_agent_id', 'created_by_agent_id INTEGER');
  addCol('agent_topup_requests', 'qris_unique_code', 'qris_unique_code INTEGER');
  addCol('agent_topup_requests', 'qris_amount_unique', 'qris_amount_unique INTEGER');
  addCol('agent_topup_requests', 'qris_assigned_at', 'qris_assigned_at DATETIME');
  addCol('broadcast_send_log', 'period', "period TEXT DEFAULT ''");
  addCol('broadcast_send_log', 'customer_ids', "customer_ids TEXT DEFAULT ''");
  addCol('broadcast_send_log', 'updated_at', 'updated_at DATETIME');
  addCol('cashier_money_ledger', 'status', "status TEXT DEFAULT 'recorded'");
  addCol('voucher_batches', 'settled_at', 'settled_at DATETIME');
  addCol('voucher_batches', 'settled_by', "settled_by TEXT DEFAULT ''");
  addCol('voucher_batches', 'settled_amount', 'settled_amount INTEGER');
  addCol('voucher_batches', 'settlement_note', "settlement_note TEXT DEFAULT ''");
  addCol('public_voucher_orders', 'idempotency_key', "idempotency_key TEXT DEFAULT ''");
  addCol('money_debts', 'settlement_note', "settlement_note TEXT DEFAULT ''");
  if (tableExists(db, 'public_voucher_orders') && hasCol(db, 'public_voucher_orders', 'idempotency_key')) {
    try {
      const dup = db.prepare(`SELECT idempotency_key, COUNT(*) c FROM public_voucher_orders
        WHERE idempotency_key IS NOT NULL AND idempotency_key<>'' GROUP BY idempotency_key HAVING c>1 LIMIT 1`).get();
      if (dup) warnings.push({ label: 'uniq-voucher-idempotency', error: 'duplikat existing, index dilewati' });
      else db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_audit33_voucher_idem ON public_voucher_orders(idempotency_key)
        WHERE idempotency_key IS NOT NULL AND idempotency_key<>''`);
    } catch (e) { warnings.push({ label: 'uniq-voucher-idempotency', error: String(e.message || e) }); }
  }
  for (const t of ['invoices','customer_topup_requests','agent_topup_requests','public_voucher_orders','public_donation_orders']) {
    addCol(t, 'payment_expires_at', 'payment_expires_at DATETIME');
    addCol(t, 'qris_unique_code', 'qris_unique_code INTEGER');
    addCol(t, 'qris_amount_unique', 'qris_amount_unique INTEGER');
    addCol(t, 'payment_order_id', "payment_order_id TEXT DEFAULT ''");
    addCol(t, 'payment_link', "payment_link TEXT DEFAULT ''");
    addCol(t, 'payment_gateway', "payment_gateway TEXT DEFAULT ''");
    addCol(t, 'payment_payload', 'payment_payload TEXT');
  }

  // UNIQUE index hanya bila tidak ada duplikat; bila ada, catat & lewati (jangan crash live).
  const uniqueIfClean = (label, dupSql, ddl) => {
    try {
      const dup = db.prepare(dupSql).get();
      if (dup) { warnings.push({ label, error: 'duplikat existing, index dilewati: ' + JSON.stringify(dup) }); return; }
      db.exec(ddl);
    } catch (e) { warnings.push({ label, error: String(e.message || e) }); }
  };
  if (tableExists(db, 'invoices')) {
    uniqueIfClean('uniq-invoice-period',
      `SELECT customer_id, period_month, period_year, COUNT(*) c FROM invoices GROUP BY customer_id, period_month, period_year HAVING c>1 LIMIT 1`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit32_invoice_period ON invoices(customer_id, period_month, period_year)`);
    if (hasCol(db, 'invoices', 'payment_order_id')) uniqueIfClean('uniq-invoice-order',
      `SELECT payment_order_id, COUNT(*) c FROM invoices WHERE payment_order_id IS NOT NULL AND payment_order_id<>'' GROUP BY payment_order_id HAVING c>1 LIMIT 1`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit32_invoice_order ON invoices(payment_order_id) WHERE payment_order_id IS NOT NULL AND payment_order_id<>''`);
    if (hasCol(db, 'invoices', 'qris_amount_unique')) uniqueIfClean('uniq-invoice-qris-active',
      `SELECT qris_amount_unique, COUNT(*) c FROM invoices WHERE LOWER(TRIM(COALESCE(status,'')))='unpaid' AND qris_amount_unique IS NOT NULL GROUP BY qris_amount_unique HAVING c>1 LIMIT 1`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit32_invoice_qris ON invoices(qris_amount_unique) WHERE LOWER(TRIM(COALESCE(status,'')))='unpaid' AND qris_amount_unique IS NOT NULL`);
  }
  for (const t of ['public_voucher_orders', 'customer_topup_requests', 'public_donation_orders']) {
    if (!tableExists(db, t)) continue;
    if (hasCol(db, t, 'payment_order_id')) uniqueIfClean(`uniq-${t}-order`,
      `SELECT payment_order_id, COUNT(*) c FROM ${t} WHERE payment_order_id IS NOT NULL AND payment_order_id<>'' GROUP BY payment_order_id HAVING c>1 LIMIT 1`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit32_${t}_order ON ${t}(payment_order_id) WHERE payment_order_id IS NOT NULL AND payment_order_id<>''`);
    if (hasCol(db, t, 'qris_amount_unique')) uniqueIfClean(`uniq-${t}-qris-active`,
      `SELECT qris_amount_unique, COUNT(*) c FROM ${t} WHERE LOWER(TRIM(COALESCE(status,'')))='pending' AND qris_amount_unique IS NOT NULL GROUP BY qris_amount_unique HAVING c>1 LIMIT 1`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit32_${t}_qris ON ${t}(qris_amount_unique) WHERE LOWER(TRIM(COALESCE(status,'')))='pending' AND qris_amount_unique IS NOT NULL`);
  }
  if (tableExists(db, 'collector_payment_requests')) {
    uniqueIfClean('uniq-collector-pending-invoice',
      `SELECT invoice_id, COUNT(*) c FROM collector_payment_requests WHERE LOWER(TRIM(COALESCE(status,'')))='pending' GROUP BY invoice_id HAVING c>1 LIMIT 1`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit32_collector_pending ON collector_payment_requests(invoice_id) WHERE LOWER(TRIM(COALESCE(status,'')))='pending'`);
  }
  // CHECK via trigger untuk tabel existing (insert+update).
  const guardTrigger = (table, name, whenSql, msg) => {
    if (!tableExists(db, table)) return;
    execSafe(`DROP TRIGGER IF EXISTS ${name}_ins`, name);
    execSafe(`DROP TRIGGER IF EXISTS ${name}_upd`, name);
    execSafe(`CREATE TRIGGER ${name}_ins BEFORE INSERT ON ${table} WHEN ${whenSql.replaceAll('NEW.', 'NEW.')} BEGIN SELECT RAISE(ABORT, '${msg}'); END`, name + '-ins');
    execSafe(`CREATE TRIGGER ${name}_upd BEFORE UPDATE ON ${table} WHEN ${whenSql} BEGIN SELECT RAISE(ABORT, '${msg}'); END`, name + '-upd');
  };
  if (tableExists(db, 'invoices') && hasCol(db, 'invoices', 'amount'))
    guardTrigger('invoices', 'trg_audit32_invoice_amount',
      `NEW.amount IS NULL OR NEW.amount < 0 OR NEW.amount <> CAST(NEW.amount AS INTEGER) OR NEW.amount > ${MAX_MONEY}`,
      'nominal tagihan wajib integer 0..100jt');
  for (const [t, col] of [['customers', 'balance'], ['agents', 'balance']]) {
    if (tableExists(db, t) && hasCol(db, t, col))
      guardTrigger(t, `trg_audit32_${t}_balance`,
        `NEW.${col} IS NOT NULL AND (NEW.${col} < 0 OR NEW.${col} <> CAST(NEW.${col} AS INTEGER))`,
        'saldo tidak boleh negatif/desimal');
  }
  for (const t of ['expenses', 'cash_in', 'agent_topup_requests', 'public_voucher_orders', 'voucher_packages', 'packages']) {
    const col = t === 'packages' || t === 'voucher_packages' ? 'price' : 'amount';
    if (tableExists(db, t) && hasCol(db, t, col))
      guardTrigger(t, `trg_audit32_${t}_amount`,
        `NEW.${col} IS NOT NULL AND (NEW.${col} < 0 OR NEW.${col} <> CAST(NEW.${col} AS INTEGER) OR NEW.${col} > ${MAX_MONEY})`,
        'nominal wajib integer >=0');
  }
  // FK cascade tidak bisa diubah tanpa rebuild tabel (berisiko live);
  // pagar aplikasi: trigger cegah hapus pelanggan/seller berriwayat.
  if (tableExists(db, 'customers') && tableExists(db, 'invoices')) {
    execSafe(`DROP TRIGGER IF EXISTS trg_audit32_customer_delete_guard`, 'cust-del');
    execSafe(`CREATE TRIGGER trg_audit32_customer_delete_guard BEFORE DELETE ON customers
      WHEN EXISTS (SELECT 1 FROM invoices WHERE customer_id=OLD.id)
        OR EXISTS (SELECT 1 FROM collector_payment_requests WHERE customer_id=OLD.id)
      BEGIN SELECT RAISE(ABORT, 'pelanggan berriwayat tagihan tidak boleh dihapus'); END`, 'cust-del');
  }
  if (tableExists(db, 'agents') && tableExists(db, 'agent_transactions')) {
    execSafe(`DROP TRIGGER IF EXISTS trg_audit32_agent_delete_guard`, 'agent-del');
    execSafe(`CREATE TRIGGER trg_audit32_agent_delete_guard BEFORE DELETE ON agents
      WHEN EXISTS (SELECT 1 FROM agent_transactions WHERE agent_id=OLD.id)
        OR COALESCE(OLD.balance,0) <> 0
      BEGIN SELECT RAISE(ABORT, 'seller berriwayat/saldo tidak boleh dihapus'); END`, 'agent-del');
  }
  // Tabrakan nominal unik LINTAS tabel (invoice/voucher/topup
  // pelanggan/donasi/topup seller): allocator aplikasi sudah
  // memeriksa, trigger ini pagar terakhir race alokasi->insert
  // dan jalur tulis lain. Nominal aktif yang sama di entitas
  // lain = ABORT, bukan dua kandidat auto payment ambigu.
  // Baris lama yang sudah dobel tidak disentuh; hanya tulis
  // baru/berubah status-nominal yang dijaga.
  {
    const qrisTables = [
      ['invoices', 'unpaid'],
      ['public_voucher_orders', 'pending'],
      ['customer_topup_requests', 'pending'],
      ['public_donation_orders', 'pending'],
      ['agent_topup_requests', 'pending'],
    ].filter(([t]) => tableExists(db, t) &&
      hasCol(db, t, 'qris_amount_unique') && hasCol(db, t, 'status'));
    for (const [table, activeStatus] of qrisTables) {
      const clash = qrisTables.map(([other, otherStatus]) =>
        `EXISTS (SELECT 1 FROM ${other} WHERE ` +
        `LOWER(TRIM(COALESCE(status,'')))='${otherStatus}' AND ` +
        `qris_amount_unique = NEW.qris_amount_unique` +
        (other === table ? ' AND id <> NEW.id' : '') + ')'
      ).join(' OR ');
      const when = `NEW.qris_amount_unique IS NOT NULL AND ` +
        `NEW.qris_amount_unique > 0 AND ` +
        `LOWER(TRIM(COALESCE(NEW.status,'')))='${activeStatus}' AND (${clash})`;
      const msg = 'nominal QRIS unik tabrakan dengan data aktif lain';
      execSafe(`DROP TRIGGER IF EXISTS trg_qris_clash_${table}_ins`, 'qris-clash');
      execSafe(`DROP TRIGGER IF EXISTS trg_qris_clash_${table}_upd`, 'qris-clash');
      execSafe(`CREATE TRIGGER trg_qris_clash_${table}_ins BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${msg}'); END`, 'qris-clash-ins');
      execSafe(`CREATE TRIGGER trg_qris_clash_${table}_upd BEFORE UPDATE OF qris_amount_unique, status ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${msg}'); END`, 'qris-clash-upd');
    }
  }
  for (const w of warnings) {
    try { db.prepare('INSERT INTO money_schema_warnings (label, detail) VALUES (?,?)').run(w.label, w.error); } catch (_) {}
    try { console.warn('[Audit32] skema:', w.label, w.error); } catch (_) {}
  }
  const out = { warnings };
  _schemaCache.set(db, out);
  return out;
}

function claimDedupe(dbIn, key, kind = '', entityType = '', entityId = '') {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  // Audit33 F1: kontrak tunggal. Argumen ke-3 boleh objek
  // {kind, entityType, entityId} (pemanggil WA) atau posisi lama.
  // Return SELALU boolean; error non-unique dilempar (pemanggil
  // wajib menahan perintah, bukan menelan).
  if (kind && typeof kind === 'object') {
    entityId = kind.entityId ?? entityId;
    entityType = kind.entityType ?? entityType;
    kind = kind.kind ?? '';
  }
  const k = String(key || '').trim(); if (!k) return false;
  try {
    const r = db.prepare('INSERT INTO money_dedupe_events (dedupe_key, kind, entity_type, entity_id) VALUES (?,?,?,?)')
      .run(k, String(kind || ''), String(entityType || ''), String(entityId ?? ''));
    return r.changes === 1;
  } catch (e) { if (/unique|constraint/i.test(String(e.message))) return false; throw e; }
}
function queueReview(dbIn, { kind, entityType, entityId, orderId, amount, reason, payload, dedupeKey } = {}) {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const dk = dedupeKey || fingerprint([kind, entityType, entityId, orderId, amount]);
  try {
    const r = db.prepare(`INSERT INTO money_review_queue (kind, entity_type, entity_id, order_id, amount, reason, payload_json, dedupe_key)
      VALUES (?,?,?,?,?,?,?,?)`).run(String(kind || ''), String(entityType || ''), String(entityId ?? ''),
      String(orderId || ''), strictMoney(amount, { min: 0 }) , String(reason || ''),
      JSON.stringify(payload || {}).slice(0, 4000), dk);
    return { queued: r.changes === 1, id: r.lastInsertRowid, dedupeKey: dk };
  } catch (e) {
    if (!/unique|constraint/i.test(String(e.message))) throw e;
    const ex = db.prepare('SELECT * FROM money_review_queue WHERE dedupe_key=?').get(dk);
    if (!ex || String(ex.status || '').trim().toLowerCase() === 'pending')
      return { queued: false, duplicate: true, dedupeKey: dk };
    db.prepare(`UPDATE money_review_queue SET status='pending', amount=?, reason=?,
      payload_json=?, created_at=(NOW_LOCAL()), resolved_at=NULL, resolved_by='', resolution=''
      WHERE id=?`).run(strictMoney(amount, { min: 0 }), String(reason || ''),
      JSON.stringify(payload || {}).slice(0, 4000), ex.id);
    return { queued: true, revived: true, id: ex.id, dedupeKey: dk,
      alertKey: 'money-review:' + dk + ':revived:' + ex.id + ':' + (ex.resolved_at || '') };
  }
}
function alertAdminReview(db, info) {
  // Alert best-effort; antrean review persisten adalah bukti utama.
  try {
    require('./paymentNotifyService').notifyPaymentAdmin({
      dedupeKey: info.alertKey || 'money-review:' + (info.dedupeKey || fingerprint([info.kind, info.entityId, info.orderId, info.reason])),
      type: 'payment_failed', severity: 'warning',
      title: '⚠️ Pembayaran perlu review admin',
      body: String(info.reason || 'Perlu review pembayaran.').slice(0, 500),
      speech: 'Pembayaran perlu review admin.',
      payload: { kind: info.kind || '', entityType: info.entityType || '', entityId: info.entityId ?? null, amount: info.amount ?? null },
      text: `⚠️ *PEMBAYARAN PERLU REVIEW ADMIN*\n\n🧾 *Jenis:* ${info.kind || '-'}\n🔖 *Order/Entitas:* ${info.orderId || info.entityId || '-'}\n💰 *Nominal:* Rp ${Number(info.amount || 0).toLocaleString('id-ID')}\n📌 *Sebab:* ${info.reason || '-'}\n\nTidak dikredit otomatis. Periksa menu review pembayaran.`
    });
  } catch (_) {}
}
function queueReviewAndAlert(db, info) {
  const q = queueReview(db, info);
  if (q.queued) alertAdminReview(db, { ...info, dedupeKey: q.dedupeKey, alertKey: q.alertKey });
  return q;
}

/** Catat link aktif; link lama entity+method lain/force ditandai superseded. */
function recordPaymentLink(dbIn, { entityType, entityId, gateway, method, orderId, link, amount, expiresAt } = {}) {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const oid = String(orderId || '').trim(); if (!oid) return null;
  let out = null;
  db.transaction(() => {
    db.prepare(`UPDATE payment_link_history SET status='superseded', superseded_at=(NOW_LOCAL()),
      supersede_reason='link baru diterbitkan' WHERE entity_type=? AND entity_id=? AND LOWER(TRIM(COALESCE(status,'')))='active' AND order_id<>?`)
      .run(String(entityType || ''), String(entityId ?? ''), oid);
    const r = db.prepare(`INSERT INTO payment_link_history (entity_type, entity_id, gateway, method, order_id, link, amount, status, expires_at)
      VALUES (?,?,?,?,?,?,?,'active',?) ON CONFLICT(order_id) WHERE order_id <> '' DO UPDATE SET status='active', link=excluded.link,
      gateway=excluded.gateway, method=excluded.method, amount=excluded.amount, expires_at=excluded.expires_at`)
      .run(String(entityType || ''), String(entityId ?? ''), String(gateway || ''), String(method || ''),
        oid, String(link || ''), strictMoney(amount, { min: 0 }), String(expiresAt || ''));
    out = { changes: r.changes, orderId: oid };
  })();
  return out;
}
function paymentLinkState(dbIn, orderId) {
  const db = getDb(dbIn);
  if (!tableExists(db, 'payment_link_history')) return null;
  return db.prepare('SELECT * FROM payment_link_history WHERE order_id=?').get(String(orderId || '')) || null;
}
function reusablePaymentLink(dbIn, { entityType, entityId, gateway, method } = {}) {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const row = db.prepare(`SELECT * FROM payment_link_history WHERE entity_type=? AND entity_id=? AND LOWER(TRIM(COALESCE(status,'')))='active'
    ORDER BY id DESC LIMIT 1`).get(String(entityType || ''), String(entityId ?? ''));
  if (!row || !row.link) return null;
  if (gateway && String(row.gateway || '').toLowerCase() !== String(gateway).toLowerCase()) return null;
  if (method && String(row.method || '').toLowerCase() !== String(method).toLowerCase()) return null;
  if (row.expires_at) {
    const exp = Date.parse(row.expires_at);
    if (Number.isFinite(exp) && exp <= Date.now()) {
      try { db.prepare("UPDATE payment_link_history SET status='expired' WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='active'").run(row.id); } catch (_) {}
      return null;
    }
  }
  return row;
}

/** Batas harian kasir + ledger. kind: customer_balance|voucher_single */
function cashierDailyUsage(dbIn, cashierKey, kind) {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const day = nowLocal(db).slice(0, 10);
  const r = db.prepare(`SELECT COALESCE(SUM(amount),0) total, COUNT(*) c FROM cashier_money_ledger
    WHERE cashier_key=? AND kind=? AND substr(created_at,1,10)=?
      AND COALESCE(status,'recorded') <> 'released'`).get(String(cashierKey || ''), String(kind || ''), day);
  return { total: Number(r?.total || 0), count: Number(r?.c || 0), day };
}
function assertAndRecordCashierMoney(dbIn, opts = {}) {
  return reserveCashierMoney(dbIn, { ...opts, status: 'recorded' });
}
/**
 * Audit33 F7: reservasi batas harian kasir ATOMIK (cek usage +
 * insert ledger satu transaksi sinkron) SEBELUM efek eksternal
 * (await topup/MikroTik). Paralel tidak bisa sama-sama lolos cek.
 * status: reserved (sebelum efek) -> recorded (efek terbukti) |
 * released (hanya terbukti tanpa efek). Usage menghitung
 * reserved+recorded, bukan released.
 */
function reserveCashierMoney(dbIn, { cashierKey, cashierName, kind, amount, entityType, entityId, dedupeKey, note, status = 'reserved' } = {}) {
  cashierKey = cashierKey || cashierName || '';
  if (kind === 'cashier_voucher') kind = 'voucher_single';
  const db = getDb(dbIn);
  const amt = strictMoney(amount, { min: 1 });
  if (amt === null) throw moneyError('Nominal kasir tidak valid.', 400);
  ensureMoneyAudit32Schema(db);
  const dk = dedupeKey || fingerprint(['cashier', cashierKey, kind, entityType, entityId, amt, nowLocal(db), Math.random()]);
  const limits = { customer_balance: CASHIER_DAILY_CUSTOMER_BALANCE_MAX, voucher_single: CASHIER_DAILY_VOUCHER_MAX };
  const limit = limits[kind];
  let out = null;
  const run = () => {
    const existing = db.prepare('SELECT * FROM cashier_money_ledger WHERE dedupe_key=?').get(dk);
    if (existing && String(existing.status || 'recorded') !== 'released') {
      out = { recorded: false, reserved: false, duplicate: true, dedupeKey: dk, id: existing.id };
      return;
    }
    if (limit) {
      const usage = cashierDailyUsage(db, cashierKey, kind);
      if (kind === 'voucher_single' && usage.count >= CASHIER_DAILY_VOUCHER_COUNT_MAX)
        throw moneyError(`Batas voucher satuan kasir hari ini tercapai (${CASHIER_DAILY_VOUCHER_COUNT_MAX} voucher). Minta Admin.`, 403);
      if (usage.total + amt > limit)
        throw moneyError(`Batas harian kasir tercapai (maks Rp ${limit.toLocaleString('id-ID')}/hari untuk ini, sudah Rp ${usage.total.toLocaleString('id-ID')}). Minta Admin.`, 403);
    }
    if (existing) { // released lama dipakai lagi untuk percobaan sah berikutnya
      const r = db.prepare(`UPDATE cashier_money_ledger SET cashier_key=?, kind=?, entity_type=?,
        entity_id=?, amount=?, note=?, status=?, created_at=(NOW_LOCAL()) WHERE id=? AND status='released'`)
        .run(String(cashierKey || ''), String(kind || ''), String(entityType || ''),
          String(entityId ?? ''), amt, String(note || ''), status, existing.id);
      out = { recorded: r.changes === 1, reserved: r.changes === 1, dedupeKey: dk, id: existing.id };
      return;
    }
    const r = db.prepare(`INSERT INTO cashier_money_ledger (cashier_key, kind, entity_type, entity_id, amount, dedupe_key, note, status)
      VALUES (?,?,?,?,?,?,?,?)`).run(String(cashierKey || ''), String(kind || ''), String(entityType || ''),
      String(entityId ?? ''), amt, dk, String(note || ''), status);
    out = { recorded: r.changes === 1, reserved: r.changes === 1, dedupeKey: dk, id: Number(r.lastInsertRowid) };
  };
  if (typeof db.transaction === 'function') db.transaction(run)(); else run();
  return out;
}
function confirmCashierReservation(dbIn, dedupeKey) {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const r = db.prepare(`UPDATE cashier_money_ledger SET status='recorded'
    WHERE dedupe_key=? AND COALESCE(status,'recorded')='reserved'`).run(String(dedupeKey || ''));
  return { changes: r.changes };
}
function releaseCashierReservation(dbIn, dedupeKey, provenNoEffect) {
  // Lepas HANYA terbukti tanpa efek; tanpa bukti reservasi tetap
  // mengikat batas (lebih aman daripada tembus batas).
  if (provenNoEffect !== true) return { changes: 0, held: true };
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const r = db.prepare(`UPDATE cashier_money_ledger SET status='released'
    WHERE dedupe_key=? AND COALESCE(status,'recorded')='reserved'`).run(String(dedupeKey || ''));
  return { changes: r.changes };
}

/** Registrasi hash bukti bayar lintas entitas. true=baru, false=sudah dipakai entitas lain/sama. */
function claimProofHash(dbIn, hash, entityType, entityId) {
  const db = getDb(dbIn); ensureMoneyAudit32Schema(db);
  const h = String(hash || '').trim().toLowerCase();
  if (!h) return { ok: true, duplicateSame: false };
  const existing = db.prepare('SELECT * FROM proof_hash_registry WHERE proof_hash=?').get(h);
  if (existing) {
    const same = String(existing.entity_type) === String(entityType) &&
      String(existing.entity_id) === String(entityId);
    return { ok: same, duplicateSame: same, duplicateOther: !same };
  }
  try {
    db.prepare('INSERT INTO proof_hash_registry (proof_hash, entity_type, entity_id) VALUES (?,?,?)')
      .run(h, String(entityType || ''), String(entityId ?? ''));
    return { ok: true, duplicateSame: false };
  } catch (_) { return { ok: false, duplicateSame: false, duplicateOther: true }; }
}

module.exports = {
  MAX_MONEY, CASHIER_DAILY_CUSTOMER_BALANCE_MAX, CASHIER_DAILY_VOUCHER_MAX, CASHIER_DAILY_VOUCHER_COUNT_MAX,
  getDb, tableExists, columns, hasCol, nowLocal, strictMoney, moneyError,
  normalizeGuardKey, parseRupiahToken, parseIncomingEwalletAmount,
  looksLikeIncomingEwalletNotification, classifyEwalletNotification,
  extractEwalletNotificationText, fingerprint,
  ensureMoneyAudit32Schema, claimDedupe, queueReview, queueReviewAndAlert, alertAdminReview,
  recordPaymentLink, paymentLinkState, reusablePaymentLink,
  cashierDailyUsage, assertAndRecordCashierMoney, reserveCashierMoney,
  confirmCashierReservation, releaseCashierReservation, claimProofHash,
};
