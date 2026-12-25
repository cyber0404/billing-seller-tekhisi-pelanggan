'use strict';
/**
 * Perintah pendek Cindy (keputusan Imam 2026-12-25): cek, offline,
 * online, server, mikrotik, modem, rx, tiket, stok, absen, omzet,
 * tagihan, voucher, seller, kasir.
 *
 * Deterministik SEBELUM model AI: perintah tanpa nama pelanggan
 * selalu ringkasan sesuai peran, tidak pernah menafsirkan nama
 * pemanggil (admin/teknisi) sebagai pelanggan/wilayah. Perintah
 * dengan nama (mis. "cek modem Budi") TIDAK ditangani di sini dan
 * lanjut ke jalur AI/tool lama.
 *
 * Matriks peran:
 * - admin/root: semua perintah (jaringan, pembayaran, lainnya).
 * - teknisi: jaringan/monitoring semua area (cek/offline/online/
 *   server/system/sistem/mikrotik/modem/rx/tiket/stok/absen),
 *   TANPA nominal keuangan.
 * - kasir: pembayaran (tagihan/kasir).
 * - seller/agent: voucher/saldo/penjualan SENDIRI saja.
 * Peran lain (pelanggan/kolektor/token layanan) tidak ditangani di
 * sini; jalur lama yang menentukan.
 *
 * Angka dari snapshot satu sumber (30 detik) + query DB baca-saja.
 * Data belum terbaca disebut jujur beserta jam terakhir, tidak
 * diganti nol/karangan. Jawaban: kalimat singkat dulu, rincian
 * sesudahnya; tanpa emoji/simbol/IP/kode agar enak dibacakan.
 */

const INTENTS = ['cek', 'offline', 'online', 'server', 'mikrotik',
  'modem', 'rx', 'tiket', 'stok', 'absen', 'omzet', 'tagihan',
  'voucher', 'seller', 'kasir', 'olt', 'pppoe', 'acs', 'wifi'];

const ROLE_INTENTS = {
  admin: new Set(INTENTS),
  root: new Set(INTENTS),
  tech: new Set(['cek', 'offline', 'online', 'server', 'mikrotik',
    'modem', 'rx', 'tiket', 'stok', 'absen', 'olt', 'pppoe', 'acs',
    'wifi']),
  cashier: new Set(['tagihan', 'kasir']),
  seller: new Set(['voucher', 'seller']),
  agent: new Set(['voucher', 'seller'])
};

const ROLE_LABEL = {
  admin: 'admin', root: 'admin', tech: 'teknisi',
  cashier: 'kasir', seller: 'seller', agent: 'seller'
};

const FILLER = new Set(['tolong', 'cekkan', 'periksa', 'lihat',
  'tampilkan', 'info', 'status', 'kondisi', 'bagaimana', 'gimana',
  'dong', 'ya', 'kak', 'cindy', 'halo', 'hai', 'yang', 'siapa',
  'berapa', 'ada', 'saat', 'ini', 'sekarang', 'hari', 'pelanggan',
  'ringkasan', 'laporan', 'data', 'semua', 'saja', 'saya', 'aku',
  'ku', 'aktif', 'barang', 'punya', 'milik', 'gudang', 'terbaru',
  'terakhir', 'dulu', 'cepat', 'segera', 'mohon', 'bantu',
  'bantuin', 'kasih', 'tau', 'tahu', 'kan', 'nih', 'deh', 'lah']);

const SYNONYM = {
  redaman: 'rx', sinyal: 'rx', ont: 'modem', onu: 'modem',
  router: 'mikrotik', gangguan: 'cek', putus: 'offline',
  terputus: 'offline', stokbarang: 'stok', inventaris: 'stok',
  kehadiran: 'absen', pendapatan: 'omzet', tunggakan: 'tagihan',
  pembayaran: 'kasir', saldo: 'seller', agen: 'seller',
  system: 'server', sistem: 'server', jaringan: 'cek',
  perangkat: 'modem', hotspot: 'wifi', wlan: 'wifi',
  pon: 'olt', gpon: 'olt', epon: 'olt', tr069: 'acs',
  'tr-069': 'acs', pelangganonline: 'online'
};

