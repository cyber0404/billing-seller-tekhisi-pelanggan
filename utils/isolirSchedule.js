'use strict';
/**
 * Jadwal isolir + broadcast tagihan (logika murni, teruji fixture).
 * Keputusan Imam 21 Des 2026:
 * - Auto isolir mengikuti tanggal yang diinput per pelanggan
 *   (isolate_day): tanggal 2 ya tanggal 2, tanggal 5 ya tanggal 5,
 *   dan seterusnya. Tidak boleh sebelum tanggalnya pukul 12.00
 *   WIB; server yang mati lewat jam itu mengejar pada kesempatan
 *   pertama sesudahnya (besok pagi langsung, tidak menunggu
 *   pukul 12.00 lagi), termasuk bila sudah ganti bulan selama
 *   tunggakannya memang periode yang tanggal isolirnya lewat.
 * - Broadcast berlaku KESELURUHAN: satu tanggal untuk SEMUA
 *   pelanggan PPPoE aktif, tanggal 28 pukul 09.00 WIB, bukan
 *   hanya penunggak dan bukan per tanggal isolir pelanggan.
 */

function lastDayOfMonth(year, month1to12) {
  return new Date(year, month1to12, 0).getDate();
}

/** Tanggal isolir efektif pelanggan pada bulan tertentu. */
function effectiveIsolateDay(isolateDay, fallbackDay, year, month1to12) {
  // Keputusan Imam 29 Des 2026: default tanggal 2 tiap bulan,
  // kecuali request tanggal sah 1-31 per pelanggan. Nilai
  // kosong/rusak (0, 32, pecahan, teks) tidak ditebak jadi
  // tanggal lain: jatuh ke fallback sah, selain itu 2.
  const validDay = (v) => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return Number.isInteger(n) && n >= 1 && n <= 31 ? n : null;
  };
  const day = validDay(isolateDay) ?? validDay(fallbackDay) ?? 2;
  // Tanggal 29/30/31 di bulan pendek jatuh di hari terakhir bulan itu,
  // bukan loncat ke bulan berikutnya / tidak pernah isolir.
  return Math.min(day, lastDayOfMonth(year, month1to12));
}

/**
 * Pascabayar: isolir hanya bila momen isolir (tanggal isolir
 * pelanggan pukul 12.00 WIB) sudah lewat DAN ada tagihan belum
 * lunas yang momen isolirnya itu. Tepat tanggalnya: hanya mulai
 * pukul 12.00. Lewat tanggalnya (server mati, hidup besok pagi):
 * langsung dikejar pagi itu juga, tidak menunggu pukul 12.00
 * lagi. Tunggakan periode sebelum bulan berjalan momen
 * isolirnya pasti sudah lewat (termasuk ganti bulan: isolir
 * tgl 31 Jan terlewat, 1 Feb pagi langsung dikejar, bukan
 * menunggu 28 Feb); tunggakan periode depan tidak pernah.
 * unpaidPeriods/oldestUnpaidPeriodIndex memberi tahu periode
 * tunggakan tertua; tanpa itu hanya tunggakan bulan berjalan
 * yang diasumsikan (konservatif, tidak mengisolir dini).
 * `now` wajib sudah dalam WIB (pemanggil memakai getWibNow).
 */
function postpaidIsolationDue({ now, isolateDay, fallbackDay, unpaidCount,
  unpaidPeriods, oldestUnpaidPeriodIndex }) {
  const curIdx = now.getFullYear() * 12 + (now.getMonth() + 1);
  let oldestIdx = Number(oldestUnpaidPeriodIndex);
  if (!Number.isFinite(oldestIdx) && Array.isArray(unpaidPeriods)) {
    const idxs = unpaidPeriods
      .map((inv) => Number(inv?.period_year) * 12 + Number(inv?.period_month))
      .filter((idx) => Number.isFinite(idx) && idx > 0);
    if (idxs.length) oldestIdx = Math.min(...idxs);
  }
  if (!(oldestIdx > 0)) oldestIdx = NaN; // null/0/rusak bukan periode
  const hasUnpaid = Number(unpaidCount) > 0 || Number.isFinite(oldestIdx);
  if (!hasUnpaid) return false;
  if (Number.isFinite(oldestIdx)) {
    if (oldestIdx < curIdx) return true; // momen isolir periode itu lewat
    if (oldestIdx > curIdx) return false; // hanya periode depan
  }
  const day = effectiveIsolateDay(
    isolateDay, fallbackDay, now.getFullYear(), now.getMonth() + 1);
  if (now.getDate() > day) return true; // susulan: pagi pun dikejar
  return now.getDate() === day && now.getHours() >= 12;
}

/**
 * Tagihan yang menahan buka isolir: hanya yang sudah jatuh
 * tempo menurut tanggal isolir pelanggan pukul 12.00 WIB.
 * Periode sebelum bulan berjalan selalu menahan; periode bulan
 * berjalan hanya menahan bila momen isolirnya sudah lewat
 * (isolir tgl 20, hari ini 5 Jan, Des lunas Jan belum ->
 * buka isolir TIDAK ditahan, cron baru mengisolir 20 Jan;
 * tepat tgl 20 sebelum pukul 12.00 juga belum menahan);
 * periode bulan depan tidak pernah menahan (bayar dulu).
 * `now` wajib sudah dalam WIB; fallbackDay dari setting
 * isolir_day pemanggil, bukan angka tetap di sini.
 */
