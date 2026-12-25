/**
 * Service: System Diagnostics & Troubleshooting
 * Melakukan pengecekan terhadap dependensi eksternal dan diagnosa masalah
 */
const { logger } = require('../config/logger');
const db = require('../config/database');
const mikrotikService = require('./mikrotikService');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { resolveAcsSources, normalizeAcsUrl, isLocalAcsUrl } = require('../utils/acsSources');

/**
 * Status ACS TR-069 dari SEMUA sumber yang benar-benar dikonfigurasi
 * (bawaan billing, genieacs_url, server tambahan aktif), selaras dengan
 * nocService. Dulu hanya genieacs_url yang dicek — dengan bawaan
 * http://localhost:7557 bila kosong — sehingga halaman Monitoring
 * menampilkan WARNING padahal ACS nyata (mis. GobesNet-ACS-Rust,
 * 227/227 online) sehat lewat server tambahan. Satu sumber yang
 * menjawab daftar perangkat = online; sumber basi lain tidak
 * menurunkan status menjadi warning.
 */
async function checkAcsStatus({ builtinEnabled, builtinCount, sources }) {
  const all = Array.isArray(sources) ? sources : [];
  // ACS bawaan hanya oleh use_builtin_acs (sumber builtin dari
  // utils/acsSources). Baris "local" mentah tidak menghidupkannya
  // dan tidak dihitung sumber eksternal (audit putaran 21).
  const hasBuiltin = Boolean(builtinEnabled) ||
    all.some(s => s && s.source === 'builtin');
  const list = all.filter(s => s && String(s.url || '').trim() &&
    !isLocalAcsUrl(s.url));
  const checkedAt = Date.now();
  if (list.length === 0) {
    if (hasBuiltin) {
      return {
        status: 'online',
        message: `Bawaan billing aktif (${builtinCount || 0} perangkat)`,
        total: builtinCount || 0, checkedAt, ageMs: 0,
        sources: [{ name: 'ACS Bawaan Billing', available: true, count: builtinCount || 0 }]
      };
    }
    return { status: 'warning', message: 'Belum dikonfigurasi',
      total: null, checkedAt, ageMs: 0, sources: [] };
  }
  const seen = new Set();
  const unique = list.filter(s => {
    const key = normalizeAcsUrl(s.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const probes = await Promise.all(unique.map(async (s) => {
    const baseUrl = String(s.url).trim().replace(/\/+$/, '');
    const config = {
      params: { projection: '_id,_deviceId._SerialNumber' },
      // Timeout sama dengan Dashboard/NOC (8 detik), bukan 5 detik yang
      // membuat Monitoring bilang offline saat ACS lambat tapi sehat.
      timeout: 8000,
      validateStatus: () => true
    };
    if (s.username && s.password) {
      config.auth = { username: s.username, password: s.password };
    }
    let httpStatus = null;
    let lastErr = null;
    // Fallback /api/devices sama dengan Dashboard/NOC.
    for (const endpoint of ['/devices', '/api/devices']) {
      try {
        const response = await axios.get(`${baseUrl}${endpoint}`, config);
        httpStatus = response.status;
        if (response.status === 200 && Array.isArray(response.data)) {
          return { name: s.name || 'ACS TR-069', ok: true, rows: response.data, httpStatus };
        }
      } catch (err) { lastErr = err; }
    }
    return { name: s.name || 'ACS TR-069', ok: false, rows: [], httpStatus, error: lastErr };
  }));
  const online = probes.filter(p => p.ok);
  const sourceRows = probes.map(p => ({
    name: p.name, available: p.ok, count: p.ok ? p.rows.length : null
  }));
  if (hasBuiltin) {
    sourceRows.unshift({ name: 'ACS Bawaan Billing', available: true, count: builtinCount || 0 });
  }
  if (online.length > 0) {
    // Hitung perangkat unik antar-sumber (serial/_id), bukan jumlah
    // mentah: modem yang sama di dua sumber tidak terhitung dobel,
    // selaras total Dashboard/NOC.
    const keys = new Set();
    let anonymous = 0;
    for (const p of online) {
      for (const row of p.rows) {
        const key = String((row && row._deviceId && row._deviceId._SerialNumber) ||
          (row && row._id) || '').trim().toLowerCase();
        if (key) keys.add(key); else anonymous++;
      }
    }
    const total = keys.size + anonymous;
    const failed = probes.length - online.length;
    return {
      status: 'online',
      message: `Terhubung (${total} perangkat)` +
        (failed > 0 ? `; ${failed} sumber lama tidak terjangkau` : '') +
        (hasBuiltin ? '; ACS bawaan juga aktif' : ''),
      total, checkedAt, ageMs: 0, sources: sourceRows
    };
  }
  if (hasBuiltin) {
    return {
      status: 'online',
      message: `Bawaan billing aktif (${builtinCount || 0} perangkat); ACS eksternal tidak terjangkau`,
      total: builtinCount || 0, checkedAt, ageMs: 0, sources: sourceRows
    };
  }
  if (probes.some(p => p.httpStatus === 401 || p.httpStatus === 403)) {
    return {
      status: 'warning',
      message: 'Merespons tetapi autentikasi ditolak',
      total: null, checkedAt, ageMs: 0, sources: sourceRows
    };
  }
  return { status: 'offline', message: 'Tidak terjangkau',
    total: null, checkedAt, ageMs: 0, sources: sourceRows };
}

// Galat router diterjemahkan seperlunya; pesan mentah Inggris/JSON
// tidak ditampilkan ke admin (rincian asli tetap di log server).
function pesanGalatRouter(err) {
  const teks = String((err && (err.code || err.message)) || '');
  if (/ETIMEDOUT|timeout|timed out/i.test(teks)) return 'Waktu habis menunggu router';
  if (/ECONNREFUSED/i.test(teks)) return 'Router menolak koneksi';
  if (/EHOSTUNREACH|ENETUNREACH|ENOTFOUND/i.test(teks)) return 'Router tidak terjangkau dari server';
  if (/auth|login|password|invalid user/i.test(teks)) return 'Login ke router ditolak';
  return 'Koneksi gagal';
}

/**
 * Cek semua dependensi eksternal
 */
async function checkDependencies() {
  const results = {
    mikrotik: [],
    genieacs: { status: 'unknown', message: '' },
    whatsapp: { status: 'unknown', message: '' },
    paymentGateways: [],
    timestamp: new Date().toISOString()
  };

  // 1. Check MikroTik Routers
  try {
    const routers = db.prepare('SELECT * FROM routers').all();
    for (const r of routers) {
      try {
        // Simple connectivity check (get identity or similar)
        const isOnline = await mikrotikService.checkConnection(r.id);
        results.mikrotik.push({
          name: r.name,
          host: r.host,
          status: isOnline ? 'online' : 'offline',
          error: isOnline ? null : 'Koneksi gagal'
        });
      } catch (err) {
        results.mikrotik.push({
          name: r.name,
          host: r.host,
          status: 'offline',
          error: pesanGalatRouter(err)
        });
      }
    }
  } catch (err) {
    logger.error(`[Diagnosa] Cek MikroTik gagal: ${err.message}`);
  }

  // 2. Check ACS TR-069 (semua sumber terkonfigurasi, tanpa mengarang
  // localhost:7557 bila genieacs_url kosong)
  try {
    const { getSetting, getSettings } = require('../config/settingsManager');
    let extraServers = [];
    try {
      extraServers = db.prepare(
        'SELECT * FROM genieacs_servers WHERE status = ?').all('active');
    } catch (_) { /* tabel server tambahan belum ada */ }
    // Daftar sumber yang sama persis dengan Dashboard/NOC, termasuk
    // env GENIEACS_URL; baris "local" hanya bawaan bila
    // use_builtin_acs aktif (utils/acsSources).
    let settings = {};
    try { settings = getSettings() || {}; } catch (_) {}
    if (!settings.genieacs_url) settings = { ...settings, genieacs_url: getSetting('genieacs_url', '') };
    const sources = resolveAcsSources({ settings, env: process.env, extraServers });
    const builtinEnabled = sources.some(x => x.source === 'builtin');
    let builtinCount = 0;
    if (builtinEnabled) {
      const count = db.prepare('SELECT COUNT(*) as c FROM acs_devices').get();
      builtinCount = count ? count.c : 0;
    }
    results.genieacs = await checkAcsStatus({ builtinEnabled, builtinCount, sources });
  } catch (err) {
    results.genieacs = {
      status: 'offline',
      message: 'Belum bisa diperiksa (rincian di log server)'
    };
  }

  // 3. Check WhatsApp Gateway (using whatsappStatus from whatsappBot)
  try {
    // Import whatsappStatus dynamically to get real-time status
    const whatsappBotModule = await import('./whatsappBot.mjs');
    const waStatus = whatsappBotModule.whatsappStatus;
    
    // Check connection status
    // Possible values: 'connecting', 'qr', 'open', 'loggedOut', 'close'
    const isOnline = waStatus.connection === 'open';
    const isQR = waStatus.connection === 'qr';
    const isLoggedOut = waStatus.connection === 'loggedOut';
    
    let message = 'Bot WhatsApp terputus';
    if (isOnline) {
      message = 'Bot WhatsApp terhubung';
    } else if (isQR) {
      message = 'Menunggu pindai QR';
    } else if (isLoggedOut) {
      message = 'Sesi keluar, pindai QR lagi';
    } else if (waStatus.connection === 'connecting') {
      message = 'Sedang menyambung';
    }

    results.whatsapp = {
      status: isOnline ? 'online' : 'offline',
      message: message
    };
  } catch (err) {
    results.whatsapp = {
      status: 'offline',
      message: 'Belum bisa diperiksa (rincian di log server)'
    };
  }

  return results;
}

/**
 * Get recent errors from log file
 */
// Satu baris log galat -> tampilan admin: jam WIB eksplisit + pesan.
// Logger menulis "YYYY-MM-DD HH:mm:ss error: pesan" dalam zona proses
// server (bisa UTC di STB). Timestamp naive itu dibaca sebagai waktu
// dinding zona proses, lalu dikonversi ke Asia/Jakarta, jadi jam WIB
// benar apa pun TZ servernya. Timestamp ISO berzona dibaca apa adanya.
// Pesan galat Inggris umum -> Indonesia untuk tampilan admin.
// Hanya pola frasa yang jelas; nama layanan/berkas/kode tetap utuh,
// rincian asli tetap di log server.
function terjemahPesanGalat(teks) {
  let t = String(teks || '');
  const pola = [
    [/\bError getting\b/gi, 'Gagal mengambil'],
    [/^Error fetching\b/i, 'Gagal mengambil'],
    [/^Error loading\b/i, 'Gagal memuat'],
    [/^Error sending\b/i, 'Gagal mengirim'],
    [/^Error connecting\b/i, 'Gagal menyambung'],
    [/^Error reading\b/i, 'Gagal membaca'],
    [/^Error writing\b/i, 'Gagal menulis'],
    [/\bFailed to fetch\b/gi, 'Gagal mengambil data'],
    [/\bFailed to connect\b/gi, 'Gagal menyambung'],
    [/\bFailed to load\b/gi, 'Gagal memuat'],
    [/\bFailed to send\b/gi, 'Gagal mengirim'],
    [/\bFailed to\b/gi, 'Gagal'],
    [/\bUnable to connect\b/gi, 'Tidak bisa menyambung'],
    [/\bUnable to\b/gi, 'Tidak bisa'],
    [/\bCannot read\b/gi, 'Tidak bisa membaca'],
    [/\bCannot connect\b/gi, 'Tidak bisa menyambung'],
    [/\bCannot\b/gi, 'Tidak bisa'],
    [/\bconnect ECONNREFUSED\b/gi, 'koneksi ditolak'],
    [/\bECONNREFUSED\b/g, 'koneksi ditolak'],
    [/\bETIMEDOUT\b/g, 'waktu habis'],
    [/\bENOTFOUND\b/g, 'alamat tidak ditemukan'],
    [/\bEHOSTUNREACH\b/g, 'host tidak terjangkau'],
    [/\bENETUNREACH\b/g, 'jaringan tidak terjangkau'],
    [/\btimed out\b/gi, 'waktu habis'],
    [/\btimeout\b/gi, 'waktu habis'],
    [/\bnot found\b/gi, 'tidak ditemukan'],
    [/\bunauthorized\b/gi, 'tidak berizin'],
    [/\bforbidden\b/gi, 'dilarang'],
    [/\binvalid\b/gi, 'tidak valid'],
    [/\bmissing\b/gi, 'hilang'],
    [/\bconnection refused\b/gi, 'koneksi ditolak'],
    [/\bconnection closed\b/gi, 'koneksi ditutup'],
    [/\bnetwork error\b/gi, 'galat jaringan'],
    [/\binternal server error\b/gi, 'galat server internal'],
    [/\brequest failed\b/gi, 'permintaan gagal'],
    [/\bno such file\b/gi, 'berkas tidak ada'],
    [/\bpermission denied\b/gi, 'izin ditolak'],
    [/\bdatabase is locked\b/gi, 'database terkunci'],
    [/\bSQLITE_BUSY\b/g, 'database sibuk'],
    [/\bECONNRESET\b/g, 'koneksi diputus'],
    [/\bEACCES\b/g, 'izin ditolak'],
    [/\bsocket hang up\b/gi, 'koneksi diputus'],
    [/\bfetch failed\b/gi, 'gagal mengambil data'],
    [/\bRequest failed with status code\b/gi, 'Permintaan gagal dengan kode status'],
    [/\bTypeError:\s*/g, 'Galat program: '],
    [/\bReferenceError:\s*/g, 'Galat program: '],
    [/\bError:\s*/g, 'Galat: ']
  ];
  for (const [re, ganti] of pola) t = t.replace(re, ganti);
  return t;
}

function formatErrorLogLine(line) {
  let teks = String(line || '').replace(/\u001b\[[0-9;]*m/g, '').trim();
  let waktu = null;
  const ambilPesan = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    const pesan = obj.message || obj.error || obj.detail || obj.title;
    if (typeof pesan === 'string' || typeof pesan === 'number') return String(pesan);
    if (pesan && typeof pesan === 'object') return ambilPesan(pesan);
    return null;
  };
  // Baris JSON utuh (logger OLT): ambil timestamp + message-nya,
  // jangan buang jamnya jadi "Waktu tidak tercatat".
  if (teks.startsWith('{')) {
    try {
      const obj = JSON.parse(teks);
      const ts = obj.timestamp || obj.time || obj.ts;
      if (ts) { const d = new Date(ts); if (!Number.isNaN(d.getTime())) waktu = d; }
      teks = ambilPesan(obj) || '(rincian teknis di log server)';
    } catch (_) { /* bukan JSON utuh, lanjut jalur teks */ }
  }
  const m = teks.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})?\s+/);
  if (m && !waktu) {
    const dasar = `${m[1]}T${m[2].length === 5 ? m[2] + ':00' : m[2]}`;
    const d = m[4] ? new Date(dasar + m[4]) : new Date(dasar);
    if (!Number.isNaN(d.getTime())) waktu = d;
    teks = teks.slice(m[0].length).trim();
  }
  teks = teks.replace(/^(error|warn|warning|info|debug)\s*:\s*/i, '');
  // JSON mentah tidak ditampilkan: ambil field pesannya bila ada
  // (termasuk bersarang), selain itu penanda rincian teknis.
  teks = teks.replace(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, (json) => {
    try {
      const pesan = ambilPesan(JSON.parse(json));
      return pesan ? String(pesan) : '(rincian teknis di log server)';
    } catch (_) { return '(rincian teknis di log server)'; }
  });
  teks = teks
    .replace(/\s+at\s+[\w$.<>[\]]+\s*\([^)]*\)/g, '')
    .replace(/(?:\/[\w.@-]+)+\.[a-z0-9]+(?::\d+)?/gi, '[berkas sistem]')
    .replace(/\b(password|passwd|token|secret|api[_-]?key|authorization)(\s*[:=]\s*)\S+/gi, '$1$2••••••')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer ••••••')
    .replace(/\s{2,}/g, ' ').trim();
  teks = terjemahPesanGalat(teks);
  if (!teks) teks = 'Galat tanpa pesan tercatat';
  if (!waktu) return `Waktu tidak tercatat — ${teks}`;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(waktu).reduce((a, x) => (a[x.type] = x.value, a), {});
  return `${parts.day}/${parts.month}/${parts.year}, ${parts.hour}.${parts.minute}.${parts.second} WIB — ${teks}`;
}

