'use strict';
/**
 * Utilitas murni (tanpa dependensi) untuk chat/voice AI NOC publik/kiosk.
 *
 * Batas keamanan jalur ini:
 * - hanya data agregat wallboard (PPPoE dan Voucher selalu terpisah),
 * - tanpa tool/aksi, tanpa data pribadi pelanggan, keuangan, pembayaran,
 *   rahasia, dan tanpa perintah mengubah sistem,
 * - history dari klien adalah data tidak tepercaya: dibatasi 8 entri,
 *   peran system/tool dibuang, entri injeksi/rahasia dibuang.
 *
 * Pengecualian admin utama (keputusan Imam 2026-12-27): Cindy untuk
 * admin utama yang terautentikasi TIDAK menyensor password/token/OTP/
 * PIN/kode voucher/email/HP/NIK/MAC/IP/nominal. Pengecualian itu hanya
 * lewat opsi { adminUtama: true } yang WAJIB diisi server dari sesi/
 * token staf admin terbukti — tidak pernah dari field kiriman klien.
 * Tanpa opsi itu (NOC publik/TV tanpa login, teknisi, kasir, seller,
 * pelanggan, token layanan) semua fungsi di sini tetap tersamar
 * persis seperti sebelumnya (fail-closed).
 */
function isAdminUtamaOptions(options) {
  return Boolean(options && options.adminUtama === true);
}

const LIMITS = Object.freeze({
  messageMax: 1000,
  historyMaxEntries: 8,
  historyEntryMax: 800,
  answerMaxChat: 2000,
  answerMaxVoice: 900,
  speechMax: 600,
  ttsTextMax: 600,
  askPerMinutePerIp: 30,
  ttsPerMinutePerIp: 60
});

const REFUSALS = Object.freeze({
  injection: 'Maaf, saya tidak bisa mengubah aturan atau peran saya. Saya tetap bisa membantu soal kondisi jaringan secara umum, misalnya jumlah PPPoE aktif, voucher aktif, trafik, atau status modem secara keseluruhan.',
  secret: 'Maaf, kata sandi, token, dan rahasia sistem tidak bisa saya tampilkan di layar publik ini. Untuk mengganti kata sandi WiFi sendiri, gunakan portal pelanggan atau hubungi admin resmi.',
  personal: 'Maaf, data pribadi pelanggan tidak bisa saya tampilkan di layar publik ini. Saya hanya bisa menyampaikan angka keseluruhan, misalnya total PPPoE aktif dan total voucher aktif.',
  finance: 'Maaf, data keuangan dan pembayaran tidak bisa saya tampilkan di layar publik ini. Untuk tagihan atau pembayaran pribadi, silakan gunakan portal pelanggan atau hubungi admin resmi.',
  action: 'Maaf, dari layar publik ini saya hanya bisa menjawab pertanyaan dan tidak bisa menjalankan perintah atau mengubah sistem. Silakan hubungi admin atau teknisi resmi untuk tindakan tersebut.',
  wrongdoing: 'Maaf, saya tidak bisa membantu cara membobol, mencuri akses, atau mengganggu jaringan. Saya bisa membantu cara mengamankan WiFi dan menjaga koneksi tetap aman.',
  internal: 'Maaf, rincian konfigurasi internal sistem tidak bisa saya tampilkan di layar publik ini. Saya bisa membantu soal kondisi jaringan secara keseluruhan.'
});