function blockingUnpaidInvoices({ now, isolateDay, fallbackDay,
  invoices } = {}) {
  const curIdx = now.getFullYear() * 12 + (now.getMonth() + 1);
  const day = effectiveIsolateDay(isolateDay, fallbackDay,
    now.getFullYear(), now.getMonth() + 1);
  return (Array.isArray(invoices) ? invoices : []).filter((inv) => {
    const idx = Number(inv?.period_year) * 12 + Number(inv?.period_month);
    if (!Number.isFinite(idx)) return true; // periode rusak: tahan, jangan tebak
    if (idx < curIdx) return true;
    if (idx === curIdx) {
      return now.getDate() > day ||
        (now.getDate() === day && now.getHours() >= 12);
    }
    return false;
  });
}

/**
 * Momen berakhir masa aktif prabayar dalam milidetik "jam
 * dinding WIB" (Date.UTC dari komponen WIB), satu tafsir dengan
 * WA/customerService (parseExpiredAtWibMs):
 * - tanggal saja 'YYYY-MM-DD' = akhir hari itu 23.59.59 WIB,
 *   BUKAN tengah malam awal hari (dulu `new Date('2027-01-02')`
 *   = 00.00 UTC sehingga prabayar terisolir dini di pagi
 *   tanggal berakhirnya);
 * - tanggal-jam tanpa zona = jam dinding WIB apa adanya;
 * - berzona eksplisit (Z/offset) = momen persis itu, dikonversi
 *   ke jam dinding WIB (+7) agar perbandingan tidak bergantung
 *   TZ server.
 * Tanggal kalender tidak sah (30 Feb, jam 24) = NaN.
 */
function prepaidExpiredWallMs(expiredAt) {
  if (expiredAt instanceof Date) {
    const t = expiredAt.getTime();
    return Number.isFinite(t) ? t + 7 * 3600000 : NaN;
  }
  const text = String(expiredAt ?? '').trim();
  if (!text) return NaN;
  const naive = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/
    .exec(text);
  if (naive) {
    const y = Number(naive[1]); const mo = Number(naive[2]);
    const d = Number(naive[3]);
    const dateOnly = naive[4] === undefined;
    const hh = dateOnly ? 23 : Number(naive[4]);
    const mm = dateOnly ? 59 : Number(naive[5]);
    const ss = dateOnly ? 59
      : (naive[6] === undefined ? 0 : Number(naive[6]));
    const ms = naive[7] === undefined ? 0
      : Number(naive[7].padEnd(3, '0'));
    const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 ||
        d > dim || hh > 23 || mm > 59 || ss > 59) return NaN;
    return Date.UTC(y, mo - 1, d, hh, mm, ss, ms);
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const t = Date.parse(text);
    return Number.isFinite(t) ? t + 7 * 3600000 : NaN;
  }
  return NaN;
}

/**
 * Prabayar: isolir tepat saat masa aktif berakhir, tidak
 * sebelum. `now` wajib jam dinding WIB (pemanggil memakai
 * getWibNow: komponen lokalnya = WIB apa pun TZ server), jadi
 * perbandingan memakai komponen now sebagai jam dinding WIB,
 * bukan epoch mentahnya (epoch getWibNow bergeser +7 jam di
 * server TZ=UTC dan membuat isolir dini).
 */
function prepaidIsolationDue({ now, expiredAt }) {
  if (!expiredAt || !(now instanceof Date) ||
      isNaN(now.getTime())) return false;
  const expWallMs = prepaidExpiredWallMs(expiredAt);
  if (!Number.isFinite(expWallMs)) return false;
  const nowWallMs = Date.UTC(now.getFullYear(), now.getMonth(),
    now.getDate(), now.getHours(), now.getMinutes(),
    now.getSeconds(), now.getMilliseconds());
  return nowWallMs >= expWallMs;
}

function broadcastKey(year, month1to12) {
  return 'gobesnet_broadcast_' + year + '-' +
    String(month1to12).padStart(2, '0');
}

/**
 * Perbaikan catch-up basi 26 Des 2026: campaign BC28 hanya boleh
 * dikejar paling lama 14 hari kalender sejak tanggal 28 campaign
 * itu (28 Des s.d. 11 Jan); lewat itu campaign ditutup
 * expired/skipped, bukan dikirim basi berminggu-minggu kemudian
 * dan bukan memblokir campaign bulan berjalan. Baseline adalah
 * campaign pertama yang sah untuk instalasi ini; campaign
 * sebelum baseline tidak pernah dikejar (mis. sisa sebagian
 * Nov 2026 tidak boleh terkirim 26/27 Des, dan instalasi segar
 * Feb 2027 tidak mengejar Jan).
 */
const BROADCAST_CATCHUP_MAX_AGE_DAYS = 14;
const BROADCAST_BASELINE_KEY = 'gobesnet_bc28_baseline';

function broadcastMonthIndex(year, month1to12) {
  return Number(year) * 12 + Number(month1to12);
}