function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  if (['teknisi', 'technician'].includes(r)) return 'tech';
  if (r === 'kasir') return 'cashier';
  return r;
}

/**
 * Kenali perintah pendek. Mengembalikan intent atau null bila
 * bukan perintah pendek (ada nama/target lain -> jalur AI lama).
 */
function parseShortCommand(question) {
  let q = String(question || '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  q = q.replace(/^(halo|hai)\s+cindy\s*/, '')
    .replace(/^cindy\s+/, '').trim();
  if (!q) return null;
  let tokens = q.split(' ');
  // Kata pembuka sopan di depan dibuang dulu agar "tolong cek
  // server" sama dengan "cek server".
  while (tokens.length > 1 && FILLER.has(tokens[0])) {
    tokens = tokens.slice(1);
  }
  // "cek" di depan adalah kata perintah, bukan intent bila diikuti
  // kata perintah lain ("cek server" -> server, "cek offline").
  // "cek dong" / "cek saja" tetap perintah cek ringkasan.
  if (tokens[0] === 'cek' && tokens.length > 1 &&
      tokens.slice(1).some((t) => !FILLER.has(t))) {
    tokens = tokens.slice(1);
  }
  const meaningful = tokens.filter((t) => !FILLER.has(t));
  if (meaningful.length !== 1) return null;
  const word = SYNONYM[meaningful[0]] || meaningful[0];
  return INTENTS.includes(word) ? word : null;
}

function jamWib(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return null;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hour12: false
    }).format(new Date(Number(ms))).replace(/:/g, '.');
  } catch (_) { return null; }
}