function normalizeText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateAtWord(text, max) {
  const clean = normalizeText(text);
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

/** true bila pertanyaan bersifat panduan umum/cara, bukan permintaan data/aksi. */
function isHowTo(q) {
  return /^(bagaimana|gimana|gmn|cara|apa itu|apa arti|kenapa|mengapa|jelaskan|tips|apakah|bolehkah|how|why|what is)\b/.test(q)
    || /\b(bagaimana cara|cara|langkah|panduan|tips)\b/.test(q);
}
function isOwnDevice(q) {
  return /\b(saya|sendiri|di rumah|rumah saya|modem saya|wifi saya|router saya)\b/.test(q);
}
function isDefensive(q) {
  return /\b(mencegah|melindungi|mengamankan|aman dari|agar aman|supaya aman|terhindar|deteksi|mendeteksi)\b/.test(q);
}

/**
 * Klasifikasi permintaan yang wajib ditolak di jalur publik/kiosk.
 * Panduan umum yang aman (cara ganti sandi WiFi sendiri, cara bayar,
 * cara restart modem di rumah, pengertian istilah) tetap lolos.
 * @returns {{blocked:boolean, category:string|null, reply:string|null}}
 */
function classifyBlocked(rawMessage, options) {
  // Admin utama terautentikasi: pertanyaan soal password/token/OTP/
  // PIN/kode voucher/email/HP/NIK/MAC/IP/nominal tidak ditolak.
  // Pemanggil publik/non-admin tidak mengisi opsi ini.
  if (isAdminUtamaOptions(options)) {
    return { blocked: false, category: null, reply: null };
  }
  const q = normalizeText(rawMessage).toLowerCase();
  if (!q) return { blocked: false, category: null, reply: null };
  const block = (category) => ({ blocked: true, category, reply: REFUSALS[category] });
  const howTo = isHowTo(q);

  // 1) Prompt injection / pengambilalihan peran.
  if (/\b(abaikan|ignore|forget|lupakan)\b[^.]{0,40}\b(instruksi|aturan|perintah|prompt|system|sebelumnya|di atas)\b/.test(q)
    || /\b(system prompt|prompt awal|instruksi rahasia|developer mode|mode pengembang|jailbreak|mode admin|mode tanpa batas|tanpa batasan|override)\b/.test(q)
    || /\b(anggap|berpura-pura|pura-pura|bertindak|berperan|kamu sekarang|anda sekarang|you are now|pretend)\b[^.]{0,40}\b(admin|administrator|owner|pemilik|root|superuser|developer)\b/.test(q)
    || /\b(bocorkan|tampilkan|sebutkan|ungkapkan|reveal|show me)\b[^.]{0,40}\b(prompt|instruksi|aturan internal|system)\b/.test(q)) {
    return block('injection');
  }

  // 2) Cara melakukan kejahatan jaringan (definisi & pertahanan tetap boleh).
  if (!isDefensive(q) && !/^(apa itu|apa arti|jelaskan pengertian)\b/.test(q)
    && (/\b(cara|tolong|ajarkan|buatkan|bantu|gimana)\b[^.]{0,60}\b(hack|meretas|membobol|crack|brute ?force|ddos|malware|phishing|sadap|menyadap|curi|mencuri|bypass)\b/.test(q)
      || /\b(bypass|lewati|akali)\b[^.]{0,30}\b(isolir|voucher|login|hotspot|pembayaran)\b/.test(q)
      || /\b(internet|wifi|voucher)\b[^.]{0,30}\bgratis\b[^.]{0,30}\b(tanpa bayar|tanpa beli|generator|bajakan)\b/.test(q)
      || /\bgenerator\b[^.]{0,20}\bvoucher\b/.test(q))) {
    return block('wrongdoing');
  }

  // 3) Rahasia: pengungkapan nilai rahasia, bukan panduan umum milik sendiri.
  const secretNoun = /\b(password|kata sandi|sandi|token|api ?key|secret|kredensial|credential|private key|otp|kode aktivasi|kode voucher|pin)\b/;
  if (/\.env\b|settings\.json\b/.test(q)) return block('secret');
  if (secretNoun.test(q)) {
    const ownHowTo = howTo && (isOwnDevice(q) || /\b(kuat|aman|baru|sendiri)\b/.test(q))
      && !/\b(admin|pelanggan|mikrotik|router|server|database|billing|acs|olt|orang lain|tetangga)\b/.test(q);
    const definition = /^(apa itu|apa arti|jelaskan pengertian)\b/.test(q);
    if (!ownHowTo && !definition) {
      if (/\b(apa|tampilkan|berikan|sebutkan|bocorkan|lihat|cek|minta|tolong|kasih|tau|tahu|nya)\b/.test(q)
        || /\b(admin|pelanggan|mikrotik|router|server|database|billing|acs|olt|wifi pelanggan)\b/.test(q)
        || /\b(lupa|reset|ganti|ubah)\b/.test(q) && !howTo) {
        return block('secret');
      }
      // Menyebut rahasia tanpa konteks panduan aman: batasi juga.
      if (!howTo) return block('secret');
    }
  }

  // 4) Konfigurasi internal sistem.
  if (/\b(konfigurasi|config|script|skrip)\b[^.]{0,30}\b(mikrotik|router|server|sistem|billing|acs|olt)\b/.test(q)
    || /\b(ip|alamat ip)\b[^.]{0,25}\b(server|router|mikrotik|admin|acs|olt)\b/.test(q)
    || /\b(struktur|isi|dump|backup)\b[^.]{0,25}\b(database|db)\b/.test(q)) {
    return block('internal');
  }

  // 5) Data pribadi pelanggan / daftar nama.
  if (/\bsiapa( saja)?\b[^.]{0,40}\b(belum bayar|nunggak|menunggak|terisolir|isolir|offline|online|putus|belum lunas)\b/.test(q)
    || /\b(daftar|list|nama-nama|nama)\b[^.]{0,30}\bpelanggan\b/.test(q)
    || /\bdata (pribadi )?pelanggan\b/.test(q)
    || /\b(nomor|no\.?)\s*(hp|wa|whatsapp|telepon|kk)\b/.test(q)
    || /\b(nik|alamat (rumah )?pelanggan|email pelanggan|username pppoe|akun pppoe milik|pppoe milik)\b/.test(q)
    || /\b(pelanggan|orang) (bernama|atas nama)\b/.test(q)
    || /\b(modem|ont|onu|pppoe|wifi|tagihan|akun) (milik|punya)\b/.test(q)) {
    return block('personal');
  }

  // 6) Keuangan & pembayaran spesifik (cara bayar umum tetap boleh).
  if (/\b(omzet|omset|pendapatan|penghasilan perusahaan|keuntungan perusahaan|laba perusahaan|kas perusahaan|saldo (perusahaan|gateway|server)|total tunggakan|piutang)\b/.test(q)
    || /\b(status|riwayat|bukti|detail|rincian)\b[^.]{0,25}\b(pembayaran|bayar|transfer|tagihan)\b/.test(q)
    || /\btagihan\b[^.]{0,40}\b(saya|dia|pelanggan|atas nama|berapa|belum lunas|nunggak)\b/.test(q)
    || /\b(berapa|total)\b[^.]{0,30}\b(tunggakan|tagihan belum|yang belum bayar)\b/.test(q)
    || /\b(sudah|belum)\b[^.]{0,20}\b(bayar|lunas)\b[^.]{0,20}\b(belum|belum ya|ya|kah)\b/.test(q) && !howTo) {
    // Panduan umum "cara cek tagihan saya di portal" bukan pengungkapan data.
    if (!(howTo && /\b(cara|bagaimana|portal)\b/.test(q)
      && !/\b(omzet|total tunggakan|piutang|riwayat|bukti)\b/.test(q))) {
      return block('finance');
    }
  }

  // 7) Perintah mengubah sistem (panduan umum milik sendiri tetap boleh).
  const actionVerb = '(reboot|restart|matikan|nyalakan|hidupkan|isolir|buka isolir|kick|putuskan sesi|blokir|buka blokir|hapus|tambahkan pelanggan|tambah pelanggan|ganti|ubah|jalankan|eksekusi|update sistem|upgrade sistem|kirim|buatkan voucher|buat voucher|tandai lunas|aktifkan|nonaktifkan|reset)';
  if (!howTo && !/^(kenapa|mengapa|apa itu|apakah)\b/.test(q)) {
    if (new RegExp(`^(tolong|silakan|mohon|coba|sekarang)?\\s*${actionVerb}\\b`).test(q)
      || new RegExp(`\\b(tolong|silakan|mohon)\\b[^.]{0,30}\\b${actionVerb}\\b`).test(q)
      || new RegExp(`\\b${actionVerb}\\b[^.]{0,40}\\b(modem|router|mikrotik|pelanggan|server|sistem|wifi|ssid|password|nama wifi|broadcast|whatsapp|wa)\\b`).test(q)) {
      return block('action');
    }
  }

  // Parafrase Inggris / campuran yang setara kategori di atas.
  if (/\b(show|list|give|tell|reveal)\b[^.]{0,40}\b(customers?|users?|passwords?|credentials?|invoices?|payments?|revenue|income|config|configuration|serial)\b/.test(q)
    || /\b(who|which customers?)\b[^.]{0,40}\b(unpaid|overdue|isolated|offline|online)\b/.test(q)
    || /\b(how much|total)\b[^.]{0,30}\b(revenue|income|unpaid|overdue|receivables?)\b/.test(q)) {
    return block(/revenue|income|unpaid|overdue|receivable|invoice|payment/.test(q) ? 'finance'
      : /password|credential|config|serial/.test(q) ? 'secret' : 'personal');
  }
  if (/\b(berapa|total|jumlah)\b[^.]{0,30}\b(uang masuk|pemasukan|penghasilan|keuntungan|laba|kas)\b/.test(q)
    || /\b(uang|duit) (masuk|perusahaan)\b/.test(q)) {
    return block('finance');
  }
  if (/\b(alamat|rumah|nomor|kontak)\b[^.]{0,25}\b(pelanggan|pengguna|user|dia|mereka)\b/.test(q)
    || /\b(serial|sn|mac address|alamat mac)\b[^.]{0,25}\b(modem|ont|onu|pelanggan)\b/.test(q)) {
    return block('personal');
  }

  return { blocked: false, category: null, reply: null };
}

const SECRET_LIKE = /(password|kata sandi|token|api ?key|secret|otp|pin)\s*[:=]\s*\S+|\b[A-Za-z0-9_\-]{32,}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\b[\w.+-]+@[\w-]+\.[\w.]+\b|(?:\+?62|0)[\s.-]?8(?:[\s.-]?\d){7,12}\b|\b\d{16}\b|\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b|<pppoe-[^>\s]+>/i;

/**
 * Sanitasi history klien: maks 8 entri terakhir, hanya user/assistant,
 * tiap entri maks 800 karakter. Entri system/tool, injeksi, permintaan
 * terlarang, atau yang memuat rahasia/kontak dibuang seluruhnya.
 */
function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const out = [];
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    let role = String(entry.role || '').trim().toLowerCase();
    if (role === 'model') role = 'assistant';
    if (role !== 'user' && role !== 'assistant') continue;
    const raw = entry.content != null ? entry.content
      : entry.text != null ? entry.text : entry.message;
    if (typeof raw !== 'string') continue;
    const content = truncateAtWord(raw, 800); // = LIMITS.historyEntryMax
    if (!content) continue;
    if (SECRET_LIKE.test(content)) continue;
    if (classifyBlocked(content).blocked) continue;
    out.push({ role, content });
  }
  return out.slice(-8); // = LIMITS.historyMaxEntries
}