/** 'YYYY-MM' sah -> {year, month, index}; selain itu null. */
function parseBroadcastBaseline(raw) {
  const hit = /^(\d{4})-(\d{2})$/.exec(String(raw || '').trim());
  if (!hit) return null;
  const year = Number(hit[1]);
  const month = Number(hit[2]);
  if (month < 1 || month > 12) return null;
  return { year, month, index: broadcastMonthIndex(year, month),
    label: hit[1] + '-' + hit[2] };
}

function broadcastBaselineLabel(year, month1to12) {
  return year + '-' + String(month1to12).padStart(2, '0');
}

/** Umur kalender (hari) campaign sejak tanggal 28-nya ke `now`. */
function broadcastCampaignAgeDays(now, year, month1to12) {
  const a = Date.UTC(year, month1to12 - 1, 28);
  const b = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((b - a) / 86400000);
}

function progressFromMap(progressByKey, key) {
  if (!progressByKey) return parseBroadcastProgress(null);
  const raw = progressByKey instanceof Map
    ? progressByKey.get(key) : progressByKey[key];
  return parseBroadcastProgress(raw === undefined ? null : raw);
}

/**
 * Keputusan BC28 murni. Campaign layak hanya bila >= baseline
 * (baseline kosong/invalid = tanpa batas bawah, khusus wrapper
 * kompatibel broadcastDue; cron selalu men-seed baseline dulu),
 * belum done/skipped, dan umur kalender sejak tgl 28 campaign
 * 0..14 hari. Tanggal >=28 hanya campaign bulan berjalan yang
 * dipertimbangkan (bulan lalu tidak memblokir); tanggal 1-27
 * hanya campaign bulan lalu bila layak.
 * Mengembalikan { due, key, catchUp, reason, closeKeys }:
 * closeKeys = campaign bulan lalu (dan campaign berjalan bila
 * pra-baseline pada tgl >=28) yang pra-baseline/lewat umur dan
 * belum terminal, untuk ditutup expired/skipped oleh pemanggil
 * tanpa menghapus sentIds.
 */
function broadcastDecision(now, opts = {}) {
  const baseline = parseBroadcastBaseline(opts.baseline);
  const progressByKey = opts.progressByKey || {};
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const curKey = broadcastKey(y, m);
  const prevKey = broadcastKey(prev.y, prev.m);
  const terminal = (p) => p.done === true || p.skipped === true;
  const closeKeys = [];
  const maybeClose = (key, cy, cm) => {
    if (terminal(progressFromMap(progressByKey, key))) return;
    const idx = broadcastMonthIndex(cy, cm);
    const praBaseline = baseline && idx < baseline.index;
    const expired = broadcastCampaignAgeDays(now, cy, cm) >
      BROADCAST_CATCHUP_MAX_AGE_DAYS;
    if ((praBaseline || expired) && !closeKeys.includes(key)) {
      closeKeys.push(key);
    }
  };
  maybeClose(prevKey, prev.y, prev.m);
  if (now.getHours() < 9) {
    const key = now.getDate() >= 28 ? curKey : prevKey;
    return { due: false, key, catchUp: false, reason: 'before-09-wib', closeKeys };
  }

  if (now.getDate() >= 28) {
    maybeClose(curKey, y, m);
    const prog = progressFromMap(progressByKey, curKey);
    if (baseline && broadcastMonthIndex(y, m) < baseline.index) {
      return { due: false, key: curKey, catchUp: false,
        reason: 'before-baseline', closeKeys };
    }
    if (terminal(prog)) {
      return { due: false, key: curKey, catchUp: false,
        reason: prog.skipped ? 'skipped' : 'already-done', closeKeys };
    }
    return { due: true, key: curKey, catchUp: now.getDate() > 28,
      reason: now.getDate() > 28 ? 'catch-up' : 'scheduled', closeKeys };
  }

  // Tanggal 1-27: hanya campaign bulan lalu, itu pun bila layak.
  const prog = progressFromMap(progressByKey, prevKey);
  if (baseline && broadcastMonthIndex(prev.y, prev.m) < baseline.index) {
    return { due: false, key: prevKey, catchUp: false,
      reason: 'before-baseline', closeKeys };
  }
  if (terminal(prog)) {
    return { due: false, key: prevKey, catchUp: false,
      reason: prog.skipped ? 'skipped' : 'already-done', closeKeys };
  }
  const age = broadcastCampaignAgeDays(now, prev.y, prev.m);
  if (age < 0 || age > BROADCAST_CATCHUP_MAX_AGE_DAYS) {
    return { due: false, key: prevKey, catchUp: false,
      reason: 'expired', closeKeys };
  }
  return { due: true, key: prevKey, catchUp: true,
    reason: 'catch-up', closeKeys };
}

/**
 * Wrapper kompatibel pemanggil/tes lama: tanpa baseline/progres
 * rinci, hanya himpunan kunci yang sudah done. Semantik baru:
 * tidak mengejar campaign basi/pra-jadwal — 26/27 Des due:false,
 * 28 Des due:true kunci Des, 30 Des/1 Jan due:true kunci Des,
 * 15 Jan due:false (lewat jendela 14 hari).
 */
