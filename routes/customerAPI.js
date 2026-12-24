/**
 * Routes: Customer Mobile REST API
 * Menyediakan endpoint JSON untuk aplikasi Android Native pelanggan
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../config/database');
const { getSetting, getSettingsWithCache, getNowLocal, saveSettings, normalizeBroadcastDelaySeconds, getBroadcastDelaySeconds } = require('../config/settingsManager');
const { validateFinanceEntry } = require('../utils/financeValidation');
const ewalletLog = require('../utils/ewalletLog');
const auditTrail = require('../services/auditTrailService');
const { formatVoucherValidity, voucherNameDurationMismatch, resolveVoucherProfileMetadata } = require('../utils/mikhmonParser');
const { buildMikhmonVoucherComment } = require('../utils/voucherSourceSummary');
const { resolveHotspotHost, sanitizeVoucherPrefix, qrPayload, loginUrl, normalizeHost } = require('../utils/hotspotLoginQr');
const { renderMikhmonPrint } = require('../utils/mikhmonPrintTemplate');
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');
const { logger } = require('../config/logger');
const customerSvc = require('../services/customerService');
const customerDevice = require('../services/customerDeviceService');
const billingSvc = require('../services/billingService');
const paymentSvc = require('../services/paymentService');
const ticketSvc = require('../services/ticketService');
const voucherPaymentSvc = require('../services/voucherPaymentService');
const adminSvc = require('../services/adminService');
const agentSvc = require('../services/agentService');
const techSvc = require('../services/techService');
const techStockReports = require('../services/techStockReportService');
const sopChecklist = require('../utils/techSopChecklist');
const techStockHoldings = require('../services/techStockHoldingService');
const techStockTransfers = require('../services/techStockTransferService');
const customerTicketRatings = require('../services/customerTicketRatingService');
const ticketChat = require('../services/ticketChatService');
const techChatTemplates = require('../utils/techChatTemplates');
const ticketChatArchives = require('../services/ticketChatArchiveService');
const techRouteHistory = require('../services/techRouteHistoryService');
const techLocations = require('../services/techLocationService');
const techGeofence = require('../services/techGeofenceService');
const techBattery = require('../services/techBatteryService');
const techGpsAlert = require('../services/techGpsAlertService');
const techGpsIntegrity = require('../services/techGpsIntegrityService');
const mikrotikService = require('../services/mikrotikService');
const qrisUtil = require('../utils/qrisUtil');
const uniqueCodeService = require('../services/uniqueCodeService');
const QRCode = require('qrcode');
const multer = require('multer');
// Upload teknisi (foto lapangan/absensi/speedtest): memori, maks 10 MB/berkas.
const techUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 12 } });
// Notifikasi teknisi (Imam 23 Des): absen/tiket/laporan harian WA
// admin + Telegram + aplikasi; darurat Telegram + aplikasi saja.
const techWaNotify = require('../services/techWaNotifyService');
try { techWaNotify.start(); } catch (_) {}
// Monitoring teknisi multi-MikroTik + event online/offline (aplikasi saja).
const techMonitoring = require('../services/techMonitoringService');
try { techMonitoring.start(); } catch (_) {}
const adminNotify = require('../services/adminNotifyService');
const { getMonthlyFinance,
  applyVoucherOmzetToMonthlyFinance } = require('../utils/adminDashboardFinance');
const voucherReportFinance = require('../utils/voucherReportFinance');
// Angka Dashboard/NOC/APK satu snapshot sumber (billing, pelanggan,
// keuangan, voucher stok+omzet) dengan satu timeout voucher dan
// label sebagian yang sama di semua permukaan. Lihat
// services/dashboardSnapshotService.js.
const dashboardSnapshotSvc = require('../services/dashboardSnapshotService');
async function adminDashboardSnapshot() {
  return dashboardSnapshotSvc.getDashboardSnapshot();
}
function snapshotMeta(snapshot) {
  return snapshot ? { id: snapshot.id, generatedAt: snapshot.generatedAt,
    voucher: snapshot.voucher } : null;
}
// Metadata voucher satu sumber: MikroTik bila sah, Paket Voucher
// router+profile sama bila on-login kosong/parsial.
function voucherPackageRow(routerId, profileName) {
  try {
    return db.prepare(`
      SELECT price, validity, prefix, code_length, charset, is_active
      FROM voucher_packages WHERE router_id = ? AND profile_name = ?
    `).get(routerId, profileName) || null;
  } catch (_) { return null; }
}
function fillVoucherMetadataFromPackage(routerId, profileName, price, validity) {
  const pkg = voucherPackageRow(routerId, profileName);
  if (pkg && !pkg.is_active) {
    const e = new Error('Paket voucher nonaktif tidak bisa digenerate. Aktifkan paket dulu bila memang akan dijual.');
    e.statusCode = 400;
    throw e;
  }
  const meta = resolveVoucherProfileMetadata(null, pkg);
  return {
    price: Number(price) > 0 ? Number(price) : (meta ? meta.price : 0),
    validity: String(validity || '').trim() || (meta ? meta.validity : ''),
    pkg
  };
}

// Charset voucher APK<->web satu peta: web numbers/letters/mixed,
// APK alphanumeric_lower/alphanumeric_upper. Nilai tak dikenal
// ditolak pemanggil (null), tidak diam-diam jadi angka.
function normalizeVoucherCharset(raw, fallback = 'numbers') {
  const v = String(raw === undefined || raw === null || raw === '' ? fallback : raw)
    .trim().toLowerCase();
  const map = {
    numbers: 'numbers', number: 'numbers', numeric: 'numbers', digits: 'numbers',
    letters: 'letters', letter: 'letters', alpha: 'letters',
    mixed: 'mixed',
    alphanumeric_lower: 'alphanumeric_lower', alphanumericlower: 'alphanumeric_lower',
    alphanumeric: 'alphanumeric_lower', lower: 'alphanumeric_lower',
    alphanumeric_upper: 'alphanumeric_upper', alphanumericupper: 'alphanumeric_upper',
    upper: 'alphanumeric_upper'
  };
  return map[v] || null;
}
function voucherCodeMetadata(pkg) {
  const charset = normalizeVoucherCharset(pkg && pkg.charset, 'numbers') || 'numbers';
  const prefix = sanitizeVoucherPrefix((pkg && pkg.prefix) || '', charset);
  const rawLen = Number(pkg && pkg.code_length);
  const codeLength = Number.isFinite(rawLen) && rawLen > 0
    ? Math.max(4, Math.min(16, Math.floor(rawLen))) : 8;
  return { prefix, code_length: codeLength, codeLength, charset };
}
// Pilihan generate efektif: body APK menang, kosong ikut metadata
// Paket Voucher, tanpa paket default 8 angka (sama web). Prefix
// sepanjang/melebihi codeLength ditolak; total kode tepat codeLength.
function resolveVoucherCodeOptions(body, pkg) {
  const meta = voucherCodeMetadata(pkg);
  const has = (k) => body && body[k] !== undefined && body[k] !== null
    && String(body[k]).trim() !== '';
  const charset = normalizeVoucherCharset(has('charset') ? body.charset : meta.charset);
  if (!charset) {
    const e = new Error('Karakter kode tidak valid');
    e.statusCode = 400;
    throw e;
  }
  const rawLength = has('codeLength') ? body.codeLength
    : (has('code_length') ? body.code_length : meta.codeLength);
  const codeLength = Math.max(4, Math.min(16, Math.floor(Number(rawLength)) || 8));
  const rawPrefix = has('prefix') ? String(body.prefix).trim() : meta.prefix;
  if (rawPrefix.length >= codeLength) {
    const e = new Error('Prefix terlalu panjang untuk panjang kode yang dipilih');
    e.statusCode = 400;
    throw e;
  }
  const prefix = sanitizeVoucherPrefix(rawPrefix, charset);
  if (prefix.length >= codeLength) {
    const e = new Error('Prefix terlalu panjang untuk panjang kode yang dipilih');
    e.statusCode = 400;
    throw e;
  }
  return { prefix, codeLength, code_length: codeLength, charset };
}
function sellerNameFromVoucherComment(comment, createdBy) {
  const c = String(comment || '').trim();
  // vc-<batch>-MM.DD.YY-<seller> <durasi> (format Mikhmon web).
  const m = c.match(/^vc-\d+-\d{2}\.\d{2}\.\d{2}-(.+?)(?:\s+\S+)?$/i);
  if (m && m[1]) return m[1].trim();
  const legacy = c.match(/^vc-([^-]+)-\d{2}\.\d{2}\.\d{2}/i);
  if (legacy && legacy[1]) return legacy[1].trim();
  return String(createdBy || '').trim() || null;
}

const securityWatchdog = require('../services/securityWatchdogService');
// Rate limit login API: hanya kegagalan (401) yang dihitung; login
// sukses tidak menambah hit dan membersihkan hit kunci yang sama.
// Respons batas selalu JSON agar APK tidak menerima HTML.
const apiLoginFailures = new Map();
const API_LOGIN_MAX_FAILURES = 10;
const API_LOGIN_WINDOW_MS = 15 * 60 * 1000;
function apiLoginKey(req) {
  const user = String(req.body?.loginId || req.body?.username || '').trim().toLowerCase();
  return `${req.ip || 'unknown'}|${user}`;
}
function apiLoginRateLimiter(req, res, next) {
  const key = apiLoginKey(req);
  const now = Date.now();
  const hits = (apiLoginFailures.get(key) || []).filter(t => now - t < API_LOGIN_WINDOW_MS);
  if (hits.length) apiLoginFailures.set(key, hits); else apiLoginFailures.delete(key);
  if (hits.length >= API_LOGIN_MAX_FAILURES) {
    const retryAfterSec = Math.max(1, Math.ceil((hits[0] + API_LOGIN_WINDOW_MS - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(429).json({ success: false,
      message: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${retryAfterSec} detik.`,
      retryAfterSec });
  }
  const originalJson = res.json.bind(res);
  let counted = false;
  res.json = (body) => {
    if (!counted) {
      counted = true;
      if (res.statusCode === 401) {
        const cur = (apiLoginFailures.get(key) || []).filter(t => Date.now() - t < API_LOGIN_WINDOW_MS);
        cur.push(Date.now()); apiLoginFailures.set(key, cur);
      } else if (res.statusCode >= 200 && res.statusCode < 300 && body?.success) {
        apiLoginFailures.delete(key);
      }
    }
    return originalJson(body);
  };
  return next();
}
function apiLoginBlocked(req, res) {
  if (!securityWatchdog.isIpBlocked(req.ip)) return false;
  res.status(429).json({ success: false, message: 'Terlalu banyak percobaan login gagal. Akses sementara diblokir, coba lagi nanti.' });
  return true;
}
function recordApiLogin(req, type, username, success) {
  // Jangan menahan respons login menunggu WA; watchdog tetap mencatat,
  // memblokir, dan broadcast di latar.
  Promise.resolve(securityWatchdog.recordAppLoginAttempt({
    type, username: String(username || '').slice(0, 64), ip: req.ip,
    success, userAgent: req.headers['user-agent'] || ''
  })).catch(() => {});
}
try { adminNotify.start(); } catch (_) {}


function notifyCustomerTicketRating(result) {
  if (!result || result.duplicate) return;
  try {
    const { rating, ticket } = result;
    const low = Number(rating.stars) <= 2;
    adminNotify.notify({
      dedupeKey: `ticket_rating:${ticket.id}`,
      type: low ? 'ticket_rating_low' : 'ticket_rating',
      severity: low ? 'warning' : 'info',
      title: low
        ? `⭐ Penilaian rendah ${rating.stars}/5 tiket #${ticket.id}`
        : `⭐ Penilaian pelanggan ${rating.stars}/5 tiket #${ticket.id}`,
      body: `${ticket.customer_name || 'Pelanggan'} menilai teknisi ${ticket.technician_name || '-'} ` +
        `${rating.stars}/5 untuk "${ticket.subject || 'tiket'}".` +
        (rating.comment ? ` Komentar: ${rating.comment}` : '') +
        (low ? ' Mohon admin tindak lanjuti.' : ''),
      speech: low
        ? `Penilaian rendah ${rating.stars} dari 5 untuk tiket ${ticket.id}. Mohon admin tindak lanjuti.`
        : `Penilaian pelanggan ${rating.stars} dari 5 untuk tiket ${ticket.id}.`,
      payload: { ticketId: ticket.id, technicianId: ticket.technician_id || null, stars: rating.stars }
    });
  } catch (e) { logger.warn('[TicketRating] notifikasi: ' + e.message); }
}

// Chat teknisi<->pelanggan: admin selalu bisa melihat semua; pesan baru dari
// pelanggan/teknisi jadi notifikasi admin (bukan pembayaran, kasir tidak ikut).
function notifyTicketChat(result, actorRole) {
  if (!result || result.duplicate || actorRole === 'admin') return;
  try {
    const { message, ticket } = result;
    const fromCustomer = actorRole === 'customer';
    adminNotify.notify({
      dedupeKey: `ticket_chat:${message.id}`,
      type: 'ticket_chat',
      severity: 'info',
      title: `💬 Chat tiket #${ticket.id} dari ${fromCustomer ? 'pelanggan' : 'teknisi'}`,
      body: `${message.senderName}: ${String(message.message || '').slice(0, 300)} ` +
        `(pelanggan ${ticket.customer_name || '-'}, teknisi ${ticket.technician_name || 'belum ditugaskan'})`,
      speech: `Pesan chat baru pada tiket ${ticket.id} dari ${fromCustomer ? 'pelanggan' : 'teknisi'} ${message.senderName}.`,
      payload: { ticketId: ticket.id, messageId: message.id, senderRole: actorRole }
    });
  } catch (e) { logger.warn('[TicketChat] notifikasi: ' + e.message); }
}
function ticketChatError(res, e) {
  return res.status(e.status || e.statusCode || 500).json({ success: false, message: e.message });
}

// Helper Token JWT / HMAC
function b64urlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function b64urlDecodeToString(input) {
  const s = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (s.length % 4)) % 4;
  const padded = s + '='.repeat(padLen);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function getApiSecret() {
  const settings = getSettingsWithCache();
  const sec = String(settings.session_secret || '').trim();
  const insecure = new Set([
    '',
    'change-this-to-random-secret-key',
    'rahasia-portal-pelanggan-default-ganti-ini',
    'rahasia-api-pelanggan-gobesnet-default',
    'your-session-secret',
    'secret',
    'session-secret'
  ]);
  if (!sec || insecure.has(sec)) {
    if (!global.__runtimeSecureApiSecret) {
      global.__runtimeSecureApiSecret = crypto.randomBytes(32).toString('hex');
    }
    return global.__runtimeSecureApiSecret;
  }
  return sec;
}

function generateApiToken(payloadData) {
  const secret = getApiSecret();
  const payload = {
    ...payloadData,
    exp: Date.now() + 30 * 24 * 60 * 60 * 1000 // 30 hari
  };
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = b64urlEncode(crypto.createHmac('sha256', secret).update(body).digest());
  return `${body}.${sig}`;
}

function generateCustomerToken(customer) {
  return generateApiToken({
    customerId: customer.id,
    phone: customer.phone,
    name: customer.name,
    username: customer.pppoe_username || customer.id,
    role: 'customer'
  });
}

function verifyApiToken(token) {
  if (!token) return null;
  const secret = getApiSecret();
  const raw = String(token || '').replace(/^Bearer\s+/i, '').trim();
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expected = b64urlEncode(crypto.createHmac('sha256', secret).update(body).digest());
  if (expected.length !== sig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
  try {
    const payload = JSON.parse(b64urlDecodeToString(body));
    if (!payload || typeof payload !== 'object') return null;
    if (!payload.exp || Date.now() > Number(payload.exp)) return null;
    return payload;
  } catch {
    return null;
  }
}

// Alias for compatibility
const verifyCustomerToken = verifyApiToken;

function extractToken(req) {
  // Token query hanya untuk pelanggan/invoice publik. Staf wajib header.
  return req.headers.authorization || req.headers['x-access-token'] || req.query.token || '';
}
function extractHeaderToken(req) {
  return req.headers.authorization || req.headers['x-access-token'] || '';
}
function isActiveValue(v) { return v === 1 || v === '1' || v === true; }
function validateStaffPayload(payload) {
  try {
    if (!payload) return 'Token tidak valid.';
    if (payload.role === 'admin' || payload.role === 'root') {
      const adminUser = String(getSetting('admin_username', 'admin') || '').trim();
      if (!payload.username || String(payload.username).toLowerCase() !== adminUser.toLowerCase()) {
        return 'Akses ditolak: Akun admin tidak valid.';
      }
      return null;
    }
    const checks = {
      cashier: ['cashiers', payload.cashierId || payload.id, 'kasir'],
      tech: ['technicians', payload.techId || payload.id, 'teknisi'],
      collector: ['collectors', payload.collectorId || payload.id, 'kolektor'],
      agent: ['agents', payload.agentId || payload.id, 'seller voucher']
    };
    const check = checks[payload.role];
    if (!check) return 'Akses ditolak: peran tidak dikenal.';
    const [table, id, label] = check;
    if (!id) return `Akses ditolak: Akun ${label} tidak valid.`;
    const row = db.prepare(`SELECT id, is_active FROM ${table} WHERE id = ?`).get(id);
    if (!row || !isActiveValue(row.is_active)) return `Akses ditolak: Akun ${label} tidak aktif.`;
    return null;
  } catch (_) {
    return 'Akses ditolak: Akun tidak dapat diverifikasi.';
  }
}
function cookieToken(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { return ''; }
    }
  }
  return '';
}

// 1. Middleware Autentikasi API Pelanggan (Ketat & Aman - Tanpa Fallback)
function requireCustomerApiAuth(req, res, next) {
  const token = extractToken(req);
  const payload = verifyApiToken(token);
  if (!payload) {
    return res.status(401).json({
      success: false,
      message: 'Autentikasi pelanggan diperlukan. Silakan login terlebih dahulu.'
    });
  }

  if (payload.role !== 'customer') return res.status(401).json({success:false,message:'Token bukan token pelanggan.'});
  const custId = payload.customerId || payload.id;
  if (!custId) {
    return res.status(401).json({
      success: false,
      message: 'Token tidak valid untuk akun pelanggan.'
    });
  }

  const customer = customerSvc.getCustomerById(Number(custId));
  if (!customer) {
    return res.status(401).json({
      success: false,
      message: 'Akun pelanggan tidak ditemukan.'
    });
  }

  req.customer = customer;
  req.tokenPayload = payload;
  next();
}

// 2. Middleware Autentikasi API Admin & Kasir (Ketat)
function requireAdminApiAuth(req, res, next) {
  const payload = verifyApiToken(extractHeaderToken(req));
  if (!payload || (payload.role !== 'admin' && payload.role !== 'cashier' && payload.role !== 'root')) {
    return res.status(401).json({ success: false, message: 'Akses ditolak: Autentikasi Admin / Kasir diperlukan.' });
  }
  const err = validateStaffPayload(payload);
  if (err) return res.status(401).json({ success: false, message: err });
  req.admin = payload;
  req.user = payload;
  next();
}

function requireAdminOnlyApiAuth(req,res,next){ if(req.admin&&(req.admin.role==='admin'||req.admin.role==='root'))return next(); return res.status(403).json({success:false,message:'Hanya Admin utama.'}); }

// Notifikasi per role (matriks utils/notificationMatrix,
// disaring di server): Admin semua (popup+bunyi hanya kritis
// gangguan, info lain badge/riwayat), Teknisi tugas/tiket/
// absen/darurat/gangguan tanpa nominal, Kasir pembayaran/
// tagihan/setoran/top-up tanpa gangguan, Seller hanya data
// miliknya. Teknisi tidak terkunci absensi untuk notifikasi
// gangguan/darurat.
function requireStaffNotifyAuth(req, res, next) {
  const payload = verifyApiToken(extractHeaderToken(req));
  if (payload && (payload.role === 'tech' || payload.role === 'agent')) {
    const err = validateStaffPayload(payload);
    if (err) return res.status(401).json({ success: false, message: err });
    req.admin = payload;
    if (payload.role === 'tech') req.tech = payload;
    if (payload.role === 'agent') req.agent = payload;
    req.user = payload;
    return next();
  }
  return requireAdminApiAuth(req, res, next);
}
function notifyActor(req) {
  const p = req.admin || {};
  const role = p.role === 'agent' ? 'seller' : (p.role || '');
  const actorId = p.role === 'tech' ? (p.techId || p.id)
    : p.role === 'agent' ? (p.agentId || p.id)
    : p.role === 'cashier' ? (p.cashierId || p.id) : 0;
  return { role, actorId: Number(actorId) || 0 };
}

// 3. Middleware Autentikasi API Kolektor (Ketat)
function requireCollectorApiAuth(req, res, next) {
  const payload = verifyApiToken(extractHeaderToken(req));
  if (!payload || (payload.role !== 'collector' && payload.role !== 'admin' && payload.role !== 'root')) {
    return res.status(401).json({ success: false, message: 'Akses ditolak: Autentikasi Kolektor diperlukan.' });
  }
  const err = validateStaffPayload(payload);
  if (err) return res.status(401).json({ success: false, message: err });
  req.collector = payload;
  next();
}

// ─── ABSEN HARIAN WAJIB TEKNISI ─────────────────────────────────────────────
// Teknisi wajib absen masuk (foto kamera + GPS) sebelum membuka/mengerjakan
// tugas dan laporan kegiatan. Sesudah absen pulang, akses tugas terkunci lagi.
// Admin/owner/root/kasir TIDAK terkunci. Hanya absensi + login yang bebas.
function techAttendanceToday(techId) {
  return db.prepare(`
    SELECT * FROM attendance
    WHERE employee_type = 'technician' AND employee_id = ?
      AND date(check_in_time) = date(NOW_LOCAL())
    ORDER BY id DESC LIMIT 1
  `).get(techId) || null;
}
function requireTechCheckedIn(req, res, next) {
  try {
    const role = String(req.tech?.role || '');
    if (role !== 'tech') return next(); // admin/owner tidak terkunci
    const techId = resolveTechId(req);
    if (!techId) {
      return res.status(401).json({ success: false, message: 'Akun teknisi tidak valid.' });
    }
    const today = techAttendanceToday(techId);
    if (!today || today.status === 'checked_out') {
      return res.status(403).json({
        success: false,
        code: 'ATTENDANCE_REQUIRED',
        attendanceRequired: true,
        attendanceStatus: today ? 'checked_out' : 'none',
        message: today
          ? 'Anda sudah absen pulang hari ini. Tugas terkunci; absen masuk lagi bila masih bertugas.'
          : 'Absen masuk wajib dulu (foto kamera + GPS) sebelum membuka tugas dan laporan kegiatan.'
      });
    }
    req.techAttendance = today;
    return next();
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Gagal memeriksa absensi: ' + e.message });
  }
}
// Gerbang untuk semua API teknisi; absensi dan login dikecualikan.
// Tanpa mount path agar req.path utuh (mount path memotong req.path di Express).
router.use((req, res, next) => {
  const p = String(req.path || '');
  const isTechPath = p === '/app/tech' || p.startsWith('/app/tech/') || p === '/tech' || p.startsWith('/tech/');
  if (!isTechPath) return next();
  if (p === '/tech/login' || p.startsWith('/app/tech/attendance/')) return next();
  // Darurat/chat/sync/stop GPS tidak boleh terkunci absensi: teknisi
  // belum check-in / sudah check-out tetap bisa lapor darurat, chat,
  // sinkron antrean offline, dan menghentikan pelacakan.
  const attendanceExempt = p === '/app/tech/emergency' ||
    p === '/app/tech/chat' || p.startsWith('/app/tech/chat/') ||
    p === '/app/tech/chat-templates' ||
    /^\/app\/tech\/tickets\/[^/]+\/customer-chat(\/|$)/.test(p) ||
    p === '/app/tech/sync' || p === '/app/tech/sync/status' ||
    p === '/app/tech/location/stop';
  if (attendanceExempt) return requireTechApiAuth(req, res, next);
  return requireTechApiAuth(req, res, () => requireTechCheckedIn(req, res, next));
});

function getResolvedAdminPhone(settings) {
  const s = settings || getSettingsWithCache();
  const pickFirst = (val) => {
    if (!val) return '';
    if (Array.isArray(val)) {
      for (const item of val) {
        const res = pickFirst(item);
        if (res) return res;
      }
      return '';
    }
    const str = String(val).trim();
    if (!str) return '';
    const parts = str.split(/[,;\/]+/).map(p => p.trim()).filter(Boolean);
    return parts.length > 0 ? parts[0] : '';
  };

  const p1 = pickFirst(s.company_phone);
  if (p1) return p1;
  const p2 = pickFirst(s.company_whatsapp);
  if (p2) return p2;
  const p3 = pickFirst(s.whatsapp_admin_numbers);
  if (p3) return p3;
  const p4 = pickFirst(s.admins);
  if (p4) return p4;
  return '';
}

// ─── 0. PING & KONEKTIVITAS MOBILE APP (PUBLIC) ──────────────────────────────
router.get('/ping', (req, res) => {
  const settings = getSettingsWithCache();
  const ispName = settings.company_header || settings.company_name || settings.isp_name || 'ISP NETWORK';
  const adminPhone = getResolvedAdminPhone(settings);
  res.json({
    success: true,
    status: 'online',
    ispName: ispName,
    companyHeader: ispName,
    companyName: ispName,
    companyTagline: settings.company_tagline || settings.footer_info || 'Billing & Hotspot System',
    companyPhone: adminPhone,
    adminPhone: adminPhone,
    companyAddress: settings.company_address || '',
    logoUrl: settings.company_logo || '/img/logo.png',
    appName: ispName,
    version: '1.2.0',
    timestamp: Date.now()
  });
});

router.get('/info', (req, res) => {
  const settings = getSettingsWithCache();
  const ispName = settings.company_header || settings.company_name || settings.isp_name || 'ISP NETWORK';
  const adminPhone = getResolvedAdminPhone(settings);
  res.json({
    success: true,
    data: {
      ispName: ispName,
      companyHeader: ispName,
      companyName: ispName,
      companyTagline: settings.company_tagline || settings.footer_info || 'Billing & Hotspot System',
      companyPhone: adminPhone,
      adminPhone: adminPhone,
      companyAddress: settings.company_address || '',
      companyEmail: settings.company_email || '',
      logoUrl: settings.company_logo || '/img/logo.png',
      operationalHours: settings.operational_hours || ''
    }
  });
});

// ─── 0.1 APP MODULAR SUMMARY APIS ──────────────────────────────────────────
router.get('/app/admin-summary', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const totalCust = db.prepare(`SELECT count(*) as count FROM customers`).get()?.count || 0;
    const activeCust = db.prepare(`SELECT count(*) as count FROM customers WHERE status = 'active'`).get()?.count || 0;
    const now = new Date();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();

    const monthlyIncome = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM invoices 
      WHERE (LOWER(status) = 'paid' OR LOWER(status) = 'lunas') 
      AND period_month = ? AND period_year = ?
    `).get(curMonth, curYear)?.total || 0;

    const monthlyExpense = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses
    `).get()?.total || 0;

    const netProfit = Math.max(0, monthlyIncome - monthlyExpense);

    res.json({
      success: true,
      data: {
        omsetMonth: req.admin?.role === 'cashier' ? null : Number(monthlyIncome),
        netProfit: req.admin?.role === 'cashier' ? null : Number(netProfit),
        activeCustomers: Number(activeCust),
        totalCustomers: Number(totalCust),
        mikrotikTraffic: '-',
        uptime: '-'
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/app/agent-summary', requireAgentApiAuth, (req, res) => {
  const agent = req.agent;
  res.json({
    success: true,
    data: {
      balance: Number(agent?.balance || 0),
      vouchers: (db.prepare(`SELECT id, profile_name AS profile, profile_name AS name, price, validity FROM voucher_packages WHERE is_active = 1 ORDER BY price ASC`).all() || []).map((v) => ({ ...v, validity_label: formatVoucherValidity(v.validity), duration_mismatch: voucherNameDurationMismatch(v.profile_name, v.validity) }))
    }
  });
});

router.get('/app/tech-summary', requireTechApiAuth, requireTechCheckedIn, (req, res) => {
  try {
    const pendingTickets = db.prepare(`SELECT count(*) as count FROM tickets WHERE status != 'closed'`).get()?.count || 0;
    res.json({
      success: true,
      data: {
        todayTasksCount: pendingTickets
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// ─── 0.3 IN-APP AUTO UPDATE ENDPOINT ──────────────────────────────────────────
router.get('/app/version', (req, res) => {
  // Satu sumber: public/app-version.json (ikut update server).
  // Settings lama hanya dipakai bila versionCode-nya lebih tinggi,
  // agar endpoint tidak lagi menawarkan versi kuno (dulu default 7).
  let fileData = null;
  try {
    const fs = require('fs'); const path = require('path');
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'app-version.json'), 'utf8'));
    fileData = parsed && parsed.data ? parsed.data : parsed;
  } catch (_) {}
  const settings = getSettingsWithCache();
  const sCode = Number(settings.app_version_code) || 0;
  const fCode = Number(fileData && fileData.versionCode) || 0;
  if (fileData && fCode >= sCode) {
    return res.json({ success: true, data: {
      versionCode: fCode,
      versionName: fileData.versionName || '1.0.0',
      downloadUrl: fileData.downloadUrl || '/downloads/gobesnet-billing.apk',
      apkFileName: fileData.apkFileName || 'gobesnet-billing.apk',
      sha256: fileData.sha256 || null,
      releaseNotes: fileData.releaseNotes || 'Pembaruan versi terbaru.',
      forceUpdate: Boolean(fileData.forceUpdate)
    }});
  }
  res.json({
    success: true,
    data: {
      versionCode: sCode || fCode || 1,
      versionName: settings.app_version_name || (fileData && fileData.versionName) || '1.0.0',
      downloadUrl: '/downloads/gobesnet-billing.apk',
      apkFileName: 'gobesnet-billing.apk',
      releaseNotes: settings.app_release_notes || 'Pembaruan versi terbaru.',
      forceUpdate: Boolean(settings.app_force_update)
    }
  });
});

// ─── 0.2 FULL FUNCTIONAL ENDPOINTS FOR ALL ROLES ────────────────────────────
// Admin: Dashboard Statistik Lengkap
router.get('/app/admin/dashboard', requireAdminApiAuth, async (req, res) => {
  try {
    const snapshot = await adminDashboardSnapshot();
    const billing = snapshot.billing;
    const custStats = snapshot.custStats;
    const deferredCount = Number(custStats.deferred || 0);
    
    // Perangkat ONU dari sumber ACS yang sama dengan Dashboard/NOC/
    // Monitoring. Dulu total dari tabel lokal acs_devices dan online
    // dikarang sama dengan total (offline selalu 0).
    let acsStats = null;
    try {
      acsStats = await Promise.race([
        require('../services/nocService').getAcsStatsCached(),
        new Promise((resolve) => setTimeout(() => resolve(null), 2500))
      ]);
    } catch (_) { acsStats = null; }
    const onuTotal = acsStats && Number.isFinite(Number(acsStats.total)) ? Number(acsStats.total) : null;
    const onuOnline = acsStats && Number.isFinite(Number(acsStats.online)) ? Number(acsStats.online) : null;
    
    const finance = (req.admin?.role === 'admin' || req.admin?.role === 'root')
      ? snapshot.finance : null;

    res.json({
      success: true,
      data: {
        snapshot: snapshotMeta(snapshot),
        finance,
        billing: {
          // Legacy: thisMonth/todayRevenue = DITERIMA menurut paid_at.
          // Angka berlabel eksplisit ada di finance.periodBill
          // (tagihan periode ini lunas + voucher bulan ini) dan
          // finance.received (diterima bulan/hari ini). Jangan campur.
          thisMonth: finance ? finance.thisMonth : null,
          receivedMonth: finance ? finance.received.total.month.amount : null,
          receivedToday: finance ? finance.received.total.today.amount : null,
          periodBillTotal: finance ? finance.periodBill.total.amount : null,
          periodMonth: billing.periodMonth, periodYear: billing.periodYear,
          periodLabel: finance ? finance.periodBill.periodLabel : null,
          periodPaidAmount: finance ? Number(billing.periodPaid || 0) : null,
          periodPaidCount: Number(billing.periodPaidCount || 0),
          periodTotalCount: Number(billing.periodCount || 0),
          totalRevenue: finance ? Number(billing.totalRevenue || 0) : null,
          todayRevenue: finance ? finance.todayRevenue : null,
          // Belum bayar tertagih s.d. periode ini (due). Pelanggan
          // unik SESUAI kelompok ini, bukan semua periode.
          pendingAmount: finance ? Number(billing.duePendingAmount ?? billing.pendingAmount ?? 0) : null,
          unpaidCount: Number(billing.dueUnpaidCount ?? billing.unpaidCount ?? 0),
          unpaidCustomers: Number(billing.dueUnpaidCustomers || 0),
          periodUnpaidAmount: finance ? Number(billing.periodUnpaid || 0) : null,
          periodUnpaidCount: Number(billing.periodUnpaidCount || 0),
          periodUnpaidCustomers: Number(billing.periodUnpaidCustomers || 0),
          futurePendingAmount: finance ? Number(billing.futurePendingAmount || 0) : null,
          futureUnpaidCount: Number(billing.futureUnpaidCount || 0),
          futureUnpaidCustomers: Number(billing.futureUnpaidCustomers || 0),
          allPendingAmount: finance ? Number(billing.allPendingAmount ?? billing.pendingAmount ?? 0) : null,
          allUnpaidCount: Number(billing.allUnpaidCount ?? billing.unpaidCount ?? 0),
          allUnpaidCustomers: Number(billing.allUnpaidCustomers || 0)
        },
        custStats: {
          total: Number(custStats.total || 0),
          active: Number(custStats.active || 0),
          // suspended = suspended+isolated, sama Dashboard/NOC.
          suspended: Number(custStats.suspended || 0),
          suspendedOnly: Number(custStats.suspendedOnly || 0),
          isolated: Number(custStats.isolated || 0),
          deferred: Number(deferredCount || 0),
          ditangguhkan: Number(custStats.ditangguhkan || 0),
          inactive: Number(custStats.inactive || 0),
          other: Number(custStats.other || 0),
          available: custStats.available !== false
        },
        onuStats: {
          total: onuTotal,
          online: onuOnline,
          offline: (onuTotal !== null && onuOnline !== null)
            ? Math.max(0, onuTotal - onuOnline) : null,
          configured: acsStats ? Boolean(acsStats.configured) : null,
          available: acsStats ? Boolean(acsStats.available) : false,
          partial: acsStats ? Boolean(acsStats.partial) : null,
          pending: acsStats ? Boolean(acsStats.pending) : true,
          stale: acsStats ? Boolean(acsStats.stale) : null,
          ageMs: acsStats ? (acsStats.ageMs ?? null) : null,
          rxKnown: acsStats ? (acsStats.rxKnown ?? null) : null,
          rxUnknown: acsStats ? (acsStats.rxUnknown ?? null) : null,
          source: 'ACS'
        }
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// Admin: Dashboard lengkap (omzet, belum bayar, online/offline/isolir,
// traffic multi-MikroTik, tiket, absen teknisi, stok menipis, backup, WA)
router.get('/app/admin/dashboard/full', requireAdminApiAuth, async (req, res) => {
  try {
    const snapshot = await adminDashboardSnapshot();
    const billing = snapshot.billing;
    const isCashierDashboard = req.admin?.role === 'cashier';
    const dashboardFinance = (req.admin?.role === 'admin' || req.admin?.role === 'root')
      ? snapshot.finance : null;
    // techMonitoring gagal/unknown/0 mencurigakan -> fallback snapshot
    // NOC cache segar dengan label sumber+umur; belum terbaca = null,
    // bukan 0 palsu. Kegagalan monitoring tidak menggagalkan dashboard.
    let monitoringRaw = null;
    try {
      monitoringRaw = await techMonitoring.getSnapshot({ force: req.query.force === '1' });
    } catch (e) {
      logger.warn('[AdminDashboardFull] techMonitoring gagal: ' + e.message);
      monitoringRaw = {
        serverTime: Date.now(), routersConfigured: 0, anyRouterUp: false,
        counts: {
          total: null, online: null, offline: null, isolated: null, unknown: null,
          pppoeActive: null, voucherActive: null, voucherUsersOnline: null,
          available: false, partial: true, source: 'techMonitoring', ageMs: null
        },
        routers: [], apVoucher: null,
        trafficTotal: {
          wan: { rxBps: null, txBps: null, rateKnown: false, partial: true },
          combined: { rxBps: null, txBps: null, rateKnown: false, partial: true },
          pppoe: { rxBps: null, txBps: null, rateKnown: false, partial: true },
          voucher: { rxBps: null, txBps: null, rateKnown: false, partial: true },
          complete: false, partial: true
        },
        trafficHistory: [], olt: { available: false, reason: 'Monitoring belum terbaca.' },
        offlineLongest: []
      };
    }
    let nocSnapshot = null;
    try { nocSnapshot = require('../services/nocService').getCachedNocSnapshot(); } catch (_) {}
    const monitoring = techMonitoring.mergeNocCacheFallback(monitoringRaw, nocSnapshot);
    const tickets = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS progress_count,
        SUM(CASE WHEN status IN ('resolved','closed') AND date(COALESCE(completed_at, updated_at)) = date('now','localtime') THEN 1 ELSE 0 END) AS done_today,
        SUM(CASE WHEN is_emergency = 1 AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS emergency_count
      FROM tickets`).get() || {};
    const techAttendance = db.prepare(`
      SELECT tech.id, tech.name, tech.area,
             att.check_in_time, att.check_out_time, att.status AS attendance_status
      FROM technicians tech
      LEFT JOIN attendance att ON att.id = (
        SELECT a.id FROM attendance a
        WHERE a.employee_type = 'technician' AND a.employee_id = tech.id
          AND date(a.check_in_time) = date('now','localtime')
        ORDER BY a.id DESC LIMIT 1)
      WHERE tech.is_active = 1 ORDER BY tech.name ASC`).all() || [];
    const lowStock = db.prepare(`
      SELECT i.id, i.name, i.brand, i.model, i.unit, i.min_stock,
             COALESCE(SUM(CASE WHEN s.status = 'available' THEN s.quantity ELSE 0 END), 0) AS stock
      FROM inventory_items i
      LEFT JOIN inventory_stock s ON s.item_id = i.id
      GROUP BY i.id
      HAVING stock <= i.min_stock
      ORDER BY stock ASC, i.name ASC LIMIT 30`).all() || [];
    const lastBackup = adminNotify.latestBackup();
    const whatsapp = await adminNotify.getWhatsAppStatus();
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        serverTime: Date.now(),
        snapshot: snapshotMeta(snapshot),
        custStats: snapshot.custStats,
        finance: dashboardFinance ? {
          ...dashboardFinance,
          totalRevenue: Number(billing.totalRevenue || 0),
          // Belum bayar: unpaid* = tertagih s.d. periode ini (due),
          // pelanggan unik sesuai kelompok itu. Periode ini, periode
          // depan (belum tertagih) dan semua periode terpisah berlabel
          // di finance.unpaid.{period,due,future,all}.
          unpaidAmount: Number(dashboardFinance.unpaid.due.amount),
          unpaidCount: Number(dashboardFinance.unpaid.due.count),
          unpaidCustomers: Number(dashboardFinance.unpaid.due.customers),
          periodUnpaidAmount: Number(dashboardFinance.unpaid.period.amount),
          periodUnpaidCount: Number(dashboardFinance.unpaid.period.count),
          periodUnpaidCustomers: Number(dashboardFinance.unpaid.period.customers),
          futureUnpaidAmount: Number(dashboardFinance.unpaid.future.amount),
          futureUnpaidCount: Number(dashboardFinance.unpaid.future.count),
          futureUnpaidCustomers: Number(dashboardFinance.unpaid.future.customers),
          allUnpaidAmount: Number(dashboardFinance.unpaid.all.amount),
          allUnpaidCount: Number(dashboardFinance.unpaid.all.count),
          allUnpaidCustomers: Number(dashboardFinance.unpaid.all.customers)
        } : null,
        monitoringMeta: isCashierDashboard ? null : (monitoring.monitoringMeta || null),
        counts: isCashierDashboard ? null : monitoring.counts,
        apVoucher: isCashierDashboard ? null : (monitoring.apVoucher || null),
        routers: isCashierDashboard ? [] : monitoring.routers,
        trafficTotal: isCashierDashboard ? null : monitoring.trafficTotal,
        trafficHistory: isCashierDashboard ? [] : monitoring.trafficHistory,
        olt: isCashierDashboard ? null : monitoring.olt,
        offlineLongest: isCashierDashboard ? [] : monitoring.offlineLongest,
        tickets: {
          open: Number(tickets.open_count || 0),
          inProgress: Number(tickets.progress_count || 0),
          doneToday: Number(tickets.done_today || 0),
          emergency: Number(tickets.emergency_count || 0)
        },
        techAttendance: isCashierDashboard ? [] : techAttendance.map(t => {
          const status = t.attendance_status || 'belum_absen';
          return {
            id: t.id,
            name: String(t.name || 'Teknisi').trim().replace(/^["'“”]+|["'“”]+$/g, '').trim() || 'Teknisi',
            position: 'Teknisi',
            area: String(t.area || '').trim() || null,
            status,
            statusLabel: status === 'checked_in' ? 'Sudah masuk'
              : status === 'checked_out' ? 'Sudah pulang' : 'Belum absen',
            checkInTime: t.check_in_time || null,
            checkOutTime: t.check_out_time || null
          };
        }),
        techAttendanceSummary: isCashierDashboard ? null : {
          total: techAttendance.length,
          checkedIn: techAttendance.filter(t => t.attendance_status === 'checked_in').length,
          checkedOut: techAttendance.filter(t => t.attendance_status === 'checked_out').length,
          notYet: techAttendance.filter(t => !t.attendance_status).length
        },
        lowStock: isCashierDashboard ? [] : lowStock,
        backup: isCashierDashboard ? null : (() => {
          let auto = null;
          try { auto = require('../services/backupService').getAutoBackupStatus(); } catch (_) {}
          const ageHours = lastBackup ? Math.round((Date.now() - lastBackup.mtimeMs) / 360000) / 10 : null;
          const stale = !lastBackup || ageHours > 36;
          return {
            available: Boolean(lastBackup),
            fileName: lastBackup ? lastBackup.fileName : null,
            sizeBytes: lastBackup ? lastBackup.sizeBytes : null,
            modifiedTs: lastBackup ? lastBackup.mtimeMs : null,
            ageHours,
            autoEnabled: auto ? auto.enabled : null,
            scheduled: auto ? auto.scheduled : null,
            schedule: auto ? auto.schedule : null,
            scheduleLabel: auto ? auto.scheduleLabel : null,
            timezone: auto ? auto.timezone : null,
            nextRunAt: auto ? auto.nextRunAt : null,
            telegramState: auto ? auto.telegramState : null,
            healthStatus: auto ? auto.healthStatus : (stale ? 'critical' : 'ok'),
            status: auto && !auto.enabled && stale ? 'nonaktif_basi'
              : stale ? 'perlu_backup'
              : auto && !auto.enabled ? 'nonaktif'
              : auto && !auto.scheduled ? 'belum_terjadwal' : 'aman',
            statusLabel: auto ? auto.healthLabel
              : stale ? 'Sudah lama, perlu backup baru' : 'Masih aman',
            reason: lastBackup ? null : 'Belum ada backup ditemukan.'
          };
        })(),
        whatsapp: isCashierDashboard ? null : whatsapp,
        latestNotificationId: adminNotify.latestNotificationId()
      }
    });
  } catch (e) {
    logger.error('[AdminDashboardFull] ' + e.message);
    res.status(500).json({ success: false, message: e.message });
  }
});
router.get('/app/admin/notifications', requireStaffNotifyAuth, (req, res) => {
  try {
    const afterId = Number(req.query.afterId) || 0;
    const { role, actorId } = notifyActor(req);
    const page = adminNotify.listNotificationsPage(
      afterId, Number(req.query.limit) || 100, role, actorId);
    res.json({
      success: true,
      data: page.data,
      cursor: page.cursor,
      badge: page.badge,
      lastReadId: adminNotify.lastReadId(role, actorId),
      latestNotificationId: page.latestNotificationId
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/app/admin/notifications/history', requireStaffNotifyAuth, (req, res) => {
  try {
    const { role, actorId } = notifyActor(req);
    res.json({
      success: true,
      data: adminNotify.listNotificationHistory(Number(req.query.limit) || 100, role, actorId),
      badge: adminNotify.badgeCount(role, actorId),
      lastReadId: adminNotify.lastReadId(role, actorId),
      latestNotificationId: adminNotify.latestNotificationId()
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/notifications/read', requireStaffNotifyAuth, express.json(), (req, res) => {
  try {
    const { role, actorId } = notifyActor(req);
    const result = adminNotify.markNotificationsRead(
      role, actorId, Number(req.body?.upToId) || 0);
    res.json({ success: true, ...result });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Admin: List Paket Internet (untuk pilihan tambah/edit pelanggan)
router.get('/app/admin/packages', requireAdminApiAuth, (req, res) => {
  try {
    const pkgs = customerSvc.getAllPackages() || [];
    res.json({ success: true, data: pkgs });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Admin: List Pelanggan & Status Billing
router.get('/app/admin/customers', requireAdminApiAuth, (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    // Pagination aman: default 150 sama seperti sebelumnya, batas
    // 1..500; offset tidak negatif. APK lama tanpa parameter tetap
    // menerima data array yang sama.
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 150));
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    let q = `
      SELECT c.id, c.name, c.phone, c.address, c.status, c.pppoe_username, c.isolate_day, c.package_id, c.area,
             COALESCE(c.balance, 0) as balance,
             p.name as package_name, p.price as package_price,
             (SELECT count(*) FROM invoices WHERE customer_id = c.id AND (status = 'unpaid' OR status IS NULL)) as unpaid_count,
             (SELECT id FROM invoices WHERE customer_id = c.id AND (status = 'unpaid' OR status IS NULL) ORDER BY id DESC LIMIT 1) as latest_unpaid_invoice_id,
             (SELECT amount FROM invoices WHERE customer_id = c.id AND (status = 'unpaid' OR status IS NULL) ORDER BY id DESC LIMIT 1) as latest_unpaid_amount,
             (SELECT period_month || '/' || period_year FROM invoices WHERE customer_id = c.id AND (status = 'unpaid' OR status IS NULL) ORDER BY id DESC LIMIT 1) as latest_unpaid_period
      FROM customers c
      LEFT JOIN packages p ON p.id = c.package_id
    `;
    const params = [];
    if (search) {
      q += ` WHERE c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ? OR c.address LIKE ?`;
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }
    const total = db.prepare(
      `SELECT COUNT(*) AS c FROM customers c${search ? ' WHERE c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ? OR c.address LIKE ?' : ''}`
    ).get(...params)?.c || 0;
    q += ` ORDER BY c.id DESC LIMIT ? OFFSET ?`;
    const list = db.prepare(q).all(...params, limit, offset) || [];
    res.json({
      success: true, data: list,
      pagination: { limit, offset, total: Number(total), returned: list.length,
        hasMore: offset + list.length < Number(total),
        nextOffset: offset + list.length < Number(total) ? offset + list.length : null }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Admin: Tambah Pelanggan Baru (Native)
router.post('/app/admin/customers/create', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const { name, phone, address, package_id, pppoe_username, pppoe_password, isolate_day } = req.body || {};
    if (!name || !phone) return res.status(400).json({ success: false, message: 'Nama dan nomor WhatsApp wajib diisi' });

    const custData = {
      name: String(name).trim(),
      phone: String(phone).trim(),
      address: String(address || '').trim(),
      package_id: Number(package_id || 1),
      pppoe_username: String(pppoe_username || phone).trim(),
      pppoe_password: String(pppoe_password || '123456').trim(),
      connection_type: 'pppoe',
      isolate_day: Number(isolate_day) >= 1 && Number(isolate_day) <= 31 ? Number(isolate_day) : 2,
      status: 'active'
    };

    const newId = customerSvc.createCustomer(custData);

    // Kirim notifikasi WA selamat datang jika aktif
    try {
      if (custData.phone) {
        const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
        if (whatsappStatus && whatsappStatus.connection === 'open') {
          const pkg = customerSvc.getPackageById(custData.package_id);
          const msg = `🎉 *SELAMAT BERGABUNG!*\n\n` +
                      `Halo Bp/Ibu *${custData.name}*,\n` +
                      `Layanan internet Anda telah terdaftar dan aktif.\n\n` +
                      `📦 *Paket:* ${pkg?.name || 'Internet'}\n` +
                      `👤 *User PPPoE:* ${custData.pppoe_username}\n` +
                      `🔑 *Password:* ${custData.pppoe_password}\n` +
                      `📅 *Tgl Jatuh Tempo:* Setiap tgl ${custData.isolate_day}\n\n` +
                      `Terima kasih telah mempercayakan koneksi internet Anda kepada kami.`;
          await sendWA(custData.phone, msg, { category: 'manual' });
        }
      }
    } catch (_) {}

    res.json({ success: true, message: `Pelanggan "${custData.name}" berhasil didaftarkan!`, customerId: newId });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal menambah pelanggan: ' + e.message });
  }
});

// Admin: Update Data Pelanggan (Native)
router.post('/app/admin/customers/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const { id, name, phone, address, package_id, pppoe_username, pppoe_password, isolate_day } = req.body || {};
    const cId = Number(id);
    if (!cId) return res.status(400).json({ success: false, message: 'ID Pelanggan tidak valid' });

    const existing = customerSvc.getCustomerById(cId);
    if (!existing) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const updated = {
      ...existing,
      name: String(name || existing.name).trim(),
      phone: String(phone || existing.phone).trim(),
      address: String(address !== undefined ? address : existing.address).trim(),
      package_id: Number(package_id || existing.package_id),
      pppoe_username: String(pppoe_username || existing.pppoe_username || phone).trim(),
      pppoe_password: String(pppoe_password || existing.pppoe_password || '123456').trim(),
      isolate_day: Number(isolate_day) >= 1 && Number(isolate_day) <= 31 ? Number(isolate_day) : (Number(existing.isolate_day) >= 1 && Number(existing.isolate_day) <= 31 ? Number(existing.isolate_day) : 2)
    };

    customerSvc.updateCustomer(cId, updated);
    res.json({ success: true, message: `Data pelanggan "${updated.name}" berhasil diperbarui!` });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui pelanggan: ' + e.message });
  }
});

// Admin: Hapus Pelanggan (Native)
router.post('/app/admin/customers/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const cId = Number(req.body.id || req.body.customerId);
    if (!cId) return res.status(400).json({ success: false, message: 'ID Pelanggan tidak valid' });

    customerSvc.deleteCustomer(cId);
    res.json({ success: true, message: 'Pelanggan berhasil dihapus.' });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal menghapus pelanggan: ' + e.message });
  }
});

// ─── ADMIN WHATSAPP TEMPLATES & DIRECT SENDER ─────────────────────────
function renderTemplateMessage(template, customer, invoice = null) {
  if (!template) return '';
  const settings = getSettingsWithCache();
  const comp = settings.company_header || 'GOBESNET';
  const base = settings.public_base_url || settings.app_url || `http://localhost:${settings.port || 3001}`;
  const link = `${base}/customer/login?u=${encodeURIComponent(customer.pppoe_username || customer.phone || '')}`;

  const pkgName = customer.package_name || customer.packageName || 'Paket Internet';
  const billAmount = invoice ? Number(invoice.amount || 0) : Number(customer.package_price || 0);
  const fmtMoney = new Intl.NumberFormat('id-ID').format(billAmount);
  const qrisAmount = invoice && Number(invoice.qris_amount_unique || 0) > 0
    ? Number(invoice.qris_amount_unique) : billAmount;
  const fmtQrisMoney = new Intl.NumberFormat('id-ID').format(qrisAmount);

  const now = new Date();
  const period = invoice ? `${invoice.period_month || (now.getMonth() + 1)}/${invoice.period_year || now.getFullYear()}` : `${now.getMonth() + 1}/${now.getFullYear()}`;
  const rincian = `Tagihan Bulan ${period}`;

  let txt = template
    .replace(/\{\{nama\}\}/gi, customer.name || 'Pelanggan')
    .replace(/\{\{paket\}\}/gi, pkgName)
    .replace(/\{\{tagihan\}\}/gi, fmtMoney)
    .replace(/\{\{nominal\}\}/gi, fmtMoney)
    // {{qris_nominal}}/{{qris_qr}} terisi juga di template isolir:
    // gambar QRIS dilampirkan jalur suspendCustomer yang sama
    // seperti broadcast; nominal/status tagihan tidak diubah.
    .replace(/\{\{qris_nominal\}\}/gi, fmtQrisMoney)
    .replace(/\{\{qris_kode\}\}/gi, String((invoice && invoice.qris_unique_code) || 0).padStart(3, '0'))
    .replace(/\{\{qris_qr\}\}/gi, 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.')
    .replace(/\{\{link_portal\}\}/gi, link)
    .replace(/\{\{link\}\}/gi, link)
    .replace(/\{\{total\}\}/gi, fmtMoney)
    .replace(/\{\{metode\}\}/gi, '-')
    .replace(/\{\{username\}\}/gi, customer.pppoe_username || '-')
    .replace(/\{\{no_invoice\}\}/gi, invoice ? String(invoice.id || '-') : '-')
    .replace(/\{\{waktu\}\}/gi, '-')
    .replace(/\{\{company_phone\}\}/gi, settings.company_phone || '-')
    .replace(/\{\{rincian\}\}/gi, rincian)
    .replace(/\{\{periode\}\}/gi, period)
    .replace(/\{\{tgl_isolir\}\}/gi, String(customer.isolate_day || 2))
    .replace(/\{\{company\}\}/gi, comp);

  // Resolve spintax {option1|option2|...}
  txt = txt.replace(/\{([^{}]+)\}/g, (_, choices) => {
    const arr = choices.split('|');
    return arr[0];
  });

  return txt.trim();
}

router.get('/app/admin/customer/:id/wa-templates', requireAdminApiAuth, (req, res) => {
  try {
    const cId = Number(req.params.id);
    const customer = customerSvc.getCustomerById(cId);
    if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const invoice = billingSvc.getLatestInvoiceForCustomer ? billingSvc.getLatestInvoiceForCustomer(cId) : null;

    const defaultAutoBilling = `Yth. Pelanggan {{nama}},\n\nIni adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n📦 *Paket:* {{paket}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}\n📅 *Periode:* {{rincian}}\n\nMohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\nTerima kasih atas kerja samanya.\nSalam,\nAdmin {{company}}`;
    const defaultIsolir = require('../services/whatsappService').DEFAULT_ISOLIR_TEMPLATE;
    const defaultSuccess = `✅ *PEMBAYARAN DITERIMA*\n\nTerima kasih, Bp/Ibu {{nama}}.\nPembayaran tagihan internet Paket *{{paket}}* sebesar *Rp {{tagihan}}* telah kami terima dan dinyatakan *LUNAS*.\n\nSalam,\nAdmin {{company}}`;

    const rawBilling = require('../services/whatsappService').normalizeReminderTemplate(
      (db.getAppSetting && db.getAppSetting('whatsapp_auto_billing_message')) || defaultAutoBilling);
    const rawIsolir = require('../services/whatsappService').normalizeIsolirTemplate(
      (db.getAppSetting && db.getAppSetting('whatsapp_isolir_message')) || defaultIsolir);
    const rawSuccess = require('../services/whatsappService').normalizePaymentSuccessTemplate(
      (db.getAppSetting && db.getAppSetting('whatsapp_payment_success_message')) || defaultSuccess);

    const renderedBilling = renderTemplateMessage(rawBilling, customer, invoice);
    const renderedIsolir = renderTemplateMessage(rawIsolir, customer, invoice);
    const renderedSuccess = renderTemplateMessage(rawSuccess, customer, invoice);

    res.json({
      success: true,
      data: {
        customer: {
          id: customer.id,
          name: customer.name,
          phone: customer.phone,
          status: customer.status,
          packageName: customer.package_name || 'Paket Internet'
        },
        templates: {
          billing: renderedBilling,
          isolir: renderedIsolir,
          success: renderedSuccess,
          custom: `Halo Bp/Ibu ${customer.name},\n\n`
        }
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memuat template: ' + e.message });
  }
});

router.post('/app/admin/whatsapp/send', requireAdminApiAuth, async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone || !message) return res.status(400).json({ success: false, message: 'Nomor WhatsApp dan pesan wajib diisi' });

    let p = String(phone).replace(/[^0-9]/g, '');
    if (p.startsWith('08')) p = '62' + p.substring(1);
    if (!p.startsWith('62')) p = '62' + p;

    const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (!whatsappStatus || whatsappStatus.connection !== 'open') {
      return res.status(400).json({ success: false, message: 'Bot WhatsApp di server belum terhubung / scan QR.' });
    }

    const sent = await sendWA(p, String(message).trim(), { category: 'manual' });
    if (sent) {
      res.json({ success: true, message: 'Pesan WhatsApp berhasil dikirim ke nomor pelanggan!' });
    } else {
      res.status(500).json({ success: false, message: 'Gagal mengirim pesan WhatsApp via server bot.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error kirim WhatsApp: ' + e.message });
  }
});

// Admin: Bayar Tagihan Pelanggan (Native)
router.post('/app/admin/pay-invoice', requireAdminApiAuth, async (req, res) => {
  try {
    const { invoiceId, note } = req.body || {};
    const invId = Number(invoiceId);
    if (!invId) return res.status(400).json({ success: false, message: 'ID Tagihan tidak valid' });

    const inv = billingSvc.getInvoiceById(invId);
    if (!inv) return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });

    const adminName = req.admin?.name || req.admin?.username || 'Admin';
    const collectorLabel = `${adminName} (APK Native)`;
    const notes = note ? `Via Admin APK (${adminName}) | ${note}` : `Via Admin APK Native (${adminName})`;
    
    const paidResult = billingSvc.markAsPaid(invId, collectorLabel, notes, {
      type: req.admin?.role || 'admin',
      id: req.admin?.id,
      name: adminName
    });
    if (!paidResult.changes) {
      // Sudah paid/lunas: idempoten, tanpa WA/unisolate ulang.
      const cust0 = customerSvc.getCustomerById(inv.customer_id);
      const pkg0 = cust0?.package_id ? customerSvc.getPackageById(cust0.package_id) : null;
      return res.json({
        success: true, alreadyPaid: true, duplicate: true, unisolated: false,
        message: `Tagihan #INV-${invId} sudah lunas sebelumnya, tidak diproses ulang.`,
        receipt: {
          invoiceNumber: `#INV-${invId}`,
          customerName: cust0?.name || 'Pelanggan',
          packageName: pkg0?.name || cust0?.package_name || 'Langganan Internet',
          period: `${inv.period_month}/${inv.period_year}`,
          amountFormatted: `Rp ${Number(inv.amount || 0).toLocaleString('id-ID')}`,
          amount: Number(inv.amount || 0),
          paymentDate: inv.paid_at || null,
          collectorName: inv.paid_by_name || collectorLabel
        }
      });
    }

    // Auto-unisolate jika pelanggan sebelumnya suspended dan tidak ada sisa tagihan
    const customer = customerSvc.getCustomerById(inv.customer_id);
    let unisolated = false;
    if (customer && (customer.status === 'suspended' || customer.status === 'isolated')) {
      const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid'").get(inv.customer_id)?.cnt || 0;
      if (unpaidCount === 0) {
        try {
          await customerSvc.activateCustomer(customer.id, 'active');
          unisolated = true;
        } catch (_) {}
      }
    }

    // Kirim notifikasi WA bukti bayar
    try {
      if (customer && customer.phone) {
        const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
        if (whatsappStatus && whatsappStatus.connection === 'open') {
          const settings = getSettingsWithCache();
          const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
          const portalUrl = appUrl ? `${appUrl}/customer` : '';
          const template = db.getAppSetting('whatsapp_payment_success_message', '');
          const whatsappService = require('../services/whatsappService');
          const pkg = customer?.package_id ? customerSvc.getPackageById(customer.package_id) : null;

          const msg = whatsappService.formatPaymentSuccessMessage({
            customerName: customer.name,
            invoiceId: inv.id,
            customerUsername: customer.pppoe_username || customer.id || '-',
            packageName: pkg?.name || customer.package_name || '-',
            periodMonth: inv.period_month,
            periodYear: inv.period_year,
            amount: inv.amount,
            paymentMethod: collectorLabel,
            paidAt: new Date(),
            companyName: settings.company_header || 'GOBESNET',
            companyPhone: settings.company_phone || '',
            portalUrl,
            customTemplate: template
          });

          await sendWA(customer.phone, msg, { category: 'payment' });
        }
      }
    } catch (_) {}

    const pkg = customer?.package_id ? customerSvc.getPackageById(customer.package_id) : null;
    const now = new Date();
    const dateStr = now.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }) + ' ' +
                    now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

    res.json({
      success: true,
      message: `Tagihan #INV-${invId} berhasil divalidasi LUNAS!${unisolated ? ' (Layanan pelanggan otomatis dibuka)' : ''}`,
      unisolated,
      receipt: {
        invoiceNumber: `#INV-${invId}`,
        customerName: customer?.name || 'Pelanggan',
        packageName: pkg?.name || customer?.package_name || 'Langganan Internet',
        period: `${inv.period_month}/${inv.period_year}`,
        amountFormatted: `Rp ${Number(inv.amount || 0).toLocaleString('id-ID')}`,
        amount: Number(inv.amount || 0),
        paymentDate: dateStr,
        collectorName: collectorLabel
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memproses pembayaran: ' + e.message });
  }
});

// Admin: Riwayat Pembayaran Tagihan Lunas (History)
router.get('/app/admin/paid-invoices', requireAdminApiAuth, (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    let q = `
      SELECT i.id, i.customer_id, i.amount, i.status, i.period_month, i.period_year,
             i.paid_at, i.paid_by_name, i.notes, i.payment_gateway,
             c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
             c.pppoe_username, p.name as package_name
      FROM invoices i
      JOIN customers c ON c.id = i.customer_id
      LEFT JOIN packages p ON p.id = c.package_id
      WHERE (LOWER(i.status) = 'paid' OR LOWER(i.status) = 'lunas')
    `;
    const params = [];
    if (search) {
      q += ` AND (c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ? OR i.id LIKE ?)`;
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }
    q += ` ORDER BY i.paid_at DESC, i.id DESC LIMIT 100`;
    const list = db.prepare(q).all(...params) || [];
    res.json({ success: true, data: list });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Admin: Isolir Pelanggan (Manual Isolir di MikroTik & DB)
router.post('/app/admin/isolate-customer', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const customerId = Number(req.body.customerId || req.body.id || 0);
    if (!customerId) return res.status(400).json({ success: false, message: 'ID Pelanggan tidak valid' });

    await customerSvc.suspendCustomer(customerId);
    const updated = customerSvc.getCustomerById(customerId);

    res.json({
      success: true,
      message: `Pelanggan "${updated?.name || customerId}" berhasil DI-ISOLIR di MikroTik dan Database.`,
      status: 'suspended'
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal mengisolir pelanggan: ' + e.message });
  }
});

// Admin: Buka Isolir Pelanggan & Ganti Status ke "DITANGGUHKAN"
router.post('/app/admin/unisolate-customer', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const customerId = Number(req.body.customerId || req.body.id || 0);
    if (!customerId) return res.status(400).json({ success: false, message: 'ID Pelanggan tidak valid' });

    // Aktifkan kembali profil normal di MikroTik dan set status ke 'ditangguhkan'
    // Status 'ditangguhkan' TIDAK akan terkena cron auto-isolir walau tagihan belum lunas
    await customerSvc.activateCustomer(customerId, 'ditangguhkan');
    const updated = customerSvc.getCustomerById(customerId);

    res.json({
      success: true,
      message: `Isolir dibuka! Pelanggan "${updated?.name || customerId}" kembali ONLINE dengan status DITANGGUHKAN (Bebas auto-isolir harian).`,
      status: 'ditangguhkan'
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal membuka isolir: ' + e.message });
  }
});

/// ─── 0.4 KOLEKTOR NATIVE APIS ───────────────────────────────────────────────
router.get('/app/collector/dashboard', requireCollectorApiAuth, (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const filterStatus = String(req.query.filter || 'all').trim(); // all, unpaid, today, isolir

    const now = new Date();
    const todayDay = now.getDate();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();

    const isFullAdmin = req.collector?.role === 'admin' || req.collector?.role === 'root';
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const collector = collectorId ? db.prepare('SELECT id, name, area, auto_approve FROM collectors WHERE id = ?').get(collectorId) : null;

    let collectorWhere = '1=1';
    let collectorParams = [];
    if (!isFullAdmin && !collector) return res.status(401).json({success:false,message:'Akun kolektor tidak valid'});
    if (!isFullAdmin && collector) {
      const colFilter = customerSvc.getCollectorCustomerWhere(collector, 'c');
      collectorWhere = colFilter.where;
      collectorParams = colFilter.params;
    }

    let q = `
      SELECT c.id, c.name, c.phone, c.address, c.status, c.area, c.isolate_day, c.pppoe_username,
             p.name as package_name, p.price as package_price,
             i.id as invoice_id, i.amount as invoice_amount, i.status as invoice_status,
             i.period_month, i.period_year
      FROM customers c
      LEFT JOIN packages p ON p.id = c.package_id
      LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
      WHERE ${collectorWhere}
    `;
    const params = [curMonth, curYear, ...collectorParams];

    if (filterStatus === 'unpaid') {
      q += ` AND (i.status = 'unpaid' OR i.status IS NULL)`;
    } else if (filterStatus === 'today') {
      q += ` AND c.isolate_day = ? AND (i.status = 'unpaid' OR i.status IS NULL)`;
      params.push(todayDay);
    } else if (filterStatus === 'isolir') {
      q += ` AND (c.status = 'suspended' OR c.status = 'isolated')`;
    }

    if (search) {
      q += ` AND (c.name LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR c.area LIKE ?)`;
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }

    q += ` ORDER BY (CASE WHEN c.status = 'suspended' THEN 0 WHEN i.status = 'unpaid' THEN 1 ELSE 2 END), c.name ASC LIMIT 150`;
    const list = db.prepare(q).all(...params) || [];

    const stats = db.prepare(`
      SELECT 
        SUM(CASE WHEN (i.status = 'unpaid' OR i.status IS NULL) THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN (i.status = 'unpaid' OR i.status IS NULL) THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as unpaid_total,
        SUM(CASE WHEN (i.status = 'unpaid' OR i.status IS NULL) AND c.isolate_day = ? THEN 1 ELSE 0 END) as today_count,
        SUM(CASE WHEN c.status = 'suspended' THEN 1 ELSE 0 END) as isolir_count
      FROM customers c
      LEFT JOIN packages p ON p.id = c.package_id
      LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
      WHERE ${collectorWhere}
    `).get(todayDay, curMonth, curYear, ...collectorParams) || {};

    res.json({
      success: true,
      data: {
        collectorArea: collector?.area || '',
        customers: list,
        summary: {
          unpaidCount: Number(stats.unpaid_count || 0),
          unpaidTotal: Number(stats.unpaid_total || 0),
          todayCount: Number(stats.today_count || 0),
          isolirCount: Number(stats.isolir_count || 0)
        }
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Kolektor: Bayar Tagihan Lapangan
router.post('/app/collector/pay-bill', requireCollectorApiAuth, async (req, res) => {
  try {
    const { invoiceId, customerId, note } = req.body || {};
    let invId = Number(invoiceId || 0);

    // Jika invoice belum ada, buatkan via billingService
    if (!invId && customerId) {
      const now = new Date();
      const curMonth = now.getMonth() + 1;
      const curYear = now.getFullYear();
      const generated = billingSvc.generateInvoiceForCustomer(Number(customerId), curMonth, curYear);
      invId = Number(generated?.invoiceId || 0);
    }

    if (!invId) return res.status(400).json({ success: false, message: 'ID Tagihan tidak valid' });

    const inv = billingSvc.getInvoiceById(invId);
    if (!inv) return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });

    const isFullAdmin = req.collector?.role === 'admin' || req.collector?.role === 'root';
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const collector = collectorId ? db.prepare('SELECT id, name, area, auto_approve FROM collectors WHERE id = ?').get(collectorId) : null;

    if (!isFullAdmin && collector) {
      const cust = db.prepare('SELECT id, name, area, collector_id FROM customers WHERE id = ?').get(inv.customer_id);
      if (!cust) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
      if (!customerSvc.canCollectorAccessCustomer(collector, cust)) {
        return res.status(403).json({ success: false, message: 'Akses ditolak: Pelanggan tidak berada di wilayah tugas Anda' });
      }
    }

    const collectorName = collector?.name || req.collector?.name || 'Kolektor Lapangan';
    const isAutoApprove = collector && collector.auto_approve === 1;

    const collectorLabel = `Kolektor ${collectorName} (APK Native)`;
    const notes = note ? `Via Kolektor ${collectorName} | ${note}` : `Via Kolektor APK Native (${collectorName})`;

    // Guard atomik paid/pending di dalam transaksi yang sama dengan
    // penulisan: klik dobel/race tidak membuat setoran dobel.
    let payGuardError = null;
    const claimCollectorPayment = db.transaction(() => {
      const fresh = billingSvc.getInvoiceById(invId);
      if (!fresh) { payGuardError = { status: 404, message: 'Tagihan tidak ditemukan' }; return false; }
      if (billingSvc.isPaidInvoiceStatus(fresh.status)) {
        payGuardError = { status: 400, message: 'Tagihan sudah lunas' }; return false;
      }
      const pendingReq = db.prepare(
        "SELECT id FROM collector_payment_requests WHERE invoice_id = ? AND status = 'pending'"
      ).get(invId);
      if (pendingReq) {
        payGuardError = { status: 400, message: 'Setoran tagihan ini masih menunggu persetujuan' };
        return false;
      }
      if (isAutoApprove) {
        const paidRes = billingSvc.markAsPaid(invId, collectorLabel, notes, {
          type: 'collector', id: collectorId, name: collectorName
        });
        if (!paidRes.changes) {
          payGuardError = { status: 400, message: 'Tagihan sudah lunas' }; return false;
        }
        db.prepare(`
          INSERT INTO collector_payment_requests (collector_id, invoice_id, customer_id, amount, note, status, decided_by_role, decided_by_name, decided_note, decided_at)
          VALUES (?, ?, ?, ?, ?, 'approved', 'system', 'Auto-Approve', 'Otomatis disetujui (kolektor setting aktif)', (NOW_LOCAL()))
        `).run(collectorId, invId, Number(fresh.customer_id || 0), Number(fresh.amount || 0), note || '');
      } else {
        db.prepare(`
          INSERT INTO collector_payment_requests (collector_id, invoice_id, customer_id, amount, note, status, created_at)
          VALUES (?, ?, ?, ?, ?, 'pending', (NOW_LOCAL()))
        `).run(collectorId, invId, Number(fresh.customer_id || 0), Number(fresh.amount || 0), note || '');
      }
      return true;
    });
    if (!claimCollectorPayment()) {
      return res.status(payGuardError.status).json({ success: false, message: payGuardError.message });
    }
    if (isAutoApprove) {

      // Auto-unisolate jika suspended dan tidak ada sisa tagihan lain
      const customer = customerSvc.getCustomerById(inv.customer_id);
      let unisolated = false;
      if (customer && (customer.status === 'suspended' || customer.status === 'isolated')) {
        const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid'").get(inv.customer_id)?.cnt || 0;
        if (unpaidCount === 0) {
          try {
            await customerSvc.activateCustomer(customer.id, 'active');
            unisolated = true;
          } catch (_) {}
        }
      }

      // Kirim notifikasi WA
      try {
        if (customer && customer.phone) {
          const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
          if (whatsappStatus && whatsappStatus.connection === 'open') {
            const settings = getSettingsWithCache();
            const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
            const portalUrl = appUrl ? `${appUrl}/customer` : '';
            const template = db.getAppSetting('whatsapp_payment_success_message', '');
            const whatsappService = require('../services/whatsappService');
            const pkg = customer?.package_id ? customerSvc.getPackageById(customer.package_id) : null;

            const msg = whatsappService.formatPaymentSuccessMessage({
              customerName: customer.name,
              invoiceId: inv.id,
              customerUsername: customer.pppoe_username || customer.id || '-',
              packageName: pkg?.name || customer.package_name || '-',
              periodMonth: inv.period_month,
              periodYear: inv.period_year,
              amount: inv.amount,
              paymentMethod: collectorLabel,
              paidAt: new Date(),
              companyName: settings.company_header || 'GOBESNET',
              companyPhone: settings.company_phone || '',
              portalUrl,
              customTemplate: template
            });

            await sendWA(customer.phone, msg, { category: 'payment' });
          }
        }
      } catch (_) {}

      res.json({
        success: true,
        message: `Tagihan #INV-${invId} berhasil dibayar LUNAS!${unisolated ? ' (Layanan pelanggan otomatis aktif)' : ''}`,
        receipt: {
          invoiceId: invId,
          customerName: customer?.name || 'Pelanggan',
          amountFormatted: `Rp ${Number(inv.amount || 0).toLocaleString('id-ID')}`,
          period: `${inv.period_month}/${inv.period_year}`,
          paidAt: new Date().toISOString()
        }
      });
    } else {
      res.json({
        success: true,
        message: `Setoran tagihan #INV-${invId} berhasil dicatat! Menunggu verifikasi/approval kasir atau admin.`,
        pendingApproval: true
      });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memproses pembayaran kolektor: ' + e.message });
  }
});

// Kolektor: Riwayat Setoran / Tagihan yang Diterima
router.get('/app/collector/history', requireCollectorApiAuth, (req, res) => {
  try {
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const requests = db.prepare(`
      SELECT r.id, r.collector_id, r.invoice_id, r.customer_id, r.amount, r.note, r.status,
             r.decided_by_role, r.decided_by_name, r.decided_note, r.decided_at, r.created_at,
             c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
             i.period_month, i.period_year, i.amount as invoice_amount
      FROM collector_payment_requests r
      LEFT JOIN customers c ON c.id = r.customer_id
      LEFT JOIN invoices i ON i.id = r.invoice_id
      WHERE (r.collector_id = ? OR ? = 0)
      ORDER BY r.id DESC LIMIT 100
    `).all(collectorId, collectorId) || [];

    // Summary counters
    let approvedTotal = 0;
    let pendingTotal = 0;
    let approvedCount = 0;
    let pendingCount = 0;

    for (const r of requests) {
      const amt = Number(r.amount || 0);
      if (r.status === 'approved') {
        approvedTotal += amt;
        approvedCount++;
      } else if (r.status === 'pending') {
        pendingTotal += amt;
        pendingCount++;
      }
    }

    res.json({
      success: true,
      data: {
        requests,
        summary: {
          approvedTotal,
          approvedCount,
          pendingTotal,
          pendingCount,
          totalTransactions: requests.length
        }
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Kolektor: Absensi Kerja
router.get('/app/collector/attendance/today', requireCollectorApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    const { getSetting } = require('../config/settingsManager');
    const companyName = getSetting('company_header', 'GOBESNET');
    const collectorId = req.collector?.role === 'collector'
      ? Number(req.collector?.collectorId || req.collector?.id || 0) : 0;
    const collectorName = req.collector?.name || 'Kolektor';
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    const history = attendanceSvc.getAttendanceHistory('collector', collectorId, 10);
    res.json({
      success: true,
      data: {
        today: today || null,
        history: history || [],
        collectorName: collectorName,
        companyName
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Absensi kolektor/kasir sama ketatnya dengan teknisi: GPS asli dari
// perangkat + foto terverifikasi wajib. Koordinat kantor TIDAK dipakai
// sebagai pengganti GPS yang hilang (itu memalsukan lokasi absensi),
// dan foto SVG/path bebas tidak disimpan ke public/uploads.
function staffAttendanceInput(body, prefix) {
  const gps = techLatLng(body?.lat, body?.lng, true);
  if (techGpsIntegrity._boolOrNull(body?.isMock ?? body?.is_mock) === true) {
    throw techErr(400, 'GPS palsu (mock location) terdeteksi. Matikan aplikasi GPS palsu, nyalakan GPS asli, lalu absen lagi.');
  }
  const photoBuffer = decodeBase64Image(body?.photo, 'Foto absensi');
  if (!photoBuffer) throw techErr(400, 'Foto absensi wajib dikirim.');
  const saved = saveVerifiedImage(photoBuffer, 'attendance', prefix, 1024);
  return { lat: String(gps.lat), lng: String(gps.lng), photoPath: saved.filePath };
}

router.post('/app/collector/attendance/checkin', requireCollectorApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    if (req.collector?.role !== 'collector') {
      return res.status(403).json({ success: false, message: 'Absensi kolektor hanya untuk akun kolektor.' });
    }
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const collectorName = req.collector?.name || 'Kolektor';
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (today && today.status !== 'checked_out') {
      return res.status(400).json({ success: false, message: 'Anda sudah melakukan check-in hari ini!' });
    }
    const { note } = req.body || {};
    const { lat, lng, photoPath } = staffAttendanceInput(req.body || {}, `attendance-collector-${collectorId}`);

    const result = attendanceSvc.checkIn({
      employee_type: 'collector',
      employee_id: collectorId,
      employee_name: collectorName,
      lat, lng,
      note: String(note || 'Check-in Kolektor APK Native'),
      photo: photoPath
    });

    res.json({ success: true, message: '✅ Check-in berhasil dicatat!', id: result.lastInsertRowid });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-in: ' + e.message });
  }
});

router.post('/app/collector/attendance/checkout', requireCollectorApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    if (req.collector?.role !== 'collector') {
      return res.status(403).json({ success: false, message: 'Absensi kolektor hanya untuk akun kolektor.' });
    }
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (!today) {
      return res.status(400).json({ success: false, message: 'Anda belum melakukan check-in hari ini!' });
    }
    if (today.status === 'checked_out') {
      return res.status(400).json({ success: false, message: 'Anda sudah check-out hari ini!' });
    }

    const { note } = req.body || {};
    const { lat, lng, photoPath } = staffAttendanceInput(req.body || {}, `attendance-collector-${collectorId}`);

    attendanceSvc.checkOut(today.id, {
      lat, lng,
      note: String(note || 'Check-out Kolektor APK Native'),
      photo: photoPath
    });

    res.json({ success: true, message: '🏁 Check-out berhasil dicatat. Selamat beristirahat!' });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-out: ' + e.message });
  }
});

// ─── KASIR NATIVE: ABSENSI ──────────────────────────────────────────────────
router.get('/app/cashier/attendance/today', requireAdminApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    const cashiersList = db.prepare('SELECT id, name, username FROM cashiers WHERE is_active = 1 ORDER BY name ASC').all() || [];
    
    let cashierId = req.admin?.role === 'cashier' ? Number(req.admin.cashierId || req.admin.id) : (parseInt(req.query.cashier_id) || (cashiersList.length > 0 ? cashiersList[0].id : 1));
    let cashierName = 'Kasir Utama';
    
    const found = cashiersList.find(c => c.id === cashierId);
    if (found) {
      cashierName = found.name;
    }

    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    const history = attendanceSvc.getAttendanceHistory('cashier', cashierId, 10);

    const { getSetting } = require('../config/settingsManager');
    const companyName = getSetting('company_header', 'GOBESNET');

    res.json({
      success: true,
      data: {
        today: today || null,
        history: history || [],
        cashierId,
        cashierName,
        cashiers: cashiersList,
        companyName
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/cashier/attendance/checkin', requireAdminApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    let { cashier_id, lat, lng, note, photo } = req.body || {};
    let cashierId = req.admin?.role === 'cashier' ? Number(req.admin.cashierId || req.admin.id) : (parseInt(cashier_id) || (req.admin?.id || 1));
    let cashierName = req.admin?.name || 'Kasir';

    const cRow = db.prepare('SELECT name FROM cashiers WHERE id = ?').get(cashierId);
    if (cRow) {
      cashierName = cRow.name;
    }

    if (!cRow) {
      return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan.' });
    }
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (today && today.status !== 'checked_out') {
      return res.status(400).json({ success: false, message: 'Kasir ' + cashierName + ' sudah check-in hari ini!' });
    }
    const staffInput = staffAttendanceInput(req.body || {}, `attendance-cashier-${cashierId}`);
    lat = staffInput.lat; lng = staffInput.lng;
    const photoPath = staffInput.photoPath;

    const result = attendanceSvc.checkIn({
      employee_type: 'cashier',
      employee_id: cashierId,
      employee_name: cashierName,
      lat: String(lat), lng: String(lng),
      note: String(note || 'Check-in Kasir APK Native'),
      photo: photoPath
    });

    res.json({ success: true, message: '✅ Check-in kasir (' + cashierName + ') berhasil dicatat!', id: result.lastInsertRowid });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-in kasir: ' + e.message });
  }
});

router.post('/app/cashier/attendance/checkout', requireAdminApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    let { cashier_id, lat, lng, note, photo } = req.body || {};
    let cashierId = req.admin?.role === 'cashier' ? Number(req.admin.cashierId || req.admin.id) : (parseInt(cashier_id) || (req.admin?.id || 1));
    if (!db.prepare('SELECT id FROM cashiers WHERE id = ?').get(cashierId)) {
      return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan.' });
    }

    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (!today) {
      return res.status(400).json({ success: false, message: 'Kasir belum melakukan check-in hari ini!' });
    }
    if (today.status === 'checked_out') {
      return res.status(400).json({ success: false, message: 'Kasir sudah check-out hari ini!' });
    }

    const staffInput = staffAttendanceInput(req.body || {}, `attendance-cashier-${cashierId}`);
    lat = staffInput.lat; lng = staffInput.lng;
    const photoPath = staffInput.photoPath;

    attendanceSvc.checkOut(today.id, {
      lat: String(lat), lng: String(lng),
      note: String(note || 'Check-out Kasir APK Native'),
      photo: photoPath
    });

    res.json({ success: true, message: '🏁 Check-out kasir berhasil dicatat. Selesai bertugas!' });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-out: ' + e.message });
  }
});

// Kolektor: Peta Lokasi & Koordinat Pelanggan Tagihan
router.get('/app/collector/customers/map', requireCollectorApiAuth, (req, res) => {
  try {
    const now = new Date();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();

    const isFullAdmin = req.collector?.role === 'admin' || req.collector?.role === 'root';
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const collector = collectorId ? db.prepare('SELECT id, name, area FROM collectors WHERE id = ?').get(collectorId) : null;

    let collectorWhere = '1=1';
    let collectorParams = [];
    if (!isFullAdmin && collector) {
      const colFilter = customerSvc.getCollectorCustomerWhere(collector, 'c');
      collectorWhere = colFilter.where;
      collectorParams = colFilter.params;
    }

    const customers = db.prepare(`
      SELECT c.id, c.name, c.phone, c.address, c.area, c.lat, c.lng, c.status, c.isolate_day,
             p.name as package_name, p.price as package_price,
             i.id as invoice_id, i.amount as invoice_amount, i.status as invoice_status
      FROM customers c
      LEFT JOIN packages p ON p.id = c.package_id
      LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
      WHERE (i.status = 'unpaid' OR i.status IS NULL OR c.status = 'suspended' OR c.status = 'isolated')
        AND ${collectorWhere}
      ORDER BY c.name ASC LIMIT 100
    `).all(curMonth, curYear, ...collectorParams) || [];

    res.json({
      success: true,
      data: customers
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/app/admin/cash-report', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const now = new Date();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();

    const income = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM invoices 
      WHERE (LOWER(status) = 'paid' OR LOWER(status) = 'lunas') AND period_month = ? AND period_year = ?
    `).get(curMonth, curYear)?.total || 0;

    const expense = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(String(curMonth).padStart(2, '0'), String(curYear))?.total || 0;

    const recentTrx = db.prepare(`
      SELECT id, amount, 'expense' AS type, description, created_at FROM expenses
      UNION ALL
      SELECT id, amount, 'income' AS type, description, created_at FROM cash_in
      ORDER BY created_at DESC, id DESC LIMIT 20
    `).all() || [];

    res.json({
      success: true,
      data: {
        month: `${curMonth}/${curYear}`,
        income: Number(income),
        expense: Number(expense),
        balance: Number(income) - Number(expense),
        definition: 'Pendapatan tagihan lunas periode ini (bukan kas masuk riil Laporan Keuangan); pengeluaran bulan ini. Kas manual lain-lain ada di menu Kas Masuk Lain-lain.',
        recentTransactions: recentTrx
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: MONITORING SISTEM ──────────────────────────────────────────
router.get('/app/admin/monitoring', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const os = require('os');
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const uptime = os.uptime();

    // CPU usage (average across cores)
    let cpuPercent = 0;
    if (cpus.length > 0) {
      const total = cpus.reduce((acc, cpu) => {
        const t = Object.values(cpu.times).reduce((a, b) => a + b, 0);
        const idle = cpu.times.idle;
        return { total: acc.total + t, idle: acc.idle + idle };
      }, { total: 0, idle: 0 });
      cpuPercent = Math.round((1 - total.idle / total.total) * 100);
    }

    // Disk usage (try Windows and Linux)
    let diskTotal = 0, diskUsed = 0, diskFree = 0;
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') {
        const out = execSync('wmic logicaldisk get size,freespace,caption /format:csv', { encoding: 'utf8' });
        const lines = out.trim().split('\n').filter(l => l.includes(','));
        for (const line of lines) {
          const parts = line.trim().split(',');
          if (parts.length >= 4 && parts[2]) {
            diskFree += Number(parts[2]) || 0;
            diskTotal += Number(parts[3]) || 0;
          }
        }
        diskUsed = diskTotal - diskFree;
      } else {
        const out = execSync("df -B1 / | tail -1", { encoding: 'utf8' });
        const parts = out.trim().split(/\s+/);
        diskTotal = Number(parts[1]) || 0;
        diskUsed = Number(parts[2]) || 0;
        diskFree = Number(parts[3]) || 0;
      }
    } catch (_) {}

    // Service status checks
    let mikrotikStatus = 'unknown', whatsappStatus = 'unknown', dbStatus = 'ok';
    try {
      const routers = db.prepare('SELECT id, name, host FROM routers WHERE is_active = 1 LIMIT 1').all();
      mikrotikStatus = routers.length > 0 ? 'configured' : 'not_configured';
    } catch (_) { mikrotikStatus = 'error'; }
    try {
      const { whatsappStatus: waStatus } = await import('../services/whatsappBot.mjs');
      whatsappStatus = waStatus?.connection === 'open' ? 'connected' : 'disconnected';
    } catch (_) { whatsappStatus = 'not_available'; }

    res.json({
      success: true,
      data: {
        cpu: { percent: cpuPercent, cores: cpus.length, model: cpus[0]?.model || 'Unknown' },
        memory: { total: totalMem, used: usedMem, free: freeMem, percent: Math.round(usedMem / totalMem * 100) },
        disk: { total: diskTotal, used: diskUsed, free: diskFree, percent: diskTotal > 0 ? Math.round(diskUsed / diskTotal * 100) : 0 },
        uptime: uptime,
        platform: process.platform,
        nodeVersion: process.version,
        services: { mikrotik: mikrotikStatus, whatsapp: whatsappStatus, database: dbStatus }
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: LAPORAN KEUANGAN ──────────────────────────────────────────
router.get('/app/admin/reports', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const month = Math.min(12, Math.max(1,
      Number(req.query.month) || (new Date().getMonth() + 1)));
    const year = Number(req.query.year) || new Date().getFullYear();

    // Dua definisi terpisah berlabel, sama dengan dashboard:
    // income/received = diterima bulan terpilih menurut paid_at +
    // voucher; periodBill = tagihan periode bulan terpilih lunas +
    // voucher penjualan bulan itu. Topup seller tidak dihitung dobel.
    const finance = getMonthlyFinance(db, month, year);
    // Omzet voucher bulan berjalan satu sumber dengan Laporan web:
    // getVoucherSourceSummary + reconcile (penjualan tercatat +
    // aktivasi Mikhmon belum tercatat, anti dobel kode). Dulu APK
    // hanya memakai penjualan tercatat DB sehingga voucher Laporan
    // APK lebih kecil dari web/Dashboard. Bulan lampau berlabel
    // sebagian historis seperti web; sumber bulan ini belum
    // terbaca/timeout juga berlabel sebagian, bukan angka final.
    const nowForReport = new Date();
    const isCurrentMonth = year === nowForReport.getFullYear()
      && month === nowForReport.getMonth() + 1;
    const isPastMonth = year < nowForReport.getFullYear()
      || (year === nowForReport.getFullYear()
        && month < nowForReport.getMonth() + 1);
    let currentOmzet = null;
    let reportSnapshot = null;
    if (isCurrentMonth) {
      reportSnapshot = await adminDashboardSnapshot();
      currentOmzet = reportSnapshot.voucherSource
        ? reportSnapshot.voucherSource.omzet : null;
    }
    const reconciledVoucher = voucherReportFinance.reconcileVoucherReportMonth({
      recorded: voucherReportFinance.recordedVoucherMonth(db, year, month),
      currentOmzet, isCurrentMonth, isPastMonth
    });
    if (isCurrentMonth && !currentOmzet) {
      reconciledVoucher.partial = true;
      reconciledVoucher.partialLabel =
        dashboardSnapshotSvc.VOUCHER_PARTIAL_LABEL;
      reconciledVoucher.source =
        'Penjualan Seller/publik tercatat; aktivasi Mikhmon belum terbaca';
    }
    applyVoucherOmzetToMonthlyFinance(finance, reconciledVoucher);
    const income = finance.income;

    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const prevIncome = getMonthlyFinance(db, prevMonth, prevYear).income;

    const totalExpense = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses 
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(String(month).padStart(2, '0'), String(year))?.total || 0;

    const paidCount = db.prepare(`
      SELECT COUNT(*) as c FROM invoices 
      WHERE (LOWER(status) = 'paid' OR LOWER(status) = 'lunas') AND period_month = ? AND period_year = ?
    `).get(month, year)?.c || 0;

    const unpaidCount = db.prepare(`
      SELECT COUNT(*) as c FROM invoices 
      WHERE (LOWER(status) = 'unpaid' OR status IS NULL) AND period_month = ? AND period_year = ?
    `).get(month, year)?.c || 0;

    const recentPayments = db.prepare(`
      SELECT i.id, i.amount, i.paid_at, c.name as customer_name, p.name as package_name
      FROM invoices i JOIN customers c ON c.id = i.customer_id LEFT JOIN packages p ON p.id = c.package_id
      WHERE (LOWER(i.status) = 'paid' OR LOWER(i.status) = 'lunas') AND i.period_month = ? AND i.period_year = ?
      ORDER BY i.paid_at DESC LIMIT 30
    `).all(month, year) || [];

    res.json({
      success: true,
      data: { month, year, income: Number(income),
              pppoeIncome: finance.pppoeIncome, voucherIncome: finance.voucherIncome,
              pppoeCount: finance.pppoeCount, voucherCount: finance.voucherCount,
              received: finance.received, periodBill: finance.periodBill,
              voucherOmzet: finance.voucherOmzet,
              snapshot: snapshotMeta(reportSnapshot),
              partial: finance.partial, partialLabel: finance.partialLabel,
              unpaid: finance.unpaid,
              prevIncome: Number(prevIncome),
              // Bulan pembanding lampau hanya penjualan tercatat;
              // aktivasi Mikhmon historisnya belum terbaca.
              prevPartial: prevYear < nowForReport.getFullYear()
                || (prevYear === nowForReport.getFullYear()
                  && prevMonth < nowForReport.getMonth() + 1),
              prevPartialLabel: (prevYear < nowForReport.getFullYear()
                || (prevYear === nowForReport.getFullYear()
                  && prevMonth < nowForReport.getMonth() + 1))
                ? 'aktivasi Mikhmon bulan historis belum terbaca' : null,
              expense: Number(totalExpense),
              netProfit: Number(income) - Number(totalExpense),
              // paidCount/unpaidCount = tagihan PERIODE bulan terpilih.
              paidCount, unpaidCount,
              periodPaidCount: paidCount, periodUnpaidCount: unpaidCount,
              periodUnpaidCustomers: finance.unpaid.period.customers,
              recentPayments }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: PENGELUARAN ───────────────────────────────────────────────
router.get('/app/admin/expenses', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM expenses ORDER BY date DESC, id DESC LIMIT 100`).all() || [];
    const totalMonth = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses 
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(String(new Date().getMonth() + 1).padStart(2, '0'), String(new Date().getFullYear()))?.total || 0;
    const categories = db.prepare(`SELECT DISTINCT category FROM expenses ORDER BY category`).all().map(r => r.category) || [];
    res.json({ success: true, data: { expenses: rows, totalMonth: Number(totalMonth), categories } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/expenses/create', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const categories = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
    const v = validateFinanceEntry(
      { ...req.body, date: req.body?.date || getNowLocal().substring(0, 10) },
      { today: getNowLocal().substring(0, 10), categories, label: 'pengeluaran' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error, code: v.code || null });
    db.prepare(`INSERT INTO expenses (date, category, amount, description, vendor, payment_method, recorded_by_role, recorded_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(v.value.date, v.value.category, v.value.amount, v.value.description, v.value.vendor, v.value.payment_method,
        req.admin?.role || 'admin', req.admin?.name || req.admin?.username || 'Admin');
    res.json({ success: true, message: 'Pengeluaran berhasil dicatat' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: PEMASUKAN KAS ─────────────────────────────────────────────
router.get('/app/admin/cash-in', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT * FROM cash_in ORDER BY date DESC, id DESC LIMIT 100`).all() || [];
    const totalMonth = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM cash_in 
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(String(new Date().getMonth() + 1).padStart(2, '0'), String(new Date().getFullYear()))?.total || 0;
    res.json({ success: true, data: { cashIn: rows, totalMonth: Number(totalMonth) } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// CRUD admin APK sinkron web: edit/hapus pengeluaran & pemasukan,
// edit/hapus teknisi/kasir/kolektor/seller/area/paket.
router.post('/app/admin/expenses/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const categories = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
    const v = validateFinanceEntry(req.body, { today: getNowLocal().substring(0, 10), categories, label: 'pengeluaran' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error });
    const r = db.prepare('UPDATE expenses SET date=?, category=?, amount=?, description=?, vendor=?, payment_method=? WHERE id=?')
      .run(v.value.date, v.value.category, v.value.amount, v.value.description, v.value.vendor, v.value.payment_method, req.params.id);
    if (!r.changes) return res.status(404).json({ success: false, message: 'Pengeluaran tidak ditemukan' });
    res.json({ success: true, message: 'Pengeluaran diperbarui' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/expenses/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const r = db.prepare('DELETE FROM expenses WHERE id=?').run(req.params.id);
    if (!r.changes) return res.status(404).json({ success: false, message: 'Pengeluaran tidak ditemukan' });
    res.json({ success: true, message: 'Pengeluaran dihapus' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
const CASHIN_CATS = ['Modal Usaha', 'Penjualan Aset', 'Jasa Lainnya', 'Lain-lain'];
router.post('/app/admin/cash-in/create', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const v = validateFinanceEntry({ ...req.body, date: req.body?.date || getNowLocal().substring(0, 10) },
      { today: getNowLocal().substring(0, 10), categories: CASHIN_CATS, label: 'kas masuk' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error });
    db.prepare('INSERT INTO cash_in (date, category, amount, description, payment_method, receipt_number, recorded_by_name) VALUES (?,?,?,?,?,?,?)')
      .run(v.value.date, v.value.category, v.value.amount, v.value.description, v.value.payment_method, v.value.receipt_number,
        req.admin?.name || req.admin?.username || 'Admin');
    res.json({ success: true, message: 'Pemasukan kas dicatat' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/cash-in/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const v = validateFinanceEntry(req.body, { today: getNowLocal().substring(0, 10), categories: CASHIN_CATS, label: 'kas masuk' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error });
    const r = db.prepare('UPDATE cash_in SET date=?, category=?, amount=?, description=?, payment_method=? WHERE id=?')
      .run(v.value.date, v.value.category, v.value.amount, v.value.description, v.value.payment_method, req.params.id);
    if (!r.changes) return res.status(404).json({ success: false, message: 'Pemasukan tidak ditemukan' });
    res.json({ success: true, message: 'Pemasukan diperbarui' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/cash-in/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const r = db.prepare('DELETE FROM cash_in WHERE id=?').run(req.params.id);
    if (!r.changes) return res.status(404).json({ success: false, message: 'Pemasukan tidak ditemukan' });
    res.json({ success: true, message: 'Pemasukan dihapus' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
// Entitas admin: field whitelist, hapus orang = nonaktif (riwayat aman).
const ADMIN_ENTITIES = {
  technicians: { table: 'technicians', fields: ['name', 'username', 'phone', 'area'], soft: true, people: true, label: 'Teknisi' },
  cashiers: { table: 'cashiers', fields: ['name', 'username', 'phone'], soft: true, people: true, label: 'Kasir' },
  collectors: { table: 'collectors', fields: ['name', 'username', 'phone', 'area'], soft: true, people: true, label: 'Kolektor' },
  agents: { table: 'agents', fields: ['name', 'username', 'phone'], soft: true, people: true, label: 'Seller' },
  areas: { table: 'areas', fields: ['name', 'description'], soft: false, label: 'Area' },
  packages: { table: 'packages', fields: ['name', 'price', 'description'], soft: false, label: 'Paket' },
};
// Validasi entitas admin APK: angka salah ketik ditolak jelas, tidak
// diam-diam jadi 0; username/nama area dobel ditolak dengan pesan ramah;
// password kosong saat edit = tidak diganti; status aktif bisa diubah.
function adminEntityValues(kind, e, body, isCreate, selfId) {
  const cols = db.prepare(`PRAGMA table_info(${e.table})`).all().map(c => c.name);
  const values = {};
  const str = (k) => String(body?.[k] ?? '').trim();
  if (isCreate || body?.name !== undefined) {
    if (!str('name')) return { error: 'Nama wajib diisi' };
    values.name = str('name').slice(0, 150);
  }
  if (e.people) {
    if (isCreate || body?.username !== undefined) {
      const username = str('username');
      if (!/^[A-Za-z0-9._-]{3,40}$/.test(username))
        return { error: 'Username wajib 3-40 karakter huruf/angka/titik/strip, tanpa spasi' };
      const dup = db.prepare(`SELECT id FROM ${e.table} WHERE LOWER(username)=LOWER(?) AND id<>?`)
        .get(username, selfId || 0);
      if (dup) return { error: `Username "${username}" sudah dipakai ${e.label.toLowerCase()} lain` };
      values.username = username;
    }
    const password = String(body?.password ?? '');
    if (isCreate && password.length < 4)
      return { error: 'Password wajib diisi minimal 4 karakter' };
    if (password) {
      if (password.length < 4) return { error: 'Password baru minimal 4 karakter, atau kosongkan bila tidak diganti' };
      values.password = password;
    }
    if (body?.phone !== undefined) values.phone = str('phone').slice(0, 30);
    if (e.fields.includes('area') && body?.area !== undefined) values.area = str('area').slice(0, 100);
  }
  if (kind === 'areas') {
    if (body?.description !== undefined) values.description = str('description').slice(0, 300);
    if (values.name) {
      const dup = db.prepare('SELECT id FROM areas WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND id<>?')
        .get(values.name, selfId || 0);
      if (dup) return { error: `Area "${values.name}" sudah ada` };
    }
  }
  if (kind === 'packages') {
    if (isCreate || body?.price !== undefined) {
      const raw = body?.price;
      const price = typeof raw === 'number' ? raw
        : (/^\d+$/.test(String(raw ?? '').trim()) ? Number(String(raw).trim()) : NaN);
      if (!Number.isInteger(price) || price < 0)
        return { error: 'Harga paket tidak terbaca. Tulis angka penuh, contoh 150000.' };
      values.price = price;
    }
    if (body?.description !== undefined) values.description = str('description').slice(0, 300);
    // Kecepatan dari APK dalam Mbps desimal; kolom server kbps.
    for (const [field, col] of [['speed_down_mbps', 'speed_down'], ['speed_up_mbps', 'speed_up']]) {
      if (body?.[field] === undefined || !cols.includes(col)) continue;
      const mbps = Number(body[field]);
      if (!Number.isFinite(mbps) || mbps < 0 || mbps > 10000)
        return { error: 'Kecepatan tidak terbaca. Tulis Mbps, contoh 10 atau 10,5.' };
      values[col] = Math.round(mbps * 1000);
    }
  }
  if (body?.is_active !== undefined && cols.includes('is_active')) {
    values.is_active = (body.is_active === true || body.is_active === 1 ||
      body.is_active === '1' || body.is_active === 'true') ? 1 : 0;
  }
  for (const k of Object.keys(values)) if (!cols.includes(k)) delete values[k];
  return { values };
}
// Tambah area/paket/teknisi/kasir/seller/kolektor dari APK.
// Khusus admin utama (requireAdminOnlyApiAuth), sama edit/hapus.
router.post('/app/admin/entity/:kind/create', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const e = ADMIN_ENTITIES[req.params.kind];
    if (!e) return res.status(404).json({ success: false, message: 'Jenis data tidak dikenal' });
    const v = adminEntityValues(req.params.kind, e, req.body, true, 0);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const keys = Object.keys(v.values);
    const r = db.prepare(`INSERT INTO ${e.table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
      .run(...keys.map(k => v.values[k]));
    res.json({ success: true, message: `${e.label} berhasil ditambah`, data: { id: Number(r.lastInsertRowid) } });
  } catch (err) {
    const msg = /UNIQUE/i.test(err.message || '') ? 'Data sudah ada (nama/username dobel)' : err.message;
    res.status(400).json({ success: false, message: msg });
  }
});
router.post('/app/admin/entity/:kind/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const e = ADMIN_ENTITIES[req.params.kind];
    if (!e) return res.status(404).json({ success: false, message: 'Jenis data tidak dikenal' });
    const v = adminEntityValues(req.params.kind, e, req.body, false, Number(req.params.id) || 0);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const keys = Object.keys(v.values);
    if (!keys.length) return res.status(400).json({ success: false, message: 'Tidak ada field yang diubah' });
    const r = db.prepare(`UPDATE ${e.table} SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`)
      .run(...keys.map(k => v.values[k]), req.params.id);
    if (!r.changes) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
    res.json({ success: true, message: 'Data diperbarui' });
  } catch (err) {
    const msg = /UNIQUE/i.test(err.message || '') ? 'Data sudah ada (nama/username dobel)' : err.message;
    res.status(400).json({ success: false, message: msg });
  }
});
router.post('/app/admin/entity/:kind/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const e = ADMIN_ENTITIES[req.params.kind];
    if (!e) return res.status(404).json({ success: false, message: 'Jenis data tidak dikenal' });
    const r = e.soft
      ? db.prepare(`UPDATE ${e.table} SET is_active=0 WHERE id=?`).run(req.params.id)
      : db.prepare(`DELETE FROM ${e.table} WHERE id=?`).run(req.params.id);
    if (!r.changes) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
    res.json({ success: true, message: e.soft ? 'Data dinonaktifkan' : 'Data dihapus' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

function generateVoucherCode(len, charset) {
  // Panjang tepat seperti diminta pemanggil (prefix + inti =
  // codeLength); tidak ada lantai 3/6 yang membuat total meleset.
  const n = Math.max(0, Math.min(16, Math.floor(Number(len)) || 0));
  if (!n) return '';
  const cs = normalizeVoucherCharset(charset) || 'numbers';
  let chars = '0123456789';
  if (cs === 'letters') chars = 'abcdefghjkmnpqrstuvwxyz';
  else if (cs === 'mixed') chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  else if (cs === 'alphanumeric_lower') chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  else if (cs === 'alphanumeric_upper') chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < n; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  if (cs === 'numbers' && out[0] === '0') out = '1' + out.slice(1);
  return out;
}

// ─── ADMIN NATIVE: VOUCHER HOTSPOT ───────────────────────────────────────────
router.get('/app/admin/vouchers', requireAdminApiAuth, async (req, res) => {
  try {
    // Definisi batch tercatat sama persis Manajemen Voucher web:
    // terpakai/terjual = used_at terisi atau status used; sisa siap
    // (unsold) = batch ber-router, belum terpakai, status
    // created/ready/seen; belum terverifikasi = missing/failed/
    // pending. Status lama unused/new/active tidak dipakai lagi
    // karena tidak pernah dihasilkan alur generate sekarang.
    const batchRows = db.prepare(`
      SELECT b.id as batch_id, b.id, b.router_id, r.name AS router_name,
             b.profile_name, b.price, b.validity,
             b.qty_total as total_count, b.qty_total, b.qty_created, b.qty_failed,
             b.prefix, b.code_length, b.charset, b.mode, b.status, b.created_by,
             (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
                AND (v.used_at IS NOT NULL OR v.status = 'used')) as sold_count,
             (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
                AND b.router_id IS NOT NULL AND v.used_at IS NULL
                AND COALESCE(v.status, '') IN ('created','ready','seen')) as ready_count,
             (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
                AND COALESCE(v.status, '') IN ('missing','failed','pending')) as unverified_count,
             (SELECT v.comment FROM vouchers v WHERE v.batch_id = b.id
                AND COALESCE(v.comment, '') <> '' ORDER BY v.id ASC LIMIT 1) AS comment,
             b.created_at, b.updated_at
      FROM voucher_batches b
      LEFT JOIN routers r ON r.id = b.router_id
      ORDER BY b.id DESC LIMIT 50
    `).all() || [];
    const batches = batchRows.map(b => ({
      ...b,
      routerId: b.router_id, routerName: b.router_name || null,
      comment: b.comment || null,
      seller: sellerNameFromVoucherComment(b.comment, b.created_by),
      sellerName: sellerNameFromVoucherComment(b.comment, b.created_by),
      codeLength: b.code_length,
      used_count: b.sold_count,
      unsold_count: b.ready_count
    }));
    const recordedRow = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM vouchers) AS total_vouchers,
        (SELECT COUNT(*) FROM voucher_batches) AS total_batches,
        COALESCE(SUM(CASE WHEN v.used_at IS NOT NULL OR v.status = 'used'
          THEN 1 ELSE 0 END), 0) AS sold,
        COALESCE(SUM(CASE WHEN b.router_id IS NOT NULL
          AND v.used_at IS NULL
          AND COALESCE(v.status, '') IN ('created','ready','seen')
          THEN 1 ELSE 0 END), 0) AS unsold,
        COALESCE(SUM(CASE WHEN COALESCE(v.status, '')
          IN ('missing','failed','pending') THEN 1 ELSE 0 END), 0) AS unverified,
        COALESCE(SUM(CASE WHEN b.router_id IS NULL THEN 1 ELSE 0 END), 0) AS legacy
      FROM vouchers v
      JOIN voucher_batches b ON b.id = v.batch_id
    `).get() || {};
    const totalVouchers = Number(recordedRow.total_vouchers || 0);
    const sold = Number(recordedRow.sold || 0);
    const unsold = Number(recordedRow.unsold || 0);
    const unverified = Number(recordedRow.unverified || 0);
    // Stok MikroTik sumber bersama yang sama dengan web Paket/
    // Manajemen/NOC, terpisah dari batch tercatat database di atas:
    // voucher fisik hasil generate Mikhmon langsung tidak ada di DB
    // Billing, jadi totalVouchers/unsold DB tidak boleh dibaca
    // sebagai stok MikroTik. Belum terbaca = null + partialLabel.
    const snapshot = await adminDashboardSnapshot();
    const voucherSource = snapshot.voucherSource;
    const mikrotikStock = require('../services/voucherOmzetService')
      .shapeMikrotikStockForApi(voucherSource);
    const recordedStock = {
      label: 'Batch tercatat di Billing (database)',
      source: 'database Billing: voucher_batches + vouchers',
      total: totalVouchers,
      totalBatches: Number(recordedRow.total_batches || 0),
      sold, used: sold,
      unsold, ready: unsold,
      unverified,
      legacy: Number(recordedRow.legacy || 0)
    };
    res.json({ success: true, data: {
      batches, totalVouchers, unsold, sold, used: sold,
      ready: unsold, unverified,
      totalVouchersLabel: recordedStock.label,
      unsoldLabel: 'Sisa siap batch tercatat di Billing (database)',
      soldLabel: 'Terpakai batch tercatat di Billing (database)',
      recordedStock, dbStock: recordedStock,
      mikrotikStock,
      stock: mikrotikStock,
      snapshot: snapshotMeta(snapshot),
      voucherSource: {
        routers: voucherSource ? (voucherSource.routers || []) : [],
        fetchedAt: snapshot.voucher.fetchedAt,
        stale: snapshot.voucher.stale,
        cacheAgeMs: snapshot.voucher.cacheAgeMs,
        timedOut: snapshot.voucher.timedOut,
        stock: mikrotikStock,
        omzetPartial: snapshot.voucher.partial,
        omzetPartialLabel: snapshot.voucher.partialLabel
      },
      partial: mikrotikStock.partial,
      partialLabel: mikrotikStock.partialLabel
    } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/app/admin/vouchers/options', requireAdminApiAuth, async (req, res) => {
  try {
    // Tujuan bisa MikroTik Voucher mana pun; kosong = Voucher utama.
    // PPPoE/belum teridentifikasi hanya dengan konfirmasi jelas.
    const routerId = mikrotikService.lockedVoucherRouterId(
      req.query.routerId || null,
      { confirmPppoeRouter: String(req.query.confirmPppoeRouter || '') === '1' });
    const info = mikrotikService.voucherRouterInfo();
    const roleOf = (id) => info.voucherRouters.some(r => String(r.id) === String(id)) ? 'voucher'
      : info.pppoeRouters.some(r => String(r.id) === String(id)) ? 'pppoe' : 'unknown';
    const routers = (db.prepare(`SELECT id, name, host, port, is_active FROM routers ORDER BY id ASC`).all() || [])
      .map(r => ({ ...r, voucher_role: roleOf(r.id) }));

    let profiles = [];
    try {
      const mikrotikProfiles = await mikrotikService.getHotspotUserProfiles(routerId);
      profiles = (mikrotikProfiles || []).map(p => {
        const rawOnLogin = p.onLogin || p['on-login'] || '';
        const pkg = voucherPackageRow(routerId, String(p.name || '').trim());
        const meta = resolveVoucherProfileMetadata(p, pkg);
        const codeMeta = voucherCodeMetadata(pkg);
        return {
          name: p.name,
          sharedUsers: p['shared-users'] || p.sharedUsers || 1,
          rateLimit: p['rate-limit'] || p.rateLimit || '',
          price: meta?.price || 0,
          validity: meta?.validity || '',
          metadata_source: meta?.source || null,
          package_active: pkg ? Number(pkg.is_active || 0) : null,
          prefix: codeMeta.prefix,
          code_length: codeMeta.code_length,
          codeLength: codeMeta.codeLength,
          charset: codeMeta.charset,
          rawOnLogin
        };
      });
    } catch (mErr) {
      logger.warn('[Voucher Options] MikroTik profile fetch error: ' + mErr.message);
    }

    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const companyPhone = settings.company_phone || '';
    const hotspotDns = (await resolveHotspotHost({ settings, routerId, mikrotikService })).host;

    const roleName = (req.admin?.role === 'cashier' || req.admin?.username?.toLowerCase().includes('kasir')) 
      ? (req.admin?.username || 'kasir') 
      : 'admin';
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yy = String(now.getFullYear()).slice(-2);
    const defaultComment = `vc-${roleName}-${dd}.${mm}.${yy}`;

    res.json({
      success: true,
      data: {
        routers,
        routerId,
        defaultVoucherRouterId: info.voucherRouter ? info.voucherRouter.id : null,
        voucherRouters: info.voucherRouters,
        profiles,
        companyName,
        companyPhone,
        hotspotDns,
        defaultComment,
        voucherDefaults: { prefix: '', code_length: 8, codeLength: 8, charset: 'numbers' },
        charsetOptions: ['numbers', 'letters', 'mixed', 'alphanumeric_lower', 'alphanumeric_upper']
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/vouchers/create-single', requireAdminApiAuth, express.json(), async (req, res) => {
  try {
    const routerId = mikrotikService.lockedVoucherRouterId(
      req.body.routerId || null,
      { confirmPppoeRouter: req.body.confirmPppoeRouter === true
        || String(req.body.confirmPppoeRouter || '') === '1' });
    const profileName = String(req.body.profile || '').trim();
    let username = String(req.body.username || '').trim();
    let password = String(req.body.password || '').trim();
    let price = Number(req.body.price) || 0;
    let validity = String(req.body.validity || '').trim();
    const buyerPhone = String(req.body.buyerPhone || '').trim();

    const roleName = (req.admin?.role === 'cashier' || req.admin?.username?.toLowerCase().includes('kasir')) 
      ? (req.admin?.username || 'kasir') 
      : 'admin';
    let commentOwner = roleName;
    const sellerId = Number(req.body.sellerId) || 0;
    if (sellerId > 0) {
      const seller = db.prepare(
        'SELECT id, name, username FROM agents WHERE id = ? AND COALESCE(is_active, 1) = 1'
      ).get(sellerId);
      if (!seller) return res.status(400).json({ success: false, message: 'Seller fisik tidak ditemukan / nonaktif' });
      commentOwner = String(seller.name || seller.username || '').trim();
    }

    if (!profileName) return res.status(400).json({ success: false, message: 'Profile hotspot wajib diisi' });
    ({ price, validity } = fillVoucherMetadataFromPackage(routerId, profileName, price, validity));

    let codeOpts = { prefix: '', codeLength: username.length, charset: 'numbers' };
    if (!username) {
      codeOpts = resolveVoucherCodeOptions(
        req.body, voucherPackageRow(routerId, profileName));
      username = codeOpts.prefix
        + generateVoucherCode(codeOpts.codeLength - codeOpts.prefix.length, codeOpts.charset);
      if (!password) password = username;
    } else if (!password) {
      password = username;
    }

    const insertBatch = db.prepare(`
      INSERT INTO voucher_batches (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity, prefix, code_length, status, created_by, mode, charset, updated_at)
      VALUES (?, ?, 1, 1, 0, ?, ?, ?, ?, 'completed', ?, ?, ?, (NOW_LOCAL()))
    `);
    const batchRes = insertBatch.run(routerId, profileName, price, validity,
      codeOpts.prefix, codeOpts.codeLength, roleName,
      username === password ? 'voucher' : 'member', codeOpts.charset);
    const batchId = Number(batchRes.lastInsertRowid);
    const comment = buildMikhmonVoucherComment({
      batchId, owner: commentOwner, validity
    });

    const insertVoucher = db.prepare(`
      INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'unused', (NOW_LOCAL()))
    `);
    const vRes = insertVoucher.run(batchId, routerId, username, password, profileName, comment);
    const voucherId = Number(vRes.lastInsertRowid);

    const userData = {
      server: 'all',
      name: username,
      password: password,
      profile: profileName,
      comment: comment
    };
    if (validity) userData['limit-uptime'] = validity;

    try {
      await mikrotikService.addHotspotUser(userData, routerId);
    } catch (mErr) {
      db.prepare('UPDATE vouchers SET status = ? WHERE id = ?').run('failed', voucherId);
      db.prepare('UPDATE voucher_batches SET qty_created = 0, qty_failed = 1, status = ? WHERE id = ?').run('failed', batchId);
      return res.status(500).json({ success: false, message: 'Gagal simpan ke MikroTik: ' + mErr.message });
    }

    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const companyPhone = settings.company_phone || '';
    const hotspotDns = (await resolveHotspotHost({ settings, routerId, mikrotikService })).host;

    res.json({
      success: true,
      message: `Voucher "${username}" berhasil dibuat!`,
      data: {
        id: voucherId,
        batchId,
        code: username,
        password: password,
        profile: profileName,
        comment: comment,
        price,
        priceFormatted: `Rp ${price.toLocaleString('id-ID')}`,
        validity: validity || '-',
        buyerPhone,
        companyName,
        companyPhone,
        hotspotDns,
        loginUrl: loginUrl(hotspotDns, username, password),
        prefix: codeOpts.prefix, code_length: codeOpts.codeLength,
        codeLength: codeOpts.codeLength, charset: codeOpts.charset,
        routerId, seller: commentOwner, status: 'completed'
      }
    });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/vouchers/create-batch', requireAdminApiAuth, express.json(), async (req, res) => {
  try {
    const routerId = mikrotikService.lockedVoucherRouterId(
      req.body.routerId || null,
      { confirmPppoeRouter: req.body.confirmPppoeRouter === true
        || String(req.body.confirmPppoeRouter || '') === '1' });
    const profileName = String(req.body.profile || '').trim();
    const qty = Math.max(1, Math.min(2000, Number(req.body.qty) || 0));
    const mode = String(req.body.mode || 'voucher');
    let price = Number(req.body.price) || 0;
    let validity = String(req.body.validity || '').trim();

    const roleName = (req.admin?.role === 'cashier' || req.admin?.username?.toLowerCase().includes('kasir')) 
      ? (req.admin?.username || 'kasir') 
      : 'admin';
    // Batch fisik seller: comment ciri omzet format Mikhmon
    // vc-<batch>-MM.DD.YY-<seller> <durasi>, sama web.
    let commentOwner = roleName;
    const sellerId = Number(req.body.sellerId) || 0;
    if (sellerId > 0) {
      const seller = db.prepare(
        'SELECT id, name, username FROM agents WHERE id = ? AND COALESCE(is_active, 1) = 1'
      ).get(sellerId);
      if (!seller) return res.status(400).json({ success: false, message: 'Seller fisik tidak ditemukan / nonaktif' });
      commentOwner = String(seller.name || seller.username || '').trim();
    }

    if (!profileName) return res.status(400).json({ success: false, message: 'Profile hotspot wajib diisi' });
    ({ price, validity } = fillVoucherMetadataFromPackage(routerId, profileName, price, validity));
    if (!qty) return res.status(400).json({ success: false, message: 'Jumlah voucher wajib diisi' });
    if (!['voucher', 'member'].includes(mode)) {
      return res.status(400).json({ success: false, message: 'Mode voucher tidak valid' });
    }
    const { prefix, codeLength, charset } = resolveVoucherCodeOptions(
      req.body, voucherPackageRow(routerId, profileName));

    const insertBatch = db.prepare(`
      INSERT INTO voucher_batches (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity, prefix, code_length, status, created_by, mode, charset, updated_at)
      VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, 'creating', ?, ?, ?, (NOW_LOCAL()))
    `);
    const batchRes = insertBatch.run(routerId, profileName, qty, price, validity, prefix, codeLength, roleName, mode, charset);
    const batchId = Number(batchRes.lastInsertRowid);
    const batchComment = buildMikhmonVoucherComment({
      batchId, owner: commentOwner, validity
    });

    const insertVoucher = db.prepare(`
      INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', (NOW_LOCAL()))
    `);
    const existsInDb = db.prepare('SELECT 1 FROM vouchers WHERE router_id IS ? AND code = ? LIMIT 1');

    const codes = new Set();
    const makeCode = () => {
      const coreLen = codeLength - prefix.length; // total tepat codeLength
      const userCode = prefix + generateVoucherCode(coreLen, charset);
      const passCode = (mode === 'member') ? generateVoucherCode(coreLen, charset) : userCode;
      return { userCode, passCode };
    };

    const initialVouchers = [];
    while (initialVouchers.length < qty) {
      const gen = makeCode();
      if (codes.has(gen.userCode)) continue;
      if (existsInDb.get(routerId, gen.userCode)) continue;
      codes.add(gen.userCode);
      initialVouchers.push(gen);
    }

    const tx = db.transaction((items) => {
      for (const item of items) {
        insertVoucher.run(batchId, routerId, item.userCode, item.passCode, profileName, batchComment);
      }
    });
    tx(initialVouchers);

    setImmediate(async () => {
      const vouchersToPush = db.prepare('SELECT id, code, password, comment FROM vouchers WHERE batch_id = ?').all(batchId);
      let createdCount = 0;
      let failedCount = 0;

      for (const v of vouchersToPush) {
        try {
          const uData = {
            server: 'all',
            name: v.code,
            password: v.password,
            profile: profileName,
            comment: v.comment || batchComment
          };
          if (validity) uData['limit-uptime'] = validity;

          await mikrotikService.addHotspotUser(uData, routerId);
          db.prepare('UPDATE vouchers SET status = ? WHERE id = ?').run('unused', v.id);
          createdCount++;
        } catch (mErr) {
          logger.warn(`[Batch ${batchId}] Error adding voucher ••••${String(v.code || '').slice(-2)}: ${mErr.message}`); // kode voucher disamarkan di log
          db.prepare('UPDATE vouchers SET status = ? WHERE id = ?').run('failed', v.id);
          failedCount++;
        }
      }

      db.prepare(`
        UPDATE voucher_batches 
        SET qty_created = ?, qty_failed = ?, status = ?, updated_at = (NOW_LOCAL())
        WHERE id = ?
      `).run(createdCount, failedCount, failedCount === 0 ? 'completed' : 'partial', batchId);
    });

    res.json({
      success: true,
      message: `Batch ${qty} voucher berhasil dibuat dan sedang disinkronkan ke MikroTik.`,
      data: {
        batchId,
        qty,
        profile: profileName,
        price,
        validity,
        routerId,
        router_id: routerId,
        seller: commentOwner,
        sellerName: commentOwner,
        comment: batchComment,
        status: 'creating',
        prefix, code_length: codeLength, codeLength, charset, mode
      }
    });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.get('/app/admin/vouchers/batch/:id/vouchers', requireAdminApiAuth, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    const batchRow = db.prepare(`
      SELECT b.*, r.name AS router_name
      FROM voucher_batches b LEFT JOIN routers r ON r.id = b.router_id
      WHERE b.id = ?
    `).get(batchId);
    if (!batchRow) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });

    const voucherRows = db.prepare('SELECT id, code, password, profile_name, comment, status, used_at FROM vouchers WHERE batch_id = ? ORDER BY id ASC').all(batchId) || [];
    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const companyPhone = settings.company_phone || '';
    const hotspotDns = (await resolveHotspotHost({ settings, routerId: batchRow.router_id, mikrotikService })).host;
    const comment = (voucherRows.find(v => v.comment) || {}).comment || null;
    const batch = {
      ...batchRow,
      routerId: batchRow.router_id, routerName: batchRow.router_name || null,
      comment,
      seller: sellerNameFromVoucherComment(comment, batchRow.created_by),
      sellerName: sellerNameFromVoucherComment(comment, batchRow.created_by),
      codeLength: batchRow.code_length
    };
    const vouchers = voucherRows.map(v => ({
      ...v, loginUrl: loginUrl(hotspotDns, v.code, v.password)
    }));

    res.json({
      success: true,
      data: {
        batch,
        vouchers,
        companyName,
        companyPhone,
        hotspotDns
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Send Voucher directly via active WhatsApp Gateway (Baileys / Fonnte / Meta)
router.post('/app/admin/vouchers/send-wa', requireAdminApiAuth, async (req, res) => {
  try {
    let { phone, code, password, profile, validity, price } = req.body;
    if (!phone || !code) {
      return res.status(400).json({ success: false, message: 'Nomor WhatsApp dan Kode Voucher wajib diisi' });
    }

    let p = String(phone).replace(/[^0-9]/g, '');
    if (p.startsWith('08')) p = '62' + p.substring(1);
    if (!p.startsWith('62')) p = '62' + p;

    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const companyPhone = settings.company_phone || '';
    const hotspotDns = (await resolveHotspotHost({ settings, routerId: null, mikrotikService })).host;

    const pass = password || code;
    const isSame = code === pass;

    let msg = `🎫 *VOUCHER INTERNET HOTSPOT*\n`;
    msg += `--------------------------------\n`;
    msg += `🏢 *${companyName}*\n`;
    msg += `📦 *Paket:* ${profile || 'Hotspot'}\n`;
    if (validity && validity !== '-') msg += `⏱️ *Masa Aktif:* ${formatVoucherValidity(validity)}\n`;
    if (price) msg += `💰 *Tarif:* ${price}\n\n`;

    if (isSame) {
      msg += `👤 *Kode Login:* \`${code}\`\n\n`;
    } else {
      msg += `👤 *Username:* \`${code}\`\n`;
      msg += `🔑 *Password:* \`${pass}\`\n\n`;
    }

    if (hotspotDns) {
      msg += `🌐 *Login URL:* http://${hotspotDns}\n`;
    }
    if (companyPhone) {
      msg += `📞 *Bantuan / CS:* ${companyPhone}\n`;
    }
    msg += `--------------------------------\n`;
    msg += `Sambungkan perangkat ke WiFi, lalu masukkan kode login di atas. Terima kasih!`;

    const whatsappService = require('../services/whatsappService');
    await whatsappService.sendWhatsAppMessage(p, msg, { category: 'manual' });

    res.json({ success: true, message: `Voucher berhasil dikirim ke WhatsApp ${phone}` });
  } catch (err) {
    logger.error('[Voucher Send WA] Error: ' + err.message);
    res.status(500).json({ success: false, message: err.message || 'Gagal mengirim pesan WhatsApp' });
  }
});

router.get('/app/admin/vouchers/batch/:id/print', async (req, res) => {
  try {
    const queryToken = String(req.query.token || '');
    const token = extractHeaderToken(req) || cookieToken(req, 'gobes_app_print') || queryToken;
    const payload = verifyApiToken(token);
    if (payload && queryToken && !extractHeaderToken(req) && !cookieToken(req, 'gobes_app_print')) {
      const err = validateStaffPayload(payload);
      if (!err && ['admin', 'root', 'cashier'].includes(payload.role)) {
        res.setHeader('Set-Cookie', `gobes_app_print=${encodeURIComponent(queryToken)}; HttpOnly; Path=/api/customer/app/admin/vouchers/batch; Max-Age=3600; SameSite=Lax`);
        return res.redirect(`/api/customer/app/admin/vouchers/batch/${Number(req.params.id)}/print`);
      }
    }
    if (!payload || (payload.role !== 'admin' && payload.role !== 'root' && payload.role !== 'cashier') || validateStaffPayload(payload)) {
      return res.status(401).send(`
        <!DOCTYPE html><html><head><meta charset="utf-8"><title>Akses Ditolak</title>
        <style>body{background:#0f172a;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;}</style>
        </head><body><div><h2>🔒 Autentikasi Diperlukan</h2><p>Sesi login tidak valid. Buka kembali dari aplikasi.</p></div></body></html>
      `);
    }

    const batchId = Number(req.params.id);
    const batch = db.prepare(`
      SELECT b.*, r.name AS router_name
      FROM voucher_batches b LEFT JOIN routers r ON r.id = b.router_id
      WHERE b.id = ?
    `).get(batchId);
    if (!batch) return res.status(404).send('<h3>Batch voucher tidak ditemukan</h3>');

    // Sama persis cetak web MKS: urut kode, comment per voucher,
    // QR scan langsung login (qrPayload), logo GobesNet, A4 32/lembar
    // dari renderMikhmonPrint (4x8 kartu 49,25x35mm).
    const vouchers = db.prepare(`
      SELECT code, password, profile_name, comment, status, used_at
      FROM vouchers WHERE batch_id = ? ORDER BY code ASC
    `).all(batchId) || [];
    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const hotspot = await resolveHotspotHost({ settings, routerId: batch.router_id, mikrotikService });
    const qrByCode = {};
    for (const v of vouchers) {
      try {
        qrByCode[v.code] = await QRCode.toDataURL(
          qrPayload(hotspot.host, v.code, v.password), { width: 160, margin: 1 });
      } catch (_) {}
    }
    const batchComment = (vouchers.find(v => v.comment) || {}).comment || '';
    const renderedHtml = renderMikhmonPrint({
      vouchers,
      batch: { ...batch, comment: batchComment },
      logo: '/img/logo-voucher-gobesnet.svg?v=20261222b',
      qrByCode,
      hotspotHost: hotspot.host || ''
    });
    const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const hotspotQrNotice = hotspot.host ? ''
      : '<div class="print-bar" style="background:#7f1d1d">Alamat login hotspot belum ketemu (setting hotspot_dns kosong dan dns-name profil hotspot MikroTik tidak terbaca), QR sementara berisi kode saja dan belum bisa scan langsung login.</div>';
    const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Vouchers #${batch.id} - ${escapeHtml(companyName)}</title>
  <style>
    @media screen {
      body { padding: 16px; background: #0f172a; }
      .print-bar { max-width: 800px; margin: 0 auto 16px; background: #1e293b; padding: 12px 16px; border-radius: 12px; display: flex; justify-content: space-between; align-items: center; color: #fff; font-family: Arial, sans-serif; }
      .btn-print { background: #2563eb; color: #fff; border: none; padding: 8px 18px; font-weight: 700; font-size: 14px; border-radius: 8px; cursor: pointer; }
      .grid-wrapper { max-width: 800px; margin: 0 auto; background: #fff; padding: 16px; border-radius: 12px; overflow-x: auto; }
    }
    @media print {
      .print-bar { display: none !important; }
      body { background: #fff !important; padding: 0 !important; }
      .grid-wrapper { padding: 0 !important; }
    }
  </style>
</head>
<body>
  <div class="print-bar">
    <div>
      <strong>Batch #${batch.id} (${vouchers.length} Voucher)</strong><br>
      <small>${escapeHtml(batch.profile_name)} • Rp ${Number(batch.price || 0).toLocaleString('id-ID')} • ${escapeHtml(batch.validity ? formatVoucherValidity(batch.validity) : '-')} • MKS A4 32/lembar</small>
    </div>
    <button class="btn-print" onclick="window.print()">🖨️ Cetak / Simpan PDF A4</button>
  </div>
  ${hotspotQrNotice}
  <div class="grid-wrapper">${renderedHtml}</div>
</body>
</html>`;

    res.send(html);
  } catch (e) {
    res.status(500).send('<h3>Error memuat halaman cetak: ' + e.message + '</h3>');
  }
});

router.delete('/app/admin/vouchers/batch/:id', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });

    if (String(batch.status) === 'creating') {
      return res.status(400).json({ success: false, message: 'Batch sedang diproses (creating). Silakan tunggu hingga selesai.' });
    }
    const vouchers = db.prepare('SELECT id, code FROM vouchers WHERE batch_id = ? ORDER BY id ASC').all(batchId) || [];
    let routerId;
    try {
      routerId = mikrotikService.lockedVoucherRouterId(
        batch.router_id ?? req.query.routerId ?? null,
        { confirmPppoeRouter: String(req.query.confirmPppoeRouter || '') === '1' });
    } catch (e) {
      return res.status(400).json({ success: false, message: e.message, code: e.code || null });
    }
    // MikroTik dulu + verifikasi hilang; gagal = batch tidak dihapus.
    let mikrotikResult;
    try {
      mikrotikResult = await deleteVoucherBatchUsers({
        batch, vouchers, routerId, mikrotik: mikrotikService
      });
    } catch (e) {
      return res.status(502).json({
        success: false, message: e.message,
        code: e.code || 'VOUCHER_BATCH_DELETE_FAILED', details: e.details || null
      });
    }
    db.transaction(() => {
      db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(batchId);
      db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId);
    })();

    res.json({
      success: true,
      message: `Batch #${batchId} berhasil dihapus dari sistem & MikroTik.`,
      data: {
        deletedBatchId: batchId, routerId,
        deletedMikrotikUsers: mikrotikResult.deleted,
        alreadyMissingMikrotikUsers: mikrotikResult.alreadyMissing,
        verifiedMissingMikrotikUsers: mikrotikResult.verifiedMissing
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: ROUTER MIKROTIK ───────────────────────────────────────────
router.get('/app/admin/routers', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, host, port, is_active, created_at FROM routers ORDER BY id ASC`).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: OLT ──────────────────────────────────────────────────────
router.get('/app/admin/olts', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, host, snmp_port AS port, brand, is_active FROM olts ORDER BY id ASC`).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: WHATSAPP STATUS ───────────────────────────────────────────
router.get('/app/admin/whatsapp/status', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  const settings = getSettingsWithCache();
  let queue = { pending: null, paused: null, quietHours: null };
  try { queue = require('../utils/waGuard').status(); } catch (_) {}
  const paused = queue.paused || null;
  const telegramEnabled = settings.telegram_enabled === true ||
    settings.telegram_enabled === 1 || settings.telegram_enabled === 'true' ||
    settings.telegram_enabled === '1';
  const telegramConfigured = Boolean(String(settings.telegram_bot_token || '').trim());
  const routing = {
    telegramAll: true,
    whatsappPaymentOnly: true,
    whatsapp: 'payment',
    telegram: 'all'
  };
  try {
    const { whatsappStatus } = await import('../services/whatsappBot.mjs');
    const isConnected = whatsappStatus?.connection === 'open';
    res.json({
      success: true,
      data: {
        connected: isConnected,
        connection: isConnected ? 'open' : 'close',
        status: isConnected ? 'Terhubung' : 'Tidak Terhubung',
        number: whatsappStatus?.phoneNumber || '-',
        name: whatsappStatus?.pushName || '-',
        routing,
        telegram: { enabled: telegramEnabled, configured: telegramConfigured,
          connected: telegramEnabled && telegramConfigured },
        queue, paused
      }
    });
  } catch (e) {
    res.json({ success: true, data: { connected: false, connection: 'close',
      status: 'Bot Tidak Aktif', number: '-', name: '-', routing,
      telegram: { enabled: telegramEnabled, configured: telegramConfigured,
        connected: telegramEnabled && telegramConfigured },
      queue, paused } });
  }
});

// ─── ADMIN & TEKNISI APK: PETA PPPoE / PETA VOUCHER ─────────────────────
// Halaman topologi yang sama dengan web. Kasir tidak boleh membuka peta.
// Admin semua edit; Teknisi boleh Edit Kabel (sambung + titik belok),
// perubahan node/ODP/AP/slack/bulk/undo khusus Admin.
function appMapToken(req) {
  return extractHeaderToken(req) || cookieToken(req, 'gobes_app_map') || '';
}
function appMapAuth(req, res, adminOnly = false) {
  const payload = verifyApiToken(appMapToken(req));
  const allowed = adminOnly ? ['admin', 'root'] : ['admin', 'root', 'tech'];
  if (!payload || !allowed.includes(payload.role) || validateStaffPayload(payload)) {
    res.status(403).json({ success: false, message: adminOnly ? 'Hanya Admin utama.' : 'Peta hanya untuk Admin dan Teknisi.' });
    return null;
  }
  return payload;
}
function appMapSafeCustomers(rows) {
  return (rows || []).map(c => {
    const safe = { ...c };
    delete safe.password; delete safe.pppoe_password; delete safe.hotspot_password;
    return safe;
  });
}
router.get('/app/map', async (req, res) => {
  // APK lama membuka WebView dengan ?token=. Tukar sekali menjadi cookie
  // HttpOnly lalu redirect tanpa token; API staf lain menolak token query.
  const queryToken = String(req.query.token || '');
  if (queryToken && !appMapToken(req)) {
    const payload = verifyApiToken(queryToken);
    if (!payload || !['admin', 'root', 'tech'].includes(payload.role) || validateStaffPayload(payload)) {
      return res.status(403).json({ success: false, message: 'Peta hanya untuk Admin dan Teknisi.' });
    }
    const type = req.query.type === 'voucher' ? 'voucher' : 'pppoe';
    res.setHeader('Set-Cookie', `gobes_app_map=${encodeURIComponent(queryToken)}; HttpOnly; Path=/api/customer/app/map; Max-Age=3600; SameSite=Lax`);
    return res.redirect(`/api/customer/app/map?type=${type}`);
  }
  const payload = appMapAuth(req, res);
  if (!payload) return;
  try {
    const type = req.query.type === 'voucher' ? 'voucher' : 'pppoe';
    // APK memuat halaman dengan header Authorization. Tukar menjadi
    // cookie HttpOnly supaya POST form/fetch peta dan redirect sesudah
    // POST tidak pernah membawa token di query, dan token tidak perlu
    // disisipkan ke HTML.
    const headerToken = extractHeaderToken(req);
    if (headerToken && cookieToken(req, 'gobes_app_map') !== headerToken.replace(/^Bearer\s+/i, '').trim()) {
      res.setHeader('Set-Cookie', `gobes_app_map=${encodeURIComponent(headerToken.replace(/^Bearer\s+/i, '').trim())}; HttpOnly; Path=/api/customer/app/map; Max-Age=3600; SameSite=Lax`);
    }
    const odpSvc = require('../services/odpService');
    const oltSvc = require('../services/oltService');
    const topologySvc = require('../services/topologyService');
    const apVoucherService = require('../services/apVoucherService');
    const settings = getSettingsWithCache();
    const company = settings.company_header || settings.company_name || 'GOBES NET';
    const slack = {
      slackPercent: Number(getSetting('topology_slack_percent', 10)),
      slackMeters: Number(getSetting('topology_slack_meters', 20))
    };
    let onuRows = [];
    try {
      const stats = await Promise.race([oltSvc.getAllOltsStats(true), new Promise(r => setTimeout(() => r([]), 3000))]);
      const list = Array.isArray(stats) ? stats : (stats && stats.onus) || [];
      onuRows = list;
    } catch (_) {}
    let summary = { available: false, items: [] };
    let categories = {};
    try {
      const nocService = require('../services/nocService');
      const data = await nocService.getNocData(null);
      summary = (data.clients && data.clients.apVoucher) || summary;
      categories = (data.clients && data.clients.categories) || {};
      var presence = data.clients && data.clients.customerPresence;
    } catch (_) {}
    if (payload.role === 'tech') summary = apVoucherService.stripSales(summary);
    try { apVoucherService.attachOutageHistory(summary); } catch (_) {}
    const customers = topologySvc.matchOnuDistances(appMapSafeCustomers(customerSvc.getAllCustomers()), onuRows)
      .map(c => ({ ...c,
        pppoeOnline: presence && presence.available
          ? (presence.onlineUsernames || []).includes(String(c.pppoe_username || '').trim().toLowerCase())
          : null,
        pppoeStatusAt: presence ? presence.at : null }));
    const odps = odpSvc.getAllOdps();
    const aps = topologySvc.matchOnuDistances((summary.items || []).map(i => ({
      id: i.profileId || ('secret:' + i.secretName), location_name: i.locationName, display_name: i.displayName,
      secret_name: i.secretName, latitude: i.latitude, longitude: i.longitude,
      odp_id: i.odpId, ap_mode: i.apMode, cable_path: i.cablePath, status: i.status
    })), onuRows);
    const topology = topologySvc.buildLinks({ odps, aps, customers, ...slack });
    const common = {
      company, activePage: type === 'voucher' ? 'ap_voucher' : 'map',
      appMap: true, appMapType: type,
      appRole: payload.role, canEditTopology: true,
      canManageTopology: payload.role === 'admin' || payload.role === 'root',
      msg: null, sidebarSections: [], sidebarBottomNavItems: [],
      lang: res.locals.lang || 'id',
      t: res.locals.t || ((key, fallback) => fallback || key),
      session: req.session || {}, settings
    };
    if (type === 'voucher') {
      return res.render('admin/ap_voucher', {
        ...common, title: 'Peta Voucher', summary, categories, topology,
        sellers: apVoucherService.sellers(), odps,
        mapCustomers: customers.map(c => ({ id: c.id, name: c.name, status: c.status, pppoeOnline: c.pppoeOnline ?? null, lat: c.lat, lng: c.lng, odpId: c.odp_id, odpName: c.odp_name, pppoeUsername: c.pppoe_username, rxPower: c.rx_power ?? c.rxPower ?? null, onuDistanceM: c.onu_distance_m ?? null })),
        olts: oltSvc.getAllOlts().map(o => ({ id: o.id, name: o.name }))
      });
    }
    return res.render('admin/map', {
      ...common, title: 'Peta PPPoE', customers, odps,
      apItems: (summary.items || []).map(i => ({
        profileId: i.profileId, name: i.displayName || i.locationName || i.secretName, secret: i.secretName,
        lat: i.latitude, lng: i.longitude, hasActiveSession: Boolean(i.hasActiveSession),
        status: i.status, mode: i.apModeLabel, ssidPppoe: i.ssidPppoe,
        ssidVoucher: i.ssidVoucher, vlanPppoe: i.vlanPppoe, vlanVoucher: i.vlanVoucher,
        seller: i.sellerName, sellerActive: i.sellerActive,
        odpId: i.odpId, odpName: i.odpName,
        address: i.address || null, uptime: i.uptime || null,
        voucherUsersOnline: (i.voucherUsersOnline === undefined ? null : i.voucherUsersOnline),
        voucherUsersNote: i.voucherUsersNote || '',
        offlineDuration: i.offlineDuration || null,
        offlineSinceTs: i.offlineSinceTs || null, lastSeenTs: i.lastSeenTs || null,
        outageHistory: i.outageHistory || [],
        trafficLabel: (() => { const tr = i.traffic;
          if (!tr || tr.downloadBps == null || tr.uploadBps == null) return null;
          const fmt = b => { const n = Number(b) || 0;
            return n >= 1e6 ? (n / 1e6).toFixed(2).replace('.', ',') + ' Mbps'
              : n > 0 ? Math.max(1, Math.round(n / 1000)) + ' Kbps' : '0 Mbps'; };
          return '↓ ' + fmt(tr.downloadBps) + ' / ↑ ' + fmt(tr.uploadBps); })()
      })),
      topology,
      olts: oltSvc.getAllOlts().map(o => ({ id: o.id, name: o.name })),
      settings: { office_lat: getSetting('office_lat', ''), office_lng: getSetting('office_lng', '') }
    });
  } catch (e) {
    console.error('[AppMap] gagal memuat peta:', e); return res.status(500).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;background:#0f172a;color:#fff;padding:24px"><h2>Peta belum bisa dimuat</h2><p>Server sedang bermasalah. Tutup halaman ini lalu coba lagi beberapa saat.</p></body>');
  }
});
function appTopologyPost(adminOnly, fn) {
  return (req, res) => {
    if (!appMapAuth(req, res, adminOnly)) return;
    try { res.json({ success: true, data: fn(req) }); }
    catch (e) { res.status(400).json({ success: false, message: e.message }); }
  };
}
router.post('/app/map/topology/connect', express.json(), appTopologyPost(false, req => {
  const topologySvc = require('../services/topologyService');
  topologySvc.connect(req.body.child, req.body.parent || null, req.body.path);
  return topologySvc.buildLinks();
}));
router.post('/app/map/topology/path', express.json(), appTopologyPost(false, req => {
  const topologySvc = require('../services/topologyService');
  return { path: topologySvc.setPath(req.body.child, req.body.path || []) };
}));
router.post('/app/map/topology/node', express.json(), appTopologyPost(true, req =>
  require('../services/topologyService').saveNode(req.body || {})));
router.post('/app/map/topology/node/:id/delete', express.json(), appTopologyPost(true, req => {
  require('../services/topologyService').deleteNode(Number(req.params.id)); return {};
}));
router.post('/app/map/topology/bulk-odp', express.json(), appTopologyPost(true, req => {
  const topologySvc = require('../services/topologyService');
  const count = topologySvc.bulkConnectOdp(req.body.odpIds || [], req.body.parent || null);
  return { count, topology: topologySvc.buildLinks() };
}));
router.post('/app/map/topology/slack', express.json(), appTopologyPost(true, req => {
  const pct = Number(req.body.slackPercent), meters = Number(req.body.slackMeters);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isFinite(meters) || meters < 0 || meters > 1000) {
    throw new Error('Slack harus 0-100% dan 0-1000 meter.');
  }
  const { saveSettings } = require('../config/settingsManager');
  saveSettings({ topology_slack_percent: pct, topology_slack_meters: meters });
  return { slackPercent: pct, slackMeters: meters };
}));
router.post('/app/map/topology/undo', express.json(), appTopologyPost(true, () => {
  const topologySvc = require('../services/topologyService');
  const r = topologySvc.undoLast();
  return { label: r.label, topology: topologySvc.buildLinks() };
}));
function appMapRedirect(req, res, type) {
  return res.redirect(`/api/customer/app/map?type=${type}`);
}
router.post('/app/map/odps', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try { require('../services/odpService').createOdp({ ...req.body, photo_path: '' }); } catch (_) {}
  return appMapRedirect(req, res, req.body.return_to === 'voucher' ? 'voucher' : 'pppoe');
});
router.post('/app/map/odps/:id/update', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try { require('../services/odpService').updateOdp(req.params.id, { ...req.body, photo_path: '' }); } catch (_) {}
  return appMapRedirect(req, res, req.body.return_to === 'voucher' ? 'voucher' : 'pppoe');
});
router.post('/app/map/odps/:id/delete', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try { require('../services/odpService').deleteOdp(req.params.id); } catch (_) {}
  return appMapRedirect(req, res, req.body.return_to === 'voucher' ? 'voucher' : 'pppoe');
});
router.post('/app/map/ap-voucher/profile', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try {
    require('../services/apVoucherService').saveProfile({
      routerKey: req.body.router_key, secretName: req.body.secret_name,
      locationName: req.body.location_name, sellerAgentId: req.body.seller_agent_id,
      latitude: req.body.latitude, longitude: req.body.longitude, notes: req.body.notes,
      apMode: req.body.ap_mode, ssidPppoe: req.body.ssid_pppoe,
      ssidVoucher: req.body.ssid_voucher, vlanPppoe: req.body.vlan_pppoe,
      vlanVoucher: req.body.vlan_voucher, odpId: req.body.odp_id
    });
  } catch (_) {}
  return appMapRedirect(req, res, 'voucher');
});

router.get('/app/map/data', requireTechApiAuth, requireTechCheckedIn, (req, res) => {
  try {
    const odpSvc = require('../services/odpService');
    const customers = (customerSvc.getAllCustomers() || []).map((c) => {
      const safe = { ...c };
      delete safe.password; delete safe.pppoe_password; delete safe.hotspot_password;
      return safe;
    });
    const odps = odpSvc.getAllOdps();
    res.json({
      success: true,
      customers: customers || [],
      odps: odps || []
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: PENGATURAN SISTEM ─────────────────────────────────────────
// Rahasia (webhook_secret, token Telegram, payload QRIS) TIDAK pernah
// dikirim ke APK; hanya status terkonfigurasi boolean. Simpan lewat
// settingsManager.saveSettings + validasi settingsValidator, bukan
// tulis settings.json langsung (cache/watcher tetap sinkron).
function adminSettingsPayload() {
  const s = getSettingsWithCache();
  const backupSvc = require('../services/backupService');
  const bool = (v, dflt) => backupSvc.parseBooleanSetting(v, dflt);
  let waGuardPaused = false;
  try {
    const v = db.getAppSetting('wa_guard_paused', 0);
    waGuardPaused = v === 1 || v === '1' || v === true || v === 'true';
  } catch (_) {}
  const waSendPaused = bool(s.wa_send_paused, false);
  let autoBackup = null;
  try { autoBackup = backupSvc.getAutoBackupStatus(); } catch (_) {}
  return {
    company_header: s.company_header || '', company_subheader: s.company_subheader || '',
    company_phone: s.company_phone || '', company_address: s.company_address || '',
    company_email: s.company_email || '',
    server_port: s.server_port || '3001', timezone: s.timezone || 'Asia/Jakarta',
    public_base_url: s.public_base_url || '',
    payment_gateway: s.payment_gateway || '', qris_enabled: s.qris_enabled || '0',
    qris_static_enabled: bool(s.qris_static_enabled, false),
    whatsapp_enabled: s.whatsapp_enabled || '0',
    telegram_enabled: bool(s.telegram_enabled, false),
    telegram_admin_id: s.telegram_admin_id || '',
    telegram_configured: Boolean(String(s.telegram_bot_token || '').trim()),
    telegram_notify_outage_enabled: bool(s.telegram_notify_outage_enabled, true),
    telegram_notify_bruteforce_enabled: bool(s.telegram_notify_bruteforce_enabled, true),
    radius_enabled: s.radius_enabled || '0',
    multi_router_mode: s.multi_router_mode || 'disabled',
    hotspot_dns: s.hotspot_dns || '',
    whatsapp_broadcast_delay: getBroadcastDelaySeconds(),
    broadcast_delay: getBroadcastDelaySeconds(),
    auto_isolate_enabled: s.auto_isolate_enabled || '1',
    isolir_day: Number(s.isolir_day) || 2,
    portal_banner_enabled: bool(s.portal_banner_enabled, false),
    portal_banner_type: s.portal_banner_type || '',
    portal_banner_text: s.portal_banner_text || '',
    portal_network_status: s.portal_network_status || '',
    portal_network_status_text: s.portal_network_status_text || '',
    auto_backup_enabled: bool(s.auto_backup_enabled, true),
    auto_backup_schedule: String(s.auto_backup_schedule || backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE),
    autoBackup,
    wa_guard_paused: waGuardPaused,
    wa_send_paused: waSendPaused,
    pause: { waGuardPaused, waSendPaused, paused: waGuardPaused || waSendPaused },
    webhook_configured: Boolean(String(s.webhook_secret || '').trim())
  };
}

router.get('/app/admin/settings', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: adminSettingsPayload() });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/settings/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const body = req.body || {};
    const backupSvc = require('../services/backupService');
    const parseBool = (v) => {
      if (v === true || v === 1 || v === '1' || v === 'true') return true;
      if (v === false || v === 0 || v === '0' || v === 'false') return false;
      return null;
    };
    const updates = {};
    const stringFields = {
      company_header: 100, company_subheader: 200, company_phone: 32,
      company_address: 500, company_email: 120, timezone: 64,
      public_base_url: 300, hotspot_dns: 120, telegram_admin_id: 32,
      portal_banner_type: 32, portal_banner_text: 500,
      portal_network_status: 32, portal_network_status_text: 500,
      qris_static_payload: 2000
    };
    for (const [key, max] of Object.entries(stringFields)) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== 'string' && typeof body[key] !== 'number') {
        return res.status(400).json({ success: false, message: `${key} harus berupa teks` });
      }
      const v = String(body[key]).trim();
      if (v.length > max) {
        return res.status(400).json({ success: false, message: `${key} maksimal ${max} karakter` });
      }
      updates[key] = v;
    }
    if (updates.company_header !== undefined && !updates.company_header) {
      return res.status(400).json({ success: false, message: 'company_header wajib diisi' });
    }
    if (updates.company_phone && !/^[0-9\-+\s]+$/.test(updates.company_phone)) {
      return res.status(400).json({ success: false, message: 'company_phone format tidak valid' });
    }
    if (updates.company_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.company_email)) {
      return res.status(400).json({ success: false, message: 'company_email format tidak valid' });
    }
    if (updates.public_base_url && !/^https?:\/\/.+/.test(updates.public_base_url)) {
      return res.status(400).json({ success: false, message: 'public_base_url harus diawali http:// atau https://' });
    }
    if (updates.timezone) {
      try { new Intl.DateTimeFormat('en-US', { timeZone: updates.timezone }).format(new Date()); }
      catch (_) { return res.status(400).json({ success: false, message: 'timezone tidak valid' }); }
    }
    if (updates.hotspot_dns !== undefined) {
      const host = normalizeHost(updates.hotspot_dns);
      if (updates.hotspot_dns && !host) {
        return res.status(400).json({ success: false, message: 'hotspot_dns tidak valid (isi nama host saja, mis. gobes.net.wifi.id)' });
      }
      updates.hotspot_dns = host;
    }
    if (updates.telegram_admin_id && !/^\d+$/.test(updates.telegram_admin_id)) {
      return res.status(400).json({ success: false, message: 'telegram_admin_id harus angka' });
    }
    // Boolean tersimpan boolean (sama web); qris/auto-isolir tetap
    // '1'/'0' seperti format lama APK/server.
    for (const key of ['telegram_enabled', 'telegram_notify_outage_enabled',
      'telegram_notify_bruteforce_enabled', 'portal_banner_enabled',
      'auto_backup_enabled', 'wa_send_paused', 'qris_static_enabled']) {
      if (body[key] === undefined) continue;
      const v = parseBool(body[key]);
      if (v === null) return res.status(400).json({ success: false, message: `${key} harus boolean` });
      updates[key] = v;
    }
    for (const key of ['qris_enabled', 'auto_isolate_enabled', 'whatsapp_enabled']) {
      if (body[key] === undefined) continue;
      const v = parseBool(body[key]);
      if (v === null) return res.status(400).json({ success: false, message: `${key} harus boolean` });
      updates[key] = key === 'whatsapp_enabled' ? v : (v ? '1' : '0');
    }
    const delayRaw = body.whatsapp_broadcast_delay !== undefined
      ? body.whatsapp_broadcast_delay : body.broadcast_delay;
    if (delayRaw !== undefined) {
      if (!Number.isFinite(Number(delayRaw))) {
        return res.status(400).json({ success: false, message: 'whatsapp_broadcast_delay harus angka' });
      }
      updates.whatsapp_broadcast_delay = normalizeBroadcastDelaySeconds(delayRaw);
    }
    if (body.isolir_day !== undefined) {
      const day = Math.floor(Number(body.isolir_day));
      if (!Number.isFinite(day) || day < 1 || day > 31) {
        return res.status(400).json({ success: false, message: 'isolir_day harus tanggal 1-31' });
      }
      updates.isolir_day = day;
    }
    if (body.auto_backup_schedule !== undefined) {
      const schedule = String(body.auto_backup_schedule || '').trim();
      if (!backupSvc.isValidCronSchedule(schedule)) {
        return res.status(400).json({ success: false, message: 'auto_backup_schedule tidak valid (format cron)' });
      }
      updates.auto_backup_schedule = schedule;
    }
    // Pause darurat WA: app setting DB (sama web), bukan settings.json.
    let pauseChanged = false;
    if (body.wa_guard_paused !== undefined) {
      const paused = parseBool(body.wa_guard_paused);
      if (paused === null) {
        return res.status(400).json({ success: false, message: 'wa_guard_paused harus boolean' });
      }
      if (!db.saveAppSetting('wa_guard_paused', paused ? 1 : 0)) {
        return res.status(500).json({ success: false, message: 'Gagal menyimpan status pause WA' });
      }
      if (paused) {
        try { require('../utils/waGuard').invalidatePendingAutomatic('pause darurat WA via APK'); } catch (_) {}
      }
      pauseChanged = true;
    }
    // webhook_secret/token rahasia tidak diterima dari APK.
    const ignored = ['webhook_secret', 'telegram_bot_token']
      .filter(k => body[k] !== undefined);
    const { validateSettings } = require('../config/settingsValidator');
    const validation = validateSettings(updates);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.errors.join('; '), errors: validation.errors });
    }
    const changed = Object.keys(updates).length + (pauseChanged ? 1 : 0);
    if (Object.keys(updates).length && !saveSettings(updates)) {
      return res.status(500).json({ success: false, message: 'Gagal menyimpan pengaturan' });
    }
    if (updates.auto_backup_enabled !== undefined || updates.auto_backup_schedule !== undefined) {
      try { backupSvc.scheduleAutoBackup(); } catch (_) {}
    }
    res.json({
      success: true,
      message: `${changed} pengaturan berhasil diperbarui`,
      changed, ignored,
      data: adminSettingsPayload()
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: WEBHOOK GATEWAY LOGS & TEST ──────────────────────────────
router.get('/app/admin/webhook/logs', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const logs = db.prepare(`
      SELECT id, service, content, parsed_amount, parsed_ok, matched_invoice_id, matched_voucher_order_id, matched_donation_order_id, matched_topup_request_id, created_at
      FROM webhook_payment_notifs
      ORDER BY id DESC
      LIMIT 20
    `).all();
    res.json({ success: true, data: (logs || []).map((r) => ewalletLog.decorateEwalletLog(r)) });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/webhook/test', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const s = getSettingsWithCache();
    const secret = s.webhook_secret || '';
    res.json({
      success: true,
      message: 'Koneksi Gateway Webhook Berhasil!',
      server_time: new Date().toISOString(),
      secret_configured: !!secret
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: TEKNISI ──────────────────────────────────────────────────
router.get('/app/admin/technicians', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, phone, area, is_active, created_at FROM technicians ORDER BY id DESC`).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GPS real-time teknisi: khusus admin utama, kasir tidak boleh memantau.
router.get('/app/admin/technicians/live-locations', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: techLocations.listLive(), generated_at: new Date().toISOString() });
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, message: e.message }); }
});
router.get('/app/admin/technicians/:id/route', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: techLocations.routeFor(req.params.id) });
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, message: e.message }); }
});
router.get('/app/admin/technicians/:id/location-history', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: techLocations.history(req.params.id, req.query.limit) });
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, message: e.message }); }
});
router.get('/app/admin/tickets/:id/nearest-technicians', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: techLocations.nearestTechniciansForTicket(req.params.id) });
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: KASIR ────────────────────────────────────────────────────
router.get('/app/admin/cashiers', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, phone, is_active, created_at FROM cashiers ORDER BY id DESC`).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: KOLEKTOR ─────────────────────────────────────────────────
router.get('/app/admin/collectors', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, phone, area, is_active, created_at FROM collectors ORDER BY id DESC`).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: AGEN ─────────────────────────────────────────────────────
router.get('/app/admin/agents', requireAdminApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, phone, balance, is_active, created_at FROM agents ORDER BY id DESC`).all() || [];
    // Kasir memakai daftar ini hanya untuk spinner seller voucher:
    // saldo & telepon seller khusus Admin.
    const data = req.admin?.role === 'cashier'
      ? rows.map(({ phone, balance, ...rest }) => rest) : rows;
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/app/admin/agents/topup', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const { agentId, amount, note } = req.body || {};
    const aid = Number(agentId); const amt = Math.floor(Number(amount));
    if (!aid || !Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ success: false, message: 'ID Agen dan nominal wajib diisi' });
    }
    const actorName = req.admin?.name || req.admin?.username || 'Admin';
    // Sama web: ledger agent_transactions + notifikasi pembayaran
    // (WA admin+Telegram+aplikasi, WA seller) + validasi di service.
    const result = agentSvc.topupAgent(aid, amt, String(note || '').trim(), actorName);
    const agent = db.prepare('SELECT name, balance FROM agents WHERE id = ?').get(aid);
    res.json({
      success: true,
      message: `Saldo agen "${agent?.name}" berhasil ditambah Rp ${amt.toLocaleString('id-ID')}. Saldo baru: Rp ${result.after.toLocaleString('id-ID')}`,
      data: {
        agentId: aid, agentName: agent?.name || null, amount: amt,
        before: result.before, after: result.after,
        balance: result.after, txId: result.txId
      }
    });
  } catch (e) {
    const status = /tidak ditemukan/i.test(e.message) ? 404
      : /tidak valid/i.test(e.message) ? 400 : 500;
    res.status(status).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/customers/topup', requireAdminApiAuth, async (req, res) => {
  try {
    const { customerId, amount, actionType, note, sendWhatsApp } = req.body;
    const cid = Number(customerId);
    const amt = Number(amount);
    const action = actionType === 'deduct' ? 'deduct' : 'add';
    const actorName = req.admin?.name || req.admin?.username || (req.admin?.role === 'cashier' ? 'Kasir' : 'Admin');
    const sendWa = sendWhatsApp !== false && sendWhatsApp !== 'false';

    if (!cid || !amt || amt <= 0) {
      return res.status(400).json({ success: false, message: 'ID Pelanggan dan nominal valid wajib diisi.' });
    }

    const result = await customerSvc.topupCustomerBalance(cid, amt, note, actorName, action, sendWa);
    const actionText = action === 'deduct' ? 'dipotong' : 'ditambahkan';

    res.json({
      success: true,
      message: `Saldo pelanggan "${result.customer?.name || ''}" berhasil ${actionText} Rp ${Number(result.actualAmount ?? amt).toLocaleString('id-ID')}. Sisa saldo: Rp ${result.after.toLocaleString('id-ID')}`,
      data: {
        customerId: cid,
        customerName: result.customer?.name,
        before: result.before,
        after: result.after,
        delta: result.delta,
        requestedAmount: result.requestedAmount ?? amt,
        actualAmount: result.actualAmount ?? amt,
        clamped: Boolean(result.clamped),
        actionType: action
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: APPROVAL PEMBAYARAN KOLEKTOR ─────────────────────────────
router.get('/app/admin/collector-payments', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT cp.*, c.name as customer_name, c.phone as customer_phone, col.name as collector_name
      FROM collector_payment_requests cp
      LEFT JOIN customers c ON c.id = cp.customer_id
      LEFT JOIN collectors col ON col.id = cp.collector_id
      ORDER BY cp.id DESC LIMIT 50
    `).all() || [];
    const pending = rows.filter(r => r.status === 'pending').length;
    res.json({ success: true, data: { payments: rows, pendingCount: pending } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/app/admin/collector-payments/approve', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const payId = Number(req.body.paymentId || req.body.id);
    if (!payId) return res.status(400).json({ success: false, message: 'ID pembayaran tidak valid' });
    const pay = db.prepare(`
      SELECT cp.*, col.name as collector_name
      FROM collector_payment_requests cp
      LEFT JOIN collectors col ON col.id = cp.collector_id
      WHERE cp.id = ?
    `).get(payId);
    if (!pay) return res.status(404).json({ success: false, message: 'Pembayaran tidak ditemukan' });
    if (pay.status !== 'pending') return res.status(400).json({ success: false, message: 'Pembayaran sudah diproses' });

    const adminName = req.admin?.name || req.admin?.username || 'Admin';
    let approveError = null;
    const approveTx = db.transaction(() => {
      const claimed = db.prepare(`
        UPDATE collector_payment_requests
        SET status = 'approved', decided_at = (NOW_LOCAL()),
            decided_by_role = ?, decided_by_name = ?
        WHERE id = ? AND status = 'pending'
      `).run(req.admin?.role || 'admin', adminName, payId);
      if (!claimed.changes) { approveError = 'Pembayaran sudah diproses'; return false; }
      if (pay.invoice_id) {
        const collectorLabel = `Kolektor: ${pay.collector_name || 'Kolektor'}`;
        const paidRes = billingSvc.markAsPaid(pay.invoice_id, collectorLabel,
          pay.note || 'Approved via APK Admin', {
            type: req.admin?.role || 'admin', id: req.admin?.id, name: adminName
          });
        if (!paidRes.changes) throw new Error('Tagihan sudah lunas sebelumnya');
      }
      return true;
    });
    let approvedOk = false;
    try { approvedOk = approveTx(); }
    catch (txErr) { return res.status(400).json({ success: false, message: txErr.message }); }
    if (!approvedOk) {
      return res.status(400).json({ success: false, message: approveError });
    }
    if (pay.invoice_id) {
      const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND LOWER(COALESCE(status,'unpaid')) NOT IN ('paid','lunas')").get(pay.customer_id)?.cnt || 0;
      if (unpaidCount === 0) {
        try { await customerSvc.activateCustomer(pay.customer_id); } catch (_) {}
      }
    }
    res.json({ success: true, message: 'Pembayaran berhasil di-approve dan tagihan ditandai LUNAS' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: AREA WILAYAH ─────────────────────────────────────────────
router.get('/app/admin/areas', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT a.*, (SELECT COUNT(*) FROM customers WHERE area = a.name) as customer_count 
      FROM areas a ORDER BY a.name ASC
    `).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: INVENTARIS / GUDANG ──────────────────────────────────────
router.get('/app/admin/inventory', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const inventorySvc = require('../services/inventoryService');
    const items = inventorySvc.getAllItems() || [];
    const lowStock = items.filter(i => (i.stock_available || 0) <= (i.min_stock || 5));
    // Stok per teknisi: siapa membawa apa (admin utama saja; kasir cukup
    // melihat stok gudang, tidak mengelola bawaan teknisi).
    const isAdminUtama = req.admin && (req.admin.role === 'admin' || req.admin.role === 'root');
    let technicians = [];
    let holdingsByTechnician = [];
    if (isAdminUtama) {
      try {
        technicians = db.prepare(
          'SELECT id, name, phone FROM technicians WHERE is_active = 1 ORDER BY name ASC'
        ).all() || [];
        holdingsByTechnician = techStockHoldings.summaryByTechnician();
      } catch (_) { technicians = []; holdingsByTechnician = []; }
    }
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: { items, itemCount: items.length, lowStockCount: lowStock.length, technicians, holdingsByTechnician, categories: inventorySvc.getAllCategories() || [], updatedAt: new Date().toISOString() }
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Serah terima stok bawaan teknisi oleh admin utama (gudang <-> teknisi).
function adminStockHoldingTransfer(direction) {
  return (req, res) => {
    try {
      const body = req.body || {};
      const input = {
        ...body,
        actor: req.admin?.name || req.admin?.username || 'Admin',
        clientRef: body.clientRef || body.client_ref || body.clientOpId || ''
      };
      const data = direction === 'issue'
        ? techStockHoldings.issueToTechnician(input)
        : techStockHoldings.returnFromTechnician(input);
      res.status(data.duplicate ? 200 : 201).json({
        success: true, data,
        message: data.duplicate
          ? 'Serah terima stok sudah pernah tercatat, tidak dipindah lagi.'
          : direction === 'issue'
            ? `${data.quantity} ${data.unit} ${data.item_name} diserahkan ke ${data.technician_name}. Bawaan sekarang ${data.holding_quantity}, gudang ${data.gudang_available}.`
            : `${data.quantity} ${data.unit} ${data.item_name} kembali ke gudang dari ${data.technician_name}. Bawaan sekarang ${data.holding_quantity}, gudang ${data.gudang_available}.`
      });
    } catch (e) {
      res.status(e.statusCode || 500).json({ success: false, message: e.message });
    }
  };
}
// Tambah/edit/hapus barang + stok gudang dari APK admin utama.
// Role lain (teknisi/kasir/seller) ditolak requireAdminOnlyApiAuth.
function adminInventoryAction(fn, okMessage) {
  return (req, res) => {
    try {
      const inventorySvc = require('../services/inventoryService');
      const actor = req.admin?.name || req.admin?.username || 'Admin';
      const data = fn(inventorySvc, req.body || {}, req.params, actor);
      res.status(201).json({ success: true, data, message: okMessage(data) });
    } catch (e) {
      res.status(e.statusCode || 400).json({ success: false, message: e.message });
    }
  };
}
router.post('/app/admin/inventory/item', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body) => {
    let categoryId = body.category_id || body.categoryId || null;
    const catName = String(body.category_name || body.categoryName || '').trim();
    if (!categoryId && catName) {
      const existing = (svc.getAllCategories() || []).find(c =>
        String(c.name || '').trim().toLowerCase() === catName.toLowerCase());
      categoryId = existing ? existing.id : svc.createCategory({ name: catName }).lastInsertRowid;
    }
    const info = svc.createItem({ ...body, category_id: categoryId });
    const itemId = Number(info.lastInsertRowid);
    const qty = parseInt(body.initial_stock ?? body.initialStock ?? body.quantity, 10) || 0;
    let stock = null;
    if (qty > 0) stock = svc.addStock({
      item_id: itemId, quantity: qty,
      serial_number: body.serial_number || body.serialNumber || '',
      location: body.location || 'Gudang Utama', note: body.note || 'Stok awal dari APK admin'
    }, 'Admin');
    return { item: svc.getItemById(itemId), stock };
  }, d => `Barang ${d.item?.name || ''} tersimpan di gudang.`));
router.post('/app/admin/inventory/item/:id/edit', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body, params) => {
    svc.updateItem(params.id, body);
    return { item: svc.getItemById(params.id) };
  }, d => `Barang ${d.item?.name || ''} diperbarui.`));
router.post('/app/admin/inventory/item/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body, params) => { svc.deleteItem(params.id); return { id: Number(params.id) }; },
    () => 'Barang dihapus.'));
router.post('/app/admin/inventory/stock/add', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body, params, actor) => svc.addStock({
    ...body, item_id: body.item_id || body.itemId,
    serial_number: body.serial_number || body.serialNumber || ''
  }, actor), () => 'Stok gudang ditambah.'));
router.post('/app/admin/inventory/stock/adjust', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body, params, actor) => svc.adjustStock({
    ...body, item_id: body.item_id || body.itemId,
    actual_quantity: body.actual_quantity ?? body.actualQuantity
  }, actor), d => d.message || 'Stok disesuaikan.'));
router.post('/app/admin/inventory/stock/out', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body, params, actor) => svc.issueStock({
    ...body, item_id: body.item_id || body.itemId,
    serial_number: body.serial_number || body.serialNumber || ''
  }, actor), () => 'Stok gudang dikeluarkan.'));
router.post('/app/admin/inventory/stock/return', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body, params, actor) => svc.returnStock({
    ...body, item_id: body.item_id || body.itemId,
    serial_number: body.serial_number || body.serialNumber || ''
  }, actor), () => 'Stok kembali ke gudang.'));

router.post('/app/admin/stock-holdings/issue', requireAdminApiAuth, requireAdminOnlyApiAuth, adminStockHoldingTransfer('issue'));
router.post('/app/admin/stock-holdings/return', requireAdminApiAuth, requireAdminOnlyApiAuth, adminStockHoldingTransfer('return'));

// ─── ADMIN NATIVE: TIKET DUKUNGAN ───────────────────────────────────────────
// ── Admin: SEMUA chat teknisi<->pelanggan (kasir ditolak, admin utama saja) ──
router.get('/app/admin/ticket-chats', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = ticketChat.listConversationsForAdmin({
      q: req.query.q, limit: req.query.limit,
      includeEmpty: String(req.query.includeEmpty || '') === '1'
    });
    res.json({ success: true, data: data.conversations, totalUnread: data.totalUnread });
  } catch (e) { ticketChatError(res, e); }
});
router.get('/app/admin/tickets/:id/chat', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const actor = { role: 'admin', id: 0, name: req.admin?.name || req.admin?.username || 'Admin' };
    const data = ticketChat.listMessages(actor, req.params.id, req.query);
    res.json({ success: true, data: data.messages, ticket: data.ticket, unread: data.unread });
  } catch (e) { ticketChatError(res, e); }
});
router.post('/app/admin/tickets/:id/chat', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const actor = { role: 'admin', id: 0, name: req.admin?.name || req.admin?.username || 'Admin' };
    const result = ticketChat.postMessage(actor, req.params.id, req.body || {});
    res.status(result.duplicate ? 200 : 201).json({ success: true, duplicate: result.duplicate, data: result.message, profanityWarning: result.profanityWarning || null });
  } catch (e) { ticketChatError(res, e); }
});
router.post('/app/admin/tickets/:id/chat/read', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const actor = { role: 'admin', id: 0, name: 'Admin' };
    const data = ticketChat.markRead(actor, req.params.id, req.body?.upToId);
    res.json({ success: true, unread: data.unread, message: 'Chat ditandai terbaca.' });
  } catch (e) { ticketChatError(res, e); }
});
// Arsip chat per tiket (admin utama saja): daftar, isi, snapshot, ekspor.
router.get('/app/admin/ticket-chat-archives', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: ticketChatArchives.listTicketChatArchives(db, {
      search: req.query.q || '', limit: req.query.limit
    }) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/app/admin/tickets/:id/chat-archive', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: ticketChatArchives.getTicketChatArchive(db, req.params.id, {
      search: req.query.q || '', limit: req.query.limit, offset: req.query.offset
    }) });
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.post('/app/admin/tickets/:id/chat-archive', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = ticketChatArchives.archiveTicketChat(db, req.params.id, {
      archivedBy: req.admin?.name || req.admin?.username || 'Admin'
    });
    res.json({ success: true, message: 'Arsip chat tiket tersimpan.', data });
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.get('/app/admin/tickets/:id/chat-archive/export', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const archive = ticketChatArchives.getTicketChatArchive(db, req.params.id, { includeAll: true });
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="arsip-chat-tiket-${Number(req.params.id)}.txt"`);
    res.send(ticketChatArchives.formatTranscript(archive));
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.get('/app/admin/tickets', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`
      SELECT t.*, c.name as customer_name, c.phone as customer_phone
      FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
      ORDER BY t.created_at DESC LIMIT 50
    `).all() || [];
    const openCount = rows.filter(r => r.status === 'open' || r.status === 'pending').length;
    res.json({ success: true, data: { tickets: rows, openCount } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/app/admin/tickets/update-status', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const { ticketId, status, note } = req.body;
    if (!ticketId) return res.status(400).json({ success: false, message: 'ID tiket tidak valid' });
    const finalStatus = String(status || 'resolved').trim().toLowerCase();
    if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(finalStatus)) {
      return res.status(400).json({ success: false, message: 'Status tiket tidak valid' });
    }
    if (['resolved', 'closed'].includes(finalStatus)) {
      const ticket = db.prepare('SELECT id, status, technician_id, stock_usage_status FROM tickets WHERE id = ?').get(Number(ticketId));
      if (!ticket) return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan' });
      const hasStockReport = techStockReports.validTicketStockReport(Number(ticketId));
      if (ticket.technician_id && !['resolved', 'closed'].includes(String(ticket.status || '').toLowerCase()) && !hasStockReport) {
        return res.status(409).json({ success: false, message: 'Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu (ada bahan terpakai atau tidak pakai bahan).' });
      }
      if (ticket.technician_id && !hasStockReport && !['resolved', 'closed'].includes(String(ticket.status || '').toLowerCase())) {
        // Laporan stok/konfirmasi barang tanpa kamera yang valid sudah
        // cukup; screenshot RX/speed tidak lagi mengunci penyelesaian.
        const missingEvidence = ticketEvidenceMissing(Number(ticketId));
        if (missingEvidence.length) {
          return res.status(409).json({ success: false, message: `Tiket teknisi belum bisa diselesaikan: ${missingEvidence.join(' dan ')} wajib masuk dulu sesudah pemasangan/perbaikan.` });
        }
      }
    }
    const prevStatusRow = db.prepare('SELECT status FROM tickets WHERE id=?').get(Number(ticketId));
    // datetime("now",...) kutip ganda = nama kolom di SQLite (error
    // 500 selalu); pakai NOW_LOCAL() + completed_at stabil dedupe WA.
    db.prepare(`UPDATE tickets SET status = ?,
        completed_at = CASE WHEN ? IN ('resolved','closed')
          THEN COALESCE(completed_at, (NOW_LOCAL())) ELSE NULL END,
        updated_at = (NOW_LOCAL()) WHERE id = ?`).run(finalStatus, finalStatus, Number(ticketId));
    try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(ticketId),
      fromStatus: prevStatusRow?.status, toStatus: finalStatus, actorName: 'Admin' }); } catch (_) {}
    if (['resolved','closed'].includes(finalStatus) && prevStatusRow) {
      // Termasuk retry tiket yang sudah selesai: dedupe WA per
      // tiket+completed_at+nomor mencegah dobel, tetapi WA yang
      // hilang pada percobaan pertama diantre lagi.
      try { techWaNotify.notifyTicketCompleted({
        ticket: techTicketApi(getTechTicketRow(Number(ticketId))), techName: 'Admin', extra: {} }); } catch (_) {}
    }
    res.json({ success: true, message: 'Status tiket berhasil diperbarui' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: BACKUP DATABASE ──────────────────────────────────────────
// Sama web: backupService.listBackups/backupAll/getAutoBackupStatus
// (database+settings, klasifikasi restorable, status jadwal/Telegram),
// bukan salin file .db mentah yang bisa korup saat WAL aktif.
function adminBackupsPayload() {
  const backupSvc = require('../services/backupService');
  const result = backupSvc.listBackups();
  const backups = (result.backups || []).map(b => {
    const modifiedTs = Number(b.modifiedTs || b.mtimeMs ||
      (b.modified ? Date.parse(String(b.modified).replace(' ', 'T')) : NaN)) || null;
    const createdTs = Number(b.createdTs ||
      (b.created ? Date.parse(String(b.created).replace(' ', 'T')) : NaN)) || modifiedTs;
    return {
    name: b.fileName, fileName: b.fileName, type: b.type,
    size: b.size, sizeBytes: b.sizeBytes ?? b.size, sizeKB: b.sizeKB,
    date: b.modified, created: b.created, createdDate: b.createdDate,
    modified: b.modified, modifiedTs, createdTs,
    timestamp: modifiedTs, mtime: modifiedTs,
    restorable: b.restorable !== undefined
      ? Boolean(b.restorable) : (b.type === 'database' || b.type === 'settings')
    };
  });
  return {
    backups,
    total: result.total || 0,
    databaseCount: result.databaseCount || 0,
    settingsCount: result.settingsCount || 0,
    totalSize: result.totalSize || 0,
    updateCount: result.updateCount || 0,
    updateSize: result.updateSize || 0,
    lastBackup: result.lastBackup || null,
    lastDatabaseBackup: result.lastDatabaseBackup || null,
    autoBackup: backupSvc.getAutoBackupStatus()
  };
}

router.get(['/app/admin/backups', '/app/admin/backup/status'],
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const payload = adminBackupsPayload();
      // APK membaca data sebagai array; metadata tetap di level atas.
      res.json({ success: true, data: payload.backups, backups: payload.backups,
        autoBackup: payload.autoBackup, total: payload.total,
        databaseCount: payload.databaseCount, settingsCount: payload.settingsCount,
        totalSize: payload.totalSize, lastBackup: payload.lastBackup,
        lastDatabaseBackup: payload.lastDatabaseBackup });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

router.post(['/app/admin/backup/create', '/app/admin/backups/create'],
  requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
    try {
      const backupSvc = require('../services/backupService');
      const result = await backupSvc.backupAll();
      if (!result.success) {
        return res.status(500).json({
          success: false,
          message: 'Gagal backup: ' + (result.error || 'penyebab tidak diketahui'),
          data: result
        });
      }
      res.json({
        success: true,
        message: `Backup berhasil dibuat: ${result.fileName}`,
        data: { ...result, ...adminBackupsPayload() }
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

// ─── ADMIN NATIVE: AUDIT LOG ────────────────────────────────────────────────
// Sama web: khusus admin utama, filter action/entity/actor/cari/
// tanggal, pagination 50, label Bahasa Indonesia, retensi 90 hari
// (dijalankan terjadwal auditTrailService sejak module dimuat).
router.get('/app/admin/audit-logs', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.max(1, Math.min(100, parseInt(req.query.pageSize, 10) || 50));
    const filters = {
      action: req.query.action || null,
      entity_type: req.query.entity_type || req.query.entityType || null,
      actor_type: req.query.actor_type || req.query.actorType || null,
      actor_id: req.query.actor_id || req.query.actorId || null,
      q: String(req.query.q || req.query.search || '').trim() || null,
      date_from: req.query.date_from || req.query.dateFrom || null,
      date_to: req.query.date_to || req.query.dateTo || null
    };
    const total = auditTrail.countAuditTrail(filters);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const rows = auditTrail.getAuditTrail({
      ...filters, limit: pageSize, offset: (safePage - 1) * pageSize
    }).map(r => ({ ...r, performed_by: r.actor_name || null }));
    res.json({
      success: true,
      data: rows,
      filters,
      pagination: { page: safePage, pageSize, total, totalPages },
      page: safePage, pageSize, total, totalPages,
      retentionDays: auditTrail.AUDIT_RETENTION_DAYS || 90,
      stats: auditTrail.getAuditStats()
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});



// ─── ADMIN NATIVE: LAPORAN OMZET VOUCHER ────────────────────────────────────
// Bungkus persis laporan web /admin/agents/reports: dropdown seller,
// detail seller, Cari Kode (q), filter hari/bulan/tahun/sumber,
// report 10 baris/halaman, riwayat saldo + ringkasan periode dari
// service yang sama (voucherOmzetService + agentService). Khusus
// admin utama seperti web (restrictToAdmin), kasir ditolak.
router.get(['/app/admin/reports/voucher-omzet', '/app/admin/voucher-omzet-report',
  '/app/admin/agents/reports'],
  requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
    try {
      const sellers = (agentSvc.getAllAgents() || []).map(a => ({
        id: a.id, name: a.name, username: a.username, phone: a.phone || '',
        balance: Number(a.balance || 0), is_active: a.is_active,
        router_id: a.router_id ?? null, router_name: a.router_name || null
      }));
      const agentId = Number(req.query.agentId || req.query.sellerId
        || req.query.agent_id || 0) || null;
      const seller = agentId
        ? sellers.find(a => Number(a.id) === agentId) : null;
      if (agentId && !seller) {
        return res.status(404).json({ success: false, message: 'Seller Voucher tidak ditemukan.' });
      }
      const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
      const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
      const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
      const day = Number(req.query.day) > 0 ? Math.min(31, Number(req.query.day)) : null;
      const source = agentId ? null : (req.query.source || null);
      const q = String(req.query.q || req.query.code || '');
      let report = null;
      try {
        report = await require('../services/voucherOmzetService').getVoucherSalesReport({
          year, month, day, agentId,
          source, q, page: req.query.page, pageSize: req.query.pageSize
        });
      } catch (e) {
        report = { year, month, day, agentId, source: null, q: '',
          reportAvailable: false, partial: true,
          partialLabel: 'laporan omzet voucher belum terbaca',
          reportError: e.message, total: null, filteredTotal: null,
          reconciliation: null, unmatched: [],
          bySeller: [], bySource: [], byProfile: [], rows: [],
          page: 1, pageSize: 10, totalPages: 1, filteredCount: 0,
          duplicatesRecorded: 0, sourceLabels: {} };
      }
      // Riwayat saldo mengikuti filter yang sama seperti web.
      const txFrom = day
        ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        : `${year}-${String(month).padStart(2, '0')}-01`;
      const txTo = (day
        ? new Date(Date.UTC(year, month - 1, day + 1))
        : new Date(Date.UTC(year, month, 1))).toISOString().slice(0, 10);
      const txRouterId = report && Array.isArray(report.routers)
        && report.routers.length === 1 ? report.routers[0].id : null;
      const emptyTxSummary = { count: 0, voucherCount: 0, voucherBuy: 0,
        voucherSell: 0, voucherFee: 0, totalBuy: 0, totalSell: 0, totalFee: 0,
        topupCount: 0, topupAmount: 0, invoiceCount: 0, invoiceBuy: 0,
        invoiceAmount: 0, invoiceFee: 0, otherCount: 0, otherDelta: 0 };
      const txExcluded = source && source !== 'seller-generate';
      const txType = source === 'seller-generate' ? 'voucher_sale' : null;
      const txs = txExcluded ? [] : agentSvc.listAgentTransactions({
        agentId, limit: 1000, dateFrom: txFrom, dateTo: txTo, q,
        routerId: txRouterId, type: txType
      });
      const txSummary = txExcluded ? emptyTxSummary
        : agentSvc.summarizeAgentTransactions({
          agentId, dateFrom: txFrom, dateTo: txTo, q,
          routerId: txRouterId, type: txType
        });
      const txPeriodSummary = agentSvc.summarizeAgentTransactions({
        agentId, dateFrom: txFrom, dateTo: txTo, q: '',
        routerId: txRouterId, type: null
      });
      const years = [];
      for (let y = nowParts.year; y >= nowParts.year - 3; y--) years.push(y);
      if (!years.includes(year)) years.push(year);
      const reportRows = Array.isArray(report.rows) ? report.rows : [];
      const unmatchedItems = Array.isArray(report.unmatched) ? report.unmatched : [];
      const foundRow = q ? (reportRows.find(r =>
        String(r.code || r.voucherCode || r.username || '').toLowerCase() === q.trim().toLowerCase()) ||
        reportRows[0] || null) : null;
      const summaryTotal = report.filteredTotal ?? report.total ?? null;
      res.json({
        success: true,
        data: {
          sellers, agents: sellers, seller, agentId,
          report, years, year, month, day,
          summary: {
            totalOmzet: summaryTotal?.amount ?? summaryTotal ?? null,
            totalCount: summaryTotal?.count ?? report.filteredCount ?? null,
            partial: Boolean(report.partial),
            reportAvailable: report.reportAvailable !== false
          },
          rows: reportRows,
          found: foundRow, codeResult: foundRow, voucher: foundRow,
          unmatched: {
            count: unmatchedItems.length,
            amount: unmatchedItems.reduce((sum, r) => sum + Number(r.amount || r.price || 0), 0),
            items: unmatchedItems
          },
          balanceHistory: txs, saldoHistory: txs, history: txs,
          monthNames: ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
            'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'],
          filters: { year, month, day, source, q, agentId,
            page: report.page || 1, pageSize: report.pageSize || 10 },
          sourceFilter: source,
          txs, transactions: txs, txSummary, txPeriodSummary
        }
      });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  });

router.post('/app/agent/buy-voucher-quick', requireAgentApiAuth, (req,res)=>res.status(400).json({success:false,message:'Pilih paket voucher dari daftar harga (price_id) agar voucher nyata dibuat di MikroTik.'}));

// ─── 0.5 TEKNISI NATIVE APIS ───────────────────────────────────────────────
function resolveTechId(req) {
  if (req.tech && req.tech.techId) return Number(req.tech.techId);
  if (req.tech && req.tech.id) return Number(req.tech.id);
  const payload = verifyApiToken(extractHeaderToken(req));
  if (payload && payload.role === 'tech' && (payload.techId || payload.id)) {
    return Number(payload.techId || payload.id);
  }
  return 0;
}

router.get('/app/tech/dashboard', requireTechApiAuth, (req, res) => {
  try {
    const techId = resolveTechId(req);
    const stats = techSvc.getTechStats(techId);
    const assignedTickets = techSvc.getAssignedTickets(techId);
    const openTickets = techSvc.getOpenTickets(techId);
    const resolvedTickets = techSvc.getResolvedTickets(techId);
    const techInfo = techSvc.getTechById(techId);

    res.json({
      success: true,
      data: {
        tech: techInfo || { id: techId, name: req.tech?.name || 'Teknisi Lapangan', username: req.tech?.username || 'teknisi', area: 'Semua Area' },
        stats: stats || { total: 0, open: 0, inProgress: 0, resolved: 0 },
        assignedTickets: assignedTickets || [],
        openTickets: openTickets || [],
        resolvedTickets: resolvedTickets || [],
        // Ringkasan API teknisi lengkap; rincian di GET /app/tech/dashboard/full
        summary: (() => { try { const d = techDashboardData(techId); return { counts: d.counts, definitions: d.definitions, terlambat: d.terlambat, jadwalHariIni: d.jadwalHariIni }; } catch (_) { return null; } })()
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/tech/tickets/take', requireTechApiAuth, (req, res) => {
  try {
    const ticketId = Number(req.body.ticketId || req.body.id);
    const actor = resolveTechActor(req, { requireTechId: true });
    const techId = actor.techId;
    if (!ticketId) return res.status(400).json({ success: false, message: 'ID Tiket tidak valid' });

    techSvc.takeTicket(ticketId, techId);
    try { techWaNotify.notifyTicketStatusChanged({ ticketId,
      fromStatus: 'open', toStatus: 'in_progress',
      actorName: actor.tech?.name || 'Teknisi' }); } catch (_) {}
    res.json({ success: true, message: `Tiket #${ticketId} berhasil diambil! Silakan mulai pengerjaan.` });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message || 'Gagal mengambil tiket' });
  }
});

router.post('/app/tech/tickets/update', requireTechApiAuth, async (req, res) => {
  try {
    const ticketId = Number(req.body.ticketId || req.body.id);
    const isAdminActor = ['admin','root'].includes(req.tech?.role);
    const techId = isAdminActor
      ? Number(req.body.technicianId || 0) || null
      : resolveTechId(req);
    const status = String(req.body.status || 'in_progress').trim();
    const notes = String(req.body.notes || '').trim();
    if (!ticketId) return res.status(400).json({ success: false, message: 'ID Tiket tidak valid' });

    if (!['open','in_progress','resolved','closed','pending'].includes(status)) return res.status(400).json({success:false,message:'Status tiket tidak valid'});
    const prevTicket = db.prepare('SELECT status, technician_id FROM tickets WHERE id = ?').get(ticketId);
    if (!prevTicket) return res.status(404).json({success:false,message:'Tiket tidak ditemukan'});
    const isAdminTech = ['admin','root'].includes(req.tech?.role);
    if (!isAdminTech && prevTicket.technician_id && Number(prevTicket.technician_id)!==Number(techId)) return res.status(403).json({success:false,message:'Tiket milik teknisi lain'});
    assertLegacyTicketStockDeclaration(req, ticketId, techId || prevTicket.technician_id, status);
    techSvc.updateTicketStatus(ticketId, techId, status, { notes });
    try { techWaNotify.notifyTicketStatusChanged({ ticketId,
      fromStatus: prevTicket.status, toStatus: status,
      actorName: techSvc.getTechById(techId)?.name || 'Teknisi' }); } catch (_) {}

    // Laporan pengerjaan via antrean WA anti-dobel (admin lengkap + konsumen ringkas),
    // hanya pada transisi pertama ke resolved agar tidak dobel.
    if (['resolved', 'closed'].includes(status) && prevTicket) {
      try {
        const tech = techSvc.getTechById(techId);
        techWaNotify.notifyTicketCompleted({
          ticket: techTicketApi(getTechTicketRow(ticketId)),
          techName: tech?.name || 'Teknisi Lapangan', extra: {}
        });
      } catch (e) { logger.warn('[TechWA] laporan pengerjaan (update): ' + e.message); }
    }

    res.json({ success: true, message: `Status tiket #${ticketId} berhasil diperbarui menjadi ${status.toUpperCase()}!` });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui status: ' + e.message });
  }
});

router.get('/app/tech/odps', requireTechApiAuth, (req, res) => {
  try {
    const odpSvc = require('../services/odpService');
    const odps = odpSvc.getAllOdps();
    res.json({ success: true, data: odps || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── MIKROTIK PPPOE MANAGEMENT FOR TECHNICIAN ─────────────────────────
// Router PPPoE yang benar untuk menu MikroTik teknisi/admin: bukan
// router aktif id terkecil (bisa MikroTik Voucher). Pilihan eksplisit
// routerId tetap dihormati.
function techPppoeRouterId(requested) {
  if (requested) return Number(requested);
  try {
    const info = mikrotikService.voucherRouterInfo();
    if (info && info.pppoeRouter && info.pppoeRouter.id != null) return info.pppoeRouter.id;
  } catch (_) {}
  return null;
}
function techPppoeRouterName(routerId) {
  try {
    const info = mikrotikService.voucherRouterInfo();
    const all = [].concat(info.pppoeRouters || [], info.voucherRouters || [], info.unknownRouters || []);
    const hit = all.find(r => String(r.id) === String(routerId));
    if (hit) return hit.name || null;
    if (info.pppoeRouter) return info.pppoeRouter.name || null;
  } catch (_) {}
  return null;
}

router.get('/app/tech/mikrotik/secrets', requireTechApiAuth, async (req, res) => {
  try {
    const routerId = techPppoeRouterId(req.query.routerId);
    const [users, snapshot] = await Promise.all([
      mikrotikService.getPppoeUsers(routerId),
      mikrotikService.getVerifiedPppoeSessionsSnapshot().catch(() => null)
    ]);
    const activeMap = snapshot && snapshot.sessions ? snapshot.sessions : new Map();
    const sessionsVerified = !!(snapshot && snapshot.complete);

    const result = (Array.isArray(users) ? users : []).map(u => {
      const uname = String(u.name || '').trim();
      const isActive = uname && activeMap.has(uname.toLowerCase());
      const activeInfo = isActive ? activeMap.get(uname.toLowerCase()) : null;
      return {
        id: u['.id'] || u.id || '',
        name: uname,
        // Password secret tidak dikirim ke Teknisi/klien; APK cukup
        // tahu ada/tidak untuk tampil •••. Edit kosong = tetap.
        hasPassword: !!String(u.password || ''),
        profile: u.profile || 'default',
        service: u.service || 'pppoe',
        disabled: u.disabled === 'true' || u.disabled === true,
        comment: u.comment || '',
        callerId: u['caller-id'] || '',
        // Query sesi gagal = belum terbaca (null), bukan offline palsu.
        active: sessionsVerified ? isActive : (isActive ? true : null),
        activeIp: activeInfo?.ip || activeInfo?.address || activeInfo?.['remote-address'] || activeInfo?.remoteAddress || u['remote-address'] || u.remoteAddress || '',
        activeCallerId: activeInfo?.callerId || activeInfo?.['caller-id'] || u['caller-id'] || '',
        activeUptime: activeInfo?.uptime || '-'
      };
    });

    res.json({ success: true, data: result, total: result.length, routerId, routerName: techPppoeRouterName(routerId), sessionsVerified });
  } catch (e) {
    res.status(503).json({ success: false, message: 'MikroTik belum terhubung: ' + e.message, data: [] });
  }
});

router.get('/app/tech/mikrotik/profiles', requireTechApiAuth, async (req, res) => {
  try {
    const routerId = techPppoeRouterId(req.query.routerId);
    const profiles = await mikrotikService.getPppoeProfiles(routerId);
    res.json({ success: true, data: profiles || [] });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/tech/mikrotik/secret/create', requireTechApiAuth, requireTechAdminOnly, async (req, res) => {
  try {
    const { username, password, profile, comment, routerId } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, message: 'Username & Password PPPoE wajib diisi' });

    await mikrotikService.createPppoeSecret({ username: username.trim(), password: password.trim(), profile: profile || 'default', routerId: techPppoeRouterId(routerId) });
    res.json({ success: true, message: `User PPPoE "${username}" berhasil dibuat di MikroTik!` });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal membuat user PPPoE: ' + e.message });
  }
});

router.post('/app/tech/mikrotik/secret/update', requireTechApiAuth, requireTechAdminOnly, async (req, res) => {
  try {
    const { username, password, profile, disabled, comment, routerId } = req.body;
    if (!username) return res.status(400).json({ success: false, message: 'Username PPPoE tidak valid' });

    const updateData = {};
    if (password) updateData.password = password;
    if (profile) updateData.profile = profile;
    if (disabled !== undefined) updateData.disabled = disabled;

    const ridU = techPppoeRouterId(routerId);
    const usersU = await mikrotikService.getPppoeUsers(ridU);
    const hitU = (usersU || []).find(u => String(u.name || '').trim().toLowerCase() === username.trim().toLowerCase());
    if (!hitU) return res.status(404).json({ success: false, message: 'User PPPoE tidak ditemukan di MikroTik' });
    if (comment !== undefined) updateData.comment = comment;
    await mikrotikService.updatePppoeSecret(hitU['.id'] || hitU.id, updateData, ridU);
    res.json({ success: true, message: `User PPPoE "${username}" berhasil diperbarui di MikroTik!` });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal update user PPPoE: ' + e.message });
  }
});

router.post('/app/tech/mikrotik/secret/delete', requireTechApiAuth, requireTechAdminOnly, async (req, res) => {
  try {
    const { username, routerId } = req.body;
    if (!username) return res.status(400).json({ success: false, message: 'Username PPPoE tidak valid' });

    const ridD = techPppoeRouterId(routerId);
    const usersD = await mikrotikService.getPppoeUsers(ridD);
    const hitD = (usersD || []).find(u => String(u.name || '').trim().toLowerCase() === username.trim().toLowerCase());
    if (!hitD) return res.status(404).json({ success: false, message: 'User PPPoE tidak ditemukan di MikroTik' });
    await mikrotikService.deletePppoeSecret(hitD['.id'] || hitD.id, ridD);
    res.json({ success: true, message: `User PPPoE "${username}" berhasil dihapus dari MikroTik!` });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal menghapus user PPPoE: ' + e.message });
  }
});

router.post('/app/tech/mikrotik/secret/kick', requireTechApiAuth, async (req, res) => {
  try {
    const { username, routerId } = req.body;
    if (!username) return res.status(400).json({ success: false, message: 'Username PPPoE tidak valid' });

    await mikrotikService.kickPppoeUser(username.trim(), techPppoeRouterId(routerId));
    res.json({ success: true, message: `Sesi PPPoE "${username}" berhasil diputus (kicked)!` });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal kick sesi PPPoE: ' + e.message });
  }
});

// ─── TR-069 ONU MANAGEMENT FOR TECHNICIAN ────────────────────────────
function checkTechApiTagAccess(techId, tag) {
  const tech = techSvc.getTechById(techId);
  if (!tech || !tech.area) return true;
  const filter = techSvc.getTechAreaWhere(tech, 'c');
  if (!filter.isRestricted) return true;
  const cust = customerSvc.findCustomerByAny(tag);
  if (!cust) return true;
  return filter.areas.includes(String(cust.area || '').trim().toLowerCase());
}

router.get('/app/tech/tr069/devices', requireTechApiAuth, async (req, res) => {
  try {
    const { search, status, acs } = req.query;
    const techId = resolveTechId(req);
    const tech = techSvc.getTechById(techId);
    const filter = tech ? techSvc.getTechAreaWhere(tech, 'c') : null;

    const customers = db.prepare('SELECT id, name, phone, pppoe_username, genieacs_tag, area FROM customers').all();
    const allowedCustomerIds = new Set();
    const byPppoe = new Map();
    const byTag = new Map();
    for (const c of customers) {
      if (!filter || !filter.isRestricted || filter.areas.includes(String(c.area || '').trim().toLowerCase())) {
        allowedCustomerIds.add(c.id);
        const pu = String(c.pppoe_username || '').trim().toLowerCase();
        const tg = String(c.genieacs_tag || '').trim();
        if (pu) byPppoe.set(pu, c);
        if (tg) byTag.set(tg, c);
      }
    }

    const result = await customerDevice.listAllDevices(999999, acs);
    if (!result.ok) return res.json({ success: true, message: 'TR-069 GenieACS Offline / Timeout', data: [], total: 0 });

    const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap().catch(() => new Map());
    let devices = result.devices.map(d => {
      const rawUser = customerDevice.extractPppoeUser(d);
      const pppoeUser = (typeof rawUser === 'string' ? rawUser : (rawUser && rawUser._value ? String(rawUser._value) : '')).trim();
      const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
      const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
      const pu = String(mapped.pppoeUsername || '').trim();
      const puKey = pu && pu !== 'N/A' && pu !== '-' ? pu.toLowerCase() : '';
      let customer = puKey ? byPppoe.get(puKey) : null;
      if (!customer && Array.isArray(d._tags)) {
        for (const t of d._tags) {
          const hit = byTag.get(String(t || '').trim());
          if (hit) { customer = hit; break; }
        }
      }
      return {
        id: String(d._id || ''),
        tag: String(d._tags?.[0] || d._id || ''),
        serialNumber: String(mapped.serialNumber || '-'),
        status: String(mapped.status || 'offline').toLowerCase(),
        pppoeIP: String(mapped.pppoeIP || '-'),
        pppoeUsername: String(mapped.pppoeUsername || '-'),
        rxPower: String(mapped.rxPower || '-'),
        uptime: String(mapped.uptime || '-'),
        model: String(mapped.model || 'ONT Router'),
        softwareVersion: String(mapped.softwareVersion || '-'),
        ssid: String(mapped.ssid || '-'),
        customerId: customer ? customer.id : null,
        customerName: customer ? customer.name : 'Belum Terikat Pelanggan',
        customerPhone: customer ? customer.phone : '-',
        manufacturer: String(d._deviceId?._Manufacturer || d._deviceId?.Manufacturer || 'ZTE/Huawei/Fiberhome')
      };
    });

    if (filter && filter.isRestricted) {
      devices = devices.filter(d => d.customerId && allowedCustomerIds.has(d.customerId));
    }

    if (search) {
      const s = search.toLowerCase();
      devices = devices.filter(d =>
        d.id.toLowerCase().includes(s) ||
        d.serialNumber.toLowerCase().includes(s) ||
        d.pppoeUsername.toLowerCase().includes(s) ||
        d.customerName.toLowerCase().includes(s) ||
        d.customerPhone.toLowerCase().includes(s) ||
        d.ssid.toLowerCase().includes(s)
      );
    }

    if (status && status !== 'all') {
      devices = devices.filter(d => d.status === status);
    }

    res.json({ success: true, data: devices, total: devices.length });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data TR-069: ' + e.message });
  }
});

router.post('/app/tech/tr069/device/ssid', requireTechApiAuth, async (req, res) => {
  try {
    const { tag, ssid } = req.body;
    if (!tag || !ssid) return res.status(400).json({ success: false, message: 'Tag perangkat dan SSID baru wajib diisi' });

    const techId = resolveTechId(req);
    if (!checkTechApiTagAccess(techId, tag)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }

    const ok = await customerDevice.updateSSID(tag, ssid.trim());
    if (ok) {
      // WA notification to customer
      try {
        const settings = getSettingsWithCache();
        if (settings.whatsapp_enabled) {
          const cust = customerSvc.findCustomerByAny(tag);
          if (cust && cust.phone) {
            const { sendWA } = await import('../services/whatsappBot.mjs');
            const now = new Date().toLocaleString('id-ID');
            const msg = `📡 *PERUBAHAN NAMA WIFI (SSID)*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `Nama WiFi (SSID) modem Anda telah berhasil diubah menjadi:\n` +
              `📶 *${ssid}*\n\n` +
              `Silakan hubungkan perangkat Anda ke nama WiFi yang baru.`;
            await sendWA(cust.phone, msg, { category: 'manual' });
          }
        }
      } catch (_) {}

      res.json({ success: true, message: `Nama WiFi (SSID) berhasil diubah menjadi "${ssid}"!` });
    } else {
      res.status(400).json({ success: false, message: 'Gagal mengubah SSID. Pastikan perangkat terhubung ke TR-069.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error update SSID: ' + e.message });
  }
});

router.post('/app/tech/tr069/device/password', requireTechApiAuth, async (req, res) => {
  try {
    const { tag, password } = req.body;
    if (!tag || !password || password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password WiFi minimal 8 karakter' });
    }

    const techId = resolveTechId(req);
    if (!checkTechApiTagAccess(techId, tag)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }

    const ok = await customerDevice.updatePassword(tag, password.trim());
    if (ok) {
      // WA notification to customer
      try {
        const settings = getSettingsWithCache();
        if (settings.whatsapp_enabled) {
          const cust = customerSvc.findCustomerByAny(tag);
          if (cust && cust.phone) {
            const { sendWA } = await import('../services/whatsappBot.mjs');
            const now = new Date().toLocaleString('id-ID');
            const msg = `🔑 *PERUBAHAN SANDI WIFI*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `Password WiFi modem Anda telah berhasil diperbarui menjadi:\n` +
              `🔐 *${password}*\n\n` +
              `Silakan gunakan sandi baru untuk terhubung.`;
            await sendWA(cust.phone, msg, { category: 'manual' });
          }
        }
      } catch (_) {}

      res.json({ success: true, message: `Password WiFi berhasil diubah!` });
    } else {
      res.status(400).json({ success: false, message: 'Gagal mengubah password WiFi. Pastikan perangkat terhubung ke TR-069.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error update Password WiFi: ' + e.message });
  }
});

router.post('/app/tech/tr069/device/reboot', requireTechApiAuth, async (req, res) => {
  try {
    const { tag } = req.body;
    if (!tag) return res.status(400).json({ success: false, message: 'Tag / ID perangkat tidak valid' });

    const techId = resolveTechId(req);
    if (!checkTechApiTagAccess(techId, tag)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }

    const ok = await customerDevice.requestReboot(tag);
    if (ok) {
      res.json({ success: true, message: 'Perintah Reboot berhasil dikirim ke Modem ONT melalui TR-069!' });
    } else {
      res.status(400).json({ success: false, message: 'Gagal mengirim perintah reboot. Pastikan perangkat terhubung ke TR-069.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error reboot TR-069: ' + e.message });
  }
});

// ─── TEKNISI NATIVE: PASANG BARU PELANGGAN ──────────────────────────────────
router.get('/app/tech/customers/options', requireTechApiAuth, (req, res) => {
  try {
    const techId = resolveTechId(req);
    const tech = techSvc.getTechById(techId);
    const filter = tech ? techSvc.getTechAreaWhere(tech, 'c') : null;

    const pkgs = customerSvc.getAllPackages() || [];
    const routers = db.prepare('SELECT id, name, host FROM routers WHERE is_active = 1').all() || [];
    let odps = db.prepare('SELECT id, name, port_capacity AS total_ports, 0 AS used_ports FROM odps').all() || [];
    let areas = db.prepare('SELECT id, name FROM areas ORDER BY name ASC').all() || [];

    if (filter && filter.isRestricted) {
      areas = areas.filter(a => filter.areas.includes(String(a.name || '').trim().toLowerCase()));
      odps = odps; // ODP tidak punya kolom area; filter area hanya untuk daftar area
    }

    res.json({ success: true, data: { packages: pkgs, routers, odps, areas } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/tech/customers/create', requireTechApiAuth, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Nama pelanggan wajib diisi' });

    const techId = resolveTechId(req);
    const tech = techSvc.getTechById(techId);
    let area = String(req.body.area || '').trim();
    if (tech && tech.area) {
      const filter = techSvc.getTechAreaWhere(tech, 'c');
      if (filter.isRestricted) {
        if (!area) {
          area = filter.areas[0];
        } else if (!filter.areas.includes(area.toLowerCase())) {
          return res.status(403).json({ success: false, message: `Anda hanya dapat mendaftarkan pelanggan di wilayah tugas Anda (${tech.area})` });
        }
      }
    }

    const customerData = {
      name,
      phone: String(req.body.phone || '').trim(),
      address: String(req.body.address || '').trim(),
      area,
      package_id: req.body.package_id ? Number(req.body.package_id) : null,
      pppoe_username: String(req.body.pppoe_username || '').trim(),
      pppoe_password: String(req.body.pppoe_password || '123456').trim(),
      router_id: req.body.router_id ? Number(req.body.router_id) : null,
      odp_id: req.body.odp_id ? Number(req.body.odp_id) : null,
      lat: String(req.body.lat || '').trim(),
      lng: String(req.body.lng || '').trim(),
      status: 'active',
      install_date: new Date().toISOString().slice(0, 10),
      notes: String(req.body.notes || 'Pasang Baru via Teknisi APK').trim(),
      isolate_day: Number(req.body.isolate_day) >= 1 && Number(req.body.isolate_day) <= 31 ? Number(req.body.isolate_day) : 2
    };

    if (customerData.pppoe_username) {
      const existing = db.prepare('SELECT id, name FROM customers WHERE pppoe_username = ? LIMIT 1').get(customerData.pppoe_username);
      if (existing) return res.status(400).json({ success: false, message: `PPPoE Username sudah dipakai oleh ${existing.name}` });
    }

    const inserted = customerSvc.createCustomer(customerData);
    const newId = Number(inserted.lastInsertRowid);

    // If PPPoE and router, create secret in MikroTik
    if (customerData.pppoe_username && customerData.router_id) {
      try {
        const pkg = customerData.package_id ? customerSvc.getPackageById(customerData.package_id) : null;
        await mikrotikService.upsertPppoeSecret(customerData.router_id, {
          name: customerData.pppoe_username,
          password: customerData.pppoe_password,
          profile: pkg?.name || 'default',
          comment: `Pelanggan #${newId}: ${customerData.name}`
        });
      } catch (mErr) {
        logger.error('[Tech Create Customer] MikroTik upsert error: ' + mErr.message);
      }
    }

    // Update ODP used ports
    if (customerData.odp_id) {
      try {
        db.prepare('UPDATE odps SET used_ports = used_ports + 1 WHERE id = ?').run(customerData.odp_id);
      } catch (_) {}
    }

    res.json({
      success: true,
      message: `Pelanggan "${name}" berhasil didaftarkan dan terhubung ke sistem!`,
      customerId: newId
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal mendaftarkan pelanggan: ' + e.message });
  }
});

// ─── TEKNISI NATIVE: ABSENSI ────────────────────────────────────────────────
router.get('/app/tech/attendance/today', requireTechApiAuth, (req, res) => {
  try {
    const techId = resolveTechId(req);
    const attendanceSvc = require('../services/attendanceService');
    const { getSetting } = require('../config/settingsManager');
    const companyName = getSetting('company_header', 'GOBESNET');
    const today = attendanceSvc.getTodayAttendance('technician', techId);
    const isAdmin = String(req.tech?.role || '') !== 'tech';
    let dailyReportSubmitted = false;
    try {
      dailyReportSubmitted = !!db.prepare(
        'SELECT id FROM tech_daily_reports WHERE technician_id = ? AND report_date = date(NOW_LOCAL()) LIMIT 1'
      ).get(techId);
    } catch (_) {}
    const checkedIn = !!today && today.status !== 'checked_out';
    res.json({
      success: true,
      data: {
        ...(today || { status: 'none' }),
        companyName,
        // Absen harian wajib: tugas terkunci sebelum check-in / sesudah check-out.
        attendanceRequired: !isAdmin,
        checkedIn,
        tasksLocked: !isAdmin && !checkedIn,
        dailyReportSubmitted,
        checkoutRequiresDailyReport: !isAdmin
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

function attendanceCheckinCore(actor, body = {}, fileBuffer = null, opts = {}) {
    if (actor.isAdmin) throw techErr(403, 'Absensi hanya untuk akun teknisi.');
    const techId = actor.techId;
    const tech = actor.tech;
    const attendanceSvc = require('../services/attendanceService');
    const today = attendanceSvc.getTodayAttendance('technician', techId);
    if (today && today.status !== 'checked_out') {
      if (opts.idempotent) return { duplicate: true, id: today.id, message: 'Check-in hari ini sudah tercatat.' };
      throw techErr(400, 'Anda sudah melakukan check-in hari ini!');
    }
    // Sesudah check-out boleh check-in lagi (mis. salah pencet / tugas tambahan).

    const { note, photo } = body || {};
    // GPS wajib dari perangkat; koordinat kantor tidak dipakai sebagai pengganti.
    const gps = techLatLng(body?.lat, body?.lng, true);
    if (techGpsIntegrity._boolOrNull(body?.isMock ?? body?.is_mock) === true) {
      throw techErr(400, 'GPS palsu (mock location) terdeteksi. Matikan aplikasi GPS palsu, nyalakan GPS asli, lalu absen lagi.');
    }
    const lat = String(gps.lat);
    const lng = String(gps.lng);
    // Foto absensi wajib & terverifikasi server-side (multipart field photo / base64).
    const photoBuffer = fileBuffer || decodeBase64Image(photo, 'Foto absensi');
    if (!photoBuffer) throw techErr(400, 'Foto absensi wajib dikirim.');
    const locCheck = attendanceSvc.validateLocation(lat, lng);
    if (!locCheck.valid) throw techErr(400, locCheck.message);
    const savedPhoto = saveVerifiedImage(photoBuffer, 'attendance', `attendance-tech-${techId}`, 1024);
    const photoPath = savedPhoto.filePath;

    const result = attendanceSvc.checkIn({
      employee_type: 'technician',
      employee_id: techId,
      employee_name: tech?.name || actor.tech?.name || 'Teknisi Lapangan',
      lat,
      lng,
      note: String(note || 'Check-in via APK Native Teknisi'),
      photo: photoPath
    });
    try {
      const attendanceRow = db.prepare('SELECT * FROM attendance WHERE id = ?')
        .get(Number(result.lastInsertRowid));
      adminNotify.notifyAttendance(attendanceRow, 'in');
    } catch (e) { logger.warn('[AdminNotify] absen masuk langsung: ' + e.message); }
    try {
      techWaNotify.notifyAttendance({
        attendanceId: Number(result.lastInsertRowid), type: 'checkin',
        techName: tech?.name || actor.tech?.name || 'Teknisi Lapangan',
        time: techNowLocal(), lat, lng, note: String(note || ''), photoPath
      });
    } catch (e) { logger.warn('[TechWA] absen masuk: ' + e.message); }
    try {
      techRouteHistory.recordPoint(db, {
        technicianId: techId, lat: gps.lat, lng: gps.lng, source: 'checkin',
        note: 'Absen masuk', clientRef: 'checkin-' + Number(result.lastInsertRowid)
      });
    } catch (e) { logger.warn('[TechRoute] titik absen masuk: ' + e.message); }
    return { duplicate: false, id: Number(result.lastInsertRowid), message: '✅ Check-in berhasil dicatat!' };
}
router.post('/app/tech/attendance/checkin', requireTechApiAuth, techUpload.single('photo'), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const data = attendanceCheckinCore(actor, req.body || {}, req.file?.buffer || null);
    res.json({ success: true, ...data });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-in: ' + e.message });
  }
});

function attendanceCheckoutCore(actor, body = {}, fileBuffer = null, opts = {}) {
    if (actor.isAdmin) throw techErr(403, 'Absensi hanya untuk akun teknisi.');
    const techId = actor.techId;
    const attendanceSvc = require('../services/attendanceService');
    const today = attendanceSvc.getTodayAttendance('technician', techId);
    if (!today) throw techErr(400, 'Anda belum check-in hari ini!');
    if (today.status === 'checked_out') {
      if (opts.idempotent) return { duplicate: true, id: today.id, message: 'Check-out hari ini sudah tercatat.' };
      throw techErr(400, 'Anda sudah check-out hari ini!');
    }
    // Absen pulang wajib sesudah laporan kegiatan harian terkirim ke server.
    let dailyReport = null;
    try {
      dailyReport = db.prepare(
        'SELECT id FROM tech_daily_reports WHERE technician_id = ? AND report_date = date(NOW_LOCAL()) LIMIT 1'
      ).get(techId);
    } catch (_) {}
    if (!dailyReport) {
      const e = techErr(403, 'Kirim laporan kegiatan harian dulu (menu SPK Tugas → Laporan Harian → Kirim Laporan ke Server), baru absen pulang.');
      e.code = 'DAILY_REPORT_REQUIRED'; throw e;
    }

    const { note, photo } = body || {};
    // GPS wajib dari perangkat; koordinat kantor tidak dipakai sebagai pengganti.
    const gps = techLatLng(body?.lat, body?.lng, true);
    if (techGpsIntegrity._boolOrNull(body?.isMock ?? body?.is_mock) === true) {
      throw techErr(400, 'GPS palsu (mock location) terdeteksi. Matikan aplikasi GPS palsu, nyalakan GPS asli, lalu absen lagi.');
    }
    const lat = String(gps.lat);
    const lng = String(gps.lng);
    // Foto absensi wajib & terverifikasi server-side (multipart field photo / base64).
    const photoBuffer = fileBuffer || decodeBase64Image(photo, 'Foto absensi');
    if (!photoBuffer) throw techErr(400, 'Foto absensi wajib dikirim.');
    const locCheck = attendanceSvc.validateLocation(lat, lng);
    if (!locCheck.valid) throw techErr(400, locCheck.message);
    const savedPhoto = saveVerifiedImage(photoBuffer, 'attendance', `attendance-tech-${techId}`, 1024);
    const photoPath = savedPhoto.filePath;

    attendanceSvc.checkOut(today.id, {
      lat,
      lng,
      note: String(note || 'Check-out via APK Native Teknisi'),
      photo: photoPath
    });
    try {
      const doneRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
      try { adminNotify.notifyAttendance(doneRow, 'out'); }
      catch (e) { logger.warn('[AdminNotify] absen pulang langsung: ' + e.message); }
      techWaNotify.notifyAttendance({
        attendanceId: today.id, type: 'checkout',
        techName: doneRow?.employee_name || actor.tech?.name || 'Teknisi Lapangan',
        time: doneRow?.check_out_time || techNowLocal(), lat, lng,
        note: String(note || ''), photoPath,
        durationMinutes: doneRow?.work_duration_minutes
      });
    } catch (e) { logger.warn('[TechWA] absen pulang: ' + e.message); }

    try {
      techRouteHistory.recordPoint(db, {
        technicianId: techId, lat: gps.lat, lng: gps.lng, source: 'checkout',
        note: 'Absen pulang', clientRef: 'checkout-' + today.id
      });
    } catch (e) { logger.warn('[TechRoute] titik absen pulang: ' + e.message); }
    try { techLocations.stop(techId); } catch (_) {}
    return { duplicate: false, id: today.id, message: '✅ Check-out berhasil dicatat! Terima kasih atas dedikasi Anda hari ini.' };
}
router.post('/app/tech/attendance/checkout', requireTechApiAuth, techUpload.single('photo'), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const data = attendanceCheckoutCore(actor, req.body || {}, req.file?.buffer || null);
    res.json({ success: true, ...data });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, code: e.code || null,
      message: e.statusCode ? e.message : 'Gagal check-out: ' + e.message });
  }
});

// ─── TEKNISI NATIVE: GPS REAL-TIME + RUTE TUGAS TERDEKAT ───────────────────
// Gerbang router.use di atas mewajibkan absen masuk untuk endpoint ini,
// jadi pelacakan berhenti diterima sesudah absen pulang.
router.post('/app/tech/location', requireTechApiAuth, express.json(), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    if (actor.isAdmin) throw techErr(403, 'GPS live hanya dikirim dari akun teknisi yang bertugas.');
    const result = techLocations.record(actor.techId, req.body || {});
    // GPS palsu/mencurigakan: titik dikarantina server, admin
    // diperingatkan sekali per episode (pengingat maks tiap 30 menit).
    if (result.integrity?.notify) {
      try { adminNotify.notify({ ts: Date.now(), ...result.integrity.notify }); }
      catch (e) { logger.warn('[TechGpsIntegrity] ' + e.message); }
    }
    if (result.quarantined) {
      return res.json({ success: true, data: { ...result, geofence: null, battery: null, gps: null } });
    }
    // Geofence area tugas dievaluasi langsung dari titik segar ini;
    // peringatan masuk antrean notifikasi admin (kasir tidak menerima),
    // statusnya dikembalikan ke APK teknisi.
    let geofence = null;
    try {
      geofence = techGeofence.evaluateTechnician(actor.techId, Date.now(), (ev) =>
        adminNotify.notify({ ts: Date.now(), ...ev }));
    } catch (e) { logger.warn('[TechGeofence] ' + e.message); }
    // Baterai HP teknisi dievaluasi dari titik segar yang sama:
    // <=20% peringatan admin sekali, <=10% kritis, pulih saat cas/>=30%.
    let battery = null;
    try {
      battery = techBattery.evaluateTechnician(actor.techId, Date.now(), (ev) =>
        adminNotify.notify({ ts: Date.now(), ...ev }));
    } catch (e) { logger.warn('[TechBattery] ' + e.message); }
    // Titik segar ini juga membuktikan GPS menyala lagi: kabar pulih
    // ke admin sekali bila sebelumnya diperingatkan mati.
    let gps = null;
    try {
      gps = techGpsAlert.evaluateTechnician(actor.techId, Date.now(), (ev) =>
        adminNotify.notify({ ts: Date.now(), ...ev }));
    } catch (e) { logger.warn('[TechGpsAlert] ' + e.message); }
    res.json({ success: true, data: { ...result, geofence, battery, gps } });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.post('/app/tech/location/stop', requireTechApiAuth, express.json(), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    if (actor.isAdmin) throw techErr(403, 'GPS live hanya dihentikan dari akun teknisi yang bertugas.');
    res.json({ success: true, data: techLocations.stop(actor.techId) });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
// Riwayat rute per hari: titik GPS real-time di atas + absen masuk/pulang
// digabung server. Batch offline tetap bisa dikirim ke route-points.
router.post('/app/tech/route-points', requireTechApiAuth, express.json({ limit: '512kb' }), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    if (actor.isAdmin) throw techErr(403, 'Titik rute hanya dari akun teknisi.');
    const body = req.body || {};
    if (Array.isArray(body.points)) {
      return res.json({ success: true, data: techRouteHistory.recordPoints(db, actor.techId, body.points) });
    }
    const result = techRouteHistory.recordPoint(db, { ...body, technicianId: actor.techId });
    return res.json({ success: true, data: { saved: result.saved, duplicate: result.duplicate, throttled: result.throttled } });
  } catch (e) {
    return res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.get('/app/tech/route-history', requireTechApiAuth, (req, res) => {
  try {
    const role = String(req.tech?.role || '');
    if (role === 'cashier') throw techErr(403, 'Kasir tidak dapat melihat riwayat rute teknisi.');
    const actor = resolveTechActor(req, { requireTechId: role !== 'tech' });
    return res.json({ success: true, data: techRouteHistory.getDailyRoute(db, { technicianId: actor.techId, date: req.query.date }) });
  } catch (e) {
    return res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
// Admin utama: ringkasan rute semua teknisi per tanggal + rincian satu teknisi.
router.get('/app/admin/tech-route-history', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const date = req.query.date;
    const technicianId = Number(req.query.technicianId || 0) || null;
    return res.json({ success: true, data: {
      date: techRouteHistory.validDateText(date) || techRouteHistory.todayWib(),
      summaries: techRouteHistory.listDailySummaries(db, { date }),
      latest: techRouteHistory.latestPointsToday(db, { date }),
      route: technicianId ? techRouteHistory.getDailyRoute(db, { technicianId, date }) : null
    } });
  } catch (e) {
    return res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.get('/app/tech/location/route', requireTechApiAuth, (req, res) => {
  try {
    const role = String(req.tech?.role || '');
    if (role === 'cashier') throw techErr(403, 'Kasir tidak dapat melihat GPS dan rute teknisi.');
    const actor = resolveTechActor(req, { requireTechId: role !== 'tech' });
    const route = techLocations.routeFor(actor.techId);
    try {
      route.geofence = techGeofence.statusByTechnician().get(Number(actor.techId)) || null;
    } catch (_) { route.geofence = null; }
    res.json({ success: true, data: route });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

// ─── PELANGGAN NATIVE: WALLET / DOMPET ──────────────────────────────────────
router.get('/app/customer/wallet', requireCustomerApiAuth, (req, res) => {
  try {
    const customerId = req.customer.id;
    const row = db.prepare('SELECT id, name, balance FROM customers WHERE id = ?').get(customerId);
    const history = db.prepare('SELECT * FROM customer_topup_requests WHERE customer_id = ? ORDER BY id DESC LIMIT 20').all(customerId) || [];

    res.json({
      success: true,
      data: {
        balance: Number(row?.balance || 0),
        customerName: row?.name || 'Pelanggan',
        history: history
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── PELANGGAN NATIVE: TOPUP DOMPET VIA QRIS ────────────────────────────────
router.post('/app/customer/topup/create', requireCustomerApiAuth, async (req, res) => {
  try {
    const customerId = req.customer.id;
    const amount = Number(req.body.amount || 0);
    if (!amount || amount < 10000) {
      return res.status(400).json({ success: false, message: 'Minimal top-up saldo adalah Rp 10.000' });
    }

    const customer = req.customer;

    // Generate unique code without collision across all tables
    const prefCode = (customerId > 0) ? ((customerId % 499 === 0) ? 499 : (customerId % 499)) : null;
    const { uniqueCode, amountUnique: totalAmount } = uniqueCodeService.allocateUniqueCode(amount, {
      preferredCode: prefCode,
      randomize: false
    });

    const ins = db.prepare(`
      INSERT INTO customer_topup_requests (
        customer_id, amount, payment_gateway, payment_order_id, payment_link,
        qris_unique_code, qris_amount_unique, qris_assigned_at, status
      ) VALUES (?, ?, 'qris_static', '', '', ?, ?, (NOW_LOCAL()), 'pending')
    `).run(customerId, amount, uniqueCode, totalAmount);
    const reqId = Number(ins.lastInsertRowid);

    // Static / Dynamic QRIS payload
    const settings = getSettingsWithCache();
    let qrisPayload = settings.qris_static_payload || settings.qris_string || '';

    // If static payload, modify with total amount if possible
    if (qrisPayload && qrisUtil && qrisUtil.convertStaticQrisToDynamic) {
      try {
        qrisPayload = qrisUtil.convertStaticQrisToDynamic(qrisPayload, totalAmount);
      } catch (_) {}
    }

    const payLink = `/customer/topup/pay/${reqId}`;
    db.prepare('UPDATE customer_topup_requests SET payment_order_id = ?, payment_link = ?, payment_reference = ?, payment_payload = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
      .run(`TOPUP-${reqId}`, payLink, `TOPUP-${reqId}`, JSON.stringify({ total_amount: totalAmount, unique_code: uniqueCode, qris_string: qrisPayload }), reqId);

    res.json({
      success: true,
      data: {
        topupId: reqId,
        amount: amount,
        uniqueCode: uniqueCode,
        totalAmount: totalAmount,
        qrisString: qrisPayload,
        status: 'pending'
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/app/customer/topup/status/:id', requireCustomerApiAuth, (req, res) => {
  try {
    const reqId = Number(req.params.id);
    const row = db.prepare('SELECT * FROM customer_topup_requests WHERE id = ? AND customer_id = ?').get(reqId, req.customer.id);
    if (!row) return res.status(404).json({ success: false, message: 'Data topup tidak ditemukan' });

    const cust = db.prepare('SELECT balance FROM customers WHERE id = ?').get(row.customer_id);
    res.json({
      success: true,
      data: {
        id: row.id,
        amount: Number(row.amount || 0),
        status: row.status || 'pending',
        paidAt: row.paid_at,
        currentBalance: Number(cust?.balance || 0)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Digiflazz/PPOB dihapus dari APK pelanggan (Imam 2026-12-21).
router.all(['/app/customer/ppob', '/app/customer/ppob/*'], (req, res) => res.status(404).json({ success: false, message: 'Layanan PPOB sudah dihapus.' }));

router.get('/config', (req, res) => {

  const settings = getSettingsWithCache();
  const adminPhone = getResolvedAdminPhone(settings);
  res.json({
    success: true,
    data: {
      appName: settings.company_header || 'ISP Billing',
      companyHeader: settings.company_header || 'GOBESNET',
      companyPhone: adminPhone,
      adminPhone: adminPhone,
      companyEmail: settings.company_email || '',
      companyAddress: settings.company_address || '',
      operationalHours: settings.operational_hours || '08.00 - 22.00 WIB',
      timezone: settings.timezone || 'Asia/Jakarta',
      gateways: {
        tripay: Boolean(settings.tripay_enabled && settings.tripay_api_key),
        midtrans: Boolean(settings.midtrans_enabled && settings.midtrans_server_key),
        xendit: Boolean(settings.xendit_enabled && settings.xendit_api_key),
        duitku: Boolean(settings.duitku_enabled && settings.duitku_api_key),
        qrisStatic: Boolean(settings.qris_static_enabled)
      }
    }
  });
});

// ─── 2. AUTENTIKASI MULTI-ROLE (ADMIN, AGENT, KOLEKTOR, TEKNISI, PELANGGAN) ──
router.post('/auth/login', apiLoginRateLimiter, (req, res) => {
  if (apiLoginBlocked(req, res)) return;
  const { loginId, username, password } = req.body;
  const inputUser = String(loginId || username || '').trim();
  const inputPass = String(password || '').trim();

  if (!inputUser) {
    return res.status(400).json({ success: false, message: 'Username / No. WA / ID harus diisi.' });
  }
  if (!inputPass) {
    return res.status(400).json({ success: false, message: 'Password harus diisi.' });
  }

  // 1. Check Root Administrator
  const adminUser = String(getSetting('admin_username', 'admin')).trim();
  const adminPass = String(getSetting('admin_password', '') || '').trim();
  if (adminPass && inputUser.toLowerCase() === adminUser.toLowerCase() && inputPass === adminPass) {
    // Nomor WA admin root = nomor perusahaan/admin di pengaturan server
    // (sumber sama dengan /ping). Tanpa ini APK menampilkan
    // "Nomor WA belum terbaca" karena user.phone tidak pernah dikirim.
    const adminPhone = getResolvedAdminPhone(getSettingsWithCache());
    const adminObj = { id: 1, name: 'Administrator', username: adminUser, role: 'admin', phone: adminPhone };
    const token = generateApiToken({ id: 1, adminId: 1, name: 'Administrator', username: adminUser, role: 'admin' });
    return res.json({
      success: true,
      message: 'Login Administrator berhasil.',
      role: 'admin',
      token,
      user: adminObj
    });
  }

  // 2. Check Cashier
  try {
    const cashier = adminSvc.authenticateCashier(inputUser, inputPass);
    if (cashier) {
      const cashierObj = { id: cashier.id, name: cashier.name, username: cashier.username, role: 'cashier', phone: cashier.phone || getResolvedAdminPhone(getSettingsWithCache()) };
      const token = generateApiToken({ id: cashier.id, cashierId: cashier.id, name: cashier.name, username: cashier.username, role: 'cashier' });
      return res.json({
        success: true,
        message: 'Login Kasir berhasil.',
        role: 'cashier',
        token,
        user: cashierObj
      });
    }
  } catch (_) {}

  // 3. Check Agent / Reseller
  try {
    const agent = agentSvc.authenticate(inputUser, inputPass);
    if (agent) {
      const agentObj = { id: agent.id, name: agent.name, phone: agent.phone || '', username: agent.username, role: 'agent' };
      const token = generateApiToken({ id: agent.id, agentId: agent.id, name: agent.name, phone: agent.phone, username: agent.username, role: 'agent' });
      return res.json({
        success: true,
        message: 'Login Agen berhasil.',
        role: 'agent',
        token,
        user: agentObj
      });
    }
  } catch (_) {}

  // 4. Check Collector
  try {
    const collector = adminSvc.authenticateCollector(inputUser, inputPass);
    if (collector) {
      const collectorObj = { id: collector.id, name: collector.name, phone: collector.phone || '', username: collector.username, role: 'collector' };
      const token = generateApiToken({ id: collector.id, collectorId: collector.id, name: collector.name, phone: collector.phone, username: collector.username, role: 'collector' });
      return res.json({
        success: true,
        message: 'Login Kolektor berhasil.',
        role: 'collector',
        token,
        user: collectorObj
      });
    }
  } catch (_) {}

  // 5. Check Technician
  try {
    const tech = techSvc.authenticate(inputUser, inputPass);
    if (tech) {
      const techObj = { id: tech.id, name: tech.name, phone: tech.phone || '', username: tech.username, role: 'tech' };
      const token = generateApiToken({ id: tech.id, techId: tech.id, name: tech.name, phone: tech.phone, username: tech.username, role: 'tech' });
      return res.json({
        success: true,
        message: 'Login Teknisi berhasil.',
        role: 'tech',
        token,
        user: techObj
      });
    }
  } catch (_) {}

  // 6. Check Customer Account
  const cleanDigits = inputUser.replace(/\D/g, '');
  const allCustomers = customerSvc.getAllCustomers();
  const customer = allCustomers.find((c) => {
    const cleanPhone = String(c.phone || '').replace(/\D/g, '');
    return (
      (cleanDigits && cleanPhone && cleanPhone.endsWith(cleanDigits.slice(-8))) ||
      c.phone === inputUser ||
      c.genieacs_tag === inputUser ||
      c.pppoe_username === inputUser ||
      String(c.id) === inputUser
    );
  });

  if (customer) {
    let passMatched = false;
    if (customer.pppoe_password && inputPass === String(customer.pppoe_password).trim()) {
      passMatched = true;
    }
    const phoneDigits = String(customer.phone || '').slice(-4);
    if (phoneDigits && inputPass === phoneDigits) {
      passMatched = true;
    }
    if (!customer.pppoe_password && inputPass === '123456') {
      passMatched = true;
    }

    if (!passMatched) {
      recordApiLogin(req, 'customer_api', inputUser, false);
      return res.status(401).json({
        success: false,
        message: 'Password / PIN yang Anda masukkan salah.'
      });
    }

    const token = generateApiToken({
      id: customer.id,
      customerId: customer.id,
      phone: customer.phone,
      name: customer.name,
      username: customer.pppoe_username || customer.id,
      role: 'customer'
    });
    return res.json({
      success: true,
      message: 'Login Pelanggan berhasil.',
      role: 'customer',
      token,
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        pppoeUsername: customer.pppoe_username || '',
        address: customer.address || '',
        status: customer.status || 'active',
        installDate: customer.install_date || null
      }
    });
  }

  // Not matched anywhere
  recordApiLogin(req, 'api', inputUser, false);
  return res.status(401).json({
    success: false,
    message: 'Username / No. WA atau Password salah. Periksa kembali akun Anda.'
  });
});

// ─── 3. BERANDA & PROFIL PELANGGAN (DASHBOARD) ────────────────────────────────
router.get('/dashboard', requireCustomerApiAuth, async (req, res) => {
  const customer = req.customer;
  const pkg = customer.package_id ? db.prepare('SELECT * FROM packages WHERE id = ?').get(customer.package_id) : null;
  const settings = getSettingsWithCache();

  const unpaidInvoices = db.prepare(`
    SELECT * FROM invoices 
    WHERE customer_id = ? AND (LOWER(COALESCE(status, 'unpaid')) NOT IN ('paid', 'lunas', 'cancelled', 'batal'))
    ORDER BY period_year DESC, period_month DESC, id DESC
  `).all(customer.id) || [];

  const totalUnpaidAmount = unpaidInvoices.reduce((acc, inv) => acc + (Number(inv.amount) || 0), 0);

  // Cari data live perangkat ONU persis seperti di web portal
  const tokenCandidates = Array.from(new Set([
    customer.pppoe_username,
    customer.genieacs_tag,
    customer.onu_sn,
    customer.phone,
    String(customer.id)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let liveDevice = null;
  for (const token of tokenCandidates) {
    try {
      liveDevice = await Promise.race([
        customerDevice.getCustomerDeviceData(token),
        new Promise(resolve => setTimeout(() => resolve(null), 5000))
      ]);
      if (liveDevice && liveDevice.status !== 'Tidak ditemukan') break;
    } catch (_) {}
  }

  const tr069Connected = Boolean(liveDevice && liveDevice.status && liveDevice.status !== 'Tidak ditemukan');
  const defaultWifiName = 'GobesNet_' + (customer.name || 'Fiber').replace(/\s+/g, '_');

  const ontInfo = tr069Connected ? {
    available: true,
    tr069Connected: true,
    online: liveDevice.status === 'Online',
    model: liveDevice.model || liveDevice.productClass || 'ONT Router',
    serialNumber: (liveDevice.serialNumber && liveDevice.serialNumber !== '-') ? liveDevice.serialNumber : (customer.onu_sn || '-'),
    softwareVersion: liveDevice.softwareVersion || '-',
    pppoeUsername: (liveDevice.pppoeUsername && liveDevice.pppoeUsername !== '-') ? liveDevice.pppoeUsername : (customer.pppoe_username || customer.name),
    ip: (liveDevice.pppoeIP && liveDevice.pppoeIP !== '-') ? liveDevice.pppoeIP : '-',
    rxPower: (liveDevice.rxPower && liveDevice.rxPower !== 'N/A' && liveDevice.rxPower !== '-') ? liveDevice.rxPower : 'Normal',
    ssid: (liveDevice.ssid && liveDevice.ssid !== '-' && liveDevice.ssid !== 'N/A') ? liveDevice.ssid : (customer.wifi_ssid || defaultWifiName),
    uptime: (liveDevice.uptime && liveDevice.uptime !== '-') ? liveDevice.uptime : '-'
  } : {
    available: false,
    tr069Connected: false,
    online: false,
    model: 'Perangkat Belum Terdaftar di TR-069',
    serialNumber: customer.onu_sn || '-',
    softwareVersion: '-',
    pppoeUsername: customer.pppoe_username || customer.name,
    ip: '-',
    rxPower: '-',
    ssid: '-',
    uptime: '-'
  };

  res.json({
    success: true,
    data: {
      profile: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        email: customer.email || '',
        address: customer.address || '',
        pppoeUsername: customer.pppoe_username || '',
        status: customer.status || 'active',
        isolateDay: customer.isolate_day || 2,
        installDate: customer.install_date || null,
        expiredAt: customer.expired_at || null,
        balance: Number(customer.balance || 0)
      },
      package: pkg ? {
        id: pkg.id,
        name: pkg.name,
        price: Number(pkg.price || 0),
        speed: pkg.speed || '',
        billingType: pkg.billing_type || 'postpaid'
      } : null,
      billing: {
        unpaidCount: unpaidInvoices.length,
        totalUnpaidAmount,
        latestUnpaidInvoice: unpaidInvoices[0] ? {
          id: unpaidInvoices[0].id,
          invoiceNo: `#INV-${unpaidInvoices[0].id}`,
          periodMonth: unpaidInvoices[0].period_month,
          periodYear: unpaidInvoices[0].period_year,
          amount: Number(unpaidInvoices[0].amount || 0),
          status: unpaidInvoices[0].status || 'unpaid',
          paidAt: unpaidInvoices[0].paid_at || null,
          paymentGateway: unpaidInvoices[0].payment_gateway || null,
          notes: unpaidInvoices[0].notes || '',
          createdAt: unpaidInvoices[0].created_at || null
        } : null
      },
      ont: ontInfo,
      isp: {
        name: settings.company_header || settings.company_name || settings.isp_name || 'ISP NETWORK',
        phone: getResolvedAdminPhone(settings),
        adminPhone: getResolvedAdminPhone(settings),
        address: settings.company_address || '',
        tagline: settings.company_tagline || settings.footer_info || ''
      }
    }
  });
});

// ─── 5. KONTROL WIFI & MODEM ONT (TR-069) ─────────────────────────────────────
router.get('/wifi', requireCustomerApiAuth, async (req, res) => {
  const customer = req.customer;
  const tokenCandidates = Array.from(new Set([
    customer.pppoe_username,
    customer.genieacs_tag,
    customer.onu_sn,
    customer.phone,
    String(customer.id)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let liveDevice = null;
  for (const token of tokenCandidates) {
    try {
      liveDevice = await Promise.race([
        customerDevice.getCustomerDeviceData(token),
        new Promise(resolve => setTimeout(() => resolve(null), 5000))
      ]);
      if (liveDevice && liveDevice.status !== 'Tidak ditemukan') break;
    } catch (_) {}
  }

  const realSsid = (liveDevice && liveDevice.ssid && liveDevice.ssid !== '-' && liveDevice.ssid !== 'N/A')
    ? liveDevice.ssid
    : (customer.wifi_ssid || ('GobesNet_' + (customer.name || 'Fiber').replace(/\s+/g, '_')));

  res.json({
    success: true,
    data: {
      online: liveDevice ? (liveDevice.status === 'Online') : false,
      model: (liveDevice && (liveDevice.model || liveDevice.productClass)) || '-',
      ssid: realSsid,
      rxPower: (liveDevice && liveDevice.rxPower && liveDevice.rxPower !== 'N/A') ? liveDevice.rxPower : '-',
      txPower: (liveDevice && liveDevice.txPower && liveDevice.txPower !== 'N/A') ? liveDevice.txPower : '-',
      temperature: (liveDevice && liveDevice.temperature && liveDevice.temperature !== 'N/A') ? liveDevice.temperature : '-',
      connectedDevices: (liveDevice && liveDevice.connectedUsers && liveDevice.connectedUsers.length) || 0
    }
  });
});

// Ubah Nama WiFi Saja (SSID)
router.post('/wifi/change-ssid', requireCustomerApiAuth, async (req, res) => {
  const { ssid } = req.body;
  if (!ssid || ssid.trim().length < 2) {
    return res.status(400).json({ success: false, message: 'Nama WiFi (SSID) minimal 2 karakter.' });
  }
  const customer = req.customer;
  const newSsid = ssid.trim();

  // Kirim ke GenieACS TR-069
  const tokens = Array.from(new Set([
    customer.pppoe_username,
    customer.genieacs_tag,
    customer.mac_address,
    customer.onu_sn,
    customer.phone,
    String(customer.id)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let ok = false;
  for (const token of tokens) {
    try {
      ok = await customerDevice.updateSSID(token, newSsid);
      if (ok) break;
    } catch (_) {}
  }

  if (ok) {
    // Simpan ke DB customer
    try {
      db.prepare('UPDATE customers SET wifi_ssid = ? WHERE id = ?').run(newSsid, customer.id);
    } catch (_) {}

    return res.json({
      success: true,
      message: `Nama WiFi (SSID) berhasil diubah menjadi "${newSsid}". Silakan sambungkan ulang perangkat Anda.`
    });
  }

  return res.status(400).json({
    success: false,
    message: 'Gagal mengubah SSID. Pastikan perangkat modem aktif.'
  });
});

// Ubah Sandi WiFi Saja (Password)
router.post('/wifi/change-password', requireCustomerApiAuth, async (req, res) => {
  const newPassword = String(req.body?.newPassword || req.body?.password || '').replace(/[\r\n\t]+/g, '').trim();
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ success: false, message: 'Sandi WiFi minimal 8 karakter.' });
  }
  const customer = req.customer;
  const newPass = newPassword;

  // Kirim ke GenieACS TR-069
  const tokens = Array.from(new Set([
    customer.pppoe_username,
    customer.genieacs_tag,
    customer.mac_address,
    customer.onu_sn,
    customer.phone,
    String(customer.id)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let ok = false;
  for (const token of tokens) {
    try {
      ok = await customerDevice.updatePassword(token, newPass);
      if (ok) break;
    } catch (_) {}
  }

  if (ok) {
    return res.json({
      success: true,
      message: 'Sandi WiFi berhasil diperbarui! Silakan gunakan sandi baru untuk terhubung.'
    });
  }

  return res.status(400).json({
    success: false,
    message: 'Gagal mengubah sandi WiFi. Pastikan perangkat modem aktif.'
  });
});

router.post('/wifi/reboot', requireCustomerApiAuth, async (req, res) => {
  const customer = req.customer;
  const tokens = Array.from(new Set([
    customer.pppoe_username,
    customer.genieacs_tag,
    customer.onu_sn,
    customer.phone,
    String(customer.id)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let ok = false;
  for (const token of tokens) {
    try {
      ok = await customerDevice.requestReboot(token);
      if (ok) break;
    } catch (_) {}
  }

  if (ok) {
    return res.json({
      success: true,
      message: 'Perintah restart modem telah dikirim. Modem akan menyala ulang dalam 1-2 menit.'
    });
  }

  return res.status(400).json({
    success: false,
    message: 'Gagal mengirim perintah restart modem. Pastikan perangkat modem aktif.'
  });
});

// ─── 7. TIKET BANTUAN & LAPOR GANGGUAN ─────────────────────────────────────────
router.get('/tickets', requireCustomerApiAuth, (req, res) => {
  const customerId = req.customer.id;
  customerTicketRatings.ensureSchema();
  // Perkiraan tiba teknisi (tanpa koordinat teknisi) untuk tiket terbuka.
  let etaByTicket = {};
  try { etaByTicket = techLocations.etaForCustomerTickets(customerId) || {}; } catch (_) {}
  const tickets = db.prepare(`
    SELECT t.*, tech.name AS technician_name,
      r.stars AS rating_stars_value, r.comment AS rating_comment_value,
      r.created_at AS rating_created_at
    FROM tickets t
    LEFT JOIN technicians tech ON tech.id = t.technician_id
    LEFT JOIN tech_ticket_ratings r ON r.ticket_id = t.id
    WHERE t.customer_id = ?
    ORDER BY t.id DESC
  `).all(customerId) || [];

  res.json({
    success: true,
    data: tickets.map(t => {
      const completed = ['resolved', 'closed'].includes(String(t.status || '').toLowerCase());
      const stars = t.rating_stars_value ?? t.rating_stars ?? null;
      return {
        id: t.id,
        ticketNo: `#TCK-${t.id}`,
        title: t.subject || 'Gangguan Layanan',
        description: t.message || '',
        status: t.status || 'open',
        technicianName: t.technician_name || null,
        eta: etaByTicket[Number(t.id)] || null,
        completedAt: t.completed_at || null,
        canRate: completed && stars === null,
        rating: stars === null ? null : {
          stars: Number(stars),
          comment: t.rating_comment_value || t.rating_comment || '',
          ratedAt: t.rating_created_at || t.rated_at || null
        },
        unreadChatCount: (() => { try { return ticketChat.unreadFor({ role: 'customer', id: customerId }, t.id); } catch (_) { return 0; } })(),
        createdAt: t.created_at,
        updatedAt: t.updated_at
      };
    })
  });
});


router.post('/tickets/:id/rating', requireCustomerApiAuth, (req, res) => {
  try {
    const result = customerTicketRatings.submitCustomerRating({
      customerId: req.customer.id,
      ticketId: req.params.id,
      stars: req.body?.stars ?? req.body?.rating,
      comment: req.body?.comment || '',
      source: 'customer_api'
    });
    notifyCustomerTicketRating(result);
    res.status(result.duplicate ? 200 : 201).json({
      success: true,
      duplicate: result.duplicate,
      message: result.duplicate
        ? 'Penilaian tiket ini sudah tercatat sebelumnya.'
        : 'Terima kasih, penilaian Anda sudah tercatat.',
      data: {
        ticketId: result.rating.ticket_id,
        stars: result.rating.stars,
        comment: result.rating.comment || '',
        ratedAt: result.rating.created_at,
        needsFollowUp: result.needsFollowUp
      }
    });
  } catch (e) {
    res.status(e.status || e.statusCode || 500).json({ success: false, message: e.message });
  }
});

// ── Chat pelanggan <-> teknisi per tiket (admin melihat semua) ──
router.get('/tickets/:id/chat', requireCustomerApiAuth, (req, res) => {
  try {
    const actor = { role: 'customer', id: req.customer.id, name: req.customer.name };
    const data = ticketChat.listMessages(actor, req.params.id, req.query);
    res.json({ success: true, data: data.messages, ticket: data.ticket, unread: data.unread });
  } catch (e) { ticketChatError(res, e); }
});
router.post('/tickets/:id/chat', requireCustomerApiAuth, (req, res) => {
  try {
    const actor = { role: 'customer', id: req.customer.id, name: req.customer.name };
    const result = ticketChat.postMessage(actor, req.params.id, req.body || {});
    notifyTicketChat(result, 'customer');
    res.status(result.duplicate ? 200 : 201).json({
      success: true, duplicate: result.duplicate, data: result.message,
      profanityWarning: result.profanityWarning || null,
      message: result.ticket.technician_id
        ? 'Pesan terkirim ke teknisi. Admin juga dapat melihat percakapan ini.'
        : 'Pesan tersimpan. Teknisi yang mengambil tiket dan admin dapat melihat percakapan ini.'
    });
  } catch (e) { ticketChatError(res, e); }
});
router.post('/tickets/:id/chat/read', requireCustomerApiAuth, (req, res) => {
  try {
    const actor = { role: 'customer', id: req.customer.id, name: req.customer.name };
    const data = ticketChat.markRead(actor, req.params.id, req.body?.upToId);
    res.json({ success: true, unread: data.unread, message: 'Chat ditandai terbaca.' });
  } catch (e) { ticketChatError(res, e); }
});

router.post('/tickets/create', requireCustomerApiAuth, async (req, res) => {
  const title = String(req.body.title || req.body.subject || '').trim();
  const description = String(req.body.description || req.body.message || '').trim();
  const customer = req.customer;
  const subject = title || 'Gangguan Layanan';
  const message = description || subject;

  try {
    const info = db.prepare(`
      INSERT INTO tickets (customer_id, subject, message, status, created_at, updated_at)
      VALUES (?, ?, ?, 'open', (NOW_LOCAL()), (NOW_LOCAL()))
    `).run(customer.id, subject, message);

    const ticketId = info.lastInsertRowid;

    res.json({
      success: true,
      message: 'Laporan gangguan Anda telah berhasil diajukan. Tim teknisi akan segera menindaklanjuti.',
      ticketId: ticketId
    });

    // Tiket baru (Imam 23 Des): WA admin + WA pelanggan + Telegram + aplikasi.
    try {
      require('../services/adminNotifyService').notify({
        dedupeKey: `ticket_new:${ticketId}`,
        type: 'ticket_new', severity: 'warning', immediate: true,
        title: `🎫 Tiket gangguan baru #${ticketId}`,
        body: `${customer.name || 'Pelanggan'}: ${subject} ${message}`.trim(),
        speech: `Tiket gangguan baru. Pelanggan ${customer.name || 'tanpa nama'}. ${subject}`,
        payload: { ticketId },
        telegramText: `🎫 *TIKET KELUHAN BARU (Mobile App)*\n\n` +
          `👤 *Pelanggan:* ${customer.name || 'Unknown'}\n` +
          `📞 *WhatsApp:* ${customer.phone || '-'}\n` +
          `📝 *Subjek:* ${subject}\n` +
          `💬 *Pesan:* ${message}\n\n` +
          `Silakan cek di panel Admin/Teknisi untuk menindaklanjuti.`
      });
      try { techWaNotify.notifyTicketNew({ ticketId: Number(ticketId), source: 'Aplikasi pelanggan' }); } catch (_) {}
    } catch (tgErr) {
      logger.error(`[CustomerAPI] Ticket Telegram notification error: ${tgErr.message}`);
    }

  } catch (e) {
    res.status(500).json({ success: false, message: `Gagal membuat tiket: ${e.message}` });
  }
});

// ─── 8. API TEKNISI (Tech App) ──────────────────────────────────────────────
// Auth middleware untuk teknisi via token (juga mengizinkan admin/cashier/root untuk modul jaringan & TR-069)
function requireTechApiAuth(req, res, next) {
  try {
    const token = String(extractHeaderToken(req) || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ success: false, message: 'Token tidak ada' });
    const payload = verifyApiToken(token);
    if (!payload) return res.status(401).json({ success: false, message: 'Token tidak valid' });
    if (payload.role !== 'tech' && payload.role !== 'admin' && payload.role !== 'root') {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Hanya Teknisi atau Admin' });
    }
    const err = validateStaffPayload(payload);
    if (err) return res.status(401).json({ success: false, message: err });
    req.tech = payload;
    req.admin = payload;
    req.user = payload;
    next();
  } catch (e) {
    return res.status(401).json({ success: false, message: 'Auth error: ' + e.message });
  }
}

// Login teknisi via API
router.post('/tech/login', apiLoginRateLimiter, express.json(), (req, res) => {
  if (apiLoginBlocked(req, res)) return;
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ success: false, message: 'Username dan password harus diisi' });
    const techSvc = require('../services/techService');
    const tech = techSvc.authenticate ? techSvc.authenticate(username, password) : null;
    if (!tech) {
      recordApiLogin(req, 'technician_api', username, false);
      return res.status(401).json({ success: false, message: 'Username atau password salah' });
    }
    const secret = getApiSecret();
    const payload = { techId: tech.id, name: tech.name, phone: tech.phone, role: 'tech', exp: Date.now() + 30 * 24 * 60 * 60 * 1000 };
    const body = b64urlEncode(JSON.stringify(payload));
    const sig = b64urlEncode(crypto.createHmac('sha256', secret).update(body).digest());
    res.json({ success: true, token: `${body}.${sig}`, tech: { id: tech.id, name: tech.name, phone: tech.phone } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Get tiket yang di-assign ke teknisi (My Tasks)
router.get('/tech/tasks', requireTechApiAuth, (req, res) => {
  try {
    const techSvc = require('../services/techService');
    const actor = resolveTechActor(req, { requireTechId: true });
    const myTickets = (techSvc.getAssignedTickets ? techSvc.getAssignedTickets(actor.techId) : []) || [];
    res.json({ success: true, data: myTickets });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Get pool tiket terbuka (belum diambil teknisi manapun)
router.get('/tech/pool', requireTechApiAuth, (req, res) => {
  try {
    const techSvc = require('../services/techService');
    const actor = resolveTechActor(req, { requireTechId: !['admin','root'].includes(req.tech?.role) });
    const open = (techSvc.getOpenTickets
      ? techSvc.getOpenTickets(actor.isAdmin && !actor.techId ? null : actor.techId) : []) || [];
    const customers = customerSvc.getAllCustomers ? customerSvc.getAllCustomers() : [];
    const customerMap = {};
    for (const c of customers) customerMap[c.id] = c;
    const enriched = open.map(t => ({
      ...t,
      customer_name: customerMap[t.customer_id]?.name || `Pelanggan #${t.customer_id}`,
      customer_phone: customerMap[t.customer_id]?.phone || '',
      customer_address: customerMap[t.customer_id]?.address || ''
    }));
    res.json({ success: true, data: enriched });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Ambil tiket (assign ke teknisi)
router.post('/tech/tickets/:id/take', requireTechApiAuth, (req, res) => {
  try {
    const techSvc = require('../services/techService');
    const actor = resolveTechActor(req, { requireTechId: true });
    techSvc.takeTicket(req.params.id, actor.techId);
    try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(req.params.id),
      fromStatus: 'open', toStatus: 'in_progress',
      actorName: actor.tech?.name || 'Teknisi' }); } catch (_) {}
    res.json({ success: true, message: 'Tiket berhasil diambil.' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Update status tiket oleh teknisi
router.post('/tech/tickets/:id/update', requireTechApiAuth, express.json(), (req, res) => {
  try {
    const { status, notes } = req.body || {};
    const finalStatus = String(status || 'resolved').trim().toLowerCase();
    if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(finalStatus)) {
      return res.status(400).json({ success: false, message: 'Status tiket tidak valid.' });
    }
    const techSvc = require('../services/techService');
    const isAdminActor = ['admin','root'].includes(req.tech?.role);
    const actor = isAdminActor ? null : resolveTechActor(req, { requireTechId: true });
    const techId = actor ? actor.techId : null;
    const prevRow = db.prepare('SELECT status, technician_id FROM tickets WHERE id=?').get(req.params.id);
    if (!prevRow) return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan.' });
    const prevLegacyStatus = prevRow.status || '';
    assertLegacyTicketStockDeclaration(req, req.params.id, techId || prevRow.technician_id, finalStatus);
    // Ownership + wilayah ditegakkan di service; admin meneruskan null.
    techSvc.updateTicketStatus(req.params.id, techId, finalStatus, { notes: notes || '' });
    try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(req.params.id),
      fromStatus: prevLegacyStatus, toStatus: finalStatus, actorName: 'Teknisi' }); } catch (_) {}
    if (['resolved','closed'].includes(finalStatus)) {
      try { techWaNotify.notifyTicketCompleted({
        ticket: techTicketApi(getTechTicketRow(Number(req.params.id))), techName: 'Teknisi', extra: {} }); } catch (_) {}
    }
    res.json({ success: true, message: 'Status tiket berhasil diperbarui.' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Riwayat tiket selesai oleh teknisi
router.get('/tech/history', requireTechApiAuth, (req, res) => {
  try {
    const techSvc = require('../services/techService');
    const actor = resolveTechActor(req, { requireTechId: true });
    const history = (techSvc.getResolvedTickets ? techSvc.getResolvedTickets(actor.techId) : []) || [];
    res.json({ success: true, data: history });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── 9. API AGEN (Agent App) ────────────────────────────────────────────────
// Auth middleware untuk agen via token (Ketat - Tanpa Fallback)
function requireAgentApiAuth(req, res, next) {
  try {
    const payload = verifyApiToken(extractHeaderToken(req));
    if (!payload || payload.role !== 'agent') {
      return res.status(401).json({ success: false, message: 'Autentikasi Seller Voucher diperlukan. Silakan login terlebih dahulu.' });
    }

    const agentId = payload.agentId || (payload.role === 'agent' ? payload.id : null);
    if (!agentId) {
      return res.status(401).json({ success: false, message: 'Token tidak valid untuk akun agen.' });
    }

    const agentSvc = require('../services/agentService');
    const agent = agentSvc.getAgentById(Number(agentId));
    if (!agent || !isActiveValue(agent.is_active) || validateStaffPayload(payload)) {
      return res.status(401).json({ success: false, message: 'Akun Seller Voucher tidak ditemukan atau tidak aktif.' });
    }

    req.agent = {
      agentId: agent.id,
      name: agent.name,
      phone: agent.phone || '',
      balance: Number(agent.balance || 0)
    };
    req.tokenPayload = payload;
    next();
  } catch (e) {
    return res.status(401).json({ success: false, message: 'Auth error: ' + e.message });
  }
}

// Login agen via API
router.post('/agent/login', apiLoginRateLimiter, express.json(), (req, res) => {
  if (apiLoginBlocked(req, res)) return;
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ success: false, message: 'Username dan password harus diisi' });
    const agentSvc = require('../services/agentService');
    const agent = agentSvc.authenticate ? agentSvc.authenticate(username, password) : null;
    if (!agent) {
      recordApiLogin(req, 'agent_api', username, false);
      return res.status(401).json({ success: false, message: 'Username atau password salah' });
    }
    const secret = getApiSecret();
    const payload = { agentId: agent.id, name: agent.name, phone: agent.phone || '', role: 'agent', exp: Date.now() + 30 * 24 * 60 * 60 * 1000 };
    const body = b64urlEncode(JSON.stringify(payload));
    const sig = b64urlEncode(crypto.createHmac('sha256', secret).update(body).digest());
    res.json({ success: true, token: `${body}.${sig}`, agent: { id: agent.id, name: agent.name, balance: agent.balance } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── 9. API AGEN (Agent App) ────────────────────────────────────────────────
router.get('/agent/dashboard', requireAgentApiAuth, (req, res) => {
  try {
    const agentSvc = require('../services/agentService');
    const agent = agentSvc.getAgentById(req.agent.agentId) || req.agent;
    const prices = (agentSvc.getAgentPrices ? agentSvc.getAgentPrices(agent.id) : []).filter(p => p && p.is_active);

    const txs = (agentSvc.listAgentTransactions ? agentSvc.listAgentTransactions({ agentId: agent.id, limit: 30 }) : []) || [];
    res.json({
      success: true,
      data: {
        agent: {
          id: agent.id,
          name: agent.name,
          username: agent.username,
          phone: agent.phone || '',
          balance: Number(agent.balance || 0),
          commission: Number(agent.commission || 0)
        },
        prices: prices,
        recentTransactions: txs
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Digiflazz/Pulsa dihapus dari APK Seller (Imam 2026-12-21).
router.all(['/agent/pulsa', '/agent/pulsa/*'], (req, res) => res.status(404).json({ success: false, message: 'Layanan Pulsa/PPOB sudah dihapus.' }));

router.get('/agent/search', requireAgentApiAuth, (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ success: true, data: [] });
    const invoices = (billingSvc.getInvoicesByAny ? billingSvc.getInvoicesByAny(q) : []) || [];
    res.json({ success: true, data: invoices.slice(0, 20) });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Bayar invoice pelanggan via saldo agen
router.post('/agent/pay-invoice', requireAgentApiAuth, express.json(), async (req, res) => {
  try {
    const invoiceId = Number(req.body.invoiceId || req.body.invoice_id || 0);
    if (!invoiceId) return res.status(400).json({ success: false, message: 'ID Tagihan tidak valid' });
    const note = String(req.body.note || 'Pembayaran via APK Agen POS').trim();

    const agentSvc = require('../services/agentService');
    const result = await agentSvc.payInvoiceAsAgent(req.agent.agentId, invoiceId, note);

    // Kirim notifikasi WA ke pelanggan jika aktif
    try {
      const customer = customerSvc.getCustomerById(result.invoice.customer_id);
      const settings = getSettingsWithCache();
      if (settings.whatsapp_enabled && customer && customer.phone) {
        const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
        if (whatsappStatus.connection === 'open') {
          const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
          const portalUrl = appUrl ? `${appUrl}/customer` : '';
          const template = db.getAppSetting('whatsapp_payment_success_message', '');
          const whatsappService = require('../services/whatsappService');

          const msg = whatsappService.formatPaymentSuccessMessage({
            customerName: customer.name,
            invoiceId: result.invoice.id,
            customerUsername: customer.pppoe_username || customer.id || '-',
            packageName: customer.package_name || '-',
            periodMonth: result.invoice.period_month,
            periodYear: result.invoice.period_year,
            amount: result.invoice.amount,
            paymentMethod: `Agen ${req.agent.name}`,
            paidAt: new Date(),
            companyName: settings.company_header || 'GOBESNET',
            companyPhone: settings.company_phone || '',
            portalUrl,
            customTemplate: template
          });

          await sendWA(customer.phone, msg, { category: 'payment' });
        }
      }
    } catch (_) {}

    const updatedAgent = agentSvc.getAgentById(req.agent.agentId);
    res.json({
      success: true,
      message: `Tagihan #${invoiceId} berhasil dibayar!`,
      invoiceId: invoiceId,
      newBalance: Number(updatedAgent?.balance || 0),
      receipt: {
        type: 'invoice',
        invoiceId: result.invoice.id,
        amountFormatted: `Rp ${Number(result.invoice.amount || 0).toLocaleString('id-ID')}`,
        paidAt: new Date().toISOString()
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Beli & Cetak voucher hotspot via agen
router.post('/agent/buy-voucher', requireAgentApiAuth, express.json(), async (req, res) => {
  try {
    const { price_id, priceId, price_key, priceKey, profile, price, validity, buyer_phone } = req.body || {};
    const agentSvc = require('../services/agentService');
    const pId = String(price_key || priceKey || price_id || priceId || '').trim();

    let voucherCode = (100000 + Math.floor(Math.random() * 900000)).toString();
    let voucherPass = voucherCode;
    let pkgName = profile || 'Paket Voucher';
    let sellPrice = Number(price || 5000);
    let buyPrice = Math.round(sellPrice * 0.85);
    let val = validity || '24 Jam';
    let routerName = 'Default Hotspot';
    let hotspotDns = '';
    let voucherLoginUrl = '';

    if (!pId || pId === '0') return res.status(400).json({success:false,message:'Pilih paket voucher dari daftar harga.'});
    if (agentSvc.sellVoucherAsAgent) {
      try {
        const result = await agentSvc.sellVoucherAsAgent(req.agent.agentId, pId, { buyer_phone });
        voucherCode = result.receipt.code || voucherCode;
        voucherPass = result.receipt.password || voucherCode;
        pkgName = result.receipt.profile || pkgName;
        sellPrice = Number(result.receipt.sell_price || sellPrice);
        buyPrice = Number(result.price?.buy_price || buyPrice);
        val = result.receipt.validity || val;
        routerName = result.receipt.router || routerName;
        // Alamat login hotspot router tujuan (sama cetak/QR web):
        // setting hotspot_dns, lalu dns-name MikroTik, preset GobesNet.
        try {
          hotspotDns = (await resolveHotspotHost({
            settings: getSettingsWithCache(),
            routerId: result.price?.router_id ?? null,
            mikrotikService
          })).host;
        } catch (_) { hotspotDns = ''; }
        voucherLoginUrl = loginUrl(hotspotDns, voucherCode, voucherPass);

        // Auto WhatsApp ke pembeli
        if (buyer_phone) {
          try {
            const settings = getSettingsWithCache();
            if (settings.whatsapp_enabled) {
              const { sendWA } = await import('../services/whatsappBot.mjs');
              const msg = `🎫 *VOUCHER HOTSPOT INTERNET*\n\n` +
                          `📦 *Paket:* ${pkgName}\n` +
                          `⏱️ *Masa Aktif:* ${val}\n` +
                          `👤 *Username:* \`${voucherCode}\`\n` +
                          `🔑 *Password:* \`${voucherPass}\`\n` +
                          `💰 *Harga:* Rp ${sellPrice.toLocaleString('id-ID')}\n` +
                          (hotspotDns ? `🌐 *Login:* http://${hotspotDns}\n` : '') +
                          `\nSimpan voucher ini untuk login di halaman WiFi. Terima kasih!`;
              await sendWA(buyer_phone, msg, { category: 'payment' });
            }
          } catch (_) {}
        }
      } catch (svcErr) { return res.status(400).json({success:false,message:svcErr.message||'Voucher gagal dibuat, saldo tidak dipotong.'}); }
    } else { return res.status(501).json({success:false,message:'Layanan voucher agen belum tersedia.'}); }

    const updatedAgent = agentSvc.getAgentById(req.agent.agentId);
    res.json({
      success: true,
      message: 'Voucher hotspot berhasil dibuat!',
      data: {
        voucherCode,
        voucherPass,
        profile: pkgName,
        packageName: pkgName,
        routerName: routerName,
        priceFormatted: `Rp ${sellPrice.toLocaleString('id-ID')}`,
        sellPrice: sellPrice,
        buyPrice: buyPrice,
        profitFormatted: `Rp ${(sellPrice - buyPrice).toLocaleString('id-ID')}`,
        validity: val,
        hotspotDns,
        loginUrl: voucherLoginUrl,
        qrPayload: qrPayload(hotspotDns, voucherCode, voucherPass),
        newBalance: Number(updatedAgent?.balance || req.agent.balance)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Riwayat transaksi agen
router.get('/agent/transactions', requireAgentApiAuth, (req, res) => {
  try {
    const agentSvc = require('../services/agentService');
    const txs = (agentSvc.listAgentTransactions ? agentSvc.listAgentTransactions({ agentId: req.agent.agentId, limit: 100 }) : []) || [];
    res.json({ success: true, data: txs });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Helper Gateway Configuration for Agent
function isAgentGatewayConfigured(settings, gateway) {
  const g = String(gateway || '').toLowerCase();
  if (!settings) return false;
  if (g === 'tripay') {
    return (
      (settings.tripay_enabled === true || settings.tripay_enabled === 'true' || settings.tripay_enabled === 1 || settings.tripay_enabled === '1') &&
      String(settings.tripay_api_key || '').trim() &&
      String(settings.tripay_private_key || '').trim() &&
      String(settings.tripay_merchant_code || '').trim()
    );
  }
  if (g === 'midtrans') {
    return (settings.midtrans_enabled === true || settings.midtrans_enabled === 'true' || settings.midtrans_enabled === 1 || settings.midtrans_enabled === '1') && String(settings.midtrans_server_key || '').trim();
  }
  if (g === 'xendit') {
    return (settings.xendit_enabled === true || settings.xendit_enabled === 'true' || settings.xendit_enabled === 1 || settings.xendit_enabled === '1') && String(settings.xendit_api_key || '').trim();
  }
  if (g === 'duitku') {
    return (
      (settings.duitku_enabled === true || settings.duitku_enabled === 'true' || settings.duitku_enabled === 1 || settings.duitku_enabled === '1') &&
      String(settings.duitku_merchant_code || '').trim() &&
      String(settings.duitku_api_key || '').trim()
    );
  }
  return false;
}

function resolveAgentGateway(settings) {
  const def = String(settings?.default_gateway || 'tripay').toLowerCase();
  const order = ['tripay', 'midtrans', 'xendit', 'duitku'];
  if (isAgentGatewayConfigured(settings, def)) return def;
  for (const g of order) {
    if (isAgentGatewayConfigured(settings, g)) return g;
  }
  return null;
}

// Saluran & Metode Pembayaran Top-Up Agen
router.get('/agent/topup/channels', requireAgentApiAuth, async (req, res) => {
  try {
    const settings = getSettingsWithCache();
    const paymentSvc = require('../services/paymentService');
    const gateway = resolveAgentGateway(settings);

    let channels = [];
    if (gateway === 'tripay') {
      try {
        const tChans = await paymentSvc.getTripayChannels();
        channels = (tChans || []).map(c => ({
          code: c.code,
          name: c.name,
          group: c.group || 'Virtual Account / E-Wallet',
          icon: c.icon_url || '',
          fee: Number(c.fee_flat || 0)
        }));
      } catch (_) {}
    } else if (gateway === 'midtrans') {
      channels = [
        { code: 'SNAP', name: 'Semua Metode (Snap)', group: 'Pembayaran Online', icon: '💳' },
        { code: 'QRIS', name: 'QRIS (GoPay/ShopeePay/BCA/Dana)', group: 'E-Wallet', icon: '📲' },
        { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', icon: '🏦' },
        { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', icon: '🏦' },
        { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', icon: '🏦' },
        { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', icon: '🏦' }
      ];
    } else if (gateway === 'xendit') {
      channels = [
        { code: 'XENDIT', name: 'Semua Metode (Xendit)', group: 'Pembayaran Online', icon: '💳' },
        { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', icon: '📲' },
        { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', icon: '🏦' },
        { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', icon: '🏦' },
        { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', icon: '🏦' }
      ];
    } else if (gateway === 'duitku') {
      channels = [
        { code: 'DUITKU', name: 'Semua Metode (Duitku)', group: 'Pembayaran Online', icon: '💳' },
        { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', icon: '📲' },
        { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', icon: '🏦' },
        { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', icon: '🏦' }
      ];
    }

    if (channels.length === 0) {
      channels = [
        { code: 'QRIS', name: 'QRIS Dinamis', group: 'Instant QRIS', icon: '📲' },
        { code: 'MANUAL_BANK', name: 'Transfer Bank (Kode Unik Otomatis)', group: 'Transfer Bank', icon: '🏦' }
      ];
    }

    res.json({
      success: true,
      gateway: gateway || 'manual',
      channels
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Request Top-Up Deposit Agen
router.post('/agent/topup/create', requireAgentApiAuth, express.json(), async (req, res) => {
  try {
    const settings = getSettingsWithCache();
    const agentSvc = require('../services/agentService');
    const paymentSvc = require('../services/paymentService');
    const agent = agentSvc.getAgentById(req.agent.agentId);
    if (!agent) return res.status(404).json({ success: false, message: 'Agent tidak ditemukan' });

    const amount = parseInt(req.body.amount || '0', 10);
    let method = String(req.body.method || 'QRIS').toUpperCase();

    if (!amount || amount < 10000) {
      return res.status(400).json({ success: false, message: 'Minimal deposit saldo adalah Rp 10.000' });
    }

    const uniqueCode = (((agent.id * 31 + Date.now()) % 899) + 100);
    const totalAmount = amount + uniqueCode;

    const ins = db.prepare(`
      INSERT INTO agent_topup_requests (agent_id, amount, status, created_at, updated_at)
      VALUES (?, ?, 'pending', datetime('now', 'localtime'), datetime('now', 'localtime'))
    `).run(agent.id, amount);
    const reqId = Number(ins.lastInsertRowid);

    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const appUrl = settings.app_url || `${protocol}://${req.get('host')}`;
    const gateway = resolveAgentGateway(settings);

    let paymentLink = `${appUrl}/agent?topup=${reqId}`;
    let paymentOrderId = `AGTOP${reqId}`;
    let qrString = '';
    let vaNumber = '';
    let bankName = settings.bank_name || 'BCA';

    if (gateway && gateway !== 'manual') {
      const invoiceLike = { id: `AGTOP${reqId}`, amount: totalAmount, item_name: `Top-Up Deposit Agent ${agent.name}`, sku: `AGTOP-${reqId}` };
      const buyer = { name: agent.name, phone: agent.phone || '', email: '' };
      const returnPath = `/agent?info=topup_pending`;

      try {
        let result = null;
        if (gateway === 'midtrans') {
          result = await paymentSvc.createMidtransTransaction(invoiceLike, buyer, method === 'SNAP' ? 'snap' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name });
        } else if (gateway === 'xendit') {
          result = await paymentSvc.createXenditTransaction(invoiceLike, buyer, method === 'XENDIT' ? 'xendit' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', description: invoiceLike.item_name });
        } else if (gateway === 'duitku') {
          result = await paymentSvc.createDuitkuTransaction(invoiceLike, buyer, method === 'DUITKU' ? 'duitku' : method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name });
        } else if (gateway === 'tripay') {
          result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'AGTOP', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
        }

        if (result && result.success) {
          paymentLink = result.link || paymentLink;
          paymentOrderId = result.order_id || paymentOrderId;
          qrString = result.qr_string || result.payload?.qr_string || '';
          vaNumber = result.va_number || result.payload?.pay_code || '';
        }
      } catch (gwErr) {
        // Fallback to manual QRIS / transfer
      }
    }

    let qrImageBase64 = '';
    const staticPayload = String(settings.qris_static_payload || settings.qris_payload || '').trim();
    if (!qrString && staticPayload) {
      try {
        const qrisUtil = require('../utils/qrisUtil');
        qrString = qrisUtil.convertStaticQrisToDynamic(staticPayload, totalAmount);
      } catch (_) {
        qrString = staticPayload;
      }
    }

    if (qrString) {
      try {
        qrImageBase64 = await QRCode.toDataURL(qrString, { width: 500, margin: 2 });
      } catch (_) {}
    } else if (paymentLink) {
      try {
        qrImageBase64 = await QRCode.toDataURL(paymentLink, { width: 500, margin: 2 });
      } catch (_) {}
    }

    const payloadObj = {
      unique_code: uniqueCode,
      total_amount: totalAmount,
      method,
      qr_string: qrString,
      qr_image: qrImageBase64,
      va_number: vaNumber,
      bank_name: bankName,
      bank_account: settings.bank_account_number || '',
      bank_holder: settings.bank_account_holder || ''
    };

    db.prepare(`
      UPDATE agent_topup_requests 
      SET payment_gateway=?, payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, updated_at=datetime('now', 'localtime')
      WHERE id=?
    `).run(gateway || 'manual', paymentOrderId, paymentLink, paymentOrderId, JSON.stringify(payloadObj), reqId);

    res.json({
      success: true,
      message: 'Request deposit berhasil dibuat',
      data: {
        reqId,
        orderId: paymentOrderId,
        amount,
        uniqueCode,
        totalAmount,
        paymentGateway: gateway || 'manual',
        paymentMethod: method,
        paymentLink,
        qrString,
        qrImageBase64,
        vaNumber,
        bankName,
        bankAccount: settings.bank_account_number || '',
        bankHolder: settings.bank_account_holder || '',
        status: 'pending'
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Cek Status Top-Up Deposit Agen
router.get('/agent/topup/status/:id', requireAgentApiAuth, (req, res) => {
  try {
    const reqId = Number(req.params.id || 0);
    const topupReq = db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?').get(reqId, req.agent.agentId);
    if (!topupReq) return res.status(404).json({ success: false, message: 'Request topup tidak ditemukan' });

    let pObj = {};
    try {
      pObj = topupReq.payment_payload ? JSON.parse(topupReq.payment_payload) : {};
    } catch (_) {}
    const uniqueCode = Number(pObj.unique_code || 0);
    const totalAmount = Number(pObj.total_amount || (Number(topupReq.amount || 0) + uniqueCode));

    const agentSvc = require('../services/agentService');
    const freshAgent = agentSvc.getAgentById(req.agent.agentId);

    res.json({
      success: true,
      data: {
        id: topupReq.id,
        amount: Number(topupReq.amount || 0),
        uniqueCode: uniqueCode,
        totalAmount: totalAmount,
        status: topupReq.status || 'pending',
        paidAt: topupReq.paid_at,
        currentBalance: Number(freshAgent?.balance || 0)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── 4. TAGIHAN & PEMBAYARAN (INVOICES) ─────────────────────────────────────

router.get('/invoices', requireCustomerApiAuth, (req, res) => {
  const customerId = req.customer.id;
  const invoices = db.prepare(`
    SELECT i.*, p.name as package_name 
    FROM invoices i
    LEFT JOIN packages p ON p.id = (SELECT package_id FROM customers WHERE id = i.customer_id)
    WHERE i.customer_id = ?
    ORDER BY i.period_year DESC, i.period_month DESC, i.id DESC
  `).all(customerId) || [];

  res.json({
    success: true,
    data: invoices.map(inv => ({
      id: inv.id,
      invoiceNo: `#INV-${inv.id}`,
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      amount: Number(inv.amount || 0),
      status: inv.status || 'unpaid',
      paidAt: inv.paid_at,
      paymentGateway: inv.payment_gateway,
      notes: inv.notes || '',
      createdAt: inv.created_at
    }))
  });
});

function ensureCustomerApiInvoiceQrisUnique(inv) {
  try {
    return uniqueCodeService.ensureInvoiceQrisUnique(inv, false);
  } catch (_) {
    return { uniqueCode: Number(inv?.qris_unique_code || 0), amountUnique: Number(inv?.qris_amount_unique || inv?.amount || 0) };
  }
}

// Middleware: Customer Auth or Public Invoice Token
function requireCustomerOrPublicInvoiceAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.substring(7).trim();
    const payload = verifyApiToken(token);
    if (payload && payload.role === 'customer') {
      req.customer = payload;
      return next();
    }
  }

  const pubToken = req.query.token || req.query.t || req.headers['x-invoice-token'];
  if (pubToken) {
    const settings = getSettingsWithCache();
    const tokenUtil = require('../utils/tokenUtil');
    const p = tokenUtil.verifyPublicToken(pubToken, settings.session_secret);
    if (p && Number(p.invoiceId) === Number(req.params.id)) {
      req.publicInvoiceAuth = p;
      return next();
    }
  }

  return res.status(401).json({ success: false, message: 'Autentikasi atau token tagihan diperlukan.' });
}

// GET /api/customer/public-check-bill?q=08...
// Pencarian tagihan cepat dari APK tanpa harus login (berdasarkan No. HP, Username PPPoE, atau ID)
router.get('/public-check-bill', (req, res) => {
  const qStr = String(req.query.q || '').trim();
  if (!qStr) {
    return res.status(400).json({ success: false, message: 'Nomor HP atau ID Pelanggan harus diisi.' });
  }

  const cleanPhone = qStr.replace(/[^0-9]/g, '');
  const cust = db.prepare(`
    SELECT c.id, c.name, c.phone, c.pppoe_username, c.status, c.address, p.name as package_name, p.price as package_price
    FROM customers c
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE c.phone = ? OR c.phone = ? OR c.pppoe_username = ? OR c.id = ?
  `).get(cleanPhone, qStr, qStr, Number(qStr) || 0);

  if (!cust) {
    return res.status(404).json({ success: false, message: 'Data pelanggan tidak ditemukan. Periksa kembali nomor HP atau ID yang dimasukkan.' });
  }

  const unpaidInvoices = db.prepare(`
    SELECT id, period_month, period_year, amount, status, qris_unique_code, qris_amount_unique
    FROM invoices
    WHERE customer_id = ? AND status != 'paid'
    ORDER BY id DESC
  `).all(cust.id);

  const settings = getSettingsWithCache();
  const tokenUtil = require('../utils/tokenUtil');

  const list = unpaidInvoices.map(inv => {
    const qrisInfo = ensureCustomerApiInvoiceQrisUnique(inv);
    const pubToken = tokenUtil.signPublicToken({
      invoiceId: inv.id,
      customerId: cust.id,
      lookup: qStr,
      exp: Date.now() + 60 * 60 * 1000 // 1 jam
    }, settings.session_secret);

    let rawPayload = String(settings.qris_static_payload || '').trim();
    let qrisPayload = '';
    const totalAmt = qrisInfo.amountUnique || Number(inv.amount || 0);
    if (rawPayload) {
      try {
        qrisPayload = qrisUtil.convertStaticQrisToDynamic(rawPayload, totalAmt);
      } catch (e) {
        qrisPayload = rawPayload;
      }
    }

    return {
      id: inv.id,
      invoiceNo: `#INV-${inv.id}`,
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      baseAmount: Number(inv.amount || 0),
      uniqueCode: qrisInfo.uniqueCode,
      totalAmount: totalAmt,
      qrisPayload: qrisPayload,
      qrisImageEndpoint: `/api/customer/invoices/${inv.id}/qris-image`,
      publicToken: pubToken,
      status: inv.status
    };
  });

  res.json({
    success: true,
    data: {
      customer: {
        id: cust.id,
        name: cust.name,
        phone: cust.phone ? String(cust.phone).replace(/^(\d{4})\d+(\d{3})$/,'$1****$2') : '',
        status: cust.status,
        packageName: cust.package_name || 'Paket Internet Home'
      },
      unpaidCount: list.length,
      totalUnpaid: list.reduce((sum, item) => sum + item.totalAmount, 0),
      invoices: list
    }
  });
});

router.get('/invoices/:id', requireCustomerOrPublicInvoiceAuth, (req, res) => {
  const invId = Number(req.params.id);
  if (!invId) {
    return res.status(400).json({ success: false, message: 'ID tagihan tidak valid.' });
  }

  const inv = db.prepare(`
    SELECT i.*, c.name as customer_name, c.phone as customer_phone, p.name as package_name
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE i.id = ?
  `).get(invId);

  if (!inv || (req.customer && Number(inv.customer_id)!==Number(req.customer.customerId||req.customer.id))) {
    return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan.' });
  }

  const settings = getSettingsWithCache();
  const baseAmt = Number(inv.amount || 0);
  const qrisInfo = ensureCustomerApiInvoiceQrisUnique(inv);
  const uniqueCode = qrisInfo.uniqueCode;
  const totalAmt = qrisInfo.amountUnique || baseAmt;

  const activeGateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, baseAmt) || 'qris_static';

  let rawPayload = String(settings.qris_static_payload || '').trim();
  let qrisPayload = '';
  if (rawPayload) {
    try {
      qrisPayload = qrisUtil.convertStaticQrisToDynamic(rawPayload, totalAmt);
    } catch (e) {
      qrisPayload = rawPayload;
    }
  }

  res.json({
    success: true,
    data: {
      id: inv.id,
      invoiceNo: `#INV-${inv.id}`,
      customerName: inv.customer_name,
      customerPhone: inv.customer_phone,
      packageName: inv.package_name || 'Paket Internet',
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      baseAmount: baseAmt,
      uniqueCode: uniqueCode,
      totalAmount: totalAmt,
      qrisPayload: qrisPayload,
      qrisImageEndpoint: `/api/customer/invoices/${inv.id}/qris-image`,
      status: inv.status || 'unpaid',
      paidAt: inv.paid_at,
      activeGateway: activeGateway,
      paymentGateway: inv.payment_gateway || activeGateway,
      paymentOrderId: inv.payment_order_id,
      paymentLink: inv.payment_link,
      companyPhone: getResolvedAdminPhone(settings),
      adminPhone: getResolvedAdminPhone(settings),
      instructions: 'Transfer manual atau scan QRIS melalui m-Banking / e-Wallet (BCA, Mandiri, BRI, BNI, DANA, GoPay, OVO, ShopeePay).'
    }
  });
});

// Endpoint Gambar QRIS Dinamis Langsung (PNG Stream)
router.get('/invoices/:id/qris-image', async (req, res) => {
  try {
    const invId = Number(req.params.id);
    let inv = null;
    if (invId > 0) {
      inv = db.prepare('SELECT id, customer_id, amount, status, qris_unique_code, qris_amount_unique, payment_gateway, payment_order_id, payment_link FROM invoices WHERE id = ?').get(invId);
    }
    if (!inv) {
      return res.status(404).send('Tagihan tidak ditemukan');
    }

    const settings = getSettingsWithCache();
    const qrisInfo = ensureCustomerApiInvoiceQrisUnique(inv);
    const totalAmt = qrisInfo.amountUnique || Number(inv.amount || 150000);

    let payload = settings.qris_static_payload || '';
    try {
      payload = qrisUtil.convertStaticQrisToDynamic(payload, totalAmt);
    } catch (_) {}

    const buf = await QRCode.toBuffer(payload, { width: 600, margin: 2 });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=120');
    res.send(buf);
  } catch (e) {
    res.status(500).send('Error generating QRIS: ' + e.message);
  }
});

// Request Pembayaran Gateway (Tripay, Midtrans, Duitku, Xendit, QRIS Dinamis)
router.post('/invoices/:id/pay', requireCustomerApiAuth, async (req, res) => {
  const invId = Number(req.params.id);
  const { gateway = 'tripay', method = 'QRIS' } = req.body;
  const settings = getSettingsWithCache();
  const customer = req.customer;

  const inv = billingSvc.getInvoiceById(invId);
  if (!inv || Number(inv.customer_id) !== Number(customer.id)) {
    return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan.' });
  }
  if (inv.status === 'paid') {
    return res.json({ success: true, message: 'Tagihan ini sudah lunas.', status: 'paid' });
  }

  const appUrl = (settings.public_base_url || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const returnPath = `/customer/invoice/${invId}`;
  const opts = { orderPrefix: 'INV', returnPath, callbackPath: '/customer/payment/callback' };

  const configuredGateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, inv.amount) || 'tripay';
  const reqGateway = req.body.gateway ? String(req.body.gateway).toLowerCase() : null;
  const selectedGateway = reqGateway || configuredGateway;

  if (selectedGateway === 'qris_static' || String(method).toUpperCase() === 'QRIS_STATIC') {
    const qrisInfo = ensureCustomerApiInvoiceQrisUnique(inv);
    const totalAmt = qrisInfo.amountUnique || Number(inv.amount || 0);
    let rawPayload = String(settings.qris_static_payload || '').trim();
    let qrisPayload = '';
    if (rawPayload && qrisUtil && qrisUtil.convertStaticQrisToDynamic) {
      try {
        qrisPayload = qrisUtil.convertStaticQrisToDynamic(rawPayload, totalAmt);
      } catch (_) {
        qrisPayload = rawPayload;
      }
    }
    const qrImageEndpoint = `${appUrl}/api/customer/invoices/${inv.id}/qris-image`;
    const payLink = `${appUrl}/customer/payment/create/${inv.id}`;

    return res.json({
      success: true,
      data: {
        invoiceId: inv.id,
        gateway: 'qris_static',
        method: 'QRIS',
        orderId: `INV-${inv.id}`,
        paymentLink: payLink,
        qrUrl: qrImageEndpoint,
        payload: {
          total_amount: totalAmt,
          unique_code: qrisInfo.uniqueCode,
          qris_payload: qrisPayload
        }
      }
    });
  }

  try {
    let result;

    if (selectedGateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(inv, customer, method === 'SNAP' ? 'snap' : method, appUrl, opts);
    } else if (selectedGateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(inv, customer, method, appUrl, opts);
    } else if (selectedGateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(inv, customer, method, appUrl, opts);
    } else {
      result = await paymentSvc.createTripayTransaction(inv, customer, method || 'QRIS', appUrl, opts);
    }

    if (!result || !result.success) {
      return res.status(400).json({ success: false, message: result?.message || 'Gagal membuat transaksi pembayaran.' });
    }

    res.json({
      success: true,
      data: {
        invoiceId: inv.id,
        gateway: selectedGateway,
        method: method || 'QRIS',
        orderId: result.order_id,
        paymentLink: result.link || result.payment_url || null,
        qrUrl: result.qr_url || result.qr_image || null,
        payload: result.payload || null
      }
    });
  } catch (error) {
    logger.error(`[CustomerAPI] Payment creation error: ${error.message}`);
    res.status(500).json({ success: false, message: `Error membuat pembayaran: ${error.message}` });
  }
});

// Cek Status Pembayaran Real-time (Support Customer Auth maupun Public Token)
router.get('/invoices/:id/check-status', requireCustomerOrPublicInvoiceAuth, (req, res) => {
  const invId = Number(req.params.id);
  const inv = db.prepare('SELECT id, customer_id, status, paid_at, payment_gateway FROM invoices WHERE id = ?').get(invId);
  if (!inv) return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan.' });

  // Validasi customer_id jika customer authenticated
  if (req.customer && Number(inv.customer_id) !== Number(req.customer.id || req.customer.customerId)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak.' });
  }

  res.json({
    success: true,
    data: {
      invoiceId: inv.id,
      status: inv.status || 'unpaid',
      isPaid: inv.status === 'paid',
      paidAt: inv.paid_at,
      paymentGateway: inv.payment_gateway
    }
  });
});


// ─── 10. API TEKNISI LENGKAP (/app/tech/*) ──────────────────────────────────
// Prinsip: semua angka dari database/perangkat asli. Bila ACS/MikroTik/SOP/data
// tidak tersedia, field dikembalikan null + available:false + alasan — tidak dikarang.
// Foto besar wajib multipart/form-data (parser JSON global dibatasi 1 MB di app-customer.js);
// JSON base64 hanya untuk foto kecil/terkompresi.
function techErr(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  return e;
}
function techNowLocal() {
  try { return db.prepare('SELECT NOW_LOCAL() AS t').get().t; }
  catch (_) { return new Date().toISOString().slice(0, 19).replace('T', ' '); }
}
function techTodayLocal() { return String(techNowLocal()).slice(0, 10); }
function parseTechDateTime(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const raw = String(v).trim();
  const pad = n => String(n).padStart(2, '0');
  const formatWib = (ms) => {
    const d = new Date(ms + 7 * 3600000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  };
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!m) return undefined;
  const y=+m[1], mo=+m[2], d=+m[3], h=+(m[4]||0), mi=+(m[5]||0), sec=+(m[6]||0), offset=m[7];
  const probe = new Date(Date.UTC(y, mo-1, d, h, mi, sec));
  if (probe.getUTCFullYear()!==y || probe.getUTCMonth()!==mo-1 || probe.getUTCDate()!==d ||
      h>23 || mi>59 || sec>59) return undefined;
  if (!offset) {
    // Tanpa offset dianggap WIB, apa pun TZ proses server.
    return `${m[1]}-${m[2]}-${m[3]} ${pad(h)}:${pad(mi)}:${pad(sec)}`;
  }
  let ms;
  if (/^z$/i.test(offset)) ms = probe.getTime();
  else {
    const om = offset.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (!om || +om[2]>14 || +om[3]>59) return undefined;
    ms = probe.getTime() - (om[1]==='-'?-1:1) * ((+om[2])*60 + (+om[3])) * 60000;
  }
  return formatWib(ms);
}
function wibTextToMs(text) {
  const m = String(text || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  return m ? Date.UTC(+m[1], +m[2]-1, +m[3], +m[4]-7, +m[5], +m[6]) : NaN;
}
function validDateTextWib(value) {
  const text = String(value || '').slice(0, 10);
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const probe = new Date(Date.UTC(+m[1], +m[2]-1, +m[3]));
  return (probe.getUTCFullYear()===+m[1] && probe.getUTCMonth()===+m[2]-1 &&
    probe.getUTCDate()===+m[3]) ? text : null;
}
function techNum(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function techInt(v) {
  const n = techNum(v);
  return n === null ? null : Math.trunc(n);
}
function techBool(v) {
  return v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
}
function techLatLng(latRaw, lngRaw, required) {
  const lat = techNum(latRaw);
  const lng = techNum(lngRaw);
  if (lat === null && lng === null) {
    if (required) throw techErr(400, 'Lokasi GPS (lat/lng) wajib dikirim dari perangkat.');
    return { lat: null, lng: null };
  }
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    throw techErr(400, 'Koordinat GPS tidak valid.');
  }
  return { lat, lng };
}
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}
function isTechAdminRole(req) {
  return ['admin', 'root'].includes(String(req.tech?.role || ''));
}
function requireTechAdminOnly(req, res, next) {
  if (['admin', 'root'].includes(String(req.tech?.role || ''))) return next();
  return res.status(403).json({ success: false, message: 'Hanya Admin utama.' });
}
// Aktor teknisi yang sah. Token teknisi wajib menunjuk teknisi aktif di database.
// Admin boleh membaca/mengelola dengan technicianId eksplisit bila endpoint membutuhkannya.
function resolveTechActor(req, opts = {}) {
  const role = String(req.tech?.role || '');
  if (role === 'tech') {
    const techId = resolveTechId(req);
    const tech = techId ? techSvc.getTechById(techId) : null;
    const row = techId ? db.prepare('SELECT is_active FROM technicians WHERE id = ?').get(techId) : null;
    if (!tech || !row || !isActiveValue(row.is_active)) throw techErr(401, 'Akun teknisi tidak ditemukan atau tidak aktif.');
    return { techId, tech, isAdmin: false, role };
  }
  if (isTechAdminRole(req)) {
    const wanted = techInt(opts.technicianId ?? req.query?.technicianId ?? req.body?.technicianId);
    if (wanted) {
      const tech = techSvc.getTechById(wanted);
      if (!tech) throw techErr(404, 'Teknisi tidak ditemukan.');
      return { techId: wanted, tech, isAdmin: true, role };
    }
    if (opts.requireTechId) throw techErr(400, 'technicianId wajib diisi untuk akses admin.');
    return { techId: 0, tech: null, isAdmin: true, role };
  }
  throw techErr(403, 'Akses ditolak: hanya Teknisi atau Admin.');
}
function techAreaFilter(actor) {
  if (actor.isAdmin || !actor.tech) return { where: '1=1', params: [], isRestricted: false, areas: [] };
  return techSvc.getTechAreaWhere(actor.tech, 'c');
}
function assertTechCustomerAccess(actor, customer) {
  if (!customer) throw techErr(404, 'Pelanggan tidak ditemukan.');
  if (!actor.isAdmin && actor.tech && !techSvc.canTechAccessCustomer(actor.tech, customer)) {
    throw techErr(403, 'Pelanggan berada di luar wilayah tugas Anda.');
  }
}
const TECH_TICKET_SELECT = `
  SELECT t.*, c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
         c.area AS customer_area, c.lat AS customer_lat, c.lng AS customer_lng,
         c.pppoe_username AS customer_pppoe_username, c.odp_id AS customer_odp_id,
         c.pon_port AS customer_pon_port, tech.name AS technician_name,
         (SELECT COUNT(*) FROM tech_ticket_photos p WHERE p.ticket_id = t.id AND p.phase = 'before') AS before_photo_count,
         (SELECT COUNT(*) FROM tech_ticket_photos p WHERE p.ticket_id = t.id AND p.phase = 'after') AS after_photo_count,
         (SELECT COUNT(*) FROM tech_ticket_photos p WHERE p.ticket_id = t.id AND p.phase = 'rx') AS rx_photo_count,
         (SELECT COUNT(*) FROM tech_ticket_photos p WHERE p.ticket_id = t.id AND p.phase = 'speedtest') AS speedtest_photo_count
  FROM tickets t
  LEFT JOIN customers c ON c.id = t.customer_id
  LEFT JOIN technicians tech ON tech.id = t.technician_id`;
function techTicketApi(row) {
  if (!row) return null;
  const now = techNowLocal();
  const unresolved = !['resolved', 'closed'].includes(String(row.status || '').toLowerCase());
  let checklist = [];
  try { checklist = row.checklist_json ? JSON.parse(row.checklist_json) : []; } catch (_) { checklist = []; }
  let photos = [];
  try { photos = row.photos ? JSON.parse(row.photos) : []; } catch (_) { photos = []; }
  const minutesBetween = (a, b) => {
    if (!a || !b) return null;
    const ms = new Date(String(b).replace(' ', 'T')) - new Date(String(a).replace(' ', 'T'));
    return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 60000) : null;
  };
  return {
    ...row,
    checklist,
    legacy_photos: Array.isArray(photos) ? photos : [],
    is_overdue: Boolean(unresolved && row.due_at && String(row.due_at) < now),
    overdue_since: unresolved && row.due_at && String(row.due_at) < now ? row.due_at : null,
    trip_minutes: minutesBetween(row.started_trip_at, row.arrived_at),
    work_minutes: minutesBetween(row.work_started_at || row.arrived_at, row.completed_at),
    total_minutes: minutesBetween(row.started_trip_at || row.arrived_at, row.completed_at)
  };
}
function getTechTicketRow(ticketId) {
  const id = techInt(ticketId);
  if (!id) throw techErr(400, 'ID tiket tidak valid.');
  const row = db.prepare(`${TECH_TICKET_SELECT} WHERE t.id = ?`).get(id);
  if (!row) throw techErr(404, 'Tiket tidak ditemukan.');
  return row;
}
// Akses tiket: milik sendiri, atau pool terbuka dalam wilayah, atau admin.
function assertTechTicketAccess(actor, row, opts = {}) {
  if (actor.isAdmin) return;
  if (row.technician_id && Number(row.technician_id) === actor.techId) return;
  if (!row.technician_id && opts.allowPool !== false) {
    if (row.customer_id) {
      const cust = db.prepare('SELECT id, area FROM customers WHERE id = ?').get(row.customer_id);
      if (cust) assertTechCustomerAccess(actor, cust);
    }
    return;
  }
  throw techErr(403, 'Tiket ini ditugaskan ke teknisi lain.');
}
function assertOwnTicket(actor, row) {
  if (actor.isAdmin) throw techErr(403, 'Tindakan lapangan ini hanya untuk teknisi pemilik tiket.');
  if (!row.technician_id || Number(row.technician_id) !== actor.techId) {
    throw techErr(403, 'Ambil tiket ini terlebih dahulu; tiket bukan milik Anda.');
  }
}
function techTicketLists(actor, limit = 20) {
  const lim = Math.min(100, Math.max(1, techInt(limit) || 20));
  const filter = techAreaFilter(actor);
  const today = techTodayLocal();
  const now = techNowLocal();
  const poolWhere = `t.status = 'open' AND (t.technician_id IS NULL OR t.technician_id = 0) AND ${filter.where}`;
  const q = (where, params, order = 't.created_at DESC') =>
    db.prepare(`${TECH_TICKET_SELECT} WHERE ${where} ORDER BY ${order} LIMIT ?`).all(...params, lim).map(techTicketApi);
  const count = (where, params) =>
    db.prepare(`SELECT COUNT(*) AS c FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id WHERE ${where}`).get(...params).c;
  const mine = 't.technician_id = ?';
  const unresolvedMine = `${mine} AND t.status NOT IN ('resolved','closed')`;
  const scheduledMineOrPool = `date(t.scheduled_at) = ? AND (${mine} OR (${poolWhere}))`;
  const data = {
    counts: {
      baru: count(poolWhere, filter.params),
      proses: count(`${mine} AND t.status = 'in_progress'`, [actor.techId]),
      ditugaskanBelumProses: count(`${mine} AND t.status = 'open'`, [actor.techId]),
      selesai: count(`${mine} AND t.status IN ('resolved','closed')`, [actor.techId]),
      selesaiHariIni: count(`${mine} AND t.status IN ('resolved','closed') AND date(COALESCE(t.completed_at, t.updated_at)) = ?`, [actor.techId, today]),
      terlambat: count(`${unresolvedMine} AND t.due_at IS NOT NULL AND t.due_at < ?`, [actor.techId, now]),
      terlambatPool: count(`${poolWhere} AND t.due_at IS NOT NULL AND t.due_at < ?`, [...filter.params, now]),
      jadwalHariIni: count(scheduledMineOrPool, [today, actor.techId, ...filter.params]),
      daruratAktif: count(`t.is_emergency = 1 AND t.status NOT IN ('resolved','closed') AND (${mine} OR (${poolWhere}))`, [actor.techId, ...filter.params])
    },
    baru: q(poolWhere, filter.params, "CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.due_at IS NULL, t.due_at ASC, t.created_at DESC"),
    proses: q(`${mine} AND t.status = 'in_progress'`, [actor.techId], 't.scheduled_at IS NULL, t.scheduled_at ASC, t.created_at DESC'),
    selesai: q(`${mine} AND t.status IN ('resolved','closed')`, [actor.techId], 'COALESCE(t.completed_at, t.updated_at) DESC'),
    terlambat: q(`${unresolvedMine} AND t.due_at IS NOT NULL AND t.due_at < ?`, [actor.techId, now], 't.due_at ASC'),
    jadwalHariIni: q(scheduledMineOrPool, [today, actor.techId, ...filter.params], 't.scheduled_at ASC'),
    definitions: {
      baru: 'Tiket open belum diambil teknisi, dalam wilayah tugas.',
      proses: 'Tiket in_progress milik teknisi ini.',
      selesai: 'Tiket resolved/closed milik teknisi ini.',
      terlambat: 'Tiket belum selesai milik teknisi ini yang due_at-nya sudah lewat. Tiket tanpa due_at tidak dihitung terlambat.',
      jadwalHariIni: 'scheduled_at hari ini (milik teknisi ini atau pool dalam wilayah).'
    }
  };
  return data;
}
function techDashboardData(techId) {
  const tech = techId ? techSvc.getTechById(techId) : null;
  const actor = { techId: Number(techId) || 0, tech, isAdmin: false, role: 'tech' };
  return techTicketLists(actor, 20);
}
function handleTechError(res, e) {
  const status = e.statusCode || 500;
  if (status >= 500) logger.error('[TechAPI] ' + e.message);
  return res.status(status).json({ success: false, message: e.message });
}

// ── Foto terverifikasi (magic bytes, bukan sekadar ekstensi/klaim mime) ──
function detectImage(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}
function decodeBase64Image(value, label) {
  if (!value || typeof value !== 'string') return null;
  const m = value.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  const raw = m ? m[2] : (/^[A-Za-z0-9+/=]+$/.test(value.trim()) ? value.trim() : null);
  if (!raw) throw techErr(400, `${label} bukan data gambar base64 yang valid.`);
  return Buffer.from(raw, 'base64');
}
function saveVerifiedImage(buffer, subdir, prefix, minBytes) {
  const kind = detectImage(buffer);
  if (!kind) throw techErr(400, 'Berkas bukan gambar JPEG/PNG/WebP yang valid.');
  if (buffer.length < (minBytes || 1024)) throw techErr(400, 'Gambar terlalu kecil/tidak terbaca, ambil ulang foto.');
  if (buffer.length > 10 * 1024 * 1024) throw techErr(400, 'Gambar melebihi 10 MB.');
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '../public/uploads', subdir);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${kind.ext}`;
  fs.writeFileSync(path.join(dir, name), buffer);
  return {
    filePath: `/uploads/${subdir}/${name}`,
    fileName: name,
    mime: kind.mime,
    size: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex')
  };
}
function removeUploadedFile(filePath) {
  try {
    if (!filePath || !String(filePath).startsWith('/uploads/')) return;
    const fs = require('fs');
    const path = require('path');
    const full = path.join(__dirname, '../public', String(filePath));
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch (_) {}
}
// Metadata foto lapangan wajib: kamera langsung, waktu ambil, GPS.
// Server tidak bisa membuktikan kamera secara kriptografis; klaim aplikasi dicatat apa adanya
// dan galeri ditolak. Nama teknisi/pelanggan diisi server dari database, bukan dari kiriman.
function validateLivePhotoMeta(input, label) {
  const src = String(input.source || input.photoSource || '').trim().toLowerCase();
  const live = techBool(input.isLiveCamera ?? input.liveCamera ?? input.is_live_camera);
  if (src === 'gallery' || src === 'galeri') throw techErr(400, `${label} wajib dari kamera langsung, bukan galeri.`);
  if (src !== 'camera' && src !== 'kamera' && !live) {
    throw techErr(400, `${label} wajib menyertakan metadata kamera langsung (source=camera, isLiveCamera=true).`);
  }
  const capturedAt = parseTechDateTime(input.capturedAt || input.captured_at || input.takenAt);
  if (!capturedAt) throw techErr(400, `${label} wajib menyertakan waktu pengambilan foto (capturedAt).`);
  const capturedMs = new Date(capturedAt.replace(' ', 'T')).getTime();
  const nowMs = new Date(techNowLocal().replace(' ', 'T')).getTime();
  if (capturedMs > nowMs + 10 * 60 * 1000) throw techErr(400, `Waktu ${label} berada di masa depan, periksa jam perangkat.`);
  if (capturedMs < nowMs - 30 * 24 * 60 * 60 * 1000) throw techErr(400, `Waktu ${label} lebih dari 30 hari lalu, ambil foto baru.`);
  const { lat, lng } = techLatLng(input.lat, input.lng, true);
  return {
    source: 'camera', isLiveCamera: 1, capturedAt, lat, lng,
    accuracy: techNum(input.accuracy ?? input.accuracyM ?? input.accuracy_m)
  };
}
// Screenshot RX/speed test: memang dari galeri/tangkapan layar, bukan kamera.
// Tetap wajib cap waktu ambil/pilih + GPS lokasi teknisi agar bukti tidak
// bisa memakai screenshot lama dari tempat lain tanpa ketahuan admin.
function validateScreenshotMeta(input, label) {
  const src = String(input.source || input.photoSource || 'screenshot').trim().toLowerCase();
  if (!['screenshot', 'gallery', 'galeri', 'screen', 'tangkapan_layar'].includes(src)) {
    throw techErr(400, `${label} wajib screenshot hasil cek (source=screenshot).`);
  }
  const capturedAt = parseTechDateTime(input.capturedAt || input.captured_at || input.takenAt);
  if (!capturedAt) throw techErr(400, `${label} wajib menyertakan waktu screenshot (capturedAt).`);
  const capturedMs = new Date(capturedAt.replace(' ', 'T')).getTime();
  const nowMs = new Date(techNowLocal().replace(' ', 'T')).getTime();
  if (capturedMs > nowMs + 10 * 60 * 1000) throw techErr(400, `Waktu ${label} berada di masa depan, periksa jam perangkat.`);
  if (capturedMs < nowMs - 30 * 24 * 60 * 60 * 1000) throw techErr(400, `Waktu ${label} lebih dari 30 hari lalu, ambil screenshot baru.`);
  const { lat, lng } = techLatLng(input.lat, input.lng, true);
  return {
    source: 'screenshot', isLiveCamera: 0, capturedAt, lat, lng,
    accuracy: techNum(input.accuracy ?? input.accuracyM ?? input.accuracy_m)
  };
}
function ticketEvidenceMissing(ticketId) {
  const rows = db.prepare(
    "SELECT phase, COUNT(*) AS c FROM tech_ticket_photos WHERE ticket_id = ? AND phase IN ('rx','speedtest') GROUP BY phase"
  ).all(ticketId);
  const have = new Set(rows.filter(r => Number(r.c) > 0).map(r => r.phase));
  const missing = [];
  if (!have.has('rx')) missing.push('screenshot RX/redaman');
  if (!have.has('speedtest')) missing.push('screenshot speed test');
  return missing;
}
function insertTicketPhoto(actor, ticket, phase, imageInput, metaInput, clientPhotoId) {
  if (!['before', 'after', 'other', 'rx', 'speedtest'].includes(phase)) throw techErr(400, 'phase foto harus before, after, rx, speedtest, atau other.');
  if (clientPhotoId) {
    const existing = db.prepare('SELECT * FROM tech_ticket_photos WHERE technician_id = ? AND client_photo_id = ?').get(actor.techId, String(clientPhotoId));
    if (existing) {
      if (Number(existing.ticket_id) !== Number(ticket.id)) throw techErr(409, 'clientPhotoId sudah dipakai untuk tiket lain.');
      return { ...existing, duplicate: true };
    }
  }
  const meta = phase === 'rx' ? validateScreenshotMeta(metaInput || {}, 'Screenshot RX/redaman')
    : phase === 'speedtest' ? validateScreenshotMeta(metaInput || {}, 'Screenshot speed test')
    : validateLivePhotoMeta(metaInput || {}, phase === 'before' ? 'Foto sebelum' : phase === 'after' ? 'Foto sesudah' : 'Foto');
  const buffer = imageInput?.buffer || decodeBase64Image(imageInput?.base64 || imageInput?.photo || imageInput?.data, 'Foto');
  if (!buffer) throw techErr(400, 'Foto wajib dikirim (multipart field photo, atau base64).');
  const saved = saveVerifiedImage(buffer, 'tickets', `ticket-${ticket.id}-${phase}`, 1024);
  const watermark = `${actor.tech?.name || 'Teknisi'} • ${ticket.customer_name || 'Pelanggan'} • ${meta.capturedAt} • ${meta.lat},${meta.lng}`;
  try {
    const info = db.prepare(`
      INSERT INTO tech_ticket_photos
        (ticket_id, technician_id, phase, file_path, file_name, mime_type, size_bytes, sha256,
         source, is_live_camera, captured_at, lat, lng, accuracy_m, technician_name, customer_name,
         watermark_text, client_photo_id, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ticket.id, actor.techId, phase, saved.filePath, saved.fileName, saved.mime, saved.size, saved.sha256,
      meta.source, meta.isLiveCamera, meta.capturedAt, meta.lat, meta.lng, meta.accuracy,
      actor.tech?.name || '', ticket.customer_name || '', watermark,
      clientPhotoId ? String(clientPhotoId) : null,
      JSON.stringify({ claimedSource: metaInput?.source || null, device: metaInput?.device || null }));
    // Kompatibilitas tampilan lama: gabungkan path ke tickets.photos/photo_metadata.
    const fresh = db.prepare('SELECT photos, photo_metadata FROM tickets WHERE id = ?').get(ticket.id);
    let paths = []; let metas = [];
    try { paths = JSON.parse(fresh.photos || '[]'); } catch (_) {}
    try { metas = JSON.parse(fresh.photo_metadata || '[]'); } catch (_) {}
    if (!Array.isArray(paths)) paths = [];
    if (!Array.isArray(metas)) metas = [];
    paths.push(saved.filePath);
    metas.push({ phase, capturedAt: meta.capturedAt, lat: meta.lat, lng: meta.lng, technician: actor.tech?.name || '', customer: ticket.customer_name || '', watermark });
    db.prepare('UPDATE tickets SET photos = ?, photo_metadata = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
      .run(JSON.stringify(paths), JSON.stringify(metas), ticket.id);
    return db.prepare('SELECT * FROM tech_ticket_photos WHERE id = ?').get(info.lastInsertRowid);
  } catch (e) {
    removeUploadedFile(saved.filePath);
    throw e;
  }
}


// ── Inti tindakan lapangan (dipakai endpoint langsung & offline sync) ──
function addTicketEventCore(actor, ticketId, input) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  const typeMap = {
    trip_started: 'trip_started', mulai_perjalanan: 'trip_started', berangkat: 'trip_started',
    arrived: 'arrived', sampai: 'arrived', tiba: 'arrived',
    work_started: 'work_started', mulai_kerja: 'work_started', mulai: 'work_started',
    note: 'note', catatan: 'note'
  };
  const type = typeMap[String(input.type || input.eventType || '').trim().toLowerCase()];
  if (!type) throw techErr(400, 'type event harus trip_started, arrived, work_started, atau note.');
  if (['resolved', 'closed'].includes(String(row.status).toLowerCase())) throw techErr(409, 'Tiket sudah selesai.');
  const clientEventId = input.clientEventId ? String(input.clientEventId) : null;
  if (clientEventId) {
    const existing = db.prepare('SELECT * FROM tech_ticket_events WHERE technician_id = ? AND client_event_id = ?').get(actor.techId, clientEventId);
    if (existing) {
      if (Number(existing.ticket_id) !== Number(row.id)) throw techErr(409, 'clientEventId sudah dipakai untuk tiket lain.');
      return { event: existing, ticket: techTicketApi(getTechTicketRow(row.id)), duplicate: true };
    }
  }
  const needGps = type !== 'note';
  const { lat, lng } = techLatLng(input.lat, input.lng, needGps);
  const note = String(input.note || '').trim().slice(0, 2000);
  if (type === 'note' && !note) throw techErr(400, 'Catatan wajib diisi.');
  const clientCreatedAt = parseTechDateTime(input.clientCreatedAt || input.createdAt);
  if (clientCreatedAt === undefined) throw techErr(400, 'clientCreatedAt tidak valid.');
  const now = techNowLocal();
  const stamp = clientCreatedAt || now;
  const stampMs = wibTextToMs(stamp);
  const nowMs = wibTextToMs(now);
  if (!Number.isFinite(stampMs)) throw techErr(400, 'clientCreatedAt tidak valid.');
  if (stampMs > nowMs + 10 * 60 * 1000) {
    throw techErr(400, 'Waktu event berada di masa depan, periksa jam perangkat.');
  }
  if (stampMs < nowMs - 30 * 24 * 60 * 60 * 1000) {
    throw techErr(400, 'Waktu event lebih dari 30 hari lalu tidak diterima.');
  }
  const stageMs = {
    trip_started: row.started_trip_at ? wibTextToMs(parseTechDateTime(row.started_trip_at)) : null,
    arrived: row.arrived_at ? wibTextToMs(parseTechDateTime(row.arrived_at)) : null,
    work_started: row.work_started_at ? wibTextToMs(parseTechDateTime(row.work_started_at)) : null
  };
  const order = ['trip_started', 'arrived', 'work_started'];
  if (order.includes(type)) {
    const idx = order.indexOf(type);
    for (let i = 0; i < idx; i++) {
      if (stageMs[order[i]] && stampMs < stageMs[order[i]]) {
        throw techErr(400, 'Urutan waktu event tidak masuk akal (berangkat <= sampai <= mulai kerja).');
      }
    }
    for (let i = idx + 1; i < order.length; i++) {
      if (stageMs[order[i]] && stampMs > stageMs[order[i]]) {
        throw techErr(400, 'Urutan waktu event tidak masuk akal (berangkat <= sampai <= mulai kerja).');
      }
    }
  }
  const run = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO tech_ticket_events (ticket_id, technician_id, event_type, note, lat, lng, accuracy_m, client_event_id, client_created_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, actor.techId, type, note, lat, lng, techNum(input.accuracy ?? input.accuracyM), clientEventId, clientCreatedAt,
      JSON.stringify({ offline: Boolean(clientCreatedAt && clientCreatedAt < now) }));
    if (type === 'trip_started' && !row.started_trip_at) {
      db.prepare("UPDATE tickets SET started_trip_at = ?, status = 'in_progress', updated_at = (NOW_LOCAL()) WHERE id = ?").run(stamp, row.id);
    } else if (type === 'arrived') {
      db.prepare("UPDATE tickets SET arrived_at = COALESCE(arrived_at, ?), status = 'in_progress', updated_at = (NOW_LOCAL()) WHERE id = ?").run(stamp, row.id);
    } else if (type === 'work_started') {
      db.prepare("UPDATE tickets SET work_started_at = COALESCE(work_started_at, ?), arrived_at = COALESCE(arrived_at, ?), status = 'in_progress', updated_at = (NOW_LOCAL()) WHERE id = ?").run(stamp, stamp, row.id);
    } else {
      db.prepare('UPDATE tickets SET updated_at = (NOW_LOCAL()) WHERE id = ?').run(row.id);
    }
    return db.prepare('SELECT * FROM tech_ticket_events WHERE id = ?').get(info.lastInsertRowid);
  });
  const event = run();
  return { event, ticket: techTicketApi(getTechTicketRow(row.id)), duplicate: false };
}
function normalizeChecklist(input) {
  let list = input;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (_) { throw techErr(400, 'checklist harus array JSON.'); }
  }
  if (!Array.isArray(list)) throw techErr(400, 'checklist wajib berupa array.');
  return list.slice(0, 100).map((item, i) => {
    if (typeof item === 'string') return { label: item.trim().slice(0, 300), done: false };
    const label = String(item?.label || item?.title || item?.name || '').trim().slice(0, 300);
    if (!label) throw techErr(400, `checklist[${i}] tidak punya label.`);
    return { label, done: techBool(item.done ?? item.checked ?? item.completed), note: String(item.note || '').trim().slice(0, 500) };
  }).filter(x => x.label);
}
function saveChecklistCore(actor, ticketId, input) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  const checklist = normalizeChecklist(input.checklist ?? input);
  if (!checklist.length) throw techErr(400, 'checklist tidak boleh kosong.');
  db.prepare('UPDATE tickets SET checklist_json = ?, updated_at = (NOW_LOCAL()) WHERE id = ?').run(JSON.stringify(checklist), row.id);
  return { checklist, allDone: checklist.every(x => x.done) };
}
function saveRatingCore(actor, ticketId, input) {
  // Penilaian adalah suara pelanggan, bukan isian teknisi/admin.
  // Jalur sah: portal pelanggan, API pelanggan, atau WhatsApp pelanggan
  // sesudah tiket resolved/closed.
  throw techErr(403, 'Penilaian hanya bisa diberikan pelanggan pemilik tiket sesudah tiket selesai, lewat portal/API/WhatsApp pelanggan.');
}
function saveOpticalCore(actor, ticketId, input) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  const rx = techNum(input.rxDbm ?? input.rx_dbm ?? input.optical_rx_dbm);
  const tx = techNum(input.txDbm ?? input.tx_dbm ?? input.optical_tx_dbm);
  const att = techNum(input.attenuationDb ?? input.attenuation_db);
  if (rx === null && tx === null && att === null) throw techErr(400, 'Isi minimal satu nilai redaman/RX/TX.');
  for (const [label, v] of [['RX', rx], ['TX', tx]]) {
    if (v !== null && (v < -60 || v > 10)) throw techErr(400, `Nilai ${label} dBm di luar rentang wajar (-60..10).`);
  }
  if (att !== null && (att < 0 || att > 60)) throw techErr(400, 'Redaman (dB) di luar rentang wajar (0..60).');
  const source = ['manual', 'acs', 'olt'].includes(String(input.source || 'manual').toLowerCase())
    ? String(input.source || 'manual').toLowerCase() : 'manual';
  db.prepare(`
    UPDATE tickets SET optical_rx_dbm = COALESCE(?, optical_rx_dbm), optical_tx_dbm = COALESCE(?, optical_tx_dbm),
      attenuation_db = COALESCE(?, attenuation_db), optical_recorded_at = (NOW_LOCAL()), optical_source = ?, updated_at = (NOW_LOCAL())
    WHERE id = ?
  `).run(rx, tx, att, source, row.id);
  const t = getTechTicketRow(row.id);
  return { rxDbm: t.optical_rx_dbm, txDbm: t.optical_tx_dbm, attenuationDb: t.attenuation_db, source: t.optical_source, recordedAt: t.optical_recorded_at };
}
function saveSpeedtestResultCore(actor, ticketId, input) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  const down = techNum(input.downMbps ?? input.downloadMbps ?? input.speedtest_down_mbps);
  const up = techNum(input.upMbps ?? input.uploadMbps ?? input.speedtest_up_mbps);
  const ping = techNum(input.pingMs ?? input.ping_ms);
  if (down === null && up === null) throw techErr(400, 'Hasil speedtest download/upload wajib diisi.');
  for (const [label, v] of [['download', down], ['upload', up], ['ping', ping]]) {
    if (v !== null && (v < 0 || v > 100000)) throw techErr(400, `Nilai speedtest ${label} tidak valid.`);
  }
  db.prepare(`
    UPDATE tickets SET speedtest_down_mbps = COALESCE(?, speedtest_down_mbps), speedtest_up_mbps = COALESCE(?, speedtest_up_mbps),
      speedtest_ping_ms = COALESCE(?, speedtest_ping_ms), speedtest_at = (NOW_LOCAL()), updated_at = (NOW_LOCAL())
    WHERE id = ?
  `).run(down, up, ping, row.id);
  const t = getTechTicketRow(row.id);
  return { downMbps: t.speedtest_down_mbps, upMbps: t.speedtest_up_mbps, pingMs: t.speedtest_ping_ms, recordedAt: t.speedtest_at };
}
function saveToolsLeftCore(actor, ticketId, input) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  const tools = String(input.toolsLeft ?? input.tools_left ?? '').trim().slice(0, 1000);
  if (!tools) throw techErr(400, 'Alat tertinggal wajib dinyatakan (isi "tidak ada" bila tidak ada).');
  db.prepare('UPDATE tickets SET tools_left = ?, updated_at = (NOW_LOCAL()) WHERE id = ?').run(tools, row.id);
  return { toolsLeft: tools };
}
// ── Laporan stok teknisi wajib ─────────────────────────────────────────────
// Satu pintu untuk bahan tiket, deklarasi tidak pakai bahan, dan laporan
// pengeluaran mandiri. Service memotong stok + menulis laporan/log dalam
// satu transaksi; status awal selalu pending verifikasi admin.
function ticketStockMaterials(ticketId) {
  return db.prepare(`
    SELECT m.*, i.name AS item_name
    FROM tech_ticket_materials m
    LEFT JOIN inventory_items i ON i.id = m.item_id
    WHERE m.ticket_id = ?
      AND COALESCE(m.verification_status, 'pending') != 'rejected'
    ORDER BY m.id ASC
  `).all(ticketId);
}
function latestTicketStockReport(ticketId) {
  const reports = techStockReports.listTechStockReports({ ticketId, limit: 20 });
  return reports.find(r => r.status !== 'rejected') || reports[0] || null;
}
function saveStockReportPhoto(input, file, prefix) {
  const buffer = file?.buffer || decodeBase64Image(
    input.stockPhoto || input.stock_photo || input.photo || input.photoBase64,
    'Foto bukti laporan stok'
  );
  if (!buffer) return '';
  return saveVerifiedImage(buffer, 'stock-reports', prefix, 1024).filePath;
}
function existingAfterPhotoPath(ticketId) {
  const row = db.prepare(`
    SELECT file_path FROM tech_ticket_photos
    WHERE ticket_id = ? AND phase = 'after'
    ORDER BY id DESC LIMIT 1
  `).get(ticketId);
  return row?.file_path || '';
}
function existingAfterPhotoMeta(ticketId) {
  const row = db.prepare(`
    SELECT source, is_live_camera, captured_at, lat, lng, accuracy_m, watermark_text
    FROM tech_ticket_photos
    WHERE ticket_id = ? AND phase = 'after'
    ORDER BY id DESC LIMIT 1
  `).get(ticketId);
  if (!row) return null;
  return {
    source: row.source, isLiveCamera: row.is_live_camera === 1,
    capturedAt: row.captured_at, lat: row.lat, lng: row.lng,
    accuracy: row.accuracy_m, watermarkText: row.watermark_text || ''
  };
}
function stockReportEvidenceComplete(report) {
  if (!report || !report.photo_path || report.photo_source !== 'camera' ||
      Number(report.photo_is_live_camera || 0) !== 1 || !report.photo_captured_at ||
      report.photo_lat === null || report.photo_lat === undefined ||
      report.photo_lng === null || report.photo_lng === undefined ||
      (Number(report.photo_lat) === 0 && Number(report.photo_lng) === 0)) return false;
  return report.usage_status !== 'none' ||
    String(report.no_material_reason || '').trim().length >= 10;
}
function refreshStockReportEvidence(report, input, options, photoPath) {
  if (options.requirePhoto === false) return report;
  if (stockReportEvidenceComplete(report) &&
      (!photoPath || report.photo_path === photoPath)) return report;
  const meta = techStockReports.normalizePhotoMeta({
    ...input,
    stockPhotoMeta: options.photoMeta || input.stockPhotoMeta || input.photoMeta ||
      input.afterPhotoMeta || null
  });
  const reason = report.usage_status === 'none'
    ? techStockReports.noMaterialReason(input) : (report.no_material_reason || '');
  if (report.usage_status === 'none' && reason.length < 10) {
    throw techErr(400, 'Tidak pakai bahan wajib alasan jelas minimal 10 karakter.');
  }
  db.prepare(`
    UPDATE tech_stock_reports
    SET photo_path = ?, photo_source = ?, photo_is_live_camera = ?,
        photo_captured_at = ?, photo_lat = ?, photo_lng = ?,
        photo_accuracy_m = ?, photo_watermark_text = ?,
        no_material_reason = ?, note = CASE WHEN usage_status = 'none' THEN ? ELSE note END,
        updated_at = (NOW_LOCAL())
    WHERE id = ?
  `).run(photoPath || report.photo_path, meta.source, meta.isLiveCamera,
    meta.capturedAt, meta.lat, meta.lng, meta.accuracy, meta.watermarkText || '',
    reason, reason, report.id);
  return techStockReports.getTechStockReport(report.id);
}
function ensureTicketStockReport(actor, row, input = {}, options = {}) {
  const items = techStockReports.parseItems(input);
  const usageStatus = techStockReports.normalizeUsageStatus(input, items);
  if (!usageStatus) {
    throw techErr(400, 'Laporan stok wajib sebelum tiket selesai: pilih stockUsage="used" dan isi bahan, atau stockUsage="none" bila tidak pakai bahan.');
  }
  const existingMaterials = ticketStockMaterials(row.id);
  const existingReport = latestTicketStockReport(row.id);
  const photoPath = options.photoPath || existingReport?.photo_path || existingAfterPhotoPath(row.id);
  if (options.requirePhoto !== false && !photoPath) {
    throw techErr(400, 'Foto bukti laporan stok wajib ada (foto sesudah pekerjaan atau foto bahan).');
  }
  const base = {
    technicianId: actor.techId,
    technicianName: actor.tech?.name || 'Teknisi',
    ticketId: row.id,
    customerId: row.customer_id || null,
    customerName: row.customer_name || '',
    usageStatus,
    note: input.stockNote || input.stock_note || input.purpose || '',
    noMaterialReason: techStockReports.noMaterialReason(input),
    photoPath,
    stockPhotoMeta: options.photoMeta || input.stockPhotoMeta || input.stock_photo_meta ||
      input.photoMeta || input.photo_meta || input.afterPhotoMeta || input.after_photo_meta || null,
    photoSource: input.photoSource || input.photo_source || input.source,
    isLiveCamera: input.isLiveCamera ?? input.liveCamera ?? input.is_live_camera,
    capturedAt: input.photoCapturedAt || input.capturedAt || input.captured_at,
    lat: input.photoLat ?? input.lat ?? input.latitude ?? input.gps_lat,
    lng: input.photoLng ?? input.lng ?? input.longitude ?? input.gps_lng,
    accuracy: input.photoAccuracyM ?? input.accuracy ?? input.accuracyM,
    source: options.source || 'ticket',
    clientReportId: input.clientStockReportId || input.client_stock_report_id || input.clientReportId || null,
    requirePhoto: options.requirePhoto !== false
  };
  if (usageStatus === 'none') {
    if (existingMaterials.length || (existingReport && existingReport.usage_status === 'used' && existingReport.status !== 'rejected')) {
      throw techErr(409, 'Tiket ini sudah punya bahan tercatat, deklarasi tidak pakai bahan ditolak.');
    }
    if (existingReport && existingReport.usage_status === 'none' && existingReport.status !== 'rejected') {
      const refreshed = refreshStockReportEvidence(existingReport, input, options, photoPath);
      db.prepare('UPDATE tickets SET stock_usage_status = ?, stock_report_id = ? WHERE id = ?')
        .run('none', refreshed.id, row.id);
      return { report: refreshed, materials: [] };
    }
    const report = techStockReports.createTechStockReport({ ...base, items: [] });
    return { report, materials: [] };
  }
  // used
  if (existingReport && existingReport.usage_status === 'none' && existingReport.status !== 'rejected') {
    throw techErr(409, 'Tiket ini sudah dinyatakan tidak pakai bahan; laporan bahan susulan kirim lewat laporan stok mandiri agar diverifikasi admin.');
  }
  if (items.length) {
    const report = techStockReports.createTechStockReport({ ...base, items });
    return { report, materials: report.materials || report.items || [] };
  }
  if (existingReport && existingReport.usage_status === 'used' && existingReport.status !== 'rejected') {
    const refreshed = refreshStockReportEvidence(existingReport, input, options, photoPath);
    db.prepare('UPDATE tickets SET stock_usage_status = ?, stock_report_id = ? WHERE id = ?')
      .run('used', refreshed.id, row.id);
    return { report: refreshed, materials: existingMaterials };
  }
  if (existingMaterials.length) {
    // Bahan lama sebelum fitur laporan: stok sudah terpotong saat dicatat,
    // kaitkan ke laporan pending tanpa memotong lagi.
    const report = techStockReports.createTechStockReport({
      ...base, items: [], allowExistingMaterials: true
    });
    const attached = techStockReports.attachExistingTicketMaterials(report.id, row.id, actor.techId);
    return { report: techStockReports.getTechStockReport(report.id), materials: attached };
  }
  throw techErr(400, 'Ada bahan terpakai wajib diisi minimal satu barang dan jumlahnya, atau pilih tidak pakai bahan.');
}
function addMaterialsCore(actor, ticketId, input, options = {}) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  if (['resolved', 'closed'].includes(String(row.status).toLowerCase())) {
    throw techErr(409, 'Tiket sudah selesai; laporan stok susulan kirim lewat laporan stok mandiri agar diverifikasi admin.');
  }
  const photoPath = options.photoPath || existingAfterPhotoPath(row.id);
  const result = ensureTicketStockReport(actor, row, { ...input, stockUsage: 'used' }, {
    photoPath,
    photoMeta: options.photoMeta || input.stockPhotoMeta || input.photoMeta ||
      (!options.photoPath ? existingAfterPhotoMeta(row.id) : null),
    requirePhoto: !parseGoodsConfirmation(input).noPhoto,
    source: options.source || 'ticket_materials'
  });
  const materials = result.materials || [];
  materials.report = result.report;
  return materials;
}
function createStandaloneStockReportCore(actor, input = {}, file = null) {
  if (actor.isAdmin || !actor.techId) {
    throw techErr(403, 'Laporan stok mandiri hanya untuk akun teknisi.');
  }
  let ticket = null;
  let customer = null;
  const ticketId = techInt(input.ticketId ?? input.ticket_id);
  const customerId = techInt(input.customerId ?? input.customer_id);
  if (ticketId) {
    ticket = getTechTicketRow(ticketId);
    assertOwnTicket(actor, ticket);
    if (customerId && Number(ticket.customer_id || 0) !== Number(customerId)) {
      throw techErr(400, 'customerId tidak cocok dengan pelanggan tiket.');
    }
    customer = { id: ticket.customer_id, name: ticket.customer_name || '' };
  } else if (customerId) {
    customer = db.prepare('SELECT id, name, area FROM customers WHERE id = ?').get(customerId);
    assertTechCustomerAccess(actor, customer);
  }
  const savedPhotoPath = saveStockReportPhoto(input, file, `stock-tech-${actor.techId}`);
  try {
    const report = techStockReports.createTechStockReport({
      technicianId: actor.techId,
      technicianName: actor.tech?.name || 'Teknisi',
      ticketId: ticket?.id || null,
      customerId: customer?.id || null,
      customerName: customer?.name || '',
      usageStatus: 'used',
      items: techStockReports.parseItems(input),
      note: input.note || input.purpose || input.reason || '',
      photoPath: savedPhotoPath,
      stockPhotoMeta: input.stockPhotoMeta || input.stock_photo_meta || input.photoMeta || input.photo_meta || null,
      photoSource: input.photoSource || input.photo_source || input.source,
      isLiveCamera: input.isLiveCamera ?? input.liveCamera ?? input.is_live_camera,
      capturedAt: input.photoCapturedAt || input.capturedAt || input.captured_at,
      lat: input.photoLat ?? input.lat ?? input.latitude ?? input.gps_lat,
      lng: input.photoLng ?? input.lng ?? input.longitude ?? input.gps_lng,
      accuracy: input.photoAccuracyM ?? input.accuracy ?? input.accuracyM,
      source: 'standalone',
      clientReportId: input.clientStockReportId || input.client_stock_report_id || input.clientReportId || null,
      requirePhoto: !parseGoodsConfirmation(input).noPhoto,
      requireNote: true
    });
    if (savedPhotoPath && report.photo_path !== savedPhotoPath) removeUploadedFile(savedPhotoPath);
    return report;
  } catch (e) {
    if (savedPhotoPath) removeUploadedFile(savedPhotoPath);
    throw e;
  }
}
function assertLegacyTicketStockDeclaration(req, ticketId, techId, status) {
  const finalStatus = String(status || '').toLowerCase();
  if (!['resolved', 'closed'].includes(finalStatus)) return null;
  const row = getTechTicketRow(ticketId);
  if (['resolved', 'closed'].includes(String(row.status).toLowerCase())) return null;
  const existingReport = techStockReports.validTicketStockReport(row.id);
  const input = req.body || {};
  const items = techStockReports.parseItems(input);
  const usageStatus = techStockReports.normalizeUsageStatus(input, items);
  if (!existingReport && !usageStatus) {
    throw techErr(400, 'Tiket tidak bisa diselesaikan tanpa laporan stok: kirim stockUsage="used" beserta bahan dan foto bukti, atau stockUsage="none" beserta foto bukti. Gunakan penyelesaian lengkap di aplikasi teknisi.');
  }
  const actorTechId = techInt(techId) || techInt(row.technician_id);
  if (!actorTechId || Number(row.technician_id || 0) !== Number(actorTechId)) {
    throw techErr(403, 'Laporan stok penyelesaian hanya bisa dikirim teknisi pemilik tiket.');
  }
  const tech = techSvc.getTechById(actorTechId);
  const actor = { techId: actorTechId, tech, isAdmin: false, role: 'tech' };
  // Checklist SOP baku wajib juga lewat jalur lama, dicek sebelum stok
  // dipotong: kiriman checklist lengkap disimpan, atau yang sudah
  // tersimpan lengkap diterima.
  const sopInput = (input.checklist === undefined || input.checklist === null ||
    (Array.isArray(input.checklist) && !input.checklist.length))
    ? (row.checklist_json || []) : input.checklist;
  const sopResult = sopChecklist.validateSopChecklist(sopInput);
  if (!sopResult.ok) {
    throw techErr(400, sopChecklist.sopChecklistError(sopResult.missing) +
      ' Gunakan penyelesaian lengkap di aplikasi teknisi.');
  }
  db.prepare('UPDATE tickets SET checklist_json = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
    .run(JSON.stringify(sopResult.checklist), row.id);
  const photoPath = saveStockReportPhoto(input, null, `stock-ticket-${row.id}`);
  try {
    // Screenshot RX + speed test wajib juga lewat jalur lama.
    const rxInput = input.rxScreenshot || input.rx_screenshot || input.rxPhoto;
    const speedInput = input.speedtestScreenshot || input.speedtest_screenshot || input.speedScreenshot;
    if (rxInput) insertTicketPhoto(actor, row, 'rx', { base64: rxInput },
      input.rxScreenshotMeta || input.rxPhotoMeta || input.screenshotMeta || input, input.rxClientPhotoId);
    if (speedInput) insertTicketPhoto(actor, row, 'speedtest', { base64: speedInput },
      input.speedtestScreenshotMeta || input.speedScreenshotMeta || input.screenshotMeta || input, input.speedtestClientPhotoId);
    const missingEvidence = parseGoodsConfirmation(input).noPhoto ? [] : ticketEvidenceMissing(row.id);
    if (missingEvidence.length) {
      throw techErr(400, `Tiket tidak bisa diselesaikan tanpa ${missingEvidence.join(' dan ')} sesudah pemasangan/perbaikan. Kirim screenshot hasil cek RX dan speed test dari aplikasi teknisi.`);
    }
    if (existingReport) return existingReport;
    return ensureTicketStockReport(actor, row, input, {
      photoPath: photoPath || existingAfterPhotoPath(row.id),
      photoMeta: input.stockPhotoMeta || input.photoMeta || input.afterPhotoMeta ||
        (!photoPath ? existingAfterPhotoMeta(row.id) : null),
      requirePhoto: !parseGoodsConfirmation(input).noPhoto,
      source: 'legacy_ticket_update'
    }).report;
  } catch (e) {
    if (photoPath) removeUploadedFile(photoPath);
    throw e;
  }
}
function createTechTicketCore(actor, input) {
  const customerId = techInt(input.customerId ?? input.customer_id);
  if (!customerId) throw techErr(400, 'customerId wajib diisi.');
  const customer = db.prepare('SELECT id, name, area FROM customers WHERE id = ?').get(customerId);
  assertTechCustomerAccess(actor, customer);
  const subject = String(input.subject || '').trim().slice(0, 300);
  const message = String(input.message || input.description || '').trim().slice(0, 5000);
  if (!subject || !message) throw techErr(400, 'subject dan message tiket wajib diisi.');
  const priority = ['low', 'normal', 'high', 'urgent'].includes(String(input.priority || 'normal').toLowerCase())
    ? String(input.priority || 'normal').toLowerCase() : 'normal';
  const scheduledAt = parseTechDateTime(input.scheduledAt ?? input.scheduled_at);
  const dueAt = parseTechDateTime(input.dueAt ?? input.due_at);
  if (scheduledAt === undefined || dueAt === undefined) throw techErr(400, 'scheduledAt/dueAt tidak valid.');
  const clientTicketId = input.clientTicketId ? String(input.clientTicketId) : '';
  if (clientTicketId && actor.techId) {
    const dup = db.prepare('SELECT id FROM tickets WHERE technician_id = ? AND client_ticket_id = ?').get(actor.techId, clientTicketId);
    if (dup) return { ticket: techTicketApi(getTechTicketRow(dup.id)), duplicate: true };
  }
  const assignToMe = !actor.isAdmin && input.assignToMe !== false && !techBool(input.toPool);
  const info = db.prepare(`
    INSERT INTO tickets (customer_id, subject, message, status, technician_id, priority, category, scheduled_at, due_at, source, client_ticket_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'tech', ?, (NOW_LOCAL()), (NOW_LOCAL()))
  `).run(customerId, subject, message, assignToMe ? 'in_progress' : 'open', assignToMe ? actor.techId : null,
    priority, String(input.category || '').trim().slice(0, 100), scheduledAt, dueAt, clientTicketId);
  const newTicketId = Number(info.lastInsertRowid);
  try {
    const custRow = db.prepare('SELECT name, phone, address FROM customers WHERE id = ?').get(customerId);
    require('../services/adminNotifyService').notify({
      dedupeKey: `ticket_new:${newTicketId}`, type: 'ticket_new',
      severity: 'warning', immediate: true,
      title: `🎫 Tiket gangguan baru #${newTicketId}`,
      body: `${custRow?.name || 'Pelanggan'}: ${subject} ${message}`.trim(),
      speech: `Tiket gangguan baru. Pelanggan ${custRow?.name || 'tanpa nama'}. ${subject}`,
      payload: { ticketId: newTicketId },
      telegramText: `🎫 *TIKET BARU DARI TEKNISI*\n\n👤 *Pelanggan:* ${custRow?.name || '-'}\n📞 *WhatsApp:* ${custRow?.phone || '-'}\n📍 *Alamat:* ${custRow?.address || '-'}\n📝 *Subjek:* ${subject}\n💬 *Pesan:* ${message}\n\nSilakan cek di panel Admin/Teknisi untuk menindaklanjuti.`
    });
    techWaNotify.notifyTicketNew({ ticketId: newTicketId, source: 'Teknisi' });
  } catch (e) { logger.warn('[TechWA] tiket baru teknisi: ' + e.message); }
  return { ticket: techTicketApi(getTechTicketRow(newTicketId)), duplicate: false };
}
// Konfirmasi barang tanpa kamera (Imam 23 Des malam): teknisi tidak lagi
// take foto. Bukti = checklist barang sederhana: nama barang, jumlah,
// kondisi baik/rusak, centang diterima, nama penerima (receiverName).
function parseGoodsConfirmation(input = {}) {
  let raw = input.goodsConfirmation ?? input.goods_confirmation ??
    input.konfirmasiBarang ?? input.barangDiterima ?? null;
  if (typeof raw === 'string' && raw.trim()) {
    try { raw = JSON.parse(raw); } catch (_) { throw techErr(400, 'Konfirmasi barang harus JSON valid.'); }
  }
  const noPhoto = techBool(input.noPhoto ?? input.no_photo) ||
    String(input.confirmationMode || input.confirmation_mode || '').toLowerCase() === 'barang';
  if (!Array.isArray(raw)) return { items: [], noPhoto };
  if (raw.length > 50) throw techErr(400, 'Maksimal 50 barang per konfirmasi.');
  const items = raw.map((g) => {
    const name = String(g?.name || g?.nama || g?.itemName || '').trim().slice(0, 200);
    const qty = Number(g?.qty ?? g?.quantity ?? g?.jumlah ?? 1);
    const condRaw = String(g?.condition || g?.kondisi || 'baik').trim().toLowerCase();
    const condition = ['rusak', 'broken', 'damaged'].includes(condRaw) ? 'rusak' : 'baik';
    const received = techBool(g?.received ?? g?.diterima ?? g?.checked ?? true);
    return { name, qty, condition, received };
  }).filter(g => g.name);
  for (const g of items) {
    if (!Number.isFinite(g.qty) || g.qty < 1 || g.qty > 100000) {
      throw techErr(400, `Jumlah barang "${g.name}" tidak valid.`);
    }
    if (!g.received) throw techErr(400, `Barang "${g.name}" belum dicentang diterima.`);
  }
  return { items, noPhoto: noPhoto || items.length > 0 };
}
function completeTicketCore(actor, ticketId, input, files) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  if (['resolved', 'closed'].includes(String(row.status).toLowerCase())) {
    // Tiket sudah selesai bukan berarti WA laporan pasti terkirim:
    // percobaan pertama bisa selesai di DB tetapi WA hilang (antrean
    // gagal/nomor baru diisi/WA baru pulih). Antre lagi di sini;
    // dedupe per tiket+completed_at+nomor mencegah WA dobel.
    let notification = null;
    try {
      notification = techWaNotify.notifyTicketCompleted({
        ticket: techTicketApi(row), techName: actor.tech?.name, extra: {} });
    } catch (e) { logger.warn('[TechWA] laporan pengerjaan (sudah selesai): ' + e.message); }
    return {
      ticket: techTicketApi(row), alreadyCompleted: true, notification,
      materials: ticketStockMaterials(row.id), stockReport: latestTicketStockReport(row.id)
    };
  }
  if (!row.arrived_at && !row.work_started_at) {
    throw techErr(409, 'Catat event sampai (arrived) atau mulai kerja terlebih dahulu sebelum menyelesaikan tiket.');
  }
  const notes = String(input.notes || input.completionNotes || input.technicianNotes || '').trim();
  if (notes.length < 3) throw techErr(400, 'Catatan penyelesaian wajib diisi.');
  // Checklist SOP baku wajib lengkap sebelum selesai: semua item SOP
  // harus dicentang, checklist sembarang/satu item tidak lagi lolos.
  // Bila kiriman kosong, checklist lengkap yang sudah tersimpan diterima.
  const sopInput = (input.checklist === undefined || input.checklist === null ||
    (Array.isArray(input.checklist) && !input.checklist.length))
    ? (row.checklist_json || []) : input.checklist;
  const sopResult = sopChecklist.validateSopChecklist(sopInput);
  if (!sopResult.ok) throw techErr(400, sopChecklist.sopChecklistError(sopResult.missing));
  const checklist = sopResult.checklist;
  const toolsLeft = String(input.toolsLeft ?? input.tools_left ?? '').trim();
  if (!toolsLeft) throw techErr(400, 'Alat tertinggal wajib dinyatakan (isi "tidak ada" bila tidak ada).');
  // Penerimaan pekerjaan (Imam 2026-12-23): tanda tangan TIDAK lagi wajib
  // (kanvas tanda tangan di APK menyebabkan force close, sudah dihapus).
  // Bukti penerimaan = nama penerima + centang "Pekerjaan diterima" +
  // foto sesudah (wajib di bawah). Tanda tangan lama tetap diterima bila
  // antrean aplikasi lama masih mengirimnya, tetapi tidak diwajibkan.
  const receiverName = String(input.receiverName || input.recipientName ||
    input.signatureName || input.signerName || '').trim();
  if (!receiverName) throw techErr(400, 'Nama penerima pekerjaan wajib diisi.');
  const workAccepted = techBool(input.workAccepted ?? input.work_accepted ??
    input.accepted ?? input.pekerjaanDiterima);
  const sigBuffer = files?.signature?.buffer || decodeBase64Image(input.signature || input.signatureBase64, 'Tanda tangan');
  if (sigBuffer && !detectImage(sigBuffer)) throw techErr(400, 'Tanda tangan bukan gambar yang valid.');
  if (!workAccepted && !sigBuffer) {
    throw techErr(400, 'Centang "Pekerjaan diterima" wajib diisi sebelum tiket selesai.');
  }
  const goods = parseGoodsConfirmation(input);
  const noPhoto = goods.noPhoto;
  // Foto sebelum/sesudah: dari kiriman ini atau yang sudah terunggah sebelumnya.
  const beforeInput = files?.before || (input.beforePhoto ? { base64: input.beforePhoto } : null);
  const afterInput = files?.after || (input.afterPhoto ? { base64: input.afterPhoto } : null);
  const beforeMeta = input.beforePhotoMeta || input.photoMeta || input;
  const afterMeta = input.afterPhotoMeta || input.photoMeta || input;
  if (!noPhoto && !beforeInput && Number(row.before_photo_count) < 1) throw techErr(400, 'Foto sebelum wajib ada (kamera langsung + GPS + waktu).');
  if (!noPhoto && !afterInput && Number(row.after_photo_count) < 1) throw techErr(400, 'Foto sesudah wajib ada (kamera langsung + GPS + waktu).');
  // Screenshot RX + speed test sesudah pemasangan/perbaikan: WAJIB.
  const rxInput = files?.rx || (input.rxScreenshot || input.rx_screenshot ? { base64: input.rxScreenshot || input.rx_screenshot } : null);
  const speedInput = files?.speedtest || (input.speedtestScreenshot || input.speedtest_screenshot ? { base64: input.speedtestScreenshot || input.speedtest_screenshot } : null);
  if (!noPhoto && !rxInput && Number(row.rx_photo_count || 0) < 1) throw techErr(400, 'Screenshot RX/redaman wajib ada sesudah pemasangan/perbaikan (hasil cek modem/OLT, cap waktu + GPS).');
  if (!noPhoto && !speedInput && Number(row.speedtest_photo_count || 0) < 1) throw techErr(400, 'Screenshot speed test wajib ada sesudah pemasangan/perbaikan (hasil speed test, cap waktu + GPS).');
  const warrantyDays = input.warrantyDays === undefined || input.warrantyDays === null || input.warrantyDays === ''
    ? null : techInt(input.warrantyDays);
  if (warrantyDays !== null && (warrantyDays < 0 || warrantyDays > 3650)) throw techErr(400, 'warrantyDays harus 0..3650.');
  // Laporan stok wajib dinyatakan eksplisit. Bahan yang dikirim tanpa
  // deklarasi tetap diterima sebagai used demi antrean aplikasi lama,
  // tetapi selesai tanpa bahan DAN tanpa deklarasi tidak lagi bisa lolos.
  const stockItems = techStockReports.parseItems(input);
  const stockUsage = techStockReports.normalizeUsageStatus(input, stockItems);
  if (!stockUsage) {
    throw techErr(400, 'Laporan stok wajib sebelum tiket selesai: pilih stockUsage="used" dan isi bahan, atau stockUsage="none" bila tidak pakai bahan.');
  }
  if (stockUsage === 'none' && ticketStockMaterials(row.id).length) {
    throw techErr(409, 'Tiket ini sudah punya bahan tercatat, deklarasi tidak pakai bahan ditolak.');
  }
  if (stockUsage === 'used' && !stockItems.length && !ticketStockMaterials(row.id).length &&
      !(latestTicketStockReport(row.id)?.usage_status === 'used')) {
    throw techErr(400, 'Ada bahan terpakai wajib diisi minimal satu barang dan jumlahnya, atau pilih tidak pakai bahan.');
  }
  const savedFiles = [];
  try {
    const run = db.transaction(() => {
      if (beforeInput) {
        const p = insertTicketPhoto(actor, row, 'before', beforeInput, beforeMeta, input.beforeClientPhotoId);
        if (p.file_path) savedFiles.push(p.file_path);
      }
      let afterPhotoPath = existingAfterPhotoPath(row.id);
      if (afterInput) {
        const p = insertTicketPhoto(actor, row, 'after', afterInput, afterMeta, input.afterClientPhotoId);
        if (p.file_path) { savedFiles.push(p.file_path); afterPhotoPath = p.file_path; }
      }
      let rxPhotoPath = null; let speedtestPhotoPath = null;
      if (rxInput) {
        const p = insertTicketPhoto(actor, row, 'rx', rxInput,
          input.rxScreenshotMeta || input.rxPhotoMeta || input.screenshotMeta || input, input.rxClientPhotoId);
        if (p.file_path) { savedFiles.push(p.file_path); rxPhotoPath = p.file_path; }
      }
      if (speedInput) {
        const p = insertTicketPhoto(actor, row, 'speedtest', speedInput,
          input.speedtestScreenshotMeta || input.speedScreenshotMeta || input.screenshotMeta || input, input.speedtestClientPhotoId);
        if (p.file_path) { savedFiles.push(p.file_path); speedtestPhotoPath = p.file_path; }
      }
      // Foto bahan khusus bila dikirim; bila tidak, foto sesudah pekerjaan
      // yang memang wajib kamera+GPS menjadi bukti laporan stok.
      let stockPhotoPath = afterPhotoPath;
      let stockPhotoMeta = afterInput ? afterMeta : existingAfterPhotoMeta(row.id);
      if (files?.stock || input.stockPhoto || input.stock_photo) {
        stockPhotoPath = saveStockReportPhoto(input, files?.stock, `stock-ticket-${row.id}`);
        if (stockPhotoPath) savedFiles.push(stockPhotoPath);
        // Foto barang khusus tidak boleh meminjam GPS/waktu foto sesudah.
        stockPhotoMeta = input.stockPhotoMeta || input.stock_photo_meta ||
          input.photoMeta || input.photo_meta || null;
      }
      const stockResult = ensureTicketStockReport(actor, row, input, {
        photoPath: stockPhotoPath, photoMeta: stockPhotoMeta,
        requirePhoto: !noPhoto, source: 'ticket_complete'
      });
      // Tanda tangan hanya disimpan bila aplikasi lama masih mengirimnya.
      const sig = sigBuffer
        ? saveVerifiedImage(sigBuffer, 'signatures', `ticket-${row.id}-signature`, 200)
        : null;
      if (sig) savedFiles.push(sig.filePath);
      const now = techNowLocal();
      let warrantyUntil = null;
      if (warrantyDays !== null) {
        const d = new Date(now.replace(' ', 'T'));
        d.setDate(d.getDate() + warrantyDays);
        const pad = n => String(n).padStart(2, '0');
        warrantyUntil = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      }
      db.prepare(`
        UPDATE tickets SET status = 'resolved', technician_notes = ?, completion_notes = ?, checklist_json = ?,
          customer_signature_path = ?, signature_name = ?, signed_at = ?, completed_at = ?,
          receiver_name = ?, work_accepted = ?, work_accepted_at = ?,
          tools_left = ?, warranty_days = ?, warranty_until = ?, updated_at = (NOW_LOCAL())
        WHERE id = ?
      `).run(notes.slice(0, 5000), notes.slice(0, 5000), JSON.stringify(checklist),
        sig ? sig.filePath : (row.customer_signature_path || ''),
        sig ? receiverName.slice(0, 200) : (row.signature_name || ''),
        sig ? now : (row.signed_at || null), now,
        receiverName.slice(0, 200), workAccepted || sig ? 1 : 0, now,
        toolsLeft.slice(0, 1000), warrantyDays, warrantyUntil, row.id);
      db.prepare(`
        INSERT INTO tech_ticket_events (ticket_id, technician_id, event_type, note, lat, lng, client_event_id, metadata_json)
        VALUES (?, ?, 'completed', ?, ?, ?, ?, ?)
      `).run(row.id, actor.techId, notes.slice(0, 500), techNum(afterMeta.lat), techNum(afterMeta.lng),
        input.clientEventId ? String(input.clientEventId) : null,
        JSON.stringify({ goodsConfirmation: goods.items, receiverName, noPhoto }));
      const materials = stockResult.materials || [];
      const stockReport = stockResult.report;
      let optical = null;
      if (input.rxDbm !== undefined || input.txDbm !== undefined || input.attenuationDb !== undefined) optical = saveOpticalCore(actor, row.id, input);
      let speed = null;
      if (input.downMbps !== undefined || input.upMbps !== undefined) speed = saveSpeedtestResultCore(actor, row.id, input);
      // Bintang dari APK teknisi lama sengaja diabaikan agar penyelesaian
      // tiket tidak gagal dan penilaian tidak bisa dimanipulasi teknisi.
      const rating = null;
      return { materials, stockReport, optical, speed, rating, rxPhotoPath, speedtestPhotoPath, goodsConfirmation: goods.items, receiverName };
    });
    const extra = run();
    const doneTicket = techTicketApi(getTechTicketRow(row.id));
    try {
      techWaNotify.notifyTicketCompleted({ ticket: doneTicket, techName: actor.tech?.name, extra });
    } catch (e) { logger.warn('[TechWA] laporan pengerjaan: ' + e.message); }
    return { ticket: doneTicket, alreadyCompleted: false, ...extra };
  } catch (e) {
    // Transaksi DB batal: berkas foto/tanda tangan yang sempat tertulis ikut dibersihkan.
    // (Foto duplikat dari unggahan sebelumnya tidak dihapus karena bukan milik transaksi ini:
    //  insertTicketPhoto mengembalikan duplicate tanpa menulis berkas baru, tetapi path-nya
    //  tetap tercatat di savedFiles — jaga dengan hanya menghapus bila tiket belum resolved
    //  dan foto itu tidak terdaftar di database.)
    for (const f of savedFiles) {
      const registered = db.prepare('SELECT id FROM tech_ticket_photos WHERE file_path = ?').get(f);
      const sigRegistered = db.prepare('SELECT id FROM tickets WHERE customer_signature_path = ?').get(f);
      const stockRegistered = db.prepare('SELECT id FROM tech_stock_reports WHERE photo_path = ?').get(f);
      if (!registered && !sigRegistered && !stockRegistered) removeUploadedFile(f);
    }
    throw e;
  }
}
function postChatCore(actor, input) {
  const technicianId = actor.isAdmin ? techInt(input.technicianId) : actor.techId;
  if (!technicianId) throw techErr(400, 'technicianId wajib diisi untuk chat admin.');
  if (!techSvc.getTechById(technicianId)) throw techErr(404, 'Teknisi tidak ditemukan.');
  const message = String(input.message || '').trim().slice(0, 4000);
  if (!message) throw techErr(400, 'Pesan chat tidak boleh kosong.');
  const ticketId = techInt(input.ticketId ?? input.ticket_id);
  if (ticketId) {
    const row = getTechTicketRow(ticketId);
    assertTechTicketAccess(actor.isAdmin ? { ...actor, techId: technicianId } : actor, row);
  }
  const senderRole = actor.isAdmin ? 'admin' : 'tech';
  const senderId = actor.isAdmin ? 0 : actor.techId;
  const senderName = actor.isAdmin ? (reqAdminName(actor) || 'Admin') : (actor.tech?.name || 'Teknisi');
  const clientMessageId = input.clientMessageId ? String(input.clientMessageId) : null;
  if (clientMessageId) {
    const dup = db.prepare('SELECT * FROM tech_chat_messages WHERE sender_role = ? AND sender_id = ? AND client_message_id = ?')
      .get(senderRole, senderId, clientMessageId);
    if (dup) return { ...dup, duplicate: true };
  }
  const info = db.prepare(`
    INSERT INTO tech_chat_messages (technician_id, ticket_id, sender_role, sender_id, sender_name, message, is_read_by_tech, is_read_by_admin, client_message_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(technicianId, ticketId || null, senderRole, senderId, senderName, message,
    senderRole === 'tech' ? 1 : 0, senderRole === 'admin' ? 1 : 0, clientMessageId);
  return { ...db.prepare('SELECT * FROM tech_chat_messages WHERE id = ?').get(info.lastInsertRowid), duplicate: false };
}
function reqAdminName(actor) { return actor.adminName || ''; }
function saveDailyReportCore(actor, input) {
  if (actor.isAdmin && !actor.techId) throw techErr(400, 'technicianId wajib diisi.');
  const date = validDateTextWib(input.date || input.reportDate || techTodayLocal());
  if (!date) throw techErr(400, 'Tanggal laporan tidak valid.');
  if (date > techTodayLocal()) throw techErr(400, 'Tanggal laporan tidak boleh di masa depan.');
  const summary = String(input.summary || '').trim().slice(0, 5000);
  if (!summary) throw techErr(400, 'Ringkasan laporan harian wajib diisi.');
  const clientReportId = input.clientReportId ? String(input.clientReportId) : null;
  db.prepare(`
    INSERT INTO tech_daily_reports (technician_id, report_date, summary, obstacles, plan_tomorrow, client_report_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(technician_id, report_date) DO UPDATE SET
      summary = excluded.summary, obstacles = excluded.obstacles, plan_tomorrow = excluded.plan_tomorrow,
      client_report_id = COALESCE(excluded.client_report_id, tech_daily_reports.client_report_id),
      updated_at = (NOW_LOCAL())
  `).run(actor.techId, date, summary, String(input.obstacles || '').trim().slice(0, 3000),
    String(input.planTomorrow || input.plan_tomorrow || '').trim().slice(0, 3000), clientReportId);
  const savedReport = db.prepare('SELECT * FROM tech_daily_reports WHERE technician_id = ? AND report_date = ?').get(actor.techId, date);
  try {
    techWaNotify.notifyDailyReport({
      techId: actor.techId, techName: actor.tech?.name, report: savedReport,
      stats: dailyReportStats(actor.techId, date)
    });
  } catch (e) { logger.warn('[TechWA] laporan harian: ' + e.message); }
  return savedReport;
}
function dailyReportStats(techId, date) {
  const completed = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE technician_id = ? AND status IN ('resolved','closed') AND date(COALESCE(completed_at, updated_at)) = ?`).get(techId, date).c;
  const inProgress = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE technician_id = ? AND status = 'in_progress'`).get(techId).c;
  const events = db.prepare(`SELECT COUNT(*) AS c FROM tech_ticket_events WHERE technician_id = ? AND date(created_at) = ?`).get(techId, date).c;
  const attendance = db.prepare(`SELECT id, check_in_time, check_out_time, status, work_duration_minutes FROM attendance WHERE employee_type = 'technician' AND employee_id = ? AND date(check_in_time) = ? ORDER BY id DESC LIMIT 1`).get(techId, date) || null;
  const materials = db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(quantity),0) AS qty FROM tech_ticket_materials WHERE technician_id = ? AND date(created_at) = ?`).get(techId, date);
  return { date, ticketsCompleted: completed, ticketsInProgressNow: inProgress, events, attendance, materialsUsed: materials };
}


// ── Dashboard, daftar tugas, jadwal ──
router.get('/app/tech/dashboard/full', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const data = techTicketLists(actor, req.query.limit);
    const today = techTodayLocal();
    const tomorrowRow = db.prepare("SELECT date(?, '+1 day') AS d").get(today);
    const filter = techAreaFilter(actor);
    const jadwalBesok = db.prepare(`${TECH_TICKET_SELECT}
      WHERE date(t.scheduled_at) = ? AND (t.technician_id = ? OR (t.status = 'open' AND (t.technician_id IS NULL OR t.technician_id = 0) AND ${filter.where}))
      ORDER BY t.scheduled_at ASC LIMIT 20`).all(tomorrowRow.d, actor.techId, ...filter.params).map(techTicketApi);
    const unreadChat = db.prepare("SELECT COUNT(*) AS c FROM tech_chat_messages WHERE technician_id = ? AND sender_role = 'admin' AND is_read_by_tech = 0").get(actor.techId).c;
    let unreadCustomerChat = 0;
    try { unreadCustomerChat = ticketChat.unreadTotalForTech(actor.techId); } catch (_) {}
    const rating = db.prepare('SELECT COUNT(*) AS c, AVG(stars) AS avg FROM tech_ticket_ratings WHERE technician_id = ?').get(actor.techId);
    res.json({
      success: true,
      data: {
        tech: actor.tech, date: today, serverTime: techNowLocal(),
        counts: data.counts, definitions: data.definitions,
        baru: data.baru, proses: data.proses, selesai: data.selesai,
        terlambat: data.terlambat, jadwalHariIni: data.jadwalHariIni, jadwalBesok,
        unreadChat,
        unreadCustomerChat,
        rating: { count: rating.c, average: rating.avg === null ? null : Math.round(rating.avg * 100) / 100 }
      }
    });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tasks', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const bucket = String(req.query.bucket || 'semua').toLowerCase();
    const data = techTicketLists(actor, req.query.limit || 50);
    if (bucket === 'semua' || bucket === 'all') {
      return res.json({ success: true, data: { counts: data.counts, baru: data.baru, proses: data.proses, selesai: data.selesai, terlambat: data.terlambat, jadwalHariIni: data.jadwalHariIni } });
    }
    const map = { baru: 'baru', new: 'baru', proses: 'proses', in_progress: 'proses', selesai: 'selesai', resolved: 'selesai', terlambat: 'terlambat', overdue: 'terlambat', jadwal: 'jadwalHariIni', schedule: 'jadwalHariIni' };
    if (!map[bucket]) return res.status(400).json({ success: false, message: 'bucket harus baru, proses, selesai, terlambat, jadwal, atau semua.' });
    res.json({ success: true, data: data[map[bucket]], counts: data.counts });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/schedule', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const from = String(req.query.from || techTodayLocal()).slice(0, 10);
    const to = String(req.query.to || db.prepare("SELECT date(?, '+7 day') AS d").get(from).d).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) {
      return res.status(400).json({ success: false, message: 'Rentang tanggal jadwal tidak valid.' });
    }
    const filter = techAreaFilter(actor);
    const rows = db.prepare(`${TECH_TICKET_SELECT}
      WHERE t.scheduled_at IS NOT NULL AND date(t.scheduled_at) BETWEEN ? AND ?
        AND (t.technician_id = ? OR (t.status = 'open' AND (t.technician_id IS NULL OR t.technician_id = 0) AND ${filter.where}))
      ORDER BY t.scheduled_at ASC LIMIT 200`).all(from, to, actor.techId, ...filter.params).map(techTicketApi);
    res.json({ success: true, data: rows, from, to });
  } catch (e) { handleTechError(res, e); }
});

// ── Cari & detail pelanggan ──
function techCustomerApi(c) {
  if (!c) return null;
  const { nik, pppoe_password, hotspot_password, birth_date, ...safe } = c;
  return safe;
}
router.get('/app/tech/customers/search', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const q = String(req.query.q || req.query.search || '').trim();
    if (q.length < 1) return res.json({ success: true, data: [], message: 'Ketik nama, nomor HP, PPPoE, alamat, atau ID pelanggan.' });
    const limit = Math.min(50, Math.max(1, techInt(req.query.limit) || 30));
    const filter = techAreaFilter(actor);
    const like = `%${q.replace(/[%_]/g, '')}%`;
    const rows = db.prepare(`
      SELECT c.id, c.name, c.phone, c.address, c.area, c.status, c.pppoe_username, c.genieacs_tag,
             c.lat, c.lng, c.odp_id, c.pon_port, c.router_id, c.olt_id, c.install_date,
             p.name AS package_name, odp.name AS odp_name, r.name AS router_name
      FROM customers c
      LEFT JOIN packages p ON p.id = c.package_id
      LEFT JOIN odps odp ON odp.id = c.odp_id
      LEFT JOIN routers r ON r.id = c.router_id
      WHERE ${filter.where}
        AND (c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ? OR c.address LIKE ?
             OR c.area LIKE ? OR c.genieacs_tag LIKE ? OR CAST(c.id AS TEXT) = ?)
      ORDER BY c.name ASC LIMIT ?
    `).all(...filter.params, like, like, like, like, like, like, q, limit);
    res.json({ success: true, data: rows, total: rows.length });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/customers/:id', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const customer = customerSvc.getCustomerById(techInt(req.params.id));
    assertTechCustomerAccess(actor, customer);
    const tickets = db.prepare(`${TECH_TICKET_SELECT} WHERE t.customer_id = ? ORDER BY t.created_at DESC LIMIT 20`).all(customer.id).map(techTicketApi);
    res.json({ success: true, data: { customer: techCustomerApi(customer), tickets } });
  } catch (e) { handleTechError(res, e); }
});
function withTechTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms))
  ]);
}
router.get('/app/tech/customers/:id/network', requireTechApiAuth, async (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const customer = customerSvc.getCustomerById(techInt(req.params.id));
    assertTechCustomerAccess(actor, customer);
    // PPPoE dari MikroTik asli; gagal/tidak ada router -> available:false, bukan "offline" karangan.
    let pppoe;
    if (!customer.pppoe_username) {
      pppoe = { available: false, active: null, username: null, reason: 'Pelanggan tidak punya username PPPoE di database.' };
    } else {
      const routers = customer.router_id
        ? db.prepare('SELECT id, name FROM routers WHERE id = ? AND is_active = 1').all(customer.router_id)
        : db.prepare('SELECT id, name FROM routers WHERE is_active = 1').all();
      if (!routers.length) {
        pppoe = { available: false, active: null, username: customer.pppoe_username, reason: 'Tidak ada router MikroTik aktif terdaftar.' };
      } else {
        let checked = 0; const errors = []; let session = null; let sessionRouter = null;
        for (const r of routers) {
          try {
            const actives = await withTechTimeout(mikrotikService.getPppoeActive(r.id), 6000, 'MikroTik');
            checked++;
            const hit = (actives || []).find(s => String(s.name || '').toLowerCase() === String(customer.pppoe_username).toLowerCase());
            if (hit) { session = hit; sessionRouter = r; break; }
          } catch (err) { errors.push(`${r.name}: ${err.message}`); }
        }
        if (session) {
          pppoe = {
            available: true, active: true, username: customer.pppoe_username,
            ip: session.address || null, uptime: session.uptime || null,
            callerId: session['caller-id'] || session.callerId || null,
            routerId: sessionRouter.id, routerName: sessionRouter.name, checkedRouters: checked
          };
        } else if (checked > 0) {
          pppoe = {
            available: true, active: false, username: customer.pppoe_username, ip: null, uptime: null,
            reason: 'Username tidak ditemukan di sesi PPPoE aktif router yang berhasil diperiksa.',
            checkedRouters: checked, routerErrors: errors
          };
        } else {
          pppoe = { available: false, active: null, username: customer.pppoe_username, reason: 'MikroTik tidak bisa dihubungi.', routerErrors: errors };
        }
      }
    }
    // Modem/RX dari ACS asli.
    let modem;
    const tag = String(customer.genieacs_tag || customer.pppoe_username || '').trim();
    if (!tag) {
      modem = { available: false, rxPowerDbm: null, reason: 'Pelanggan tidak punya tag ACS / username PPPoE untuk dicari di ACS.' };
    } else {
      try {
        const device = await withTechTimeout(customerDevice.getCustomerDeviceData(tag), 8000, 'ACS');
        if (!device || device.status === 'Tidak ditemukan') {
          modem = { available: false, rxPowerDbm: null, reason: 'Perangkat tidak ditemukan di ACS.' };
        } else {
          const rx = techNum(device.rxPower);
          modem = {
            available: true,
            status: device.status || null,
            rxPowerDbm: rx,
            rxRaw: device.rxPower ?? null,
            rxReason: rx === null ? 'ACS tidak melaporkan RX power perangkat ini.' : null,
            serialNumber: device.serialNumber && device.serialNumber !== '-' ? device.serialNumber : null,
            model: device.model && device.model !== '-' ? device.model : null,
            softwareVersion: device.softwareVersion && device.softwareVersion !== '-' ? device.softwareVersion : null,
            ssid: device.ssid && device.ssid !== '-' ? device.ssid : null,
            pppoeIp: device.pppoeIP && device.pppoeIP !== '-' ? device.pppoeIP : null,
            pppoeUsername: device.pppoeUsername && device.pppoeUsername !== '-' ? device.pppoeUsername : null,
            uptime: device.uptime && device.uptime !== '-' ? device.uptime : null,
            lastInform: device.lastInform && device.lastInform !== '-' ? device.lastInform : null,
            connectedUsers: Array.isArray(device.connectedUsers) ? device.connectedUsers : []
          };
        }
      } catch (err) {
        modem = { available: false, rxPowerDbm: null, reason: 'ACS tidak bisa dihubungi: ' + err.message };
      }
    }
    const odp = customer.odp_id ? odpPortInfo(customer.odp_id) : null;
    res.json({
      success: true,
      data: {
        customer: techCustomerApi(customer),
        pppoe, modem, odp,
        checkedAt: techNowLocal()
      }
    });
  } catch (e) { handleTechError(res, e); }
});

// ── Tiket: buat, detail, event, timer, foto, checklist, bahan, selesai ──
router.post('/app/tech/tickets/create', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const result = createTechTicketCore(actor, req.body || {});
    res.status(result.duplicate ? 200 : 201).json({ success: true, data: result.ticket, duplicate: result.duplicate });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tickets/:id', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertTechTicketAccess(actor, row);
    const events = db.prepare('SELECT * FROM tech_ticket_events WHERE ticket_id = ? ORDER BY created_at ASC, id ASC').all(row.id);
    const photos = db.prepare('SELECT * FROM tech_ticket_photos WHERE ticket_id = ? ORDER BY created_at ASC, id ASC').all(row.id);
    const materials = db.prepare(`SELECT m.*, i.name AS item_name FROM tech_ticket_materials m LEFT JOIN inventory_items i ON i.id = m.item_id WHERE m.ticket_id = ? ORDER BY m.id ASC`).all(row.id);
    const rating = db.prepare('SELECT * FROM tech_ticket_ratings WHERE ticket_id = ?').get(row.id) || null;
    const customer = row.customer_id ? techCustomerApi(customerSvc.getCustomerById(row.customer_id)) : null;
    res.json({ success: true, data: { ticket: techTicketApi(row), customer, events, photos, materials, rating } });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/event', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const result = addTicketEventCore(actor, req.params.id, req.body || {});
    res.json({ success: true, data: result, duplicate: result.duplicate });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tickets/:id/timer', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertTechTicketAccess(actor, row);
    const t = techTicketApi(row);
    const nowMs = new Date(techNowLocal().replace(' ', 'T')).getTime();
    const since = (v) => v ? Math.max(0, Math.round((nowMs - new Date(String(v).replace(' ', 'T')).getTime()) / 1000)) : null;
    res.json({
      success: true,
      data: {
        ticketId: row.id, status: row.status, serverTime: techNowLocal(),
        startedTripAt: row.started_trip_at, arrivedAt: row.arrived_at,
        workStartedAt: row.work_started_at, completedAt: row.completed_at,
        tripSeconds: row.arrived_at && row.started_trip_at ? since(row.started_trip_at) - since(row.arrived_at) : null,
        workSecondsElapsed: row.completed_at ? (t.work_minutes === null ? null : t.work_minutes * 60) : since(row.work_started_at || row.arrived_at),
        tripMinutes: t.trip_minutes, workMinutes: t.work_minutes, totalMinutes: t.total_minutes
      }
    });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/photos', requireTechApiAuth, techUpload.single('photo'), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertOwnTicket(actor, row);
    const body = req.body || {};
    const phase = String(body.phase || 'other').toLowerCase();
    const image = req.file ? { buffer: req.file.buffer } : { base64: body.photo || body.base64 };
    const photo = insertTicketPhoto(actor, row, phase, image, body, body.clientPhotoId);
    res.status(photo.duplicate ? 200 : 201).json({ success: true, data: photo, duplicate: Boolean(photo.duplicate) });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tickets/:id/photos', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertTechTicketAccess(actor, row);
    const photos = db.prepare('SELECT * FROM tech_ticket_photos WHERE ticket_id = ? ORDER BY created_at ASC, id ASC').all(row.id);
    res.json({ success: true, data: photos });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tickets/:id/checklist', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertTechTicketAccess(actor, row);
    const saved = techTicketApi(row).checklist;
    let template = sopChecklist.sopChecklistTemplate();
    try {
      const raw = getSetting('tech_checklist_template', '');
      const parsed = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed) && parsed.length) {
        // Template admin hanya menambah item; item SOP baku tetap wajib.
        const extra = normalizeChecklist(parsed).filter(item =>
          !sopChecklist.SOP_CHECKLIST_ITEMS.some(l =>
            sopChecklist.normalizeLabel(l) === sopChecklist.normalizeLabel(item.label)));
        template = [...sopChecklist.sopChecklistTemplate(), ...extra];
      }
    } catch (_) {}
    res.json({
      success: true,
      data: {
        checklist: saved,
        template,
        note: 'Checklist SOP baku wajib dicentang semua sebelum tiket bisa diselesaikan.'
      }
    });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/checklist', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    res.json({ success: true, data: saveChecklistCore(actor, req.params.id, req.body || {}) });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tickets/:id/materials', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertTechTicketAccess(actor, row);
    const materials = db.prepare(`SELECT m.*, i.name AS item_name FROM tech_ticket_materials m LEFT JOIN inventory_items i ON i.id = m.item_id WHERE m.ticket_id = ? ORDER BY m.id ASC`).all(row.id);
    res.json({ success: true, data: materials });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/materials', requireTechApiAuth, techUpload.single('photo'), (req, res) => {
  let savedPhotoPath = '';
  try {
    const actor = resolveTechActor(req);
    const body = { ...(req.body || {}) };
    for (const key of ['materials', 'items', 'stockPhotoMeta', 'photoMeta', 'afterPhotoMeta']) {
      if (typeof body[key] === 'string' && ['[', '{'].includes(body[key].trim().charAt(0))) {
        try { body[key] = JSON.parse(body[key]); } catch (_) {}
      }
    }
    if (req.file || body.stockPhoto || body.photo) {
      savedPhotoPath = saveStockReportPhoto(body, req.file, `stock-ticket-${req.params.id}`);
    }
    const data = addMaterialsCore(actor, req.params.id, body, { photoPath: savedPhotoPath });
    if (savedPhotoPath && data.report?.photo_path !== savedPhotoPath) removeUploadedFile(savedPhotoPath);
    res.status(201).json({
      success: true, data, report: data.report || null,
      message: 'Bahan tercatat, stok berkurang, laporan menunggu verifikasi admin.'
    });
  } catch (e) {
    if (savedPhotoPath) removeUploadedFile(savedPhotoPath);
    handleTechError(res, e);
  }
});
// Laporan pengeluaran/penggunaan stok di luar penyelesaian tiket.
// Wajib barang+jumlah, keperluan, dan foto bukti; stok langsung berkurang
// dan laporan masuk antre verifikasi admin.
router.post('/app/tech/stock-usage', requireTechApiAuth, techUpload.single('photo'), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const body = { ...(req.body || {}) };
    for (const key of ['materials', 'items', 'stockPhotoMeta', 'photoMeta', 'afterPhotoMeta']) {
      if (typeof body[key] === 'string' && ['[', '{'].includes(body[key].trim().charAt(0))) {
        try { body[key] = JSON.parse(body[key]); } catch (_) {}
      }
    }
    const report = createStandaloneStockReportCore(actor, body, req.file || null);
    res.status(report.duplicate ? 200 : 201).json({
      success: true, data: report,
      message: report.duplicate
        ? 'Laporan stok sudah pernah diterima, stok tidak dipotong lagi.'
        : 'Laporan stok tercatat, stok berkurang, menunggu verifikasi admin.'
    });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/stock-usage', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const data = techStockReports.listTechStockReports({
      technicianId: actor.techId,
      status: req.query.status || '',
      limit: req.query.limit || 100
    });
    res.json({ success: true, data, pending: data.filter(r => r.status === 'pending').length });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/stock-usage/:id', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const report = techStockReports.getTechStockReport(req.params.id);
    if (!report) throw techErr(404, 'Laporan stok tidak ditemukan.');
    if (!actor.isAdmin && Number(report.technician_id) !== Number(actor.techId)) {
      throw techErr(403, 'Laporan stok milik teknisi lain.');
    }
    res.json({ success: true, data: report });
  } catch (e) { handleTechError(res, e); }
});
// ── Stok bawaan saya (per teknisi) ──
// Teknisi mengambil barang dari gudang / mengembalikan sisa; tercatat
// sebagai bawaan dirinya. Admin juga bisa atas nama teknisi tertentu.
router.get('/app/tech/stock-holdings', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const holdings = techStockHoldings.listHoldings({ technicianId: actor.techId });
    res.json({
      success: true,
      data: {
        technician_id: actor.techId,
        technician_name: actor.tech?.name || '',
        holdings,
        total_kinds: holdings.length,
        total_quantity: holdings.reduce((sum, h) => sum + Number(h.quantity || 0), 0)
      }
    });
  } catch (e) { handleTechError(res, e); }
});
function techStockHoldingTransfer(direction) {
  return (req, res) => {
    try {
      const actor = resolveTechActor(req, { requireTechId: true });
      const body = req.body || {};
      const input = {
        ...body,
        technicianId: actor.techId,
        actor: actor.isAdmin
          ? (req.admin?.name || req.admin?.username || 'Admin')
          : (actor.tech?.name || 'Teknisi'),
        clientRef: body.clientRef || body.client_ref || body.clientOpId || ''
      };
      const data = direction === 'issue'
        ? techStockHoldings.issueToTechnician(input)
        : techStockHoldings.returnFromTechnician(input);
      res.status(data.duplicate ? 200 : 201).json({
        success: true, data,
        message: data.duplicate
          ? 'Serah terima stok sudah pernah tercatat, tidak dipindah lagi.'
          : direction === 'issue'
            ? `${data.quantity} ${data.unit} ${data.item_name} kini bawaan Anda (${data.holding_quantity}), gudang sisa ${data.gudang_available}.`
            : `${data.quantity} ${data.unit} ${data.item_name} kembali ke gudang. Bawaan Anda sekarang ${data.holding_quantity}.`
      });
    } catch (e) { handleTechError(res, e); }
  };
}
router.post('/app/tech/stock-holdings/take', requireTechApiAuth, techStockHoldingTransfer('issue'));
router.post('/app/tech/stock-holdings/return', requireTechApiAuth, techStockHoldingTransfer('return'));

// ── Serah terima stok antar teknisi ──
// Pengirim mengajukan dari bawaan sendiri; penerima wajib menerima/menolak.
// Pemegang hanya berpindah saat diterima (service, satu transaksi).
function notifyStockTransfer(transfer, event) {
  try {
    const itemsText = (transfer.items || [])
      .map(i => `${i.item_name || 'Barang'} x${i.quantity} ${i.unit || 'pcs'}`).join(', ');
    const titles = {
      created: '🤝 Serah terima stok menunggu penerima',
      accepted: '✅ Serah terima stok diterima',
      rejected: '↩️ Serah terima stok ditolak',
      cancelled: '🚫 Serah terima stok dibatalkan'
    };
    adminNotify.notify({
      dedupeKey: `stock_transfer:${transfer.id}:${event}`,
      type: 'stock_transfer', severity: 'info',
      title: titles[event] || titles.created,
      body: `${transfer.from_technician_name || 'Teknisi'} -> ${transfer.to_technician_name || 'Teknisi'}: ${itemsText}.` +
        (transfer.decision_note ? ` Catatan: ${transfer.decision_note}` : ''),
      speech: event === 'created'
        ? `Serah terima stok dari ${transfer.from_technician_name || 'teknisi'} menunggu diterima ${transfer.to_technician_name || 'teknisi'}.`
        : `Serah terima stok ${event === 'accepted' ? 'diterima' : event === 'rejected' ? 'ditolak' : 'dibatalkan'}.`,
      payload: { stockTransferId: transfer.id,
        fromTechnicianId: transfer.from_technician_id,
        toTechnicianId: transfer.to_technician_id }
    });
  } catch (e) { logger.warn('[StockTransfer] notifikasi: ' + e.message); }
}
function createStockTransferCore(actor, body = {}) {
  if (actor.isAdmin) throw techErr(403, 'Serah terima antar teknisi dibuat dari akun teknisi pengirim.');
  const transfer = techStockTransfers.createTransfer({
    ...body,
    fromTechnicianId: actor.techId,
    clientTransferId: body.clientTransferId || body.client_transfer_id || body.clientOpId || null
  });
  if (!transfer.duplicate) notifyStockTransfer(transfer, 'created');
  return transfer;
}
function decideStockTransferCore(actor, transferId, body = {}) {
  const transfer = techStockTransfers.decideTransfer(transferId, {
    decision: body.decision || body.status,
    note: body.note || body.decisionNote || '',
    actorTechnicianId: actor.techId || null,
    isAdmin: actor.isAdmin === true
  });
  notifyStockTransfer(transfer, transfer.status);
  return transfer;
}
router.get('/app/tech/stock-transfers', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const transfers = techStockTransfers.listTransfers({
      technicianId: actor.techId, status: req.query.status || '', limit: req.query.limit || 100
    });
    const technicians = db.prepare(
      'SELECT id, name, area FROM technicians WHERE is_active = 1 AND id != ? ORDER BY name ASC'
    ).all(actor.techId);
    res.json({ success: true, data: {
      technician_id: actor.techId,
      balances: techStockTransfers.listBalances(actor.techId),
      transfers,
      technicians,
      pending_incoming: transfers.filter(t =>
        t.status === 'pending' && Number(t.to_technician_id) === Number(actor.techId)).length
    } });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/stock-transfers', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const transfer = createStockTransferCore(actor, req.body || {});
    res.status(transfer.duplicate ? 200 : 201).json({ success: true, data: transfer,
      message: transfer.duplicate
        ? 'Serah terima sudah pernah diajukan, tidak dibuat dobel.'
        : `Serah terima diajukan ke ${transfer.to_technician_name}; menunggu diterima penerima.` });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/stock-transfers/:id/decide', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const transfer = decideStockTransferCore(actor, req.params.id, req.body || {});
    const messages = {
      accepted: 'Serah terima diterima; stok kini bawaan Anda.',
      rejected: 'Serah terima ditolak; stok tetap bawaan pengirim.',
      cancelled: 'Serah terima dibatalkan; stok tetap bawaan pengirim.'
    };
    res.json({ success: true, data: transfer, message: messages[transfer.status] || 'Serah terima diperbarui.' });
  } catch (e) { handleTechError(res, e); }
});
const techCompleteUpload = techUpload.fields([
  { name: 'photoBefore', maxCount: 1 }, { name: 'beforePhoto', maxCount: 1 },
  { name: 'photoAfter', maxCount: 1 }, { name: 'afterPhoto', maxCount: 1 },
  { name: 'signature', maxCount: 1 }, { name: 'stockPhoto', maxCount: 1 }, { name: 'photo', maxCount: 1 },
  { name: 'rxScreenshot', maxCount: 1 }, { name: 'speedtestScreenshot', maxCount: 1 }
]);
router.post('/app/tech/tickets/:id/complete', requireTechApiAuth, techCompleteUpload, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const body = { ...(req.body || {}) };
    // Field multipart yang berisi JSON / metadata bersarang.
    for (const key of ['checklist', 'materials', 'items', 'goodsConfirmation', 'beforePhotoMeta', 'afterPhotoMeta', 'photoMeta', 'rxScreenshotMeta', 'speedtestScreenshotMeta', 'screenshotMeta']) {
      if (typeof body[key] === 'string' && body[key].trim().startsWith('[') || typeof body[key] === 'string' && body[key].trim().startsWith('{')) {
        try { body[key] = JSON.parse(body[key]); } catch (_) {}
      }
    }
    const f = req.files || {};
    const files = {
      before: (f.photoBefore?.[0] || f.beforePhoto?.[0]) ? { buffer: (f.photoBefore?.[0] || f.beforePhoto?.[0]).buffer } : null,
      after: (f.photoAfter?.[0] || f.afterPhoto?.[0]) ? { buffer: (f.photoAfter?.[0] || f.afterPhoto?.[0]).buffer } : null,
      signature: f.signature?.[0] ? { buffer: f.signature[0].buffer } : null,
      stock: (f.stockPhoto?.[0] || f.photo?.[0]) ? { buffer: (f.stockPhoto?.[0] || f.photo?.[0]).buffer } : null,
      rx: f.rxScreenshot?.[0] ? { buffer: f.rxScreenshot[0].buffer } : null,
      speedtest: f.speedtestScreenshot?.[0] ? { buffer: f.speedtestScreenshot[0].buffer } : null
    };
    const result = completeTicketCore(actor, req.params.id, body, files);
    res.json({ success: true, data: result, message: result.alreadyCompleted ? 'Tiket sudah selesai sebelumnya.' : 'Tiket selesai.' });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/rating', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    res.json({ success: true, data: saveRatingCore(actor, req.params.id, req.body || {}) });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/optical', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    res.json({ success: true, data: saveOpticalCore(actor, req.params.id, req.body || {}) });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/speedtest-result', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    res.json({ success: true, data: saveSpeedtestResultCore(actor, req.params.id, req.body || {}) });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/tools-left', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    res.json({ success: true, data: saveToolsLeftCore(actor, req.params.id, req.body || {}) });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/tickets/:id/warranty', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const row = getTechTicketRow(req.params.id);
    assertTechTicketAccess(actor, row);
    const now = techNowLocal();
    res.json({
      success: true,
      data: {
        ticketId: row.id, warrantyDays: row.warranty_days, warrantyUntil: row.warranty_until,
        active: row.warranty_until ? String(row.warranty_until) >= now : null,
        note: row.warranty_until ? null : 'Garansi belum dicatat untuk tiket ini.'
      }
    });
  } catch (e) { handleTechError(res, e); }
});


// ── Inventory & ODP terdekat ──
router.get('/app/tech/inventory', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    techStockHoldings.ensureTechStockHoldingSchema(db);
    const q = String(req.query.q || '').trim();
    const categoryId = techInt(req.query.categoryId);
    const onlyAvailable = techBool(req.query.onlyAvailable);
    const params = [];
    let where = '1=1';
    if (q) { where += ' AND (i.name LIKE ? OR i.brand LIKE ? OR i.model LIKE ? OR c.name LIKE ?)'; const like = `%${q.replace(/[%_]/g, '')}%`; params.push(like, like, like, like); }
    if (categoryId) { where += ' AND i.category_id = ?'; params.push(categoryId); }
    if (onlyAvailable) where += " AND COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND (s.status = 'available' OR (s.status = 'with_technician' AND s.holder_technician_id = " + Number(actor.techId || 0) + "))),0) > 0";
    const items = db.prepare(`
      SELECT i.*, c.name AS category_name,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'available'),0) AS stock_available,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'assigned'),0) AS stock_assigned,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'with_technician'),0) AS stock_with_technician,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'with_technician' AND s.holder_technician_id = ${Number(actor.techId || 0)}),0) AS stock_mine,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND s.status = 'broken'),0) AS stock_broken
      FROM inventory_items i LEFT JOIN inventory_categories c ON c.id = i.category_id
      WHERE ${where} ORDER BY i.name ASC LIMIT 500
    `).all(...params).map(item => ({
      ...item,
      low_stock: Number(item.stock_available) <= Number(item.min_stock || 0),
      available_units: db.prepare(`SELECT id, serial_number, quantity, condition, location FROM inventory_stock WHERE item_id = ? AND status = 'available' ORDER BY created_at ASC, id ASC LIMIT 100`).all(item.id),
      my_units: actor.techId
        ? db.prepare(`SELECT id, serial_number, quantity, condition, location FROM inventory_stock WHERE item_id = ? AND status = 'with_technician' AND holder_technician_id = ? ORDER BY created_at ASC, id ASC LIMIT 100`).all(item.id, actor.techId)
        : []
    }));
    const categories = db.prepare('SELECT * FROM inventory_categories ORDER BY name ASC').all();
    const myHoldings = actor.techId
      ? techStockHoldings.listHoldings({ technicianId: actor.techId }) : [];
    res.json({
      success: true,
      data: { items, categories, my_holdings: myHoldings, technician_id: actor.techId || null },
      total: items.length
    });
  } catch (e) { handleTechError(res, e); }
});
function odpPortInfo(odpId) {
  const odp = db.prepare('SELECT o.*, olt.name AS olt_name FROM odps o LEFT JOIN olts olt ON olt.id = o.olt_id WHERE o.id = ?').get(odpId);
  if (!odp) return null;
  const capacity = Number(odp.port_capacity || 16) || 16;
  const assigned = db.prepare('SELECT id, name, pon_port FROM customers WHERE odp_id = ? ORDER BY name ASC').all(odp.id);
  const usedPorts = [...new Set(assigned.map(c => String(c.pon_port || '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'id-ID', { numeric: true }));
  const usedNumeric = new Set(usedPorts.map(p => techInt(p)).filter(n => n !== null && n >= 1 && n <= capacity));
  const freePorts = [];
  for (let i = 1; i <= capacity; i++) if (!usedNumeric.has(i)) freePorts.push(i);
  const occupiedEstimate = Math.max(assigned.length, usedPorts.length);
  return {
    ...odp,
    port_capacity: capacity,
    assigned_customer_count: assigned.length,
    assigned_customers: assigned,
    used_ports: usedPorts,
    free_ports: freePorts,
    free_port_count: Math.max(0, capacity - occupiedEstimate),
    port_note: assigned.length !== usedPorts.length
      ? 'Jumlah pelanggan terhubung dan nomor port tercatat tidak sama; port kosong dihitung dari yang lebih besar agar tidak overclaim.'
      : null
  };
}
router.get('/app/tech/odps/nearest', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const { lat, lng } = techLatLng(req.query.lat, req.query.lng, true);
    const limit = Math.min(50, Math.max(1, techInt(req.query.limit) || 10));
    const onlyFree = techBool(req.query.onlyFree);
    const odps = db.prepare('SELECT id, lat, lng FROM odps').all();
    const withDistance = [];
    let withoutCoords = 0;
    for (const o of odps) {
      const olat = techNum(o.lat); const olng = techNum(o.lng);
      if (olat === null || olng === null || (olat === 0 && olng === 0)) { withoutCoords++; continue; }
      withDistance.push({ id: o.id, distance_m: haversineMeters(lat, lng, olat, olng) });
    }
    withDistance.sort((a, b) => a.distance_m - b.distance_m);
    let result = [];
    for (const entry of withDistance) {
      if (result.length >= limit) break;
      const info = odpPortInfo(entry.id);
      if (onlyFree && info.free_port_count <= 0) continue;
      result.push({ ...info, distance_m: entry.distance_m, distance_km: Math.round(entry.distance_m / 10) / 100 });
    }
    res.json({
      success: true, data: result,
      meta: { from: { lat, lng }, odpWithCoordinates: withDistance.length, odpWithoutCoordinates: withoutCoords, totalOdp: odps.length }
    });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/odps/:id/ports', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const info = odpPortInfo(techInt(req.params.id));
    if (!info) return res.status(404).json({ success: false, message: 'ODP tidak ditemukan.' });
    res.json({ success: true, data: info });
  } catch (e) { handleTechError(res, e); }
});

// ── Riwayat & penilaian ──
router.get('/app/tech/history', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const limit = Math.min(200, Math.max(1, techInt(req.query.limit) || 50));
    const params = [actor.techId];
    let where = "t.technician_id = ? AND t.status IN ('resolved','closed')";
    if (req.query.from) { where += ' AND date(COALESCE(t.completed_at, t.updated_at)) >= ?'; params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) { where += ' AND date(COALESCE(t.completed_at, t.updated_at)) <= ?'; params.push(String(req.query.to).slice(0, 10)); }
    const rows = db.prepare(`${TECH_TICKET_SELECT} WHERE ${where} ORDER BY COALESCE(t.completed_at, t.updated_at) DESC LIMIT ?`)
      .all(...params, limit).map(techTicketApi);
    const rating = db.prepare('SELECT COUNT(*) AS c, AVG(stars) AS avg FROM tech_ticket_ratings WHERE technician_id = ?').get(actor.techId);
    const distribution = db.prepare('SELECT stars, COUNT(*) AS c FROM tech_ticket_ratings WHERE technician_id = ? GROUP BY stars ORDER BY stars ASC').all(actor.techId);
    res.json({
      success: true, data: rows,
      rating: {
        count: rating.c,
        average: rating.avg === null ? null : Math.round(rating.avg * 100) / 100,
        distribution,
        note: rating.c ? null : 'Belum ada penilaian bintang tercatat.'
      }
    });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/ratings/summary', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const rating = db.prepare('SELECT COUNT(*) AS c, AVG(stars) AS avg FROM tech_ticket_ratings WHERE technician_id = ?').get(actor.techId);
    const distribution = db.prepare('SELECT stars, COUNT(*) AS c FROM tech_ticket_ratings WHERE technician_id = ? GROUP BY stars ORDER BY stars ASC').all(actor.techId);
    const recent = db.prepare(`SELECT r.*, c.name AS customer_name, t.subject FROM tech_ticket_ratings r
      LEFT JOIN customers c ON c.id = r.customer_id LEFT JOIN tickets t ON t.id = r.ticket_id
      WHERE r.technician_id = ? ORDER BY r.created_at DESC LIMIT 20`).all(actor.techId);
    res.json({
      success: true,
      data: {
        count: rating.c,
        average: rating.avg === null ? null : Math.round(rating.avg * 100) / 100,
        distribution, recent
      }
    });
  } catch (e) { handleTechError(res, e); }
});

// ── Chat teknisi <-> admin ──
router.get('/app/tech/chat', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const afterId = techInt(req.query.afterId) || 0;
    const limit = Math.min(200, Math.max(1, techInt(req.query.limit) || 100));
    const params = [actor.techId, afterId];
    let where = 'technician_id = ? AND id > ?';
    const ticketId = techInt(req.query.ticketId);
    if (ticketId) { where += ' AND ticket_id = ?'; params.push(ticketId); }
    const rows = afterId > 0
      ? db.prepare(`SELECT * FROM tech_chat_messages WHERE ${where} ORDER BY id ASC LIMIT ?`).all(...params, limit)
      : db.prepare(`SELECT * FROM tech_chat_messages WHERE ${where.replace(' AND id > ?', '')} ORDER BY id DESC LIMIT ?`)
          .all(params[0], ...(ticketId ? [ticketId] : []), limit).reverse();
    const unread = actor.isAdmin
      ? db.prepare("SELECT COUNT(*) AS c FROM tech_chat_messages WHERE technician_id = ? AND sender_role = 'tech' AND is_read_by_admin = 0").get(actor.techId).c
      : db.prepare("SELECT COUNT(*) AS c FROM tech_chat_messages WHERE technician_id = ? AND sender_role = 'admin' AND is_read_by_tech = 0").get(actor.techId).c;
    res.json({ success: true, data: rows, unread });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/chat', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    actor.adminName = String(req.tech?.name || req.tech?.username || 'Admin');
    const msg = postChatCore(actor, req.body || {});
    res.status(msg.duplicate ? 200 : 201).json({ success: true, data: msg, duplicate: Boolean(msg.duplicate) });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/chat/read', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const upToId = techInt(req.body?.upToId) || Number.MAX_SAFE_INTEGER;
    if (actor.isAdmin) {
      db.prepare("UPDATE tech_chat_messages SET is_read_by_admin = 1 WHERE technician_id = ? AND sender_role = 'tech' AND id <= ?").run(actor.techId, upToId);
    } else {
      db.prepare("UPDATE tech_chat_messages SET is_read_by_tech = 1 WHERE technician_id = ? AND sender_role = 'admin' AND id <= ?").run(actor.techId, upToId);
    }
    res.json({ success: true, message: 'Chat ditandai terbaca.' });
  } catch (e) { handleTechError(res, e); }
});

// ── Chat teknisi <-> pelanggan per tiket (admin melihat semua) ──
// Teknisi hanya tiket miliknya; admin utama boleh melihat/membalas semua;
// kasir ditolak tegas (kasir hanya pembayaran).
function ticketChatActorFromTechReq(req) {
  const role = String(req.tech?.role || '');
  if (role === 'cashier') throw techErr(403, 'Kasir tidak dapat mengakses chat teknisi-pelanggan.');
  if (role === 'admin' || role === 'root') {
    return { role: 'admin', id: 0, name: String(req.tech?.name || req.tech?.username || 'Admin') };
  }
  const actor = resolveTechActor(req, { requireTechId: true });
  return { role: 'tech', id: actor.techId, name: actor.tech?.name || 'Teknisi' };
}
router.get('/app/tech/tickets/:id/customer-chat', requireTechApiAuth, (req, res) => {
  try {
    const actor = ticketChatActorFromTechReq(req);
    const data = ticketChat.listMessages(actor, req.params.id, req.query);
    res.json({ success: true, data: data.messages, ticket: data.ticket, unread: data.unread });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/customer-chat', requireTechApiAuth, (req, res) => {
  try {
    const actor = ticketChatActorFromTechReq(req);
    const result = ticketChat.postMessage(actor, req.params.id, req.body || {});
    notifyTicketChat(result, actor.role);
    res.status(result.duplicate ? 200 : 201).json({ success: true, duplicate: result.duplicate, data: result.message, profanityWarning: result.profanityWarning || null });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/tickets/:id/customer-chat/read', requireTechApiAuth, (req, res) => {
  try {
    const actor = ticketChatActorFromTechReq(req);
    const data = ticketChat.markRead(actor, req.params.id, req.body?.upToId);
    res.json({ success: true, unread: data.unread, message: 'Chat ditandai terbaca.' });
  } catch (e) { handleTechError(res, e); }
});

// ── Template balasan chat sopan teknisi ──
// Ketuk template -> teks sopan terisi otomatis (nama pelanggan, nama
// teknisi, salam sesuai jam WIB), masih bisa diedit sebelum dikirim.
// Kasir ditolak (kasir hanya pembayaran). Bila ticketId diisi, akses
// tiket divalidasi sama seperti chat-nya.
router.get('/app/tech/chat-templates', requireTechApiAuth, (req, res) => {
  try {
    const actor = ticketChatActorFromTechReq(req);
    let customerName = String(req.query.customerName || '').trim();
    let technicianName = actor.name;
    const ticketId = techInt(req.query.ticketId);
    if (ticketId) {
      const ticket = ticketChat.getTicket(ticketId);
      ticketChat.assertAccess(actor, ticket);
      customerName = ticket.customer_name || customerName;
      technicianName = ticket.technician_name || technicianName;
    }
    res.json({
      success: true,
      data: techChatTemplates.listTemplates({ customerName, technicianName, ticketId }),
      note: 'Ketuk template untuk mengisi pesan, periksa dulu, lalu kirim.'
    });
  } catch (e) { handleTechError(res, e); }
});

// ── SOP ──
router.get('/app/tech/sop', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim();
    const params = [];
    let where = 'is_active = 1';
    if (q) { where += ' AND (title LIKE ? OR content LIKE ? OR category LIKE ?)'; const like = `%${q.replace(/[%_]/g, '')}%`; params.push(like, like, like); }
    if (category) { where += ' AND category = ?'; params.push(category); }
    let docs = db.prepare(`SELECT * FROM tech_sop_documents WHERE ${where} ORDER BY sort_order ASC, title ASC`).all(...params);
    let note = null;
    if (!docs.length) {
      const settingText = String(getSetting('tech_sop_text', '') || '').trim();
      if (settingText && !q && !category) {
        docs = [{ id: null, title: 'SOP Teknisi', category: '', content: settingText, version: '', source: 'settings' }];
      } else {
        note = 'SOP belum diisi admin. Admin dapat mengisi lewat POST /app/tech/sop.';
      }
    }
    res.json({ success: true, data: docs, note });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/sop', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    if (!actor.isAdmin) throw techErr(403, 'Hanya admin yang dapat mengubah SOP.');
    const body = req.body || {};
    const title = String(body.title || '').trim().slice(0, 300);
    const content = String(body.content || '').trim().slice(0, 50000);
    if (!title || !content) throw techErr(400, 'title dan content SOP wajib diisi.');
    const id = techInt(body.id);
    if (id) {
      const existing = db.prepare('SELECT id FROM tech_sop_documents WHERE id = ?').get(id);
      if (!existing) throw techErr(404, 'Dokumen SOP tidak ditemukan.');
      db.prepare(`UPDATE tech_sop_documents SET title = ?, category = ?, content = ?, version = ?, sort_order = ?,
        is_active = ?, updated_at = (NOW_LOCAL()) WHERE id = ?`)
        .run(title, String(body.category || '').trim().slice(0, 100), content, String(body.version || '').trim().slice(0, 50),
          techInt(body.sortOrder) || 0, body.isActive === false ? 0 : 1, id);
      return res.json({ success: true, data: db.prepare('SELECT * FROM tech_sop_documents WHERE id = ?').get(id) });
    }
    const info = db.prepare(`INSERT INTO tech_sop_documents (title, category, content, version, sort_order, created_by) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(title, String(body.category || '').trim().slice(0, 100), content, String(body.version || '').trim().slice(0, 50),
        techInt(body.sortOrder) || 0, String(req.tech?.username || req.tech?.name || 'admin'));
    res.status(201).json({ success: true, data: db.prepare('SELECT * FROM tech_sop_documents WHERE id = ?').get(info.lastInsertRowid) });
  } catch (e) { handleTechError(res, e); }
});

// ── Laporan harian ──
router.get('/app/tech/daily-report', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const date = validDateTextWib(req.query.date || techTodayLocal());
    if (!date) throw techErr(400, 'Tanggal laporan tidak valid.');
    if (date > techTodayLocal()) throw techErr(400, 'Tanggal laporan tidak boleh di masa depan.');
    const report = db.prepare('SELECT * FROM tech_daily_reports WHERE technician_id = ? AND report_date = ?').get(actor.techId, date) || null;
    res.json({ success: true, data: { report, stats: dailyReportStats(actor.techId, date) } });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/daily-reports', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const limit = Math.min(100, Math.max(1, techInt(req.query.limit) || 30));
    const rows = db.prepare('SELECT * FROM tech_daily_reports WHERE technician_id = ? ORDER BY report_date DESC LIMIT ?').all(actor.techId, limit);
    res.json({ success: true, data: rows });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/daily-report', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    if (actor.isAdmin && req.body?.technicianId) actor.techId = techInt(req.body.technicianId);
    const report = saveDailyReportCore(actor, req.body || {});
    res.json({ success: true, data: { report, stats: dailyReportStats(actor.techId, report.report_date) } });
  } catch (e) { handleTechError(res, e); }
});

// ── Darurat massal: buat tiket untuk banyak pelanggan sekaligus ──
function ensureEmergencyTargetSignatureColumn() {
  try {
    const cols = db.prepare('PRAGMA table_info(tech_emergency_groups)').all().map(c => c.name);
    if (cols.length && !cols.includes('target_signature')) {
      db.exec("ALTER TABLE tech_emergency_groups ADD COLUMN target_signature TEXT DEFAULT ''");
    }
  } catch (_) {}
}
function createEmergencyCore(actor, body = {}, reporterFallback = '') {
    const title = String(body.title || body.subject || '').trim().slice(0, 300);
    const message = String(body.message || body.description || '').trim().slice(0, 5000);
    if (!title || !message) throw techErr(400, 'title dan message darurat wajib diisi.');
    ensureEmergencyTargetSignatureColumn();
    const clientRequestId = body.clientRequestId ? String(body.clientRequestId) : null;
    if (clientRequestId && actor.techId) {
      const dup = db.prepare('SELECT * FROM tech_emergency_groups WHERE technician_id = ? AND client_request_id = ?').get(actor.techId, clientRequestId);
      if (dup) {
        const tickets = db.prepare(`${TECH_TICKET_SELECT} WHERE t.emergency_group_id = ? ORDER BY t.id ASC`).all(dup.id).map(techTicketApi);
        return { status: 200, duplicate: true, data: { group: dup, groupId: dup.id, tickets, created: tickets.length, skipped: [] } };
      }
    }
    const area = String(body.area || '').trim().slice(0, 200);
    const odpId = techInt(body.odpId ?? body.odp_id);
    const cause = String(body.cause || '').trim().slice(0, 200);
    const latitude = body.latitude === undefined || body.latitude === null || body.latitude === ''
      ? null : Number(body.latitude);
    const longitude = body.longitude === undefined || body.longitude === null || body.longitude === ''
      ? null : Number(body.longitude);
    const accuracy = body.accuracy === undefined || body.accuracy === null || body.accuracy === ''
      ? null : Number(body.accuracy);
    if ((latitude === null) !== (longitude === null) ||
        (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) ||
        (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) ||
        (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0))) {
      throw techErr(400, 'GPS darurat tidak valid.');
    }
    const clientCreatedAt = String(body.clientCreatedAt || '').trim().slice(0, 40);
    const rawIds = Array.isArray(body.customerIds) ? body.customerIds
      : Array.isArray(body.customer_ids) ? body.customer_ids : [];
    const customerIds = [...new Set(rawIds.map(techInt).filter(Boolean))].sort((a, b) => a - b);
    if (!customerIds.length && !area && !odpId) {
      throw techErr(400, 'Pilih sasaran darurat: customerIds, area, atau odpId.');
    }
    const onlyActive = body.onlyActive !== false;
    // Dedupe berdasarkan sasaran sebenarnya, bukan hanya label area/ODP.
    const targetSignature = [
      customerIds.length ? `customers:${customerIds.join(',')}` : 'customers:',
      `area:${area.toLowerCase()}`,
      `odp:${odpId || 0}`,
      `active:${onlyActive ? 1 : 0}`
    ].join('|');
    if (actor.techId) {
      const recent = db.prepare(`
        SELECT * FROM tech_emergency_groups
        WHERE technician_id = ? AND LOWER(TRIM(title)) = ?
          AND COALESCE(target_signature, '') = ?
          AND created_at >= datetime(NOW_LOCAL(), '-15 minutes')
        ORDER BY created_at DESC LIMIT 1
      `).get(actor.techId, title.toLowerCase(), targetSignature);
      if (recent) {
        const tickets = db.prepare(`${TECH_TICKET_SELECT} WHERE t.emergency_group_id = ? ORDER BY t.id ASC`).all(recent.id).map(techTicketApi);
        return { status: 200, duplicate: true, recentDuplicate: true,
          data: { group: recent, groupId: recent.id, tickets, created: 0, skipped: [],
            targetCustomers: recent.customer_count, targetSignature } };
      }
    }
    const filter = techAreaFilter(actor);
    // customerIds + area/ODP = irisan filter, bukan saling mengabaikan.
    const params = [...filter.params];
    let where = filter.where;
    if (customerIds.length) {
      where += ` AND c.id IN (${customerIds.map(() => '?').join(',')})`;
      params.push(...customerIds);
    }
    if (area) { where += ' AND LOWER(TRIM(c.area)) = ?'; params.push(area.toLowerCase()); }
    if (odpId) { where += ' AND c.odp_id = ?'; params.push(odpId); }
    if (onlyActive) where += " AND c.status = 'active'";
    const customers = db.prepare(
      `SELECT c.id, c.name, c.area, c.status FROM customers c WHERE ${where} ORDER BY c.name ASC LIMIT 501`
    ).all(...params);
    if (!customers.length) throw techErr(404, 'Tidak ada pelanggan aktif yang cocok dengan sasaran darurat.');
    if (customers.length > 500) throw techErr(400, 'Sasaran darurat maksimal 500 pelanggan per kiriman.');
    const priority = ['high', 'urgent'].includes(String(body.priority || 'urgent').toLowerCase())
      ? String(body.priority || 'urgent').toLowerCase() : 'urgent';
    const scheduledAt = parseTechDateTime(body.scheduledAt);
    let dueAt = parseTechDateTime(body.dueAt);
    if (scheduledAt === undefined || dueAt === undefined) throw techErr(400, 'scheduledAt/dueAt tidak valid.');
    const slaHours = techNum(body.slaHours);
    if (!dueAt && slaHours && slaHours > 0) {
      const d = new Date(techNowLocal().replace(' ', 'T'));
      d.setMinutes(d.getMinutes() + Math.round(slaHours * 60));
      const pad = n => String(n).padStart(2, '0');
      dueAt = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
    const assignToMe = !actor.isAdmin && techBool(body.assignToMe);
    const reporterName = actor.tech?.name || reporterFallback || 'Teknisi';
    const ticketMessage = [
      message,
      cause ? `Penyebab: ${cause}` : null,
      area ? `Area: ${area}` : null,
      latitude !== null ? `GPS pelapor: ${latitude}, ${longitude}` : null,
      `Dilaporkan oleh: ${reporterName}`
    ].filter(Boolean).join('\n');
    const groupId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    const createdIds = [];
    const skipped = [];
    const run = db.transaction(() => {
      for (const cust of customers) {
        const existing = db.prepare(`SELECT id FROM tickets WHERE customer_id = ? AND is_emergency = 1 AND status NOT IN ('resolved','closed') LIMIT 1`).get(cust.id);
        if (existing) { skipped.push({ customerId: cust.id, customerName: cust.name, reason: `Sudah punya tiket darurat aktif #${existing.id}.` }); continue; }
        const info = db.prepare(`
          INSERT INTO tickets (customer_id, subject, message, status, technician_id, priority, category, scheduled_at, due_at,
            source, is_emergency, emergency_group_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'darurat', ?, ?, 'emergency', 1, ?, (NOW_LOCAL()), (NOW_LOCAL()))
        `).run(cust.id, title, ticketMessage, assignToMe ? 'in_progress' : 'open', assignToMe ? actor.techId : null,
          priority, scheduledAt, dueAt, groupId);
        createdIds.push(Number(info.lastInsertRowid));
      }
      // Semua sasaran sudah punya tiket aktif: jangan buat grup kosong.
      if (!createdIds.length) return;
      db.prepare(`INSERT INTO tech_emergency_groups
        (id, technician_id, title, message, area, odp_id, customer_count, ticket_count,
         cause, latitude, longitude, accuracy, client_created_at, client_request_id, target_signature)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(groupId, actor.techId || null, title, message, area, odpId || null,
          customers.length, createdIds.length, cause, latitude, longitude, accuracy,
          clientCreatedAt, clientRequestId, targetSignature);
    });
    run();
    if (!createdIds.length) {
      return { status: 200, duplicate: true,
        data: { groupId: null, cause, area, created: 0, ticketIds: [], tickets: [],
          skipped, targetCustomers: customers.length, targetSignature } };
    }
    const tickets = createdIds.map(id => techTicketApi(getTechTicketRow(id)));
    try {
      techWaNotify.notifyEmergency({
        groupId, title, message, area, odpId, created: createdIds.length,
        targetCustomers: customers.length, techName: reporterName,
        cause, latitude, longitude, reporterPhone: actor.tech?.phone || ''
      });
      techMonitoring.notifyEmergencyMass({
        groupId, title, message, area, cause, created: createdIds.length,
        targetCustomers: customers.length, techName: reporterName, latitude, longitude
      });
    } catch (e) { logger.warn('[TechWA] darurat: ' + e.message); }
    return { status: 201, duplicate: false,
      data: { groupId, cause, area, created: createdIds.length, ticketIds: createdIds,
        tickets, skipped, targetCustomers: customers.length, targetSignature } };
}
router.post('/app/tech/emergency', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const result = createEmergencyCore(actor, req.body || {},
      req.tech?.name || req.tech?.username || '');
    res.status(result.status || 200).json({
      success: true, duplicate: Boolean(result.duplicate),
      ...(result.recentDuplicate ? { recentDuplicate: true } : {}),
      data: result.data
    });
  } catch (e) { handleTechError(res, e); }
});

// ── Monitoring Teknisi: dashboard multi-MikroTik, event, tiket dari offline ──
// Gerbang absen wajib berlaku (router.use di atas): teknisi belum check-in
// tidak bisa membuka monitoring; admin/owner tidak terkunci.
router.get('/app/tech/monitoring', requireTechApiAuth, async (req, res) => {
  try {
    resolveTechActor(req);
    const raw = await techMonitoring.getSnapshot({ force: req.query.force === '1' });
    // Sama seperti dashboard admin: monitoring langsung gagal/0
    // mencurigakan -> angka NOC cache segar berlabel sumber+umur,
    // bukan 0 online/semua offline palsu di APK teknisi/TV NOC.
    let nocSnapshot = null;
    try { nocSnapshot = require('../services/nocService').getCachedNocSnapshot(); } catch (_) {}
    const data = techMonitoring.mergeNocCacheFallback(raw, nocSnapshot);
    // Kode/username voucher & secret AP tidak dikirim ke teknisi:
    // monitoring teknisi hanya jumlah/sesi/AP (lokasi+status).
    if (data.apVoucher && Array.isArray(data.apVoucher.items)) {
      data.apVoucher = { ...data.apVoucher, items: data.apVoucher.items.map((item) => {
        const safe = { ...item };
        delete safe.secretName; delete safe.secret; delete safe.password;
        delete safe.code; delete safe.voucherCode; delete safe.sales;
        return safe;
      }) };
    }
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { ...data, latestEventId: techMonitoring.latestEventId() } });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/monitoring/traffic', requireTechApiAuth, async (req, res) => {
  try {
    resolveTechActor(req);
    const data = await techMonitoring.getTrafficSnapshot();
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/monitoring/events', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const afterId = techInt(req.query.afterId) || 0;
    const events = techMonitoring.listEvents(afterId, techInt(req.query.limit) || 100);
    res.json({ success: true, data: events, latestEventId: techMonitoring.latestEventId() });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/monitoring/events/history', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const limit = Math.min(200, Math.max(1, techInt(req.query.limit) || 100));
    res.json({ success: true, data: techMonitoring.listEventHistory(limit), latestEventId: techMonitoring.latestEventId() });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/monitoring/ticket', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const customerId = techInt(req.body?.customerId ?? req.body?.customer_id);
    if (!customerId) throw techErr(400, 'customerId wajib diisi.');
    const customer = customerSvc.getCustomerById(customerId);
    if (!customer) throw techErr(404, 'Pelanggan tidak ditemukan.');
    assertTechCustomerAccess(actor, customer);
    const existing = db.prepare(
      "SELECT id FROM tickets WHERE customer_id = ? AND status NOT IN ('resolved','closed') ORDER BY id DESC LIMIT 1"
    ).get(customerId);
    if (existing) {
      return res.json({ success: true, duplicate: true, data: techTicketApi(getTechTicketRow(existing.id)),
        message: `Pelanggan sudah punya tiket aktif #${existing.id}.` });
    }
    const note = String(req.body?.note || '').trim().slice(0, 1000);
    const result = createTechTicketCore(actor, {
      customerId,
      subject: `Pelanggan offline: ${customer.name}`,
      message: note || `Terdeteksi offline dari dashboard monitoring teknisi. PPPoE: ${customer.pppoe_username || '-'}, area: ${customer.area || '-'}. Mohon dicek.`,
      priority: 'high', category: 'monitoring-offline',
      clientTicketId: req.body?.clientTicketId ? String(req.body.clientTicketId) : ''
    });
    res.status(result.duplicate ? 200 : 201).json({ success: true, duplicate: result.duplicate, data: result.ticket });
  } catch (e) { handleTechError(res, e); }
});

// ── Speedtest endpoint (download/upload/ping) ──
// Klien mengukur waktu transfer; server hanya mengirim/menerima byte asli.
router.get('/app/tech/speedtest/ping', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { serverTime: techNowLocal(), timestamp: Date.now() } });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/speedtest/download', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const bytes = Math.min(25 * 1024 * 1024, Math.max(100 * 1024, techInt(req.query.bytes) || 5 * 1024 * 1024));
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes),
      'Cache-Control': 'no-store',
      'X-Speedtest-Bytes': String(bytes)
    });
    let sent = 0;
    const chunkSize = 64 * 1024;
    const writeNext = () => {
      while (sent < bytes) {
        const n = Math.min(chunkSize, bytes - sent);
        sent += n;
        if (!res.write(crypto.randomBytes(n))) { res.once('drain', writeNext); return; }
      }
      res.end();
    };
    writeNext();
  } catch (e) { handleTechError(res, e); }
});
// Upload via multipart field "file" (parser global menolak body mentah >1 MB;
// multipart tidak dibatasi parser JSON). Alternatif JSON base64 kecil: {dataBase64}.
router.post('/app/tech/speedtest/upload', requireTechApiAuth, techUpload.single('file'), (req, res) => {
  try {
    resolveTechActor(req);
    let received = 0;
    if (req.file) received = req.file.size;
    else if (req.body?.dataBase64) received = Buffer.from(String(req.body.dataBase64), 'base64').length;
    else return res.status(400).json({ success: false, message: 'Kirim berkas speedtest sebagai multipart field file.' });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { receivedBytes: received, serverTime: techNowLocal(), timestamp: Date.now() } });
  } catch (e) { handleTechError(res, e); }
});

// ── Offline sync batch idempotent ──
// Setiap operasi wajib clientOpId unik per teknisi. Operasi yang sudah ok tidak
// dijalankan ulang; hasil tersimpan dikembalikan dengan duplicate:true.
// Operasi error boleh dicoba lagi dengan clientOpId yang sama.
// Batch besar/foto: kirim multipart dengan field operations (JSON) + berkas;
// rujuk berkas lewat payload.beforePhotoField/afterPhotoField/photoField
// (signatureField hanya antrean aplikasi lama; tanda tangan tidak wajib).
function syncCanonicalType(raw) {
  const t = String(raw || '').trim().toLowerCase();
  const aliases = {
    material: 'materials',
    stock_report: 'stock_usage',
    stock_take: 'stock_holding_take',
    stock_return: 'stock_holding_return',
    stock_handover: 'stock_transfer',
    customer_chat: 'ticket_customer_chat',
    darurat: 'emergency',
    emergency_report: 'emergency',
    checkin: 'attendance_checkin',
    absensi_masuk: 'attendance_checkin',
    attendance_in: 'attendance_checkin',
    checkout: 'attendance_checkout',
    absensi_pulang: 'attendance_checkout',
    attendance_out: 'attendance_checkout'
  };
  return aliases[t] || t;
}
function runTechSyncOp(actor, op, fileMap) {
  const type = syncCanonicalType(op.type);
  const p = op.payload || {};
  const ticketId = op.ticketId ?? p.ticketId ?? p.ticket_id;
  const fileFor = (field) => field && fileMap && fileMap[field] ? { buffer: fileMap[field].buffer } : null;
  switch (type) {
    case 'ticket_create': return createTechTicketCore(actor, p);
    case 'ticket_event': return addTicketEventCore(actor, ticketId, p);
    case 'ticket_photo': {
      const row = getTechTicketRow(ticketId);
      assertOwnTicket(actor, row);
      return insertTicketPhoto(actor, row, String(p.phase || 'other').toLowerCase(),
        fileFor(p.photoField) || { base64: p.photo || p.base64 }, p, p.clientPhotoId);
    }
    case 'ticket_complete': return completeTicketCore(actor, ticketId, p, {
      before: fileFor(p.beforePhotoField), after: fileFor(p.afterPhotoField),
      signature: fileFor(p.signatureField), stock: fileFor(p.stockPhotoField || p.photoField),
      rx: fileFor(p.rxScreenshotField || p.rxPhotoField),
      speedtest: fileFor(p.speedtestScreenshotField || p.speedScreenshotField)
    });
    case 'checklist': return saveChecklistCore(actor, ticketId, p);
    case 'materials': case 'material': {
      const stockFile = fileFor(p.stockPhotoField || p.photoField);
      const photoPath = stockFile || p.stockPhoto || p.photo
        ? saveStockReportPhoto(p, stockFile, `stock-ticket-${ticketId}`) : '';
      try {
        const data = addMaterialsCore(actor, ticketId, p, { photoPath });
        if (photoPath && data.report?.photo_path !== photoPath) removeUploadedFile(photoPath);
        return { materials: data, report: data.report || null };
      } catch (e) {
        if (photoPath) removeUploadedFile(photoPath);
        throw e;
      }
    }
    case 'stock_usage': case 'stock_report':
      return createStandaloneStockReportCore(actor, { ...p, ticketId: p.ticketId ?? ticketId }, fileFor(p.stockPhotoField || p.photoField));
    case 'stock_holding_take': case 'stock_take':
      return techStockHoldings.issueToTechnician({
        ...p, technicianId: actor.techId,
        actor: actor.tech?.name || 'Teknisi',
        clientRef: p.clientRef || p.client_ref || op.clientOpId || ''
      });
    case 'stock_holding_return': case 'stock_return':
      return techStockHoldings.returnFromTechnician({
        ...p, technicianId: actor.techId,
        actor: actor.tech?.name || 'Teknisi',
        clientRef: p.clientRef || p.client_ref || op.clientOpId || ''
      });
    case 'stock_transfer': case 'stock_handover':
      return createStockTransferCore(actor, { ...p, clientTransferId: p.clientTransferId || op.clientOpId });
    case 'stock_transfer_decide':
      return decideStockTransferCore(actor, p.transferId ?? p.transfer_id, p);
    case 'rating': return saveRatingCore(actor, ticketId, p);
    case 'optical': return saveOpticalCore(actor, ticketId, p);
    case 'speedtest_result': return saveSpeedtestResultCore(actor, ticketId, p);
    case 'tools_left': return saveToolsLeftCore(actor, ticketId, p);
    case 'chat_message': return postChatCore(actor, p);
    case 'ticket_customer_chat': case 'customer_chat': {
      const result = ticketChat.postMessage(
        { role: 'tech', id: actor.techId, name: actor.tech?.name || 'Teknisi' },
        p.ticketId ?? ticketId, p);
      notifyTicketChat(result, 'tech');
      return result.message;
    }
    case 'daily_report': return saveDailyReportCore(actor, p);
    case 'emergency':
      return createEmergencyCore(actor,
        { ...p, clientRequestId: p.clientRequestId || op.clientOpId },
        actor.tech?.name || 'Teknisi').data;
    case 'attendance_checkin': {
      const f = fileFor(p.photoField || 'photo');
      return attendanceCheckinCore(actor, p, f?.buffer || null, { idempotent: true });
    }
    case 'attendance_checkout': {
      const f = fileFor(p.photoField || 'photo');
      return attendanceCheckoutCore(actor, p, f?.buffer || null, { idempotent: true });
    }
    default: throw techErr(400, `type operasi sync tidak dikenal: ${type || '(kosong)'}`);
  }
}
router.post('/app/tech/sync', requireTechApiAuth, techUpload.any(), (req, res) => {
  try {
    const actor = resolveTechActor(req);
    if (actor.isAdmin) throw techErr(403, 'Offline sync hanya untuk akun teknisi.');
    let operations = req.body?.operations;
    if (typeof operations === 'string') {
      try { operations = JSON.parse(operations); } catch (_) { throw techErr(400, 'operations harus array JSON.'); }
    }
    if (!Array.isArray(operations) || !operations.length) throw techErr(400, 'operations wajib array tidak kosong.');
    if (operations.length > 100) throw techErr(400, 'Maksimal 100 operasi per batch sync.');
    const fileMap = {};
    for (const f of (req.files || [])) fileMap[f.fieldname] = f;
    const results = [];
    for (const op of operations) {
      const clientOpId = op?.clientOpId ? String(op.clientOpId) : '';
      if (!clientOpId) {
        results.push({ clientOpId: null, status: 'error', error: 'clientOpId wajib untuk setiap operasi.' });
        continue;
      }
      const canonicalType = syncCanonicalType(op.type);
      const existing = db.prepare('SELECT * FROM tech_sync_operations WHERE technician_id = ? AND client_op_id = ?').get(actor.techId, clientOpId);
      if (existing && syncCanonicalType(existing.op_type) !== canonicalType) {
        results.push({ clientOpId, type: op.type, status: 'error', duplicate: false,
          statusCode: 409,
          error: `clientOpId sudah dipakai untuk operasi ${existing.op_type}, tidak bisa dipakai ulang untuk ${op.type}.` });
        continue;
      }
      if (existing && existing.status === 'ok') {
        let stored = {};
        try { stored = JSON.parse(existing.result_json || '{}'); } catch (_) {}
        if (canonicalType === 'ticket_complete') {
          // Sync ulang APK sesudah offline: operasi memang duplicate,
          // tetapi WA laporan selesai bisa hilang pada kiriman pertama.
          // Antre lagi (dedupe WA mencegah dobel), jangan ditelan sync.
          const doneTicketId = techInt(existing.ticket_id ?? op.ticketId ?? op.payload?.ticketId);
          if (doneTicketId) {
            try {
              techWaNotify.notifyTicketCompleted({
                ticket: techTicketApi(getTechTicketRow(doneTicketId)),
                techName: actor.tech?.name, extra: {} });
            } catch (e) { logger.warn('[TechWA] laporan pengerjaan (sync duplicate): ' + e.message); }
          }
        }
        results.push({ clientOpId, type: existing.op_type, status: 'ok', duplicate: true, result: stored });
        continue;
      }
      try {
        const result = runTechSyncOp(actor, op, fileMap);
        const ticketId = techInt(op.ticketId ?? op.payload?.ticketId ?? result?.ticket?.id ?? result?.ticket_id) || null;
        db.prepare(`
          INSERT INTO tech_sync_operations (technician_id, client_op_id, op_type, ticket_id, status, result_json, error)
          VALUES (?, ?, ?, ?, 'ok', ?, '')
          ON CONFLICT(technician_id, client_op_id) DO UPDATE SET status = 'ok', result_json = excluded.result_json, error = '', op_type = excluded.op_type, ticket_id = excluded.ticket_id
        `).run(actor.techId, clientOpId, canonicalType, ticketId, JSON.stringify(result));
        results.push({ clientOpId, type: op.type, status: 'ok', duplicate: false, result });
      } catch (err) {
        db.prepare(`
          INSERT INTO tech_sync_operations (technician_id, client_op_id, op_type, ticket_id, status, result_json, error)
          VALUES (?, ?, ?, ?, 'error', '{}', ?)
          ON CONFLICT(technician_id, client_op_id) DO UPDATE SET status = 'error', error = excluded.error, op_type = excluded.op_type
        `).run(actor.techId, clientOpId, canonicalType, techInt(op.ticketId ?? op.payload?.ticketId) || null, err.message);
        results.push({ clientOpId, type: op.type, status: 'error', duplicate: false, error: err.message, statusCode: err.statusCode || 500 });
      }
    }
    res.json({
      success: true,
      data: {
        results,
        ok: results.filter(r => r.status === 'ok').length,
        errors: results.filter(r => r.status === 'error').length,
        duplicates: results.filter(r => r.duplicate).length,
        serverTime: techNowLocal()
      }
    });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/sync/status', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    if (actor.isAdmin) throw techErr(403, 'Offline sync hanya untuk akun teknisi.');
    const ids = String(req.query.clientOpIds || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 100);
    if (!ids.length) return res.json({ success: true, data: [] });
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`SELECT client_op_id, op_type, ticket_id, status, error, created_at FROM tech_sync_operations WHERE technician_id = ? AND client_op_id IN (${placeholders})`)
      .all(actor.techId, ...ids);
    const found = new Set(rows.map(r => r.client_op_id));
    res.json({
      success: true,
      data: rows,
      unknown: ids.filter(id => !found.has(id))
    });
  } catch (e) { handleTechError(res, e); }
});


router.__test = { apiLoginRateLimiter, apiLoginFailures, syncCanonicalType, parseTechDateTime, validDateTextWib };
module.exports = router;