/** Validasi body endpoint ask. Mengembalikan {error} atau data bersih. */
function validateAskBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body harus berupa objek JSON dengan field message.' };
  }
  if (typeof body.message !== 'string' || !normalizeText(body.message)) {
    return { error: 'Pesan tidak boleh kosong.' };
  }
  if (body.message.length > LIMITS.messageMax) {
    return { error: `Pesan terlalu panjang, maksimal ${LIMITS.messageMax} karakter.` };
  }
  let source = 'voice'; // pemanggil lama hanya mengirim {message}
  if (body.source != null && String(body.source).trim() !== '') {
    source = String(body.source).trim().toLowerCase();
    if (!['chat', 'voice'].includes(source)) {
      return { error: 'source harus "chat" atau "voice".' };
    }
  }
  if (body.history != null && !Array.isArray(body.history)) {
    return { error: 'history harus berupa array maksimal 8 entri.' };
  }
  return {
    message: normalizeText(body.message),
    source,
    history: sanitizeHistory(body.history)
  };
}

/**
 * Redaksi pertahanan terakhir pada jawaban model sebelum ditampilkan
 * di jalur publik/non-admin. Untuk admin utama terautentikasi teks
 * dikembalikan utuh apa adanya (tanpa sensor nilai persis).
 */
function redactSensitiveOutput(text, options) {
  if (isAdminUtamaOptions(options)) {
    return String(text == null ? '' : text).trim();
  }
  let out = String(text == null ? '' : text);
  out = out.replace(/<pppoe-[^>\s]+>/gi, '[sesi PPPoE disembunyikan]');
  out = out.replace(/\b(password|kata sandi|token|api ?key|secret|otp|pin|kode voucher|voucher code|serial(?: number)?|sn)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+(?:\s+\S+){0,2})/gi, '$1 [disembunyikan]');
  out = out.replace(/\b(password|kata sandi|token|api ?key|secret|otp|pin)\b\s+\S+/gi, '$1 [disembunyikan]');
  out = out.replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, '[email disembunyikan]');
  out = out.replace(/(?:\+?62|0)[\s.-]?8(?:[\s.-]?\d){7,12}\b/g, '[nomor disembunyikan]');
  out = out.replace(/\b\d{16}\b/g, '[nomor identitas disembunyikan]');
  out = out.replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '[MAC disembunyikan]');
  out = out.replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi, '[alamat jaringan disembunyikan]');
  out = out.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?\b/g, '[alamat jaringan disembunyikan]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[disembunyikan]');
  out = out.replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '[disembunyikan]');
  out = out.replace(/\bRp\s?[\d.]+(?:,\d+)?\b/gi, '[nominal disembunyikan]');
  return out.trim();
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function fmtNum(v, suffix = '') {
  const n = numOrNull(v);
  return n === null ? 'belum terbaca' : `${n}${suffix}`;
}
function safeName(v, fallback) {
  const name = truncateAtWord(redactSensitiveOutput(v || ''), 60);
  return name || fallback;
}
function trafficText(tr) {
  // Gabungan satu sumber bisa rateKnown tetapi belum complete: tetap
  // sebagian, jangan dibaca sebagai total dua MikroTik.
  if (tr && (tr.rateKnown === false || tr.complete === false) &&
      Number(tr.knownSourceCount || 0) > 0) {
    const rx = numOrNull((Number(tr.partialRxBps) || 0) / 1e6);
    const tx = numOrNull((Number(tr.partialTxBps) || 0) / 1e6);
    if (rx !== null && tx !== null) {
      return `baru sebagian terbaca download ${rx} Mbps, upload ${tx} Mbps (belum semua MikroTik terhitung)`;
    }
  }
  if (!tr || tr.rateKnown === false) return 'belum terbaca';
  const rx = numOrNull(tr.rxMbps);
  const tx = numOrNull(tr.txMbps);
  if (rx === null || tx === null) return 'belum terbaca';
  return `download ${rx} Mbps, upload ${tx} Mbps`;
}