function broadcastDue(now, doneKeys) {
  const done = doneKeys instanceof Set ? doneKeys : new Set(doneKeys || []);
  const progressByKey = {};
  for (const k of done) {
    progressByKey[k] = { exists: true, started: true, done: true, sentIds: [] };
  }
  return broadcastDecision(now, { baseline: null, progressByKey });
}

/**
 * Rencana seed baseline (murni; cron yang menulis ke DB):
 * - baseline sah yang sudah ada dipertahankan (idempoten);
 * - belum ada: '2026-12' bila ada penanda campaign 2026-11/12
 *   atau sekarang <= 11 Jan 2027 (instalasi GobesNet yang sedang
 *   berjalan menuju BC 28 Des 2026), selain itu bulan berjalan
 *   (instalasi segar tidak mengejar campaign sebelum ia ada).
 * closeKeys = campaign pra-baseline yang harus ditutup tanpa
 * menghapus sentIds: bulan lalu, bulan berjalan bila pra-baseline,
 * dan khusus 2026-11 bila baseline 2026-12 (walau seed baru jalan
 * Januari). Campaign >= baseline tidak disentuh seed.
 */
function planBroadcastBaseline(now, opts = {}) {
  const existing = parseBroadcastBaseline(opts.existingBaseline);
  const progressByKey = opts.progressByKey || {};
  let baseline = existing ? existing.label : null;
  let corrected = false;
  if (existing && existing.index > broadcastMonthIndex(now.getFullYear(), now.getMonth() + 1)) {
    baseline = broadcastBaselineLabel(now.getFullYear(), now.getMonth() + 1);
    corrected = true; // baseline masa depan tidak menutup campaign berjalan
  }
  if (!baseline) {
    const hasMarker = progressFromMap(progressByKey, broadcastKey(2026, 11)).exists ||
      progressFromMap(progressByKey, broadcastKey(2026, 12)).exists;
    const notAfter11Jan2027 = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) <=
      Date.UTC(2027, 0, 11);
    baseline = (hasMarker || notAfter11Jan2027)
      ? '2026-12'
      : broadcastBaselineLabel(now.getFullYear(), now.getMonth() + 1);
  }
  const base = parseBroadcastBaseline(baseline);
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  const candidates = [
    { key: broadcastKey(prev.y, prev.m), y: prev.y, m: prev.m },
    { key: broadcastKey(y, m), y, m }
  ];
  if (baseline === '2026-12') {
    candidates.push({ key: broadcastKey(2026, 11), y: 2026, m: 11 });
  }
  const closeKeys = [];
  for (const c of candidates) {
    if (broadcastMonthIndex(c.y, c.m) >= base.index) continue;
    const prog = progressFromMap(progressByKey, c.key);
    if (prog.done === true || prog.skipped === true) continue;
    if (!closeKeys.includes(c.key)) closeKeys.push(c.key);
  }
  return { baseline, seeded: !existing || corrected, corrected, closeKeys };
}

