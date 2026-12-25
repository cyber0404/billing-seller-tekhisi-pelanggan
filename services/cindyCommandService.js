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
 *   mikrotik/modem/rx/tiket/stok/absen), TANPA nominal keuangan.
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
  'voucher', 'seller', 'kasir'];

const ROLE_INTENTS = {
  admin: new Set(INTENTS),
  root: new Set(INTENTS),
  tech: new Set(['cek', 'offline', 'online', 'mikrotik', 'modem',
    'rx', 'tiket', 'stok', 'absen']),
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
  'jaringan', 'ringkasan', 'laporan', 'data', 'semua', 'saja']);

const SYNONYM = {
  redaman: 'rx', sinyal: 'rx', ont: 'modem', onu: 'modem',
  router: 'mikrotik', gangguan: 'cek', putus: 'offline',
  terputus: 'offline', stokbarang: 'stok', inventaris: 'stok',
  kehadiran: 'absen', pendapatan: 'omzet', tunggakan: 'tagihan',
  pembayaran: 'kasir', saldo: 'seller', agen: 'seller'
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
  // "cek" di depan adalah kata perintah, bukan intent bila diikuti
  // kata perintah lain ("cek server" -> server, "cek offline").
  if (tokens[0] === 'cek' && tokens.length > 1) tokens = tokens.slice(1);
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

  if (['cek', 'offline', 'online', 'mikrotik', 'modem', 'rx']
      .includes(intent)) {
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
      lines.push('Ringkasan MikroTik dari data pelanggan dan modem.');
      if (acs.onlineViaPppoe !== null && acs.onlineViaPppoe !== undefined) {
        lines.push(`Sesi PPPoE online ${acs.onlineViaPppoe} pelanggan.`);
      } else {
        lines.push('Sesi PPPoE online belum terbaca saat ini.');
      }
      lines.push(...acsLines(snapshot, now));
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
    return [
      'Server berjalan normal.',
      `Memori terpakai ${(totalGb - freeGb).toFixed(1)} dari ${totalGb.toFixed(1)} gigabita.`,
      `Beban prosesor rata-rata ${load.toFixed(2)}.`,
      `Server menyala ${upJam} jam ${upMenit} menit.`,
      `Dicek jam ${jamWib(now)} WIB.`
    ].join('\n');
  }

  if (intent === 'tiket') {
    const rows = safeAll(db(), `SELECT t.status, t.subject, c.name AS customer_name
      FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
      WHERE LOWER(TRIM(COALESCE(t.status,''))) IN ('open','in_progress')
      ORDER BY t.id ASC LIMIT 50`);
    if (!rows) return 'Data tiket belum terbaca saat ini.';
    const open = rows.filter((r) => String(r.status).toLowerCase() === 'open').length;
    const lines = [`Tiket aktif ${rows.length}, belum ditangani ${open}, sedang ditangani ${rows.length - open}.`];
    for (const r of rows.slice(0, 3)) {
      lines.push(`Tiket ${r.subject || 'gangguan'} atas nama ${r.customer_name || 'pelanggan belum terbaca'}.`);
    }
    if (rows.length > 3) lines.push(`Dan ${rows.length - 3} tiket aktif lainnya di menu tiket.`);
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'stok') {
    const rows = safeAll(db(), `SELECT i.name, i.unit, i.min_stock,
        COALESCE(SUM(CASE WHEN s.status = 'available' THEN s.quantity ELSE 0 END), 0) AS qty
      FROM inventory_items i LEFT JOIN inventory_stock s ON s.item_id = i.id
      GROUP BY i.id ORDER BY qty ASC, i.name ASC LIMIT 100`);
    if (!rows) return 'Data stok belum terbaca saat ini.';
    if (!rows.length) return 'Belum ada barang stok tercatat.';
    const low = rows.filter((r) => Number(r.qty) <= Number(r.min_stock || 0));
    const lines = [`Barang stok tercatat ${rows.length} jenis, stok menipis ${low.length} jenis.`];
    for (const r of low.slice(0, 3)) {
      lines.push(`${r.name} tersisa ${r.qty} ${r.unit || 'pcs'}.`);
    }
    lines.push(`Dicek jam ${jamWib(now)} WIB.`);
    return lines.join('\n');
  }

  if (intent === 'absen') {
    const rows = safeAll(db(), `SELECT employee_type, employee_name, status
      FROM attendance WHERE date(check_in_time) = date(NOW_LOCAL())
      ORDER BY check_in_time ASC LIMIT 100`);
    if (!rows) return 'Data absen hari ini belum terbaca.';
    const masuk = rows.length;
    const masih = rows.filter((r) => r.status === 'checked_in').length;
    const lines = [`Absen masuk hari ini ${masuk} orang, masih bertugas ${masih} orang.`];
    const names = rows.slice(0, 5).map((r) => r.employee_name).filter(Boolean);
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