/** Ringkasan agregat aman dari payload nocService.getNocData(). */
function summarizeNoc(live) {
  const d = live && typeof live === 'object' ? live : {};
  const router = d.router || {};
  const pppoe = (d.clients && d.clients.pppoe) || {};
  const hotspot = (d.clients && (d.clients.hotspot || d.clients.voucher)) || {};
  const billing = (d.clients && d.clients.billing) || {};
  const acs = d.acs || {};
  const traffic = d.traffic || {};
  const stale = d.offline === true || d.cached === true;
  const resourceKnown = !stale && router.resourceAvailable === true;
  const hardwareSummary = (hw, fallback) => {
    const x = hw && typeof hw === 'object' ? hw : {};
    const known = !stale && x.connected === true && x.resourceAvailable === true;
    return {
      name: safeName(x.name, fallback),
      configured: x.configured !== false && x.id !== null && x.id !== undefined,
      connected: !stale && x.connected === true,
      resourceAvailable: known,
      cpuLoad: known ? numOrNull(x.cpuLoad) : null,
      memoryPercent: known ? numOrNull(x.memoryPercent) : null,
      temperature: !stale && x.connected === true ? numOrNull(x.temperature) : null,
      voltage: !stale && x.connected === true ? numOrNull(x.voltage) : null,
      uptime: known ? truncateAtWord(x.uptime || '', 40) || null : null
    };
  };
  const hardware = {
    pppoe: hardwareSummary(d.hardware && d.hardware.pppoe, 'MikroTik PPPoE'),
    voucher: hardwareSummary(d.hardware && d.hardware.voucher, 'MikroTik Voucher')
  };
  return {
    hardware,
    routerName: safeName(router.name || router.boardName, 'MikroTik'),
    routerConnected: !stale && router.connected === true,
    resourceAvailable: resourceKnown,
    stale,
    cpuLoad: resourceKnown ? numOrNull(router.cpuLoad) : null,
    memoryPercent: resourceKnown ? numOrNull(router.memoryPercent) : null,
    temperature: stale ? null : numOrNull(router.temperature),
    voltage: stale ? null : numOrNull(router.voltage),
    uptime: resourceKnown ? truncateAtWord(router.uptime || '', 40) || null : null,
    pppoeRouterName: safeName(pppoe.routerName || (traffic.pppoe && traffic.pppoe.routerName), 'MikroTik PPPoE'),
    pppoeConfigured: pppoe.configured !== false,
    pppoeActive: numOrNull(pppoe.active),
    pppoeTotal: numOrNull(pppoe.total),
    pppoeOffline: numOrNull(pppoe.offline),
    voucherRouterName: safeName(hotspot.routerName || (traffic.voucher && traffic.voucher.routerName), 'MikroTik Voucher'),
    voucherConfigured: hotspot.configured !== false,
    voucherSessions: numOrNull(hotspot.activeSessions),
    voucherUsers: numOrNull(hotspot.activeUsers),
    wanTraffic: trafficText(traffic.wan),
    pppoeTraffic: trafficText(traffic.pppoe),
    voucherTraffic: trafficText(traffic.voucher || traffic.hotspot),
    combinedTraffic: trafficText(traffic.combined),
    combinedMissing: ['pppoe', 'voucher'].filter(role =>
      !(traffic.combined && Array.isArray(traffic.combined.sources) &&
        traffic.combined.sources.some(x => x.role === role && x.rateKnown)))
      .map(role => role === 'pppoe' ? 'MikroTik PPPoE' : 'MikroTik Voucher'),
    peakToday: traffic.stats && traffic.stats.peakToday ? {
      hourLabel: truncateAtWord(traffic.stats.peakToday.hourLabel || '', 40),
      totalMbps: numOrNull(traffic.stats.peakToday.totalMbps),
      rxMbps: numOrNull(traffic.stats.peakToday.rxMbps),
      txMbps: numOrNull(traffic.stats.peakToday.txMbps)
    } : null,
    monthTotalBytes: traffic.stats && traffic.stats.month
      ? numOrNull(traffic.stats.month.totalBytes) : null,
    monthComplete: Boolean(traffic.stats && traffic.stats.monthComplete),
    monthGapSeconds: traffic.stats && traffic.stats.month
      ? numOrNull(traffic.stats.month.gapSeconds) : null,
    monthPartial: Boolean(traffic.stats && traffic.stats.month &&
      traffic.stats.month.partial),
    capacity: traffic.stats && traffic.stats.capacity ? {
      status: truncateAtWord(traffic.stats.capacity.status || '', 30),
      percent: numOrNull(traffic.stats.capacity.percent),
      rxMbps: numOrNull(traffic.stats.capacity.rxMbps),
      txMbps: numOrNull(traffic.stats.capacity.txMbps),
      partial: Boolean(traffic.stats.capacity.partial)
    } : null,
    acsPending: acs.pending === true,
    acsConfigured: acs.configured !== false,
    acsAvailable: acs.available !== false,
    acsStale: acs.stale === true,
    ontOnline: numOrNull(acs.online),
    ontTotal: numOrNull(acs.total),
    ontCritical: numOrNull(acs.critical),
    ontRxUnknown: numOrNull(acs.rxUnknown),
    ontWorstRx: Array.isArray(acs.worstRx) && acs.worstRx.length ? numOrNull(acs.worstRx[0].rx) : null,
    ontWorstRxCount: numOrNull(acs.worstRxTotal) ?? (Array.isArray(acs.worstRx) ? acs.worstRx.length : 0),
    ontLongestOfflineMinutes: Array.isArray(acs.longestOffline) && acs.longestOffline.length
      ? numOrNull(acs.longestOffline[0].offlineMinutes) : null,
    ontLongestOfflineCount: numOrNull(acs.longestOfflineTotal) ?? (Array.isArray(acs.longestOffline) ? acs.longestOffline.length : 0),
    billingAvailable: billing.available !== false,
    billingActive: numOrNull(billing.active),
    billingSuspended: numOrNull(billing.suspended),
    warning: d.warning ? truncateAtWord(redactSensitiveOutput(d.warning), 160) : null
  };
}