/** Bulan campaign dari kunci broadcast; null bila kunci asing. */
function parseBroadcastKey(key) {
  const hit = /^gobesnet_broadcast_(\d{4})-(\d{2})$/.exec(String(key || ''));
  if (!hit) return null;
  const year = Number(hit[1]);
  const month = Number(hit[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

const MONTHS_ID = ['', 'Januari', 'Februari', 'Maret', 'April', 'Mei',
  'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

/**
 * Masa layanan tagihan bulan depan campaign BC28, dari tanggal
 * isolir pelanggan ke tanggal isolir berikutnya. Contoh campaign
 * Des 2026, isolir tgl 2: tagihan Januari 2027 masa
 * 2 Januari 2027 – 2 Februari 2027 (isolir berikutnya 2 Feb 12.00, sesuai kata Imam).
 * Tanggal 29/30/31 di bulan pendek memakai hari terakhir bulan
 * itu, sama effectiveIsolateDay. Murni, tanpa mengubah nominal.
 */
function broadcastServiceWindow({ isolateDay, fallbackDay,
  campaignYear, campaignMonth } = {}) {
  const cy = Number(campaignYear);
  const cm = Number(campaignMonth);
  if (!Number.isSafeInteger(cy) || !Number.isSafeInteger(cm) ||
      cm < 1 || cm > 12) return null;
  const start = cm === 12 ? { y: cy + 1, m: 1 } : { y: cy, m: cm + 1 };
  const next = start.m === 12 ? { y: start.y + 1, m: 1 }
    : { y: start.y, m: start.m + 1 };
  const startDay = effectiveIsolateDay(isolateDay, fallbackDay, start.y, start.m);
  const nextDay = effectiveIsolateDay(isolateDay, fallbackDay, next.y, next.m);
  const end = new Date(next.y, next.m - 1, nextDay);
  // Imam: masa ditulis sampai tanggal isolir berikutnya (2 Jan–2 Feb).
  const fmt = (d, m, y) => `${d} ${MONTHS_ID[m]} ${y}`;
  return {
    invoiceYear: start.y, invoiceMonth: start.m,
    periodLabel: `${MONTHS_ID[start.m]} ${start.y}`,
    startLabel: fmt(startDay, start.m, start.y),
    endLabel: fmt(end.getDate(), end.getMonth() + 1, end.getFullYear()),
    nextIsolateLabel: fmt(nextDay, next.m, next.y),
    label: `${fmt(startDay, start.m, start.y)} – ` +
      `${fmt(end.getDate(), end.getMonth() + 1, end.getFullYear())}`
  };
}

/**
 * P1 26 Des 2026: pesan "sudah lunas" BC28 hanya boleh keluar
 * bila memang terbukti tidak ada kewajiban bulan depan.
 * Generate per pelanggan yang gagal/dilewati (tanpa paket,
 * paket rusak/tidak ditemukan, prabayar habis, status tagihan
 * bulan depan asing) membuat ringkasan tunggakan nol sehingga
 * dulu pelanggan menerima pesan lunas palsu tanpa QR.
 * Mengembalikan null bila aman dikirim (tagihan bulan depan
 * ada: unpaid = pesan tagihan, paid/lunas = pesan lunas;
 * prabayar yang masa aktifnya melewati masa layanan bulan
 * depan = memang tidak ada kewajiban), atau {reason, message}
 * bila penerima WAJIB ditahan: tidak dikirimi apa pun, tidak
 * ditandai selesai campaign, admin diberi tahu pemanggil.
 * customer memakai baris getAllCustomers (package_name /
 * package_billing_type hasil JOIN packages; keduanya kosong
 * padahal package_id terisi = paket tidak ditemukan).
 */
function broadcastNextInvoiceHold({ customer, nextInvoice,
  campaignYear, campaignMonth, fallbackDay } = {}) {
  const c = customer || {};
  if (nextInvoice) {
    const st = String(nextInvoice.status || '').trim().toLowerCase();
    if (st === 'paid' || st === 'lunas' || st === 'unpaid') return null;
    if (!(Number(nextInvoice.amount) > 0)) return null; // Rp0: tiada kewajiban
    return { reason: 'status-tagihan-bulan-depan-asing',
      message: 'status tagihan bulan depan belum terbaca (' +
        (st || 'kosong') + '), belum terbukti lunas' };
  }
  if (!c.package_id) {
    return { reason: 'tanpa-paket',
      message: 'pelanggan aktif belum memiliki paket, tagihan bulan depan tidak bisa diterbitkan' };
  }
  const billingType = c.package_billing_type !== undefined
    ? c.package_billing_type : c.billing_type;
  if (!String(c.package_name || '').trim() &&
      !String(billingType || '').trim()) {
    return { reason: 'paket-tidak-ditemukan',
      message: 'paket pelanggan tidak ditemukan/rusak, tagihan bulan depan tidak terbit' };
  }
  const isPrepaid = require('./moneyStatus')
    .isPrepaidBillingType(billingType);
  if (!isPrepaid) {
    return { reason: 'tagihan-bulan-depan-belum-terbit',
      message: 'tagihan bulan depan belum terbit (generate gagal/dilewati)' };
  }
  // Prabayar: lunas hanya bila masa aktif mencapai akhir masa
  // layanan bulan depan (tanggal isolir berikutnya pukul 12.00
  // WIB). Habis sebelum itu, atau masa aktif tidak terbaca,
  // bukan lunas untuk bulan depan.
  const win = broadcastServiceWindow({ isolateDay: c.isolate_day,
    fallbackDay, campaignYear, campaignMonth });
  if (!win) {
    return { reason: 'prabayar-periode-asing',
      message: 'periode campaign prabayar belum terbaca' };
  }
  const endIdx = win.invoiceYear * 12 + win.invoiceMonth + 1;
  const endYear = Math.floor((endIdx - 1) / 12);
  const endMonth = endIdx - endYear * 12;
  const endDay = effectiveIsolateDay(c.isolate_day, fallbackDay,
    endYear, endMonth);
  const windowEndMs = Date.UTC(endYear, endMonth - 1, endDay, 12 - 7);
  const rawExp = String(c.expired_at || '').trim();
  // Satu tafsir expired_at dengan WA/customerService: tanggal
  // saja = akhir hari 23.59.59 WIB (bukan awal hari), tanpa
  // zona = jam dinding WIB, Z/offset = momen persis. Helper
  // memberi jam dinding WIB; kurangi 7 jam menjadi epoch nyata
  // agar sebanding windowEndMs.
  const expWallMs = prepaidExpiredWallMs(rawExp);
  const expMs = Number.isFinite(expWallMs)
    ? expWallMs - 7 * 3600000 : NaN;
  if (!Number.isFinite(expMs)) {
    return { reason: 'prabayar-masa-aktif-asing',
      message: 'masa aktif prabayar belum terbaca, belum terbukti lunas bulan depan' };
  }
  if (expMs >= windowEndMs) return null;
  return { reason: 'prabayar-habis',
    message: 'masa aktif prabayar berakhir ' + rawExp +
      ' sebelum masa layanan bulan depan selesai (' +
      win.label + ')' };
}

function emptyBroadcastProgress() {
  return {
    sentIds: new Set(), done: false, skipped: false,
    exists: false, started: false, corrupt: false,
    startedAt: null, lastAttemptAt: null, lastBlockedReason: null,
    closedReason: null, closedAt: null,
    terminalFailedIds: new Set(), terminalReasons: {}, attempts: {}
  };
}

function idSetFrom(value) {
  const arr = value instanceof Set ? [...value]
    : (Array.isArray(value) ? value : []);
  return new Set(arr.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0));
}

function attemptsFrom(value) {
  const out = {};
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const id = Number(k);
      const n = Number(v);
      if (Number.isSafeInteger(id) && id > 0 &&
          Number.isSafeInteger(n) && n > 0) out[id] = n;
    }
  }
  return out;
}

function reasonsFrom(value) {
  const out = {};
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const id = Number(k);
      if (Number.isSafeInteger(id) && id > 0 && v) out[id] = String(v);
    }
  }
  return out;
}