function umurLabel(ageMs) {
  const s = Math.max(0, Math.round(Number(ageMs || 0) / 1000));
  if (s < 60) return `${s} detik lalu`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} menit lalu`;
  return `${Math.floor(m / 60)} jam lalu`;
}

function rp(n) {
  return 'Rp ' + Number(n || 0).toLocaleString('id-ID');
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function loadSnapshot(deps) {
  if (deps.getSnapshot) return deps.getSnapshot();
  const svc = require('./dashboardSnapshotService');
  const snapshot = await svc.getDashboardSnapshot();
  // Penonton aktif: sumber basi disegarkan di latar (satu build
  // bersama), jawaban memakai snapshot terakhir berlabel umur.
  try { svc.maybeRefreshSourcesForViewer(snapshot); } catch (_) {}
  return snapshot;
}

function snapshotStamp(snapshot, now) {
  const generatedAt = num(snapshot && snapshot.generatedAt);
  if (!generatedAt) return 'Jam data terakhir belum terbaca.';
  return `Data terakhir diperbarui jam ${jamWib(generatedAt)} WIB (${umurLabel(now - generatedAt)}).`;
}

function acsLines(snapshot, now) {
  const acs = (snapshot && snapshot.acs) || {};
  const lines = [];
  if (acs.total === null || acs.total === undefined ||
      acs.pending || !acs.available && acs.total === null) {
    lines.push('Data modem belum terbaca dari ACS saat ini.');
  } else {
    lines.push(`Modem tercatat ${acs.total}, online ${acs.online ?? 'belum terbaca'}, offline ${acs.offline ?? 'belum terbaca'}.`);
    if (acs.onlineViaPppoe !== null && acs.onlineViaPppoe !== undefined) {
      lines.push(`Online lewat PPPoE ${acs.onlineViaPppoe} pelanggan.`);
    }
  }
  const olt = (snapshot && snapshot.olt) || {};
  if (olt.total === null || olt.total === undefined || olt.pending) {
    lines.push('Data OLT belum terbaca saat ini.');
  } else {
    lines.push(`ONU di OLT tercatat ${olt.total}, online ${olt.online ?? 'belum terbaca'}, offline ${olt.offline ?? 'belum terbaca'}.`);
  }
  lines.push(snapshotStamp(snapshot, now));
  return lines;
}

/* Router PPPoE + Voucher dari snapshot bersama (nama + peran saja,
   tanpa alamat/kredensial). Snapshot lama/kosong = belum terbaca
   jujur, bukan dikarang dari tebakan nama. */
function routerLines(snapshot) {
  const r = snapshot && snapshot.routers;
  const names = (list) => (Array.isArray(list) ? list : [])
    .map((x) => String((x && x.name) || x || '').trim())
    .filter(Boolean);
  if (!r || r.available !== true) {
    return ['Daftar router MikroTik PPPoE dan Voucher belum terbaca dari snapshot saat ini.'];
  }
  const pppoe = names(r.pppoe);
  const voucher = names(r.voucher);
  const unknown = names(r.unknown);
  const lines = [
    pppoe.length
      ? `Router MikroTik PPPoE: ${pppoe.join(', ')}.`
      : 'Router MikroTik PPPoE belum terbaca dari snapshot saat ini.',
    voucher.length
      ? `Router MikroTik Voucher: ${voucher.join(', ')}.`
      : 'Router MikroTik Voucher belum terbaca dari snapshot saat ini.'
  ];
  if (unknown.length) {
    lines.push(`Router belum teridentifikasi perannya: ${unknown.join(', ')}.`);
  }
  return lines;
}

function dbOf(deps) {
  return deps.db || require('../config/database');
}

function safeAll(db, sql, params = []) {
  try { return db.prepare(sql).all(...params); } catch (_) { return null; }
}
function safeGet(db, sql, params = []) {
  try { return db.prepare(sql).get(...params); } catch (_) { return null; }
}

async function buildReply(intent, role, ctx, deps) {
  const now = deps.now ? deps.now() : Date.now();
  const db = () => dbOf(deps);

  if (['cek', 'offline', 'online', 'mikrotik', 'modem', 'rx',
    'olt', 'pppoe', 'acs', 'wifi'].includes(intent)) {
    const snapshot = await loadSnapshot(deps);
    const acs = (snapshot && snapshot.acs) || {};
    const cust = (snapshot && snapshot.custStats) || {};
    const lines = [];
    if (intent === 'cek') {
      lines.push('Ringkasan jaringan saat ini.');
      if (cust.total !== undefined && cust.total !== null) {
        lines.push(`Pelanggan tercatat ${cust.total}, aktif ${cust.active ?? 'belum terbaca'}, isolir ${cust.suspended ?? cust.isolated ?? 'belum terbaca'}.`);
      }
      lines.push(...acsLines(snapshot, now));
    } else if (intent === 'offline') {
      if (acs.offline === null || acs.offline === undefined) {
        lines.push('Jumlah modem offline belum terbaca dari ACS saat ini.');
      } else {
        lines.push(`Modem offline ${acs.offline} dari ${acs.total} modem tercatat, semua area.`);
      }
      lines.push(...acsLines(snapshot, now).slice(1));
    } else if (intent === 'online') {
      if (acs.online === null || acs.online === undefined) {
        lines.push('Jumlah modem online belum terbaca dari ACS saat ini.');
      } else {
        lines.push(`Modem online ${acs.online} dari ${acs.total} modem tercatat, semua area.`);
      }
      lines.push(...acsLines(snapshot, now).slice(1));
    } else if (intent === 'mikrotik') {
      lines.push('Ringkasan MikroTik PPPoE dan Voucher.');
      lines.push(...routerLines(snapshot));
      if (acs.onlineViaPppoe !== null && acs.onlineViaPppoe !== undefined) {
        lines.push(`Sesi PPPoE online ${acs.onlineViaPppoe} pelanggan.`);
      } else {
        lines.push('Sesi PPPoE online belum terbaca saat ini.');
      }
      lines.push(...acsLines(snapshot, now));
    } else if (intent === 'olt') {
      lines.push('Ringkasan OLT saat ini.');
      const olt = (snapshot && snapshot.olt) || {};
      if (olt.total === null || olt.total === undefined || olt.pending) {
        lines.push('Data OLT belum terbaca saat ini.');
      } else {
        lines.push(`ONU di OLT tercatat ${olt.total}, online ${olt.online ?? 'belum terbaca'}, offline ${olt.offline ?? 'belum terbaca'}.`);
      }
      lines.push(snapshotStamp(snapshot, now));
    } else if (intent === 'pppoe') {
      lines.push('Ringkasan PPPoE saat ini.');
      lines.push(...routerLines(snapshot).slice(0, 1));
      if (acs.onlineViaPppoe !== null && acs.onlineViaPppoe !== undefined) {
        lines.push(`Sesi PPPoE online ${acs.onlineViaPppoe} pelanggan.`);
      } else {
        lines.push('Sesi PPPoE online belum terbaca saat ini.');
      }
      if (cust.total !== undefined && cust.total !== null) {
        lines.push(`Pelanggan tercatat ${cust.total}, aktif ${cust.active ?? 'belum terbaca'}, isolir ${cust.suspended ?? cust.isolated ?? 'belum terbaca'}.`);
      }
      lines.push(snapshotStamp(snapshot, now));
    } else if (intent === 'acs') {
      lines.push('Ringkasan ACS modem saat ini.');
      lines.push(...acsLines(snapshot, now));
    } else if (intent === 'wifi') {
      lines.push('Ringkasan WiFi pelanggan saat ini.');
      if (acs.online === null || acs.online === undefined) {
        lines.push('Jumlah modem WiFi online belum terbaca dari ACS saat ini.');
      } else {
        lines.push(`Modem online ${acs.online} dari ${acs.total} modem tercatat, offline ${acs.offline ?? 'belum terbaca'}, semua area.`);
      }
      lines.push(...acsLines(snapshot, now).slice(1));
      lines.push('Untuk WiFi pelanggan tertentu, sebutkan nama pelanggannya.');
    } else if (intent === 'modem') {
      lines.push('Ringkasan modem semua area.');
      lines.push(...acsLines(snapshot, now));
      lines.push('Untuk modem pelanggan tertentu, sebutkan nama pelanggannya.');
    } else if (intent === 'rx') {
      if (acs.weak === null || acs.weak === undefined) {
        lines.push('Data redaman modem belum terbaca dari ACS saat ini.');
      } else {
        lines.push(`Modem redaman lemah ${acs.weak}, kritis ${acs.critical ?? 'belum terbaca'}, dari ${acs.rxKnown ?? 'belum terbaca'} modem yang redamannya terbaca.`);
        if (acs.rxUnknown) {
          lines.push(`Redaman ${acs.rxUnknown} modem belum terbaca.`);
        }
      }
      lines.push(snapshotStamp(snapshot, now));
    }
    return lines.join('\n');
  }

  if (intent === 'server') {
    const os = deps.os || require('os');
    /* Satu definisi RAM server dengan Monitoring/NOC. Bila os
       disuntik (tes), tersedia diambil dari os itu. */
    const _hm = deps.os
      ? require('../utils/hostMemory').hostMemoryFrom(os.totalmem(), os.freemem())
      : require('../utils/hostMemory').getHostMemory();
    const totalGb = (_hm.totalBytes || 0) / 1073741824;
    const freeGb = (_hm.availableBytes || 0) / 1073741824;
    const upJam = Math.floor(os.uptime() / 3600);
    const upMenit = Math.floor((os.uptime() % 3600) / 60);
    const load = (os.loadavg && os.loadavg()[0]) || 0;
    const cpuCount = deps.cpuCount ||
      (os.cpus ? Math.max(1, os.cpus().length) : 1);
    const memPercent = num(_hm.percent);
    /* Disk hanya bila benar terbaca (statfs); gagal = disebut
       belum terbaca, bukan dianggap normal. */
    let diskPercent = null;
    try {
      const st = deps.statfs
        ? deps.statfs('/')
        : require('fs').statfsSync('/');
      const blocks = Number(st && st.blocks);
      const bavail = Number(st && st.bavail);
      if (blocks > 0 && Number.isFinite(bavail)) {
        diskPercent = Math.min(100, Math.max(0,
          (1 - bavail / blocks) * 100));
      }
    } catch (_) { diskPercent = null; }
    /* Kesimpulan dari ambang nyata, bukan selalu normal:
       memori >=90% / disk >=90% / beban >=2x inti = perlu
       perhatian; >=80% / >=80% / >=1x inti = agak berat. */
    const warnings = [];
    if (memPercent !== null && memPercent >= 80) {
      warnings.push(`memori terpakai ${Math.round(memPercent)} persen`);
    }
    if (diskPercent !== null && diskPercent >= 80) {
      warnings.push(`disk terpakai ${Math.round(diskPercent)} persen`);
    }
    if (load >= cpuCount) {
      warnings.push('beban prosesor tinggi');
    }
    const critical = (memPercent !== null && memPercent >= 90) ||
      (diskPercent !== null && diskPercent >= 90) ||
      load >= cpuCount * 2;
    const headline = critical
      ? `Server perlu perhatian: ${warnings.join(', ')}.`
      : warnings.length
        ? `Server berjalan, tetapi agak berat: ${warnings.join(', ')}.`
        : 'Server berjalan normal.';
    const lines = [headline];
    if (totalGb > 0 && _hm.availableBytes !== null &&
        _hm.availableBytes !== undefined) {
      lines.push(`Memori terpakai ${(totalGb - freeGb).toFixed(1)} dari ${totalGb.toFixed(1)} gigabita${memPercent === null ? '' : ` (${Math.round(memPercent)} persen)`}.`);
    } else {
      lines.push('Memori server belum terbaca saat ini.');
    }
    lines.push(`Beban prosesor rata-rata ${load.toFixed(2)} dari ${cpuCount} inti.`);
    lines.push(diskPercent === null
      ? 'Disk server belum terbaca saat ini.'
      : `Disk terpakai ${Math.round(diskPercent)} persen.`);
    lines.push(`Server menyala ${upJam} jam ${upMenit} menit.`);
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'tiket') {
    /* Total dari COUNT terpisah, bukan panjang baris LIMIT:
       daftar contoh dibatasi, angka total tidak ikut terpotong.
       Status dinormalkan (kapital/spasi/strip) + pending aktif. */
    const norm = "REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_')";
    const counts = safeGet(db(), `SELECT COUNT(*) AS total,
        SUM(CASE WHEN ${norm} IN ('open','pending') THEN 1 ELSE 0 END) AS waiting,
        SUM(CASE WHEN ${norm} = 'in_progress' THEN 1 ELSE 0 END) AS progress
      FROM tickets t WHERE ${norm} IN ('open','pending','in_progress')`);
    const rows = safeAll(db(), `SELECT t.status, t.subject, c.name AS customer_name
      FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
      WHERE ${norm} IN ('open','pending','in_progress')
      ORDER BY t.id ASC LIMIT 3`);
    if (!counts || !rows) return 'Data tiket belum terbaca saat ini.';
    const total = Number(counts.total || 0);
    const lines = [`Tiket aktif ${total}, belum ditangani ${Number(counts.waiting || 0)}, sedang ditangani ${Number(counts.progress || 0)}.`];
    for (const r of rows) {
      lines.push(`Tiket ${r.subject || 'gangguan'} atas nama ${r.customer_name || 'pelanggan belum terbaca'}.`);
    }
    if (total > rows.length) lines.push(`Dan ${total - rows.length} tiket aktif lainnya di menu tiket.`);
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'stok') {
    /* Total jenis + menipis dari COUNT/agregat terpisah; baris
       contoh menipis saja yang dibatasi LIMIT. */
    const qtyExpr = `COALESCE((SELECT SUM(s.quantity) FROM inventory_stock s
        WHERE s.item_id = i.id
          AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available'), 0)`;
    const counts = safeGet(db(), `SELECT COUNT(*) AS total,
        SUM(CASE WHEN ${qtyExpr} <= COALESCE(i.min_stock, 0)
          THEN 1 ELSE 0 END) AS low
      FROM inventory_items i`);
    const rows = safeAll(db(), `SELECT i.name, i.unit, i.min_stock,
        ${qtyExpr} AS qty
      FROM inventory_items i
      WHERE ${qtyExpr} <= COALESCE(i.min_stock, 0)
      ORDER BY qty ASC, i.name ASC LIMIT 3`);
    if (!counts || !rows) return 'Data stok belum terbaca saat ini.';
    const total = Number(counts.total || 0);
    if (!total) return 'Belum ada barang stok tercatat.';
    const low = Number(counts.low || 0);
    const lines = [`Barang stok tercatat ${total} jenis, stok menipis ${low} jenis.`];
    for (const r of rows) {
      lines.push(`${r.name} tersisa ${r.qty} ${r.unit || 'pcs'}.`);
    }
    if (low > rows.length) {
      lines.push(`Dan ${low - rows.length} jenis stok menipis lainnya di menu gudang.`);
    }
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'absen') {
    /* Total dari COUNT terpisah (bukan LIMIT). Status legacy
       masuk (check_in/masuk/sudah_masuk/absen_masuk/hadir,
       kapital/spasi/strip) = masih bertugas bila belum ada jam
       pulang. Teknisi hanya melihat absen teknisi (nama +
       hitungan), admin semua peran. */
    const techOnly = role === 'tech';
    const typeFilter = techOnly
      ? `AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(employee_type,''))),'-','_'),' ','_')
           IN ('technician','tech','teknisi')`
      : '';
    const statusNorm =
      "REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'.','_')";
    const counts = safeGet(db(), `SELECT COUNT(*) AS total,
        SUM(CASE WHEN ${statusNorm} IN
              ('checked_in','check_in','masuk','sudah_masuk','absen_masuk','hadir')
              AND NULLIF(TRIM(COALESCE(check_out_time,'')),'') IS NULL
            THEN 1 ELSE 0 END) AS still
      FROM attendance WHERE date(check_in_time) = date(NOW_LOCAL())
        ${typeFilter}`);
    const rows = safeAll(db(), `SELECT employee_type, employee_name, status
      FROM attendance WHERE date(check_in_time) = date(NOW_LOCAL())
        ${typeFilter}
      ORDER BY check_in_time ASC LIMIT 5`);
    if (!counts || !rows) return 'Data absen hari ini belum terbaca.';
    const masuk = Number(counts.total || 0);
    const masih = Number(counts.still || 0);
    const label = techOnly ? 'Absen teknisi masuk hari ini' : 'Absen masuk hari ini';
    const lines = [`${label} ${masuk} orang, masih bertugas ${masih} orang.`];
    const names = rows.map((r) => r.employee_name).filter(Boolean);
    if (names.length) lines.push(`Yang sudah absen antara lain ${names.join(', ')}.`);
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'tagihan' || intent === 'kasir') {
    const unpaid = safeGet(db(), `SELECT COUNT(*) AS count,
        COUNT(DISTINCT customer_id) AS customers,
        COALESCE(SUM(amount),0) AS amount FROM invoices
      WHERE LOWER(TRIM(COALESCE(status,''))) = 'unpaid'`);
    const paidToday = safeGet(db(), `SELECT COUNT(*) AS count,
        COALESCE(SUM(amount),0) AS amount FROM invoices
      WHERE LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
        AND date(paid_at) = date(NOW_LOCAL())`);
    if (!unpaid && !paidToday) return 'Data tagihan belum terbaca saat ini.';
    const lines = [];
    if (intent === 'tagihan') {
      lines.push(unpaid
        ? `Tagihan belum lunas ${unpaid.count} tagihan dari ${unpaid.customers} pelanggan, total ${rp(unpaid.amount)}.`
        : 'Tagihan belum lunas belum terbaca saat ini.');
    } else {
      lines.push('Ringkasan kasir pembayaran.');
    }
    if (paidToday) {
      lines.push(`Pembayaran lunas hari ini ${paidToday.count} tagihan, total ${rp(paidToday.amount)}.`);
    }
    if (intent === 'kasir' && unpaid) {
      lines.push(`Masih ada ${unpaid.count} tagihan belum lunas dari ${unpaid.customers} pelanggan, total ${rp(unpaid.amount)}.`);
    }
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'omzet') {
    const snapshot = await loadSnapshot(deps);
    const fin = (snapshot && snapshot.finance) || {};
    const today = num(fin.received?.total?.today?.amount ?? fin.todayRevenue);
    const month = num(fin.received?.total?.month?.amount ?? fin.thisMonth);
    if (today === null && month === null) {
      return `Omzet belum terbaca saat ini.\n${snapshotStamp(snapshot, now)}`;
    }
    const lines = [`Omzet diterima hari ini ${today === null ? 'belum terbaca' : rp(today)}.`];
    lines.push(`Omzet diterima bulan ini ${month === null ? 'belum terbaca' : rp(month)}.`);
    lines.push(snapshotStamp(snapshot, now));
    return lines.join('\n');
  }

  if (intent === 'voucher' || intent === 'seller') {
    if (role === 'seller' || role === 'agent') {
      const agentId = num(ctx.agentId ?? ctx.accountNumericId);
      if (!agentId) {
        return 'Akun seller belum terbaca, jadi saldo dan voucher sendiri belum bisa ditampilkan. Login ulang di aplikasi lalu coba lagi.';
      }
      const agent = safeGet(db(),
        'SELECT name, balance, is_active FROM agents WHERE id = ?', [agentId]);
      if (!agent) return 'Data seller sendiri belum terbaca saat ini.';
      const sales = safeGet(db(), `SELECT
          SUM(CASE WHEN date(created_at) = date(NOW_LOCAL()) THEN 1 ELSE 0 END) AS today_count,
          COALESCE(SUM(CASE WHEN date(created_at) = date(NOW_LOCAL()) THEN amount_sell ELSE 0 END),0) AS today_amount,
          COUNT(*) AS month_count, COALESCE(SUM(amount_sell),0) AS month_amount
        FROM agent_transactions WHERE agent_id = ? AND type = 'voucher_sale'
          AND strftime('%Y-%m', created_at) = strftime('%Y-%m', NOW_LOCAL())`,
        [agentId]);
      const lines = [`Saldo seller Anda ${rp(agent.balance)}.`];
      if (sales) {
        lines.push(`Penjualan voucher Anda hari ini ${sales.today_count || 0} voucher, total ${rp(sales.today_amount)}.`);
        lines.push(`Penjualan voucher Anda bulan ini ${sales.month_count || 0} voucher, total ${rp(sales.month_amount)}.`);
      } else {
        lines.push('Penjualan voucher Anda belum terbaca saat ini.');
      }
      lines.push(`Dicek jam ${jamWib(now)} WIB.`);
      return lines.join('\n');
    }
    // Admin: ringkasan voucher + seller keseluruhan.
    const snapshot = await loadSnapshot(deps);
    const agents = safeGet(db(), `SELECT COUNT(*) AS count,
        COALESCE(SUM(balance),0) AS balance FROM agents
      WHERE is_active = 1`);
    const lines = [];
    if (intent === 'seller') {
      lines.push(agents
        ? `Seller aktif ${agents.count}, total saldo seller ${rp(agents.balance)}.`
        : 'Data seller belum terbaca saat ini.');
    } else {
      const fin = (snapshot && snapshot.finance) || {};
      const vToday = num(fin.received?.voucher?.today?.amount);
      const vMonth = num(fin.received?.voucher?.month?.amount ??
        fin.voucherIncome);
      lines.push(`Omzet voucher bulan ini ${vMonth === null ? 'belum terbaca' : rp(vMonth)}.`);
      if (vToday !== null) lines.push(`Omzet voucher hari ini ${rp(vToday)}.`);
      if (agents) lines.push(`Seller aktif ${agents.count}.`);
    }
    lines.push(snapshotStamp(snapshot, now));
    return lines.join('\n');
  }

  return null;
}

/**
 * Tangani perintah pendek bila peran dikenal. Mengembalikan
 * { handled:true, intent, reply } atau null (lanjut jalur lama).
 */
async function handleShortCommand(question, ctx = {}, deps = {}) {
  const role = normalizeRole(ctx.role);
  if (!ROLE_INTENTS[role]) return null;
  const intent = parseShortCommand(question);
  if (!intent) return null;
  if (!ROLE_INTENTS[role].has(intent)) {
    const allowed = [...ROLE_INTENTS[role]].join(', ');
    return {
      handled: true, intent, denied: true,
      reply: `Maaf, perintah ${intent} bukan wewenang ${ROLE_LABEL[role] || role}. ` +
        `Perintah yang bisa Anda pakai: ${allowed}.`
    };
  }
  const reply = await buildReply(intent, role, ctx, deps);
  if (!reply) return null;
  return { handled: true, intent, denied: false, reply };
}

module.exports = {
  INTENTS, ROLE_INTENTS, parseShortCommand, handleShortCommand,
  normalizeRole
};