function getRecentErrors(limit = 10) {
  try {
    const logPath = path.join(__dirname, '../logs/error.log');
    if (!fs.existsSync(logPath)) return [];

    const fd = fs.openSync(logPath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - 65536);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
    const content = buf.toString('utf8');
    const lines = content.split('\n').filter(line => line.trim() !== '' && !/^\s*at\s/.test(line));
    const seen = new Map();
    for (const line of lines.slice(-200).reverse()) {
      const tampil = formatErrorLogLine(line);
      // Kunci anti-dobel = pesan saja, tanpa jamnya.
      const key = tampil.replace(/^.*?WIB — /, '').replace(/^Waktu tidak tercatat — /, '');
      if (seen.has(key)) seen.get(key).n++;
      else seen.set(key, { line: tampil, n: 1 });
      if (seen.size >= limit) break;
    }
    return [...seen.values()].map(x => x.n > 1 ? x.line + ' (berulang ' + x.n + 'x)' : x.line);
  } catch (err) {
    return [`Log galat belum bisa dibaca: ${pesanGalatRouter(err)}`];
  }
}

/**
 * Comprehensive Customer Diagnostics
 */
async function diagnoseCustomer(customerId) {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!customer) throw new Error('Pelanggan tidak ditemukan');

  const report = {
    customer: { name: customer.name, pppoe: customer.pppoe_username },
    billing: { status: 'clean', unpaidCount: 0 },
    mikrotik: { status: 'unknown', details: null },
    genieacs: { status: 'unknown', signal: null },
    timestamp: new Date().toISOString()
  };

  // 1. Billing Check
  const unpaid = db.prepare("SELECT COUNT(*) as count FROM invoices WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid'").get(customerId);
  report.billing.unpaidCount = unpaid.count;
  if (unpaid.count > 0) report.billing.status = 'warning';

  // 2. MikroTik Check
  if (customer.pppoe_username && customer.router_id) {
    try {
      const active = await mikrotikService.getPppoeActive(customer.router_id);
      const session = active.find(s => s.name === customer.pppoe_username);
      if (session) {
        report.mikrotik = {
          status: 'online',
          details: {
            uptime: session.uptime,
            address: session.address,
            caller_id: session['caller-id']
          }
        };
      } else {
        report.mikrotik.status = 'offline';
      }
    } catch (err) {
      report.mikrotik.status = 'error';
      report.mikrotik.error = pesanGalatRouter(err);
    }
  }

  return report;
}

module.exports = {
  checkDependencies,
  checkAcsStatus,
  getRecentErrors,
  formatErrorLogLine,
  terjemahPesanGalat,
  pesanGalatRouter,
  diagnoseCustomer
};