function progressFromObject(obj) {
  const p = emptyBroadcastProgress();
  p.exists = Object.prototype.hasOwnProperty.call(obj, 'exists')
    ? obj.exists === true : true;
  // JSON lama {sentIds, done} tidak punya kolom started: campaign
  // itu jelas pernah dimulai. Format baru menulis started eksplisit
  // (campaign yang ditutup expired sebelum sempat jalan tetap
  // started:false).
  p.started = Object.prototype.hasOwnProperty.call(obj, 'started')
    ? obj.started === true : true;
  p.sentIds = idSetFrom(obj.sentIds);
  p.done = obj.done === true;
  p.skipped = obj.skipped === true;
  p.corrupt = obj.corrupt === true;
  p.startedAt = obj.startedAt ? String(obj.startedAt) : null;
  p.lastAttemptAt = obj.lastAttemptAt ? String(obj.lastAttemptAt) : null;
  p.lastBlockedReason = obj.lastBlockedReason
    ? String(obj.lastBlockedReason) : null;
  p.closedReason = obj.closedReason ? String(obj.closedReason) : null;
  p.closedAt = obj.closedAt ? String(obj.closedAt) : null;
  p.terminalFailedIds = idSetFrom(obj.terminalFailedIds);
  p.terminalReasons = reasonsFrom(obj.terminalReasons);
  p.attempts = attemptsFrom(obj.attempts);
  return p;
}

/**
 * Catatan progres broadcast tersimpan di app_settings kunci bulan:
 * - belum ada kunci (null/kosong) = exists:false, started:false;
 * - string ISO lama = bulan itu sudah selesai (kompatibel mundur),
 *   exists/started/done true;
 * - JSON lama {sentIds, done} = exists/started true;
 * - JSON rusak = corrupt:true, started:true, exists:true, belum
 *   done (campaign pernah dimulai tetapi catatannya hilang;
 *   anti-dobel penerima tetap dijaga claim persisten per nomor);
 * - JSON baru membawa started/skipped/closedReason,
 *   lastAttemptAt/lastBlockedReason, terminalFailedIds dan
 *   attempts per penerima.
 */
function parseBroadcastProgress(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return emptyBroadcastProgress();
  }
  if (typeof raw === 'object') return progressFromObject(raw);
  const text = String(raw).trim();
  if (!text) return emptyBroadcastProgress();
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        const p = emptyBroadcastProgress();
        p.exists = true; p.started = true; p.corrupt = true;
        return p;
      }
      return progressFromObject(obj);
    } catch (_) {
      const p = emptyBroadcastProgress();
      p.exists = true; p.started = true; p.corrupt = true;
      return p;
    }
  }
  const p = emptyBroadcastProgress();
  p.exists = true; p.started = true; p.done = true; // kunci lama = selesai
  return p;
}

/**
 * Nomor WA ternormalisasi untuk dedupe broadcast: semua ejaan
 * nomor yang sama jadi satu kunci — 0812…, +62 812…, 62812…,
 * 812… (tanpa 0/62), dan +62 0812… semuanya 62812…. Dulu
 * ejaan 812… lolos sebagai kunci berbeda sehingga nomor yang
 * sama bisa menerima broadcast dobel.
 */
function broadcastPhoneKey(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('620')) digits = '62' + digits.slice(3);
  else if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  return digits;
}

/**
 * Kelompokkan penerima broadcast per nomor: beberapa pelanggan bisa
 * berbagi satu nomor WA. Satu kiriman menandai SEMUA id di nomor itu
 * sudah menerima; bila salah satu id sudah tercatat terkirim bulan
 * ini, nomor itu tidak dikirimi lagi dan id sisanya dilaporkan
 * sebagai alreadyNotifiedIds (dulu id kedua justru dikirimi dobel
 * pada hari kejar berikutnya).
 * customers: yang sudah lolos saringan target, urutan dipertahankan.
 */
function groupBroadcastRecipients(customers, sentIds) {
  const sent = sentIds instanceof Set ? sentIds : new Set(sentIds || []);
  const byPhone = new Map();
  for (const c of (Array.isArray(customers) ? customers : [])) {
    const key = broadcastPhoneKey(c && c.phone);
    if (!key) continue;
    if (!byPhone.has(key)) byPhone.set(key, { customer: c, ids: [] });
    byPhone.get(key).ids.push(Number(c.id));
  }
  const targets = [];
  const alreadyNotifiedIds = [];
  for (const group of byPhone.values()) {
    if (group.ids.some((id) => sent.has(id))) {
      for (const id of group.ids) if (!sent.has(id)) alreadyNotifiedIds.push(id);
    } else {
      targets.push(group);
    }
  }
  return { targets, alreadyNotifiedIds };
}