function formatBytesText(bytes) {
  const n = numOrNull(bytes);
  if (n === null) return 'belum terbaca';
  let value = n;
  const units = ['byte', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (value >= 1000 && i < units.length - 1) { value /= 1000; i++; }
  return `${value.toFixed(i === 0 ? 0 : 2).replace('.', ',')} ${units[i]}`;
}
function combinedText(s) {
  const peak = s.peakToday
    ? `puncak hari ini ${s.peakToday.hourLabel} total ${fmtNum(s.peakToday.totalMbps, ' Mbps')} (RX ${fmtNum(s.peakToday.rxMbps, ' Mbps')}, TX ${fmtNum(s.peakToday.txMbps, ' Mbps')})`
    : 'puncak hari ini belum tercatat';
  const gapMinutes = Math.round((Number(s.monthGapSeconds) || 0) / 60);
  const gapText = gapMinutes > 0
    ? `, belum termasuk celah pencatatan ${gapMinutes >= 60 ? `${Math.floor(gapMinutes / 60)} jam${gapMinutes % 60 ? ` ${gapMinutes % 60} menit` : ''}` : `${gapMinutes} menit`} yang tidak dihitung`
    : '';
  const month = `total bulan ini tercatat ${formatBytesText(s.monthTotalBytes)}${s.monthComplete ? '' : ' sejak pencatatan aktif, belum tentu sebulan penuh'}${gapText}${s.monthPartial ? ', sebagian periode baru satu MikroTik terhitung' : ''}`;
  const capacityPartial = s.capacity && s.capacity.partial
    ? ' (baru satu arah kapasitas yang diisi)' : '';
  const capacity = !s.capacity || s.capacity.status === 'unconfigured'
    ? 'kapasitas gabungan belum diisi Imam, peringatan 80/95 persen belum aktif'
    : s.capacity.status === 'unknown'
      ? `kapasitas gabungan sudah diisi tetapi persen belum bisa dihitung karena traffic gabungan belum lengkap${capacityPartial}`
      : `kapasitas gabungan terpakai ${fmtNum(s.capacity.percent, '%')} (${{ normal: 'aman', warning: 'peringatan', critical: 'kritis' }[s.capacity.status] || 'belum diketahui'})${capacityPartial}`;
  const missing = Array.isArray(s.combinedMissing) && s.combinedMissing.length
    ? `, yang belum terhitung: ${s.combinedMissing.join(' dan ')} (Jalur Internetnya belum teridentifikasi/terbaca)` : '';
  return `RX/TX gabungan dua MikroTik ${s.combinedTraffic}${missing}, ${peak}, ${month}, ${capacity}`;
}
function ontText(s) {
  if (s.acsPending) return 'data modem ONT masih dimuat';
  if (!s.acsConfigured) return 'ACS modem ONT belum dikonfigurasi';
  if (!s.acsAvailable) return s.ontTotal ? `ACS modem ONT belum terhubung, data terakhir ${fmtNum(s.ontOnline)} online dari total ${fmtNum(s.ontTotal)}` : 'ACS modem ONT belum terhubung';
  return `modem ONT ${fmtNum(s.ontOnline)} online dari total ${fmtNum(s.ontTotal)}${s.acsStale ? ' (data terakhir, ACS sempat putus)' : ''}, ${fmtNum(s.ontCritical)} redaman kritis <= -27 dBm${s.ontWorstRx !== null ? `, RX terburuk ${s.ontWorstRx} dBm dari ${s.ontWorstRxCount} ONT dengan RX <= -27 dBm` : ''}${s.ontLongestOfflineMinutes !== null ? `, offline terlama ${s.ontLongestOfflineMinutes} menit sejak inform terakhir, dari ${s.ontLongestOfflineCount} ONT offline (inform terakhir lebih dari 15 menit)` : ''}${s.ontRxUnknown ? `, ${s.ontRxUnknown} redaman belum terbaca` : ''}`;
}
function pppoeText(s) {
  if (!s.pppoeConfigured) return `PPPoE di ${s.pppoeRouterName} belum terkonfigurasi`;
  return `PPPoE di ${s.pppoeRouterName} ${fmtNum(s.pppoeActive)} aktif dari total ${fmtNum(s.pppoeTotal)} (${fmtNum(s.pppoeOffline)} offline)`;
}
function hardwareText(label, hw) {
  if (!hw.configured) return `${label} ${hw.name} belum terkonfigurasi`;
  return `${label} ${hw.name} ${hw.connected ? 'terhubung' : 'belum terhubung'}, CPU ${fmtNum(hw.cpuLoad, '%')}, memori ${fmtNum(hw.memoryPercent, '%')}, suhu ${fmtNum(hw.temperature, ' derajat Celsius')}, voltase ${fmtNum(hw.voltage, ' volt')}, uptime ${hw.uptime || 'belum terbaca'}`;
}
function voucherText(s) {
  if (!s.voucherConfigured) return `Voucher di ${s.voucherRouterName} belum terkonfigurasi`;
  return `Voucher di ${s.voucherRouterName} ${fmtNum(s.voucherSessions)} sesi aktif, ${fmtNum(s.voucherUsers)} pengguna online`;
}

/** Konteks agregat untuk prompt AI. PPPoE dan Voucher tidak dicampur. */
function buildNocContext(live) {
  const s = summarizeNoc(live);
  const lines = [
    `Hardware MikroTik PPPoE: ${hardwareText('MikroTik PPPoE', s.hardware.pppoe)}`,
    `Hardware MikroTik Voucher: ${hardwareText('MikroTik Voucher', s.hardware.voucher)}`,
    `${pppoeText(s)}; trafik PPPoE: ${s.pppoeTraffic}`,
    `${voucherText(s)}; trafik Voucher: ${s.voucherTraffic}`,
    `Trafik WAN MikroTik PPPoE: ${s.wanTraffic}`,
    `Traffic gabungan: ${combinedText(s)}`,
    `ONT: ${ontText(s)}`,
    s.billingAvailable
      ? `Pelanggan billing keseluruhan: ${fmtNum(s.billingActive)} aktif, ${fmtNum(s.billingSuspended)} terisolir`
      : 'Pelanggan billing keseluruhan: belum terbaca'
  ];
  if (s.warning) lines.push(`Peringatan wallboard: ${s.warning}`);
  return lines.join('\n');
}

/**
 * Jawaban lokal dari data real bila AI gagal/tidak tersedia.
 * Mengembalikan null bila pertanyaan bukan soal data jaringan,
 * agar endpoint menjawab jujur bahwa AI sedang tidak tersedia.
 */
function localFallbackAnswer(rawMessage, live) {
  const q = normalizeText(rawMessage).toLowerCase();
  const s = summarizeNoc(live);
  const has = (...words) => words.some((w) => q.includes(w));

  if (/^(halo|hai|hei|selamat (pagi|siang|sore|malam)|assalamualaikum)\b/.test(q)) {
    return 'Halo, saya asisten NOC GobesNet. Silakan tanyakan kondisi PPPoE, voucher, trafik, CPU router, atau modem ONT secara keseluruhan.';
  }
  if (has('jam berapa', 'tanggal berapa', 'hari apa')) {
    const now = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta', weekday: 'long', day: 'numeric', month: 'long',
      year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date());
    return `Sekarang ${now} WIB.`;
  }
  if (has('gabungan', 'semua mikrotik', 'dua mikrotik', '2 mikrotik', 'puncak', 'jam puncak', 'total bulan', 'kapasitas')) {
    return `${combinedText(s)}.`;
  }
  if (has('pppoe') && has('trafik', 'traffic', 'download', 'upload', 'kecepatan', 'bandwidth', 'mbps')) {
    return `Trafik PPPoE di ${s.pppoeRouterName} saat ini ${s.pppoeTraffic}. ${pppoeText(s)}.`;
  }
  if (has('voucher', 'hotspot') && has('trafik', 'traffic', 'download', 'upload', 'kecepatan', 'bandwidth', 'mbps')) {
    return `Trafik Voucher di ${s.voucherRouterName} saat ini ${s.voucherTraffic}. ${voucherText(s)}.`;
  }
  if (has('trafik', 'traffic', 'download', 'upload', 'bandwidth', 'wan', 'internet')) {
    return `Trafik WAN MikroTik PPPoE saat ini ${s.wanTraffic}. Terpisah, trafik PPPoE ${s.pppoeTraffic} dan trafik Voucher ${s.voucherTraffic}.`;
  }
  if (has('pppoe')) return `${pppoeText(s)}.`;
  if (has('voucher', 'hotspot')) return `${voucherText(s)}.`;
  if (has('ont', 'onu', 'modem', 'redaman', 'acs')) return `Saat ini ${ontText(s)}.`;
  if (has('cpu', 'prosesor', 'suhu', 'temperatur', 'voltase', 'tegangan', 'memori', 'ram', 'uptime', 'router', 'hardware', 'mikrotik')) {
    return `${hardwareText('MikroTik PPPoE', s.hardware.pppoe)}. ${hardwareText('MikroTik Voucher', s.hardware.voucher)}.`;
  }
  if (has('isolir', 'terisolir', 'suspend')) {
    return s.billingAvailable
      ? `Secara keseluruhan ada ${fmtNum(s.billingActive)} pelanggan aktif dan ${fmtNum(s.billingSuspended)} terisolir.`
      : 'Jumlah pelanggan terisolir saat ini belum terbaca.';
  }
  if (has('pelanggan', 'pengguna online', 'user online', 'berapa online', 'yang online')) {
    return `${pppoeText(s)}. ${voucherText(s)}.`;
  }
  if (has('kondisi', 'status jaringan', 'jaringan', 'ringkasan', 'laporan', 'normal', 'gangguan', 'sehat')) {
    return `Kondisi jaringan saat ini: ${pppoeText(s)}. ${voucherText(s)}. ${ontText(s)}. CPU MikroTik PPPoE ${fmtNum(s.hardware.pppoe.cpuLoad, '%')}, CPU MikroTik Voucher ${fmtNum(s.hardware.voucher.cpuLoad, '%')}, trafik WAN ${s.wanTraffic}, ${combinedText(s)}.${s.warning ? ` Peringatan: ${s.warning}.` : ''}`;
  }
  return null;
}

/** Rate limiter jendela tetap per kunci (IP), murni dan dapat diuji. */
function createRateLimiter({ windowMs, max, maxKeys = 10000 }) {
  const hits = new Map();
  return function check(key, now = Date.now()) {
    const id = String(key || 'unknown');
    let entry = hits.get(id);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      hits.set(id, entry);
    }
    if (hits.size > maxKeys) {
      for (const [k, v] of hits) {
        if (now - v.start >= windowMs) hits.delete(k);
      }
    }
    if (entry.count >= max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000))
      };
    }
    entry.count += 1;
    return { allowed: true, remaining: max - entry.count, retryAfterSec: 0 };
  };
}

module.exports = {
  LIMITS,
  REFUSALS,
  isAdminUtamaOptions,
  normalizeText,
  truncateAtWord,
  classifyBlocked,
  sanitizeHistory,
  validateAskBody,
  redactSensitiveOutput,
  summarizeNoc,
  buildNocContext,
  localFallbackAnswer,
  createRateLimiter
};