/**
 * Serialisasi progres. Bentuk lama (sentIds, done) tetap sah;
 * bentuk baru (sentIds, done, extra) / (progressObject, done)
 * membawa started/skipped/closedReason, lastAttemptAt/
 * lastBlockedReason, terminalFailedIds, terminalReasons dan
 * attempts supaya penanda itu tidak hilang setiap penyimpanan
 * progres per penerima.
 */
function serializeBroadcastProgress(sentIds, done, extra) {
  let base = {};
  let ids = sentIds;
  if (sentIds && typeof sentIds === 'object' &&
      !(sentIds instanceof Set) && !Array.isArray(sentIds)) {
    base = sentIds;
    ids = sentIds.sentIds;
    if (done === undefined) done = sentIds.done;
  }
  const x = { ...base, ...(extra || {}) };
  const out = {
    sentIds: [...idSetFrom(ids)],
    done: done === true,
    started: Object.prototype.hasOwnProperty.call(x, 'started')
      ? x.started === true : true,
    at: new Date().toISOString()
  };
  if (x.skipped === true) out.skipped = true;
  if (x.startedAt) out.startedAt = String(x.startedAt);
  if (x.lastAttemptAt) out.lastAttemptAt = String(x.lastAttemptAt);
  if (x.lastBlockedReason) out.lastBlockedReason = String(x.lastBlockedReason);
  if (x.closedReason) out.closedReason = String(x.closedReason);
  if (x.closedAt) out.closedAt = String(x.closedAt);
  const terminal = [...idSetFrom(x.terminalFailedIds)];
  if (terminal.length) out.terminalFailedIds = terminal;
  const reasons = reasonsFrom(x.terminalReasons);
  if (Object.keys(reasons).length) out.terminalReasons = reasons;
  const attempts = attemptsFrom(x.attempts);
  if (Object.keys(attempts).length) out.attempts = attempts;
  return JSON.stringify(out);
}

/**
 * Klasifikasi gagal kirim BC28:
 * - 'guard-held': ditahan waGuard anti-spam, berhenti sesi ini;
 * - 'uncertain': mungkin sudah sampai, jangan retry sesi ini;
 * - 'permanent': penerima itu sendiri tidak bisa dikirimi
 *   (nomor invalid/tidak terdaftar) -> terminal per penerima,
 *   tidak menahan campaign selesai;
 * - 'systemic': banned/blocked/400/404 = masalah pengirim/sistem,
 *   hentikan sesi, penerima TIDAK ditandai terminal;
 * - 'retryable': gagal sementara lain, attempts persisten.
 */
function classifyBroadcastFailure(errorMessage) {
  const msg = String(errorMessage || '');
  if (/WA_GUARD_HELD/.test(msg)) return 'guard-held';
  if (/uncertain|timeout|timed out|ECONNRESET|socket/i.test(msg)) {
    return 'uncertain';
  }
  if (/banned|blocked|\b400\b|\b404\b/i.test(msg)) return 'systemic';
  if (/invalid.*(number|phone)|number.*not.*(found|registered|exist)|phone.*not.*(exist|registered)|not.*registered|user.*not.*found|not a whatsapp|no whatsapp|recipient.*not.*found|invalid.*recipient/i.test(msg)) {
    return 'permanent';
  }
  return 'retryable';
}

/** Ambang sistemik sesi: gagal permanen >10 atau >20% target. */
function broadcastSystemicThresholdExceeded(sessionTerminalCount, targetTotal) {
  const n = Number(sessionTerminalCount) || 0;
  const total = Number(targetTotal) || 0;
  return n > 10 || (total > 0 && n > total * 0.2);
}

const BROADCAST_MAX_SESSION_ATTEMPTS = 3;

/**
 * Catat satu kegagalan penerima (satu nomor, bisa banyak id)
 * ke progres persisten. Mengembalikan aksi untuk pemanggil:
 * { action, retryableDelta, terminalAdded, rolledBack }.
 * - permanent: id masuk terminalFailedIds; bila jumlah terminal
 *   sesi ini melewati ambang sistemik, SEMUA terminal sesi ini
 *   dibatalkan (rolledBack) dan sesi harus berhenti — pola itu
 *   lebih mirip gangguan sistem daripada nomor invalid massal.
 * - retryable: attempts per id naik sekali per sesi; mencapai
 *   3 sesi -> terminal 'gave-up', tidak lagi menahan done.
 * - systemic/guard-held/uncertain: tidak ada terminal/attempts.
 * done campaign = !guardHeld && retryableFailed===0, jadi
 * systemic/uncertain/rollback menyumbang retryableDelta 1
 * (rollback: sebanyak kelompok penerima yang dibatalkan).
 */
function recordBroadcastFailure(progress, ids, kind, opts = {}) {
  const idList = [...idSetFrom(ids)];
  const result = { action: kind, retryableDelta: 0,
    terminalAdded: [], rolledBack: [] };
  if (!progress || !idList.length) return result;
  if (!(progress.terminalFailedIds instanceof Set)) {
    progress.terminalFailedIds = idSetFrom(progress.terminalFailedIds);
  }
  if (!progress.terminalReasons || typeof progress.terminalReasons !== 'object') {
    progress.terminalReasons = {};
  }
  if (!progress.attempts || typeof progress.attempts !== 'object') {
    progress.attempts = {};
  }
  if (kind === 'permanent') {
    for (const id of idList) {
      if (!progress.terminalFailedIds.has(id)) {
        progress.terminalFailedIds.add(id);
        result.terminalAdded.push(id);
      }
      progress.terminalReasons[id] = 'permanent-recipient';
    }
    const sessionIds = [...idSetFrom(opts.sessionTerminalIds), ...idList];
    const sessionGroups = (Number(opts.sessionTerminalGroups) || 0) + 1;
    if (broadcastSystemicThresholdExceeded(sessionGroups, opts.targetTotal)) {
      for (const id of sessionIds) {
        if (progress.terminalFailedIds.delete(id)) result.rolledBack.push(id);
        delete progress.terminalReasons[id];
      }
      result.action = 'threshold-rollback';
      result.terminalAdded = [];
      result.retryableDelta = sessionGroups;
    } else {
      result.action = 'terminal';
    }
    return result;
  }
  if (kind === 'retryable') {
    let stillRetryable = false;
    for (const id of idList) {
      progress.attempts[id] = (Number(progress.attempts[id]) || 0) + 1;
      if (progress.attempts[id] >= BROADCAST_MAX_SESSION_ATTEMPTS) {
        if (!progress.terminalFailedIds.has(id)) {
          progress.terminalFailedIds.add(id);
          result.terminalAdded.push(id);
        }
        progress.terminalReasons[id] = 'gave-up';
      } else {
        stillRetryable = true;
      }
    }
    result.action = stillRetryable ? 'retryable' : 'gave-up';
    result.retryableDelta = stillRetryable ? 1 : 0;
    return result;
  }
  if (kind === 'systemic') {
    result.action = 'systemic-stop';
    result.retryableDelta = 1;
    return result;
  }
  if (kind === 'uncertain') {
    result.action = 'uncertain';
    result.retryableDelta = 1;
    return result;
  }
  result.action = 'guard-held';
  return result;
}


/**
 * Target broadcast tagihan tgl 28 (Imam 22 Des): SEMUA pelanggan
 * PPPoE aktif yang punya nomor WA, termasuk yang sudah lunas dan
 * prabayar. Bukan hanya penunggak. Pelanggan nonaktif, tanpa
 * secret PPPoE (mis. hotspot/voucher saja), atau tanpa nomor
 * tidak dikirimi. Pelanggan terisolir (suspended) IKUT sejak
 * hari pertama campaign bila includeSuspended (cron BC28 selalu
 * menyalakannya): yang sudah terisolir sebelum tgl 28 dan yang
 * baru terisolir di tengah hari/sesi BC tetap menerima QR
 * tagihan bulan depan, bukan dibuang lalu campaign ditandai
 * selesai tanpanya. Saringan tunggakan untuk suspended ada di
 * pemanggil. Dedupe nomor bersama di groupBroadcastRecipients.
 * Centang admin no_broadcast_tagihan=1 ("Jangan kirim Broadcast
 * Tagihan (tgl 28)") mengeluarkan pelanggan ITU saja di sini,
 * SEBELUM pengelompokan nomor: pelanggan lain yang berbagi nomor
 * WA yang sama tetap jadi target dan rincian tagihannya tetap
 * terkirim (rincian pelanggan yang dicentang tidak ikut).
 */
function broadcastTargets(customers, opts = {}) {
  return (Array.isArray(customers) ? customers : []).filter((c) => {
    if (!c) return false;
    if (require('./moneyStatus').parseMoneyBoolean(c.no_broadcast_tagihan) === true) return false;
    // Audit45 #3: alias 'aktif' = aktif; status kosong/asing
    // TIDAK dianggap aktif (dulu kosong jatuh ke 'active').
    const suspended = require('./moneyStatus').isCustomerIsolatedLegacyStatus(c.status);
    if (!require('./moneyStatus').isCustomerActiveStatus(c.status) &&
        !(opts.includeSuspended && suspended)) return false;
    if (!String(c.pppoe_username || '').trim()) return false;
    const phone = String(c.phone || '').trim();
    if (phone.length < 9 || !broadcastPhoneKey(phone)) return false;
    return true;
  });
}

module.exports = {
  broadcastTargets,
  lastDayOfMonth,
  effectiveIsolateDay,
  postpaidIsolationDue,
  blockingUnpaidInvoices,
  prepaidIsolationDue,
  prepaidExpiredWallMs,
  broadcastKey,
  broadcastDue,
  broadcastDecision,
  planBroadcastBaseline,
  parseBroadcastBaseline,
  broadcastCampaignAgeDays,
  BROADCAST_CATCHUP_MAX_AGE_DAYS,
  BROADCAST_BASELINE_KEY,
  BROADCAST_MAX_SESSION_ATTEMPTS,
  classifyBroadcastFailure,
  broadcastSystemicThresholdExceeded,
  recordBroadcastFailure,
  parseBroadcastKey,
  broadcastServiceWindow,
  broadcastNextInvoiceHold,
  parseBroadcastProgress,
  serializeBroadcastProgress,
  broadcastPhoneKey,
  groupBroadcastRecipients
};
