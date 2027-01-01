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
const { formatVoucherValidity, voucherNameDurationMismatch, resolveVoucherProfileMetadata, parseVoucherValiditySeconds } = require('../utils/mikhmonParser');
const { buildMikhmonVoucherComment, parseVoucherCommentSource, batchSellerName, voucherCodeOwnership, voucherMetadataConflict, voucherMetadataConflictLabel, reopenSettledBatchReceivable, normalizeVoucherValidityInput } = require('../utils/voucherSourceSummary');
const { resolveHotspotHost, sanitizeVoucherPrefix, qrPayload, loginUrl, normalizeHost } = require('../utils/hotspotLoginQr');
const { renderMikhmonPrint } = require('../utils/mikhmonPrintTemplate');
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');
const { ensureVoucherProfileFoundation } = require('../utils/voucherProfileFoundation');
const { logger } = require('../config/logger');
const customerSvc = require('../services/customerService');
const customerPermanentDelete = require('../services/customerPermanentDeleteService');
const customerDevice = require('../services/customerDeviceService');
const billingSvc = require('../services/billingService');
const paymentSvc = require('../services/paymentService');
const ticketSvc = require('../services/ticketService');
const voucherPaymentSvc = require('../services/voucherPaymentService');
const moneyPolicy = require('../utils/moneyRolePolicy');
const cashierActorMatch = require('../utils/invoiceDisplay');
const moneyStatus42 = require('../utils/moneyStatus');
const adminSvc = require('../services/adminService');
const agentSvc = require('../services/agentService');
const techSvc = require('../services/techService');
const techStockReports = require('../services/techStockReportService');
const sopChecklist = require('../utils/techSopChecklist');
const techStockHoldings = require('../services/techStockHoldingService');
const techStockTransfers = require('../services/techStockTransferService');
// v194 lingkup 2 gudang/tugas/pengeluaran (non-pembayaran).
const gudangV194 = require('../services/gudangV194Service');
const gudangPolicy = require('../utils/gudangV194Policy');
const customerTicketRatings = require('../services/customerTicketRatingService');
const ticketChat = require('../services/ticketChatService');
const techChatTemplates = require('../utils/techChatTemplates');
const attendanceSelfie = require('../utils/attendanceSelfie');
const { validateAttendanceGpsMeta, sanitizeImageBuffer, assertMockFlagPresent, assertSelfieLooksLikePhoto } = require('../utils/attendanceRules');
const { generateUniqueVoucherCodes, normalizeVoucherCharset,
  voucherCodeMetadata, resolveVoucherCodeOptions,
  generateVoucherCode, batchFinalStatus } = require('../utils/voucherBatchCodes');
const techMapPrivacy = require('../utils/techMapPrivacy');
const techInstallGuard = require('../utils/techInstallGuard');
const techAudit32 = require('../utils/techAudit32Guard');
const appMapCookie = require('../utils/appMapCookie');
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
  const snapshot = await dashboardSnapshotSvc.getDashboardSnapshot();
  // APK penonton aktif: sumber >30 detik disegarkan di latar satu
  // build bersama; warmer idle tetap dari cache tanpa force fetch.
  dashboardSnapshotSvc.maybeRefreshSourcesForViewer(snapshot);
  return snapshot;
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
function fillVoucherMetadataFromPackage(routerId, profileName, price, validity, profileRow) {
  const pkg = voucherPackageRow(routerId, profileName);
  if (pkg && !moneyStatus42.isMoneyBooleanTrue(pkg.is_active)) { // Audit45 #2
    const e = new Error('Paket voucher nonaktif tidak bisa digenerate. Aktifkan paket dulu bila memang akan dijual.');
    e.statusCode = 400;
    throw e;
  }
  const meta = resolveVoucherProfileMetadata(profileRow || null, pkg);
  // Satu sumber patokan Mikhmon: Paket Voucher hasil sinkron
  // on-login menang atas kiriman client/APK. Bila Paket ada tetapi
  // harga/validity-nya belum lengkap, client TIDAK boleh mengarang
  // pengganti: route menolak jujur agar Paket/sinkron diperbaiki.
  // Konflik Paket vs on-login Mikhmon diberi label, yang dipakai
  // tetap Paket Voucher. Tanpa Paket, metadata on-login Mikhmon
  // profil itu yang dipakai; isian client hanya cadangan terakhir
  // admin bila keduanya belum terbaca.
  const conflictLabel = voucherMetadataConflictLabel(meta);
  if (pkg) {
    const pkgPrice = Number(pkg.price) > 0 ? Number(pkg.price) : 0;
    const pkgValidity = parseVoucherValiditySeconds(pkg.validity) > 0
      ? String(pkg.validity).trim() : '';
    return {
      price: pkgPrice,
      validity: pkgValidity,
      pkg, metadata_source: 'paket',
      metadata_conflict_label: conflictLabel
    };
  }
  if (meta && Number(meta.price) > 0 && meta.validity) {
    return {
      price: Number(meta.price), validity: meta.validity, pkg,
      metadata_source: 'mikhmon', metadata_conflict_label: conflictLabel
    };
  }
  return {
    price: Number(price) > 0 ? Number(price) : 0,
    validity: String(validity || '').trim(), pkg,
    metadata_source: 'client', metadata_conflict_label: conflictLabel
  };
}

// Charset/panjang/prefix kode: SATU sumber utils/voucherBatchCodes
// (normalizeVoucherCharset, voucherCodeMetadata,
// resolveVoucherCodeOptions) dipakai web + API, total kode tepat
// codeLength di kedua jalur.
function sellerNameFromVoucherComment(comment, createdBy) {
  // Parser bersama vc-<batch>-<tanggal>-<seller> <durasi>: nama
  // berspasi/durasi majemuk tidak terpotong beda dari Laporan.
  const src = parseVoucherCommentSource(comment);
  if (src && src.name) return src.name;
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
      payload: { ticketId: ticket.id, messageId: message.id, senderRole: actorRole,
        technicianId: Number(ticket.technician_id) || null }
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

function signApiPayload(payload) {
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = b64urlEncode(crypto.createHmac('sha256', getApiSecret()).update(body).digest());
  return `${body}.${sig}`;
}
// Versi token = sidik HMAC kredensial akun SAAT token diterbitkan.
// Ganti password (jalur mana pun) mengubah sidik -> token lama
// ditolak di validateStaffPayload/requireCustomerApiAuth.
// Token lama tanpa pwdv ditolak: login ulang sekali sesudah update.
function credentialFingerprint(role, id, storedSecret) {
  return b64urlEncode(crypto.createHmac('sha256', getApiSecret())
    .update('pwdv:' + String(role || '') + ':' + String(id || '') + ':' +
      String(storedSecret ?? '')).digest()).slice(0, 32);
}
function currentCredentialSecret(role, id) {
  try {
    if (role === 'admin' || role === 'root') {
      return String(getSetting('admin_password', '') || '');
    }
    const tables = { cashier: 'cashiers', tech: 'technicians',
      collector: 'collectors', agent: 'agents' };
    if (tables[role]) {
      const row = db.prepare(`SELECT password FROM ${tables[role]} WHERE id = ?`).get(id);
      return row ? String(row.password ?? '') : null;
    }
    if (role === 'customer') {
      const row = db.prepare('SELECT pppoe_password, phone FROM customers WHERE id = ?').get(id);
      return row ? String(row.pppoe_password ?? '') + '|' + String(row.phone ?? '') : null;
    }
  } catch (_) { return null; }
  return null;
}
function tokenVersionOk(payload) {
  if (!payload || !payload.pwdv) return false;
  const id = payload.role === 'customer' ? (payload.customerId || payload.id)
    : payload.role === 'cashier' ? (payload.cashierId || payload.id)
    : payload.role === 'tech' ? (payload.techId || payload.id)
    : payload.role === 'collector' ? (payload.collectorId || payload.id)
    : payload.role === 'agent' ? (payload.agentId || payload.id)
    : (payload.adminId || payload.id || 1);
  const secret = currentCredentialSecret(payload.role, id);
  if (secret === null) return false;
  return moneyPolicy.timingSafeStringEqual(
    credentialFingerprint(payload.role, id, secret), String(payload.pwdv));
}
function generateApiToken(payloadData) {
  const id = payloadData.customerId || payloadData.cashierId ||
    payloadData.techId || payloadData.collectorId || payloadData.agentId ||
    payloadData.adminId || payloadData.id || 1;
  const secret = currentCredentialSecret(payloadData.role, id);
  return signApiPayload({
    ...payloadData,
    jti: crypto.randomBytes(12).toString('hex'),
    pwdv: secret === null ? '' :
      credentialFingerprint(payloadData.role, id, secret),
    iat: Date.now(),
    exp: Date.now() + 30 * 24 * 60 * 60 * 1000 // 30 hari
  });
}
// Token terbatas satu permukaan (mis. cookie WebView peta 1 jam):
// scope-nya ditolak validateStaffPayload di semua API staf lain.
function generateScopedApiToken(payloadData, scope, ttlMs) {
  const id = payloadData.techId || payloadData.adminId || payloadData.id || 1;
  const secret = currentCredentialSecret(payloadData.role, id);
  return signApiPayload({
    ...payloadData,
    scope,
    pwdv: secret === null ? '' :
      credentialFingerprint(payloadData.role, id, secret),
    iat: Date.now(),
    exp: Date.now() + Math.max(60 * 1000, Number(ttlMs) || 0)
  });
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

// Logout teknisi mencabut token di server (v187): hash token
// disimpan sampai token kedaluwarsa; token yang sama sesudah
// logout ditolak semua endpoint. Login baru = token baru.
let revokedTokenTableReady = false;
function ensureRevokedTokenTable() {
  if (revokedTokenTableReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS api_revoked_tokens (
    token_hash TEXT PRIMARY KEY,
    role TEXT, account_id INTEGER,
    revoked_at TEXT DEFAULT (NOW_LOCAL()),
    expires_at_ms INTEGER NOT NULL
  )`);
  revokedTokenTableReady = true;
}
function apiTokenHash(rawToken) {
  return crypto.createHash('sha256')
    .update(String(rawToken || '').replace(/^Bearer\s+/i, '').trim())
    .digest('hex');
}
function isApiTokenRevoked(rawToken) {
  try {
    ensureRevokedTokenTable();
    const row = db.prepare(
      'SELECT expires_at_ms FROM api_revoked_tokens WHERE token_hash = ?')
      .get(apiTokenHash(rawToken));
    return Boolean(row && Number(row.expires_at_ms) > Date.now());
  } catch (_) { return false; }
}
function revokeApiToken(rawToken, payload) {
  ensureRevokedTokenTable();
  db.prepare(`INSERT OR REPLACE INTO api_revoked_tokens
    (token_hash, role, account_id, expires_at_ms) VALUES (?, ?, ?, ?)`)
    .run(apiTokenHash(rawToken),
      String(payload && payload.role || ''),
      Number(payload && (payload.techId || payload.id)) || null,
      Number(payload && payload.exp) || (Date.now() + 30 * 24 * 3600 * 1000));
  try {
    db.prepare('DELETE FROM api_revoked_tokens WHERE expires_at_ms <= ?')
      .run(Date.now());
  } catch (_) {}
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
    if (isApiTokenRevoked(raw)) return null;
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
function isActiveValue(v) {
  // Satu definisi boolean legacy dengan entity/update (Audit42):
  // 'true'/'aktif' aktif, 'false'/'nonaktif' nonaktif.
  return moneyStatus42.moneyBooleanInt(v, 0) === 1;
}
function validateStaffPayload(payload, allowScope = '') {
  try {
    if (!payload) return 'Token tidak valid.';
    if (payload.scope && payload.scope !== allowScope) {
      return 'Token terbatas tidak berlaku untuk API ini.';
    }
    if (!tokenVersionOk(payload)) {
      return 'Sesi berakhir (password berubah atau token lama). Login ulang.';
    }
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
  if (!tokenVersionOk(payload)) {
    return res.status(401).json({ success: false,
      message: 'Sesi berakhir (password berubah atau token lama). Login ulang.' });
  }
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

// Password operasional daftar orang/pelanggan tampil PENUH
// khusus admin utama (Imam 2026-12-27, sama web
// withAdminPasswordDisplay): field <field>_display hanya
// ditambah untuk token admin/root agar kolom edit APK admin
// terisi; kasir/peran lain tidak menerima field itu sama
// sekali dan nilai mentah <field> tidak pernah dikirim.
// Nilai ter-hash tidak dikarang: _display kosong +
// _hashed true (APK/web minta reset).
function isMainAdminApi(req) {
  return Boolean(req && req.admin &&
    (req.admin.role === 'admin' || req.admin.role === 'root'));
}
function withAdminPasswordDisplayApi(rows, req, fields = ['password']) {
  const mainAdmin = isMainAdminApi(req);
  const { sellerPasswordState } = require('../utils/sellerPasswordReveal');
  return (rows || []).map((row) => {
    const safe = { ...row };
    for (const field of fields) delete safe[field];
    if (!mainAdmin) return safe;
    for (const field of fields) {
      const state = sellerPasswordState(row ? row[field] : '');
      safe[field + '_display'] = state.revealable ? String(row[field]) : '';
      safe[field + '_hashed'] = Boolean(state.hasPassword && !state.revealable);
    }
    return safe;
  });
}

// ─── Kebijakan uang per peran (utils/moneyRolePolicy) ───
// Idempotency uang PERSISTEN tabel DB: restart server / lewat
// 15 menit tidak membuat retry menggerakkan saldo dua kali.
const moneyIdemStore = moneyPolicy.createDbIdempotencyStore(db);
const activeApiVoucherBatchIdemScopes = new Set();
const voucherBatchWorker = require('../utils/voucherBatchWorker');
// Penolakan validasi yang terbukti sebelum efek uang/MikroTik:
// hanya ini yang boleh force-release sesudah beginEffect.
// Kunci idempotency wajib client resmi: tanpa kunci -> 400 jelas
// (APK/web resmi selalu mengirim; guard atomik setara disebut di
// endpoint yang memang tidak memakai kunci).
function requireIdemKey(req, res) {
  const key = moneyPolicy.idempotencyKeyOf(req);
  if (!key) {
    res.status(400).json({ success: false, code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Kunci anti-dobel (idempotency_key) wajib untuk transaksi ini. Perbarui aplikasi / muat ulang halaman lalu coba lagi.' });
    return '';
  }
  return key;
}
// Konfirmasi router PPPoE terikat router tujuan persis: flag saja
// tidak cukup, harus confirmPppoeRouterForRouterId == routerId
// yang dipilih, agar konfirmasi satu router tidak dipakai ulang
// untuk router lain.
function voucherRouterConfirmation(source, requestedRouterId) {
  const flag = source && (source.confirmPppoeRouter === true ||
    String(source.confirmPppoeRouter || '') === '1');
  const forId = source ? String(
    source.confirmPppoeRouterForRouterId ?? source.confirmForRouterId ?? '').trim() : '';
  const reqId = String(requestedRouterId ?? '').trim();
  return { confirm: Boolean(flag && forId && reqId && forId === reqId), forId };
}
function voucherConfirmRequiredResponse(res, e, routerId) {
  return res.status(409).json({
    success: false,
    code: 'VOUCHER_ROUTER_CONFIRM_REQUIRED',
    needsConfirmation: true,
    confirmField: 'confirmPppoeRouter',
    confirmForField: 'confirmPppoeRouterForRouterId',
    routerId: routerId ?? null,
    message: e.message
  });
}
function isVoucherConfirmRequired(e) {
  return e && e.code === 'VOUCHER_ROUTER_CONFIRM_REQUIRED';
}
// Inti acak lemah (audit 14): sama persis web admin batch —
// admin non-kasir wajib konfirmasi eksplisit, kasir tetap
// strongCore (ditolak, tidak bisa mengonfirmasi sendiri).
function weakVoucherFlag(source) {
  return Boolean(source && (source.confirmWeakVoucherCode === true ||
    source.confirmWeakVoucherCode === 'true' ||
    source.confirmWeakVoucherCode === 1 ||
    source.confirmWeakVoucherCode === '1'));
}
// Fingerprint konfirmasi lemah terikat opsi EFEKTIF (audit 15):
// router+profile+prefix+code_length+charset+inti+manual. Paket
// berubah antara 409 dan kirim ulang = fingerprint beda = 409 lagi,
// flag lama tidak mengonfirmasi opsi yang berbeda.
function weakVoucherFingerprint(ctx) {
  return crypto.createHash('sha256').update(JSON.stringify([
    String(ctx.routerId ?? ''), String(ctx.profile || ''),
    String(ctx.prefix || ''), Number(ctx.codeLength) || 0,
    String(ctx.charset || ''), Number(ctx.coreLength) || 0,
    Number(ctx.minCoreLength) || 0, String(ctx.manualUsername || '')
  ]), 'utf8').digest('hex').slice(0, 32);
}
function weakVoucherConfirmed(source, fingerprint) {
  return weakVoucherFlag(source) && Boolean(fingerprint) &&
    String(source.confirmWeakVoucherFingerprint || '') === fingerprint;
}
function weakVoucherConfirmRequiredResponse(res, codeOpts, ctx = {}) {
  const fingerprint = weakVoucherFingerprint({ ...ctx, ...codeOpts });
  return res.status(409).json({
    success: false,
    code: 'WEAK_VOUCHER_CODE_CONFIRM_REQUIRED',
    needsConfirmation: true,
    confirmField: 'confirmWeakVoucherCode',
    confirmFingerprintField: 'confirmWeakVoucherFingerprint',
    confirmFingerprint: fingerprint,
    prefix: codeOpts.prefix, codeLength: codeOpts.codeLength,
    code_length: codeOpts.codeLength, charset: codeOpts.charset,
    coreLength: codeOpts.coreLength,
    minCoreLength: codeOpts.minCoreLength,
    message: `Peringatan: inti acak kode hanya ${codeOpts.coreLength} karakter (minimum aman ${codeOpts.minCoreLength} untuk charset ini) sehingga mudah ditebak. Perpanjang kode/kurangi prefix, atau kirim ulang dengan confirmWeakVoucherCode=true dan confirmWeakVoucherFingerprint yang sama bila memang disengaja.`
  });
}
function definiteNoEffectError(e) {
  // Hanya penanda eksplisit dari validasi sebelum efek. Teks umum
  // seperti "tidak ditemukan/wajib/constraint" bisa muncul sesudah
  // efek sebagian, jadi tidak pernah cukup untuk melepas kunci.
  return Boolean(e && e.definiteNoEffect === true);
}
// Status buka-isolir sesudah lunas, dibedakan jujur:
// dibuka | tidak_perlu | masih_ada_tunggakan | gagal |
// masih_terisolir (sudah lunas sebelumnya tapi belum terbuka) |
// belum_terbaca. unisolated hanya true/false bila pasti, selain
// itu null agar UI tidak mengklaim layanan sudah aktif.
function unisolateState(customer, customerId) {
  if (!customer) return { unisolated: null, unisolateStatus: 'belum_terbaca' };
  const st = String(customer.status || '').trim().toLowerCase();
  // Audit44 #7: alias isolir legacy sama terisolir.
  if (!['suspended', 'isolated', 'isolir', 'terisolir'].includes(st)) {
    return { unisolated: false, unisolateStatus: 'tidak_perlu' };
  }
  // Tunggakan HANYA status persis 'unpaid' (definisi kanonis
  // paid/lunas): status asing/batal bukan tunggakan, tetapi juga
  // bukan bukti lunas — jujur belum terbaca, bukan masih menunggak.
  const row = db.prepare(
    `SELECT
       SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) = 'unpaid' AND (period_year < CAST(strftime('%Y','now','localtime') AS INTEGER) OR (period_year = CAST(strftime('%Y','now','localtime') AS INTEGER) AND period_month <= CAST(strftime('%m','now','localtime') AS INTEGER))) THEN 1 ELSE 0 END) AS unpaid,
       SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) AS other
     FROM invoices WHERE customer_id=?`
  ).get(customerId);
  if (!row || row.unpaid === null || row.unpaid === undefined) {
    return { unisolated: null, unisolateStatus: 'belum_terbaca' };
  }
  if (Number(row.unpaid) > 0) {
    return { unisolated: false, unisolateStatus: 'masih_ada_tunggakan' };
  }
  return Number(row.other || 0) > 0
    ? { unisolated: null, unisolateStatus: 'belum_terbaca' }
    : { unisolated: null, unisolateStatus: 'masih_terisolir' };
}
function runVoucherBatchWorker(batchId) {
  return voucherBatchWorker.processVoucherBatch({
    db, batchId, logger,
    addHotspotUser: async (userData, routerId) => {
      try { return await mikrotikService.addHotspotUser(userData, routerId, { staleSchedulerCleaned: true }); }
      catch (e) {
        // Audit34 S24: batch uncertain masuk Money Review.
        if (/timeout|uncertain|ECONNRESET|socket/i.test(String(e.message || e))) {
          try { require('../services/moneyAudit34Service').queueUncertainVoucher(db, {
            source: 'batch', code: userData && userData.name, routerId,
            profileName: userData && userData.profile, detail: e.message }); } catch (_) {}
        }
        throw e;
      }
    },
    findHotspotUser: (code, routerId) =>
      mikrotikService.getHotspotUserByName(code, routerId),
    cleanStaleScheduler: (code, routerId) =>
      mikrotikService.cleanStaleVoucherScheduler(code, routerId),
  }).then((out) => {
    try { reopenSettledBatchReceivable(db, batchId); } catch (_) {}
    return out;
  });
}
function resumeCreatingVoucherBatches() {
  voucherBatchWorker.resumeCreatingVoucherBatches({
    db, logger,
    addHotspotUser: async (userData, routerId) => {
      try { return await mikrotikService.addHotspotUser(userData, routerId, { staleSchedulerCleaned: true }); }
      catch (e) {
        // Audit34 S24: batch uncertain masuk Money Review.
        if (/timeout|uncertain|ECONNRESET|socket/i.test(String(e.message || e))) {
          try { require('../services/moneyAudit34Service').queueUncertainVoucher(db, {
            source: 'batch', code: userData && userData.name, routerId,
            profileName: userData && userData.profile, detail: e.message }); } catch (_) {}
        }
        throw e;
      }
    },
    findHotspotUser: (code, routerId) =>
      mikrotikService.getHotspotUserByName(code, routerId),
    cleanStaleScheduler: (code, routerId) =>
      mikrotikService.cleanStaleVoucherScheduler(code, routerId),
  }).catch(e => logger.warn('[VoucherBatch] Resume gagal: ' +
    (e && e.message ? e.message : e)));
}
// Kas masuk/keluar: idempotency persisten per dialog. Kunci sama +
// isian sama = hasil lama (tidak dobel), isian berubah = conflict,
// sedang diproses = 409. Mengembalikan scope, '' tanpa kunci, atau
// null bila respons duplikat/conflict sudah dikirim.
function claimFinanceIdem(req, res, kind, v) {
  const key = requireIdemKey(req, res);
  if (!key) return null;
  const scope = 'api-finance-' + kind + ':' + (req.admin?.id || '') + ':' + key;
  const fp = [v.date, v.category, v.amount, v.description,
    v.payment_method, v.vendor || '', v.receipt_number || ''].join(':');
  const claim = moneyIdemStore.claim(scope, fp);
  if (claim.state === 'done') { res.json({ ...claim.result, duplicate: true }); return null; }
  if (claim.state === 'pending') {
    res.status(409).json({ success: false, message: 'Catatan kas ini sedang disimpan. Tunggu, jangan simpan lagi.' });
    return null;
  }
  if (claim.state === 'conflict') {
    res.status(409).json({ success: false, message: 'Form kas berubah. Muat ulang lalu coba lagi.' });
    return null;
  }
  return scope;
}
function apiRole(req) { return String(req.admin?.role || '').toLowerCase(); }
function isCashierApi(req) { return apiRole(req) === 'cashier'; }
function assertCashierOldestFirstApi(req, customerId, selectedIds) {
  if (!isCashierApi(req)) return;
  const unpaid = billingSvc.getCashierBlockingInvoicesByCustomerId(customerId) || [];
  const blocking = moneyPolicy.oldestFirstViolation(unpaid, selectedIds);
  if (blocking) {
    const e = new Error('Bayar tagihan tertua dulu: periode ' +
      moneyPolicy.periodLabel(blocking.period_month, blocking.period_year) +
      ' (tagihan #' + blocking.id + ') belum lunas/statusnya belum jelas.');
    e.statusCode = 409;
    throw e;
  }
}
async function assertVoucherProfileOnRouter(routerId, profileName) {
  const profiles = await mikrotikService.getHotspotUserProfiles(routerId);
  const found = (profiles || []).find(p => String(p?.name || '').trim() === profileName);
  if (!found) {
    const e = new Error('Profile "' + profileName + '" tidak ada di router tujuan. Muat ulang profile router itu.');
    e.statusCode = 400;
    throw e;
  }
  return found;
}
function normalizePhone62(raw) {
  let p = String(raw || '').replace(/[^0-9]/g, '');
  if (p.startsWith('08')) p = '62' + p.substring(1);
  else if (p.startsWith('8')) p = '62' + p;
  return p;
}


// Notifikasi per role (matriks utils/notificationMatrix,
// disaring di server): Admin semua (popup+bunyi hanya kritis
// gangguan, info lain badge/riwayat), Teknisi tugas/tiket/
// absen/darurat/gangguan tanpa nominal, Kasir pembayaran/
// tagihan/setoran/top-up tanpa gangguan, Seller hanya data
// miliknya. Teknisi tidak terkunci absensi untuk notifikasi
// gangguan/darurat.
function requireStaffNotifyAuth(req, res, next) {
  const payload = verifyApiToken(extractHeaderToken(req));
  if (payload && (payload.role === 'tech' || payload.role === 'agent' || payload.role === 'collector')) {
    const err = validateStaffPayload(payload);
    if (err) return res.status(401).json({ success: false, message: err });
    req.admin = payload;
    if (payload.role === 'tech') req.tech = payload;
    if (payload.role === 'agent') req.agent = payload;
    if (payload.role === 'collector') req.collector = payload;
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
    : p.role === 'cashier' ? (p.cashierId || p.id)
    : p.role === 'collector' ? (p.collectorId || p.id) : 0;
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
// Satu definisi sesi (attendanceService) untuk gerbang, status,
// check-in, check-out, dan peta. V187: absen masuk kemarin tidak
// berlaku hari ini — sesi zombie lupa pulang mengunci tugas,
// absen pulang menutup sesi lama lalu absen masuk baru membuka.
function techAttendanceSession(techId) {
  return require('../services/attendanceService')
    .getAttendanceSessionState('technician', techId);
}
function techAttendanceToday(techId) {
  return techAttendanceSession(techId).current;
}
// Laporan harian yang membuka check-out sesi ini: laporan tanggal
// check-in sesi (kemarin bila lewat tengah malam) ATAU laporan
// hari berjalan (ditulis sesudah tengah malam untuk sesi kemarin).
function techDailyReportForSession(techId, session) {
  const dates = [...new Set([session?.sessionDate, session?.todayDate]
    .filter(Boolean))];
  if (!dates.length) return null;
  try {
    return db.prepare(
      `SELECT id, report_date FROM tech_daily_reports
       WHERE technician_id = ? AND report_date IN (${dates.map(() => '?').join(',')})
       ORDER BY report_date DESC LIMIT 1`).get(techId, ...dates) || null;
  } catch (_) { return null; }
}
function requireTechCheckedIn(req, res, next) {
  try {
    const role = String(req.tech?.role || '');
    if (role !== 'tech') return next(); // admin/owner tidak terkunci
    const techId = resolveTechId(req);
    if (!techId) {
      return res.status(401).json({ success: false, message: 'Akun teknisi tidak valid.' });
    }
    const session = techAttendanceSession(techId);
    if (!session.checkedIn) {
      if (session.zombieSession) {
        // Alarm admin+teknisi tepat sekali per sesi zombie
        // (dedupe per teknisi+tanggal sesi), bukan per request.
        try {
          techWaNotify.notifyAttendanceZombie({
            technicianId: techId, techName: req.tech?.name || '',
            sessionDate: session.sessionDate });
        } catch (_) {}
      }
      return res.status(403).json({
        success: false,
        code: session.zombieSession
          ? 'ATTENDANCE_ZOMBIE_SESSION' : 'ATTENDANCE_REQUIRED',
        attendanceRequired: true,
        attendanceStatus: session.status,
        zombieSession: Boolean(session.zombieSession),
        tasksLocked: true,
        sessionDate: session.sessionDate,
        todayDate: session.todayDate,
        message: session.zombieSession
          ? `Absen masuk ${session.sessionDate} belum absen pulang dan tidak berlaku hari ini. Tugas terkunci: absen pulang dulu menutup sesi itu, lalu absen masuk baru.`
          : session.status === 'checked_out'
            ? 'Anda sudah absen pulang hari ini. Tugas terkunci; absen masuk lagi bila masih bertugas.'
            : 'Absen masuk wajib dulu (foto kamera + GPS) sebelum membuka tugas dan laporan kegiatan.'
      });
    }
    req.techAttendance = session.active;
    req.techAttendanceSession = session;
    return next();
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Gagal memeriksa absensi: ' + e.message });
  }
}
// Gerbang untuk semua API teknisi; absensi dan login dikecualikan.
// Tanpa mount path agar req.path utuh (mount path memotong req.path di Express).
router.use((req, res, next) => {
  // Audit 32 #2 TINGGI: routing Express tidak peka huruf
  // besar/kecil dan menerima trailing slash, sedangkan
  // gerbang lama cocok req.path case-sensitive persis.
  // /api/customer/APP/TECH/... dan /app/tech/.../ lolos
  // tanpa absen karena handler hanya requireTechApiAuth.
  // Path dinormalkan dulu (huruf, slash dobel/trailing,
  // segmen titik, %XX) sebelum dicocokkan, daftar bebas
  // absen tetap sama: login, absensi, darurat, chat, sync,
  // stop GPS, event monitoring baca-saja.
  const gate = techAudit32.techPathGate(req.path, req.method);
  if (!gate.isTechPath) return next();
  if (gate.exempt && !gate.authOnly) return next();
  if (gate.exempt) return requireTechApiAuth(req, res, next);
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
    const activeCust = db.prepare(`SELECT count(*) as count FROM customers WHERE LOWER(TRIM(COALESCE(status,''))) = 'active'`).get()?.count || 0;
    const now = new Date();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();

    const monthlyIncome = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM invoices 
      WHERE (LOWER(TRIM(COALESCE(status,''))) = 'paid' OR LOWER(TRIM(COALESCE(status,''))) = 'lunas') 
      AND period_month = ? AND period_year = ?
    `).get(curMonth, curYear)?.total || 0;

    // Pengeluaran HANYA bulan berjalan (sama definisi cash-report:
    // strftime atas expenses.date), bukan total sepanjang masa.
    // Laba bersih jujur boleh negatif, tidak di-clamp ke 0.
    const monthlyExpense = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(String(curMonth).padStart(2, '0'), String(curYear))?.total || 0;

    const netProfit = Number(monthlyIncome) - Number(monthlyExpense);

    res.json({
      success: true,
      data: {
        omsetMonth: req.admin?.role === 'cashier' ? null : Number(monthlyIncome),
        monthlyExpense: req.admin?.role === 'cashier' ? null : Number(monthlyExpense),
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
  const balance = Number(agent?.balance || 0);
  // Cursor/versi saldo (audit 15): latestTransactionId = ledger
  // terakhir apa pun; lastTransactionId HANYA bila ledger terakhir
  // benar-benar menghasilkan saldo sekarang (bukan transaksi lama
  // ber-balance_after sama yang menelan popup perubahan manual).
  // Klien mengirim sinceTransactionId (cursor tersimpan) dan
  // menerima ID transaksi sejak cursor untuk dedupe popup.
  const sinceRaw = typeof req.query.sinceTransactionId === 'string'
    ? req.query.sinceTransactionId : '';
  const sinceId = /^[1-9]\d*$/.test(sinceRaw) ? Number(sinceRaw) : 0;
  let latestTransactionId = null;
  let lastTransactionId = null;
  let transactionIdsSinceCursor = [];
  let transactionIdsTruncated = false;
  try {
    const latest = db.prepare(
      `SELECT id, balance_after FROM agent_transactions
       WHERE agent_id = ? ORDER BY id DESC LIMIT 1`
    ).get(agent.agentId);
    if (latest && Number(latest.id) > 0) {
      latestTransactionId = Number(latest.id);
      if (Number(latest.balance_after) === balance) lastTransactionId = latestTransactionId;
    }
    if (sinceId > 0) {
      const rows = db.prepare(
        `SELECT id FROM agent_transactions
         WHERE agent_id = ? AND id > ? ORDER BY id ASC LIMIT 201`
      ).all(agent.agentId, sinceId);
      transactionIdsTruncated = rows.length > 200;
      transactionIdsSinceCursor = rows.slice(0, 200).map(r => Number(r.id));
    }
  } catch (_) {}
  res.json({
    success: true,
    data: {
      balance,
      lastTransactionId,
      latestTransactionId,
      balanceVersion: `${latestTransactionId || 0}:${balance}`,
      sinceTransactionId: sinceId || null,
      transactionIdsSinceCursor,
      transactionIdsTruncated,
      vouchers: (db.prepare(`SELECT id, profile_name AS profile, profile_name AS name, price, validity FROM voucher_packages WHERE ${moneyStatus42.moneyBooleanSql('is_active')} ORDER BY price ASC`).all() || []).map((v) => ({ ...v, validity_label: formatVoucherValidity(v.validity), duration_mismatch: voucherNameDurationMismatch(v.profile_name, v.validity) }))
    }
  });
});

router.get('/app/tech-summary', requireTechApiAuth, requireTechCheckedIn, (req, res) => {
  try {
    // Audit43 #3: tugas hari ini = tiket AKTIF saja
    // (open/in_progress/pending, legacy 'In Progress' sama);
    // selesai/ditutup/batal/tidak dikenal bukan tugas.
    const pendingTickets = db.prepare(`SELECT count(*) as count FROM tickets WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('open','in_progress','pending')`).get()?.count || 0;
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
  // Satu sumber: public/app-version.json. Settings lama TIDAK
  // menawarkan versi tanpa SHA; update hanya bila kode integer,
  // SHA-256 64 hex, dan nama APK basename .apk yang sah.
  // downloadUrl selalu path relatif server ini, bukan host sembarang.
  let fileData = null;
  try {
    const fs = require('fs'); const path = require('path');
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'app-version.json'), 'utf8'));
    fileData = parsed && parsed.data ? parsed.data : parsed;
  } catch (_) {}
  const versionCode = fileData && Number.isSafeInteger(fileData.versionCode) && fileData.versionCode > 0
    ? fileData.versionCode : null;
  const sha256 = fileData && typeof fileData.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(fileData.sha256.trim())
    ? fileData.sha256.trim().toLowerCase() : null;
  const apkFileName = fileData && typeof fileData.apkFileName === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/i.test(fileData.apkFileName.trim()) &&
    !fileData.apkFileName.includes('..')
    ? fileData.apkFileName.trim() : null;
  if (!fileData || versionCode === null || !sha256 || !apkFileName ||
      typeof fileData.versionName !== 'string' || !fileData.versionName.trim()) {
    return res.status(500).json({ success: false,
      message: 'Data versi APK di server belum terbaca utuh; update tidak ditawarkan.' });
  }
  return res.json({ success: true, data: {
    versionCode,
    versionName: fileData.versionName.trim(),
    downloadUrl: '/downloads/' + apkFileName,
    apkFileName,
    sha256,
    // Catatan manusia ringkas: potong keras agar dialog HP tidak raksasa.
    releaseNotes: typeof fileData.releaseNotes === 'string' && fileData.releaseNotes.trim()
      ? fileData.releaseNotes.trim().slice(0, 280) : 'Pembaruan versi terbaru.',
    forceUpdate: fileData.forceUpdate === true
  }});
});

// ─── 0.2 FULL FUNCTIONAL ENDPOINTS FOR ALL ROLES ────────────────────────────
// Admin: Dashboard Statistik Lengkap
router.get(['/app/admin/dashboard', '/app/admin/dasbor'], requireAdminApiAuth, async (req, res) => {
  try {
    const snapshot = await adminDashboardSnapshot();
    // Kontrak satu bentuk dengan dashboard/full + web: billing,
    // custStats, finance (omzet/belum bayar), onuStats semua dari
    // snapshot yang sama. Dulu ONU dibaca ulang terpisah lewat
    // getAcsStatsCached() tanpa enrich PPPoE (online APK < web)
    // dan finance dashboard tanpa alias rata milik full.
    const contract = dashboardSnapshotSvc.dashboardContract(snapshot, {
      includeFinance: req.admin?.role === 'admin'
        || req.admin?.role === 'root'
    });
    res.json({ success: true, data: contract });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// Admin/Kasir: tombol Refresh dashboard — memaksa snapshot cek
// sekarang melewati TTL 30 detik (satu build bersama, jeda minimum
// anti-tumpuk di dashboardSnapshotService). Peran sama persis
// dashboard: admin/root/kasir; kasir tetap tanpa nominal keuangan.
// Seller/teknisi/pelanggan ditolak requireAdminApiAuth.
router.post(['/app/admin/dashboard/refresh', '/app/admin/dasbor/refresh'],
  requireAdminApiAuth, async (req, res) => {
  try {
    const result = await dashboardSnapshotSvc.refreshDashboardSnapshot();
    // MikroTik monitoring ikut dicek sekarang (throttle + satu
    // build bersama di techMonitoringService); gagalnya tidak
    // menggagalkan refresh snapshot utama.
    if (req.admin?.role !== 'cashier') {
      try { await techMonitoring.getSnapshot({ force: true }); }
      catch (e) {
        logger.warn('[DashboardRefresh] techMonitoring: ' + e.message);
      }
    }
    const contract = dashboardSnapshotSvc.dashboardContract(
      result.snapshot, {
        includeFinance: req.admin?.role === 'admin'
          || req.admin?.role === 'root'
      });
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        ...contract,
        refresh: {
          forced: result.forced,
          sharedBuild: result.sharedBuild,
          throttled: result.throttled,
          retryAfterMs: result.retryAfterMs,
          ageMs: result.ageMs
        }
      }
    });
  } catch (e) {
    logger.error('[DashboardRefresh] ' + e.message);
    res.status(500).json({ success: false,
      message: 'Refresh dashboard belum berhasil: ' + e.message });
  }
});

// Admin: Dashboard lengkap (omzet, belum bayar, online/offline/isolir,
// traffic multi-MikroTik, tiket, absen teknisi, stok menipis, backup, WA)
router.get(['/app/admin/dashboard/full', '/app/admin/dasbor/full'], requireAdminApiAuth, async (req, res) => {
  try {
    const snapshot = await adminDashboardSnapshot();
    const isCashierDashboard = req.admin?.role === 'cashier';
    // Kontrak angka yang sama persis dengan dashboard (billing,
    // custStats, finance, onuStats dari snapshot ber-id sama);
    // full hanya menambah monitoring/tiket/absen/stok/backup/WA.
    // Dulu full tanpa billing/onuStats dan custStats mentah.
    const contract = dashboardSnapshotSvc.dashboardContract(snapshot, {
      includeFinance: req.admin?.role === 'admin'
        || req.admin?.role === 'root'
    });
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
          total: null, online: null, offline: null, isolated: null, deferred: null, unknown: null,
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
        SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'open' THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'in_progress' THEN 1 ELSE 0 END) AS progress_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,''))) IN ('resolved','closed','done','completed','selesai','ditutup') AND date(COALESCE(NULLIF(TRIM(completed_at),''), NULLIF(TRIM(updated_at),''))) = date('now','localtime') THEN 1 ELSE 0 END) AS done_today,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(is_emergency,'0'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('open','in_progress','pending') THEN 1 ELSE 0 END) AS emergency_count
      FROM tickets`).get() || {};
    const techAttendance = db.prepare(`
      SELECT tech.id, tech.name, tech.area,
             att.check_in_time, att.check_out_time, att.status AS attendance_status
      FROM technicians tech
      LEFT JOIN attendance att ON att.id = (
        SELECT a.id FROM attendance a
        WHERE LOWER(TRIM(COALESCE(a.employee_type,''))) = 'technician' AND a.employee_id = tech.id
          AND date(a.check_in_time) = date('now','localtime')
        ORDER BY a.id DESC LIMIT 1)
      WHERE LOWER(TRIM(COALESCE(tech.is_active,'1'))) IN ('1','true','yes','ya','on','aktif','enabled','enable','hidup','nyala','iya','benar','y','t') ORDER BY tech.name ASC`).all() || [];
    const lowStock = db.prepare(`
      SELECT i.id, i.name, i.brand, i.model, i.unit, i.min_stock,
             COALESCE(SUM(CASE WHEN REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available' THEN s.quantity ELSE 0 END), 0) AS stock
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
        snapshot: contract.snapshot,
        custStats: contract.custStats,
        billing: contract.billing,
        finance: contract.finance,
        onuStats: contract.onuStats,
        oltStats: isCashierDashboard ? null : contract.oltStats,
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
    // Kesehatan notifikasi HP teknisi (Imam 31 Des): hanya peran
    // teknisi, parameter eksplisit dari APK v190+. Peran lain
    // dan APK lama tidak berubah.
    if (role === 'tech' && actorId &&
        (req.query.notifPerm !== undefined ||
         req.query.notifChannel !== undefined ||
         req.query.batteryExempt !== undefined)) {
      try {
        adminNotify.recordTechNotifHealth(actorId, {
          notifPerm: req.query.notifPerm,
          notifChannel: req.query.notifChannel,
          batteryExempt: req.query.batteryExempt
        });
      } catch (_) {}
    }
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
      data: adminNotify.listNotificationHistory(Number(req.query.limit) || 100, role, actorId, Number(req.query.beforeId) || 0),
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
      SELECT c.id, c.name, c.phone, c.address, c.status, c.pppoe_username, c.pppoe_password, c.hotspot_password, c.isolate_day, c.package_id, c.area, c.no_broadcast_tagihan,
             c.balance as balance,
             p.name as package_name, p.price as package_price,
             (SELECT count(*) FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid')) as unpaid_count,
             (SELECT id FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid') ORDER BY period_year ASC, period_month ASC, id ASC LIMIT 1) as oldest_unpaid_invoice_id,
             (SELECT amount FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid') ORDER BY period_year ASC, period_month ASC, id ASC LIMIT 1) as oldest_unpaid_amount,
             (SELECT period_month || '/' || period_year FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid') ORDER BY period_year ASC, period_month ASC, id ASC LIMIT 1) as oldest_unpaid_period,
             (SELECT id FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid') ORDER BY id DESC LIMIT 1) as latest_unpaid_invoice_id,
             (SELECT amount FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid') ORDER BY id DESC LIMIT 1) as latest_unpaid_amount,
             (SELECT period_month || '/' || period_year FROM invoices WHERE customer_id = c.id AND (LOWER(TRIM(COALESCE(status,''))) = 'unpaid') ORDER BY id DESC LIMIT 1) as latest_unpaid_period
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
    // pppoe/hotspot_password_display utuh khusus admin utama
    // (kolom edit APK admin); kasir tidak menerima fieldnya.
    const list = withAdminPasswordDisplayApi(
      db.prepare(q).all(...params, limit, offset) || [], req,
      ['pppoe_password', 'hotspot_password']);
    res.json({
      success: true, data: list,
      meta: { ...moneyPolicy.paginationMeta(Number(total), list.length),
        limit, offset },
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
  const idemKey = requireIdemKey(req, res);
  if (!idemKey) return;
  const idemScope = idemKey ? 'api-customer-create:' + (req.admin?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    const { name, phone, address, package_id, pppoe_username, pppoe_password, isolate_day, no_broadcast_tagihan } = req.body || {};
    if (!name || !phone) return res.status(400).json({ success: false, message: 'Nama dan nomor WhatsApp wajib diisi' });
    const parsedPkgCreate = customerSvc.parsePackageIdInput(package_id);
    if (!parsedPkgCreate.ok || parsedPkgCreate.value === null ||
        !customerSvc.getPackageById(parsedPkgCreate.value)) {
      return res.status(400).json({ success: false, message: parsedPkgCreate.ok
        ? 'Paket wajib dipilih dari daftar. Paket tidak ditebak otomatis.'
        : parsedPkgCreate.message });
    }
    if (isolate_day !== undefined && isolate_day !== null && String(isolate_day).trim() !== '' &&
        !(Number(isolate_day) >= 1 && Number(isolate_day) <= 31)) {
      return res.status(400).json({ success: false, message: 'Tanggal isolir wajib 1-31.' });
    }
    // Audit 29 sapu kelas: password PPPoE tidak diam-diam
    // 123456 (APK admin sudah melarangnya; server menegakkan).
    const pppoePasswordAdmin = String(pppoe_password || '').trim();
    if (!pppoePasswordAdmin || pppoePasswordAdmin === '123456') {
      return res.status(400).json({ success: false,
        message: 'Password PPPoE wajib diisi eksplisit dan tidak boleh 123456.' });
    }

    const custData = {
      name: String(name).trim(),
      phone: String(phone).trim(),
      address: String(address || '').trim(),
      package_id: parsedPkgCreate.value,
      pppoe_username: String(pppoe_username || phone).trim(),
      pppoe_password: pppoePasswordAdmin,
      connection_type: 'pppoe',
      isolate_day: Number(isolate_day) >= 1 && Number(isolate_day) <= 31 ? Number(isolate_day) : 2,
      status: 'active',
      // Centang "Jangan kirim Broadcast Tagihan (tgl 28)" dari
      // APK admin; tidak dikirim APK lama = 0 di service,
      // nilai asing ditolak ketat service.
      ...(no_broadcast_tagihan !== undefined ? { no_broadcast_tagihan } : {})
    };

    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pendaftaran pelanggan baru');
    // Idempotency persisten per dialog tambah pelanggan: retry/
    // timeout dialog yang sama tidak membuat pelanggan dobel dan
    // WA selamat datang tidak terkirim dua kali.
    if (idemScope) {
      const fp = [custData.name, custData.phone, custData.address,
        custData.package_id, custData.pppoe_username, custData.isolate_day,
        custData.no_broadcast_tagihan ?? 0,
        crypto.createHash('sha256').update(String(custData.pppoe_password || '')).digest('hex').slice(0, 16)
      ].join(':');
      const claim = moneyIdemStore.claim(idemScope, fp);
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Pelanggan ini sedang didaftarkan. Tunggu, jangan simpan lagi.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form pelanggan berubah. Muat ulang lalu coba lagi.' });
    }
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    let inserted;
    try {
      inserted = customerSvc.createCustomer(custData);
    } catch (createErr) {
      // createCustomer = validasi + satu INSERT atomik: gagal =
      // terbukti tidak ada baris. Reset klaim (fingerprint tetap):
      // retry kunci+isi sama jalan, isi beda tetap konflik.
      if (idemScope) moneyIdemStore.resetProvenNoEffect(idemScope,
        'INSERT pelanggan satu statement gagal, baris tidak masuk');
      throw createErr;
    }
    idemEffectDone = true;
    const newId = Number(inserted.lastInsertRowid || inserted);
    const savedNoBroadcast = require('../utils/moneyStatus')
      .parseMoneyBoolean(customerSvc.getCustomerById(newId)?.no_broadcast_tagihan) === true ? 1 : 0;
    if (idemScope) moneyIdemStore.complete(idemScope,
      { success: true, message: 'Pelanggan berhasil didaftarkan.', customerId: newId, no_broadcast_tagihan: savedNoBroadcast });

    // Kirim notifikasi WA selamat datang jika aktif
    try {
      if (custData.phone) {
        const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
        if (whatsappStatus && whatsappStatus.connection === 'open') {
          const pkg = customerSvc.getPackageById(custData.package_id);
          const msg = `🎉 *SELAMAT BERGABUNG!*\n\n` +
                      
                      `Layanan internet Anda telah terdaftar dan aktif.\n\n` +
                      `📦 *Paket:* ${pkg?.name || 'Internet'}\n` +
                      `👤 *User PPPoE:* ${custData.pppoe_username}\n` +
                      `🔑 *Password:* ${custData.pppoe_password}\n` +
                      `📅 *Tgl Jatuh Tempo:* Setiap tgl ${custData.isolate_day}\n\n` +
                      `Terima kasih telah mempercayakan koneksi internet Anda kepada kami.`;
          await sendWA(custData.phone, msg, { category: 'manual', recipientRole: 'customer', customerName: custData.name || '', customerContext: 'registration' });
        }
      }
    } catch (_) {}

    const payload = { success: true, message: `Pelanggan "${custData.name}" berhasil didaftarkan!`, customerId: newId, no_broadcast_tagihan: savedNoBroadcast };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    activeApiVoucherBatchIdemScopes.delete(idemScope);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) {
      return res.json({ success: true, message: 'Pelanggan sudah didaftarkan. Jangan simpan lagi; periksa daftar pelanggan.' });
    }
    if (idemScope) {
      if (definiteNoEffectError(e)) {
        moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
      } else moneyIdemStore.release(idemScope);
    }
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal menambah pelanggan: ' + e.message });
  }
});

// Admin: Update Data Pelanggan (Native)
router.post('/app/admin/customers/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const { id, name, phone, address, package_id, pppoe_username, pppoe_password, isolate_day, no_broadcast_tagihan } = req.body || {};
    const cId = customerSvc.strictPositiveId(id);
    if (cId === null) return res.status(400).json({ success: false, message: 'ID Pelanggan wajib angka bulat positif' });

    const existing = customerSvc.getCustomerById(cId);
    if (!existing) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const hasPkgField = Object.prototype.hasOwnProperty.call(req.body || {}, 'package_id');
    const parsedPkgUpdate = hasPkgField
      ? customerSvc.parsePackageIdInput(package_id)
      : { ok: true, value: existing.package_id || null };
    if (!parsedPkgUpdate.ok) {
      return res.status(400).json({ success: false, message: parsedPkgUpdate.message });
    }
    if (parsedPkgUpdate.value !== null &&
        !customerSvc.getPackageById(parsedPkgUpdate.value)) {
      return res.status(400).json({ success: false, message: 'Paket yang dipilih tidak ditemukan. Muat ulang daftar paket, paket lama tidak diubah.' });
    }
    const hasIsolateField = Object.prototype.hasOwnProperty.call(req.body || {}, 'isolate_day') &&
      isolate_day !== undefined && isolate_day !== null && String(isolate_day).trim() !== '';
    const parsedIsolate = hasIsolateField
      ? customerSvc.strictIsolateDay(isolate_day)
      // Default Imam tanggal 2; tanggal request sah tetap.
      : (customerSvc.strictIsolateDay(existing.isolate_day) ?? 2);
    if (parsedIsolate === null) {
      return res.status(400).json({ success: false,
        message: 'Tanggal isolir wajib angka bulat 1-31. Data lama tidak diubah.' });
    }
    if ((name !== undefined && typeof name !== 'string') ||
        (phone !== undefined && typeof phone !== 'string') ||
        (address !== undefined && typeof address !== 'string')) {
      return res.status(400).json({ success: false, message: 'Nama/telepon/alamat wajib teks.' });
    }
    const updated = {
      ...existing,
      name: String(name || existing.name).trim(),
      phone: String(phone || existing.phone).trim(),
      address: String(address !== undefined ? address : existing.address).trim(),
      // package_id eksplisit 0/null = TANPA paket (tidak jatuh ke
      // paket lama/pertama); field tidak dikirim = paket lama tetap.
      package_id: parsedPkgUpdate.value,
      pppoe_username: String(pppoe_username || existing.pppoe_username || phone).trim(),
      pppoe_password: String(pppoe_password || existing.pppoe_password || '').trim(),
      isolate_day: parsedIsolate,
      // Audit41: sama web — paket/tanggal isolir berubah wajib
      // konfirmasi+maintenance+audit di service.
      _requireMoneyConfirm: true,
      confirm_money_settings: req.body?.confirm_money_settings,
      ...(req.body?.reset_promo_cycles !== undefined
        ? { reset_promo_cycles: req.body.reset_promo_cycles } : {}),
      ...(req.body?.expired_at !== undefined
        ? { expired_at: req.body.expired_at,
            expired_at_reason: req.body.expired_at_reason } : {}),
      // Centang "Jangan kirim Broadcast Tagihan (tgl 28)":
      // eksplisit 0/1 dari APK admin disimpan (0 = lepas
      // centang); tidak dikirim APK lama = nilai lama dari
      // ...existing tetap; asing ditolak ketat service.
      ...(no_broadcast_tagihan !== undefined
        ? { no_broadcast_tagihan } : {}),
      _actor_type: 'admin',
      _actor_name: req.admin?.name || req.admin?.username || 'Admin'
    };

    customerSvc.updateCustomer(cId, updated);
    const saved = customerSvc.getCustomerById(cId);
    const savedBalance = saved ? customerSvc.strictBalance(saved.balance) : null;
    const savedNoBroadcast = saved && require('../utils/moneyStatus')
      .parseMoneyBoolean(saved.no_broadcast_tagihan) === true ? 1 : 0;
    const expectedNoBroadcast = no_broadcast_tagihan !== undefined
      ? (require('../utils/moneyStatus')
          .parseMoneyBoolean(no_broadcast_tagihan) === true ? 1 : 0)
      : savedNoBroadcast;
    if (!saved || customerSvc.strictPositiveId(saved.id) !== cId ||
        (saved.package_id || null) !== parsedPkgUpdate.value ||
        customerSvc.strictIsolateDay(saved.isolate_day) !== parsedIsolate ||
        savedNoBroadcast !== expectedNoBroadcast ||
        savedBalance === null) {
      return res.status(500).json({ success: false,
        message: 'Hasil edit pelanggan belum terbaca cocok dari server; muat ulang daftar sebelum mencoba lagi.' });
    }
    res.json({ success: true,
      message: `Data pelanggan "${updated.name}" berhasil diperbarui!`,
      data: { customerId: cId, package_id: saved.package_id || null,
        isolate_day: parsedIsolate, balance: savedBalance,
        no_broadcast_tagihan: savedNoBroadcast } });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal memperbarui pelanggan: ' + e.message });
  }
});

// Admin: Nonaktifkan Pelanggan (Native). Audit43 S2: jalur APK
// sama persis web (soft status inactive, bukan hapus baris):
// tagihan/saldo/riwayat + akun MikroTik utuh, wajib konfirmasi
// pengaturan pembayaran + pagar maintenance + audit trail
// (koordinasi uang, sama entity/web Audit42). Path lama
// /customers/delete dipertahankan agar APK lama tetap nyambung,
// tetapi perilakunya kini nonaktifkan, bukan menghapus.
router.post('/app/admin/customers/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const cId = customerSvc.strictPositiveId(
      req.body.id !== undefined ? req.body.id : req.body.customerId);
    if (cId === null) return res.status(400).json({ success: false, message: 'ID Pelanggan wajib angka bulat positif' });
    if (!['1', 'true', 'on', 'yes'].includes(
        String(req.body?.confirm_money_settings || '')
          .trim().toLowerCase())) {
      return res.status(409).json({ success: false, confirmRequired: true,
        message: 'Nonaktifkan pelanggan wajib konfirmasi confirm_money_settings=1. Data lama tidak diubah.' });
    }
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'nonaktifkan pelanggan');
    let out43;
    const apply43 = () => {
      out43 = customerSvc.deactivateCustomer(cId);
      const ok43 = auditTrail.logAuditTrail({
        action: 'PERSON_DEACTIVATE', entity_type: 'customer',
        entity_id: String(cId), actor_type: 'admin',
        actor_id: String(req.admin?.id || req.admin?.username || ''),
        actor_name: req.admin?.name || req.admin?.username || 'Admin',
        details: { name: out43.row?.name || '',
          status: out43.row?.status || null,
          alreadyInactive: Boolean(out43.alreadyInactive),
          historyPreserved: true, table: 'customers', via: 'apk' },
        ip_address: req.ip || '',
        user_agent: String(req.headers['user-agent'] || '').slice(0, 300) });
      if (ok43 === false)
        throw new Error('Audit nonaktifkan pelanggan gagal dicatat; perubahan dibatalkan.');
    };
    if (typeof db.transaction === 'function') db.transaction(apply43)();
    else apply43();
    const net43 = await out43.syncPromise;
    res.json({ success: true, alreadyInactive: Boolean(out43.alreadyInactive),
      mikrotikOk: net43 ? net43.mikrotikOk : null,
      syncError: net43 ? net43.syncError : null,
      message: net43 && net43.syncError
        ? 'Pelanggan dinonaktifkan di database, TETAPI MikroTik gagal memutus layanan: ' + net43.syncError + '. Retry otomatis dijadwalkan; tagihan/saldo/riwayat tetap utuh.'
        : out43.alreadyInactive
          ? 'Pelanggan sudah nonaktif dan layanan terputus (offline); tagihan/saldo/riwayat tetap utuh.'
          : 'Pelanggan dinonaktifkan dan layanan terputus (offline); tagihan/saldo/riwayat tetap utuh, akun MikroTik tidak dihapus.',
      data: { customerId: cId, status: 'inactive',
        alreadyInactive: Boolean(out43.alreadyInactive),
        mikrotikOk: net43 ? net43.mikrotikOk : null } });
  } catch (e) {
    res.status(e.maintenance ? 503 : (e.statusCode || 500)).json({
      success: false, maintenance: Boolean(e.maintenance),
      message: e.statusCode || e.maintenance ? e.message
        : 'Gagal menonaktifkan pelanggan: ' + e.message });
  }
});

// Admin: Hapus Pelanggan PERMANEN (keputusan Imam 2026-12-25).
// Admin saja (kasir/teknisi/seller ditolak requireAdminOnlyApiAuth),
// konfirmasi ketik nama diverifikasi server, secret PPPoE MikroTik
// dihapus terverifikasi, riwayat tagihan ikut terhapus dari laporan
// (arsip snapshot permanen disimpan). Jalur /customers/delete lama
// tetap Nonaktifkan, tidak berubah makna.
router.post('/app/admin/customers/delete-permanent', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const cId = customerSvc.strictPositiveId(
      req.body.id !== undefined ? req.body.id : req.body.customerId);
    if (cId === null) return res.status(400).json({ success: false, message: 'ID Pelanggan wajib angka bulat positif' });
    if (!['1', 'true', 'on', 'yes'].includes(
        String(req.body?.confirm_money_settings || '').trim().toLowerCase())) {
      return res.status(409).json({ success: false, confirmRequired: true,
        message: 'Hapus permanen pelanggan wajib konfirmasi confirm_money_settings=1. Data lama tidak diubah.' });
    }
    const out = await customerPermanentDelete.deleteCustomerPermanent({
      db, id: cId,
      confirmName: req.body?.confirm_name,
      actor: req.admin?.name || req.admin?.username || 'Admin',
      deleteSecretVerified: (u, r) => mikrotikService.deletePppoeSecretVerified(u, r),
      getEffectiveRouterId: () => customerSvc.getEffectiveRouterId(null),
      assertMaintenance: () => require('../services/moneyAudit34Service').assertNotMaintenance(db, 'hapus permanen pelanggan'),
      audit: (txDb, info) => {
        const ok = auditTrail.logAuditTrail({
          action: 'CUSTOMER_DELETE_PERMANENT', entity_type: 'customer',
          entity_id: String(info.id), actor_type: 'admin',
          actor_id: String(req.admin?.id || req.admin?.username || ''),
          actor_name: req.admin?.name || req.admin?.username || 'Admin',
          details: { name: info.name, pppoe_username: info.username || null,
            counts: info.counts, mikrotik: info.mikrotik,
            archiveId: info.archiveId, historyDeleted: true, via: 'apk' },
          ip_address: req.ip || '',
          user_agent: String(req.headers['user-agent'] || '').slice(0, 300) });
        if (ok === false) throw new Error('Audit hapus permanen gagal dicatat; perubahan dibatalkan.');
      },
    });
    res.json({ success: true, deleted: true, alreadyDeleted: Boolean(out.alreadyDeleted),
      message: out.alreadyDeleted
        ? `Pelanggan ${out.name} sudah terhapus permanen sebelumnya.`
        : `Pelanggan ${out.name} terhapus permanen. Secret PPPoE MikroTik ${out.mikrotik?.secretRemoved ? 'terhapus' : (out.mikrotik?.alreadyAbsent ? 'memang sudah tidak ada' : 'tidak ada username')}; riwayat tagihan ikut terhapus dari laporan, arsip snapshot tersimpan.`,
      data: { customerId: cId, deleted: true, alreadyDeleted: Boolean(out.alreadyDeleted) } });
  } catch (e) {
    res.status(e.maintenance ? 503 : (e.status || e.statusCode || 500)).json({
      success: false, maintenance: Boolean(e.maintenance),
      message: e.message || 'Gagal menghapus pelanggan permanen.' });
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
  // Nominal QRIS template wajib QR basis bayar-dulu terbit,
  // bukan nominal basi baris ini (Februari sendirian / sibling
  // yang sudah dibersihkan). Di luar basis: 0, tidak ada QR
  // yang diterbitkan lewat template WA admin.
  let qrisAmount = billAmount;
  let qrisCode = Number((invoice && invoice.qris_unique_code) || 0);
  if (invoice && String(invoice.status || '').trim().toLowerCase() === 'unpaid') {
    try {
      const ensured = uniqueCodeService.ensureInvoiceQrisUnique(invoice, false);
      qrisAmount = ensured.amountUnique; qrisCode = ensured.uniqueCode;
    } catch (e) {
      if (e && e.qrisBasisBayarDulu) { qrisAmount = 0; qrisCode = 0; }
      else if (Number(invoice.qris_amount_unique || 0) > 0) {
        qrisAmount = Number(invoice.qris_amount_unique);
      }
    }
  } else if (invoice && Number(invoice.qris_amount_unique || 0) > 0) {
    qrisAmount = Number(invoice.qris_amount_unique);
  }
  const fmtQrisMoney = new Intl.NumberFormat('id-ID').format(qrisAmount);

  const period = invoice
    ? moneyPolicy.periodLabel(invoice.period_month, invoice.period_year)
    : 'periode belum terbaca';
  const rincian = `Tagihan Bulan ${period}`;

  const greeting = require('../utils/ticketGreeting');
  let txt = template
    .replace(/\{\{sapaan\}\}|\{sapaan\}/gi,
      greeting.sapaanPelanggan(customer.name || ''))
    .replace(/\{\{waktu_sapaan\}\}|\{waktu_sapaan\}/gi,
      greeting.waktuSapaan())
    .replace(/\{\{nama\}\}/gi, customer.name || 'Pelanggan')
    .replace(/\{\{paket\}\}/gi, pkgName)
    .replace(/\{\{tagihan\}\}/gi, fmtMoney)
    .replace(/\{\{nominal\}\}/gi, fmtMoney)
    // {{qris_nominal}}/{{qris_qr}} terisi juga di template isolir:
    // gambar QRIS dilampirkan jalur suspendCustomer yang sama
    // seperti broadcast; nominal/status tagihan tidak diubah.
    .replace(/\{\{qris_nominal\}\}/gi, fmtQrisMoney)
    .replace(/\{\{qris_kode\}\}/gi, String(qrisCode || 0).padStart(3, '0'))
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

// Template WA yang boleh dikirim kasir: HANYA tiga template ini,
// dirender server dari data pelanggan/tagihan. Teks bebas kasir
// ditolak (audit putaran 27): kategori 'manual' waGuard lolos jam
// tenang/pause/dedupe/batas, jadi teks bebas kasir = jalur spam
// dari nomor perusahaan. Teks bebas hanya Admin utama.
const WA_CASHIER_TEMPLATE_KEYS = ['billing', 'isolir', 'success'];
function waRawTemplate(templateKey) {
  const waSvc = require('../services/whatsappService');
  const stored = (key) => (db.getAppSetting && db.getAppSetting(key)) || '';
  if (templateKey === 'billing') {
    const fallback = `{{sapaan}}\n\n👤 *Pelanggan:* {{nama}}\n\nIni adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n📦 *Paket:* {{paket}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}\n📅 *Periode:* {{rincian}}\n\nMohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\nTerima kasih atas kerja samanya.\nSalam,\nAdmin {{company}}`;
    return waSvc.normalizeReminderTemplate(
      stored('whatsapp_auto_billing_message') || fallback);
  }
  if (templateKey === 'isolir') {
    return waSvc.normalizeIsolirTemplate(
      stored('whatsapp_isolir_message') || waSvc.DEFAULT_ISOLIR_TEMPLATE);
  }
  if (templateKey === 'success') {
    const fallback = `✅ *PEMBAYARAN DITERIMA*\n\nTerima kasih, Bp/Ibu {{nama}}.\nPembayaran tagihan internet Paket *{{paket}}* sebesar *Rp {{tagihan}}* telah kami terima dan dinyatakan *LUNAS*.\n\nSalam,\nAdmin {{company}}`;
    return waSvc.normalizePaymentSuccessTemplate(
      stored('whatsapp_payment_success_message') || fallback);
  }
  return '';
}
function renderWaTemplateForCustomer(templateKey, customer) {
  // Audit32: invoice sesuai status template, bukan terbaru apa pun.
  let invoice = null; let valid = false; let invalidReason = '';
  try {
    if (templateKey === 'success') {
      invoice = db.prepare(`SELECT * FROM invoices WHERE customer_id=?
        AND LOWER(TRIM(COALESCE(status,''))) IN ('paid','lunas')
        ORDER BY paid_at DESC, id DESC LIMIT 1`).get(customer.id) || null;
      valid = Boolean(invoice);
      invalidReason = 'Belum ada tagihan lunas; template Pembayaran Lunas tidak dikirim.';
    } else {
      invoice = db.prepare(`SELECT * FROM invoices WHERE customer_id=?
        AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
        ORDER BY period_year, period_month, id LIMIT 1`).get(customer.id) || null;
      if (templateKey === 'isolir') {
        const st = String(customer.status || '').toLowerCase();
        valid = Boolean(invoice) && ['suspended','isolated','ditangguhkan'].includes(st);
        invalidReason = 'Pelanggan tidak terisolir/tidak ada tunggakan; template Terisolir tidak dikirim.';
      } else {
        valid = Boolean(invoice);
        invalidReason = 'Tidak ada tagihan belum lunas; pengingat tidak dikirim.';
      }
    }
  } catch (_) { valid = false; invalidReason = 'Status tagihan belum terbaca; template tidak dikirim.'; }
  const rendered = valid
    ? renderTemplateMessage(waRawTemplate(templateKey), customer, invoice)
    : '';
  return { invoice, valid, invalidReason,
    text: valid ? require('../utils/ticketGreeting')
      .ensureCustomerMessage(rendered, {
        name: customer.name || '',
        context: templateKey === 'success' ? 'payment_success'
          : templateKey === 'isolir' ? 'isolir' : 'billing' }) : '' };
}

router.get('/app/admin/customer/:id/wa-templates', requireAdminApiAuth, (req, res) => {
  try {
    const cId = customerSvc.strictPositiveId(req.params.id);
    if (cId === null) return res.status(400).json({ success: false, message: 'ID Pelanggan wajib angka bulat positif' });
    const customer = customerSvc.getCustomerById(cId);
    if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const templates = {}; const templateValidity = {};
    for (const key of WA_CASHIER_TEMPLATE_KEYS) {
      const rendered = renderWaTemplateForCustomer(key, customer);
      templates[key] = rendered.text;
      templateValidity[key] = { valid: rendered.valid, reason: rendered.invalidReason || '' };
    }
    // Pratinjau teks kustom hanya Admin: kasir tidak diberi jalan
    // menyusun pesan sendiri dari dialog template.
    if (!isCashierApi(req)) {
      templates.custom = require('../utils/ticketGreeting').sapaanPelanggan(customer.name || '') + '\n\n';
    }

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
        templates,
        templateKeys: WA_CASHIER_TEMPLATE_KEYS.slice(), templateValidity,
        freeTextAllowed: !isCashierApi(req)
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memuat template: ' + e.message });
  }
});

// Kirim WA dari APK. Dua jalur tegas:
// - Kasir: HANYA { customerId, templateKey billing|isolir|success,
//   idempotency_key }. Nomor dari database, isi dirender server,
//   kategori notification/payment (kena jam tenang/pause waGuard
//   untuk pengingat/isolir), dedupe + batas per kasir/nomor
//   persisten, audit aktor. Field phone/message kiriman kasir
//   ditolak, bukan diam-diam diabaikan, agar aplikasi lama yang
//   mengedit template tidak mengira editannya terkirim.
// - Admin utama: teks bebas { phone, message } ATAU template
//   { customerId, templateKey } yang sama. Tetap dedupe/batas/
//   audit + idempotency bila kunci dikirim.
router.post('/app/admin/whatsapp/send', requireAdminApiAuth, async (req, res) => {
  const waManualGuard = require('../utils/waManualSendGuard');
  const body = req.body || {};
  const cashier = isCashierApi(req);
  const actorRole = cashier ? 'cashier' : 'admin';
  const actorId = cashier
    ? String(req.admin?.cashierId || req.admin?.id || '')
    : String(req.admin?.username || req.admin?.id || 'admin');
  const actorName = req.admin?.name || req.admin?.username ||
    (cashier ? 'Kasir' : 'Admin');
  const actorKey = actorRole + ':' + actorId;
  let idemScope = '';
  let claimId = null;
  let auditBase = null;
  const auditWa = (result, extra = {}) => {
    try {
      auditTrail.logAuditTrail({
        action: 'WA_MANUAL_SEND',
        entity_type: 'whatsapp',
        entity_id: auditBase?.customerId ? String(auditBase.customerId) : null,
        actor_type: actorRole,
        actor_id: actorId,
        actor_name: actorName,
        details: {
          result,
          templateKey: auditBase?.templateKey || '',
          customerId: auditBase?.customerId || null,
          // Log Aktivitas khusus Admin: nomor HP utuh (Imam 2026-12-27).
          phone: auditBase?.phone || '',
          ...extra,
        },
        ip_address: req.ip || '',
        user_agent: req.headers['user-agent'] || '',
      });
    } catch (_) {}
  };
  try {
    const templateKey = String(
      body.templateKey || body.template_key || body.template || '')
      .trim().toLowerCase();
    const hasFreeText = body.message !== undefined &&
      String(body.message || '').trim() !== '';
    const hasPhone = body.phone !== undefined &&
      String(body.phone || '').trim() !== '';

    let customer = null;
    let customerId = null;
    let phone = '';
    let text = '';
    let category = 'manual';

    if (cashier || templateKey) {
      if (cashier && (hasFreeText || hasPhone)) {
        return res.status(403).json({ success: false,
          code: 'CASHIER_WA_TEMPLATE_ONLY',
          message: 'Kasir hanya boleh mengirim template WA (Pengingat Tagihan, Terisolir, atau Pembayaran Lunas) ke pelanggan terdaftar. Teks/nomor bebas hanya Admin. Perbarui aplikasi lalu pilih template.' });
      }
      if (!WA_CASHIER_TEMPLATE_KEYS.includes(templateKey)) {
        return res.status(400).json({ success: false,
          message: 'Template WhatsApp wajib salah satu: billing (pengingat tagihan), isolir, atau success (pembayaran lunas).' });
      }
      customerId = customerSvc.strictPositiveId(
        body.customerId !== undefined ? body.customerId : body.customer_id);
      if (customerId === null) {
        return res.status(400).json({ success: false,
          message: 'Kasir hanya boleh WA pelanggan terdaftar yang dipilih (customerId wajib angka bulat positif).' });
      }
      customer = customerSvc.getCustomerById(customerId);
      if (!customer || !customer.phone) {
        return res.status(404).json({ success: false,
          message: 'Pelanggan/nomor WhatsApp tidak ditemukan.' });
      }
      phone = normalizePhone62(customer.phone);
      const renderedTpl = renderWaTemplateForCustomer(templateKey, customer);
      if (!renderedTpl.valid) {
        return res.status(409).json({ success: false, code: 'WA_TEMPLATE_NOT_VALID',
          message: renderedTpl.invalidReason });
      }
      text = renderedTpl.text;
      if (!text) {
        return res.status(500).json({ success: false,
          message: 'Template WhatsApp belum terbaca di server; pesan tidak dikirim. Minta Admin memeriksa Pengaturan WhatsApp.' });
      }
      // Pengingat/isolir = notifikasi otomatis (jam tenang, pause,
      // dedupe, batas waGuard berlaku); lunas = bukti pembayaran.
      category = templateKey === 'success' ? 'payment' : 'notification';
    } else {
      // Admin teks bebas.
      if (!hasPhone || !hasFreeText) {
        return res.status(400).json({ success: false,
          message: 'Nomor WhatsApp dan pesan wajib diisi' });
      }
      phone = normalizePhone62(body.phone);
      text = String(body.message).trim();
      if (text.length > 4000) {
        return res.status(400).json({ success: false,
          message: 'Pesan terlalu panjang (maksimal 4000 karakter)' });
      }
    }
    if (!/^62\d{8,13}$/.test(phone)) {
      return res.status(400).json({ success: false,
        message: 'Nomor WhatsApp tujuan tidak valid. Pesan tidak dikirim.' });
    }
    auditBase = { customerId, templateKey, phone };

    // Idempotency: kasir wajib kunci (APK resmi mengirim kunci
    // stabil per dialog); Admin memakai kunci bila dikirim.
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    if (cashier && !idemKey) {
      return res.status(400).json({ success: false,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Kunci anti-dobel (idempotency_key) wajib untuk kirim WA kasir. Perbarui aplikasi lalu coba lagi.' });
    }
    const dedupeKey = actorKey + ':' + phone + ':' +
      (templateKey || 'manual') + ':' + waManualGuard.hashText(text);
    if (idemKey) {
      idemScope = 'api-wa-send:' + actorKey + ':' + idemKey;
      const claim = moneyIdemStore.claim(idemScope, dedupeKey);
      if (claim.state === 'done') {
        return res.json({ ...claim.result, duplicate: true });
      }
      if (claim.state === 'pending') {
        return res.status(409).json({ success: false, uncertain: true,
          message: 'Pesan WhatsApp ini sedang dikirim. Jangan kirim lagi; tunggu lalu coba kunci yang sama.' });
      }
      if (claim.state === 'conflict') {
        return res.status(409).json({ success: false,
          message: 'Isi kiriman berubah dari kunci anti-dobel sebelumnya. Muat ulang lalu coba lagi.' });
      }
    }

    // Dedupe + batas per aktor/nomor persisten, diklaim sinkron
    // sebelum kirim async agar klik dobel tidak sama-sama lolos.
    const guardClaim = waManualGuard.claimWaManualSend(db, {
      actorKey, actorRole, actorId, phone, customerId,
      templateKey, dedupeKey,
    });
    if (!guardClaim.ok && guardClaim.duplicate) {
      const payload = { success: true, duplicate: true, waSent: false,
        message: 'Pesan yang sama sudah terkirim/sedang dikirim ke nomor ini baru-baru ini; tidak dikirim ulang agar tidak spam.' };
      if (idemScope) moneyIdemStore.complete(idemScope, payload);
      auditWa('duplicate');
      return res.json(payload);
    }
    if (!guardClaim.ok) {
      if (idemScope) {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'batas kirim WA per aktor/nomor tercapai, belum ada efek');
      }
      auditWa('rate_limited');
      res.setHeader('Retry-After', String(guardClaim.retryAfterSec || 60));
      return res.status(429).json({ success: false,
        code: 'WA_SEND_RATE_LIMITED',
        retryAfterSec: guardClaim.retryAfterSec || 60,
        message: guardClaim.reason });
    }
    claimId = guardClaim.id;

    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    let heldReason = '';
    let sent;
    try {
      // Satu pintu whatsappService: semua gateway (Baileys/Fonnte/
      // Meta) lewat waGuard yang sama, hasil held/uncertain berkode.
      sent = await require('../services/whatsappService')
        .sendWhatsAppMessage(phone, text, {
          category,
          recipientRole: 'customer',
          customerName: customer ? (customer.name || '') : undefined,
          customerContext: templateKey === 'success'
            ? 'payment_success'
            : templateKey === 'isolir' ? 'isolir'
            : templateKey === 'billing' ? 'billing' : 'manual',
          dedupeKey: 'wa-manual:' + dedupeKey,
          onHeld: (reason) => { heldReason = String(reason || ''); },
        });
    } catch (sendErr) {
      const uncertain = sendErr &&
        (sendErr.uncertain === true ||
         sendErr.code === 'WA_SEND_UNCERTAIN' ||
         /WA_SEND_UNCERTAIN/.test(String(sendErr.message || '')));
      if (uncertain) {
        waManualGuard.settleWaManualSend(db, claimId, 'uncertain');
        const payload = { success: false, uncertain: true, waSent: false,
          message: 'Status kirim WhatsApp belum terbukti (mungkin sudah terkirim). Jangan kirim ulang dulu; periksa chat pelanggan.' };
        if (idemScope) moneyIdemStore.complete(idemScope, payload);
        auditWa('uncertain');
        return res.status(502).json(payload);
      }
      // Ditahan penjaga / WA mati / gagal terbukti: belum berangkat,
      // klaim dedupe + idempotency dilepas agar retry sah bisa.
      waManualGuard.settleWaManualSend(db, claimId, 'failed');
      claimId = null;
      if (idemScope) {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'kirim WA terbukti belum berangkat: ' +
            String(sendErr.message || '').slice(0, 120));
        idemScope = '';
      }
      const held = heldReason ||
        (sendErr && sendErr.heldReason) ||
        (/WA_GUARD_HELD/.test(String(sendErr.message || ''))
          ? String(sendErr.message) : '');
      auditWa(held ? 'held' : 'failed');
      return res.status(held ? 429 : 502).json({ success: false,
        waSent: false,
        message: held
          ? 'Pesan ditahan penjaga anti-spam WhatsApp (' + held + '). Tidak dikirim ulang otomatis; coba lagi nanti.'
          : 'Gagal mengirim pesan WhatsApp: ' +
            moneyPolicy.redactSensitiveText(String(sendErr.message || sendErr)) });
    }
    if (!sent || sent.sent !== true) {
      waManualGuard.settleWaManualSend(db, claimId, 'failed');
      claimId = null;
      if (idemScope) {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'sendWhatsAppMessage hasil bukan sent:true');
        idemScope = '';
      }
      auditWa('failed');
      return res.status(502).json({ success: false, waSent: false,
        message: 'Pesan WhatsApp belum terbukti terkirim. Periksa koneksi WhatsApp server lalu coba lagi.' });
    }

    waManualGuard.settleWaManualSend(db, claimId, 'sent');
    claimId = null;
    const payload = { success: true, duplicate: false, waSent: true,
      templateKey: templateKey || null, customerId,
      message: templateKey
        ? 'Template WhatsApp berhasil dikirim ke nomor pelanggan!'
        : 'Pesan WhatsApp berhasil dikirim ke nomor pelanggan!' };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    auditWa('sent');
    return res.json(payload);
  } catch (e) {
    if (claimId) {
      try {
        require('../utils/waManualSendGuard')
          .settleWaManualSend(db, claimId, 'uncertain');
      } catch (_) {}
      auditWa('uncertain');
      return res.status(502).json({ success: false, uncertain: true,
        message: 'Status kirim WhatsApp belum terbukti. Jangan kirim ulang dulu; periksa chat pelanggan.' });
    }
    if (idemScope) {
      try {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'penolakan sebelum efek kirim WA: ' + e.message);
      } catch (_) {}
    }
    return res.status(500).json({ success: false,
      message: 'Error kirim WhatsApp: ' +
        moneyPolicy.redactSensitiveText(String(e.message || e)) });
  }
});

// Admin: Bayar Tagihan Pelanggan (Native)
router.post('/app/admin/pay-invoice', requireAdminApiAuth, async (req, res) => {
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey
    ? 'api-admin-pay:' + (req.admin?.role || '') + ':' + (req.admin?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    const { invoiceId, note } = req.body || {};
    const invId = moneyStatus42.strictPositiveId44(invoiceId) ?? 0;
    if (invId <= 0) return res.status(400).json({ success: false, message: 'ID Tagihan tidak valid' });
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, String(invId));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, uncertain: true, message: 'Pembayaran ini sedang diproses. Jangan bayar lagi; tunggu lalu coba kunci yang sama.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form pembayaran berubah. Muat ulang lalu coba lagi.' });
    }

    const inv = billingSvc.getInvoiceById(invId);
    if (!inv) {
      if (idemScope) moneyIdemStore.release(idemScope);
      return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });
    }

    if (!billingSvc.isPaidInvoiceStatus(inv.status)) {
      assertCashierOldestFirstApi(req, inv.customer_id, [inv.id]);
    }
    const adminName = req.admin?.name || req.admin?.username || 'Admin';
    const collectorLabel = isCashierApi(req)
      ? `Kasir ${adminName}${req.admin?.username ? ' (@' + req.admin.username + ')' : ''}`
      : `${adminName} (APK Native)`;
    const notes = note ? `Via ${isCashierApi(req) ? 'Kasir' : 'Admin'} APK (${adminName}) | ${note}` : `Via ${isCashierApi(req) ? 'Kasir' : 'Admin'} APK Native (${adminName})`;
    
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    const paidResult = billingSvc.markAsPaid(invId, collectorLabel, notes, {
      type: req.admin?.role || 'admin',
      id: req.admin?.id,
      name: adminName
    });
    if (!paidResult.changes) {
      if (!paidResult.alreadyPaid) {
        // Guard atomik markAsPaid membuktikan tidak ada efek.
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope,
          'markAsPaid guard: ' + (paidResult.error || 'status/nominal tidak sah'));
        return res.status(409).json({ success: false,
          message: paidResult.error || 'Tagihan tidak bisa dilunaskan.' });
      }
      // Sudah lunas SEBELUMNYA (bukan duplicate retry pembayaran
      // sendiri): tanpa WA/unisolate/struk ulang. Status WA asal
      // dan keadaan isolir dilaporkan apa adanya.
      const cust0 = customerSvc.getCustomerById(inv.customer_id);
      const pkg0 = cust0?.package_id ? customerSvc.getPackageById(cust0.package_id) : null;
      const iso0 = unisolateState(cust0, inv.customer_id);
      const wa0 = 'tidak dikirim ulang (status WA pembayaran asal belum diketahui)';
      const alreadyPayload = {
        success: true, alreadyPaid: true, duplicate: false,
        unisolated: iso0.unisolated, unisolateStatus: iso0.unisolateStatus,
        waStatus: wa0,
        message: `Tagihan #INV-${invId} sudah lunas sebelumnya, tidak diproses ulang.` +
          (iso0.unisolateStatus === 'masih_terisolir'
            ? ' Pelanggan masih terisolir padahal tagihan lunas; buka isolir dari data pelanggan.'
            : ''),
        receipt: {
          type: 'invoice', invoiceId: invId, customerId: inv.customer_id,
          status: 'Lunas', periodMonth: inv.period_month, periodYear: inv.period_year,
          invoiceNumber: `#INV-${invId}`,
          customerName: cust0?.name || null,
          packageName: pkg0?.name || cust0?.package_name || null,
          period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
          amountFormatted: moneyPolicy.moneyLabel(inv.amount),
          amount: moneyPolicy.parsePositiveIntMoney(inv.amount),
          paidAt: inv.paid_at || null, paymentDate: inv.paid_at || null,
          collectorName: inv.paid_by_name || null,
          waStatus: wa0, unisolateStatus: iso0.unisolateStatus
        }
      };
      // Hasil akhir terbukti (alreadyPaid): kunci ditutup dengan
      // hasil itu, tidak macet uncertain.
      if (idemScope) moneyIdemStore.settleProven(idemScope, alreadyPayload);
      return res.json(alreadyPayload);
    }

    idemEffectDone = true;
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (idemScope) {
      const fresh0 = billingSvc.getInvoiceById(invId) || inv;
      const pkg0 = customer?.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      moneyIdemStore.complete(idemScope, {
        success: true, alreadyPaid: false, duplicate: false,
        message: `Tagihan #INV-${invId} berhasil divalidasi LUNAS!`,
        unisolated: null, unisolateStatus: 'belum_terbaca',
        waStatus: 'belum diketahui (periksa chat pelanggan sebelum kirim ulang)',
        receipt: {
          type: 'invoice', invoiceId: invId, customerId: inv.customer_id,
          status: 'Lunas', periodMonth: inv.period_month, periodYear: inv.period_year,
          invoiceNumber: `#INV-${invId}`,
          customerName: customer?.name || null,
          packageName: pkg0?.name || customer?.package_name || null,
          period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
          amountFormatted: moneyPolicy.moneyLabel(inv.amount),
          amount: moneyPolicy.parsePositiveIntMoney(inv.amount),
          paidAt: fresh0.paid_at || null, paymentDate: fresh0.paid_at || null,
          collectorName: fresh0.paid_by_name || collectorLabel,
          waStatus: 'belum diketahui (periksa chat pelanggan sebelum kirim ulang)',
          unisolateStatus: 'belum_terbaca'
        }
      });
    }
    // Auto-unisolate jika pelanggan sebelumnya suspended dan tidak ada sisa tagihan
    let iso = unisolateState(customer, inv.customer_id);
    if (iso.unisolateStatus === 'masih_terisolir') {
      try {
        const act42 = require('../utils/activateResult')
          .interpretActivateResult(
            await customerSvc.activateCustomer(customer.id, 'active'));
        iso = { unisolated: act42.unisolated,
          unisolateStatus: act42.status };
      } catch (_) {
        iso = { unisolated: false, unisolateStatus: 'gagal' };
      }
    }
    const unisolated = iso.unisolated;

    // Kirim notifikasi WA bukti bayar; statusnya dilaporkan jujur.
    let waStatus = 'tidak dikirim (WA nonaktif/nomor tidak ada)';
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

          const sent = await sendWA(customer.phone, msg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'payment_success' });
          waStatus = sent === true ? 'terkirim ke pelanggan'
            : 'gagal terkirim (pembayaran tetap lunas)';
        } else {
          waStatus = 'belum terkirim (bot WA belum terhubung; pembayaran tetap lunas)';
        }
      }
    } catch (_) { waStatus = 'gagal terkirim (pembayaran tetap lunas)'; }

    const pkg = customer?.package_id ? customerSvc.getPackageById(customer.package_id) : null;
    const freshInv = billingSvc.getInvoiceById(invId) || inv;
    const payPayload = {
      success: true, alreadyPaid: false, duplicate: false,
      message: `Tagihan #INV-${invId} berhasil divalidasi LUNAS!` +
        (iso.unisolateStatus === 'dibuka' ? ' (Layanan pelanggan otomatis dibuka)'
          : iso.unisolateStatus === 'maintenance' ? ' (Buka isolir BELUM dijalankan karena maintenance)'
          : iso.unisolateStatus === 'lokal_saja' ? ' (Status lokal aktif, MikroTik belum terbukti; periksa Money Review)'
          : iso.unisolateStatus === 'gagal' ? ' (Buka isolir GAGAL, periksa MikroTik/data pelanggan)'
          : iso.unisolateStatus === 'masih_ada_tunggakan' ? ' (Isolir belum dibuka: masih ada tunggakan lain)'
          : ''),
      unisolated, unisolateStatus: iso.unisolateStatus, waStatus,
      receipt: {
        type: 'invoice', invoiceId: invId, customerId: inv.customer_id,
        status: 'Lunas', periodMonth: inv.period_month, periodYear: inv.period_year,
        invoiceNumber: `#INV-${invId}`,
        customerName: customer?.name || null,
        packageName: pkg?.name || customer?.package_name || null,
        period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
        amountFormatted: moneyPolicy.moneyLabel(inv.amount),
        amount: moneyPolicy.parsePositiveIntMoney(inv.amount),
        paidAt: freshInv.paid_at || null, paymentDate: freshInv.paid_at || null,
        collectorName: freshInv.paid_by_name || collectorLabel,
        waStatus, unisolateStatus: iso.unisolateStatus
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payPayload);
    res.json(payPayload);
  } catch (e) {
    if (idemEffectDone) {
      return res.json({ success: true, uncertain: true,
        message: 'Pembayaran sudah diproses. Jangan ulangi; periksa riwayat lunas.' });
    }
    if (idemScope) {
      if (definiteNoEffectError(e)) {
        moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
      } else moneyIdemStore.release(idemScope);
    }
    res.status(e.statusCode || 500).json({ success: false, message: 'Gagal memproses pembayaran: ' + e.message });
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
      WHERE (LOWER(TRIM(COALESCE(i.status,''))) = 'paid' OR LOWER(TRIM(COALESCE(i.status,''))) = 'lunas')
    `;
    const params = [];
    // Kasir hanya riwayat pembayaran yang ia catat sendiri, tetapi
    // penerima tercatat dalam bentuk label sah "Kasir Nama
    // (@username)" / "Kasir Nama" / nama saja (jalur bayar APK
    // menulis bentuk pertama). Definisi pencocokan yang sama
    // dengan Laporan Kasir (utils/invoiceDisplay) — dulu hanya
    // cocok nama/username polos sehingga riwayat kasir kosong
    // dan struk tidak bisa dicetak ulang, padahal admin terbaca.
    // Kasir lain/admin/QRIS tidak ikut bocor: alias ambigu
    // antar-kasir tidak diatribusikan ke kasir yang login.
    let cashierWhere = '';
    let paidScopeLabel = 'Semua penerima';
    if (isCashierApi(req)) {
      const allCashiers = adminSvc.getAllCashiers() || [];
      const cashierId = Number(req.admin?.cashierId || req.admin?.id || 0);
      const selectedCashier = allCashiers.find(
        (c) => Number(c.id) === cashierId) || {
        id: cashierId || null,
        name: req.admin?.name || '',
        username: req.admin?.username || ''
      };
      const actor = cashierActorMatch.cashierActorMatchSql(
        'i.paid_by_name',
        cashierActorMatch.cashierReportMatch(allCashiers, selectedCashier));
      paidScopeLabel = 'Kasir ' + String(selectedCashier.name || req.admin?.name || '').trim() +
        (selectedCashier.username ? ` (@${selectedCashier.username})` : '');
      cashierWhere = ` AND ${actor.sql}`;
      q += cashierWhere;
      params.push(...actor.params);
    }
    let searchWhere = '';
    if (search) {
      searchWhere = ` AND (c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ? OR i.id LIKE ?)`;
      q += searchWhere;
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }
    const pgPaid = v194Page(req, 100, 200);
    q += ` ORDER BY i.paid_at DESC, i.id DESC LIMIT ? OFFSET ?`;
    const list = db.prepare(q).all(...params, pgPaid.pageSize, pgPaid.offset) || [];
    const totalPaid = Number(db.prepare(
      `SELECT COUNT(*) AS c FROM invoices i JOIN customers c ON c.id = i.customer_id
       WHERE (LOWER(TRIM(COALESCE(i.status,''))) = 'paid' OR LOWER(TRIM(COALESCE(i.status,''))) = 'lunas')` +
      cashierWhere + searchWhere
    ).get(...params)?.c || 0);
    res.json({ success: true, data: list,
      meta: { ...v194Meta(totalPaid, list.length, pgPaid),
        limit: pgPaid.pageSize, total: totalPaid, returned: list.length,
        truncated: pgPaid.offset + list.length < totalPaid,
        scope: isCashierApi(req) ? 'cashier_own' : 'all',
        scopeLabel: paidScopeLabel } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Admin: Isolir Pelanggan (Manual Isolir di MikroTik & DB)
router.post('/app/admin/isolate-customer', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const customerId = moneyStatus42.strictPositiveId44(req.body.customerId ?? req.body.id) ?? 0; // Audit45 #5
    if (!customerId) return res.status(400).json({ success: false, message: 'ID Pelanggan tidak valid' });

    const isoRes = await customerSvc.suspendCustomer(customerId, { manual: true });
    const updated = customerSvc.getCustomerById(customerId);
    res.json({
      success: Boolean(isoRes && isoRes.isolated),
      message: isoRes && isoRes.isolated
        ? `Pelanggan "${updated?.name || customerId}" berhasil DI-ISOLIR di MikroTik dan Database.`
        : 'Isolir belum penuh: ' + ((isoRes && isoRes.message) || 'periksa MikroTik manual.'),
      status: updated?.status || 'unknown', mikrotikOk: Boolean(isoRes && isoRes.mikrotikOk)
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal mengisolir pelanggan: ' + e.message });
  }
});

// Admin: Buka Isolir Pelanggan (status AKTIF; anomali 26 Des #4:
// tidak lagi DITANGGUHKAN yang lolos cron isolir berikutnya)
router.post('/app/admin/unisolate-customer', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    // Audit39 #2: buka isolir manual ditahan selama maintenance.
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'aktivasi pelanggan manual');
    const customerId = moneyStatus42.strictPositiveId44(req.body.customerId ?? req.body.id) ?? 0; // Audit45 #5
    if (!customerId) return res.status(400).json({ success: false, message: 'ID Pelanggan tidak valid' });

    // Anomali 26 Des #4: buka manual = AKTIF, bukan
    // ditangguhkan yang lolos cron isolir berikutnya bila masih
    // menunggak jatuh tempo. Bulan depan saja tidak menahan.
    const dueUnpaid = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND (period_year*12+period_month) <= (CAST(strftime('%Y', NOW_LOCAL()) AS INTEGER)*12+CAST(strftime('%m', NOW_LOCAL()) AS INTEGER))").get(customerId)?.cnt || 0;
    const act42 = require('../utils/activateResult')
      .interpretActivateResult(
        await customerSvc.activateCustomer(customerId, 'active'));
    const updated = customerSvc.getCustomerById(customerId);

    res.json({
      success: act42.ok,
      dueUnpaidCount: dueUnpaid,
      message: act42.ok
        ? `Isolir dibuka! Pelanggan "${updated?.name || customerId}" kembali ONLINE dengan status AKTIF.` +
          (dueUnpaid > 0 ? ' Masih ada tunggakan jatuh tempo; cron isolir berikutnya bisa mengisolir lagi.' : '')
        : `Buka isolir belum terbukti untuk "${updated?.name || customerId}": ${act42.message}`,
      status: updated?.status || 'unknown',
      unisolateStatus: act42.status, mikrotikOk: act42.mikrotikOk,
      maintenance: act42.maintenance
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal membuka isolir: ' + e.message });
  }
});

/// ─── 0.4 KOLEKTOR NATIVE APIS ───────────────────────────────────────────────
router.get(['/app/collector/dashboard', '/app/collector/dasbor'], requireCollectorApiAuth, (req, res) => {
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
      q += ` AND LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid'`;
    } else if (filterStatus === 'no_invoice') {
      q += ` AND i.id IS NULL`;
    } else if (filterStatus === 'today') {
      q += ` AND c.isolate_day = ? AND LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid'`;
      params.push(todayDay);
    } else if (filterStatus === 'isolir') {
      q += ` AND LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir')`; // Audit45 #3
    }

    if (search) {
      q += ` AND (c.name LIKE ? OR c.phone LIKE ? OR c.address LIKE ? OR c.area LIKE ?)`;
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }

    const listTotal = Number(db.prepare(
      'SELECT COUNT(*) AS c FROM (' + q + ')').get(...params)?.c || 0);
    q += ` ORDER BY (CASE WHEN LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir') THEN 0 WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' THEN 1 ELSE 2 END), c.name ASC LIMIT 150`;
    const list = db.prepare(q).all(...params) || [];

    const stats = db.prepare(`
      SELECT 
        SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN i.id IS NULL THEN 1 ELSE 0 END) as no_invoice_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' THEN COALESCE(i.amount, 0) ELSE 0 END) as unpaid_total,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' AND c.isolate_day = ? THEN 1 ELSE 0 END) as today_count,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir') THEN 1 ELSE 0 END) as isolir_count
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
        meta: moneyPolicy.paginationMeta(listTotal, list.length),
        summary: {
          unpaidCount: Number(stats.unpaid_count || 0),
          noInvoiceCount: Number(stats.no_invoice_count || 0),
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
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey
    ? 'api-collector-pay:' + (req.collector?.collectorId || req.collector?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembayaran kolektor');
    const { invoiceId, customerId, note } = req.body || {};
    // Audit45 #5: true/[1]/'1e2'/'1.0' bukan ID tagihan/pelanggan.
    const strictPos = (v) => moneyStatus42.strictPositiveId44(v) ?? 0;
    let invId = strictPos(invoiceId);
    const custIdReq = strictPos(customerId);
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope,
        invId + ':' + custIdReq);
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, uncertain: true, message: 'Pembayaran ini sedang diproses. Jangan terima lagi; tunggu lalu coba kunci yang sama.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form pembayaran berubah. Muat ulang lalu coba lagi.' });
    }

    // Kolektor/wilayah/periode dicek DULU; invoice dibuat sesudahnya.
    const isFullAdmin0 = req.collector?.role === 'admin' || req.collector?.role === 'root';
    const collectorId0 = Number(req.collector?.collectorId || req.collector?.id || 0);
    const collector0 = (!isFullAdmin0 && collectorId0)
      ? db.prepare('SELECT id, name, area, auto_approve FROM collectors WHERE id = ?').get(collectorId0)
      : null;
    if (!isFullAdmin0 && !collector0) {
      if (idemScope) moneyIdemStore.release(idemScope);
      return res.status(401).json({ success: false, message: 'Akun kolektor tidak valid' });
    }
    if (!invId && custIdReq) {
      const now = new Date();
      const mReq = req.body.month ? (moneyStatus42.strictPositiveId44(req.body.month) ?? -1) : (now.getMonth() + 1); // Audit45 #5
      const yReq = req.body.year ? (moneyStatus42.strictPositiveId44(req.body.year) ?? -1) : now.getFullYear();
      if (!Number.isInteger(mReq) || mReq < 1 || mReq > 12 ||
          !Number.isInteger(yReq) || yReq < now.getFullYear() - 2 ||
          yReq > now.getFullYear() + 1) {
        if (idemScope) moneyIdemStore.release(idemScope);
        return res.status(400).json({ success: false, message: 'Periode tagihan tidak wajar.' });
      }
      const cust0 = customerSvc.getCustomerById(custIdReq);
      if (!cust0) {
        if (idemScope) moneyIdemStore.release(idemScope);
        return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
      }
      if (!isFullAdmin0 && !customerSvc.canCollectorAccessCustomer(collector0, cust0)) {
        if (idemScope) moneyIdemStore.release(idemScope);
        return res.status(403).json({ success: false, message: 'Akses ditolak: Pelanggan tidak berada di wilayah tugas Anda' });
      }
      const existingInv = db.prepare(`SELECT id FROM invoices
        WHERE customer_id = ? AND period_month = ? AND period_year = ?
        ORDER BY id ASC LIMIT 1`).get(custIdReq, mReq, yReq);
      if (existingInv) {
        invId = Number(existingInv.id);
      } else {
        const pkg0 = cust0.package_id ? customerSvc.getPackageById(cust0.package_id) : null;
        if (!pkg0 || moneyPolicy.parsePositiveIntMoney(pkg0.price) === null) {
          if (idemScope) moneyIdemStore.release(idemScope);
          return res.status(409).json({ success: false, message: 'Paket/harga pelanggan belum terbaca; tagihan tidak dibuat.' });
        }
        const generated = billingSvc.generateInvoiceForCustomer(custIdReq, mReq, yReq);
        invId = Number(generated?.invoiceId || 0);
      }
    }

    if (!invId) {
      if (idemScope) moneyIdemStore.release(idemScope);
      return res.status(400).json({ success: false, message: 'ID Tagihan tidak valid' });
    }

    const inv = billingSvc.getInvoiceById(invId);
    if (!inv) {
      if (idemScope) moneyIdemStore.release(idemScope);
      return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });
    }
    if (custIdReq && Number(inv.customer_id) !== custIdReq) {
      if (idemScope) moneyIdemStore.release(idemScope);
      return res.status(409).json({ success: false,
        message: 'Tagihan ini bukan milik pelanggan yang dipilih. Muat ulang daftar.' });
    }

    const isFullAdmin = isFullAdmin0;
    const collectorId = collectorId0;
    const collector = collector0;

    if (!isFullAdmin && collector) {
      const cust = db.prepare('SELECT id, name, area, collector_id FROM customers WHERE id = ?').get(inv.customer_id);
      if (!cust) {
        if (idemScope) moneyIdemStore.release(idemScope);
        return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
      }
      if (!customerSvc.canCollectorAccessCustomer(collector, cust)) {
        if (idemScope) moneyIdemStore.release(idemScope);
        return res.status(403).json({ success: false, message: 'Akses ditolak: Pelanggan tidak berada di wilayah tugas Anda' });
      }
    }

    const collectorName = collector?.name || req.collector?.name || 'Kolektor Lapangan';
    const isAutoApprove = isFullAdmin || (collector && moneyStatus42.isMoneyBooleanTrue(collector.auto_approve)); // Audit45 #2

    const collectorLabel = `Kolektor ${collectorName} (APK Native)`;
    const notes = note ? `Via Kolektor ${collectorName} | ${note}` : `Via Kolektor APK Native (${collectorName})`;

    // Guard atomik paid/pending di dalam transaksi yang sama dengan
    // penulisan: klik dobel/race tidak membuat setoran dobel.
    let payGuardError = null;
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    const claimCollectorPayment = db.transaction(() => {
      const fresh = billingSvc.getInvoiceById(invId);
      if (!fresh) { payGuardError = { status: 404, message: 'Tagihan tidak ditemukan' }; return false; }
      if (billingSvc.isPaidInvoiceStatus(fresh.status)) {
        payGuardError = { status: 200, alreadyPaid: true,
          message: 'Tagihan sudah lunas sebelumnya, tidak diproses ulang.' };
        return false;
      }
      if (String(fresh.status || '').trim().toLowerCase() !== 'unpaid') {
        payGuardError = { status: 409,
          message: 'Status tagihan belum terbaca; pembayaran tidak dicatat. Muat ulang atau hubungi admin.' };
        return false;
      }
      if (!Number.isSafeInteger(Number(fresh.amount)) || Number(fresh.amount) <= 0) {
        payGuardError = { status: 409,
          message: 'Nominal tagihan belum terbaca; pembayaran tidak dicatat. Hubungi admin.' };
        return false;
      }
      const pendingReq = db.prepare(
        "SELECT id FROM collector_payment_requests WHERE invoice_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'"
      ).get(invId);
      if (pendingReq) {
        payGuardError = { status: 200, pendingApproval: true, duplicate: true,
          message: 'Setoran tagihan ini sudah tercatat dan masih menunggu persetujuan. Tidak dicatat ulang.' };
        return false;
      }
      if (isAutoApprove && isFullAdmin) {
        const paidRes = billingSvc.markAsPaid(invId, collectorLabel, notes, {
          type: 'admin', id: collectorId, name: collectorName,
          expectedCustomerId: fresh.customer_id,
          expectedAmount: Number(fresh.amount)
        });
        if (!paidRes.changes) {
          payGuardError = paidRes.alreadyPaid
            ? { status: 200, alreadyPaid: true,
                message: 'Tagihan sudah lunas sebelumnya, tidak diproses ulang.' }
            : { status: 409, message: paidRes.error || 'Tagihan tidak bisa dilunaskan.' };
          return false;
        }
      } else if (isAutoApprove) {
        const ins = db.prepare(`
          INSERT INTO collector_payment_requests
            (collector_id, invoice_id, customer_id, amount, note, status, created_at)
          SELECT ?, ?, ?, ?, ?, 'pending', (NOW_LOCAL())
          WHERE NOT EXISTS (SELECT 1 FROM collector_payment_requests
            WHERE invoice_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending')`)
          .run(collectorId, invId, Number(fresh.customer_id || 0),
            Number(fresh.amount || 0), note || '', invId);
        if (!ins.changes) {
          payGuardError = { status: 200, pendingApproval: true, duplicate: true,
            message: 'Setoran tagihan ini sudah tercatat dan masih menunggu persetujuan. Tidak dicatat ulang.' };
          return false;
        }
        billingSvc.approveCollectorPaymentRequest({
          requestId: Number(ins.lastInsertRowid),
          actorRole: 'system', actorName: 'Auto-Approve',
          note: 'Otomatis disetujui (kolektor setting aktif)' + (note ? ' | ' + note : '')
        });
      } else {
        const ins = db.prepare(`
          INSERT INTO collector_payment_requests
            (collector_id, invoice_id, customer_id, amount, note, status, created_at)
          SELECT ?, ?, ?, ?, ?, 'pending', (NOW_LOCAL())
          WHERE NOT EXISTS (SELECT 1 FROM collector_payment_requests
            WHERE invoice_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending')`)
          .run(collectorId, invId, Number(fresh.customer_id || 0),
            Number(fresh.amount || 0), note || '', invId);
        if (!ins.changes) {
          payGuardError = { status: 200, pendingApproval: true, duplicate: true,
            message: 'Setoran tagihan ini sudah tercatat dan masih menunggu persetujuan. Tidak dicatat ulang.' };
          return false;
        }
      }
      return true;
    });
    // Audit34 integrasi: efek lunas ditunda sampai transaksi
    // kolektor ini commit (wrapper terluar), bukan hilang/dini.
    if (!billingSvc.withDeferredPaidEffects(() => claimCollectorPayment())) {
      if (idemScope && !payGuardError.alreadyPaid && !payGuardError.pendingApproval) {
        moneyIdemStore.releaseProvenNoEffect(idemScope,
          'guard atomik kolektor: ' + payGuardError.message);
      }
      if (payGuardError.alreadyPaid || payGuardError.pendingApproval) {
        const cust0 = customerSvc.getCustomerById(inv.customer_id);
        const pkg0 = cust0?.package_id ? customerSvc.getPackageById(cust0.package_id) : null;
        const iso0 = unisolateState(cust0, inv.customer_id);
        const wa0 = payGuardError.alreadyPaid
          ? 'tidak dikirim ulang (status WA pembayaran asal belum diketahui)'
          : 'tidak dikirim (belum lunas, menunggu persetujuan)';
        const provenPayload = {
          success: true,
          alreadyPaid: Boolean(payGuardError.alreadyPaid),
          pendingApproval: Boolean(payGuardError.pendingApproval),
          duplicate: Boolean(payGuardError.duplicate),
          unisolated: iso0.unisolated, unisolateStatus: iso0.unisolateStatus,
          waStatus: wa0, message: payGuardError.message,
          receipt: {
            type: 'invoice', invoiceId: invId, customerId: inv.customer_id,
            status: payGuardError.alreadyPaid ? 'Lunas' : 'Menunggu persetujuan',
            periodMonth: inv.period_month, periodYear: inv.period_year,
            invoiceNumber: `#INV-${invId}`,
            customerName: cust0?.name || null,
            packageName: pkg0?.name || cust0?.package_name || null,
            amount: moneyPolicy.parsePositiveIntMoney(inv.amount),
            amountFormatted: moneyPolicy.moneyLabel(inv.amount),
            period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
            paidAt: payGuardError.alreadyPaid ? (inv.paid_at || null) : null,
            paymentDate: payGuardError.alreadyPaid ? (inv.paid_at || null) : null,
            collectorName: inv.paid_by_name || null,
            waStatus: wa0, unisolateStatus: iso0.unisolateStatus
          }
        };
        // Hasil akhir terbukti: kunci ditutup dengan hasil itu.
        if (idemScope) moneyIdemStore.settleProven(idemScope, provenPayload);
        return res.json(provenPayload);
      }
      return res.status(payGuardError.status).json({ success: false, message: payGuardError.message });
    }
    idemEffectDone = true;
    if (idemScope) {
      // Payload awal lengkap: retry sesudah timeout/crash menerima
      // struk/status yang sama, bukan alreadyPaid orang lain.
      const fresh0 = billingSvc.getInvoiceById(invId) || inv;
      const cust0 = customerSvc.getCustomerById(inv.customer_id);
      const pkg0 = cust0?.package_id ? customerSvc.getPackageById(cust0.package_id) : null;
      moneyIdemStore.complete(idemScope, isAutoApprove ? {
        success: true, alreadyPaid: false, duplicate: false,
        unisolated: null, unisolateStatus: 'belum_terbaca',
        waStatus: 'belum diketahui (periksa chat pelanggan sebelum kirim ulang)',
        message: `Tagihan #INV-${invId} berhasil dibayar LUNAS!`,
        receipt: {
          type: 'invoice', invoiceId: invId, customerId: inv.customer_id,
          status: 'Lunas', periodMonth: inv.period_month, periodYear: inv.period_year,
          invoiceNumber: `#INV-${invId}`,
          customerName: cust0?.name || null,
          packageName: pkg0?.name || cust0?.package_name || null,
          amount: moneyPolicy.parsePositiveIntMoney(inv.amount),
          amountFormatted: moneyPolicy.moneyLabel(inv.amount),
          period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
          paidAt: fresh0.paid_at || null, paymentDate: fresh0.paid_at || null,
          collectorName: fresh0.paid_by_name || collectorLabel,
          waStatus: 'belum diketahui (periksa chat pelanggan sebelum kirim ulang)',
          unisolateStatus: 'belum_terbaca'
        }
      } : {
        success: true, alreadyPaid: false, duplicate: false,
        pendingApproval: true,
        message: `Setoran tagihan #INV-${invId} berhasil dicatat! Menunggu verifikasi/approval kasir atau admin. Tagihan belum lunas, struk lunas belum dicetak, WA lunas belum dikirim.`,
        waStatus: 'tidak dikirim (belum lunas, menunggu persetujuan)',
        unisolated: false, unisolateStatus: 'menunggu_persetujuan'
      });
    }
    if (isAutoApprove) {

      const customer = customerSvc.getCustomerById(inv.customer_id);
      let iso = unisolateState(customer, inv.customer_id);
      if (iso.unisolateStatus === 'masih_terisolir') {
        try {
          const act42 = require('../utils/activateResult')
            .interpretActivateResult(
              await customerSvc.activateCustomer(customer.id, 'active'));
          iso = { unisolated: act42.unisolated,
            unisolateStatus: act42.status };
        } catch (_) { iso = { unisolated: false, unisolateStatus: 'gagal' }; }
      }

      let waStatus = 'tidak dikirim (WA nonaktif/nomor tidak ada)';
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

            const sent = await sendWA(customer.phone, msg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'payment_success' });
            waStatus = sent === true ? 'terkirim ke pelanggan'
              : 'gagal terkirim (pembayaran tetap lunas)';
          } else {
            waStatus = 'belum terkirim (bot WA belum terhubung; pembayaran tetap lunas)';
          }
        }
      } catch (_) { waStatus = 'gagal terkirim (pembayaran tetap lunas)'; }

      const pkgC = customer?.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      const freshInvC = billingSvc.getInvoiceById(invId) || inv;
      const payPayload = {
        success: true, alreadyPaid: false, duplicate: false,
        unisolated: iso.unisolated, unisolateStatus: iso.unisolateStatus, waStatus,
        message: `Tagihan #INV-${invId} berhasil dibayar LUNAS!` +
          (iso.unisolateStatus === 'dibuka' ? ' (Layanan pelanggan otomatis aktif)'
            : iso.unisolateStatus === 'maintenance' ? ' (Buka isolir BELUM dijalankan karena maintenance)'
            : iso.unisolateStatus === 'lokal_saja' ? ' (Status lokal aktif, MikroTik belum terbukti; laporkan ke admin)'
            : iso.unisolateStatus === 'gagal' ? ' (Buka isolir GAGAL, laporkan ke admin)'
            : iso.unisolateStatus === 'masih_ada_tunggakan' ? ' (Isolir belum dibuka: masih ada tunggakan lain)'
            : ''),
        receipt: {
          type: 'invoice', invoiceId: invId, customerId: inv.customer_id,
          status: 'Lunas', periodMonth: inv.period_month, periodYear: inv.period_year,
          invoiceNumber: `#INV-${invId}`,
          customerName: customer?.name || null,
          packageName: pkgC?.name || customer?.package_name || null,
          amount: moneyPolicy.parsePositiveIntMoney(inv.amount),
          amountFormatted: moneyPolicy.moneyLabel(inv.amount),
          period: moneyPolicy.periodLabel(inv.period_month, inv.period_year),
          paidAt: freshInvC.paid_at || null, paymentDate: freshInvC.paid_at || null,
          collectorName: freshInvC.paid_by_name || collectorLabel,
          waStatus, unisolateStatus: iso.unisolateStatus
        }
      };
      if (idemScope) moneyIdemStore.complete(idemScope, payPayload);
      res.json(payPayload);
    } else {
      const pendingPayload = {
        success: true, alreadyPaid: false, duplicate: false,
        message: `Setoran tagihan #INV-${invId} berhasil dicatat! Menunggu verifikasi/approval kasir atau admin. Tagihan belum lunas, struk lunas belum dicetak, WA lunas belum dikirim.`,
        pendingApproval: true,
        waStatus: 'tidak dikirim (belum lunas, menunggu persetujuan)',
        unisolated: false, unisolateStatus: 'menunggu_persetujuan'
      };
      if (idemScope) moneyIdemStore.complete(idemScope, pendingPayload);
      res.json(pendingPayload);
    }
  } catch (e) {
    if (idemEffectDone) {
      return res.json({ success: true, uncertain: true,
        message: 'Pembayaran sudah diproses. Jangan terima lagi; periksa riwayat setoran.' });
    }
    if (idemScope) {
      if (definiteNoEffectError(e)) {
        moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
      } else moneyIdemStore.release(idemScope);
    }
    res.status(e.statusCode || 500).json({ success: false, message: 'Gagal memproses pembayaran kolektor: ' + e.message });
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
             i.period_month, i.period_year, i.amount as invoice_amount,
             i.status as invoice_status, i.paid_at, i.paid_by_name,
             p.name as package_name
      FROM collector_payment_requests r
      LEFT JOIN customers c ON c.id = r.customer_id
      LEFT JOIN invoices i ON i.id = r.invoice_id
      LEFT JOIN packages p ON p.id = c.package_id
      WHERE (r.collector_id = ? OR ? = 0)
      ORDER BY r.id DESC LIMIT 100
    `).all(collectorId, collectorId) || [];

    // Summary dari SEMUA setoran kolektor, bukan hanya 100 baris
    // tampil. Nominal rusak membuat total belum terbaca (null).
    const agg = db.prepare(`
      SELECT
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='approved' THEN 1 ELSE 0 END) AS approvedCount,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'pending' THEN 1 ELSE 0 END) AS pendingCount,
        COUNT(*) AS totalTransactions,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status,'')))='approved' AND amount > 0 AND amount = CAST(amount AS INTEGER)
                 THEN amount ELSE 0 END) AS approvedTotal,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND amount > 0 AND amount = CAST(amount AS INTEGER)
                 THEN amount ELSE 0 END) AS pendingTotal,
        SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) IN ('approved', 'pending') AND
                  (amount IS NULL OR amount <= 0 OR amount != CAST(amount AS INTEGER))
                 THEN 1 ELSE 0 END) AS badAmount
      FROM collector_payment_requests
      WHERE (collector_id = ? OR ? = 0)
    `).get(collectorId, collectorId) || {};
    const badAmount = Number(agg.badAmount || 0);
    res.json({
      success: true,
      data: {
        requests,
        meta: { limit: 100, total: Number(agg.totalTransactions || 0),
          returned: requests.length,
          truncated: Number(agg.totalTransactions || 0) > requests.length },
        summary: {
          approvedTotal: badAmount ? null : Number(agg.approvedTotal || 0),
          approvedCount: Number(agg.approvedCount || 0),
          pendingTotal: badAmount ? null : Number(agg.pendingTotal || 0),
          pendingCount: Number(agg.pendingCount || 0),
          totalTransactions: Number(agg.totalTransactions || 0)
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
        collectorId: collectorId || null,
        collectorName: collectorName,
        companyName
      }
    });
  } catch (e) {
    logger.error('[Absensi] today kolektor gagal: ' + (e && e.stack || e));
    res.status(500).json({ success: false, message: e.message });
  }
});

// Absensi kolektor/kasir sama ketatnya dengan teknisi: GPS asli dari
// perangkat + foto terverifikasi wajib. Koordinat kantor TIDAK dipakai
// sebagai pengganti GPS yang hilang (itu memalsukan lokasi absensi),
// dan foto SVG/path bebas tidak disimpan ke public/uploads.
function staffAttendanceInput(body, prefix, employeeType, employeeId) {
  const gps = techLatLng(body?.lat, body?.lng, true);
  // Umur/akurasi GPS dari client divalidasi server bila dikirim
  // (negatif/>120 dtk, akurasi >50 m ditolak), sama jalur web.
  validateAttendanceGpsMeta(body || {});
  // Audit42 #5: parser mock sama persis web (alias + nilai
  // tidak dikenal ditolak), bukan _boolOrNull longgar.
  try { assertMockFlagPresent(body || {}); }
  catch (e) { throw techErr(400, e.message); }
  const photoBuffer = decodeBase64Image(body?.photo, 'Foto absensi');
  if (!photoBuffer) throw techErr(400, 'Foto absensi wajib dikirim.');
  // Anti pakai-ulang selfie SAMA seperti teknisi: waktu ambil segar
  // + akun pemilik foto cocok + sha256/cap waktu belum pernah
  // dipakai. Divalidasi SEBELUM berkas disimpan (tolak = tanpa
  // berkas yatim di uploads).
  const selfie = validateStaffSelfie(body, employeeType, employeeId, photoBuffer);
  // Geofence lokasi divalidasi SEBELUM berkas disimpan (sama
  // teknisi): absen di luar radius ditolak tanpa berkas yatim.
  // checkIn/checkOut memvalidasi lagi di service sebagai pengaman.
  const locCheck = require('../services/attendanceService')
    .validateLocation(String(gps.lat), String(gps.lng));
  if (!locCheck.valid) throw techErr(400, locCheck.message);
  const saved = saveVerifiedImage(photoBuffer, 'attendance', prefix, 1024);
  return { lat: String(gps.lat), lng: String(gps.lng), photoPath: saved.filePath,
    photoSha256: selfie.sha256, photoCapturedAt: selfie.capturedAtText };
}
// Produsen notifikasi absen kasir/kolektor langsung (aplikasi +
// Telegram lewat adminNotify, WA admin lewat techWaNotify), dedupe
// sama dengan scanner cadangan. Gagal notifikasi tidak menggagalkan
// absensi yang sudah tercatat.
function notifyStaffAttendance(row, action, extra = {}) {
  if (!row) return;
  try { adminNotify.notifyAttendance(row, action); }
  catch (e) { logger.warn('[AdminNotify] absen staf langsung: ' + e.message); }
  try {
    techWaNotify.notifyAttendance({
      attendanceId: Number(row.id),
      type: action === 'in' ? 'checkin' : 'checkout',
      employeeType: row.employee_type,
      employeeName: row.employee_name,
      techName: row.employee_name,
      time: action === 'in' ? row.check_in_time : row.check_out_time,
      lat: extra.lat, lng: extra.lng, note: extra.note || '',
      photoPath: extra.photoPath || '',
      durationMinutes: row.work_duration_minutes
    });
  } catch (e) { logger.warn('[TechWA] absen staf: ' + e.message); }
}

function attendanceEcho(row, fallbackId, fallbackStatus, duplicate = false) {
  return {
    id: row ? Number(row.id) : Number(fallbackId || 0),
    // Duplicate fase lama: status echo = fase yang diminta, walau
    // baris sekarang sudah lanjut (mis. retry masuk sesudah pulang).
    status: duplicate && fallbackStatus ? fallbackStatus : (row ? row.status : fallbackStatus),
    checkInTime: row ? (row.check_in_time || null) : null,
    checkOutTime: row ? (row.check_out_time || null) : null,
    // Echo ketat audit 13 #27: APK memverifikasi employee + status +
    // ID + waktu, bukan hanya status.
    employeeId: row ? Number(row.employee_id) : null,
    employeeType: row ? String(row.employee_type || '') : null,
    // Audit 22 #7: penanda offline + cap selfie terbaca APK/admin.
    checkInOffline: row ? Number(row.check_in_offline || 0) === 1 : false,
    checkOutOffline: row ? Number(row.check_out_offline || 0) === 1 : false,
    checkInPhotoCapturedAt: row ? (row.check_in_photo_captured_at || null) : null,
    checkOutPhotoCapturedAt: row ? (row.check_out_photo_captured_at || null) : null,
    duplicate: Boolean(duplicate)
  };
}
// Retry absen kasir/kolektor yang responsnya hilang: foto+cap waktu
// yang sama persis untuk employee+aksi yang sama = baris yang sudah
// tercatat, kembalikan sebagai duplicate tanpa notifikasi ulang dan
// tanpa berkas baru. Foto sama untuk akun/aksi lain tetap ditolak
// jalur normal (hash global).
function staffAttendanceRetry(body, employeeType, employeeId, action, fileBuffer = null) {
  try {
    const photoAccountId = Number(body?.photoAccountId ?? body?.photo_account_id ?? body?.photoTechId);
    if (!photoAccountId || photoAccountId !== Number(employeeId)) return null;
    const photoBuffer = fileBuffer || decodeBase64Image(body?.photo, 'Foto absensi');
    if (!photoBuffer) return null;
    const capturedMs = attendanceSelfie.parseCapturedAt(
      body?.photoCapturedAt ?? body?.photo_captured_at ?? body?.capturedAt ?? body?.captured_at);
    if (!capturedMs) return null;
    const capturedAtText = attendanceSelfie.formatWib(capturedMs);
    const sha256 = crypto.createHash('sha256')
      .update(sanitizeImageBuffer(photoBuffer).buffer).digest('hex');
    const hashCol = action === 'in' ? 'check_in_photo_sha256' : 'check_out_photo_sha256';
    const capCol = action === 'in' ? 'check_in_photo_captured_at' : 'check_out_photo_captured_at';
    const row = db.prepare(
      `SELECT * FROM attendance
         WHERE LOWER(TRIM(COALESCE(employee_type, ''))) =
               LOWER(TRIM(COALESCE(?, '')))
           AND employee_id = ?
           AND TRIM(COALESCE(${hashCol}, '')) = TRIM(?)
           AND TRIM(COALESCE(${capCol}, '')) = TRIM(?)
         ORDER BY id DESC LIMIT 1`
    ).get(employeeType, Number(employeeId), sha256, capturedAtText);
    return row || null;
  } catch (_) { return null; }
}

router.post('/app/collector/attendance/checkin', requireCollectorApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    if (req.collector?.role !== 'collector') {
      return res.status(403).json({ success: false, message: 'Absensi kolektor hanya untuk akun kolektor.' });
    }
    const collectorId = Number(req.collector?.collectorId || req.collector?.id || 0);
    const collectorName = req.collector?.name || 'Kolektor';
    const retryRow = staffAttendanceRetry(req.body || {}, 'collector', collectorId, 'in');
    if (retryRow) return res.json({ success: true, duplicate: true,
      message: 'Check-in hari ini sudah tercatat.', ...attendanceEcho(retryRow, retryRow.id, 'checked_in', true) });
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (today && today.status !== 'checked_out') {
      return res.status(400).json({ success: false, message: 'Anda sudah melakukan check-in hari ini!' });
    }
    const { note } = req.body || {};
    const staffInput = staffAttendanceInput(req.body || {}, `attendance-collector-${collectorId}`, 'collector', collectorId);
    const { lat, lng, photoPath } = staffInput;

    let result;
    try {
      result = attendanceSvc.checkIn({
      employee_type: 'collector',
      employee_id: collectorId,
      employee_name: collectorName,
      lat, lng,
      note: String(note || 'Check-in Kolektor APK Native'),
      photo: photoPath,
      photoSha256: staffInput.photoSha256,
      photoCapturedAt: staffInput.photoCapturedAt
      });
    } catch (e) { removeUploadedFile(photoPath); throw e; }
    const savedRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(Number(result.lastInsertRowid));
    notifyStaffAttendance(savedRow, 'in', { lat, lng, note: String(note || ''), photoPath });

    res.json({ success: true, message: '✅ Check-in berhasil dicatat!',
      ...attendanceEcho(savedRow, result.lastInsertRowid, 'checked_in') });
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
    const retryRow = staffAttendanceRetry(req.body || {}, 'collector', collectorId, 'out');
    if (retryRow) return res.json({ success: true, duplicate: true,
      message: 'Check-out hari ini sudah tercatat.', ...attendanceEcho(retryRow, retryRow.id, 'checked_out', true) });
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (!today) {
      return res.status(400).json({ success: false, message: 'Anda belum melakukan check-in hari ini!' });
    }
    if (today.status === 'checked_out') {
      return res.status(400).json({ success: false, message: 'Anda sudah check-out hari ini!' });
    }

    const { note } = req.body || {};
    const staffInput = staffAttendanceInput(req.body || {}, `attendance-collector-${collectorId}`, 'collector', collectorId);
    const { lat, lng, photoPath } = staffInput;

    try {
      attendanceSvc.checkOut(today.id, {
      lat, lng,
      note: String(note || 'Check-out Kolektor APK Native'),
      photo: photoPath,
      photoSha256: staffInput.photoSha256,
      photoCapturedAt: staffInput.photoCapturedAt
      });
    } catch (e) { removeUploadedFile(photoPath); throw e; }
    const savedRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
    notifyStaffAttendance(savedRow, 'out', { lat, lng, note: String(note || ''), photoPath });

    res.json({ success: true, message: '🏁 Check-out berhasil dicatat. Selamat beristirahat!',
      ...attendanceEcho(savedRow, today.id, 'checked_out') });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-out: ' + e.message });
  }
});

// ─── KASIR NATIVE: ABSENSI ──────────────────────────────────────────────────
router.get('/app/cashier/attendance/today', requireAdminApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    const cashiersList = db.prepare(`SELECT id, name, username FROM cashiers WHERE ${moneyStatus42.moneyBooleanSql('is_active')} ORDER BY name ASC`).all() || [];
    
    const isCashier = req.admin?.role === 'cashier';
    let cashierId = isCashier ? Number(req.admin.cashierId || req.admin.id)
      : (parseInt(req.query.cashier_id) || null);
    if (!isCashier && !cashierId) {
      // Admin memilih kasir untuk dilihat; nama tidak ditebak.
      return res.json({ success: true, data: {
        today: null, history: [], cashierId: null, cashierName: null,
        cashiers: cashiersList,
        companyName: require('../config/settingsManager').getSetting('company_header', 'GOBESNET')
      } });
    }
    const found = cashiersList.find(c => c.id === cashierId);
    if (!found) return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan/nonaktif.' });
    const cashierName = found.name;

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
        cashiers: isCashier ? [found] : cashiersList,
        companyName
      }
    });
  } catch (e) {
    logger.error('[Absensi] today kasir gagal: ' + (e && e.stack || e));
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/cashier/attendance/checkin', requireAdminApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    let { cashier_id, lat, lng, note, photo } = req.body || {};
    const attGate = moneyPolicy.attendanceActorAllowed({
      role: apiRole(req),
      actorCashierId: req.admin?.cashierId || req.admin?.id,
      targetCashierId: cashier_id
    });
    if (!attGate.ok) return res.status(403).json({ success: false, message: attGate.message });
    let cashierId = attGate.cashierId;
    let cashierName = null;

    const cRow = db.prepare('SELECT name, is_active FROM cashiers WHERE id = ?').get(cashierId);
    if (cRow && !moneyStatus42.isMoneyBooleanTrue(cRow.is_active)) return res.status(404).json({ success: false, message: 'Kasir nonaktif.' });
    if (cRow) {
      cashierName = cRow.name;
    }

    if (!cRow) {
      return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan.' });
    }
    const retryRow = staffAttendanceRetry(req.body || {}, 'cashier', cashierId, 'in');
    if (retryRow) return res.json({ success: true, duplicate: true,
      message: 'Check-in kasir hari ini sudah tercatat.', ...attendanceEcho(retryRow, retryRow.id, 'checked_in', true) });
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (today && today.status !== 'checked_out') {
      return res.status(400).json({ success: false, message: 'Kasir ' + cashierName + ' sudah check-in hari ini!' });
    }
    const staffInput = staffAttendanceInput(req.body || {}, `attendance-cashier-${cashierId}`, 'cashier', cashierId);
    lat = staffInput.lat; lng = staffInput.lng;
    const photoPath = staffInput.photoPath;

    let result;
    try {
      result = attendanceSvc.checkIn({
      employee_type: 'cashier',
      employee_id: cashierId,
      employee_name: cashierName,
      lat: String(lat), lng: String(lng),
      note: String(note || 'Check-in Kasir APK Native'),
      photo: photoPath,
      photoSha256: staffInput.photoSha256,
      photoCapturedAt: staffInput.photoCapturedAt
      });
    } catch (e) { removeUploadedFile(photoPath); throw e; }
    const savedRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(Number(result.lastInsertRowid));
    notifyStaffAttendance(savedRow, 'in', { lat, lng, note: String(note || ''), photoPath });

    res.json({ success: true, message: '✅ Check-in kasir (' + cashierName + ') berhasil dicatat!',
      ...attendanceEcho(savedRow, result.lastInsertRowid, 'checked_in') });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal check-in kasir: ' + e.message });
  }
});

router.post('/app/cashier/attendance/checkout', requireAdminApiAuth, (req, res) => {
  try {
    const attendanceSvc = require('../services/attendanceService');
    let { cashier_id, lat, lng, note, photo } = req.body || {};
    const attGate = moneyPolicy.attendanceActorAllowed({
      role: apiRole(req),
      actorCashierId: req.admin?.cashierId || req.admin?.id,
      targetCashierId: cashier_id
    });
    if (!attGate.ok) return res.status(403).json({ success: false, message: attGate.message });
    let cashierId = attGate.cashierId;
    const cRowOut = db.prepare('SELECT name, is_active FROM cashiers WHERE id = ?').get(cashierId);
    if (!cRowOut || !moneyStatus42.isMoneyBooleanTrue(cRowOut.is_active)) {
      return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan/nonaktif.' });
    }

    const retryRow = staffAttendanceRetry(req.body || {}, 'cashier', cashierId, 'out');
    if (retryRow) return res.json({ success: true, duplicate: true,
      message: 'Check-out kasir hari ini sudah tercatat.', ...attendanceEcho(retryRow, retryRow.id, 'checked_out', true) });
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (!today) {
      return res.status(400).json({ success: false, message: 'Kasir belum melakukan check-in hari ini!' });
    }
    if (today.status === 'checked_out') {
      return res.status(400).json({ success: false, message: 'Kasir sudah check-out hari ini!' });
    }

    const staffInput = staffAttendanceInput(req.body || {}, `attendance-cashier-${cashierId}`, 'cashier', cashierId);
    lat = staffInput.lat; lng = staffInput.lng;
    const photoPath = staffInput.photoPath;

    try {
      attendanceSvc.checkOut(today.id, {
      lat: String(lat), lng: String(lng),
      note: String(note || 'Check-out Kasir APK Native'),
      photo: photoPath,
      photoSha256: staffInput.photoSha256,
      photoCapturedAt: staffInput.photoCapturedAt
      });
    } catch (e) { removeUploadedFile(photoPath); throw e; }
    const savedRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
    notifyStaffAttendance(savedRow, 'out', { lat, lng, note: String(note || ''), photoPath });

    res.json({ success: true, message: '🏁 Check-out kasir berhasil dicatat. Selesai bertugas!',
      ...attendanceEcho(savedRow, today.id, 'checked_out') });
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
      WHERE (LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' OR LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir')) /* Audit46 #1 peta kolektor */
        AND ${collectorWhere}
      ORDER BY c.name ASC LIMIT 100
    `).all(curMonth, curYear, ...collectorParams) || [];
    const mapTotal = Number(db.prepare(`
      SELECT COUNT(*) AS c
      FROM customers c
      LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
      WHERE (LOWER(TRIM(COALESCE(i.status, ''))) = 'unpaid' OR LOWER(TRIM(COALESCE(c.status,''))) IN ('suspended','isolated','isolir','terisolir')) /* Audit46 #1 peta kolektor */
        AND ${collectorWhere}
    `).get(curMonth, curYear, ...collectorParams)?.c || 0);

    res.json({
      success: true,
      data: customers,
      meta: moneyPolicy.paginationMeta(mapTotal, customers.length)
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/app/admin/cash-report', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    // Audit32: bulan berjalan Asia/Jakarta, kas menurut tanggal
    // terima (paid_at), balance dari komponen kas riil utuh.
    const nowLocal = getNowLocal();
    const curMonth = Number(nowLocal.slice(5, 7));
    const curYear = Number(nowLocal.slice(0, 4));
    const ym = nowLocal.slice(0, 7);
    const { cashInComponents, monthRange } = require('../utils/cashInReport');
    // Audit36 #4: rentang tanggal penuh bulan berjalan,
    // bukan ym yang membuat laporan kas APK 500.
    const range36 = monthRange(curYear, curMonth);
    const comp = cashInComponents(db, range36.start, range36.end);
    const income = comp.total;
    const expense = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses
      WHERE strftime('%Y-%m', date) = ?`).get(ym)?.total || 0;
    // Audit36 integrasi: transaksi terakhir hanya bulan berjalan
    // yang sama dengan income/expense + tanggalnya ikut, agar
    // tidak tercampur bulan lain tanpa label.
    const recentTrx = db.prepare(`
      SELECT id, amount, 'expense' AS type, description, date, created_at FROM expenses
        WHERE strftime('%Y-%m', date) = ?
      UNION ALL
      SELECT id, amount, 'income' AS type, description, date, created_at FROM cash_in
        WHERE strftime('%Y-%m', date) = ?
      ORDER BY date DESC, created_at DESC, id DESC LIMIT 20`).all(ym, ym) || [];
    res.json({ success: true, data: {
      month: `${curMonth}/${curYear}`, income: Number(income),
      expense: Number(expense), balance: Number(income) - Number(expense),
      components: comp, partial: Boolean(comp.partial),
      partialLabel: comp.partialLabel || null,
      definition: 'Kas masuk riil menurut tanggal terima bulan ini (tagihan lunas paid_at + voucher + topup + kas manual, tanpa tambah saldo gratis) dikurangi pengeluaran bulan ini.',
      recentTransactions: recentTrx } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Sampel CPU terakhir untuk delta /proc/stat (lihat monitoring).
let v194LastCpuSample = null;
function readProcStatCpu() {
  try {
    const line = require('fs').readFileSync('/proc/stat', 'utf8')
      .split('\n').find(l => l.startsWith('cpu '));
    if (!line) return null;
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    if (parts.length < 5 || parts.some(n => !Number.isFinite(n))) {
      return null;
    }
    // user nice system idle iowait irq softirq steal ...
    const idle = parts[3] + (parts[4] || 0);
    const total = parts.reduce((a, b) => a + b, 0);
    return { total, idle };
  } catch (_) { return null; }
}

// ─── ADMIN NATIVE: MONITORING SISTEM ──────────────────────────────────────────
router.get('/app/admin/monitoring', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const os = require('os');
    const cpus = os.cpus();
    const _hm = require('../utils/hostMemory').getHostMemory();
    const totalMem = _hm.totalBytes || 0;
    const freeMem = _hm.availableBytes || 0;
    const usedMem = _hm.usedBytes || 0;
    const uptime = os.uptime();

    // CPU: delta sampel /proc/stat antar-panggilan = CPU sekarang
    // (jendela sejak sampel sebelumnya). Panggilan pertama sesudah
    // server menyala belum punya delta: rata-rata sejak menyala,
    // berlabel jujur, bukan diklaim "sekarang".
    const cpuSample = readProcStatCpu();
    let cpuPercent = null;
    let cpuIsCurrent = false;
    let cpuSampleWindowMs = null;
    if (cpuSample && v194LastCpuSample &&
        cpuSample.total > v194LastCpuSample.total &&
        Date.now() - v194LastCpuSample.at >= 250) {
      const dTotal = cpuSample.total - v194LastCpuSample.total;
      const dIdle = cpuSample.idle - v194LastCpuSample.idle;
      cpuPercent = Math.max(0, Math.min(100,
        Math.round((1 - dIdle / dTotal) * 100)));
      cpuIsCurrent = true;
      cpuSampleWindowMs = Date.now() - v194LastCpuSample.at;
    } else if (cpuSample && cpuSample.total > 0) {
      cpuPercent = Math.max(0, Math.min(100,
        Math.round((1 - cpuSample.idle / cpuSample.total) * 100)));
    } else if (cpus.length > 0) {
      const total = cpus.reduce((acc, cpu) => {
        const t2 = Object.values(cpu.times).reduce((a, b) => a + b, 0);
        return { total: acc.total + t2, idle: acc.idle + cpu.times.idle };
      }, { total: 0, idle: 0 });
      if (total.total > 0) {
        cpuPercent = Math.round((1 - total.idle / total.total) * 100);
      }
    }
    if (cpuSample) {
      v194LastCpuSample = { ...cpuSample, at: Date.now() };
    }
    const cpuLabel = cpuPercent === null
      ? 'CPU belum terbaca dari server'
      : cpuIsCurrent
        ? 'CPU sekarang (delta sampel server ' +
          Math.round(cpuSampleWindowMs / 100) / 10 + ' detik terakhir)'
        : 'CPU rata-rata sejak server menyala (sampel pertama; muat ulang untuk CPU sekarang)';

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
      const routers = db.prepare(`SELECT id, name, host FROM routers WHERE ${moneyStatus42.moneyBooleanSql('is_active')} LIMIT 1`).all();
      mikrotikStatus = routers.length > 0 ? 'configured' : 'not_configured';
    } catch (_) { mikrotikStatus = 'error'; }
    try {
      const { whatsappStatus: waStatus } = await import('../services/whatsappBot.mjs');
      whatsappStatus = waStatus?.connection === 'open' ? 'connected' : 'disconnected';
    } catch (_) { whatsappStatus = 'not_available'; }

    res.json({
      success: true,
      data: {
        cpu: { percent: cpuPercent, cores: cpus.length,
          model: cpus[0]?.model || 'Unknown',
          isCurrent: cpuIsCurrent, sampleWindowMs: cpuSampleWindowMs,
          label: cpuLabel },
        memory: { total: totalMem, used: usedMem, free: freeMem, available: freeMem,
          percent: totalMem > 0 ? Math.round(usedMem / totalMem * 100) : 0,
          label: require('../utils/hostMemory').HOST_MEMORY_LABEL },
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
    // Bulan berjalan menurut dinding server (Asia/Jakarta),
    // bukan tanggal OS yang bisa UTC di batas bulan.
    const nowLocal36 = getNowLocal();
    const monthRaw = req.query.month === undefined
      ? Number(nowLocal36.slice(5, 7)) : Number(req.query.month);
    const yearRaw = req.query.year === undefined
      ? Number(nowLocal36.slice(0, 4)) : Number(req.query.year);
    if (!Number.isSafeInteger(monthRaw) || monthRaw < 1 || monthRaw > 12 ||
        !Number.isSafeInteger(yearRaw) || yearRaw < 2000 || yearRaw > 2100) {
      return res.status(400).json({ success: false,
        message: 'Periode laporan tidak valid.' });
    }
    const month = monthRaw; const year = yearRaw;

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
    const nowYear36 = Number(nowLocal36.slice(0, 4));
    const nowMonth36 = Number(nowLocal36.slice(5, 7));
    const isCurrentMonth = year === nowYear36 && month === nowMonth36;
    const isPastMonth = year < nowYear36 ||
      (year === nowYear36 && month < nowMonth36);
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
    const prevFinance = getMonthlyFinance(db, prevMonth, prevYear);
    const prevReconciledVoucher = voucherReportFinance.reconcileVoucherReportMonth({
      recorded: voucherReportFinance.recordedVoucherMonth(db, prevYear, prevMonth),
      currentOmzet: null, isCurrentMonth: false, isPastMonth: true });
    applyVoucherOmzetToMonthlyFinance(prevFinance, prevReconciledVoucher);
    const prevIncome = prevFinance.income;

    const totalExpense = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses 
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(String(month).padStart(2, '0'), String(year))?.total || 0;

    const paidCount = db.prepare(`
      SELECT COUNT(*) as c FROM invoices 
      WHERE (LOWER(TRIM(COALESCE(status,''))) = 'paid' OR LOWER(TRIM(COALESCE(status,''))) = 'lunas') AND period_month = ? AND period_year = ?
    `).get(month, year)?.c || 0;

    const unpaidCount = db.prepare(`
      SELECT COUNT(*) as c FROM invoices 
      WHERE LOWER(TRIM(COALESCE(status,''))) = 'unpaid' AND period_month = ? AND period_year = ?
    `).get(month, year)?.c || 0;

    const recentPayments = db.prepare(`
      SELECT i.id, i.amount, i.status, i.period_month, i.period_year,
             i.paid_at, c.name as customer_name, p.name as package_name
      FROM invoices i JOIN customers c ON c.id = i.customer_id LEFT JOIN packages p ON p.id = c.package_id
      WHERE (LOWER(TRIM(COALESCE(i.status,''))) = 'paid' OR LOWER(TRIM(COALESCE(i.status,''))) = 'lunas') AND i.period_month = ? AND i.period_year = ?
      ORDER BY i.paid_at DESC, i.id DESC LIMIT 30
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
              prevPartial: prevYear < nowYear36 ||
                (prevYear === nowYear36 && prevMonth < nowMonth36),
              prevPartialLabel: (prevYear < nowYear36 ||
                (prevYear === nowYear36 && prevMonth < nowMonth36))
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
    const pgExp = v194Page(req, 100, 200);
    const rows = db.prepare(`SELECT * FROM expenses ORDER BY date DESC, id DESC LIMIT ? OFFSET ?`).all(pgExp.pageSize, pgExp.offset) || [];
    const totalMonth = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM expenses
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(getNowLocal().slice(5, 7), getNowLocal().slice(0, 4))?.total || 0;
    gudangV194.ensureGudangV194Schema(db);
    const categories = db.prepare(`SELECT name FROM expense_categories ORDER BY name`).all().map(r => r.name) || [];
    const totalRows = Number(db.prepare('SELECT COUNT(*) AS c FROM expenses').get()?.c || 0);
    res.json({ success: true, data: { expenses: rows, totalMonth: Number(totalMonth), categories,
      meta: v194Meta(totalRows, rows.length, pgExp) } });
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
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pencatatan pengeluaran');
    const idemScope = claimFinanceIdem(req, res, 'expense', v.value);
    if (idemScope === null) return;
    let idemEffectDone = false;
    try {
      if (idemScope) moneyIdemStore.beginEffect(idemScope);
      let ins;
      db.transaction(() => {
        ins = db.prepare(`INSERT INTO expenses (date, category, amount, description, vendor, payment_method, recorded_by_role, recorded_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(v.value.date, v.value.category, v.value.amount, v.value.description, v.value.vendor, v.value.payment_method,
            req.admin?.role || 'admin', req.admin?.name || req.admin?.username || 'Admin');
        financeApiAudit(req, 'EXPENSE_CREATE', ins.lastInsertRowid, null, v.value);
      })();
      idemEffectDone = true;
      const payload = { success: true, message: 'Pengeluaran berhasil dicatat', id: Number(ins.lastInsertRowid) };
      if (idemScope) moneyIdemStore.complete(idemScope, payload);
      res.json(payload);
    } catch (e) {
      if (idemScope && !idemEffectDone) moneyIdemStore.releaseProvenNoEffect(idemScope, 'INSERT kas satu statement gagal, baris tidak masuk');
      throw e;
    }
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: PEMASUKAN KAS ─────────────────────────────────────────────
router.get('/app/admin/cash-in', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const pgCash = v194Page(req, 100, 200);
    const rows = db.prepare(`SELECT * FROM cash_in ORDER BY date DESC, id DESC LIMIT ? OFFSET ?`).all(pgCash.pageSize, pgCash.offset) || [];
    const totalMonth = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total FROM cash_in
      WHERE strftime('%m', date) = ? AND strftime('%Y', date) = ?
    `).get(getNowLocal().slice(5, 7), getNowLocal().slice(0, 4))?.total || 0;
    const totalRows = Number(db.prepare('SELECT COUNT(*) AS c FROM cash_in').get()?.c || 0);
    res.json({ success: true, data: { cashIn: rows, totalMonth: Number(totalMonth),
      meta: v194Meta(totalRows, rows.length, pgCash) } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// CRUD admin APK sinkron web: edit/hapus pengeluaran & pemasukan,
// edit/hapus teknisi/kasir/kolektor/seller/area/paket.
function financeApiReason(req) {
  return String(req.body?.reason || req.body?.edit_reason || req.body?.delete_reason || '').trim();
}
function financeApiGuard(req, old, v) {
  const reason = financeApiReason(req);
  const material = !v || Number(old.amount) !== Number(v.amount) ||
    String(old.date) !== String(v.date) || String(old.category) !== String(v.category);
  const oldPeriod = String(old.date || '').slice(0, 7) < getNowLocal().slice(0, 7);
  if ((material || oldPeriod) && reason.length < 3)
    return 'Alasan wajib diisi untuk mengubah/menghapus kas (terutama periode lama).';
  return '';
}
function financeApiAudit(req, action, id, old, v) {
  const ok = auditTrail.logAuditTrail({ action, entity_type: 'finance', entity_id: String(id),
    actor_type: 'admin', actor_id: String(req.admin?.id || req.admin?.username || ''),
    actor_name: req.admin?.name || req.admin?.username || 'Admin',
    details: { reason: financeApiReason(req),
      before: old ? { date: old.date, category: old.category, amount: old.amount } : null,
      after: v ? { date: v.date, category: v.category, amount: v.amount,
        description: v.description || '', paymentMethod: v.payment_method || '',
        vendor: v.vendor || '', receiptNumber: v.receipt_number || '' } : null },
    ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' });
  if (ok === false) throw new Error('Audit pencatatan kas gagal; catatan dibatalkan.');
  return true;
}
router.post('/app/admin/expenses/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM expenses WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).json({ success: false, message: 'Pengeluaran tidak ditemukan' });
    const categories = db.prepare('SELECT name FROM expense_categories').all().map(r => r.name);
    const v = validateFinanceEntry(req.body, { today: getNowLocal().substring(0, 10), categories, label: 'pengeluaran' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error });
    const guard = financeApiGuard(req, old, v.value);
    if (guard) return res.status(400).json({ success: false, message: guard });
    require('../services/moneyAudit34Service').updateCashRowWithAudit(db, {
      table: 'expenses', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 R19 wajib dari client
      fields: v.value, actor: { type: 'admin', name: req.admin?.name || req.admin?.username || 'Admin' },
      reason: financeApiReason(req) || 'edit pengeluaran API' });
    res.json({ success: true, message: 'Pengeluaran diperbarui' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/expenses/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM expenses WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).json({ success: false, message: 'Pengeluaran tidak ditemukan' });
    const guard = financeApiGuard(req, old, null);
    if (guard) return res.status(400).json({ success: false, message: guard });
    require('../services/moneyAudit34Service').deleteCashRowWithAudit(db, {
      table: 'expenses', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 R19 wajib dari client
      actor: { type: 'admin', name: req.admin?.name || req.admin?.username || 'Admin' },
      reason: financeApiReason(req) });
    res.json({ success: true, message: 'Pengeluaran dihapus' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
const CASHIN_CATS = ['Modal Usaha', 'Penjualan Aset', 'Jasa Lainnya', 'Lain-lain'];
router.post('/app/admin/cash-in/create', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const v = validateFinanceEntry({ ...req.body, date: req.body?.date || getNowLocal().substring(0, 10) },
      { today: getNowLocal().substring(0, 10), categories: CASHIN_CATS, label: 'kas masuk' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error });
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pencatatan kas masuk');
    const idemScope = claimFinanceIdem(req, res, 'cash-in', v.value);
    if (idemScope === null) return;
    let idemEffectDone = false;
    try {
      if (idemScope) moneyIdemStore.beginEffect(idemScope);
      let ins;
      db.transaction(() => {
        ins = db.prepare('INSERT INTO cash_in (date, category, amount, description, payment_method, receipt_number, recorded_by_name) VALUES (?,?,?,?,?,?,?)')
          .run(v.value.date, v.value.category, v.value.amount, v.value.description, v.value.payment_method, v.value.receipt_number,
            req.admin?.name || req.admin?.username || 'Admin');
        financeApiAudit(req, 'CASH_IN_CREATE', ins.lastInsertRowid, null, v.value);
      })();
      idemEffectDone = true;
      const payload = { success: true, message: 'Pemasukan kas dicatat', id: Number(ins.lastInsertRowid) };
      if (idemScope) moneyIdemStore.complete(idemScope, payload);
      res.json(payload);
    } catch (e) {
      if (idemScope && !idemEffectDone) moneyIdemStore.releaseProvenNoEffect(idemScope, 'INSERT kas satu statement gagal, baris tidak masuk');
      throw e;
    }
  } catch (e) { res.status(e.statusCode || 500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/cash-in/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM cash_in WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).json({ success: false, message: 'Pemasukan tidak ditemukan' });
    const v = validateFinanceEntry(req.body, { today: getNowLocal().substring(0, 10), categories: CASHIN_CATS, label: 'kas masuk' });
    if (!v.ok) return res.status(400).json({ success: false, message: v.error });
    const guard = financeApiGuard(req, old, v.value);
    if (guard) return res.status(400).json({ success: false, message: guard });
    require('../services/moneyAudit34Service').updateCashRowWithAudit(db, {
      table: 'cash_in', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 R19 wajib dari client
      fields: v.value, actor: { type: 'admin', name: req.admin?.name || req.admin?.username || 'Admin' },
      reason: financeApiReason(req) || 'edit kas masuk API' });
    res.json({ success: true, message: 'Pemasukan diperbarui' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/app/admin/cash-in/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM cash_in WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).json({ success: false, message: 'Pemasukan tidak ditemukan' });
    const guard = financeApiGuard(req, old, null);
    if (guard) return res.status(400).json({ success: false, message: guard });
    require('../services/moneyAudit34Service').deleteCashRowWithAudit(db, {
      table: 'cash_in', id: req.params.id, // Audit46 #7 pusat ketat
      expectedVersion: req.body.row_version, // Audit46 #7 pusat ketat // Audit35 R19 wajib dari client
      actor: { type: 'admin', name: req.admin?.name || req.admin?.username || 'Admin' },
      reason: financeApiReason(req) });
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
      if (!Number.isSafeInteger(price) || price <= 0 || price > 100000000)
        return { error: 'Harga paket wajib Rp1..100.000.000. Tulis angka penuh, contoh 150000.' };
      values.price = price;
    }
    if (body?.description !== undefined) values.description = str('description').slice(0, 300);
    // v194 jenis paket: prepaid/postpaid saja (sama web).
    if (body?.billing_type !== undefined && cols.includes('billing_type')) {
      const bt = moneyStatus42.normalizeBillingType(body.billing_type);
      if (!bt) return { error: 'Jenis paket wajib prepaid (prabayar) atau postpaid (pascabayar). Paket tidak diubah.' };
      values.billing_type = bt;
    }
    if (body?.duration_days !== undefined && cols.includes('duration_days')) {
      const dd = Number(body.duration_days);
      if (!Number.isInteger(dd) || dd < 1 || dd > 366)
        return { error: 'Durasi paket harus angka bulat 1-366 hari.' };
      values.duration_days = dd;
    }
    // Profil malam/FUP = profil paket yang benar-benar ada di
    // server (kolom profile_mikrotik tidak ada; tidak dikarang).
    for (const profKey of ['night_profile_name', 'fup_profile_name']) {
      if (body?.[profKey] !== undefined && cols.includes(profKey)) {
        values[profKey] = str(profKey).slice(0, 100) || null;
      }
    }
    // Kecepatan dari APK dalam Mbps desimal; kolom server kbps.
    for (const [field, col] of [['speed_down_mbps', 'speed_down'], ['speed_up_mbps', 'speed_up']]) {
      if (body?.[field] === undefined || !cols.includes(col)) continue;
      const rawSpeed43 = body[field];
      const mbps = (typeof rawSpeed43 === 'number' && Number.isFinite(rawSpeed43))
        ? rawSpeed43
        : (typeof rawSpeed43 === 'string' &&
            /^\d+(?:[.,]\d+)?$/.test(rawSpeed43.trim())
          ? Number(rawSpeed43.trim().replace(',', '.')) : NaN);
      if (!Number.isFinite(mbps) || mbps < 0 || mbps > 10000)
        return { error: 'Kecepatan tidak terbaca. Tulis Mbps, contoh 10 atau 10,5.' };
      values[col] = Math.round(mbps * 1000);
    }
  }
  if (body?.is_active !== undefined && cols.includes('is_active')) {
    // Status hilang (field tidak dikirim) = tidak diubah. Nilai
    // null/rusak TIDAK ditebak nonaktif: ditolak jujur agar edit
    // karyawan tidak diam-diam menonaktifkan akun.
    const parsedActive42 = moneyStatus42.parseMoneyBoolean(body.is_active);
    if (parsedActive42 === null)
      return { error: 'Status aktif tidak terbaca. Muat ulang data lalu coba lagi; status lama tidak diubah.' };
    values.is_active = parsedActive42 ? 1 : 0;
  }
  if (kind === 'agents') {
    // Nomor WA seller APK sama aturan web (audit25): format utuh
    // + unik di antara seller aktif. Divalidasi bila nomor dikirim
    // atau seller diaktifkan; edit field lain tidak ditolak
    // gara-gara nomor lama yang tidak disentuh.
    const existing = !isCreate && selfId
      ? db.prepare('SELECT phone, is_active FROM agents WHERE id = ?').get(selfId)
      : null;
    const existingActive42 = existing
      ? moneyStatus42.moneyBooleanInt(existing.is_active, 0) === 1
      : false;
    const nextActive = values.is_active !== undefined
      ? values.is_active === 1
      : (isCreate ? true : existingActive42);
    const activating = nextActive && !isCreate && !existingActive42;
    if (values.phone !== undefined || activating) {
      try {
        const checked = agentSvc.validateAgentPhone(
          values.phone !== undefined ? values.phone : (existing?.phone || ''),
          { selfId: selfId || 0, isActive: nextActive });
        if (values.phone !== undefined) values.phone = checked;
      } catch (e) {
        return { error: e.message };
      }
    }
  }
  for (const k of Object.keys(values)) if (!cols.includes(k)) delete values[k];
  return { values };
}
// Tambah area/paket/teknisi/kasir/seller/kolektor dari APK.
// Khusus admin utama (requireAdminOnlyApiAuth), sama edit/hapus.
router.post('/app/admin/entity/:kind/create', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  // Idempotency per dialog APK: retry/timeout kunci sama tidak
  // membuat karyawan/area/paket dobel; hasil lama dikembalikan.
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey
    ? 'api-admin-entity-create:' + req.params.kind + ':' + (req.admin?.id || '') + ':' + idemKey : '';
  try {
    const e = ADMIN_ENTITIES[req.params.kind];
    if (!e) return res.status(404).json({ success: false, message: 'Jenis data tidak dikenal' });
    const v = adminEntityValues(req.params.kind, e, req.body, true, 0);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    if (req.params.kind === 'packages') {
      const dec35 = require('../services/moneyAudit35Service').packagePriceDecision({
        isCreate: true, newPrice: v.values.price,
        confirm: req.body?.confirm_money_settings });
      if (!dec35.ok) return res.status(dec35.status).json({ success: false, message: dec35.message });
      require('../services/moneyAudit34Service').assertNotMaintenance(db, 'harga paket baru');
    }
    if (idemScope) {
      const fpValues = { ...v.values };
      if (fpValues.password) {
        fpValues.password = crypto.createHash('sha256')
          .update(String(fpValues.password)).digest('hex').slice(0, 16);
      }
      const claim = moneyIdemStore.claim(idemScope, JSON.stringify(fpValues));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Data ini sedang disimpan. Tunggu, jangan simpan lagi.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form berubah. Muat ulang lalu coba lagi.' });
      moneyIdemStore.beginEffect(idemScope);
    }
    const keys = Object.keys(v.values);
    let r;
    try {
      r = db.prepare(`INSERT INTO ${e.table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
        .run(...keys.map(k => v.values[k]));
    } catch (insErr) {
      // INSERT satu pernyataan gagal = pasti tidak ada baris baru
      // (UNIQUE/validasi DB). Kunci WAJIB dilepas paksa, kalau tidak
      // dialog yang sama macet pending/conflict selamanya.
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'INSERT entitas satu statement gagal, baris tidak masuk');
      throw insErr;
    }
    if (req.params.kind === 'packages') {
      try { auditTrail.logAuditTrail({ action: 'PACKAGE_PRICE_CREATED', entity_type: 'package',
        entity_id: String(r.lastInsertRowid), actor_type: 'admin',
        actor_id: String(req.admin?.id || req.admin?.username || ''),
        actor_name: req.admin?.name || req.admin?.username || 'Admin',
        details: { packageName: v.values.name, oldPrice: null, newPrice: v.values.price },
        ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' }); } catch (_) {}
    }
    const payload = { success: true, message: `${e.label} berhasil ditambah`, data: { id: Number(r.lastInsertRowid) } };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (err) {
    // Kegagalan pasti sebelum/saat INSERT sudah force-release di
    // atas; sisa error sesudah insert tidak melepas kunci.
    if (idemScope && definiteNoEffectError(err)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + err.message);
    }
    const msg = /UNIQUE/i.test(err.message || '') ? 'Data sudah ada (nama/username dobel)' : err.message;
    res.status(400).json({ success: false, message: msg });
  }
});
router.post('/app/admin/entity/:kind/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const e = ADMIN_ENTITIES[req.params.kind];
    if (!e) return res.status(404).json({ success: false, message: 'Jenis data tidak dikenal' });
    const entityId42 = customerSvc.strictPositiveId(req.params.id);
    if (entityId42 === null)
      return res.status(400).json({ success: false, message: 'ID data wajib angka bulat positif' });
    const v = adminEntityValues(req.params.kind, e, req.body, false, entityId42);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const keys = Object.keys(v.values);
    if (!keys.length) return res.status(400).json({ success: false, message: 'Tidak ada field yang diubah' });
    let pkgDec35 = null;
    if (req.params.kind === 'packages' && v.values.price !== undefined) {
      const oldPkg = db.prepare('SELECT id, name, price FROM packages WHERE id=?').get(entityId42);
      if (!oldPkg) return res.status(404).json({ success: false, message: 'Paket tidak ditemukan' });
      pkgDec35 = require('../services/moneyAudit35Service').packagePriceDecision({
        isCreate: false, oldPrice: oldPkg.price, newPrice: v.values.price,
        confirm: req.body?.confirm_money_settings,
        expectedPrice: req.body?.expected_price });
      if (!pkgDec35.ok) return res.status(pkgDec35.status).json({ success: false, message: pkgDec35.message });
      // Audit35 integrasi: edit non-harga (confirm=0) tidak
      // diblokir; maintenance hanya bila harga benar berubah.
      if (pkgDec35.priceChanged)
        require('../services/moneyAudit34Service').assertNotMaintenance(db, 'perubahan harga paket');
    }
    // v194: ubah jenis/durasi paket = field uang sama web
    // (guardMoneyChange42): wajib konfirmasi + maintenance + audit.
    let pkgKindChange = null;
    if (req.params.kind === 'packages' &&
        (v.values.billing_type !== undefined ||
         v.values.duration_days !== undefined)) {
      const oldKind = db.prepare(
        'SELECT id, name, billing_type, duration_days FROM packages WHERE id=?')
        .get(entityId42);
      if (!oldKind) return res.status(404).json({ success: false, message: 'Paket tidak ditemukan' });
      const changes = {};
      if (v.values.billing_type !== undefined &&
          moneyStatus42.normalizeBillingType(oldKind.billing_type) !==
            v.values.billing_type) {
        changes.billing_type = { from: oldKind.billing_type,
          to: v.values.billing_type };
      }
      if (v.values.duration_days !== undefined &&
          Number(oldKind.duration_days) !== v.values.duration_days) {
        changes.duration_days = { from: oldKind.duration_days,
          to: v.values.duration_days };
      }
      if (Object.keys(changes).length) {
        require('../services/moneyAudit34Service')
          .assertNotMaintenance(db, 'field uang paket');
        if (!['1', 'true', 'on', 'yes'].includes(
            String(req.body?.confirm_money_settings || '')
              .trim().toLowerCase())) {
          return res.status(409).json({ success: false,
            confirmRequired: true,
            message: 'Perubahan jenis/durasi paket (' +
              Object.keys(changes).join(', ') +
              ') wajib konfirmasi. Data lama tidak diubah.' });
        }
        pkgKindChange = { name: oldKind.name || '', changes };
      }
    }
    // Audit41: nonaktif/aktifkan ORANG (seller/kasir/kolektor/
    // teknisi) lewat edit entity wajib konfirmasi+maintenance,
    // diaudit lama/baru. Edit field lain tidak terhalang.
    let activeChange41 = null;
    if ((e.people || req.params.kind === 'packages') &&
        v.values.is_active !== undefined) {
      const existing41 = db.prepare(`SELECT id, name, is_active FROM ${e.table} WHERE id=?`)
        .get(entityId42);
      if (!existing41) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
      // Audit41 integrasi: ejaan legacy 'true' = aktif juga,
      // sama nilai yang diterima adminEntityValues; tanpa ini
      // akun 'true' bisa dinonaktifkan diam-diam tanpa
      // konfirmasi/audit (dianggap sudah nonaktif).
      const oldActive41 = moneyStatus42.moneyBooleanInt(existing41.is_active, 0);
      if (oldActive41 !== v.values.is_active) {
        // Audit42 #4: paket yang masih dipakai pelanggan tidak
        // boleh dinonaktifkan lewat entity APK.
        if (req.params.kind === 'packages' && v.values.is_active === 0) {
          const used42 = db.prepare(
            'SELECT COUNT(*) AS c FROM customers WHERE package_id=?')
            .get(entityId42);
          if (Number(used42?.c || 0) > 0) {
            return res.status(409).json({ success: false,
              message: `Paket masih dipakai ${Number(used42.c)} pelanggan. Pindahkan pelanggan dulu sebelum menonaktifkan paket. Status paket tidak diubah.` });
          }
        }
        require('../services/moneyAudit34Service')
          .assertNotMaintenance(db, 'nonaktif/aktifkan ' + e.label.toLowerCase());
        if (!['1', 'true', 'on', 'yes'].includes(
            String(req.body?.confirm_money_settings || '').trim().toLowerCase())) {
          return res.status(409).json({ success: false, confirmRequired: true,
            message: 'Nonaktif/aktifkan ' + e.label.toLowerCase() +
              ' wajib konfirmasi confirm_money_settings=1. Status lama tidak diubah.' });
        }
        activeChange41 = { name: existing41.name || '', from: oldActive41,
          to: v.values.is_active };
      }
    }
    let r;
    const applyEntityUpdate42 = () => {
      const r = db.prepare(`UPDATE ${e.table} SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`)
        .run(...keys.map(k => v.values[k]), entityId42);
      if (!r.changes) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
      if (activeChange41) {
        const auditOk42a = auditTrail.logAuditTrail({
          action: req.params.kind === 'packages'
            ? (activeChange41.to ? 'PACKAGE_ACTIVATE' : 'PACKAGE_DEACTIVATE')
            : (activeChange41.to ? 'ENTITY_ACTIVATE' : 'ENTITY_DEACTIVATE'),
          entity_type: req.params.kind, entity_id: String(entityId42),
          actor_type: 'admin',
          actor_id: String(req.admin?.id || req.admin?.username || ''),
          actor_name: req.admin?.name || req.admin?.username || 'Admin',
          details: { label: e.label, name: activeChange41.name,
            oldIsActive: activeChange41.from, newIsActive: activeChange41.to },
          ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' });
        if (auditOk42a === false) throw new Error('Audit perubahan status gagal dicatat; perubahan dibatalkan.');
      }
      if (pkgKindChange) {
        const auditOkKind = auditTrail.logAuditTrail({
          action: 'PACKAGE_KIND_CHANGED', entity_type: 'package',
          entity_id: String(entityId42), actor_type: 'admin',
          actor_id: String(req.admin?.id || req.admin?.username || ''),
          actor_name: req.admin?.name || req.admin?.username || 'Admin',
          details: pkgKindChange,
          ip_address: req.ip || '',
          user_agent: req.headers['user-agent'] || '' });
        if (auditOkKind === false) throw new Error('Audit perubahan jenis paket gagal dicatat; perubahan dibatalkan.');
      }
      if (pkgDec35 && pkgDec35.priceChanged) {
        const auditOk42a = auditTrail.logAuditTrail({ action: 'PACKAGE_PRICE_CHANGED', entity_type: 'package',
          entity_id: String(entityId42), actor_type: 'admin',
          actor_id: String(req.admin?.id || req.admin?.username || ''),
          actor_name: req.admin?.name || req.admin?.username || 'Admin',
          details: { oldPrice: pkgDec35.oldPrice, newPrice: pkgDec35.newPrice },
          ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' });
        if (auditOk42a === false) throw new Error('Audit perubahan harga gagal dicatat; perubahan dibatalkan.');
      }
    };
    if (typeof db.transaction === 'function') db.transaction(applyEntityUpdate42)();
    else applyEntityUpdate42();
    res.json({ success: true, message: 'Data diperbarui' });
  } catch (err) {
    const msg = /UNIQUE/i.test(err.message || '') ? 'Data sudah ada (nama/username dobel)' : err.message;
    res.status(err.maintenance ? 503 : 400).json({ success: false, maintenance: Boolean(err.maintenance), message: msg });
  }
});
router.post('/app/admin/entity/:kind/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const e = ADMIN_ENTITIES[req.params.kind];
    if (!e) return res.status(404).json({ success: false, message: 'Jenis data tidak dikenal' });
    // Audit41: hapus/nonaktif entity (orang = nonaktif, riwayat
    // aman) wajib ID ketat + konfirmasi + maintenance + audit.
    const entityId41 = customerSvc.strictPositiveId(req.params.id);
    if (entityId41 === null)
      return res.status(400).json({ success: false, message: 'ID data wajib angka bulat positif' });
    const existing41 = db.prepare(`SELECT * FROM ${e.table} WHERE id=?`).get(entityId41);
    if (!existing41) return res.status(404).json({ success: false, message: 'Data tidak ditemukan' });
    if (!['1', 'true', 'on', 'yes'].includes(
        String(req.body?.confirm_money_settings || req.query?.confirm_money_settings || '')
          .trim().toLowerCase())) {
      return res.status(409).json({ success: false, confirmRequired: true,
        message: 'Hapus/nonaktifkan ' + e.label.toLowerCase() +
          ' wajib konfirmasi confirm_money_settings=1. Data lama tidak diubah.' });
    }
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'hapus/nonaktifkan ' + e.label.toLowerCase());
    if (req.params.kind === 'packages') {
      const used = db.prepare('SELECT COUNT(*) AS c FROM customers WHERE package_id=?').get(entityId41);
      if (Number(used?.c || 0) > 0)
        return res.status(409).json({ success: false, message: 'Paket masih dipakai pelanggan; nonaktifkan, jangan dihapus.' });
    }
    if (e.soft && moneyStatus42.moneyBooleanInt(existing41.is_active, 0) === 0) {
      return res.json({ success: true, alreadyInactive: true,
        message: e.label + ' sudah nonaktif; tidak diubah lagi.' });
    }
    const r = e.soft
      ? db.prepare(`UPDATE ${e.table} SET is_active=0 WHERE id=?`).run(entityId41)
      : db.prepare(`DELETE FROM ${e.table} WHERE id=?`).run(entityId41);
    if (!r.changes) return res.status(409).json({ success: false, message: 'Data berubah saat dihapus; muat ulang.' });
    try { auditTrail.logAuditTrail({
      action: e.soft ? 'ENTITY_DEACTIVATE' : 'ENTITY_DELETE',
      entity_type: req.params.kind, entity_id: String(entityId41),
      actor_type: 'admin',
      actor_id: String(req.admin?.id || req.admin?.username || ''),
      actor_name: req.admin?.name || req.admin?.username || 'Admin',
      details: { label: e.label, name: existing41.name || '',
        username: existing41.username || null, soft: Boolean(e.soft) },
      ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' }); } catch (_) {}
    res.json({ success: true, message: e.soft ? 'Data dinonaktifkan' : 'Data dihapus' });
  } catch (err) {
    res.status(err.maintenance ? 503 : 500).json({ success: false,
      maintenance: Boolean(err.maintenance), message: err.message });
  }
});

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
             b.prefix, b.code_length, b.charset, b.mode, b.status, b.created_by, b.settlement_status,
             b.created_by_agent_id, a.name AS seller_agent_name, a.username AS seller_username,
             (SELECT MAX(v.last_seen_at) FROM vouchers v WHERE v.batch_id = b.id) AS last_sync_at,
             (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
                AND (v.used_at IS NOT NULL OR v.status = 'used')) as sold_count,
             (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
                AND b.router_id IS NOT NULL AND v.used_at IS NULL
                AND COALESCE(v.status, '') IN ('created','ready','seen','unused')) as ready_count,
             (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
                AND COALESCE(v.status, '') IN ('missing','failed','pending')) as unverified_count,
             (SELECT v.comment FROM vouchers v WHERE v.batch_id = b.id
                AND COALESCE(v.comment, '') <> '' ORDER BY v.id ASC LIMIT 1) AS comment,
             b.created_at, b.updated_at
      FROM voucher_batches b
      LEFT JOIN routers r ON r.id = b.router_id
      LEFT JOIN agents a ON a.id = b.created_by_agent_id
      ORDER BY b.id DESC LIMIT 50
    `).all() || [];
    const batches = batchRows.map(b => {
      // Piutang baru sesudah setor lunas: voucher yang jadi
      // belakangan (buat ulang/sembuh) membuka lagi batch jadi
      // belum setor; missing tetap tidak ditagih.
      let reopenedReceivable = null;
      try {
        reopenedReceivable = reopenSettledBatchReceivable(db, b.id);
        if (reopenedReceivable && reopenedReceivable.reopened) {
          b.settlement_status = 'physical_unsettled';
        } else reopenedReceivable = null;
      } catch (_) { reopenedReceivable = null; }
      return {
      ...b,
      routerId: b.router_id, routerName: b.router_name || null,
      // Kasir lihat stok saja: comment seller/pembuat tidak dibocorkan.
      comment: isCashierApi(req) ? null : (b.comment || null),
      created_by: isCashierApi(req) ? null : b.created_by,
      // Seller pemilik batch (Imam 2026-12-28): agent id/comment
      // vc-, bukan nama admin pembuat. null = Stok admin.
      seller: isCashierApi(req) ? null : batchSellerName(b),
      sellerName: isCashierApi(req) ? null : batchSellerName(b),
      seller_name: isCashierApi(req) ? null : batchSellerName(b),
      seller_agent_name: isCashierApi(req) ? null : (b.seller_agent_name || null),
      seller_username: isCashierApi(req) ? null : (b.seller_username || null),
      codeLength: b.code_length,
      used_count: b.sold_count,
      remaining_count: Math.max(0,
        Number(b.total_count || 0) - Number(b.sold_count || 0)),
      receivable_due: isCashierApi(req) ? 0
        : (reopenedReceivable ? reopenedReceivable.amountDue
          : require('../services/moneyAudit35Service').batchReceivableDue(db, b)),
      unsold_count: b.ready_count
      };
    });
    const recordedRow = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM vouchers) AS total_vouchers,
        (SELECT COUNT(*) FROM voucher_batches) AS total_batches,
        COALESCE(SUM(CASE WHEN v.used_at IS NOT NULL OR v.status = 'used'
          THEN 1 ELSE 0 END), 0) AS sold,
        COALESCE(SUM(CASE WHEN b.router_id IS NOT NULL
          AND v.used_at IS NULL
          AND COALESCE(v.status, '') IN ('created','ready','seen','unused')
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
    if (isCashierApi(req)) {
      mikrotikStock.byComment = (mikrotikStock.byComment || [])
        .map(g => ({ ...g, sellerName: null, comment: '' }));
      mikrotikStock.routers = (mikrotikStock.routers || []).map(r => ({
        ...r, byComment: (r.byComment || [])
          .map(g => ({ ...g, sellerName: null, comment: '' }))
      }));
    }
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
      batches,
      meta: moneyPolicy.paginationMeta(Number(recordedRow.total_batches || 0), batches.length),
      totalVouchers, unsold, sold, used: sold,
      ready: unsold, unverified,
      totalVouchersLabel: recordedStock.label,
      unsoldLabel: 'Sisa siap batch tercatat di Billing (database)',
      soldLabel: 'Terpakai batch tercatat di Billing (database)',
      recordedStock, dbStock: recordedStock,
      mikrotikStock,
      stockReconciliation: {
        batch: mikrotikStock.batchReconciliation || null,
        comment: mikrotikStock.commentReconciliation || null,
        byComment: mikrotikStock.byComment || []
      },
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

router.get('/app/admin/vouchers/options', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    // Tujuan bisa MikroTik Voucher mana pun; kosong = Voucher utama.
    // PPPoE/belum teridentifikasi hanya dengan konfirmasi jelas.
    let routerId;
    try {
      routerId = mikrotikService.lockedVoucherRouterId(
        req.query.routerId || null,
        { confirmPppoeRouter: voucherRouterConfirmation(req.query, req.query.routerId).confirm });
    } catch (e) {
      if (isVoucherConfirmRequired(e)) return voucherConfirmRequiredResponse(res, e, req.query.routerId || null);
      throw e;
    }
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
        const conflict = voucherMetadataConflict(meta);
        // Tampil = yang dipakai generate: Paket Voucher bila ada,
        // on-login Mikhmon hanya bila Paket belum ada.
        const pkgComplete = !!(pkg && Number(pkg.price) > 0 &&
          parseVoucherValiditySeconds(pkg.validity) > 0);
        return {
          name: p.name,
          sharedUsers: p['shared-users'] || p.sharedUsers || 1,
          rateLimit: p['rate-limit'] || p.rateLimit || '',
          price: pkgComplete ? Number(pkg.price)
            : (meta && meta.price !== null && meta.price !== undefined ? Number(meta.price) : null),
          validity: pkgComplete ? String(pkg.validity).trim()
            : (meta?.validity || ''),
          metadata_source: pkgComplete ? 'paket' : (meta?.source || null),
          // Konflik Paket vs Mikhmon tampil jujur, tidak disembunyikan
          // di balik satu angka (validity dibandingkan detiknya).
          metadata_conflict_label: conflict ? conflict.label : null,
          price_conflict: conflict ? conflict.priceConflict : false,
          validity_conflict: conflict ? conflict.validityConflict : false,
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
      return res.status(502).json({ success: false,
        message: 'Profile voucher router tujuan gagal dimuat dari MikroTik. Ini bukan berarti profile kosong. Coba muat ulang.' });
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
        // Default generate Imam 2026-12-28: Huruf & Angka, jumlah 32.
        voucherDefaults: { prefix: '', code_length: 6, codeLength: 6, charset: 'mixed', qty: 32 },
        charsetOptions: ['numbers', 'letters', 'mixed', 'alphanumeric_lower', 'alphanumeric_upper']
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Fondasi remc otomatis tanpa konfirmasi (Imam 2026-12-30)
// untuk endpoint APK/admin/kasir: profil sudah remc tidak
// diubah; profil lama hanya on-login diganti harga/durasi/cost
// sama, terbukti baca ulang, audit aktor API tercatat. Gagal =
// error sebelum batch/user/saldo disentuh.
function ensureFoundationForApi(req, profile, routerId, pkg) {
  return ensureVoucherProfileFoundation({
    profile, routerId, pkg, mikrotikService,
    audit: ({ action, entityType, entityId, details }) =>
      auditTrail.logAuditTrail({
        action, entity_type: entityType,
        entity_id: String(entityId ?? ''),
        actor_type: isCashierApi(req) ? 'cashier' : 'admin',
        actor_id: String(req.admin?.id || req.admin?.username || ''),
        actor_name: req.admin?.name || req.admin?.username || 'Admin',
        details: { ...details, via: 'apk' },
        ip_address: req.ip || '',
        user_agent: String(req.headers['user-agent'] || '').slice(0, 300)
      })
  });
}

router.post('/app/admin/vouchers/create-single', requireAdminApiAuth, requireAdminOnlyApiAuth, express.json(), async (req, res) => {
  const idemKey = requireIdemKey(req, res);
  if (!idemKey) return;
  const idemScope = idemKey ? 'api-voucher-single:' + apiRole(req) + ':' + (req.admin?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  let idemOwned = false;
  try {
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'pembuatan voucher');
    if (isCashierApi(req)) {
      const gate = moneyPolicy.validateCashierVoucherRequest(req.body || {});
      if (!gate.ok) return res.status(403).json({ success: false, message: gate.message });
      if (req.body.confirmPppoeRouter) {
        return res.status(403).json({ success: false, message: 'Kasir hanya boleh voucher di MikroTik Voucher, bukan router PPPoE.' });
      }
    }
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope,
        [req.body.routerId || '', req.body.profile || '', req.body.sellerId || '',
         req.body.username || '', req.body.buyerPhone || '', req.body.price || '',
         req.body.validity || '', req.body.comment || '', req.body.codeLength || '',
         req.body.code_length || '', req.body.prefix || '', req.body.charset || '',
         voucherRouterConfirmation(req.body, req.body.routerId).confirm ? 'confirm:' + req.body.routerId : '',
         weakVoucherFlag(req.body) ? 'weak:' + String(req.body.confirmWeakVoucherFingerprint || '') : '',
         crypto.createHash('sha256').update(String(req.body.password || '')).digest('hex').slice(0, 16)
        ].join(':'));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Voucher ini sedang dibuat. Tunggu, jangan buat lagi.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form voucher berubah. Muat ulang lalu coba lagi.' });
    }
    let routerId;
    try {
      routerId = mikrotikService.lockedVoucherRouterId(
        req.body.routerId || null,
        { confirmPppoeRouter: voucherRouterConfirmation(req.body, req.body.routerId).confirm });
    } catch (e) {
      if (isVoucherConfirmRequired(e)) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'konfirmasi router PPPoE belum diberikan, belum ada efek');
        return voucherConfirmRequiredResponse(res, e, req.body.routerId || null);
      }
      throw e;
    }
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
    const sellerId = (req.body.sellerId === undefined || req.body.sellerId === null ||
      req.body.sellerId === '' || req.body.sellerId === 0 || req.body.sellerId === '0')
      ? 0 : (require('../utils/moneyStatus').strictPositiveId44(req.body.sellerId) ?? -1); // Audit46 #7
    if (sellerId < 0) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'ID seller tidak valid' }); }
    if (sellerId > 0) {
      const seller = db.prepare(
        `SELECT id, name, username FROM agents WHERE id = ? AND ${moneyStatus42.moneyBooleanSql('is_active', { nullAs: true })}` /* Audit45 #2 */
      ).get(sellerId);
      if (!seller) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Seller fisik tidak ditemukan / nonaktif' }); }
      commentOwner = String(seller.name || seller.username || '').trim();
    }

    if (!profileName) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Profile hotspot wajib diisi' }); }
    const profileRowSingle = await assertVoucherProfileOnRouter(routerId, profileName);
    if (isCashierApi(req)) { price = 0; validity = ''; }
    const metaSingle = fillVoucherMetadataFromPackage(routerId, profileName, price, validity, profileRowSingle);
    price = metaSingle.price; validity = metaSingle.validity;
    if (!Number.isInteger(Number(price)) || Number(price) <= 0) {
      { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Harga voucher profile ini belum terbaca atau Rp0. Voucher gratis tidak dibuat; periksa Paket Voucher.' }); }
    }
    price = Number(price);
    // Validity majemuk Mikhmon (1d12h, 4w2d) diterima; nol ditolak.
    const validityCheckSingle = normalizeVoucherValidityInput(validity);
    if (!validityCheckSingle.ok) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Durasi voucher profile ini belum terbaca/tidak sah. Voucher tidak dibuat. ' + validityCheckSingle.error }); }
    validity = validityCheckSingle.validity;
    {
      const pkgRow = voucherPackageRow(routerId, profileName);
      if (!isCashierApi(req) && pkgRow && Number(pkgRow.price) > 0 && price !== Number(pkgRow.price) &&
          String(req.body.price_override_reason || req.body.priceOverrideReason || '').trim().length < 3) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'override harga tanpa alasan');
        return res.status(400).json({ success: false, message: 'Harga berbeda dari paket wajib alasan override.' });
      }
      if (isCashierApi(req)) {
        // Audit33 F7: reservasi atomik sebelum MikroTik.
        try {
          require('../services/moneyAudit32Service').reserveCashierMoney(db, {
            cashierKey: String(req.admin?.cashierId || req.admin?.id || req.admin?.name || 'Kasir'),
            kind: 'voucher_single', amount: price, entityType: 'voucher_single',
            entityId: idemScope, dedupeKey: 'cashier-voucher:' + idemScope,
            note: req.admin?.name || req.admin?.username || 'Kasir' });
          req._cashierVoucherReserveKey = 'cashier-voucher:' + idemScope;
        } catch (limitErr) {
          if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'batas harian voucher kasir');
          return res.status(429).json({ success: false, message: limitErr.message });
        }
      }
    }

    let codeOpts;
    if (username) {
      // Username manual dinilai dari opsi efektif paket + isi manual
      // (audit 15): prefix paket yang menempel, charset isi manual,
      // inti = sisa sesudah prefix. Lemah tidak lagi lolos diam-diam.
      const eff = resolveVoucherCodeOptions(req.body, voucherPackageRow(routerId, profileName));
      const prefix = eff.prefix && username.toLowerCase().startsWith(eff.prefix.toLowerCase())
        ? username.slice(0, eff.prefix.length) : '';
      const core = username.slice(prefix.length);
      const charset = /^\d+$/.test(core) ? 'numbers'
        : /^[a-zA-Z]+$/.test(core) ? 'letters' : 'mixed';
      const minCore = charset === 'numbers' ? 6 : 5;
      codeOpts = { prefix, codeLength: username.length, code_length: username.length,
        charset, coreLength: core.length, minCoreLength: minCore,
        weakCore: core.length < minCore };
      if (codeOpts.weakCore) {
        if (isCashierApi(req)) {
          if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'username manual kasir inti lemah ditolak, belum ada efek');
          if (req._cashierVoucherReserveKey) { try { require('../services/moneyAudit32Service')
            .releaseCashierReservation(db, req._cashierVoucherReserveKey, true); } catch (_) {} }
          return res.status(400).json({ success: false, message: 'Kode voucher manual terlalu pendek/mudah ditebak. Kasir wajib kode kuat; minta Admin atau perpanjang kode.' });
        }
        const fp = weakVoucherFingerprint({ routerId, profile: profileName,
          ...codeOpts, manualUsername: username });
        if (!weakVoucherConfirmed(req.body, fp)) {
          if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'voucher manual inti lemah belum dikonfirmasi fingerprint, belum ada efek');
          return weakVoucherConfirmRequiredResponse(res, codeOpts,
            { routerId, profile: profileName, manualUsername: username });
        }
      }
    }
    if (!username) {
      // Kasir: prefix/panjang/charset HANYA dari paket server
      // (isian client ditolak gate) + inti acak minimum kuat.
      codeOpts = isCashierApi(req)
        ? resolveVoucherCodeOptions({}, voucherPackageRow(routerId, profileName),
            { strongCore: true })
        : resolveVoucherCodeOptions(
            req.body, voucherPackageRow(routerId, profileName));
      // Admin non-kasir berinti lemah: 409 konfirmasi eksplisit
      // sama web batch, sebelum batch/user MikroTik dibuat.
      // Klaim idempotency dilepas terbukti tanpa efek agar kirim
      // ulang kunci yang sama + flag tidak conflict/dobel.
      if (!isCashierApi(req) && codeOpts.weakCore &&
          !weakVoucherConfirmed(req.body, weakVoucherFingerprint(
            { routerId, profile: profileName, ...codeOpts }))) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'voucher satuan inti lemah belum dikonfirmasi fingerprint, belum ada efek');
        return weakVoucherConfirmRequiredResponse(res, codeOpts,
          { routerId, profile: profileName });
      }
      username = codeOpts.prefix
        + generateVoucherCode(codeOpts.codeLength - codeOpts.prefix.length, codeOpts.charset);
      if (!password) password = username;
    } else if (!password) {
      password = username;
    }

    let foundationSingle;
    try {
      foundationSingle = await ensureFoundationForApi(
        req, profileRowSingle, routerId,
        voucherPackageRow(routerId, profileName));
    } catch (foundationErr) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'perbaikan fondasi otomatis gagal sebelum voucher dibuat');
      if (req._cashierVoucherReserveKey) { try { require('../services/moneyAudit32Service')
        .releaseCashierReservation(db, req._cashierVoucherReserveKey, true); } catch (_) {} }
      return res.status(foundationErr.statusCode || 502).json({
        success: false, message: foundationErr.message,
        code: foundationErr.code || 'VOUCHER_PROFILE_FOUNDATION_AUTO_FIX_FAILED' });
    }

    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    const insertBatch = db.prepare(`
      INSERT INTO voucher_batches (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity, prefix, code_length, status, created_by, mode, charset, updated_at)
      VALUES (?, ?, 1, 1, 0, ?, ?, ?, ?, 'completed', ?, ?, ?, (NOW_LOCAL()))
    `);
    const insertVoucher = db.prepare(`
      INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'created', (NOW_LOCAL()))
    `);
    let batchId; let voucherId; let comment;
    db.transaction(() => {
      const batchRes = insertBatch.run(routerId, profileName, price, validity,
        codeOpts.prefix, codeOpts.codeLength, roleName,
        username === password ? 'voucher' : 'member', codeOpts.charset);
      batchId = Number(batchRes.lastInsertRowid);
      comment = buildMikhmonVoucherComment({ batchId, owner: commentOwner, validity });
      const vRes = insertVoucher.run(batchId, routerId, username, password, profileName, comment);
      voucherId = Number(vRes.lastInsertRowid);
      try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db);
        db.prepare('UPDATE voucher_batches SET settlement_status=?, created_by_agent_id=? WHERE id=?')
          .run(sellerId > 0 ? 'physical_unsettled' : 'admin_stock', sellerId > 0 ? sellerId : null, batchId);
      } catch (_) {}
    })();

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
      // Audit32: cek user kode sama; comment cocok = tercipta.
      let recovered = false;
      try {
        const existingUser = await mikrotikService.getHotspotUserByName(username, routerId);
        if (existingUser && String(existingUser.comment || '') === comment) recovered = true;
        else if (existingUser) throw new Error('kode dipakai user lain');
      } catch (_) {
        try { require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
          kind: 'voucher_orphan_check_failed', entityType: 'voucher_batch', entityId: batchId,
          amount: price, reason: 'Create-single timeout dan user MikroTik belum terbaca; periksa orphan.',
          dedupeKey: 'orphan-single:' + batchId + ':' + username }); } catch (_) {}
      }
      if (!recovered) {
        db.prepare('UPDATE vouchers SET status = ? WHERE id = ?').run('failed', voucherId);
        db.prepare('UPDATE voucher_batches SET qty_created = 0, qty_failed = 1, status = ? WHERE id = ?').run('failed', batchId);
        return res.status(500).json({ success: false, uncertain: true,
          message: 'Hasil simpan ke MikroTik belum pasti: ' + mErr.message + '. Jangan buat lagi dari dialog ini; periksa batch/MikroTik dulu.' });
      }
    }
    idemEffectDone = true;
    // Audit35 T7: kas hanya tunai terbukti kasir/pembeli; seller
    // fisik = piutang, admin_stock = stok, kas saat setor/terjual.
    const cashDec35 = require('../services/moneyAudit35Service').voucherSingleCashDecision({
      sellerId, isCashier: isCashierApi(req), buyerPhone,
      cashProven: ['1','true','yes'].includes(String(req.body.cash_proven || req.body.cashProven || '').toLowerCase()),
      settlementStatus: sellerId > 0 ? 'physical_unsettled' : 'admin_stock' });
    if (cashDec35.recordCash) {
      try { require('../services/moneyAudit34Service').recordCashLedger(db, {
        kind: 'voucher_single', amount: price, entityType: 'voucher',
        entityId: voucherId, dedupeKey: 'cash:voucher-single:' + voucherId,
        note: 'Voucher satuan ' + profileName + ' oleh ' + roleName + ' (' + cashDec35.kind + ')' }); } catch (_) {}
    }
    if (idemScope) moneyIdemStore.complete(idemScope, {
      success: true, message: 'Voucher berhasil dibuat.',
      data: { id: voucherId, batchId, code: username, profile: profileName, price, validity,
        metadata_source: metaSingle.metadata_source,
        metadata_conflict_label: metaSingle.metadata_conflict_label }
    });
    if (req._cashierVoucherReserveKey) {
      try { require('../services/moneyAudit32Service')
        .confirmCashierReservation(db, req._cashierVoucherReserveKey); } catch (_) {}
    }
    // Akumulasi kasir tercatat: ledger batch/voucher di atas +
    // notifikasi admin per voucher kasir (dedupe per voucher).
    if (isCashierApi(req)) {
      try {
        require('../services/paymentNotifyService').notifyPaymentAdmin({
          dedupeKey: 'payment:cashier-voucher:' + voucherId,
          type: 'payment',
          title: '🎫 Voucher kasir terjual',
          body: 'Kasir ' + (req.admin?.username || '') + ' membuat voucher ' +
            profileName + ' Rp' + price.toLocaleString('id-ID') + '.',
          speech: 'Voucher kasir terjual sebesar Rp' + price.toLocaleString('id-ID') + '.',
          payload: { voucherId, batchId, amount: price, cashier: req.admin?.username || null },
          text: '🎫 *VOUCHER KASIR TERJUAL*\n\n👤 *Kasir:* ' +
            (req.admin?.username || '-') + '\n📦 *Paket:* ' + profileName +
            '\n💰 *Harga:* Rp' + price.toLocaleString('id-ID')
        });
      } catch (_) {}
    }

    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const companyPhone = settings.company_phone || '';
    const hotspotDns = (await resolveHotspotHost({ settings, routerId, mikrotikService })).host;

    const payload = {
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
        routerId, seller: commentOwner, status: 'completed',
        metadata_source: metaSingle.metadata_source,
        metadata_conflict_label: metaSingle.metadata_conflict_label,
        foundationFixed: !!(foundationSingle && foundationSingle.fixed)
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) {
      return res.json({ success: true, message: 'Voucher sudah dibuat. Jangan buat lagi; periksa riwayat batch.' });
    }
    if (idemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/vouchers/create-batch', requireAdminApiAuth, requireAdminOnlyApiAuth, express.json(), async (req, res) => {
  const idemKey = requireIdemKey(req, res);
  if (!idemKey) return;
  const idemScope = idemKey ? 'api-voucher-batch:' + (req.admin?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  let idemOwned = false;
  try {
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'pembuatan voucher');
    if (idemScope) {
      const claim = voucherBatchWorker.claimBatchIdempotency(moneyIdemStore, idemScope,
        [req.body.routerId || '', req.body.profile || '', req.body.qty || '', req.body.sellerId || '',
         req.body.prefix || '', req.body.codeLength || '', req.body.charset || '',
         req.body.mode || '', req.body.price || '', req.body.validity || '',
         req.body.comment || '', req.body.code_length || '',
         voucherRouterConfirmation(req.body, req.body.routerId).confirm ? 'confirm:' + req.body.routerId : '',
         weakVoucherFlag(req.body) ? 'weak:' + String(req.body.confirmWeakVoucherFingerprint || '') : ''
        ].join(':'), { activeScopes: activeApiVoucherBatchIdemScopes });
      if (claim.state === 'new') { activeApiVoucherBatchIdemScopes.add(idemScope); idemOwned = true; }
      if (claim.state === 'done') {
        const dupBatchId = Number(claim.result?.data?.batchId || claim.result?.batchId || 0);
        if (dupBatchId) runVoucherBatchWorker(dupBatchId).catch(() => {});
        return res.json({ ...claim.result, duplicate: true });
      }
      if (claim.state === 'pending') {
        resumeCreatingVoucherBatches();
        return res.status(409).json({ success: false, uncertain: Boolean(claim.uncertain),
          message: 'Batch ini sedang dibuat / hasilnya belum pasti. Tunggu dan periksa daftar batch, jangan buat lagi (timeout tidak dobel).' });
      }
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form batch berubah. Muat ulang lalu coba lagi.' });
    }
    let routerId;
    try {
      routerId = mikrotikService.lockedVoucherRouterId(
        req.body.routerId || null,
        { confirmPppoeRouter: voucherRouterConfirmation(req.body, req.body.routerId).confirm });
    } catch (e) {
      if (isVoucherConfirmRequired(e)) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'konfirmasi router PPPoE belum diberikan, belum ada efek');
        return voucherConfirmRequiredResponse(res, e, req.body.routerId || null);
      }
      throw e;
    }
    const profileName = String(req.body.profile || '').trim();
    const qty = Number(req.body.qty);
    const mode = String(req.body.mode || 'voucher');
    let price = Number(req.body.price) || 0;
    let validity = String(req.body.validity || '').trim();

    const roleName = (req.admin?.role === 'cashier' || req.admin?.username?.toLowerCase().includes('kasir')) 
      ? (req.admin?.username || 'kasir') 
      : 'admin';
    // Batch fisik seller: comment ciri omzet format Mikhmon
    // vc-<batch>-MM.DD.YY-<seller> <durasi>, sama web.
    let commentOwner = roleName;
    const sellerId = (req.body.sellerId === undefined || req.body.sellerId === null ||
      req.body.sellerId === '' || req.body.sellerId === 0 || req.body.sellerId === '0')
      ? 0 : (require('../utils/moneyStatus').strictPositiveId44(req.body.sellerId) ?? -1); // Audit46 #7
    if (sellerId < 0) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'ID seller tidak valid' }); }
    if (sellerId > 0) {
      const seller = db.prepare(
        `SELECT id, name, username FROM agents WHERE id = ? AND ${moneyStatus42.moneyBooleanSql('is_active', { nullAs: true })}` /* Audit45 #2 */
      ).get(sellerId);
      if (!seller) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Seller fisik tidak ditemukan / nonaktif' }); }
      commentOwner = String(seller.name || seller.username || '').trim();
    }

    if (!profileName) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Profile hotspot wajib diisi' }); }
    if (!Number.isInteger(qty) || qty < 1 || qty > 2000) {
      { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Jumlah batch wajib angka bulat 1-2000. Isian tidak diubah diam-diam.' }); }
    }
    const profileRowBatch = await assertVoucherProfileOnRouter(routerId, profileName);
    const metaBatch = fillVoucherMetadataFromPackage(routerId, profileName, price, validity, profileRowBatch);
    price = metaBatch.price; validity = metaBatch.validity;
    if (!Number.isInteger(Number(price)) || Number(price) <= 0) {
      { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Harga voucher profile ini belum terbaca atau Rp0. Batch tidak dibuat.' }); }
    }
    price = Number(price);
    // Validity majemuk Mikhmon (1d12h, 4w2d) diterima; nol
    // (0d, 0d0h) ditolak, bukan lolos regex token.
    const validityCheckBatch = normalizeVoucherValidityInput(validity);
    if (!validityCheckBatch.ok) { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Durasi voucher profile ini belum terbaca/tidak sah. Batch tidak dibuat. ' + validityCheckBatch.error }); }
    validity = validityCheckBatch.validity;
    {
      const pkgRow = voucherPackageRow(routerId, profileName);
      if (pkgRow && Number(pkgRow.price) > 0 && price !== Number(pkgRow.price) &&
          String(req.body.price_override_reason || req.body.priceOverrideReason || '').trim().length < 3) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'override harga batch tanpa alasan');
        return res.status(400).json({ success: false, message: 'Harga berbeda dari paket wajib alasan override.' });
      }
    }
    if (!['voucher', 'member'].includes(mode)) {
      { if (idemScope) moneyIdemStore.release(idemScope); return res.status(400).json({ success: false, message: 'Mode voucher tidak valid' }); }
    }
    const codeOpts = resolveVoucherCodeOptions(
      req.body, voucherPackageRow(routerId, profileName));
    const { prefix, codeLength, charset } = codeOpts;
    // Batch API admin-only: inti lemah wajib konfirmasi eksplisit
    // sama web, sebelum efek apa pun; batal = tidak ada batch.
    if (codeOpts.weakCore && !weakVoucherConfirmed(req.body,
        weakVoucherFingerprint({ routerId, profile: profileName, ...codeOpts }))) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'batch API inti lemah belum dikonfirmasi fingerprint, belum ada efek');
      return weakVoucherConfirmRequiredResponse(res, codeOpts,
        { routerId, profile: profileName });
    }

    let foundationBatch;
    try {
      foundationBatch = await ensureFoundationForApi(
        req, profileRowBatch, routerId,
        voucherPackageRow(routerId, profileName));
    } catch (foundationErr) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'perbaikan fondasi otomatis gagal sebelum batch dibuat');
      return res.status(foundationErr.statusCode || 502).json({
        success: false, message: foundationErr.message,
        code: foundationErr.code || 'VOUCHER_PROFILE_FOUNDATION_AUTO_FIX_FAILED' });
    }

    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    const insertBatch = db.prepare(`
      INSERT INTO voucher_batches (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity, prefix, code_length, status, created_by, mode, charset, updated_at)
      VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, 'creating', ?, ?, ?, (NOW_LOCAL()))
    `);
    const batchRes = insertBatch.run(routerId, profileName, qty, price, validity, prefix, codeLength, roleName, mode, charset);
    const batchId = Number(batchRes.lastInsertRowid);
    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db);
      db.prepare('UPDATE voucher_batches SET settlement_status=?, created_by_agent_id=? WHERE id=?')
        .run(sellerId > 0 ? 'physical_unsettled' : 'admin_stock', sellerId > 0 ? sellerId : null, batchId);
    } catch (_) {}
    const batchComment = buildMikhmonVoucherComment({
      batchId, owner: commentOwner, validity
    });

    const insertVoucher = db.prepare(`
      INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', (NOW_LOCAL()))
    `);
    const existsInDb = db.prepare('SELECT 1 FROM vouchers WHERE router_id IS ? AND code = ? LIMIT 1');

    const makeCode = () => {
      const coreLen = codeLength - prefix.length; // total tepat codeLength
      const userCode = prefix + generateVoucherCode(coreLen, charset);
      const passCode = (mode === 'member') ? generateVoucherCode(coreLen, charset) : userCode;
      return { userCode, passCode };
    };

    // Batas percobaan: ruang kode habis = ditolak jujur, loop
    // tidak menggantung server. Batch 'creating' yang belum
    // berisi voucher dibuang, kunci idempotency dilepas catch.
    let initialVouchers;
    try {
      initialVouchers = generateUniqueVoucherCodes({
        qty, makeCode,
        exists: (code) => Boolean(existsInDb.get(routerId, code))
      });
    } catch (codeErr) {
      try { db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId); } catch (_) {}
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'ruang kode habis, batch kosong dibuang, belum ada user MikroTik');
      throw codeErr;
    }

    const tx = db.transaction((items) => {
      for (const item of items) {
        insertVoucher.run(batchId, routerId, item.userCode, item.passCode, profileName, batchComment);
      }
    });
    try {
      tx(initialVouchers);
    } catch (txErr) {
      // Transaksi voucher gagal = belum ada efek MikroTik; batch
      // yatim dibuang dan kunci dilepas paksa secara aman.
      try { db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(batchId); } catch (_) {}
      try { db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId); } catch (_) {}
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'transaksi voucher rollback + batch dibuang, belum ada user MikroTik');
      throw txErr;
    }
    idemEffectDone = true;
    if (idemScope) moneyIdemStore.complete(idemScope, {
      success: true,
      message: 'Batch tersimpan dan sedang disinkronkan ke MikroTik.',
      data: { batchId, qty, profile: profileName, status: 'creating',
        metadata_source: metaBatch.metadata_source,
        metadata_conflict_label: metaBatch.metadata_conflict_label }
    });

    setImmediate(() => {
      runVoucherBatchWorker(batchId).catch(e =>
        logger.warn('[VoucherBatch API] Worker gagal: ' + (e && e.message ? e.message : e)));
    });

    const payload = {
      success: true,
      message: `Batch ${qty} voucher tersimpan dan sedang disinkronkan ke MikroTik. Hasil akhir (siap/sebagian/gagal) lihat status batch sesudah sinkron selesai.`,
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
        prefix, code_length: codeLength, codeLength, charset, mode,
        foundationFixed: !!(foundationBatch && foundationBatch.fixed),
        metadata_source: metaBatch.metadata_source,
        metadata_conflict_label: metaBatch.metadata_conflict_label
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) {
      return res.json({ success: true, message: 'Batch sudah tersimpan dan sedang disinkronkan. Jangan buat lagi; periksa daftar batch.' });
    }
    if (idemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  } finally {
    if (idemOwned && idemScope) activeApiVoucherBatchIdemScopes.delete(idemScope);
  }
});

router.get('/app/admin/vouchers/batch/:id/vouchers', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const batchId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const batchRow = db.prepare(`
      SELECT b.*, r.name AS router_name,
        a.name AS seller_agent_name, a.username AS seller_username,
        (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id
          AND (v.used_at IS NOT NULL OR v.status = 'used')) AS used_count,
        (SELECT COUNT(*) FROM vouchers v WHERE v.batch_id = b.id) AS vouchers_count,
        (SELECT MAX(v.last_seen_at) FROM vouchers v WHERE v.batch_id = b.id) AS last_sync_at
      FROM voucher_batches b
      LEFT JOIN routers r ON r.id = b.router_id
      LEFT JOIN agents a ON a.id = b.created_by_agent_id
      WHERE b.id = ?
    `).get(batchId);
    if (!batchRow) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });
    if (String(batchRow.status || '') === 'creating') {
      runVoucherBatchWorker(batchId).catch(() => {});
    }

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
      seller: batchSellerName({ ...batchRow, comment }),
      sellerName: batchSellerName({ ...batchRow, comment }),
      seller_name: batchSellerName({ ...batchRow, comment }),
      remaining_count: Math.max(0,
        Number(batchRow.vouchers_count || 0) - Number(batchRow.used_count || 0)),
      codeLength: batchRow.code_length
    };
    const { voucherUsageLabel } = require('../utils/voucherSourceSummary');
    const vouchers = voucherRows.map(v => ({
      ...v, status_label: voucherUsageLabel(v),
      loginUrl: loginUrl(hotspotDns, v.code, v.password)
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
router.post('/app/admin/vouchers/send-wa', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    let { phone, code, customerId, customer_id, batchId, batch_id, routerId, router_id } = req.body || {};
    if (typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ success: false, message: 'Kode Voucher wajib diisi' });
    }
    code = code.trim();
    // Kode/harga/profile/durasi/password dari database, bukan client.
    // Kode sama di batch/router lain = ambigu: wajib batchId/routerId
    // yang cocok, tidak memilih baris terbaru secara diam-diam.
    const vrows = db.prepare(`
      SELECT v.id AS voucher_id, v.code, v.password, v.profile_name, v.status, v.used_at,
             b.id AS batch_id, b.router_id, b.price, b.validity, b.created_by
      FROM vouchers v JOIN voucher_batches b ON b.id = v.batch_id
      WHERE v.code = ? ORDER BY v.id DESC
    `).all(code);
    const wantBatch = batchId !== undefined ? batchId : batch_id;
    const wantRouter = routerId !== undefined ? routerId : router_id;
    let vrow = null;
    if (wantBatch !== undefined && wantBatch !== null && wantBatch !== '') {
      const bid = customerSvc.strictPositiveId(wantBatch);
      if (bid === null) return res.status(400).json({ success: false, message: 'batchId wajib angka bulat positif. WA tidak dikirim.' });
      vrow = vrows.find(r => r.batch_id === bid) || null;
      if (!vrow) return res.status(404).json({ success: false, message: 'Kode voucher tidak ditemukan di batch tersebut. WA tidak dikirim.' });
    } else if (wantRouter !== undefined && wantRouter !== null && wantRouter !== '') {
      const rid = customerSvc.strictPositiveId(wantRouter);
      if (rid === null) return res.status(400).json({ success: false, message: 'routerId wajib angka bulat positif. WA tidak dikirim.' });
      const matched = vrows.filter(r => r.router_id === rid);
      if (matched.length > 1) return res.status(409).json({ success: false, message: 'Kode voucher sama ada di beberapa batch router ini; pilih dari batch asalnya. WA tidak dikirim.' });
      vrow = matched[0] || null;
      if (!vrow) return res.status(404).json({ success: false, message: 'Kode voucher tidak ditemukan di router tersebut. WA tidak dikirim.' });
    } else if (vrows.length > 1) {
      return res.status(409).json({ success: false, message: 'Kode voucher sama ada di beberapa batch/router; kirim dari batch asalnya agar tidak salah voucher. WA tidak dikirim.' });
    } else {
      vrow = vrows[0] || null;
    }
    if (!vrow) return res.status(404).json({ success: false, message: 'Kode voucher tidak ditemukan di sistem. WA tidak dikirim.' });
    if (vrow.used_at || String(vrow.status || '').toLowerCase() === 'used') {
      return res.status(409).json({ success: false, message: 'Voucher ini sudah terpakai. WA tidak dikirim.' });
    }
    if (!moneyPolicy.isPrintableVoucher({ ...vrow, username: vrow.code })) {
      return res.status(409).json({ success: false, message: 'Voucher ini belum terverifikasi siap (status ' + (vrow.status || 'belum terbaca') + '). WA tidak dikirim.' });
    }
    if (isCashierApi(req)) {
      const myName = String(req.admin?.username || '').trim().toLowerCase();
      if (!myName || String(vrow.created_by || '').trim().toLowerCase() !== myName) {
        return res.status(403).json({ success: false, message: 'Kasir hanya boleh mengirim voucher yang dibuat kasir itu sendiri.' });
      }
    }
    const password = vrow.password;
    const profile = vrow.profile_name;
    const validity = vrow.validity;
    const priceVal = moneyPolicy.parsePositiveIntMoney(vrow.price);
    if (priceVal === null) {
      return res.status(409).json({ success: false, message: 'Harga voucher belum terbaca. WA tidak dikirim.' });
    }
    const price = 'Rp ' + priceVal.toLocaleString('id-ID');
    let p;
    if (isCashierApi(req) && (customerId || customer_id)) {
      const custId = customerSvc.strictPositiveId(customerId !== undefined ? customerId : customer_id);
      if (custId === null) return res.status(400).json({ success: false, message: 'ID pelanggan wajib angka bulat positif.' });
      const cust = customerSvc.getCustomerById(custId);
      if (!cust || !cust.phone) return res.status(404).json({ success: false, message: 'Pelanggan/nomor WhatsApp tidak ditemukan.' });
      p = normalizePhone62(cust.phone);
      if (phone && normalizePhone62(phone) !== p) {
        return res.status(403).json({ success: false, message: 'Nomor tujuan tidak sama dengan nomor pelanggan terdaftar.' });
      }
    } else {
      if (!phone) return res.status(400).json({ success: false, message: 'Nomor WhatsApp pembeli wajib diisi' });
      p = normalizePhone62(phone);
    }

    const settings = getSettingsWithCache();
    const companyName = settings.company_header || settings.company_name || 'ISP NETWORK';
    const companyPhone = settings.company_phone || '';
    const hotspotDns = (await resolveHotspotHost({ settings, routerId: vrow.router_id, mikrotikService })).host;

    const pass = String(password || '').trim();
    if (!pass || pass.toLowerCase() === 'null') {
      return res.status(409).json({ success: false, message: 'Password voucher belum terbaca. WA tidak dikirim; sinkronkan batch dulu.' });
    }
    const isSame = vrow.code === pass;

    let msg = `🎫 *VOUCHER INTERNET HOTSPOT*\n`;
    msg += `--------------------------------\n`;
    msg += `🏢 *${companyName}*\n`;
    msg += `📦 *Paket:* ${profile || 'Hotspot'}\n`;
    if (validity && validity !== '-') msg += `⏱️ *Masa Aktif:* ${formatVoucherValidity(validity)}\n`;
    if (price) msg += `💰 *Tarif:* ${price}\n\n`;

    if (isSame) {
      msg += `🎫 *Kode Voucher:* \`${vrow.code}\`\n\n`;
    } else {
      msg += `👤 *Username:* \`${vrow.code}\`\n`;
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

    if (!p || !/^62\d{8,13}$/.test(p)) {
      return res.status(400).json({ success: false, message: 'Nomor WhatsApp tujuan tidak valid. WA tidak dikirim.' });
    }
    // Idempotency send-WA: kunci client bila ada; tanpa kunci
    // dedupe voucher+nomor per jendela 10 menit (klik dobel).
    const sendKey = moneyPolicy.idempotencyKeyOf(req) ||
      ('auto-' + Math.floor(Date.now() / 600000));
    const sendScope = 'api-voucher-send-wa:' + (req.admin?.id || '') + ':' +
      vrow.voucher_id + ':' + p + ':' + sendKey;
    const sendClaim = moneyIdemStore.claim(sendScope, vrow.code + ':' + p);
    if (sendClaim.state === 'done') {
      return res.json({ ...sendClaim.result, duplicate: true });
    }
    if (sendClaim.state === 'pending') {
      return res.status(409).json({ success: false, message: 'Voucher ini sedang dikirim. Jangan kirim lagi.' });
    }
    if (sendClaim.state === 'conflict') {
      return res.status(409).json({ success: false, message: 'Form kirim berubah. Muat ulang.' });
    }
    moneyIdemStore.beginEffect(sendScope);
    const whatsappService = require('../services/whatsappService');
    const sent = await require('../utils/voucherWaImage').sendVoucherWa(
      whatsappService.sendWhatsAppMessage, p, msg,
      { category: 'manual', recipientRole: 'customer', customerName: '', customerContext: 'voucher' },
      { profile: profile || 'Hotspot',
        validity: validity && validity !== '-' ? formatVoucherValidity(validity) : '',
        code: vrow.code, password: pass, price: price || '',
        priceNumber: Number(String(price || '').replace(/[^0-9]/g, '')) || 0,
        hotspotHost: hotspotDns, company: companyName });
    // Kontrak satu bentuk: hanya sent:true yang berarti terkirim.
    const waSentOk = !!(sent && sent.sent === true);
    if (!waSentOk) {
      moneyIdemStore.releaseProvenNoEffect(sendScope, 'sendWhatsAppMessage hasil bukan true');
      return res.status(502).json({ success: false, waSent: false,
        message: 'Voucher BELUM terkirim ke WhatsApp ' + p + '. Periksa koneksi WhatsApp server lalu coba lagi.' });
    }
    const sendPayload = { success: true, waSent: true,
      message: `Voucher berhasil dikirim ke WhatsApp ${p}`,
      data: { code: vrow.code, batchId: vrow.batch_id, routerId: vrow.router_id, phone: p, waSent: true } };
    moneyIdemStore.complete(sendScope, sendPayload);
    res.json(sendPayload);
  } catch (err) {
    logger.error('[Voucher Send WA] Error: ' + err.message);
    res.status(500).json({ success: false, message: err.message || 'Gagal mengirim pesan WhatsApp' });
  }
});

router.get('/app/admin/vouchers/batch/:id/print', async (req, res) => {
  try {
    // Token TIDAK boleh di URL cetak dan cookie print lama (salinan
    // token penuh, tidak pernah diterbitkan lagi) tidak diterima.
    // APK mengambil HTML dengan header Authorization.
    if (req.query.token) {
      return res.status(400).send('<h3>Token di URL cetak tidak diterima. Buka cetak dari aplikasi versi terbaru.</h3>');
    }
    const token = extractHeaderToken(req);
    const payload = verifyApiToken(token);
    if (!payload || (payload.role !== 'admin' && payload.role !== 'root') || validateStaffPayload(payload)) {
      return res.status(401).send(`
        <!DOCTYPE html><html><head><meta charset="utf-8"><title>Akses Ditolak</title>
        <style>body{background:#0f172a;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;}</style>
        </head><body><div><h2>🔒 Autentikasi Diperlukan</h2><p>Sesi login tidak valid. Buka kembali dari aplikasi.</p></div></body></html>
      `);
    }

    const batchId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const batch = db.prepare(`
      SELECT b.*, r.name AS router_name
      FROM voucher_batches b LEFT JOIN routers r ON r.id = b.router_id
      WHERE b.id = ?
    `).get(batchId);
    if (!batch) return res.status(404).send('<h3>Batch voucher tidak ditemukan</h3>');
    res.set('Cache-Control', 'private, no-store');
    if (!moneyPolicy.parsePositiveIntMoney(batch.price)) {
      return res.status(409).send('<h3>Harga batch belum terbaca atau Rp0; cetak ditolak agar voucher tidak tercetak gratis.</h3>');
    }

    // Sama persis cetak web MKS: urut kode, comment per voucher,
    // QR scan langsung login (qrPayload), logo GobesNet, A4 32/lembar
    // dari renderMikhmonPrint (4x8 kartu 49,25x35mm).
    const allPrintVouchers = db.prepare(`
      SELECT code, password, profile_name, comment, status, used_at
      FROM vouchers WHERE batch_id = ? ORDER BY code ASC
    `).all(batchId) || [];
    const printFilter = moneyPolicy.filterPrintableVouchers(
      allPrintVouchers.map(v => ({ ...v, username: v.code })));
    const vouchers = printFilter.printable;
    if (!vouchers.length) {
      return res.status(409).send('<h3>Tidak ada kode voucher valid siap cetak di batch ini (' +
        printFilter.skipped + ' kode disaring). Sinkronkan batch dulu.</h3>');
    }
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
      hotspotHost: hotspot.host || '',
      phone: settings.company_phone || ''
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
      <strong>Batch #${batch.id} (${vouchers.length} Voucher valid${printFilter.skipped ? ', ' + printFilter.skipped + ' disaring' : ''})</strong><br>
      <small>${escapeHtml(batch.profile_name)} • Rp ${Number(batch.price || 0).toLocaleString('id-ID')} • ${escapeHtml(batch.validity ? formatVoucherValidity(batch.validity) : '-')} • MKS A4 32/lembar</small>
    </div>
    <button class="btn-print" onclick="window.print()">🖨️ Cetak / Simpan PDF A4</button>
  </div>
  ${hotspotQrNotice}
  <div class="grid-wrapper">${renderedHtml}</div>
</body>
</html>`;

    res.set('X-Batch-Id', String(batch.id));
    res.set('X-Printable-Count', String(vouchers.length));
    res.set('X-Skipped-Count', String(printFilter.skipped || 0));
    res.set('Cache-Control', 'private, no-store');
    res.send(html);
  } catch (e) {
    res.status(500).send('<h3>Error memuat halaman cetak: ' + e.message + '</h3>');
  }
});

router.delete('/app/admin/vouchers/batch/:id', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'hapus batch voucher');
    const batchId = customerSvc.strictPositiveId(req.params.id);
    if (batchId === null) return res.status(400).json({ success: false, message: 'Batch ID wajib angka bulat positif' });
    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });

    if (String(batch.status) === 'creating') {
      return res.status(400).json({ success: false, message: 'Batch sedang diproses (creating). Silakan tunggu hingga selesai.' });
    }
    const deleteReason = String(req.body?.reason || req.query?.reason || '').trim();
    if (deleteReason.length < 3)
      return res.status(400).json({ success: false, message: 'Alasan hapus batch wajib diisi.' });
    const usedCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM vouchers
      WHERE batch_id=? AND (used_at IS NOT NULL OR LOWER(TRIM(COALESCE(status,'')))='used')`).get(batchId)?.c || 0);
    const confirmUsed = ['1','true','yes'].includes(String(req.body?.confirm_used || req.query?.confirm_used || '').toLowerCase());
    if (usedCount > 0 && !confirmUsed)
      return res.status(409).json({ success: false, code: 'BATCH_USED_CONFIRM_REQUIRED', needsConfirm: true, usedCount, message: `Batch berisi ${usedCount} voucher terpakai; hapus akan menghilangkan riwayat omzet. Centang persetujuan penghapusan riwayat omzet di dialog bila memang disengaja.` });
    // Audit35 T7: piutang batch fisik tidak hilang diam-diam.
    // Piutang baru sesudah setor lunas (voucher jadi belakangan)
    // dibuka dulu agar ikut dialog penghapusan piutang.
    let reopenedDel = null;
    try { reopenedDel = reopenSettledBatchReceivable(db, batchId); } catch (_) {}
    if (reopenedDel && reopenedDel.reopened) {
      batch.settlement_status = 'physical_unsettled';
    } else reopenedDel = null;
    const m35del = require('../services/moneyAudit35Service');
    const receivableDue35 = reopenedDel ? reopenedDel.amountDue
      : m35del.batchReceivableDue(db, batch);
    const recvDec35 = m35del.batchDeleteReceivableDecision({
      receivableDue: receivableDue35,
      confirmReceivableWriteOff: ['1','true','yes'].includes(
        String(req.body?.confirm_receivable_writeoff || req.query?.confirm_receivable_writeoff || '').toLowerCase()) });
    if (!recvDec35.ok)
      return res.status(409).json({ success: false, code: 'BATCH_RECEIVABLE_WRITEOFF_CONFIRM_REQUIRED', needsConfirm: true, message: recvDec35.message, receivableDue: receivableDue35 });
    const vouchers = db.prepare('SELECT id, code, password, comment, last_seen_comment, last_seen_uptime, profile_name, router_id, status, used_at FROM vouchers WHERE batch_id = ? ORDER BY id ASC').all(batchId) || [];
    let routerId;
    try {
      routerId = mikrotikService.lockedVoucherRouterId(
        batch.router_id ?? req.query.routerId ?? null,
        { confirmPppoeRouter: voucherRouterConfirmation(req.query, batch.router_id ?? req.query.routerId).confirm });
    } catch (e) {
      if (isVoucherConfirmRequired(e)) return voucherConfirmRequiredResponse(res, e, batch.router_id ?? req.query.routerId ?? null);
      return res.status(400).json({ success: false, message: e.message, code: e.code || null });
    }
    // Bacaan segar sekali: cek terpakai + bacaan awal hapus.
    let initialUsers34 = null;
    try {
      const users34 = await mikrotikService.getHotspotUsers(routerId, { force: true });
      initialUsers34 = users34;
      const { classifyBatchSync } = require('../utils/voucherBatchSync');
      const sync34 = classifyBatchSync(vouchers, users34, batch.profile_name);
      const usedMikrotik = sync34.counts.usedNew + sync34.counts.keptUsed;
      const decision34 = require('../services/moneyAudit34Service').batchDeleteDecision({
        mikrotikSynced: true, usedCount: usedMikrotik, confirmRisk: confirmUsed });
      if (!decision34.ok) return res.status(409).json({ success: false, code: 'BATCH_USED_MIKROTIK_CONFIRM_REQUIRED', needsConfirm: true, message: decision34.message, usedCount: usedMikrotik });
    } catch (e) {
      return res.status(502).json({ success: false, message: 'Status MikroTik batch belum tersinkron (' + e.message + '); hapus berhenti.' });
    }
    // MikroTik dulu + verifikasi hilang; gagal = batch tidak dihapus.
    let mikrotikResult;
    try {
      mikrotikResult = await deleteVoucherBatchUsers({
        batch, vouchers, routerId, mikrotik: mikrotikService, initialUsers: initialUsers34,
        confirmUsed,
        confirmSkipForeign: ['1', 'true', 'yes'].includes(
          String(req.body?.confirm_skip_foreign || req.query?.confirm_skip_foreign || '').toLowerCase())
      });
    } catch (e) {
      if (e && e.code === 'VOUCHER_BATCH_DELETE_IN_PROGRESS') {
        return res.status(409).json({ success: false, message: e.message,
          code: e.code, details: e.details || null });
      }
      if (e && e.code === 'BATCH_FOREIGN_USER_CONFIRM_REQUIRED') {
        return res.status(409).json({
          success: false, message: e.message, code: e.code,
          needsConfirm: true,
          foreignCodes: (e.details && e.details.foreignCodes) || [],
          details: e.details || null
        });
      }
      return res.status(502).json({
        success: false, message: e.message,
        code: e.code || 'VOUCHER_BATCH_DELETE_FAILED', details: e.details || null
      });
    }
    if (mikrotikResult.schedulerVerified === false ||
        mikrotikResult.sessionVerified === false) {
      return res.status(502).json({ success: false,
        code: 'VOUCHER_SCHEDULER_UNVERIFIED',
        message: 'User MikroTik batch sudah dibersihkan, tetapi scheduler monitor/sesi voucher belum terverifikasi bersih; batch Billing belum dihapus. Coba hapus lagi.',
        details: { scheduler: mikrotikResult.scheduler || null,
          sessions: mikrotikResult.sessions || null } });
    }
    // Piutang + hapus batch satu transaksi akhir anti-dobel.
    let deletedBatch = 0;
    try {
      db.transaction(() => {
        if (receivableDue35 > 0) {
          m35del.recordBatchReceivableWriteOff(db, { batch,
            actor: { type: 'admin', name: req.admin?.name || req.admin?.username || 'Admin' },
            reason: deleteReason });
        }
        db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(batchId);
        deletedBatch = db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId).changes;
        if (deletedBatch !== 1) throw new Error('Batch berubah saat dihapus; periksa ulang.');
      })();
    } catch (e) {
      return res.status(409).json({ success: false, message: e.message });
    }
    try { auditTrail.logAuditTrail({ action: 'DELETE_VOUCHER_BATCH', entity_type: 'voucher_batch',
      entity_id: String(batchId), actor_type: 'admin',
      actor_id: String(req.admin?.id || req.admin?.username || ''),
      actor_name: req.admin?.name || req.admin?.username || 'Admin',
      details: { reason: deleteReason, usedCount, profile: batch.profile_name, price: batch.price, qty: vouchers.length, skippedForeign: (mikrotikResult.skippedForeign || []).map(f => f.code) },
      ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' }); } catch (_) {}

    res.json({
      success: true,
      message: `Batch #${batchId} berhasil dihapus dari sistem & MikroTik.`,
      data: {
        deletedBatchId: batchId, routerId,
        deletedVouchers: vouchers.length,
        deletedMikrotikUsers: mikrotikResult.deleted,
        alreadyMissingMikrotikUsers: mikrotikResult.alreadyMissing,
        verifiedMissingMikrotikUsers: mikrotikResult.verifiedMissing,
        skippedForeignMikrotikUsers: mikrotikResult.skippedForeignCount || 0,
        skippedForeignCodes: (mikrotikResult.skippedForeign || []).map(f => f.code),
        deletedMonitorSchedulers: mikrotikResult.schedulerDeleted || 0,
        schedulerVerified: mikrotikResult.schedulerVerified === true,
        deletedActiveSessions: mikrotikResult.activeSessionsDeleted || 0,
        deletedCookies: mikrotikResult.cookiesDeleted || 0,
        sessionVerified: mikrotikResult.sessionVerified === true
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

// Teknisi: daftar OLT allowlist tanpa host/port/secret.
router.get('/app/tech/olts', requireStaffNotifyAuth, (req, res) => {
  try {
    const role = String(req.admin?.role || '').toLowerCase();
    if (!['tech', 'admin', 'root'].includes(role)) {
      return res.status(403).json({ success: false, message: 'Hanya Teknisi/Admin.' });
    }
    const rows = db.prepare(`SELECT id, name, brand, is_active FROM olts ORDER BY id ASC`).all() || [];
    res.json({ success: true, data: rows });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Daftar OLT belum terbaca.' });
  }
});

// ─── ADMIN NATIVE: WHATSAPP STATUS ───────────────────────────────────────────
router.get('/app/admin/whatsapp/status', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  const settings = getSettingsWithCache();
  let queue = { pending: null, paused: null, quietHours: null };
  try { queue = require('../utils/waGuard').status(); } catch (_) {}
  const paused = queue.paused || null;
  const telegramEnabled = require('../utils/backupSchedule').parseBooleanSetting(settings.telegram_enabled, false);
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
// Audit 13 #32: edit kabel/topologi/ODP/AP/slack/bulk/undo KHUSUS
// Admin (perilaku sekarang). Teknisi hanya melihat; UI teknisi
// menyatakan jujur "edit kabel khusus Admin", tidak diberi kuasa baru.
function appMapAuth(req, res, adminOnly = false) {
  // Header = token API penuh dari APK. Cookie = HANYA token terbatas
  // scope app_map yang diterbitkan server saat halaman peta dimuat;
  // cookie lama berisi salinan token penuh tidak diterima lagi
  // (APK memuat ulang dengan header dan menerima cookie baru).
  const headerToken = extractHeaderToken(req);
  let payload = null;
  let allowScope = '';
  if (headerToken) payload = verifyApiToken(headerToken);
  if (!payload) {
    // Audit 13 #37: header kedaluwarsa/rusak tidak menutup fallback
    // cookie peta terbatas yang masih sah.
    const cookieTok = cookieToken(req, appMapCookie.APP_MAP_COOKIE);
    if (cookieTok) {
      payload = verifyApiToken(cookieTok);
      if (payload && payload.scope !== 'app_map') payload = null;
      if (payload) allowScope = 'app_map';
    }
  }
  const allowed = adminOnly ? ['admin', 'root'] : ['admin', 'root', 'tech'];
  if (!payload || !allowed.includes(payload.role) ||
      validateStaffPayload(payload, allowScope)) {
    res.status(403).json({ success: false, message: adminOnly ? 'Hanya Admin utama.' : 'Peta hanya untuk Admin dan Teknisi.' });
    return null;
  }
  // Halaman peta teknisi gerbang absensi SAMA dengan data peta
  // (/app/map/data requireTechCheckedIn).
  if (payload.role === 'tech') {
    const techId = Number(payload.techId || payload.id || 0);
    const session = techId ? techAttendanceSession(techId) : null;
    if (!session || !session.checkedIn) {
      res.status(403).json({ success: false, code: 'ATTENDANCE_REQUIRED',
        attendanceRequired: true, tasksLocked: true,
        attendanceStatus: session ? session.status : 'none',
        message: 'Absen masuk wajib dulu sebelum membuka peta teknisi.' });
      return null;
    }
  }
  return payload;
}
// Audit 24 #2 TINGGI: peta APK teknisi dulu mengirim pelanggan,
// AP, ODP, dan presence SEMUA wilayah. Teknisi terbatas wilayah
// sekarang disaring filterTechMapArea; teknisi tanpa batas dan
// Admin/root tetap semua. Teknisi tidak terbaca = terbatas
// tanpa wilayah (gagal tertutup, bukan semua wilayah).
function appMapAreaFilter(payload) {
  if (!payload || payload.role !== 'tech') {
    return { isRestricted: false, areas: [] };
  }
  const techId = Number(payload.techId || payload.id || 0);
  const tech = techId ? techSvc.getTechById(techId) : null;
  if (!tech) return { isRestricted: true, areas: [] };
  return techSvc.getTechAreaWhere(tech, 'c');
}
// Audit 25 #1: ODP tidak punya kolom area; wilayahnya
// diturunkan dari pelanggan yang dilayani (helper audit 24).
// Permukaan pilihan/aksi teknisi (options/nearest/ports/
// odp_id) hanya ODP langsung wilayah tugas: ODP kosong dan
// ODP wilayah lain dibuang/ditolak. Admin tetap global.
function techOdpCustomerAreas() {
  try { return db.prepare('SELECT area, odp_id FROM customers').all(); }
  catch (_) { return []; }
}
function techDirectOdps(actor, odps) {
  return techMapPrivacy.directTechOdps(
    odps, techOdpCustomerAreas(), techAreaFilter(actor));
}
function techOdpDirectAllowed(actor, odpId, odps) {
  return techMapPrivacy.isTechOdpInArea(
    odpId, odps, techOdpCustomerAreas(), techAreaFilter(actor));
}
// Kategori peta teknisi terbatas dihitung dari data wilayahnya
// sendiri agar angka cocok dengan marker yang diterima; total
// user voucher hotspot tetap total jaringan (tidak bisa
// dipetakan per AP/wilayah secara jujur, berlabel total di UI).
function appMapAreaCategories(categories, customers, summary) {
  const status = c => String((c && c.status) || '').trim().toLowerCase();
  const list = Array.isArray(customers) ? customers : [];
  return {
    ...(categories || {}),
    billingCustomers: {
      total: list.length,
      active: list.filter(c => status(c) === 'active').length,
      suspended: list.filter(c =>
        status(c) === 'suspended' || status(c) === 'isolated').length
    },
    apVoucher: {
      available: Boolean(summary && summary.available),
      total: summary ? summary.total ?? null : null,
      enabled: summary ? summary.enabled ?? null : null,
      online: summary ? summary.online ?? null : null,
      offline: summary ? summary.offline ?? null : null,
      disabled: summary ? summary.disabled ?? null : null,
      disabledWithSession: summary
        ? summary.disabledWithSession ?? null : null
    }
  };
}
function appMapSafeCustomers(rows) {
  // Allowlist field operasional peta (admin pun tanpa secret/NIK/
  // nominal mentah di source halaman WebView).
  const fields = ['id','name','phone','address','area','status',
    'pppoe_username','pppoe_remote_address','static_ip','lat','lng',
    'latitude','longitude','odp_id','odp_name','package_name',
    'genieacs_tag','rx_power','rxPower','onu_distance_m','cable_path',
    'router_id','is_online','online'];
  return (rows || []).map(c => {
    const safe = {};
    for (const f of fields) if (c && c[f] !== undefined) safe[f] = c[f];
    return safe;
  });
}
function appMapScrubSecrets(value) {
  if (Array.isArray(value)) return value.map(appMapScrubSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(password|passwd|api_?key|private_?key|secret|token|community|credential)/i.test(k) &&
          !/^(pppoeSecrets|secretsCount|secretName|secret_name|secret)$/i.test(k)) continue;
      out[k] = appMapScrubSecrets(v);
    }
    return out;
  }
  return value;
}
router.get('/app/map', async (req, res) => {
  // Token query lama TIDAK diterima lagi (bocor ke riwayat/log/proxy
  // dan tertukar jadi cookie): APK sekarang mengirim header
  // Authorization. Sama seperti rute cetak voucher.
  if (req.query.token) {
    res.set('Cache-Control', 'private, no-store');
    return res.status(400).json({
      success: false,
      message: 'Token di URL peta tidak diterima. Buka peta dari aplikasi versi terbaru.'
    });
  }
  const payload = appMapAuth(req, res);
  if (!payload) return;
  try {
    const type = req.query.type === 'voucher' ? 'voucher' : 'pppoe';
    // APK memuat halaman dengan header Authorization. Terbitkan
    // cookie HttpOnly berisi token TERBATAS peta 1 jam (bukan salinan
    // token API 30 hari) supaya POST form/fetch peta dan redirect
    // sesudah POST tidak pernah membawa token di query/HTML.
    // Secure otomatis saat HTTPS, SameSite=Strict, Path sempit.
    const headerToken = extractHeaderToken(req);
    if (headerToken) {
      const scoped = generateScopedApiToken({
        role: payload.role,
        username: payload.username,
        id: payload.id,
        techId: payload.techId,
        adminId: payload.adminId
      }, 'app_map', appMapCookie.APP_MAP_COOKIE_MAX_AGE_SEC * 1000);
      res.setHeader('Set-Cookie', appMapCookie.appMapCookieHeader(scoped, req, {
        forceSecure: getSetting('cookie_secure', false)
      }));
    }
    res.set('Cache-Control', 'private, no-store');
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
    let presence = null;
    try {
      const nocService = require('../services/nocService');
      const data = await nocService.getNocData(null);
      summary = (data.clients && data.clients.apVoucher) || summary;
      categories = (data.clients && data.clients.categories) || {};
      presence = data.clients && data.clients.customerPresence;
    } catch (_) {}
    // Audit 13 #33: outage ditempel SEBELUM sanitasi teknisi, agar
    // field outage ikut tersaring (bukan menempel sesudah bersih).
    try { apVoucherService.attachOutageHistory(summary); } catch (_) {}
    // Audit 24 #2: saring wilayah SEBELUM render/topology, dari
    // data mentah (wilayah ODP diturunkan dari semua pelanggan).
    // Presence teknisi disaring dari ringkasan AP mentah +
    // pelanggan wilayahnya saja (audit 22 #1 + wilayah).
    const areaFilter = appMapAreaFilter(payload);
    let rawCustomers = payload.role === 'tech'
      ? techMapPrivacy.safeTechMapCustomers(customerSvc.getAllCustomers())
      : appMapSafeCustomers(customerSvc.getAllCustomers());
    let odps = odpSvc.getAllOdps();
    if (payload.role === 'tech') {
      const scoped = techMapPrivacy.filterTechMapArea(
        { customers: rawCustomers, odps, apItems: summary.items || [] },
        areaFilter);
      presence = techMapPrivacy.safeTechCustomerPresence(
        presence, scoped.customers, summary);
      rawCustomers = scoped.customers;
      odps = scoped.odps;
      summary = techMapPrivacy.safeTechApSummary(areaFilter.isRestricted
        ? techMapPrivacy.recountTechApSummary(summary, scoped.apItems)
        : summary);
      categories = techMapPrivacy.stripMoneyKeys(areaFilter.isRestricted
        ? appMapAreaCategories(categories, scoped.customers, summary)
        : categories);
    } else {
      summary = appMapScrubSecrets(summary);
      categories = appMapScrubSecrets(categories);
    }
    const customers = topologySvc.matchOnuDistances(rawCustomers, onuRows)
      .map(c => ({ ...c,
        pppoeOnline: presence && presence.available
          ? (presence.onlineUsernames || []).includes(String(c.pppoe_username || '').trim().toLowerCase())
          : null,
        pppoeStatusAt: presence ? presence.at : null }));
    const aps = topologySvc.matchOnuDistances((summary.items || []).map(i => ({
      id: i.profileId || ('secret:' + i.secretName), location_name: i.locationName || i.displayName, display_name: i.displayName || i.locationName,
      secret_name: i.secretName, latitude: i.latitude, longitude: i.longitude,
      odp_id: i.odpId, ap_mode: i.apMode, cable_path: i.cablePath, status: i.status
    })), onuRows);
    const topology = topologySvc.buildLinks({ odps, aps, customers, ...slack });
    const common = {
      company, activePage: type === 'voucher' ? 'ap_voucher' : 'map',
      appMap: true, appMapType: type,
      appRole: payload.role,
      canEditTopology: payload.role === 'admin' || payload.role === 'root',
      canManageTopology: payload.role === 'admin' || payload.role === 'root',
      msg: null, sidebarSections: [], sidebarBottomNavItems: [],
      lang: res.locals.lang || 'id',
      t: res.locals.t || ((key, fallback) => fallback || key),
      session: req.session || {},
      // Audit37 integrasi: banner maintenance sidebar peta
      // aplikasi hanya admin/root; teknisi tidak menerima
      // alasan/nama backup restore.
      maintenance: (payload.role === 'admin' || payload.role === 'root')
        ? require('../services/moneyAudit35Service')
          .publicMaintenanceState(db)
        : { active: false },
      settings: techMapPrivacy.safeTechMapSettings(settings)
    };
    if (type === 'voucher') {
      // Audit 24 #2: daftar seller teknisi terbatas hanya seller
      // AP wilayahnya, bukan semua seller.
      let sellers = apVoucherService.sellers(
        { includePhone: payload.role !== 'tech' });
      if (areaFilter.isRestricted) {
        const sellerIds = new Set((summary.items || [])
          .map(i => Number(i.sellerAgentId)).filter(Boolean));
        sellers = sellers.filter(s => sellerIds.has(Number(s.id)));
      }
      return res.render('admin/ap_voucher', {
        ...common, title: 'Peta Voucher', summary, categories, topology,
        apAreas: (() => { try { return require('../services/areaService').getAllAreas(); } catch (_) { return []; } })(),
        apTechnicians: payload.role === 'tech' ? [] : apVoucherService.techniciansForTask(),
        apStockItems: payload.role === 'tech' ? [] : apVoucherService.stockItemsForTask(),
        apFocusSecret: '',
        sellers, odps,
        mapCustomers: customers.map(c => ({ id: c.id, name: c.name, status: c.status, pppoeOnline: c.pppoeOnline ?? null, lat: c.lat, lng: c.lng, odpId: c.odp_id, odpName: c.odp_name, pppoeUsername: c.pppoe_username, rxPower: c.rx_power ?? c.rxPower ?? null, onuDistanceM: c.onu_distance_m ?? null })),
        olts: oltSvc.getAllOlts().map(o => ({ id: o.id, name: o.name }))
      });
    }
    return res.render('admin/map', {
      ...common, title: 'Peta PPPoE', customers, odps,
      apItems: (summary.items || []).map(i => ({
        profileId: i.profileId, name: i.displayName || i.locationName || 'AP Voucher', secret: i.secretName,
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
          const strictBps = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0) ? v : null;
          const down = tr ? strictBps(tr.downloadBps) : null;
          const up = tr ? strictBps(tr.uploadBps) : null;
          if (down === null || up === null) return null;
          const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(2).replace('.', ',') + ' Mbps'
            : n > 0 ? Math.max(1, Math.round(n / 1000)) + ' Kbps' : '0 Mbps';
          return '↓ ' + fmt(down) + ' / ↑ ' + fmt(up); })()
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
router.post('/app/map/topology/connect', express.json(), appTopologyPost(true, req => {
  const topologySvc = require('../services/topologyService');
  topologySvc.connect((req.body || {}).child, (req.body || {}).parent || null, (req.body || {}).path);
  return topologySvc.buildLinks();
}));
router.post('/app/map/topology/path', express.json(), appTopologyPost(true, req => {
  const topologySvc = require('../services/topologyService');
  return { path: topologySvc.setPath((req.body || {}).child, (req.body || {}).path || []) };
}));
router.post('/app/map/topology/node', express.json(), appTopologyPost(true, req =>
  require('../services/topologyService').saveNode(req.body || {})));
router.post('/app/map/topology/node/:id/delete', express.json(), appTopologyPost(true, req => {
  require('../services/topologyService').deleteNode(Number(req.params.id)); return {};
}));
router.post('/app/map/topology/bulk-odp', express.json(), appTopologyPost(true, req => {
  const topologySvc = require('../services/topologyService');
  const count = topologySvc.bulkConnectOdp((req.body || {}).odpIds || [], (req.body || {}).parent || null);
  return { count, topology: topologySvc.buildLinks() };
}));
router.post('/app/map/topology/slack', express.json(), appTopologyPost(true, req => {
  const pct = Number((req.body || {}).slackPercent), meters = Number((req.body || {}).slackMeters);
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
function appMapFormError(req, res, type, e) {
  // Gagal simpan TIDAK redirect seolah sukses.
  const msg = String((e && e.message) || e || 'Gagal menyimpan')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return res.status(400).type('html').send(
    '<!doctype html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font-family:sans-serif;background:#0f172a;color:#fff;padding:24px">' +
    '<h2>Gagal menyimpan</h2><p>' + msg + '</p>' +
    '<p><a style="color:#93c5fd" href="/api/customer/app/map?type=' + type +
    '">Kembali ke peta</a></p></body>');
}
router.post('/app/map/odps', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  const body = req.body || {};
  try { require('../services/odpService').createOdp({ ...body, photo_path: '' }); } catch (e) { return appMapFormError(req, res, body.return_to === 'voucher' ? 'voucher' : 'pppoe', e); }
  return appMapRedirect(req, res, body.return_to === 'voucher' ? 'voucher' : 'pppoe');
});
router.post('/app/map/odps/:id/update', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  const body = req.body || {};
  try {
    const odpSvc = require('../services/odpService');
    const existing = odpSvc.getOdpById ? odpSvc.getOdpById(req.params.id) : null;
    // photo_path lama dipertahankan eksplisit; form peta tidak
    // mengupload foto baru (bridge memblokir file terpilih).
    odpSvc.updateOdp(req.params.id, { ...body, photo_path: (existing && existing.photo_path) || '' });
  } catch (e) { return appMapFormError(req, res, body.return_to === 'voucher' ? 'voucher' : 'pppoe', e); }
  return appMapRedirect(req, res, body.return_to === 'voucher' ? 'voucher' : 'pppoe');
});
router.post('/app/map/odps/:id/delete', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  const body = req.body || {};
  try { require('../services/odpService').deleteOdp(req.params.id); } catch (e) { return appMapFormError(req, res, body.return_to === 'voucher' ? 'voucher' : 'pppoe', e); }
  return appMapRedirect(req, res, body.return_to === 'voucher' ? 'voucher' : 'pppoe');
});
router.post('/app/map/ap-voucher/profile', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try {
    const body = req.body || {};
    require('../services/apVoucherService').saveProfile({
      routerKey: body.router_key, secretName: body.secret_name,
      locationName: body.location_name, sellerAgentId: body.seller_agent_id,
      latitude: body.latitude, longitude: body.longitude, notes: body.notes,
      apMode: body.ap_mode, ssidPppoe: body.ssid_pppoe,
      ssidVoucher: body.ssid_voucher, vlanPppoe: body.vlan_pppoe,
      vlanVoucher: body.vlan_voucher, odpId: body.odp_id,
      area: body.area, odpPort: body.odp_port,
      unused: body.is_unused === '1' || body.is_unused === 'on'
    });
  } catch (e) { return appMapFormError(req, res, 'voucher', e); }
  return appMapRedirect(req, res, 'voucher');
});

// Lingkup 3: Jadikan Pelanggan + Buat Tugas dari peta APK
// khusus Admin (sama web). Teknisi ditolak appMapAuth adminOnly.
router.post('/app/map/ap-voucher/convert', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try {
    const body = req.body || {};
    require('../services/apVoucherService').convertToCustomer({
      routerKey: body.router_key, secretName: body.secret_name,
      name: body.name, phone: body.phone, address: body.address,
      area: body.area, confirmed: body.confirm_convert === '1'
    });
  } catch (e) { return appMapFormError(req, res, 'voucher', e); }
  return appMapRedirect(req, res, 'voucher');
});
router.post('/app/map/ap-voucher/task', express.urlencoded({ extended: true }), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try {
    const body = req.body || {};
    require('../services/apVoucherService').createTaskFromAp({
      routerKey: body.router_key, secretName: body.secret_name,
      technicianId: body.technician_id, kind: body.kind,
      subject: body.subject, message: body.message,
      stockItemId: body.stock_item_id, stockQty: body.stock_qty,
      clientRequestId: body.client_request_id
    });
  } catch (e) { return appMapFormError(req, res, 'voucher', e); }
  return appMapRedirect(req, res, 'voucher');
});

// Ekspor ODP/AP dari peta APK: khusus Admin (sama web
// /admin/ap-voucher/export.csv). Bridge menulis ulang tautan ekspor
// ke sini; teknisi tetap ditolak appMapAuth adminOnly.
router.get('/app/map/ap-voucher/export.csv', async (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try {
    const nocService = require('../services/nocService');
    const odpSvc = require('../services/odpService');
    const data = await nocService.getNocData(null);
    const ap = (data.clients && data.clients.apVoucher) || { items: [] };
    // csvCell sama ekspor lain (audit putaran 23): formula sesudah
    // spasi/tab awal pun dinetralkan, angka murni tetap angka.
    const esc = v => {
      if (typeof v === 'number' && Number.isFinite(v)) return '"' + String(v) + '"';
      let t = String(v ?? '');
      const stripped = t.replace(/^[\s\t\r\n]+/, '');
      const isPlainNumber = /^-?\d+(\.\d+)?$/.test(stripped);
      if (!isPlainNumber && /^[=+\-@\t\r]/.test(stripped)) t = "'" + t;
      else if (/^[\t\r]/.test(t)) t = "'" + t;
      return '"' + t.replace(/"/g, '""') + '"';
    };
    const rows = [['jenis','nama','secret/status','seller','mode','ssid_pppoe','vlan_pppoe','ssid_voucher','vlan_voucher','odp','olt','pon','kapasitas','terpakai','sisa','latitude','longitude','induk_jenis','induk_id']];
    for (const o of odpSvc.getAllOdps()) rows.push([(o.node_kind==='odc'?'ODC':'ODP'),o.name,'','','','','','','','',o.olt_name||'',o.pon_port||'',o.port_capacity,o.used_count,o.remaining_ports,o.lat,o.lng,o.parent_type||'',o.parent_id||'']);
    for (const a of ap.items || []) rows.push(['AP',a.locationName||a.secretName,(a.secretName||'')+' / '+(a.status||''),a.sellerName||'',a.apModeLabel,a.ssidPppoe||'',a.vlanPppoe||'',a.ssidVoucher||'',a.vlanVoucher||'',a.odpName||'','','','','','',a.latitude??'',a.longitude??'','odp',a.odpId||'']);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="odp-ap-voucher.csv"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send('\ufeff' + rows.map(r => r.map(esc).join(',')).join('\n'));
  } catch (e) { res.status(500).send('Ekspor belum bisa dibuat.'); }
});

// Refresh status peta di APK (bridge menulis ulang
// /admin/api/ap-voucher/summary ke sini): auth sama persis peta
// aplikasi (token staf penuh di header ATAU cookie app_map),
// teknisi wajib absen masuk dan hanya menerima ringkasan aman
// (tanpa nominal penjualan, tanpa secret/password AP asli —
// kunci buram ap-<id> sama dengan render awal agar refresh
// cocok dengan marker). Bentuk data sama endpoint web admin:
// { success, data: { apVoucher, categories, customerPresence,
// timestamp } } yang dibaca map.ejs + ap_voucher.ejs.
router.get('/app/map/ap-voucher/summary', async (req, res) => {
  const payload = appMapAuth(req, res);
  if (!payload) return;
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    let apVoucher = data.clients ? data.clients.apVoucher : null;
    try { require('../services/apVoucherService').attachOutageHistory(apVoucher); } catch (_) {}
    let categories = data.clients ? data.clients.categories : null;
    let customerPresence = data.clients
      ? (data.clients.customerPresence || null) : null;
    if (payload.role === 'tech') {
      // Audit 22 #1: presence mentah berisi nama secret AP (sesi
      // PPPoE AP bukan pelanggan). Saring SEBELUM ringkasan AP
      // diburamkan, hanya username pelanggan terdaftar yang
      // dikirim; nama AP dibuang eksplisit. Audit 24 #2: teknisi
      // terbatas hanya presence + AP wilayah tugasnya (wilayah
      // AP diturunkan dari pelanggan ODP-nya), total dihitung
      // ulang dari item lolos; tanpa batas tetap semua.
      const areaFilter = appMapAreaFilter(payload);
      const allCustomers = db.prepare(
        `SELECT pppoe_username, area, odp_id, status FROM customers`
      ).all();
      const scoped = techMapPrivacy.filterTechMapArea(
        { customers: allCustomers, odps: [],
          apItems: (apVoucher && apVoucher.items) || [] },
        areaFilter);
      customerPresence = techMapPrivacy.safeTechCustomerPresence(
        customerPresence, scoped.customers, apVoucher);
      apVoucher = techMapPrivacy.safeTechApSummary(
        areaFilter.isRestricted && apVoucher
          ? techMapPrivacy.recountTechApSummary(apVoucher, scoped.apItems)
          : apVoucher);
      categories = techMapPrivacy.stripMoneyKeys(areaFilter.isRestricted
        ? appMapAreaCategories(categories, scoped.customers, apVoucher)
        : categories);
    } else {
      apVoucher = appMapScrubSecrets(apVoucher);
      categories = appMapScrubSecrets(categories);
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, data: {
      apVoucher,
      categories,
      customerPresence,
      timestamp: data.timestamp || null,
      stale: Boolean(data.stale),
      ageMs: data.ageMs ?? null,
      staleLabel: data.staleLabel || null
    }});
  } catch (e) {
    res.status(500).json({ success: false, message: 'Data AP voucher belum terbaca.' });
  }
});

// Simpan titik belok kabel pelanggan dari peta APK: khusus Admin
// (sama web /admin/api/customers/:id/cable-path), bridge menulis
// ulang fetch map.ejs ke sini. Teknisi hanya melihat.
router.post('/app/map/customers/:id/cable-path', express.json(), (req, res) => {
  if (!appMapAuth(req, res, true)) return;
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error('ID pelanggan tidak valid');
    customerSvc.updateCustomerCablePath(id, req.body ? req.body.path : null);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Traffic PPPoE satu pelanggan untuk popup peta APK (bridge
// menulis ulang /admin/api/customers/:id/pppoe-traffic ke sini).
// Admin + teknisi (sudah absen, ditegakkan appMapAuth); hanya
// angka traffic sesi, tanpa password/secret. Semantik sama web:
// monitor-traffic bila ada, selain itu delta byte antar panggilan
// (panggilan pertama = warmup "Mengukur", bukan angka karangan).
const appMapTrafficSamples = new Map();
function appMapTrafficField(row, keys) {
  for (const k of keys) {
    if (row && row[k] !== undefined && row[k] !== null && row[k] !== '') return row[k];
  }
  return null;
}
router.get('/app/map/customers/:id/pppoe-traffic', async (req, res) => {
  const payload = appMapAuth(req, res);
  if (!payload) return;
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId) || customerId <= 0) {
    return res.status(400).json({ ok: false, error: 'invalid_customer' });
  }
  const customer = customerSvc.getCustomerById(customerId);
  if (!customer) return res.status(404).json({ ok: false, error: 'not_found' });
  // Audit 24 #2 sapu kelas sama: popup traffic pelanggan luar
  // wilayah teknisi terbatas ditolak, sama saring peta.
  const trafficAreaFilter = appMapAreaFilter(payload);
  if (trafficAreaFilter.isRestricted &&
      !trafficAreaFilter.areas.includes(
        techSvc.normalizeAreaName(customer.area))) {
    return res.status(403).json({ ok: false, error: 'outside_area' });
  }
  const routerId = customer.router_id ? Number(customer.router_id) : null;
  const username = String(customer.pppoe_username || '').trim();
  res.set('Cache-Control', 'private, no-store');
  if (!routerId || !username) {
    return res.json({ ok: true, available: false, online: false,
      rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
  }
  let conn = null;
  try {
    conn = await mikrotikService.getConnection(routerId);
    const sessions = await conn.client.menu('/ppp/active').where('name', username).get();
    if (!sessions || sessions.length === 0) {
      return res.json({ ok: true, available: true, online: false,
        rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
    }
    const s = sessions[0];
    let iface = appMapTrafficField(s, ['interface', 'interface-name', 'interfaceName', 'ifname', 'if-name', 'pppInterface']);
    const uptime = appMapTrafficField(s, ['uptime']);
    if (!iface) {
      try {
        const rows = await conn.client.menu('/interface/pppoe-server').where('user', username).get();
        const hit = (Array.isArray(rows) ? rows : [])
          .find(r => String(r.user || '').trim() === username);
        iface = hit ? appMapTrafficField(hit, ['name']) : null;
      } catch (_) {}
    }
    if (iface) {
      // monitor-traffic lewat perintah menu yang sama dengan web
      // (call/command/run, mana yang disediakan klien RouterOS).
      try {
        const menu = conn.client.menu('/interface');
        let mt = null;
        const invoke = menu && (menu.call || menu.command || menu.run);
        if (typeof invoke === 'function') {
          const raw = await invoke.call(menu, 'monitor-traffic', { interface: iface, once: '' });
          mt = Array.isArray(raw) ? raw[0] : raw;
        }
        const rxBps = Number(appMapTrafficField(mt, ['rxBitsPerSecond', 'rx-bits-per-second']));
        const txBps = Number(appMapTrafficField(mt, ['txBitsPerSecond', 'tx-bits-per-second']));
        if (Number.isFinite(rxBps) && Number.isFinite(txBps) && rxBps >= 0 && txBps >= 0 &&
            rxBps <= 100e9 && txBps <= 100e9 && (rxBps || txBps)) {
          return res.json({ ok: true, available: true, online: true, uptime,
            source: 'monitor-traffic',
            rxMbps: rxBps / 1e6, txMbps: txBps / 1e6,
            downloadMbps: txBps / 1e6, uploadMbps: rxBps / 1e6 });
        }
      } catch (_) {}
    }
    let rxBytes = Number(appMapTrafficField(s, ['bytesIn', 'bytes-in', 'bytes_in']));
    let txBytes = Number(appMapTrafficField(s, ['bytesOut', 'bytes-out', 'bytes_out']));
    if (iface && (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes))) {
      try {
        const rows = await conn.client.menu('/interface').where('name', iface).get();
        const row = Array.isArray(rows) ? rows[0] : null;
        if (row) {
          rxBytes = Number(appMapTrafficField(row, ['rxByte', 'rx-byte', 'rx-bytes', 'rxBytes']));
          txBytes = Number(appMapTrafficField(row, ['txByte', 'tx-byte', 'tx-bytes', 'txBytes']));
        }
      } catch (_) {}
    }
    if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes) ||
        rxBytes < 0 || txBytes < 0 || rxBytes > Number.MAX_SAFE_INTEGER ||
        txBytes > Number.MAX_SAFE_INTEGER) {
      return res.json({ ok: true, available: true, online: true, warmup: true,
        uptime, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
    }
    const now = Date.now();
    for (const [k, v] of appMapTrafficSamples) {
      if (!v || now - v.t > 10 * 60 * 1000) appMapTrafficSamples.delete(k);
    }
    while (appMapTrafficSamples.size >= 500) {
      const oldest = appMapTrafficSamples.keys().next().value;
      if (oldest === undefined) break;
      appMapTrafficSamples.delete(oldest);
    }
    // Sampel per klien (audit 13 #37): dua HP/popup tidak saling
    // mengacaukan delta. Kunci = aktor + router + username.
    const actorKey = `${payload.role}:${payload.techId || payload.adminId || payload.id || payload.username || 'anon'}`;
    const key = `${actorKey}:${routerId}:${username}`;
    const prev = appMapTrafficSamples.get(key);
    if (!prev || rxBytes < prev.rxBytes || txBytes < prev.txBytes) {
      appMapTrafficSamples.set(key, { t: now, rxBytes, txBytes });
      return res.json({ ok: true, available: true, online: true, warmup: true,
        uptime, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
    }
    if (now - prev.t < 900) {
      // Terlalu rapat: jangan timpa sampel, rate dari dt sangat
      // kecil akan menggelembung palsu.
      return res.json({ ok: true, available: true, online: true, warmup: true,
        uptime, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
    }
    appMapTrafficSamples.set(key, { t: now, rxBytes, txBytes });
    const dtSec = (now - prev.t) / 1000;
    const rxMbps = ((rxBytes - prev.rxBytes) * 8) / dtSec / 1e6;
    const txMbps = ((txBytes - prev.txBytes) * 8) / dtSec / 1e6;
    if (!Number.isFinite(rxMbps) || !Number.isFinite(txMbps) ||
        rxMbps < 0 || txMbps < 0 || rxMbps > 100000 || txMbps > 100000) {
      return res.json({ ok: true, available: true, online: true, warmup: true,
        uptime, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
    }
    return res.json({ ok: true, available: true, online: true, uptime,
      rxMbps, txMbps, downloadMbps: txMbps, uploadMbps: rxMbps });
  } catch (e) {
    return res.json({ ok: false, error: 'traffic_belum_terbaca' });
  } finally {
    if (conn && conn.api) { try { await conn.api.close(); } catch (_) {} }
  }
});

router.get('/app/map/data', requireTechApiAuth, requireTechCheckedIn, (req, res) => {
  try {
    // Audit 24 #2: teknisi terbatas hanya pelanggan wilayahnya
    // + ODP seperlunya wilayah (termasuk rantai induknya);
    // teknisi tanpa batas dan Admin/root tetap semua.
    const odpSvc = require('../services/odpService');
    const areaFilter = appMapAreaFilter(req.tech);
    const scoped = techMapPrivacy.filterTechMapArea({
      customers: techMapPrivacy.safeTechMapCustomers(
        customerSvc.getAllCustomers() || []),
      odps: odpSvc.getAllOdps(),
      apItems: []
    }, areaFilter);
    res.json({
      success: true,
      customers: scoped.customers || [],
      odps: scoped.odps || []
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: PENGATURAN SISTEM ─────────────────────────────────────────
// Endpoint ini khusus Admin utama: webhook_secret + voice_api_token
// disinkronkan ke APK admin agar listener/voice tidak memakai secret
// basi. Token Telegram/payload QRIS tetap tidak dikirim. Simpan lewat
// settingsManager.saveSettings + validasi settingsValidator, bukan
// tulis settings.json langsung (cache/watcher tetap sinkron).
// Secret webhook EFEKTIF sama dengan yang diterima endpoint
// payment-notif: settings, atau env MY_WEBHOOK_SECRET bila
// settings kosong. Dulu secret env-only tidak pernah sampai
// ke APK sehingga listener tidak bisa sinkron. Hanya dipakai
// payload admin utama (requireAdminOnlyApiAuth) dan uji
// webhook admin utama; tidak ditulis ke log.
function effectiveWebhookSecret(settings) {
  const fromSettings = String(settings?.webhook_secret || '').trim();
  return fromSettings || String(process.env.MY_WEBHOOK_SECRET || '').trim();
}
function adminSettingsPayload() {
  const s = getSettingsWithCache();
  const webhookSecret = effectiveWebhookSecret(s);
  const backupSvc = require('../services/backupService');
  // Nilai hilang/rusak = null (belum terbaca), bukan default yang
  // siap disimpan ulang menimpa pengaturan asli.
  const bool = (v) => (v === undefined || v === null || v === '')
    ? null : backupSvc.parseBooleanSetting(v, null);
  let waGuardPaused = false;
  try {
    const v = db.getAppSetting('wa_guard_paused', 0);
    waGuardPaused = require('../utils/backupSchedule').parseBooleanSetting(v, false);
  } catch (_) {}
  const waSendPaused = bool(s.wa_send_paused, false);
  let autoBackup = null;
  try { autoBackup = backupSvc.getAutoBackupStatus(); } catch (_) {}
  // Audit35 integrasi: banner maintenance APK. Endpoint ini
  // khusus admin utama (requireAdminOnlyApiAuth), bukan publik.
  const maintenance35 = require('../services/moneyAudit35Service')
    .publicMaintenanceState(db);
  return {
    company_header: s.company_header || '', company_subheader: s.company_subheader || '',
    company_phone: s.company_phone || '', company_address: s.company_address || '',
    company_email: s.company_email || '',
    server_port: customerSvc.strictPositiveId(s.server_port) || null,
    timezone: (typeof s.timezone === 'string' && s.timezone.trim()) ? s.timezone.trim() : null,
    public_base_url: s.public_base_url || '',
    payment_gateway: s.payment_gateway || '', qris_enabled: bool(s.qris_enabled),
    qris_static_enabled: bool(s.qris_static_enabled),
    whatsapp_enabled: bool(s.whatsapp_enabled),
    telegram_enabled: bool(s.telegram_enabled),
    telegram_admin_id: s.telegram_admin_id || '',
    telegram_configured: Boolean(String(s.telegram_bot_token || '').trim()),
    telegram_notify_outage_enabled: bool(s.telegram_notify_outage_enabled),
    telegram_notify_bruteforce_enabled: bool(s.telegram_notify_bruteforce_enabled),
    radius_enabled: bool(s.radius_enabled),
    multi_router_mode: require('../utils/moneyStatus')
      .normalizeBooleanSetting('multi_router_mode',
        s.multi_router_mode || 'disabled').value || 'disabled',
    hotspot_dns: s.hotspot_dns || '',
    whatsapp_broadcast_delay: getBroadcastDelaySeconds(),
    broadcast_delay: getBroadcastDelaySeconds(),
    auto_isolate_enabled: bool(s.auto_isolate_enabled),
    isolir_day: customerSvc.strictIsolateDay(s.isolir_day),
    portal_banner_enabled: bool(s.portal_banner_enabled),
    portal_banner_type: s.portal_banner_type || '',
    portal_banner_text: s.portal_banner_text || '',
    portal_network_status: s.portal_network_status || '',
    portal_network_status_text: s.portal_network_status_text || '',
    auto_backup_enabled: bool(s.auto_backup_enabled),
    auto_backup_schedule: (typeof s.auto_backup_schedule === 'string' && s.auto_backup_schedule.trim())
      ? s.auto_backup_schedule.trim() : null,
    autoBackup,
    attendance_geofencing: bool(s.attendance_geofencing),
    attendance_radius: s.attendance_radius ?? null,
    office_lat: s.office_lat ?? null,
    office_lng: s.office_lng ?? null,
    tech_task_geofence_enabled: bool(s.tech_task_geofence_enabled),
    tech_task_geofence_radius_m: s.tech_task_geofence_radius_m ?? null,
    tech_task_geofence_confirm_minutes:
      s.tech_task_geofence_confirm_minutes ?? null,
    morning_briefing_enabled: bool(s.morning_briefing_enabled),
    hourly_report_enabled: bool(s.hourly_report_enabled),
    tech_daily_admin_report_enabled:
      bool(s.tech_daily_admin_report_enabled),
    tech_daily_admin_report_time: s.tech_daily_admin_report_time ?? null,
    wa_guard_paused: waGuardPaused,
    wa_send_paused: waSendPaused,
    pause: { waGuardPaused, waSendPaused, paused: waGuardPaused || waSendPaused },
    maintenance: maintenance35,
    moneyMaintenance: maintenance35,
    webhook_configured: Boolean(webhookSecret),
    webhook_secret: webhookSecret,
    voice_api_token: String(s.voice_api_token || '')
  };
}

// Audit37 integrasi: status maintenance untuk banner APK
// admin+kasir (settings khusus admin utama berisi secret,
// kasir dulu tidak pernah melihat banner padahal uang ditolak).
// Hanya status publik maintenance, tanpa pengaturan/secret.
router.get('/app/admin/maintenance', requireAdminApiAuth, (req, res) => {
  const maintenance = require('../services/moneyAudit35Service')
    .publicMaintenanceState(db);
  res.json({ success: true, data: { maintenance,
    moneyMaintenance: maintenance }, maintenance,
    moneyMaintenance: maintenance });
});

router.get('/app/admin/settings', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: adminSettingsPayload() });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/settings/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    require('../services/moneyAudit34Service').assertNotMaintenance(db, 'perubahan pengaturan');
    const body = req.body || {};
    const backupSvc = require('../services/backupService');
    // Audit43 #6: satu definisi boolean settings (ya/tidak/
    // aktif/nonaktif/on/off sama web); asing = null = ditolak.
    const parseBool = (v) => require('../utils/moneyStatus')
      .parseMoneyBoolean(v);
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
    if (updates.qris_static_payload) {
      // Payload QRIS dari API hanya bila terbukti EMV/QRIS sah
      // (TLV terbaca + CRC cocok); selain itu ditolak, lama tetap.
      const payload = qrisUtil.validateQrisPayload(updates.qris_static_payload);
      if (!payload) {
        return res.status(400).json({ success: false,
          message: 'qris_static_payload tidak terbaca sebagai payload QRIS sah. Pengaturan lama tidak diubah.' });
      }
      updates.qris_static_payload = payload;
    }
    if (updates.telegram_admin_id && !/^\d+$/.test(updates.telegram_admin_id)) {
      return res.status(400).json({ success: false, message: 'telegram_admin_id harus angka' });
    }
    // Boolean tersimpan boolean (sama web); qris/auto-isolir tetap
    // '1'/'0' seperti format lama APK/server.
    for (const key of ['telegram_enabled', 'telegram_notify_outage_enabled',
      'telegram_notify_bruteforce_enabled', 'portal_banner_enabled',
      'auto_backup_enabled', 'wa_send_paused', 'qris_static_enabled',
      'attendance_geofencing', 'tech_task_geofence_enabled',
      'morning_briefing_enabled', 'hourly_report_enabled',
      'tech_daily_admin_report_enabled']) {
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
    // v194 geofence/briefing: rentang sama web admin.
    for (const [geoKey, geoMin, geoMax, geoLabel] of [
      ['tech_task_geofence_radius_m', 50, 5000, 'Radius Area Tugas teknisi'],
      ['tech_task_geofence_confirm_minutes', 1, 60,
        'Lama konfirmasi keluar area tugas'],
      ['attendance_radius', 10, 5000, 'Radius absensi kantor']
    ]) {
      if (body[geoKey] === undefined) continue;
      const rawGeo = String(body[geoKey]).trim();
      const geoVal = /^\d+$/.test(rawGeo) ? Number(rawGeo) : NaN;
      if (!Number.isInteger(geoVal) || geoVal < geoMin || geoVal > geoMax) {
        return res.status(400).json({ success: false,
          message: geoLabel + ' harus angka bulat ' + geoMin + '-' + geoMax +
            '. Pengaturan lama tidak diubah.' });
      }
      updates[geoKey] = geoVal;
    }
    for (const [coordKey, coordMin, coordMax, coordLabel] of [
      ['office_lat', -90, 90, 'Lintang kantor'],
      ['office_lng', -180, 180, 'Bujur kantor']
    ]) {
      if (body[coordKey] === undefined) continue;
      const rawCoord = String(body[coordKey]).trim();
      const coordVal = rawCoord === '' ? '' : Number(rawCoord);
      if (coordVal !== '' && (!Number.isFinite(coordVal) ||
          coordVal < coordMin || coordVal > coordMax)) {
        return res.status(400).json({ success: false,
          message: coordLabel + ' harus angka ' + coordMin + ' sampai ' +
            coordMax + '. Pengaturan lama tidak diubah.' });
      }
      updates[coordKey] = coordVal === '' ? '' : String(coordVal);
    }
    if (body.tech_daily_admin_report_time !== undefined) {
      const reportTime = String(body.tech_daily_admin_report_time).trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(reportTime)) {
        return res.status(400).json({ success: false,
          message: 'Jam laporan harian teknisi harus format HH:MM. Pengaturan lama tidak diubah.' });
      }
      updates.tech_daily_admin_report_time = reportTime;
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
      const day = customerSvc.strictIsolateDay(body.isolir_day);
      if (day === null) {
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
    // Pause darurat WA: app setting DB (sama web), bukan
    // settings.json. Audit34 integrasi: JANGAN disimpan sebelum
    // validasi+konfirmasi lolos (ditolak = tidak berubah).
    let pauseChanged = false;
    let pauseValue = null;
    if (body.wa_guard_paused !== undefined) {
      pauseValue = parseBool(body.wa_guard_paused);
      if (pauseValue === null) {
        return res.status(400).json({ success: false, message: 'wa_guard_paused harus boolean' });
      }
      const curPause = db.getAppSetting('wa_guard_paused', 0);
      const curPaused = require('../utils/backupSchedule').parseBooleanSetting(curPause, false); // Audit44 #1
      pauseChanged = curPaused !== pauseValue;
    }
    // webhook_secret/token rahasia tidak diterima dari APK.
    const ignored = ['webhook_secret', 'telegram_bot_token', 'voice_api_token']
      .filter(k => body[k] !== undefined);
    const { validateSettings } = require('../config/settingsValidator');
    const validation = validateSettings(updates);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.errors.join('; '), errors: validation.errors });
    }
    // Audit35 T8: telegram_admin_id/public_base_url/hotspot_dns/
    // telegram_enabled/auto_isolate/whatsapp_enabled/delay/isolir_day
    // ikut konfirmasi+audit nama kunci (boolean dinormalisasi).
    const moneyKeys = require('../services/moneyAudit35Service')
      .changedSensitiveSettings35(updates, getSettingsWithCache());
    if (pauseChanged) moneyKeys.push('wa_guard_paused');
    if (moneyKeys.length && !['1','true','on','yes'].includes(
        String(body.confirm_money_settings || '').toLowerCase())) {
      return res.status(409).json({ success: false,
        message: 'Perubahan pengaturan pembayaran (' + moneyKeys.join(', ') + ') wajib konfirmasi confirm_money_settings=1.' });
    }
    const changed = Object.keys(updates).length + (pauseChanged ? 1 : 0);
    if (Object.keys(updates).length && !saveSettings(updates)) {
      return res.status(500).json({ success: false, message: 'Gagal menyimpan pengaturan' });
    }
    if (pauseChanged) {
      if (!db.saveAppSetting('wa_guard_paused', pauseValue ? 1 : 0)) {
        return res.status(500).json({ success: false, message: 'Gagal menyimpan status pause WA' });
      }
      if (pauseValue) {
        try { require('../utils/waGuard').invalidatePendingAutomatic('pause darurat WA via APK'); } catch (_) {}
      }
    }
    if (moneyKeys.length) {
      try { auditTrail.logAuditTrail({ action: 'MONEY_SETTINGS_CHANGE', entity_type: 'settings',
        entity_id: 'payment', actor_type: 'admin',
        actor_id: String(req.admin?.id || req.admin?.username || ''),
        actor_name: req.admin?.name || req.admin?.username || 'Admin',
        details: { keys: moneyKeys, source: 'api' },
        ip_address: req.ip || '', user_agent: req.headers['user-agent'] || '' }); } catch (_) {}
    }
    if (updates.auto_backup_enabled !== undefined || updates.auto_backup_schedule !== undefined) {
      try { backupSvc.scheduleAutoBackup(); } catch (_) {}
    }
    // Audit36 #15: hidupkan/matikan polling Telegram dari APK
    // sama seperti web, tanpa menunggu restart.
    if (updates.telegram_enabled !== undefined) {
      try { require('../services/telegramBot').initTelegram(); } catch (_) {}
    }
    res.json({
      success: true,
      message: `${changed} pengaturan berhasil diperbarui`,
      changed, ignored,
      data: adminSettingsPayload()
    });
  } catch (e) {
    res.status(e.maintenance ? 503 : (e.statusCode || 500))
      .json({ success: false, maintenance: Boolean(e.maintenance), message: e.message });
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
    const secret = effectiveWebhookSecret(s);
    // Uji nyata: tabel log webhook bisa dibaca + secret terisi +
    // gateway terkonfigurasi. Tidak ada = gagal jujur, bukan
    // "berhasil" palsu. Tidak mengubah logika matching pembayaran.
    let logReadable = false;
    let lastLogAt = null;
    try {
      const row = db.prepare(
        'SELECT created_at FROM webhook_payment_notifs ORDER BY id DESC LIMIT 1').get();
      logReadable = true;
      lastLogAt = row ? row.created_at : null;
    } catch (_) { logReadable = false; }
    const gateway = String(s.payment_gateway || '').trim();
    const checks = {
      secret_configured: Boolean(secret),
      gateway_configured: Boolean(gateway),
      log_table_readable: logReadable,
      last_log_at: lastLogAt
    };
    const ok = checks.secret_configured && checks.log_table_readable;
    res.status(ok ? 200 : 503).json({
      success: ok,
      message: ok
        ? 'Webhook siap: secret terisi dan tabel log terbaca' +
          (gateway ? ' (gateway ' + gateway + ').' : ' (gateway belum dipilih).')
        : 'Webhook BELUM siap: ' +
          (!checks.secret_configured ? 'secret belum diisi. ' : '') +
          (!checks.log_table_readable ? 'tabel log webhook tidak terbaca. ' : '') +
          'Periksa pengaturan sebelum mengandalkan notifikasi pembayaran.',
      server_time: new Date().toISOString(),
      ...checks
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: TEKNISI ──────────────────────────────────────────────────
router.get('/app/admin/technicians', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, password, phone, area, is_active, created_at FROM technicians ORDER BY id DESC`).all() || [];
    res.json({ success: true, data: withAdminPasswordDisplayApi(rows, req) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GPS real-time teknisi: khusus admin utama, kasir tidak boleh memantau.
router.get('/app/admin/technicians/live-locations', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    // Payload tampilan ramping yang sama dengan web admin: field yang
    // dibaca APK dipertahankan, nomor/alamat/koordinat mentah tidak ikut.
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: techLocations.listLiveDisplay(), generated_at: new Date().toISOString() });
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
    const rows = db.prepare(`SELECT id, name, username, password, phone, is_active, created_at FROM cashiers ORDER BY id DESC`).all() || [];
    res.json({ success: true, data: withAdminPasswordDisplayApi(rows, req) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: KOLEKTOR ─────────────────────────────────────────────────
router.get('/app/admin/collectors', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, password, phone, area, is_active, created_at FROM collectors ORDER BY id DESC`).all() || [];
    res.json({ success: true, data: withAdminPasswordDisplayApi(rows, req) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ─── ADMIN NATIVE: AGEN ─────────────────────────────────────────────────────
router.get('/app/admin/agents', requireAdminApiAuth, (req, res) => {
  try {
    const rows = db.prepare(`SELECT id, name, username, password, phone, balance, is_active, created_at FROM agents ORDER BY id DESC`).all() || [];
    const balanceReconciliation = agentSvc.sellerBalanceReconciliation();
    const balanceByAgent = new Map((balanceReconciliation.sellers || [])
      .map(x => [Number(x.agentId), x]));
    // Kasir memakai daftar ini hanya untuk spinner seller voucher:
    // saldo & telepon seller khusus Admin.
    // Kasir tidak lagi memilih seller: daftar seller khusus Admin.
    // password_display utuh khusus admin utama; kasir daftar
    // kosong dan helper pun tidak memberi fieldnya ke non-admin.
    const data = req.admin?.role === 'cashier' ? []
      : withAdminPasswordDisplayApi(rows, req).map(r => ({
      ...r,
      balance_reconciliation: balanceByAgent.get(Number(r.id)) || null,
      ledger_balance: balanceByAgent.get(Number(r.id))?.ledgerBalance ?? null,
      balance_difference: balanceByAgent.get(Number(r.id))?.difference ?? null
    }));
    res.json({ success: true, data,
      balanceReconciliation: req.admin?.role === 'cashier'
        ? null : balanceReconciliation });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/app/admin/agents/topup', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  const idemKey = requireIdemKey(req, res);
  if (!idemKey) return;
  const idemScope = idemKey ? 'api-agent-topup:' + (req.admin?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    const { agentId, amount, note } = req.body || {};
    const aid = customerSvc.strictPositiveId(agentId);
    const gate = moneyPolicy.validateSellerTopup({ role: apiRole(req), amount });
    if (aid === null || !gate.ok) {
      return res.status(400).json({ success: false, message: gate.ok ? 'ID Agen wajib angka bulat positif' : gate.message });
    }
    const amt = gate.amount;
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, aid + ':' + amt + ':' + String(note || '').trim());
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Topup ini sedang diproses. Saldo tidak ditambah dua kali.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form topup berubah. Muat ulang lalu coba lagi.' });
    }
    const actorName = req.admin?.name || req.admin?.username || 'Admin';
    // Sama web: ledger agent_transactions + notifikasi pembayaran
    // (WA admin+Telegram+aplikasi, WA seller) + validasi di service.
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    const result = agentSvc.topupAgent(aid, amt, String(note || '').trim(), actorName);
    idemEffectDone = true;
    const agent = db.prepare('SELECT name, balance FROM agents WHERE id = ?').get(aid);
    const payload = {
      success: true,
      message: `Saldo agen "${agent?.name}" berhasil ditambah Rp ${amt.toLocaleString('id-ID')}. Saldo baru: Rp ${result.after.toLocaleString('id-ID')}`,
      data: {
        agentId: aid, agentName: agent?.name || null, amount: amt,
        before: result.before, after: result.after,
        balance: result.after, txId: result.txId
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) return res.json({ success: true, message: 'Topup sudah diproses. Jangan ulangi; periksa riwayat saldo.' });
    if (idemScope) {
      if (definiteNoEffectError(e)) {
        moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
      } else moneyIdemStore.release(idemScope);
    }
    const status = /tidak ditemukan/i.test(e.message) ? 404
      : /tidak valid/i.test(e.message) ? 400 : 500;
    res.status(status).json({ success: false, message: e.message });
  }
});

router.post('/app/admin/customers/topup', requireAdminApiAuth, async (req, res) => {
  const idemKey = requireIdemKey(req, res);
  if (!idemKey) return;
  const idemScope = idemKey ? 'api-customer-balance:' + apiRole(req) + ':' + (req.admin?.id || '') + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    const { customerId, amount, actionType, note, sendWhatsApp } = req.body || {};
    const cid = customerSvc.strictPositiveId(customerId);
    const gate = moneyPolicy.validateCustomerBalanceAction({
      role: apiRole(req), action: actionType || 'add', amount
    });
    if (cid === null || !gate.ok) {
      return res.status(400).json({ success: false, message: gate.ok ? 'ID Pelanggan wajib angka bulat positif.' : gate.message });
    }
    const amt = gate.amount;
    const action = gate.action;
    const actorName = isCashierApi(req)
      ? 'Kasir ' + (req.admin?.name || req.admin?.username || '')
      : (req.admin?.name || req.admin?.username || 'Admin');
    if (sendWhatsApp !== undefined && typeof sendWhatsApp !== 'boolean') {
      return res.status(400).json({ success: false, message: 'sendWhatsApp wajib boolean true/false.' });
    }
    if (note !== undefined && note !== null && typeof note !== 'string') {
      return res.status(400).json({ success: false, message: 'Keterangan wajib teks.' });
    }
    const sendWa = sendWhatsApp !== false;
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, cid + ':' + action + ':' + amt + ':' + String(note || '').trim() + ':' + (sendWa ? 'wa' : 'nowa'));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Perubahan saldo ini sedang diproses. Saldo tidak diubah dua kali.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form saldo berubah. Muat ulang lalu coba lagi.' });
    }
    const cashierReserveKey = isCashierApi(req) && action === 'add'
      ? 'cashier-balance:' + idemScope : null;
    if (cashierReserveKey) {
      try {
        require('../services/moneyAudit32Service').reserveCashierMoney(db, {
          cashierKey: String(req.admin?.cashierId || req.admin?.id || actorName),
          kind: 'customer_balance', amount: amt, entityType: 'customer', entityId: cid,
          dedupeKey: cashierReserveKey, note: actorName });
      } catch (limitErr) {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'batas harian saldo kasir');
        return res.status(429).json({ success: false, message: limitErr.message });
      }
    }
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    let result;
    try {
      result = await customerSvc.topupCustomerBalance(cid, amt, note, actorName, action, sendWa);
    } catch (topupErr) {
      if (cashierReserveKey && definiteNoEffectError(topupErr)) {
        try { require('../services/moneyAudit32Service')
          .releaseCashierReservation(db, cashierReserveKey, true); } catch (_) {}
      }
      throw topupErr;
    }
    if (cashierReserveKey) {
      try { require('../services/moneyAudit32Service')
        .confirmCashierReservation(db, cashierReserveKey); } catch (_) {}
    }
    idemEffectDone = true;
    const actionText = action === 'deduct' ? 'dipotong' : 'ditambahkan';

    const payload = {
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
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) return res.json({ success: true, message: 'Saldo sudah diubah. Jangan ulangi; periksa riwayat saldo.' });
    if (idemScope) {
      if (definiteNoEffectError(e)) {
        moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
      } else moneyIdemStore.release(idemScope);
    }
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── ADMIN NATIVE: APPROVAL PEMBAYARAN KOLEKTOR ─────────────────────────────
router.get('/app/admin/collector-payments', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    // v194: pagination server + filter status; pending selalu di
    // atas agar tidak terkubur riwayat yang sudah diputuskan.
    const pgCol = v194Page(req, 50, 200);
    const statusCol = String(req.query.status || '').trim().toLowerCase();
    const statusWhere = ['pending', 'approved', 'rejected'].includes(statusCol)
      ? "WHERE LOWER(TRIM(COALESCE(cp.status, ''))) = ?" : '';
    const statusParams = statusWhere ? [statusCol] : [];
    const rows = db.prepare(`
      SELECT cp.*, c.name as customer_name, c.phone as customer_phone,
             col.name as collector_name,
             i.amount as invoice_amount, i.status as invoice_status,
             i.customer_id as invoice_customer_id,
             i.period_month, i.period_year
      FROM collector_payment_requests cp
      LEFT JOIN customers c ON c.id = cp.customer_id
      LEFT JOIN collectors col ON col.id = cp.collector_id
      LEFT JOIN invoices i ON i.id = cp.invoice_id
      ${statusWhere}
      ORDER BY CASE WHEN LOWER(TRIM(COALESCE(cp.status, ''))) = 'pending'
                 THEN 0 ELSE 1 END, cp.id DESC
      LIMIT ? OFFSET ?
    `).all(...statusParams, pgCol.pageSize, pgCol.offset) || [];
    // pendingCount = total pending asli, bukan hanya dalam 50 baris.
    const pending = Number(db.prepare(
      "SELECT COUNT(*) AS c FROM collector_payment_requests WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending'"
    ).get()?.c || 0);
    const total = Number(db.prepare(
      `SELECT COUNT(*) AS c FROM collector_payment_requests cp ${statusWhere}`)
      .get(...statusParams)?.c || 0);
    res.json({ success: true, data: { payments: rows, pendingCount: pending,
      totalCount: total, returnedCount: rows.length,
      truncated: pgCol.offset + rows.length < total,
      meta: v194Meta(total, rows.length, pgCol) } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/app/admin/collector-payments/approve', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const payIdRaw = req.body.paymentId || req.body.id;
    const payId = moneyStatus42.strictPositiveId44(payIdRaw) ?? 0;
    if (!payId) return res.status(400).json({ success: false, message: 'ID pembayaran tidak valid' });
    const adminName = req.admin?.name || req.admin?.username || 'Admin';
    // Satu service atomik sama web: klaim+validasi+markAsPaid.
    // Gagal sebelum lunas = rollback, request kembali pending.
    let approved;
    try {
      approved = billingSvc.approveCollectorPaymentRequest({
        requestId: payId,
        actorRole: req.admin?.role || 'admin',
        actorName: adminName,
        note: String(req.body.note || 'Approved via APK Admin')
      });
    } catch (e) {
      return res.status(e.statusCode || 409).json({ success: false,
        alreadyPaid: Boolean(e.alreadyPaid),
        alreadyDecided: Boolean(e.alreadyDecided),
        message: e.message });
    }
    const { invoice: inv, customer, amount, collectorLabel } = approved;
    // Buka isolir + WA lunas pelanggan hanya dari changes nyata
    // (WA admin lewat notifyPaymentAdmin di markAsPaid).
    let unisolated = false;
    let unisolateStatus = 'tidak_perlu';
    if (customer && ['suspended','isolated','isolir','terisolir'].includes(String(customer.status || '').trim().toLowerCase())) {
      const unpaidCount = db.prepare(
        "SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid' AND (period_year < CAST(strftime('%Y','now','localtime') AS INTEGER) OR (period_year = CAST(strftime('%Y','now','localtime') AS INTEGER) AND period_month <= CAST(strftime('%m','now','localtime') AS INTEGER)))")
        .get(customer.id)?.cnt || 0;
      if (unpaidCount === 0) {
        try {
          const act42 = require('../utils/activateResult')
            .interpretActivateResult(
              await customerSvc.activateCustomer(customer.id));
          unisolated = act42.unisolated;
          unisolateStatus = act42.status;
        } catch (_) { unisolated = false; unisolateStatus = 'gagal'; }
      }
    }
    let waStatus = 'tidak dikirim (WA nonaktif/nomor tidak ada)';
    try {
      if (customer && customer.phone) {
        const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
        if (whatsappStatus && whatsappStatus.connection === 'open') {
          const settings = getSettingsWithCache();
          const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
          const template = db.getAppSetting('whatsapp_payment_success_message', '');
          const whatsappService = require('../services/whatsappService');
          const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
          const msg = whatsappService.formatPaymentSuccessMessage({
            customerName: customer.name,
            invoiceId: inv.id,
            customerUsername: customer.pppoe_username || customer.id || '-',
            packageName: pkg?.name || customer.package_name || '-',
            periodMonth: inv.period_month,
            periodYear: inv.period_year,
            amount,
            paymentMethod: collectorLabel,
            paidAt: new Date(),
            companyName: settings.company_header || 'GOBESNET',
            companyPhone: settings.company_phone || '',
            portalUrl: appUrl ? `${appUrl}/customer` : '',
            customTemplate: template
          });
          const sent = await sendWA(customer.phone, msg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'payment_success' });
          waStatus = sent === true ? 'terkirim ke pelanggan'
            : 'gagal terkirim (pembayaran tetap lunas)';
        } else {
          waStatus = 'belum terkirim (bot WA belum terhubung; pembayaran tetap lunas)';
        }
      }
    } catch (_) { waStatus = 'gagal terkirim (pembayaran tetap lunas)'; }
    res.json({ success: true, unisolated, unisolateStatus, waStatus,
      message: 'Pembayaran berhasil di-approve dan tagihan ditandai LUNAS' +
        require('../utils/activateResult').activateWarningText(
          unisolateStatus === 'tidak_perlu' ? true
            : { activated: unisolated, mikrotikOk: unisolated,
                maintenance: unisolateStatus === 'maintenance',
                localOnly: unisolateStatus === 'lokal_saja' }) });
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
          `SELECT id, name, phone FROM technicians WHERE ${moneyStatus42.moneyBooleanSql('is_active', { nullAs: true })} ORDER BY name ASC`
        ).all() || [];
        holdingsByTechnician = techStockHoldings.summaryByTechnician();
      } catch (_) { technicians = []; holdingsByTechnician = []; }
    }
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: { items, itemCount: items.length, lowStockCount: lowStock.length, technicians, holdingsByTechnician, categories: inventorySvc.getAllCategories() || [],
        warehouseCategories: gudangPolicy.WAREHOUSE_CATEGORIES,
        taskCategories: gudangPolicy.TASK_CATEGORIES,
        stockValue: isAdminUtama ? gudangV194.stockValue(gudangAdminActor(req)) : null,
        installTemplate: gudangV194.installTemplate(),
        stats: inventorySvc.getInventoryStats(),
        updatedAt: new Date().toISOString() }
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
    // Create dari dialog APK ber-idempotency_key: retry kunci sama
    // tidak menambah barang/stok dobel. Tanpa kunci = perilaku lama.
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    const idemScope = idemKey
      ? 'api-admin-inventory:' + req.path + ':' + (req.admin?.id || '') + ':' + idemKey : '';
    try {
      if (idemScope) {
        const fpBody = { ...(req.body || {}) };
        delete fpBody.idempotency_key; delete fpBody.idempotencyKey;
        const fp = crypto.createHash('sha256')
          .update(JSON.stringify(fpBody)).digest('hex');
        const claim = moneyIdemStore.claim(idemScope, fp);
        if (claim.state === 'done') return res.status(201).json({ ...claim.result, duplicate: true });
        if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Data stok ini sedang disimpan. Tunggu, jangan simpan lagi.' });
        if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form stok berubah. Muat ulang lalu coba lagi.' });
        moneyIdemStore.beginEffect(idemScope);
      }
      const inventorySvc = require('../services/inventoryService');
      const actor = req.admin?.name || req.admin?.username || 'Admin';
      // Satu transaksi: kategori+barang+stok awal tidak setengah
      // jadi. Throw di dalam = rollback penuh = kegagalan pasti,
      // kunci aman dilepas paksa untuk retry isian diperbaiki.
      const data = db.transaction(() =>
        fn(inventorySvc, req.body || {}, req.params, actor))();
      const payload = { success: true, data, message: okMessage(data) };
      if (idemScope) moneyIdemStore.complete(idemScope, payload);
      res.status(201).json(payload);
    } catch (e) {
      // Transaksi rollback = tidak ada efek; force-release agar
      // kunci create tidak macet pending sesudah penolakan pasti.
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'transaksi inventaris rollback');
      res.status(e.statusCode || 400).json({ success: false, message: e.message });
    }
  };
}
router.post('/app/admin/inventory/item', requireAdminApiAuth, requireAdminOnlyApiAuth,
  adminInventoryAction((svc, body) => {
    const qtyRaw0 = body.initial_stock ?? body.initialStock ?? body.quantity;
    const qty0 = qtyRaw0 === undefined || qtyRaw0 === null || String(qtyRaw0).trim() === '' ? 0 : Number(qtyRaw0);
    if (!Number.isInteger(qty0) || qty0 < 0) {
      throw new Error('Stok awal wajib angka bulat 0 atau lebih. Barang tidak dibuat.');
    }
    if (!String(body.name || '').trim()) throw new Error('Nama barang wajib diisi');
    let categoryId = body.category_id || body.categoryId || null;
    const catName = String(body.category_name || body.categoryName || '').trim();
    if (!categoryId && catName) {
      const existing = (svc.getAllCategories() || []).find(c =>
        String(c.name || '').trim().toLowerCase() === catName.toLowerCase());
      categoryId = existing ? existing.id : svc.createCategory({ name: catName }).lastInsertRowid;
    }
    const qtyRaw = body.initial_stock ?? body.initialStock ?? body.quantity;
    const qty = qtyRaw === undefined || qtyRaw === null || String(qtyRaw).trim() === '' ? 0 : Number(qtyRaw);
    if (!Number.isInteger(qty) || qty < 0) {
      throw new Error('Stok awal wajib angka bulat 0 atau lebih. Barang tidak dibuat.');
    }
    const info = svc.createItem({ ...body, category_id: categoryId });
    const itemId = Number(info.lastInsertRowid);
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
  adminInventoryAction((svc, body, params, actor) => {
    if (String(body.reason || body.delete_reason || '').trim().length >= 3) {
      return gudangV194.deleteItemAdmin(params.id,
        { ...body, actor: { role: 'admin', name: actor } });
    }
    svc.deleteItem(params.id); return { id: Number(params.id) };
  }, () => 'Barang dihapus.'));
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
// ─── v194 LINGKUP 2: GUDANG/TUGAS/PENGELUARAN (non-pembayaran) ─────
// Satu data asli web+APK. Nilai stok/biaya/riwayat khusus admin
// utama; pengeluaran lapangan teknisi foto bukti -> verifikasi.
function gudangAdminActor(req) {
  return { role: req.admin?.role || 'admin',
    name: req.admin?.name || req.admin?.username || 'Admin',
    id: req.admin?.id || null };
}
function gudangError(res, e) {
  res.status(e.statusCode || 400).json({ success: false, message: e.message });
}
router.get('/app/admin/gudang/summary', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const actor = gudangAdminActor(req);
    const inventorySvc = require('../services/inventoryService');
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: {
      items: inventorySvc.getAllItems() || [],
      categories: inventorySvc.getAllCategories() || [],
      expenseCategories: db.prepare(
        'SELECT * FROM expense_categories ORDER BY name ASC').all(),
      warehouseCategories: gudangPolicy.WAREHOUSE_CATEGORIES,
      taskCategories: gudangPolicy.TASK_CATEGORIES,
      stats: inventorySvc.getInventoryStats(),
      stockValue: gudangV194.stockValue(actor),
      installTemplate: gudangV194.installTemplate(),
      pendingExpenses: gudangV194.listExpenses(actor, { status: 'pending', limit: 100 }),
      pendingStockReports: techStockReports.listTechStockReports({ status: 'pending', limit: 100 }),
      holdingsByTechnician: techStockHoldings.summaryByTechnician(),
      updatedAt: new Date().toISOString(),
    } });
  } catch (e) { gudangError(res, e); }
});
router.get('/app/admin/gudang/history', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: gudangV194.listChangeHistory(
      gudangAdminActor(req), { entityType: req.query.entityType,
        entityId: req.query.entityId, limit: req.query.limit }) });
  } catch (e) { gudangError(res, e); }
});
router.get('/app/admin/gudang/task-cost', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    res.json({ success: true, data: gudangV194.taskCost(
      gudangAdminActor(req), { ticketId: req.query.ticketId,
        reportId: req.query.reportId }) });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/gudang/category', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const kind = String(req.body?.kind || 'warehouse').toLowerCase();
    const name = String(req.body?.name || '').trim().slice(0, 100);
    if (!name) throw new Error('Nama kategori wajib diisi.');
    gudangV194.ensureGudangV194Schema(db);
    let id;
    if (kind === 'expense') {
      const dup = db.prepare('SELECT id FROM expense_categories WHERE LOWER(TRIM(name))=LOWER(TRIM(?))').get(name);
      if (dup) throw new Error('Kategori pengeluaran "' + name + '" sudah ada.');
      id = Number(db.prepare('INSERT INTO expense_categories (name, description) VALUES (?, ?)')
        .run(name, String(req.body?.description || '').slice(0, 300)).lastInsertRowid);
    } else {
      const svc = require('../services/inventoryService');
      id = Number(svc.createCategory({ name,
        description: req.body?.description || '' }).lastInsertRowid);
    }
    res.status(201).json({ success: true, data: { id, name, kind },
      message: 'Kategori ' + name + ' ditambahkan.' });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/gudang/stock/:id/update', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.updateStockBatch(req.params.id,
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.json({ success: true, data, message: 'Stok diperbarui, sisa dihitung ulang: ' +
      (data.display || data.remaining_stock) });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/gudang/stock/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.deleteStockBatch(req.params.id,
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.json({ success: true, data, message: 'Baris stok dihapus, sisa dihitung ulang.' });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/gudang/item/:id/delete', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.deleteItemAdmin(req.params.id,
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.json({ success: true, data, message: 'Barang dan stoknya dihapus (riwayat admin tersimpan).' });
  } catch (e) { gudangError(res, e); }
});
// Pengeluaran rinci admin (Beli Stok = stok masuk otomatis satu input).
router.post('/app/admin/expenses/detailed', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.createExpense(
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.status(data.duplicate ? 200 : 201).json({ success: true, data,
      message: data.duplicate
        ? 'Pengeluaran sudah pernah tercatat, tidak dicatat lagi.'
        : data.stock
          ? 'Pengeluaran tercatat dan stok masuk gudang: ' +
            data.stock.quantity + ' ' + data.stock.unit + ' ' + data.stock.item_name +
            (data.stock.display ? ' (sisa ' + data.stock.display + ')' : '')
          : 'Pengeluaran berhasil dicatat.' });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/expenses/:id/verify', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.verifyExpense(req.params.id,
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.json({ success: true, data,
      message: data.expense.verification_status === 'rejected'
        ? 'Pengeluaran ditolak beralasan' +
          (data.restored.length ? ', stok beli dikeluarkan tepat sekali.' : '.') +
          (data.unrestored.length ? ' Sebagian stok perlu review manual.' : '')
        : 'Pengeluaran terverifikasi.' });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/expenses/:id/edit-detailed', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.updateExpense(req.params.id,
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.json({ success: true, data, message: 'Pengeluaran diperbarui, laporan dihitung ulang.' });
  } catch (e) { gudangError(res, e); }
});
router.post('/app/admin/expenses/:id/delete-detailed', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.deleteExpense(req.params.id,
      { ...(req.body || {}), actor: gudangAdminActor(req) });
    res.json({ success: true, data, message: 'Pengeluaran dihapus, laporan dihitung ulang.' });
  } catch (e) { gudangError(res, e); }
});
router.get('/app/admin/expenses/report', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const data = gudangV194.expenseReport(gudangAdminActor(req),
      { from: req.query.from, to: req.query.to });
    res.json({ success: true, data });
  } catch (e) { gudangError(res, e); }
});
router.get('/app/admin/expenses/report.csv', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const { csv } = gudangV194.expenseReportCsv(gudangAdminActor(req),
      { from: req.query.from, to: req.query.to });
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="laporan-pengeluaran.csv"');
    res.send(csv);
  } catch (e) { gudangError(res, e); }
});
router.get('/app/admin/expenses/report.pdf', requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
  try {
    const { pdf } = await gudangV194.expenseReportPdf(gudangAdminActor(req),
      { from: req.query.from, to: req.query.to });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', 'attachment; filename="laporan-pengeluaran.pdf"');
    res.send(pdf);
  } catch (e) { gudangError(res, e); }
});
// Pengeluaran lapangan teknisi: foto bukti wajib, admin verifikasi.
router.post('/app/tech/expenses', requireTechApiAuth, techUpload.single('photo'), (req, res) => {
  let savedPath = '';
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const body = { ...(req.body || {}) };
    const buffer = req.file?.buffer || decodeBase64Image(
      body.photoBase64 || body.photo_base64 || body.photo, 'Foto bukti pengeluaran');
    if (!buffer) throw techErr(400, 'Pengeluaran lapangan wajib foto bukti.');
    savedPath = saveVerifiedImage(buffer, 'expenses',
      'expense-tech-' + actor.techId, 1024).filePath;
    const data = gudangV194.createExpense({ ...body, photoPath: savedPath,
      actor: { role: 'technician', name: actor.tech?.name || 'Teknisi',
        id: actor.techId, technicianId: actor.techId } });
    if (data.duplicate && data.expense.photo_path !== savedPath) {
      removeUploadedFile(savedPath);
    }
    res.status(data.duplicate ? 200 : 201).json({ success: true, data,
      message: data.duplicate
        ? 'Pengeluaran sudah pernah tercatat, tidak dicatat lagi.'
        : 'Pengeluaran lapangan tercatat, menunggu verifikasi admin.' });
  } catch (e) {
    if (savedPath) removeUploadedFile(savedPath);
    handleTechError(res, e);
  }
});
router.get('/app/tech/expenses', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const data = gudangV194.listExpenses(
      { role: 'technician', technicianId: actor.techId },
      { status: req.query.status, limit: req.query.limit });
    gudangV194.ensureGudangV194Schema(db);
    res.json({ success: true, data,
      categories: db.prepare('SELECT name FROM expense_categories ORDER BY name').all().map(r => r.name) });
  } catch (e) { handleTechError(res, e); }
});
router.post('/app/tech/expenses/:id/update', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const data = gudangV194.updateExpense(req.params.id,
      { ...(req.body || {}),
        actor: { role: 'technician', name: actor.tech?.name || 'Teknisi',
          id: actor.techId, technicianId: actor.techId } });
    res.json({ success: true, data, message: 'Pengeluaran pending diperbarui.' });
  } catch (e) { handleTechError(res, e); }
});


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
// Audit 27 #1: soundbox APK memakai token API (30 hari, terikat
// versi password) BUKAN cookie sesi web admin (24 jam + hilang
// saat server restart) yang dulu membuat speaker mati diam-diam.
// Peran kasir tetap tersaring filter soundbox kasir; admin/root
// melihat semua. Bentuk sama endpoint web + latestId eksplisit
// untuk baseline client (termasuk baseline turun sesudah restore).
router.get('/app/admin/soundbox/poll', requireAdminApiAuth, (req, res) => {
  try {
    const soundboxSvc = require('../services/soundboxService');
    const rawAfter = Number(req.query.afterId);
    const afterId = Number.isSafeInteger(rawAfter) && rawAfter > 0 ? rawAfter : 0;
    const role = req.admin?.role === 'cashier' ? 'cashier' : 'admin';
    const events = soundboxSvc.getLatestEvents(afterId, 15, role);
    const latestId = soundboxSvc.getLatestEventId(role);
    if (latestId === null) {
      return res.status(500).json({ success: false,
        message: 'Event soundbox belum terbaca dari server.' });
    }
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, data: { events, latestId } });
  } catch (err) {
    logger.error('[Soundbox API] Poll error: ' + err.message);
    return res.status(500).json({ success: false,
      message: 'Event soundbox belum terbaca dari server.' });
  }
});

router.get('/app/admin/tickets', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    // afterId (soundbox): urut id ASC + pagination, agar >50 tiket
    // baru antar-poll tidak terlewati lompatan LIMIT DESC.
    const afterId = Number(req.query.afterId);
    if (Number.isInteger(afterId) && afterId >= 0 && req.query.afterId !== undefined) {
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
      const rows = db.prepare(`
        SELECT t.*, c.name as customer_name, c.phone as customer_phone
        FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
        WHERE t.id > ? ORDER BY t.id ASC LIMIT ?
      `).all(afterId, limit) || [];
      const latest = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM tickets').get();
      return res.json({ success: true, data: { tickets: rows,
        latestTicketId: Number(latest?.id || 0),
        hasMore: rows.length === limit } });
    }
    const pgTick = v194Page(req, 50, 200);
    const rows = db.prepare(`
      SELECT t.*, c.name as customer_name, c.phone as customer_phone
      FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id
      ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?
    `).all(pgTick.pageSize, pgTick.offset) || [];
    const openCount = Number(db.prepare(
      "SELECT COUNT(*) AS c FROM tickets WHERE REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_'),'__','_'),'__','_') IN ('open','pending','in_progress')"
    ).get()?.c || 0);
    const totalTickets = Number(db.prepare(
      'SELECT COUNT(*) AS c FROM tickets').get()?.c || 0);
    res.json({ success: true, data: { tickets: rows, openCount,
      meta: v194Meta(totalTickets, rows.length, pgTick) } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/app/admin/tickets/update-status', requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
  try {
    const { ticketId, status, note, technicianId, technician_id } = req.body || {};
    if (!ticketId) return res.status(400).json({ success: false, message: 'ID tiket tidak valid' });
    if (!String(status || '').trim()) {
      return res.status(400).json({ success: false, message: 'Status tiket wajib dipilih. Status lama tidak diubah.' });
    }
    const finalStatus = String(status).trim().toLowerCase();
    if (!['open', 'in_progress', 'pending', 'resolved', 'closed'].includes(finalStatus)) {
      return res.status(400).json({ success: false, message: 'Status tiket tidak valid' });
    }
    if (['resolved', 'closed'].includes(finalStatus)) {
      const ticket = db.prepare('SELECT id, status, technician_id, stock_usage_status FROM tickets WHERE id = ?').get(Number(ticketId));
      if (!ticket) return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan' });
      const hasStockReport = techStockReports.validTicketStockReport(Number(ticketId));
      if (ticket.technician_id && !['resolved','closed','done','completed','selesai','ditutup'].includes(String(ticket.status || '').trim().toLowerCase()) && !hasStockReport) {
        return res.status(409).json({ success: false, message: 'Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu (ada bahan terpakai atau tidak pakai bahan).' });
      }
      // Tanpa foto (keputusan Imam): laporan stok/konfirmasi barang
      // simpel yang valid sudah cukup, screenshot tidak mengunci.
    }
    const prevStatusRow = db.prepare(
      'SELECT status, technician_id FROM tickets WHERE id=?').get(Number(ticketId));
    if (!prevStatusRow) return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan' });
    // Tiket batal terminal: admin API tidak menghidupkan lagi.
    if (String(prevStatusRow.status || '').trim().toLowerCase() === 'cancelled') {
      return res.status(409).json({ success: false, code: 'TICKET_CANCELLED',
        message: 'Tiket ini sudah dibatalkan dan tidak bisa dihidupkan lagi. Buat tiket baru bila pekerjaan dilanjutkan.' });
    }
    // Satu jalur service sama web: validasi status/teknisi/stok.
    const ticketSvc = require('../services/ticketService');
    const techRaw = technicianId !== undefined ? technicianId : technician_id;
    ticketSvc.updateTicketStatus(Number(ticketId), finalStatus,
      techRaw === undefined ? undefined : techRaw);
    // Buka lagi tugas selesai: penanda penyelesaian kedua
    // (bahan sama tidak dipotong lagi) + kabar teknisi.
    const prevDone = ['resolved','closed','done','completed','selesai','ditutup']
      .includes(String(prevStatusRow.status || '').trim().toLowerCase());
    const afterRow = db.prepare(
      'SELECT status, technician_id FROM tickets WHERE id=?').get(Number(ticketId));
    if (prevDone && !['resolved','closed'].includes(finalStatus)) {
      try {
        techSvc.markTicketReopened(Number(ticketId),
          String(note || 'Dibuka lagi oleh admin'),
          afterRow && afterRow.technician_id);
        techWaNotify.notifyTicketReopened({
          ticketId: Number(ticketId),
          technicianId: afterRow && afterRow.technician_id,
          reason: String(note || '') });
      } catch (_) {}
    }
    // Ganti/lepas teknisi: teknisi lama dikabari tepat sekali,
    // teknisi baru kabar penugasan.
    const prevTechId = Number(prevStatusRow.technician_id) || null;
    const nextTechId = afterRow && afterRow.technician_id
      ? Number(afterRow.technician_id) : null;
    if (techRaw !== undefined && prevTechId !== nextTechId) {
      try {
        const version = techWaNotify.claimAssignmentVersion(
          Number(ticketId), prevTechId, nextTechId);
        if (prevTechId) {
          techWaNotify.notifyTicketUnassigned({
            ticketId: Number(ticketId),
            previousTechnicianId: prevTechId,
            assignmentVersion: version,
            releasedToPool: !nextTechId });
        }
        if (nextTechId) {
          techWaNotify.notifyTicketAssigned({
            ticketId: Number(ticketId), technicianId: nextTechId,
            assignmentVersion: version });
        }
      } catch (_) {}
    }
    try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(ticketId),
      fromStatus: prevStatusRow?.status, toStatus: finalStatus, actorName: 'Admin' }); } catch (_) {}
    if (['resolved','closed'].includes(finalStatus) && prevStatusRow) {
      // Termasuk retry tiket yang sudah selesai: dedupe WA per
      // tiket+completed_at+nomor mencegah dobel, tetapi WA yang
      // hilang pada percobaan pertama diantre lagi.
      // Audit 23 #5: goodsConfirmation dimuat techWaNotify dari
      // event tiket tersimpan (jalur admin tanpa input barang).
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

router.post(['/app/admin/backup/create', '/app/admin/backups/create', '/app/admin/cadangan/create'],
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
      meta: { ...moneyPolicy.paginationMeta(total, rows.length),
        page: safePage, pageSize, totalPages },
      pagination: { page: safePage, pageSize, total, totalPages },
      page: safePage, pageSize, total, totalPages,
      retentionDays: auditTrail.AUDIT_RETENTION_DAYS || 90,
      stats: auditTrail.getAuditStats()
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});



// ─── OPERATOR: IDEMPOTENCY UNCERTAIN ────────────────────────────────────────
// Kunci uncertain tua (efek mungkin sudah terjadi, hasil belum
// tercatat) tidak macet selamanya: Admin utama melihat daftar dan
// menyelesaikannya manual sesudah memeriksa riwayat. Tidak ada
// takeover membabi buta; setiap penyelesaian masuk audit log.
router.get('/app/admin/idempotency/uncertain',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      moneyIdemStore.pruneDone();
      const olderThanMs = Math.max(10, Number(req.query.olderThanMinutes || 10) || 10) * 60000;
      const rows = moneyIdemStore.listUncertain({ olderThanMs, limit: 100 });
      res.json({ success: true, data: rows.map(r => ({
        scopeKey: r.scope_key,
        fingerprint: r.fingerprint,
        state: r.state,
        createdAt: new Date(Number(r.created_at)).toISOString(),
        updatedAt: new Date(Number(r.updated_at)).toISOString(),
        ageMinutes: Math.max(0, Math.round((Date.now() - Number(r.updated_at)) / 60000))
      })), meta: moneyPolicy.paginationMeta(rows.length, rows.length) });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
router.post('/app/admin/idempotency/uncertain/resolve',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const scopeKey = String(req.body.scopeKey || req.body.scope_key || '').trim();
      const action = String(req.body.action || '').trim();
      const proof = String(req.body.proof || '').trim();
      const note = String(req.body.note || '').trim();
      if (!scopeKey) return res.status(400).json({ success: false, message: 'scopeKey wajib diisi.' });
      if (!['complete', 'release_no_effect'].includes(action)) {
        return res.status(400).json({ success: false,
          message: 'action wajib complete (hasil akhir diketahui) atau release_no_effect (terbukti tidak ada efek).' });
      }
      if (proof.length < 10) {
        return res.status(400).json({ success: false,
          message: 'Bukti penyelesaian wajib diisi jelas (min 10 karakter) untuk complete maupun release_no_effect, mis. hasil cek riwayat saldo/tagihan.' });
      }
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'penyelesaian kunci idempotency uncertain');
      const actor = req.admin?.name || req.admin?.username || 'Admin';
      const result = moneyIdemStore.resolveUncertain(scopeKey, {
        action,
        proof,
        actor,
        result: action === 'complete' ? {
          success: req.body.success !== false,
          message: note || 'Diselesaikan manual oleh Admin sesudah memeriksa riwayat.',
          manualResolution: true
        } : null
      });
      if (!result.ok) return res.status(409).json({ success: false, message: result.message });
      try {
        auditTrail.logAuditTrail({
          action: 'IDEMPOTENCY_RESOLVE_UNCERTAIN',
          entity_type: 'money_idempotency_keys',
          entity_id: scopeKey.slice(0, 200),
          actor_type: 'admin', actor_id: req.admin?.id || null, actor_name: actor,
          details: { action, proof: proof.slice(0, 500), note: note.slice(0, 500),
            fingerprint: String(result.fingerprint || '').slice(0, 200) },
          ip_address: req.ip || null,
          user_agent: String(req.headers['user-agent'] || '').slice(0, 300) || null
        });
      } catch (_) {}
      res.json({ success: true, data: result,
        message: action === 'complete'
          ? 'Kunci uncertain ditutup dengan hasil akhir manual.'
          : 'Kunci uncertain dilepas (terbukti tidak ada efek); transaksi boleh diulang dengan kunci baru.' });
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
      const balanceReconciliation = agentSvc.sellerBalanceReconciliation();
      const balanceByAgent = new Map(
        (balanceReconciliation.sellers || [])
          .map(x => [Number(x.agentId), x]));
      const sellers = (agentSvc.getAllAgents() || []).map(a => ({
        id: a.id, name: a.name, username: a.username, phone: a.phone || '',
        balance: a.balance === null || a.balance === undefined
          ? null : Number(a.balance),
        ledger_balance: balanceByAgent.get(Number(a.id))?.ledgerBalance ?? null,
        balance_difference: balanceByAgent.get(Number(a.id))?.difference ?? null,
        balance_reconciliation: balanceByAgent.get(Number(a.id)) || null,
        is_active: a.is_active,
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
      const dayRaw = req.query.day === undefined || req.query.day === '' ? null : Number(req.query.day);
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      if (dayRaw !== null && (!Number.isInteger(dayRaw) || dayRaw < 1 || dayRaw > daysInMonth)) return res.status(400).json({ success:false, message:'Tanggal tidak sah untuk bulan tersebut.' });
      const day = dayRaw;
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
          reconciliation: null, attribution: null,
          filteredAttribution: null, unmatched: [],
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
      for (let y = Math.max(2040, nowParts.year + 14); y >= nowParts.year - 3; y--) years.push(y);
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
          meta: moneyPolicy.paginationMeta(
            Number(report.filteredCount ?? reportRows.length), reportRows.length),
          found: foundRow, codeResult: foundRow, voucher: foundRow,
          unmatched: {
            // count = transaksi (sama badge web), bukan jumlah nama.
            count: unmatchedItems.reduce(
              (sum, r) => sum + Number(r.count || 0), 0),
            groupCount: unmatchedItems.length,
            amount: unmatchedItems.reduce((sum, r) => sum + Number(r.amount || r.price || 0), 0),
            items: unmatchedItems
          },
          balanceReconciliation: agentId
            ? agentSvc.sellerBalanceReconciliation(agentId)
            : balanceReconciliation,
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
  // Fallback tanpa req.tech tetap wajib pwdv + akun aktif,
  // sama validator utama (audit20 sapu kelas token lama).
  if (payload && payload.role === 'tech' && (payload.techId || payload.id) &&
      !validateStaffPayload(payload)) {
    return Number(payload.techId || payload.id);
  }
  return 0;
}

router.get(['/app/tech/dashboard', '/app/tech/dasbor'], requireTechApiAuth, (req, res) => {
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
        tech: techInfo || { id: techId, name: req.tech?.name || 'Teknisi Lapangan', username: req.tech?.username || 'teknisi', area: '' },
        stats: stats || { total: 0, open: 0, inProgress: 0, resolved: 0 },
        assignedTickets: assignedTickets || [],
        openTickets: openTickets || [],
        resolvedTickets: resolvedTickets || [],
        // Ringkasan API teknisi lengkap; rincian di GET /app/tech/dashboard/full
        summary: (() => { try { const d = techDashboardData(techId); return { counts: d.counts, definitions: d.definitions, terlambat: d.terlambat, jadwalHariIni: d.jadwalHariIni }; } catch (_) { return null; } })(),
        // Sering Terputus Hari Ini (sumber sama panel NOC).
        // Umur/hari snapshot diperiksa: basi/kemarin/belum
        // teramati = null (belum terbaca), bukan "tidak ada".
        ...(() => { try {
          const snap = require('../services/nocService').getCachedNocSnapshot();
          const { frequentOfflineForTech } = require('../utils/nocTopPanels');
          const result = frequentOfflineForTech(snap);
          return { seringTerputus: result.rows,
            seringTerputusMeta: result.meta };
        } catch (_) {
          return { seringTerputus: null, seringTerputusMeta: null };
        } })()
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

    const takeResult = techSvc.takeTicket(ticketId, techId);
    // Audit 31: ambil ulang milik sendiri idempotent, WA
    // status tidak dikirim lagi untuk duplicate.
    if (!takeResult.duplicate) {
      try { techWaNotify.notifyTicketStatusChanged({ ticketId,
        fromStatus: 'open', toStatus: 'in_progress',
        actorName: actor.tech?.name || 'Teknisi' }); } catch (_) {}
    }
    const taken = db.prepare('SELECT id, technician_id, status FROM tickets WHERE id = ?').get(ticketId);
    res.json({ success: true, duplicate: takeResult.duplicate === true,
      message: takeResult.duplicate
        ? `Tiket #${ticketId} sudah Anda ambil. Silakan lanjutkan pengerjaan.`
        : `Tiket #${ticketId} berhasil diambil! Silakan mulai pengerjaan.`,
      ticketId: taken ? Number(taken.id) : ticketId,
      status: taken ? taken.status : 'in_progress',
      data: { id: taken ? Number(taken.id) : ticketId,
        ticketId: taken ? Number(taken.id) : ticketId,
        technicianId: taken ? Number(taken.technician_id) || null : techId,
        duplicate: takeResult.duplicate === true,
        status: taken ? taken.status : 'in_progress',
        clientRequestId: typeof req.body.clientRequestId === 'string'
          ? req.body.clientRequestId.slice(0, 200) : null } });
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
    const legacyGoods = assertLegacyTicketStockDeclaration(req, ticketId, techId || prevTicket.technician_id, status);
    techSvc.updateTicketStatus(ticketId, techId, status,
      notes ? { notes } : {});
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
          techName: tech?.name || 'Teknisi Lapangan',
          // Audit 23 #5: goods legacy diteruskan eksplisit;
          // retry tiket sudah selesai (legacyGoods null) dimuat
          // techWaNotify dari event tersimpan.
          extra: { goodsConfirmation: legacyGoods?.goodsConfirmation || [] }
        });
      } catch (e) { logger.warn('[TechWA] laporan pengerjaan (update): ' + e.message); }
    }

    const updatedTicket = db.prepare(
      'SELECT id, technician_id, status FROM tickets WHERE id = ?').get(ticketId);
    res.json({ success: true,
      message: `Status tiket #${ticketId} berhasil diperbarui menjadi ${{open:'Baru',in_progress:'Sedang Dikerjakan',pending:'Menunggu',resolved:'Selesai',closed:'Ditutup'}[status] || status}!`,
      ticketId: updatedTicket ? Number(updatedTicket.id) : ticketId,
      status: updatedTicket ? updatedTicket.status : status,
      data: { id: updatedTicket ? Number(updatedTicket.id) : ticketId,
        ticketId: updatedTicket ? Number(updatedTicket.id) : ticketId,
        technicianId: updatedTicket && updatedTicket.technician_id
          ? Number(updatedTicket.technician_id) : null,
        status: updatedTicket ? updatedTicket.status : status,
        clientRequestId: typeof req.body.clientRequestId === 'string'
          ? req.body.clientRequestId.slice(0, 200) : null } });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui status: ' + e.message });
  }
});

router.get('/app/tech/odps', requireTechApiAuth, (req, res) => {
  try {
    // Audit 25 #1: daftar ODP teknisi terbatas hanya ODP
    // wilayah tugasnya (+ rantai induk ODC agar topologi
    // utuh, sama peta); ODP kosong/wilayah lain dibuang.
    const actor = resolveTechActor(req);
    const odpSvc = require('../services/odpService');
    const odps = techMapPrivacy.filterTechOdps(
      odpSvc.getAllOdps(), techOdpCustomerAreas(), techAreaFilter(actor));
    res.json({ success: true, data: odps || [] });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

// ─── MIKROTIK PPPOE MANAGEMENT FOR TECHNICIAN ─────────────────────────
// Audit 32 #5: menu MikroTik teknisi berlabel PPPoE, jadi
// identitas router dikunci ke MikroTik PPPoE AKTIF yang sama
// dengan pilihan pasang baru (techInstallGuard). Router
// voucher/nonaktif/tidak dikenal tidak tampil dan routerId
// kiriman ke arah sana ditolak server, bukan dihormati.
function techPppoeRouters() {
  const rows = db.prepare(
    'SELECT id, name, description, is_active FROM routers ORDER BY id ASC').all() || [];
  return techInstallGuard.installPppoeRouters(
    rows, mikrotikService.voucherRouterInfo());
}
function techPppoeRouterId(requested) {
  const allowed = techPppoeRouters();
  if (requested !== undefined && requested !== null &&
      String(requested).trim() !== '' && String(requested).trim() !== '0') {
    // validateInstallRouterId memberi alasan jujur per sebab
    // (voucher/nonaktif/tidak dikenal/belum teridentifikasi).
    return techInstallGuard.validateInstallRouterId(
      requested,
      db.prepare('SELECT id, name, description, is_active FROM routers').all() || [],
      mikrotikService.voucherRouterInfo());
  }
  try {
    const info = mikrotikService.voucherRouterInfo();
    if (info && info.pppoeRouter && info.pppoeRouter.id != null &&
        allowed.some((r) => String(r.id) === String(info.pppoeRouter.id))) {
      return info.pppoeRouter.id;
    }
  } catch (_) {}
  return allowed.length ? allowed[0].id : null;
}
function techPppoeRouterName(routerId) {
  const hit = techPppoeRouters()
    .find((r) => String(r.id) === String(routerId));
  return hit ? hit.name || null : null;
}

router.get('/app/tech/mikrotik/routers', requireTechApiAuth, (req, res) => {
  try {
    const rows = techPppoeRouters()
      .map((r) => ({ id: r.id, name: r.name, is_active: r.is_active }));
    res.json({ success: true, data: rows });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Daftar router belum terbaca.' });
  }
});

router.get('/app/tech/mikrotik/secrets', requireTechApiAuth, async (req, res) => {
  // Audit 23 #2: aktor teknisi divalidasi SEBELUM MikroTik
  // dihubungi; teknisi tidak terbaca/tidak aktif ditolak jujur,
  // bukan disamarkan sebagai MikroTik belum terhubung.
  let techActor = null;
  if (!['admin', 'root'].includes(String(req.tech?.role || ''))) {
    try {
      techActor = resolveTechActor(req, { requireTechId: true });
    } catch (e) {
      return res.status(e.statusCode || e.status || 403).json(
        { success: false, message: e.message, data: [] });
    }
  }
  try {
    const routerId = techPppoeRouterId(req.query.routerId);
    if (!routerId) {
      return res.status(503).json({ success: false,
        message: 'Belum ada MikroTik PPPoE aktif teridentifikasi. Hubungi Admin.', data: [] });
    }
    // Snapshot sesi hanya router terpilih: username sama di
    // router voucher/lain tidak menandai sesi di sini aktif.
    const [users, snapshot] = await Promise.all([
      mikrotikService.getPppoeUsers(routerId),
      mikrotikService.getVerifiedPppoeSessionsSnapshot([routerId]).catch(() => null)
    ]);
    const activeMap = snapshot && snapshot.sessions ? snapshot.sessions : new Map();
    const sessionsVerified = !!(snapshot && snapshot.complete);

    let result = (Array.isArray(users) ? users : []).map(u => {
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
        comment: ['admin','root'].includes(String(req.tech?.role || '')) ? (u.comment || '') : '',
        callerId: u['caller-id'] || '',
        // Query sesi gagal = belum terbaca (null), bukan offline palsu.
        active: sessionsVerified ? isActive : (isActive ? true : null),
        activeIp: activeInfo?.ip || activeInfo?.address || activeInfo?.['remote-address'] || activeInfo?.remoteAddress || u['remote-address'] || u.remoteAddress || '',
        activeCallerId: activeInfo?.callerId || activeInfo?.['caller-id'] || u['caller-id'] || '',
        activeUptime: activeInfo?.uptime || '-'
      };
    });

    // Audit 23 #2 TINGGI: daftar mentah MikroTik berisi secret AP
    // voucher (tidak terdaftar pelanggan) + pelanggan semua
    // wilayah. Teknisi hanya menerima pelanggan terdaftar di
    // wilayah tugasnya; AP dibuang, MAC dikosongkan, IP hanya
    // sesi aktif. Admin/root tetap penuh (kelola secret khusus
    // Admin, sama kick/comment). Teknisi tidak terbaca = gagal
    // tertutup lewat resolveTechActor.
    if (techActor) {
      const registered = db.prepare(
        `SELECT pppoe_username, area FROM customers
          WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''`
      ).all();
      let apSecretNames = [];
      try {
        apSecretNames = db.prepare(
          `SELECT secret_name FROM ap_voucher_profiles
            WHERE secret_name IS NOT NULL AND TRIM(secret_name) != ''`
        ).all();
      } catch (_) { apSecretNames = []; }
      result = techMapPrivacy.filterTechPppoeSecrets(
        result, registered, apSecretNames, techAreaFilter(techActor));
    }

    res.json({ success: true, data: result, total: result.length, routerId, routerName: techPppoeRouterName(routerId), sessionsVerified });
  } catch (e) {
    res.status(e.statusCode || 503).json({ success: false, message: e.statusCode ? e.message : 'MikroTik belum terhubung: ' + e.message, data: [] });
  }
});

router.get('/app/tech/mikrotik/profiles', requireTechApiAuth, async (req, res) => {
  try {
    const routerId = techPppoeRouterId(req.query.routerId);
    const profiles = await mikrotikService.getPppoeProfiles(routerId);
    res.json({ success: true, data: profiles || [] });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.post('/app/tech/mikrotik/secret/create', requireTechApiAuth, requireTechAdminOnly, async (req, res) => {
  try {
    const { username, password, profile, comment, routerId } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, message: 'Username & Password PPPoE wajib diisi' });

    await mikrotikService.createPppoeSecret({ username: username.trim(), password: String(password), profile: profile || 'default', comment, routerId: techPppoeRouterId(routerId), passwordChangeExplicit: true }); // pengelola secret: sengaja
    res.json({ success: true, data: { username: username.trim(), routerId: techPppoeRouterId(routerId) || null, action: 'create' }, message: `User PPPoE "${username}" berhasil dibuat di MikroTik!` });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal membuat user PPPoE: ' + e.message });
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
    await mikrotikService.updatePppoeSecret(hitU['.id'] || hitU.id, { ...updateData, passwordChangeExplicit: true }, ridU); // pengelola secret: sengaja
    res.json({ success: true, data: { username: username.trim(), routerId: ridU || null, action: 'update' }, message: `User PPPoE "${username}" berhasil diperbarui di MikroTik!` });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal update user PPPoE: ' + e.message });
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
    res.json({ success: true, data: { username: username.trim(), routerId: ridD || null, action: 'delete' }, message: `User PPPoE "${username}" berhasil dihapus dari MikroTik!` });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal menghapus user PPPoE: ' + e.message });
  }
});

function techAreaAllowedCustomer(req, customer) {
  if (['admin', 'root'].includes(String(req.tech?.role || ''))) return true;
  const tech = techSvc.getTechById(resolveTechId(req));
  if (!tech) return false;
  const filter = techSvc.getTechAreaWhere(tech, 'c');
  if (!filter.isRestricted) return true;
  return filter.areas.includes(techSvc.normalizeAreaName(customer?.area));
}
router.post(['/app/tech/mikrotik/secret/kick', '/app/tech/mikrotik/secret/putuskan'], requireTechApiAuth, async (req, res) => {
  try {
    const { username, routerId } = req.body;
    const uname = String(username || '').trim();
    if (!uname) return res.status(400).json({ success: false, message: 'Username PPPoE tidak valid' });
    const isAdmin = ['admin', 'root'].includes(String(req.tech?.role || ''));
    // Kick wajib terpetakan ke pelanggan + wilayah teknisi.
    // Username tak terpetakan hanya Admin.
    const matches = db.prepare(
      'SELECT id, name, area, router_id FROM customers WHERE LOWER(TRIM(pppoe_username)) = LOWER(?)'
    ).all(uname);
    if (!isAdmin) {
      if (matches.length !== 1) {
        return res.status(403).json({ success: false,
          message: matches.length === 0
            ? 'Username PPPoE ini tidak terpetakan ke pelanggan; kick hanya untuk Admin.'
            : 'Username PPPoE terpetakan ke lebih dari satu pelanggan; kick hanya untuk Admin.' });
      }
      if (!techAreaAllowedCustomer(req, matches[0])) {
        return res.status(403).json({ success: false, message: 'Akses ditolak: Pelanggan di luar wilayah tugas Anda' });
      }
    }
    // Audit 32 #5: pelanggan terpetakan tunggal -> router
    // DIPAKSA router pelanggan itu; routerId kiriman klien
    // diabaikan (dulu didahulukan, kick bisa mengenai router
    // voucher/lain). Tak terpetakan (Admin saja) memakai
    // routerId kiriman yang tetap divalidasi PPPoE aktif.
    const rid = matches.length === 1
      ? techPppoeRouterId(matches[0].router_id || null)
      : techPppoeRouterId(routerId || null);
    const kicked = await mikrotikService.kickPppoeUser(uname, rid);
    if (kicked === true) {
      return res.json({ success: true, kicked: true, verified: true, data: { username: uname, routerId: rid || null, action: 'kick' },
        customerId: matches[0] ? matches[0].id : null,
        message: `Sesi PPPoE "${uname}" berhasil diputus (kicked)!` });
    }
    // Verifikasi hasil: sesi memang tidak aktif, atau gagal?
    let stillActive = null;
    try {
      const snap = await mikrotikService.getVerifiedPppoeSessionsSnapshot(rid ? [rid] : []);
      if (snap && snap.complete && snap.sessions) {
        stillActive = snap.sessions.has(uname.toLowerCase());
      }
    } catch (_) {}
    if (stillActive === false) {
      return res.json({ success: true, kicked: false, verified: true, data: { username: uname, routerId: rid || null, action: 'kick' },
        customerId: matches[0] ? matches[0].id : null,
        message: `Sesi PPPoE "${uname}" memang tidak sedang aktif; tidak ada yang diputus.` });
    }
    return res.status(502).json({ success: false, kicked: false,
      verified: stillActive === true,
      message: stillActive === true
        ? `Kick PPPoE "${uname}" gagal: sesi masih aktif terverifikasi.`
        : `Hasil kick PPPoE "${uname}" belum terbukti (MikroTik tidak terbaca). Periksa sesi pelanggan.` });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal kick sesi PPPoE: ' + e.message });
  }
});

// ─── TR-069 ONU MANAGEMENT FOR TECHNICIAN ────────────────────────────
function checkTechApiTagAccess(techId, tag, req) {
  const isAdmin = req && ['admin', 'root'].includes(String(req.tech?.role || ''));
  // Audit 32 #1 TINGGI: pemetaan HANYA persis tag/PPPoE/MAC
  // utuh. findCustomerByAny lama cocok prefix MAC 6 karakter
  // (OUI vendor): tag "ABCDEF-..." mengenai pelanggan pertama
  // ber-MAC ABCDEF... wilayah mana pun. Ambigu = tolak.
  const { customer: cust, ambiguous } =
    techAudit32.exactCustomerForDeviceTag(db, tag);
  if (ambiguous) return false;
  // Perangkat tak terpetakan ke pelanggan hanya Admin.
  if (!cust) return Boolean(isAdmin);
  if (isAdmin) return true;
  const tech = techSvc.getTechById(techId);
  if (!tech) return false;
  const filter = techSvc.getTechAreaWhere(tech, 'c');
  if (!filter.isRestricted) return true;
  return filter.areas.includes(techSvc.normalizeAreaName(cust.area));
}

router.get('/app/tech/tr069/devices', requireTechApiAuth, async (req, res) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : '';
    const status = typeof req.query.status === 'string' ? req.query.status.slice(0, 40) : '';
    const acs = typeof req.query.acs === 'string' ? req.query.acs.slice(0, 80) : undefined;
    const techId = resolveTechId(req);
    const tech = techSvc.getTechById(techId);
    const filter = tech ? techSvc.getTechAreaWhere(tech, 'c') : null;

    const customers = db.prepare('SELECT id, name, phone, pppoe_username, genieacs_tag, hotspot_username, mac_address, area, onu_sn FROM customers').all();
    const allowedCustomerIds = new Set();
    for (const c of customers) {
      if (!filter || !filter.isRestricted || filter.areas.includes(techSvc.normalizeAreaName(c.area))) {
        allowedCustomerIds.add(c.id);
      }
    }
    const m35dev = require('../services/moneyAudit35Service');

    const result = await customerDevice.listAllDevices(1000, acs);
    if (!result.ok) return res.status(503).json({ success: false, acsOffline: true,
      message: 'TR-069 ACS offline / timeout, data modem belum terbaca. Jumlah ONU belum diketahui, bukan 0.',
      data: [], total: null,
      meta: { total: null, returned: 0, limit: 0, offset: 0, page: 1,
        totalPages: 1, hasMore: false, hasNext: false, nextPage: null,
        truncated: true, partial: true,
        failedServers: result.failedServers || [],
        sourceTotal: null, sourceTruncated: false,
        searchApplied: Boolean(search), statusApplied: Boolean(status && status !== 'all'),
        searched: 0,
        searchScope: 'ACS belum terbaca; pencarian tidak bisa membuktikan perangkat tidak ada.' } });

    const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap(
      techPppoeRouters().map((r) => r.id)).catch(() => new Map());
    let devices = result.devices.map(d => {
      const rawUser = customerDevice.extractPppoeUser(d);
      const pppoeUser = (typeof rawUser === 'string' ? rawUser : (rawUser && rawUser._value ? String(rawUser._value) : '')).trim();
      const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
      const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
      const pu = String(mapped.pppoeUsername || '').trim();
      // Audit35: resolusi atas SEMUA pelanggan; duplikat lintas
      // wilayah ambigu, tidak ditebak jadi milik teknisi ini.
      // Audit37 #8: identitas daftar sama perintah (tag,
      // deviceId, PPPoE, MAC utuh); ambigu tidak ditebak.
      const resolved35 = techAudit32.resolveDeviceCustomer(customers,
        { pppoeUsername: pu, deviceId: d._id,
          tags: Array.isArray(d._tags) ? d._tags : [],
          macAddresses: techAudit32.deviceMacAddresses(d),
          identities: [...techAudit32.devicePppoeUsernames(d),
            ...techAudit32.deviceSerialNumbers(d),
            mapped.serialNumber || ''] });
      const customer = resolved35.customer;
      return {
        id: String(d._id || ''),
        tag: String(d._tags?.[0] || d._id || ''),
        serialNumber: String(mapped.serialNumber || '-'),
        status: String(mapped.status || 'offline').toLowerCase(),
        pppoeIP: String(mapped.pppoeIP || '-'),
        pppoeUsername: String(mapped.pppoeUsername || '-'),
        rxPower: String(mapped.rxPower || '-'),
        uptime: String(mapped.uptime || '-'),
        model: String(mapped.model || ''), // kosong jujur, tidak dikarang
        softwareVersion: String(mapped.softwareVersion || '-'),
        ssid: String(mapped.ssid || '-'),
        customerId: customer ? customer.id : null,
        mappingStatus: resolved35.mappingStatus,
        customerName: customer ? customer.name
          : (resolved35.ambiguous ? 'Mapping belum cocok' : 'Belum Terikat Pelanggan'),
        customerPhone: customer ? customer.phone : '-',
        manufacturer: String(d._deviceId?._Manufacturer || d._deviceId?.Manufacturer || '')
      };
    });

    if (!['admin', 'root'].includes(String(req.tech?.role || ''))) {
      // Perangkat tak terpetakan hanya Admin; wilayah membatasi lagi.
      devices = devices.filter(d => d.customerId &&
        (!filter || !filter.isRestricted || allowedCustomerIds.has(d.customerId)));
    }

    const searched35 = devices.length;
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

    // Audit35 integrasi: APK mengirim page+limit halaman berikut;
    // offset eksplisit tetap didukung. Limit tidak sah = default
    // jujur (semua terbaca, maks 500/halaman), bukan NaN/0.
    const rawLimit35 = Math.floor(Number(req.query.limit));
    const limit35 = Number.isFinite(rawLimit35) && rawLimit35 > 0
      ? Math.min(500, rawLimit35)
      : Math.min(500, Math.max(1, devices.length || 1));
    const rawPage35 = Math.floor(Number(req.query.page));
    const rawOffset35 = Math.floor(Number(req.query.offset));
    const offset35 = Number.isFinite(rawOffset35) && rawOffset35 >= 0 &&
        req.query.offset !== undefined
      ? rawOffset35
      : (Number.isFinite(rawPage35) && rawPage35 > 1
        ? (rawPage35 - 1) * limit35 : 0);
    const page35 = devices.slice(offset35, offset35 + limit35);
    const meta35 = m35dev.devicesMeta({ total: devices.length,
      returned: page35.length, limit: limit35, offset: offset35,
      partial: result.partial, failedServers: result.failedServers || [],
      sourceTotal: result.totalBeforeSlice ?? null,
      sourceTruncated: result.truncated === true,
      searchApplied: Boolean(search), searched: searched35,
      statusApplied: Boolean(status && status !== 'all') });
    res.json({ success: true, data: page35, meta: meta35,
      total: devices.length });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data TR-069: ' + e.message });
  }
});

router.post('/app/tech/tr069/device/ssid', requireTechApiAuth, async (req, res) => {
  try {
    const { tag } = req.body;
    const ssid = String(req.body.ssid || '').trim();
    if (!tag || !ssid) return res.status(400).json({ success: false, message: 'Tag perangkat dan SSID baru wajib diisi' });

    const techId = resolveTechId(req);
    if (!checkTechApiTagAccess(techId, tag, req)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }

    // Audit 30: hasil objek per band; ok hanya sukses penuh,
    // parsial dilaporkan jujur (WA tetap dikirim dgn catatan).
    const result = await customerDevice.updateSSID(tag, ssid);
    const ok = result.ok === true;
    if (ok || result.partial) {
      // WA notification to customer
      try {
        const settings = getSettingsWithCache();
        if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false) === true) {
          // Penerima WA hanya pemetaan persis (audit 32 #1):
          // sandi WiFi tidak dikirim ke pelanggan tebakan prefix.
          const cust = techAudit32.exactCustomerForDeviceTag(db, tag).customer;
          if (cust && cust.phone) {
            const { sendWA } = await import('../services/whatsappBot.mjs');
            const now = new Date().toLocaleString('id-ID');
            const msg = `📡 *PERUBAHAN NAMA WIFI (SSID)*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `Nama WiFi (SSID) modem Anda telah berhasil diubah menjadi:\n` +
              `📶 *${ssid}*\n\n` +
              `Silakan hubungkan perangkat Anda ke nama WiFi yang baru.` +
              (result.ssid5g ? `\nNama WiFi 5GHz: *${result.ssid5g}*` : '') +
              customerDevice.wifiPartialNote(result);
            await sendWA(cust.phone, msg, { category: 'notification', recipientRole: 'customer', customerName: cust.name || '', customerContext: 'wifi', dedupeKey: customerDevice.wifiChangeDedupeKey('ssid', cust.id, ssid, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
          }
        }
      } catch (_) {}

      if (ok) {
        res.json({ success: true, partial: false, data: { tag: String(tag), ssid, ssid5g: result.ssid5g, action: 'ssid' }, message: `Nama WiFi (SSID) berhasil diubah menjadi "${ssid}"!` });
      } else {
        res.json({ success: false, partial: true, data: { tag: String(tag), ssid, ssid5g: result.ssid5g, action: 'ssid', appliedBands: result.appliedBands, failedBands: result.failedBands }, message: result.message });
      }
    } else {
      res.status(400).json({ success: false, partial: false, message: result.message || 'Gagal mengubah SSID. Pastikan perangkat terhubung ke TR-069.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error update SSID: ' + e.message });
  }
});

router.post(['/app/tech/tr069/device/password', '/app/tech/tr069/device/kata sandi'], requireTechApiAuth, async (req, res) => {
  try {
    const { tag } = req.body;
    // Audit 29 #7: satu nilai kanonis. Dulu modem menerima
    // trim, WA mengirim mentah ber-spasi, dan panjang dicek
    // sebelum trim (spasi ikut dihitung) -> sandi WA beda
    // dari sandi modem.
    const password = customerDevice.normalizeWifiPassword(req.body.password);
    if (!tag || password.length < 8 || password.length > 63) {
      return res.status(400).json({ success: false, message: 'Password WiFi wajib 8-63 karakter (spasi di awal/akhir tidak dihitung)' });
    }

    const techId = resolveTechId(req);
    if (!checkTechApiTagAccess(techId, tag, req)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }

    const result = await customerDevice.updatePassword(tag, password);
    const ok = result.ok === true;
    if (ok || result.partial) {
      // WA notification to customer
      try {
        const settings = getSettingsWithCache();
        if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false) === true) {
          // Penerima WA hanya pemetaan persis (audit 32 #1):
          // sandi WiFi tidak dikirim ke pelanggan tebakan prefix.
          const cust = techAudit32.exactCustomerForDeviceTag(db, tag).customer;
          if (cust && cust.phone) {
            const { sendWA } = await import('../services/whatsappBot.mjs');
            const now = new Date().toLocaleString('id-ID');
            const msg = `🔑 *PERUBAHAN SANDI WIFI*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `Password WiFi modem Anda telah berhasil diperbarui menjadi:\n` +
              `🔐 *${password}*\n\n` +
              `Silakan gunakan sandi baru untuk terhubung.` +
              customerDevice.wifiPartialNote(result);
            await sendWA(cust.phone, msg, { category: 'alert', recipientRole: 'customer', customerName: cust.name || '', customerContext: 'wifi', dedupeKey: customerDevice.wifiChangeDedupeKey('password', cust.id, password, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
          }
        }
      } catch (_) {}

      if (ok) {
        res.json({ success: true, partial: false, data: { tag: String(tag), action: 'password' }, message: `Password WiFi berhasil diubah!` });
      } else {
        res.json({ success: false, partial: true, data: { tag: String(tag), action: 'password', appliedBands: result.appliedBands, failedBands: result.failedBands }, message: result.message });
      }
    } else {
      res.status(400).json({ success: false, partial: false, message: result.message || 'Gagal mengubah password WiFi. Pastikan perangkat terhubung ke TR-069.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error update Password WiFi: ' + e.message });
  }
});

router.post(['/app/tech/tr069/device/reboot', '/app/tech/tr069/device/mulai ulang'], requireTechApiAuth, async (req, res) => {
  try {
    const { tag } = req.body;
    if (!tag) return res.status(400).json({ success: false, message: 'Tag / ID perangkat tidak valid' });

    const techId = resolveTechId(req);
    if (!checkTechApiTagAccess(techId, tag, req)) {
      return res.status(403).json({ success: false, message: 'Akses ditolak: Perangkat di luar wilayah tugas Anda' });
    }

    // Audit 30: requestReboot mengembalikan objek {ok,message};
    // objek {ok:false} itu truthy — dulu selalu sukses palsu.
    const result = await customerDevice.requestReboot(tag);
    if (result && result.ok === true) {
      res.json({ success: true, data: { tag: String(tag), action: 'reboot' }, message: 'Perintah Reboot berhasil dikirim ke Modem ONT melalui TR-069!' });
    } else {
      res.status(400).json({ success: false, message: (result && result.message) || 'Gagal mengirim perintah reboot. Pastikan perangkat terhubung ke TR-069.' });
    }
  } catch (e) {
    res.status(500).json({ success: false, message: 'Error reboot TR-069: ' + e.message });
  }
});

// ─── TEKNISI NATIVE: PASANG BARU PELANGGAN ──────────────────────────────────
router.get('/app/tech/customers/options', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const filter = techAreaFilter(actor);

    // Audit 22 #2 sapu kelas sama: harga paket (price/promo/
    // prorata) dan host router tidak dikirim ke teknisi; cukup
    // nama + kecepatan + masa aktif untuk pasang baru.
    // Audit 31: paket nonaktif tidak ditawarkan; router hanya
    // MikroTik PPPoE aktif (voucher/nonaktif disaring).
    const pkgs = techInstallGuard.activeInstallPackages(
      customerSvc.getAllPackages() || []).map(p => ({
      id: p.id, name: p.name,
      speed_down: p.speed_down, speed_up: p.speed_up,
      description: p.description || '',
      billing_type: p.billing_type, duration_days: p.duration_days,
      is_active: p.is_active, router_id: p.router_id ?? null,
      router_name: p.router_name || null,
      customer_count: p.customer_count
    }));
    const routers = techInstallGuard.installPppoeRouters(
      db.prepare('SELECT id, name, description, is_active FROM routers').all() || [],
      mikrotikService.voucherRouterInfo())
      .map(r => ({ id: r.id, name: r.name }));
    // Audit 32 #6: used_ports hitungan nyata pelanggan+AP+
    // ODP anak (guard bersama), bukan pelanggan saja.
    let odps = (db.prepare('SELECT id, name, port_capacity FROM odps').all() || [])
      .map((o) => {
        const usage = techInstallGuard.odpUsage(db, o.id);
        return { id: o.id, name: o.name, total_ports: o.port_capacity,
          used_ports: usage ? usage.usedCount : 0,
          remaining_ports: usage ? usage.remaining : 0 };
      });
    let areas = db.prepare('SELECT id, name FROM areas ORDER BY name ASC').all() || [];

    if (filter.isRestricted) {
      areas = areas.filter(a => filter.areas.includes(techSvc.normalizeAreaName(a.name)));
      // Audit 25 #1: ODP pilihan pasang baru hanya yang
      // langsung melayani wilayah tugas (wilayah diturunkan
      // dari pelanggan); ODP kosong/wilayah lain dibuang.
      odps = techDirectOdps(actor, odps);
    }

    // Audit37 #4: pilihan Profile Isolir hanya 'isolir' +
    // setting Admin tervalidasi; keberadaan di router tujuan
    // diverifikasi lagi saat POST.
    const isolirProfiles = techInstallGuard.isolirProfileAllowlist({
      settingProfile: getSetting('isolir_profile', 'isolir'),
      packageNames: (customerSvc.getAllPackages() || [])
        .map((pkg) => pkg.name)
    }).map((name, _i, list) => ({ name,
      isDefault: name === techInstallGuard
        .defaultTechIsolirProfile(list) }));
    res.json({ success: true, data: { packages: pkgs, routers, odps, areas, isolirProfiles } });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.post('/app/tech/customers/create', requireTechApiAuth, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Nama pelanggan wajib diisi' });

    const actor = resolveTechActor(req);
    const tech = actor.tech;
    const filter = techAreaFilter(actor);
    let area = String(req.body.area || '').trim();
    if (filter.isRestricted) {
      if (!area) {
        area = filter.areas[0] || '';
      } else if (!filter.areas.includes(techSvc.normalizeAreaName(area))) {
        return res.status(403).json({ success: false, message: `Anda hanya dapat mendaftarkan pelanggan di wilayah tugas Anda (${tech.area})` });
      }
      if (!area) {
        return res.status(403).json({ success: false, message: 'Wilayah tugas Anda belum ditentukan; hubungi Admin.' });
      }
    }

    const parsedPkgTech = customerSvc.parsePackageIdInput(req.body.package_id);
    if (!parsedPkgTech.ok) {
      return res.status(400).json({ success: false, message: parsedPkgTech.message });
    }
    if (parsedPkgTech.value !== null) {
      const pkgTech = customerSvc.getPackageById(parsedPkgTech.value);
      if (!pkgTech) {
        return res.status(400).json({ success: false, message: 'Paket yang dipilih tidak ditemukan. Muat ulang daftar paket.' });
      }
      // Audit 31: paket nonaktif ditolak pasang baru walau
      // package_id dikirim paksa di luar daftar options.
      try { techInstallGuard.assertInstallPackageActive(pkgTech); }
      catch (e) {
        return res.status(400).json({ success: false, message: e.message });
      }
    }
    // Audit 31: router_id wajib MikroTik PPPoE aktif; router
    // voucher/nonaktif/tidak dikenal ditolak sebelum dibuat.
    let routerIdTech = null;
    try {
      routerIdTech = techInstallGuard.validateInstallRouterId(
        req.body.router_id,
        db.prepare('SELECT id, name, description, is_active FROM routers').all() || [],
        mikrotikService.voucherRouterInfo());
    } catch (e) {
      return res.status(400).json({ success: false, message: e.message });
    }
    // Audit 32 #6: guard ODP bersama web+API (kapasitas nyata
    // pelanggan+AP+anak, port PON dobel) dicek awal di sini
    // dan dicek ulang di dalam transaksi pembuatan di bawah.
    let odpIdTech = null;
    const ponPortTech = String(req.body.pon_port || '').trim().slice(0, 40);
    if (req.body.odp_id) {
      odpIdTech = customerSvc.strictPositiveId(req.body.odp_id);
      if (odpIdTech === null) return res.status(400).json({ success: false, message: 'ODP tidak valid.' });
      if (!db.prepare('SELECT id FROM odps WHERE id = ?').get(odpIdTech)) {
        return res.status(404).json({ success: false, message: 'ODP tidak ditemukan.' });
      }
      // Audit 25 #1: odp_id wilayah lain/kosong ditolak untuk
      // teknisi terbatas sebelum pelanggan dibuat.
      if (!techOdpDirectAllowed(actor, odpIdTech,
          db.prepare('SELECT id FROM odps').all())) {
        return res.status(403).json({ success: false, message: 'ODP berada di luar wilayah tugas Anda.' });
      }
      try {
        techInstallGuard.assertOdpSlotAvailable(db, odpIdTech, ponPortTech);
      } catch (e) {
        return res.status(e.statusCode || 409).json({ success: false, message: e.message });
      }
    }
    const pppoeUsernameTech = String(req.body.pppoe_username || '').trim();
    const pppoePasswordTech = String(req.body.pppoe_password || '').trim();
    // Audit 29 #1: dulu password kosong diam-diam menjadi
    // 123456 (semua pasang baru sandinya sama + mudah ditebak,
    // teknisi/pelanggan tidak diberi tahu). Wajib eksplisit.
    if (pppoeUsernameTech && !pppoePasswordTech) {
      return res.status(400).json({ success: false,
        message: 'Password PPPoE wajib diisi bila username PPPoE diisi. Password tidak dibuatkan otomatis.' });
    }
    if (pppoePasswordTech === '123456') {
      return res.status(400).json({ success: false,
        message: 'Password PPPoE tidak boleh 123456. Isi password lain.' });
    }
    // Audit35: username PPPoE wajib router PPPoE aktif (samakan
    // web); tanpa router secret diam-diam not_requested dilarang.
    if (pppoeUsernameTech && !routerIdTech) {
      return res.status(400).json({ success: false,
        message: 'Username PPPoE wajib memilih router PPPoE aktif agar secret MikroTik benar-benar dibuat. Pilih router PPPoE dulu.' });
    }
    if (pppoePasswordTech && pppoePasswordTech.length < 6) {
      return res.status(400).json({ success: false,
        message: 'Password PPPoE minimal 6 karakter.' });
    }
    // Audit37 #4 + Audit38 #6: isolir_profile kiriman API
    // tidak lagi diabaikan diam-diam / bebas: hanya allowlist
    // server dan wajib ada di router tujuan. Kosong/tidak
    // dikirim = setting Admin custom tervalidasi (bukan
    // selalu 'isolir') dan tetap diverifikasi ke router.
    let isolirProfileTech = 'isolir';
    {
      const rawIsolirTech = req.body.isolir_profile;
      const allowTech = techInstallGuard.isolirProfileAllowlist({
        settingProfile: getSetting('isolir_profile', 'isolir'),
        packageNames: (customerSvc.getAllPackages() || [])
          .map((pkg) => pkg.name)
      });
      try {
        const allowedTech = techInstallGuard.validateTechIsolirProfile(
          rawIsolirTech, allowTech);
        if (!routerIdTech) {
          if (allowedTech.toLowerCase() !== 'isolir') {
            return res.status(400).json({ success: false,
              message: 'Profile Isolir "' + allowedTech + '" wajib memilih router tujuan agar keberadaan profilnya bisa diverifikasi.' });
          }
          isolirProfileTech = allowedTech;
        } else {
          const profilesTech =
            await mikrotikService.getPppoeProfiles(routerIdTech);
          isolirProfileTech =
            techInstallGuard.validateTechIsolirProfileOnRouter(
              allowedTech, allowTech, profilesTech);
        }
      } catch (e) {
        return res.status(400).json({ success: false,
          message: e.statusCode ? e.message
            : 'Daftar profil router tujuan belum terbaca (' +
              e.message + '); pelanggan belum dibuat.' });
      }
    }
    const customerData = {
      name,
      phone: String(req.body.phone || '').trim(),
      address: String(req.body.address || '').trim(),
      area,
      package_id: parsedPkgTech.value,
      pppoe_username: pppoeUsernameTech,
      pppoe_password: pppoePasswordTech,
      router_id: routerIdTech,
      odp_id: odpIdTech,
      pon_port: ponPortTech,
      lat: String(req.body.lat || '').trim(),
      lng: String(req.body.lng || '').trim(),
      isolir_profile: isolirProfileTech,
      install_date: techTodayLocal(),
      notes: String(req.body.notes || 'Pasang Baru via Teknisi APK').trim(),
      // Audit 31: status/auto_isolate/isolate_day terkunci
      // default aman; isian teknisi ketiganya diabaikan.
      ...techInstallGuard.techInstallDefaults()
    };

    // Username PPPoE unik (trim + tidak peka huruf) ditegakkan
    // customerService.createCustomer untuk semua jalur.

    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pendaftaran pelanggan baru');
    // Audit35: idempotency persisten teknisi+clientRequestId;
    // retry sama hasil lama, kunci sama isi beda konflik.
    const clientReqId35 = String(req.body.clientRequestId || req.body.client_request_id ||
      req.body.idempotency_key || req.headers['idempotency-key'] || '').trim().slice(0, 128);
    const idemScope35 = clientReqId35
      ? 'tech-customer-create:' + (actor.techId || actor.role || '') + ':' + clientReqId35 : '';
    if (idemScope35) {
      // Audit36 #6: sidik mencakup lat/lng/notes juga; dulu
      // kunci sama + lokasi/catatan beda terbaca duplikat
      // sukses padahal isi berubah.
      const fp35 = [name, customerData.phone, customerData.address, area,
        customerData.package_id, customerData.pppoe_username, customerData.router_id,
        customerData.odp_id, customerData.pon_port,
        customerData.lat, customerData.lng, customerData.notes,
        customerData.isolir_profile,
        crypto.createHash('sha256').update(String(customerData.pppoe_password || '')).digest('hex').slice(0, 16)
      ].join(':');
      const claim35 = moneyIdemStore.claim(idemScope35, fp35);
      if (claim35.state === 'done') {
        const prior35 = claim35.result || {};
        // Audit36 #6: secret MikroTik gagal BUKAN hasil akhir.
        // Retry kunci+isi sama melanjutkan pembuatan secret
        // pelanggan yang sama (upsert idempoten), bukan
        // mengembalikan gagal lama selamanya dan bukan
        // membuat pelanggan kedua.
        if (prior35.mikrotikSecret === 'failed' &&
            customerData.pppoe_username && customerData.router_id &&
            Number(prior35.customerId) > 0) {
          try {
            const pkgRetry = customerData.package_id
              ? customerSvc.getPackageById(customerData.package_id) : null;
            await mikrotikService.upsertPppoeSecret(customerData.router_id, {
              name: customerData.pppoe_username,
              password: customerData.pppoe_password,
              profile: pkgRetry?.name || 'default',
              comment: `Pelanggan #${prior35.customerId}: ${customerData.name}`
            });
            const healed35 = { ...prior35, mikrotikSecret: 'created',
              mikrotikError: null, duplicate: true,
              message: `Pelanggan "${name}" sudah tersimpan dan secret PPPoE MikroTik sekarang berhasil dibuat.` };
            try {
              db.prepare(`UPDATE money_idempotency_keys
                SET result_json = ?, updated_at = ?
                WHERE scope_key = ? AND state = 'done'`)
                .run(JSON.stringify(healed35), Date.now(), idemScope35);
            } catch (_) {}
            return res.json(healed35);
          } catch (retryErr) {
            return res.json({ ...prior35, duplicate: true,
              mikrotikError: retryErr.message,
              message: `Pelanggan "${name}" tersimpan di database, TETAPI secret PPPoE MikroTik masih GAGAL dibuat (${retryErr.message}). Coba lagi dengan kunci yang sama sesudah MikroTik pulih, atau laporkan ke Admin.` });
          }
        }
        return res.json({ ...prior35, duplicate: true });
      }
      if (claim35.state === 'pending') return res.status(409).json({ success: false,
        message: 'Pasang baru ini sedang diproses. Tunggu, jangan simpan lagi.' });
      if (claim35.state === 'conflict') return res.status(409).json({ success: false,
        message: 'Isi form berubah untuk kunci anti-dobel yang sama. Muat ulang lalu coba lagi.' });
      moneyIdemStore.beginEffect(idemScope35);
    }
    let created;
    try {
      created = techInstallGuard.createCustomerWithOdpGuard(
        db, customerData.odp_id, customerData.pon_port,
        () => customerSvc.createCustomer(customerData));
    } catch (createErr) {
      // Transaksi ODP+INSERT pelanggan rollback / INSERT atomik
      // gagal = terbukti pelanggan tidak masuk. Reset klaim
      // (fingerprint dipertahankan): retry kunci+isi sama jalan
      // aman, isi beda tetap konflik. MikroTik belum disentuh.
      if (typeof idemScope35 !== 'undefined' && idemScope35)
        moneyIdemStore.resetProvenNoEffect(idemScope35,
          'create pelanggan transaksi rollback, baris tidak masuk');
      throw createErr;
    }
    const inserted = created.inserted;
    const newId = Number(inserted.lastInsertRowid);

    // Hasil DB vs MikroTik dilaporkan terpisah dan jujur.
    let mikrotikSecret = 'not_requested';
    let mikrotikError = null;
    if (customerData.pppoe_username && customerData.router_id) {
      try {
        const pkg = customerData.package_id ? customerSvc.getPackageById(customerData.package_id) : null;
        await mikrotikService.upsertPppoeSecret(customerData.router_id, {
          name: customerData.pppoe_username,
          password: customerData.pppoe_password,
          profile: pkg?.name || 'default',
          comment: `Pelanggan #${newId}: ${customerData.name}`
        });
        mikrotikSecret = 'created';
      } catch (mErr) {
        mikrotikSecret = 'failed';
        mikrotikError = mErr.message;
        logger.error('[Tech Create Customer] MikroTik upsert error: ' + mErr.message);
      }
    }

    // WA pendaftaran admin+pelanggan dedupe per pelanggan (sama web).
    let waRegistration = null;
    try { waRegistration = require('../services/techWaNotifyService').notifyNewRegistration({
      customerId: newId, name, phone: customerData.phone, address: customerData.address,
      packageName: customerData.package_id ? (customerSvc.getPackageById(customerData.package_id)?.name || '') : '',
      lat: customerData.lat, lng: customerData.lng }); } catch (_) {}
    const odpPortRecorded = created.odpPortRecorded;

    const payload35 = {
      success: true,
      dbSaved: true,
      mikrotikSecret,
      mikrotikError,
      odpPortRecorded, waRegistrationQueued: waRegistration ? waRegistration.whatsappQueued : 0,
      message: mikrotikSecret === 'failed'
        ? `Pelanggan "${name}" tersimpan di database, TETAPI secret PPPoE MikroTik GAGAL dibuat (${mikrotikError}). Laporkan ke Admin; pelanggan belum bisa login PPPoE.`
        : mikrotikSecret === 'created'
          ? `Pelanggan "${name}" berhasil didaftarkan dan secret PPPoE MikroTik dibuat.`
          : `Pelanggan "${name}" berhasil didaftarkan di database (secret MikroTik tidak diminta).`,
      customerId: newId
    };
    if (typeof idemScope35 !== 'undefined' && idemScope35) moneyIdemStore.complete(idemScope35, payload35);
    res.json(payload35);
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.statusCode ? e.message : 'Gagal mendaftarkan pelanggan: ' + e.message });
  }
});

// ─── TEKNISI NATIVE: ABSENSI ────────────────────────────────────────────────
router.get('/app/tech/attendance/today', requireTechApiAuth, (req, res) => {
  try {
    const techId = resolveTechId(req);
    const { getSetting } = require('../config/settingsManager');
    const companyName = getSetting('company_header', 'GOBESNET');
    // Status membaca definisi sesi yang SAMA dengan gerbang
    // tugas: sesi kemarin belum pulang = zombie, tugas
    // terkunci sampai absen pulang + masuk baru.
    const session = techAttendanceSession(techId);
    if (session.zombieSession && String(req.tech?.role || '') === 'tech') {
      try {
        techWaNotify.notifyAttendanceZombie({
          technicianId: techId, techName: req.tech?.name || '',
          sessionDate: session.sessionDate });
      } catch (_) {}
    }
    const today = session.current;
    const isAdmin = String(req.tech?.role || '') !== 'tech';
    const dailyReport = techDailyReportForSession(techId, session);
    const checkedIn = session.checkedIn;
    res.json({
      success: true,
      data: {
        ...(today || {}),
        // v188: status = definisi sesi server, BUKAN status baris
        // mentah. Sesi kemarin belum pulang barisnya masih
        // 'checked_in' tetapi sesinya zombie dan tugas terkunci;
        // menyebar status mentah membuat APK membuka SPK tanpa
        // absen hari ini (screenshot AYUNG 31 Des 00.44).
        status: session.status,
        companyName,
        attendanceRequired: !isAdmin,
        checkedIn,
        tasksLocked: !isAdmin && session.tasksLocked,
        sessionDate: session.sessionDate,
        todayDate: session.todayDate,
        previousDaySession: session.previousDaySession,
        zombieSession: Boolean(session.zombieSession),
        attendanceStatus: session.status,
        dailyReportSubmitted: Boolean(dailyReport),
        dailyReportDate: dailyReport ? dailyReport.report_date : null,
        checkoutRequiresDailyReport: !isAdmin && !session.zombieSession
      }
    });
  } catch (e) {
    logger.error('[Absensi] today teknisi gagal: ' + (e && e.stack || e));
    res.status(500).json({ success: false, message: e.message });
  }
});

// Selfie absensi dipertahankan, tetapi server memeriksa waktu ambil +
// akun pemilik foto dan menolak berkas/cap waktu yang pernah dipakai.
function validateStaffSelfie(body, employeeType, employeeId, photoBuffer, opts = {}) {
  const meta = attendanceSelfie.validateSelfieMeta({
    capturedAt: body?.photoCapturedAt ?? body?.photo_captured_at ?? body?.capturedAt ?? body?.captured_at,
    photoAccountId: body?.photoAccountId ?? body?.photo_account_id ?? body?.photoTechId,
    accountId: employeeId,
    queued: Boolean(opts.idempotent)
  });
  // Server tidak membuktikan wajah (tanpa library deteksi wajah;
  // APK FaceGuard tepat-satu-wajah): gambar terlalu kecil/polos
  // bukan selfie ditolak jujur, wajah asli tidak ditolak.
  try { assertSelfieLooksLikePhoto(photoBuffer); }
  catch (e) { throw techErr(400, e.message); }
  // Hash dari buffer tersanitasi (EXIF dibuang): foto sama dengan
  // EXIF berbeda tetap terdeteksi dipakai ulang (audit 13 #29).
  const sha256 = crypto.createHash('sha256')
    .update(sanitizeImageBuffer(photoBuffer).buffer).digest('hex');
  attendanceSelfie.assertSelfieNotReused(db, {
    sha256, capturedAtText: meta.capturedAtText,
    employeeType, employeeId
  });
  return { sha256, capturedAtText: meta.capturedAtText,
    capturedAtMs: meta.capturedAtMs, queued: Boolean(opts.idempotent) };
}
function validateTechSelfie(body, techId, photoBuffer, opts = {}) {
  return validateStaffSelfie(body, 'technician', techId, photoBuffer, opts);
}
function attendanceCheckinCore(actor, body = {}, fileBuffer = null, opts = {}) {
    if (actor.isAdmin) throw techErr(403, 'Absensi hanya untuk akun teknisi.');
    const techId = actor.techId;
    const tech = actor.tech;
    const attendanceSvc = require('../services/attendanceService');
    // Duplicate HANYA exact hash+capturedAt+owner+fase; status hari
    // ini cocok saja tidak cukup (foto beda tidak boleh dianggap
    // tercatat lalu antrean terhapus).
    const retryIn = staffAttendanceRetry(body || {}, 'technician', techId, 'in', fileBuffer);
    if (retryIn) return { ...attendanceEcho(retryIn, retryIn.id, 'checked_in', true),
      message: 'Check-in sudah tercatat.' };
    const sessionIn = techAttendanceSession(techId);
    if (sessionIn.checkedIn || sessionIn.active) {
      throw techErr(400, sessionIn.zombieSession || sessionIn.previousDaySession
        ? `Anda masih tercatat absen masuk sejak ${sessionIn.sessionDate} dan belum absen pulang; sesi itu tidak berlaku hari ini. Absen pulang dulu untuk menutup sesi lama, baru absen masuk lagi.`
        : 'Anda sudah melakukan check-in hari ini!');
    }
    // Sesudah check-out boleh check-in lagi (mis. salah pencet / tugas tambahan).

    const { note, photo } = body || {};
    // GPS wajib dari perangkat; koordinat kantor tidak dipakai sebagai pengganti.
    const gps = techLatLng(body?.lat, body?.lng, true);
    validateAttendanceGpsMeta(body || {});
    try { assertMockFlagPresent(body || {}); }
    catch (e) { throw techErr(400, e.message); }
    const lat = String(gps.lat);
    const lng = String(gps.lng);
    // Foto absensi wajib & terverifikasi server-side (multipart field photo / base64).
    const photoBuffer = fileBuffer || decodeBase64Image(photo, 'Foto absensi');
    if (!photoBuffer) throw techErr(400, 'Foto absensi wajib dikirim.');
    const locCheck = attendanceSvc.validateLocation(lat, lng);
    if (!locCheck.valid) throw techErr(400, locCheck.message);
    const selfie = validateTechSelfie(body, techId, photoBuffer, opts);
    const savedPhoto = saveVerifiedImage(photoBuffer, 'attendance', `attendance-tech-${techId}`, 1024);
    const photoPath = savedPhoto.filePath;

    // Audit 22 #7: antrean offline tercatat pada cap selfie
    // terverifikasi + penanda offline di kolom & catatan;
    // jalur langsung tetap waktu server.
    const offlineSync = Boolean(opts.idempotent);
    const syncTime = techNowLocal();
    const checkinNote = String(note || 'Check-in via APK Native Teknisi') +
      (offlineSync
        ? ` [Absen offline: selfie ${selfie.capturedAtText}, sinkron ${syncTime}]`
        : '');
    let result;
    try {
      result = attendanceSvc.checkIn({
      employee_type: 'technician',
      employee_id: techId,
      employee_name: tech?.name || actor.tech?.name || 'Teknisi Lapangan',
      lat,
      lng,
      note: checkinNote,
      photo: photoPath,
      photoSha256: selfie.sha256,
      photoCapturedAt: selfie.capturedAtText,
      offlineSync,
      recordedAt: offlineSync ? selfie.capturedAtText : null
      });
    } catch (e) { removeUploadedFile(photoPath); throw e; }
    try {
      const attendanceRow = db.prepare('SELECT * FROM attendance WHERE id = ?')
        .get(Number(result.lastInsertRowid));
      adminNotify.notifyAttendance(attendanceRow, 'in');
    } catch (e) { logger.warn('[AdminNotify] absen masuk langsung: ' + e.message); }
    try {
      techWaNotify.notifyAttendance({
        attendanceId: Number(result.lastInsertRowid), type: 'checkin',
        techName: tech?.name || actor.tech?.name || 'Teknisi Lapangan',
        // WA memakai waktu selfie offline, bukan waktu sinkron.
        time: offlineSync ? selfie.capturedAtText : syncTime,
        offline: offlineSync, syncedAt: offlineSync ? syncTime : null,
        lat, lng, note: String(note || ''), photoPath
      });
    } catch (e) { logger.warn('[TechWA] absen masuk: ' + e.message); }
    try {
      techRouteHistory.recordPoint(db, {
        technicianId: techId, lat: gps.lat, lng: gps.lng, source: 'checkin',
        note: 'Absen masuk', clientRef: 'checkin-' + Number(result.lastInsertRowid)
      });
    } catch (e) { logger.warn('[TechRoute] titik absen masuk: ' + e.message); }
    const savedIn = db.prepare('SELECT * FROM attendance WHERE id = ?')
      .get(Number(result.lastInsertRowid));
    return { ...attendanceEcho(savedIn, Number(result.lastInsertRowid), 'checked_in', false),
      message: '✅ Check-in berhasil dicatat!' };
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
    const retryOut = staffAttendanceRetry(body || {}, 'technician', techId, 'out', fileBuffer);
    if (retryOut) return { ...attendanceEcho(retryOut, retryOut.id, 'checked_out', true),
      message: 'Check-out sudah tercatat.' };
    const sessionOut = techAttendanceSession(techId);
    const today = sessionOut.active;
    if (!today) {
      throw techErr(400, sessionOut.status === 'checked_out'
        ? 'Anda sudah check-out hari ini!'
        : 'Anda belum check-in!');
    }
    // Absen pulang wajib sesudah laporan kegiatan harian
    // terkirim, KECUALI menutup sesi zombie kemarin: laporan
    // tanggal lama tidak bisa dibuat belakangan dan gerbang
    // tugas terkunci, mewajibkannya = jalan buntu. Durasi
    // sesi zombie tetap ditandai review oleh attendanceService.
    const dailyReport = techDailyReportForSession(techId, sessionOut);
    if (!dailyReport && !sessionOut.zombieSession) {
      const e = techErr(403, sessionOut.previousDaySession
        ? `Kirim laporan kegiatan harian tanggal ${sessionOut.sessionDate} (atau hari ini) dulu (layar Absensi → Langkah 1 Kirim Laporan Kegiatan), baru absen pulang menutup sesi ${sessionOut.sessionDate}.`
        : 'Kirim laporan kegiatan harian dulu (layar Absensi → Langkah 1 Kirim Laporan Kegiatan), baru absen pulang.');
      e.code = 'DAILY_REPORT_REQUIRED'; throw e;
    }

    const { note, photo } = body || {};
    // GPS wajib dari perangkat; koordinat kantor tidak dipakai sebagai pengganti.
    const gps = techLatLng(body?.lat, body?.lng, true);
    validateAttendanceGpsMeta(body || {});
    try { assertMockFlagPresent(body || {}); }
    catch (e) { throw techErr(400, e.message); }
    const lat = String(gps.lat);
    const lng = String(gps.lng);
    // Foto absensi wajib & terverifikasi server-side (multipart field photo / base64).
    const photoBuffer = fileBuffer || decodeBase64Image(photo, 'Foto absensi');
    if (!photoBuffer) throw techErr(400, 'Foto absensi wajib dikirim.');
    const locCheck = attendanceSvc.validateLocation(lat, lng);
    if (!locCheck.valid) throw techErr(400, locCheck.message);
    const selfie = validateTechSelfie(body, techId, photoBuffer, opts);
    const savedPhoto = saveVerifiedImage(photoBuffer, 'attendance', `attendance-tech-${techId}`, 1024);
    const photoPath = savedPhoto.filePath;

    const offlineSync = Boolean(opts.idempotent);
    const syncTime = techNowLocal();
    const checkoutNote = String(note || 'Check-out via APK Native Teknisi') +
      (offlineSync
        ? ` [Absen offline: selfie ${selfie.capturedAtText}, sinkron ${syncTime}]`
        : '');
    try {
      attendanceSvc.checkOut(today.id, {
        lat,
        lng,
        note: checkoutNote,
        photo: photoPath,
        photoSha256: selfie.sha256,
        photoCapturedAt: selfie.capturedAtText,
        offlineSync,
        recordedAt: offlineSync ? selfie.capturedAtText : null
      });
    } catch (e) { removeUploadedFile(photoPath); throw e; }
    try {
      const doneRow = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
      try { adminNotify.notifyAttendance(doneRow, 'out'); }
      catch (e) { logger.warn('[AdminNotify] absen pulang langsung: ' + e.message); }
      techWaNotify.notifyAttendance({
        attendanceId: today.id, type: 'checkout',
        techName: doneRow?.employee_name || actor.tech?.name || 'Teknisi Lapangan',
        // check_out_time kini cap selfie bila offline (bukan sync).
        time: doneRow?.check_out_time || syncTime, lat, lng,
        offline: offlineSync, syncedAt: offlineSync ? syncTime : null,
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
    const savedOut = db.prepare('SELECT * FROM attendance WHERE id = ?').get(today.id);
    return { ...attendanceEcho(savedOut, today.id, 'checked_out', false),
      message: '✅ Check-out berhasil dicatat! Terima kasih atas dedikasi Anda hari ini.' };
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
  if (!requireIdemKey(req, res)) return;
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembuatan topup pelanggan');
  } catch (maintErr) {
    return res.status(503).json({ success: false, message: maintErr.message });
  }
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey
    ? 'api-customer-topup-create:' + req.customer.id + ':' + idemKey : '';
  try {
    const customerId = req.customer.id;
    const amount = Number(req.body.amount || 0);
    if (!Number.isInteger(amount) || amount < 10000 || amount > 5000000) {
      return res.status(400).json({ success: false, message: 'Top-up saldo harus Rp 10.000 sampai Rp 5.000.000 per transaksi.' });
    }
    // Pending lama kedaluwarsa jujur (>1 hari belum dibayar) dan
    // pending aktif dibatasi agar tidak spam baris/QR. Ambang
    // NOW_LOCAL sama dengan created_at (audit29), bukan
    // 'localtime' OS yang bisa UTC di STB.
    try {
      db.prepare(`UPDATE customer_topup_requests SET status = 'expired',
        updated_at = (NOW_LOCAL()) WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND created_at < datetime((NOW_LOCAL()), '-1 day')`).run(customerId);
    } catch (_) {}
    const pendingTopup = db.prepare(`SELECT COUNT(*) AS c FROM customer_topup_requests
      WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`).get(customerId);
    if (Number(pendingTopup?.c || 0) >= 3) {
      return res.status(409).json({ success: false,
        message: 'Masih ada 3 topup pending. Bayar atau tunggu kedaluwarsa dulu sebelum membuat topup baru.' });
    }
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, String(amount));
      if (claim.state === 'done') {
        // Retry kunci sama: status TERKINI, bukan pending basi.
        // Sudah paid/expired = QR tidak ditampilkan lagi.
        const doneData = { ...(claim.result?.data || {}) };
        const row0 = doneData.topupId
          ? db.prepare('SELECT status FROM customer_topup_requests WHERE id = ? AND customer_id = ?')
              .get(doneData.topupId, customerId) : null;
        if (row0?.status) doneData.status = row0.status;
        const st0 = String(doneData.status || '').toLowerCase();
        if (['paid','lunas','success','settlement','refunded','expired','failed','cancelled','canceled','deny'].includes(st0)) { // Audit45 integrasi topup lunas terminal; Audit46 sintaks
          doneData.qrisString = null;
        }
        return res.json({ ...claim.result, data: doneData, duplicate: true });
      }
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Topup ini sedang dibuat. Tunggu, jangan buat lagi.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Nominal topup berubah. Muat ulang lalu coba lagi.' });
      moneyIdemStore.beginEffect(idemScope);
    }

    const customer = req.customer;

    // Jalur topup ini QRIS statis murni: bila QRIS statis
    // dimatikan/belum terkonfigurasi, tolak jujur sebelum kode
    // unik dialokasikan dan baris topup dibuat (audit18).
    const settings = getSettingsWithCache();
    if (!paymentSvc.isGatewayConfigured(settings, 'qris_static')) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'QRIS statis nonaktif sebelum baris topup dibuat');
      return res.status(409).json({ success: false,
        message: 'QRIS topup sedang tidak aktif di server. Topup tidak dibuat; hubungi admin.' });
    }

    // Generate unique code without collision across all tables
    const prefCode = (customerId > 0) ? ((customerId % 499 === 0) ? 499 : (customerId % 499)) : null;
    const { uniqueCode, amountUnique: totalAmount } = uniqueCodeService.allocateUniqueCode(amount, {
      preferredCode: prefCode,
      randomize: false
    });

    // QRIS dinamis WAJIB jadi sebelum baris topup dibuat: payload
    // statis (nominal tidak tertanam) tidak boleh ditampilkan,
    // pelanggan bisa membayar nominal tanpa kode unik.
    const staticPayload = String(
      settings.qris_static_payload || settings.qris_string || settings.qris_payload || '').trim();
    let qrisPayload = '';
    try {
      qrisPayload = qrisUtil.convertStaticQrisToDynamic(
        staticPayload, totalAmount);
    } catch (_) { qrisPayload = ''; }
    if (!qrisPayload || qrisPayload === staticPayload) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'QRIS belum terbaca sebelum baris topup dibuat');
      return res.status(409).json({ success: false,
        message: 'QRIS topup belum terbaca di server. Topup tidak dibuat; hubungi admin.' });
    }

    const ins = db.prepare(`
      INSERT INTO customer_topup_requests (
        customer_id, amount, payment_gateway, payment_order_id, payment_link,
        qris_unique_code, qris_amount_unique, qris_assigned_at, status
      ) VALUES (?, ?, 'qris_static', '', '', ?, ?, (NOW_LOCAL()), 'pending')
    `).run(customerId, amount, uniqueCode, totalAmount);
    const reqId = Number(ins.lastInsertRowid);

    const payLink = `/customer/topup/pay/${reqId}`;
    db.prepare('UPDATE customer_topup_requests SET payment_order_id = ?, payment_link = ?, payment_reference = ?, payment_payload = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
      .run(`TOPUP-${reqId}`, payLink, `TOPUP-${reqId}`, JSON.stringify({ total_amount: totalAmount, unique_code: uniqueCode, qris_string: qrisPayload }), reqId);

    const payload = {
      success: true, duplicate: false,
      data: {
        topupId: reqId,
        amount: amount,
        uniqueCode: uniqueCode,
        totalAmount: totalAmount,
        qrisString: String(qrisPayload || '').trim() || null,
        status: 'pending'
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    // Gagal sebelum baris topup jadi = pasti, kunci dilepas paksa
    // agar tidak macet; gagal sesudah insert hasil belum pasti,
    // kunci dipertahankan (retry mengembalikan topup yang sama).
    if (idemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(500).json({ success: false, uncertain: true, message: e.message });
  }
});

router.get('/app/customer/topup/status/:id', requireCustomerApiAuth, (req, res) => {
  try {
    const reqId = require('../utils/moneyStatus').strictPositiveId44(req.params.id); // Audit45 integrasi ID ketat
    if (reqId === null) return res.status(404).json({ success: false, message: 'Data topup tidak ditemukan' });
    const row = db.prepare('SELECT * FROM customer_topup_requests WHERE id = ? AND customer_id = ?').get(reqId, req.customer.id);
    if (!row) return res.status(404).json({ success: false, message: 'Data topup tidak ditemukan' });

    const cust = db.prepare('SELECT balance FROM customers WHERE id = ?').get(row.customer_id);
    let pObj = {};
    try { pObj = row.payment_payload ? JSON.parse(row.payment_payload) : {}; } catch (_) {}
    const st = String(row.status || '').trim().toLowerCase();
    const terminal = ['paid','lunas','success','settlement','refunded','expired','failed','cancelled','canceled','deny'].includes(st); // Audit45 integrasi topup lunas terminal; Audit46 sintaks
    const totalAmt = pObj.total_amount ?? row.qris_amount_unique;
    res.json({
      success: true,
      data: {
        id: row.id, topupId: row.id,
        amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
        totalAmount: totalAmt === null || totalAmt === undefined ? null : Number(totalAmt),
        uniqueCode: (pObj.unique_code ?? row.qris_unique_code) === null ||
          (pObj.unique_code ?? row.qris_unique_code) === undefined
          ? null : Number(pObj.unique_code ?? row.qris_unique_code),
        // QR tersimpan lama yang ternyata statis (sama persis
        // payload statis setting) tidak ditampilkan lagi.
        qrisString: terminal ||
          !paymentSvc.isGatewayConfigured(getSettingsWithCache(), 'qris_static')
          ? null : (() => {
          const stored = String(pObj.qris_string || '').trim();
          const stat = String(getSettingsWithCache().qris_static_payload ||
            getSettingsWithCache().qris_string || getSettingsWithCache().qris_payload || '').trim();
          return stored && stored !== stat ? stored : null;
        })(),
        status: row.status || null,
        paidAt: row.paid_at || null,
        currentBalance: cust?.balance === null || cust?.balance === undefined ? null : Number(cust.balance)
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
        tripay: paymentSvc.isGatewayConfigured(settings, 'tripay'),
        midtrans: paymentSvc.isGatewayConfigured(settings, 'midtrans'),
        xendit: paymentSvc.isGatewayConfigured(settings, 'xendit'),
        duitku: paymentSvc.isGatewayConfigured(settings, 'duitku'),
        qrisStatic: paymentSvc.isGatewayConfigured(settings, 'qris_static')
      }
    }
  });
});

// ─── 2. AUTENTIKASI MULTI-ROLE (ADMIN, AGENT, KOLEKTOR, TEKNISI, PELANGGAN) ──
router.post('/auth/login', apiLoginRateLimiter, (req, res) => {
  if (apiLoginBlocked(req, res)) return;
  const { loginId, username, password } = req.body || {};
  const inputUser = String(loginId || username || '').trim();
  // Password persis seperti diketik: spasi tepi adalah bagian
  // password, tidak di-trim diam-diam di client maupun server.
  const inputPass = typeof password === 'string' ? password : '';

  if (!inputUser) {
    return res.status(400).json({ success: false, message: 'Username / No. WA / ID harus diisi.' });
  }
  if (!inputPass) {
    return res.status(400).json({ success: false, message: 'Password harus diisi.' });
  }

  // 1. Check Root Administrator
  const adminUser = String(getSetting('admin_username', 'admin')).trim();
  const adminPass = String(getSetting('admin_password', '') || '');
  const adminCheck = adminPass && inputUser.toLowerCase() === adminUser.toLowerCase()
    ? moneyPolicy.verifyPasswordStored(adminPass, inputPass)
    : { ok: false, needsMigration: false };
  if (adminCheck.ok) {
    // Migrasi aman: password admin polos lama tetap bisa login,
    // lalu langsung disimpan ter-hash (scrypt). Imam tidak terkunci.
    if (adminCheck.needsMigration) {
      try {
        saveSettings({ admin_password: moneyPolicy.hashPasswordScrypt(inputPass) });
      } catch (_) {}
    }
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
    if (cashier && customerSvc.strictPositiveId(cashier.id) !== null) {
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
    if (agent && customerSvc.strictPositiveId(agent.id) !== null) {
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
    if (collector && customerSvc.strictPositiveId(collector.id) !== null) {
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
    if (tech && customerSvc.strictPositiveId(tech.id) !== null) {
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
  const matchedCustomers = allCustomers.filter((c) => {
    const cleanPhone = String(c.phone || '').replace(/\D/g, '');
    return (
      (cleanDigits.length >= 9 && cleanPhone && cleanPhone.endsWith(cleanDigits.slice(-9))) ||
      c.phone === inputUser ||
      c.genieacs_tag === inputUser ||
      c.pppoe_username === inputUser ||
      String(c.id) === inputUser
    );
  });
  const passwordMatches = (c) => {
    // Perbandingan timing-safe. PIN 4 digit / password default
    // adalah keputusan Imam: dipertahankan, dicatat di laporan.
    if (c.pppoe_password &&
        moneyPolicy.timingSafeStringEqual(String(c.pppoe_password), inputPass)) return true;
    const phoneDigits = String(c.phone || '').replace(/\D/g, '').slice(-4);
    if (phoneDigits && moneyPolicy.timingSafeStringEqual(phoneDigits, inputPass)) return true;
    if (!c.pppoe_password && moneyPolicy.timingSafeStringEqual('123456', inputPass)) return true;
    return false;
  };
  const matchedWithPassword = matchedCustomers.filter(passwordMatches);
  const customer = matchedWithPassword.length === 1 ? matchedWithPassword[0] : null;

  if (matchedCustomers.length && matchedWithPassword.length !== 1) {
    recordApiLogin(req, 'customer_api', inputUser, false);
    return res.status(401).json({
      success: false,
      message: matchedWithPassword.length > 1
        ? 'Akun cocok lebih dari satu pelanggan. Login dengan username PPPoE persis atau hubungi admin.'
        : 'Password / PIN yang Anda masukkan salah.'
    });
  }

  if (customer && customerSvc.strictPositiveId(customer.id) !== null) {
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

  // Hanya status persis unpaid yang tunggakan; status hilang/asing
  // tidak dinyatakan belum bayar (dan tidak dinyatakan lunas).
  const unpaidInvoices = db.prepare(`
    SELECT * FROM invoices
    WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'unpaid'
    ORDER BY period_year DESC, period_month DESC, id DESC
  `).all(customer.id) || [];

  // Nominal bayar dashboard APK = satu basis bayar-dulu s.d.
  // bulan depan sama QR gabungan (Des+Jan; Februari terpisah,
  // tidak ikut total/modal). QR diterbitkan hanya bila QRIS
  // statis dikonfigurasi agar totalUnpaidAmount persis nominal
  // QR (total basis + kode unik); selain itu total basis dengan
  // qrisPayable.qrisAvailable=false sebagai label jujur.
  const qrisPayable = uniqueCodeService.basisPayableSummary(customer.id, {
    ensure: paymentSvc.isGatewayConfigured(settings, 'qris_static') });
  const totalUnpaidAllAmount = unpaidInvoices.every(inv =>
    Number.isSafeInteger(Number(inv.amount)) && Number(inv.amount) > 0)
    ? unpaidInvoices.reduce((acc, inv) => acc + Number(inv.amount), 0) : null;
  const totalUnpaidAmount = qrisPayable.qrisAvailable
    ? qrisPayable.qrisAmountUnique
    : (qrisPayable.basisIds.length ? qrisPayable.basisTotal
      : (unpaidInvoices.length ? null : 0));
  const anchorUnpaidInvoice = qrisPayable.anchorInvoiceId
    ? (unpaidInvoices.find((inv) =>
        Number(inv.id) === Number(qrisPayable.anchorInvoiceId)) || null)
    : (unpaidInvoices[0] || null);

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
        customerDevice.getCustomerDeviceData(token,
          { expectedCustomerId: customer.id }),
        new Promise(resolve => setTimeout(() => resolve(null), 5000))
      ]);
      if (liveDevice && liveDevice.status !== 'Tidak ditemukan') break;
    } catch (_) {}
  }

  const tr069Connected = Boolean(liveDevice && liveDevice.status && liveDevice.status !== 'Tidak ditemukan');

  const ontInfo = tr069Connected ? {
    available: true,
    tr069Connected: true,
    online: liveDevice.status === 'Online',
    model: liveDevice.model || liveDevice.productClass || null,
    serialNumber: (liveDevice.serialNumber && liveDevice.serialNumber !== '-') ? liveDevice.serialNumber : (customer.onu_sn || null),
    softwareVersion: liveDevice.softwareVersion || null,
    pppoeUsername: (liveDevice.pppoeUsername && liveDevice.pppoeUsername !== '-') ? liveDevice.pppoeUsername : (customer.pppoe_username || null),
    ip: (liveDevice.pppoeIP && liveDevice.pppoeIP !== '-') ? liveDevice.pppoeIP : null,
    // RX hilang BUKAN 'Normal'; SSID hilang BUKAN karangan nama.
    rxPower: (liveDevice.rxPower && liveDevice.rxPower !== 'N/A' && liveDevice.rxPower !== '-') ? liveDevice.rxPower : null,
    ssid: (liveDevice.ssid && liveDevice.ssid !== '-' && liveDevice.ssid !== 'N/A') ? liveDevice.ssid : (customer.wifi_ssid || null),
    uptime: (liveDevice.uptime && liveDevice.uptime !== '-') ? liveDevice.uptime : null
  } : {
    available: false,
    tr069Connected: false,
    online: false,
    model: null,
    serialNumber: customer.onu_sn || null,
    softwareVersion: null,
    pppoeUsername: customer.pppoe_username || null,
    ip: null,
    rxPower: null,
    ssid: null,
    uptime: null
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
        status: customer.status || null,
        isolateDay: Number.isSafeInteger(Number(customer.isolate_day)) &&
          Number(customer.isolate_day) >= 1 && Number(customer.isolate_day) <= 31
          ? Number(customer.isolate_day) : null,
        installDate: customer.install_date || null,
        expiredAt: customer.expired_at || null,
        balance: Number.isSafeInteger(Number(customer.balance)) &&
          customer.balance !== null && customer.balance !== undefined &&
          String(customer.balance).trim() !== ''
          ? Number(customer.balance) : null
      },
      package: pkg ? {
        id: pkg.id,
        name: pkg.name,
        price: Number.isSafeInteger(Number(pkg.price)) && Number(pkg.price) > 0
          ? Number(pkg.price) : null,
        speed: pkg.speed || '',
        billingType: pkg.billing_type || 'postpaid'
      } : null,
      billing: {
        unpaidCount: unpaidInvoices.length,
        basisUnpaidCount: qrisPayable.basisIds.length,
        totalUnpaidAmount,
        totalUnpaidAllAmount,
        qrisPayable: {
          basisInvoiceIds: qrisPayable.basisIds,
          basisTotalAmount: qrisPayable.basisTotal,
          qrisAmountUnique: qrisPayable.qrisAmountUnique,
          uniqueCode: qrisPayable.uniqueCode,
          qrisAvailable: qrisPayable.qrisAvailable,
          qrisReason: qrisPayable.qrisReason,
          anchorInvoiceId: qrisPayable.anchorInvoiceId
        },
        outsideBasis: {
          count: qrisPayable.outsideCount,
          invoiceIds: qrisPayable.outsideIds,
          totalAmount: qrisPayable.outsideCount
            ? qrisPayable.outsideTotal : 0
        },
        // Tombol bayar cepat membuka anchor basis (bukan tagihan
        // Februari terbaru yang QR-nya ditolak); amount baris ini
        // nominal satu periode anchor, payableAmount nominal
        // bayar gabungan yang sama dengan QR/total di atas.
        latestUnpaidInvoice: anchorUnpaidInvoice ? {
          id: anchorUnpaidInvoice.id,
          invoiceNo: `#INV-${anchorUnpaidInvoice.id}`,
          periodMonth: anchorUnpaidInvoice.period_month,
          periodYear: anchorUnpaidInvoice.period_year,
          amount: Number.isSafeInteger(Number(anchorUnpaidInvoice.amount)) &&
            Number(anchorUnpaidInvoice.amount) > 0
            ? Number(anchorUnpaidInvoice.amount) : null,
          payableAmount: totalUnpaidAmount,
          basisTotalAmount: qrisPayable.basisTotal,
          qrisAmountUnique: qrisPayable.qrisAmountUnique,
          qrisBasisIncluded: qrisPayable.basisIds
            .includes(Number(anchorUnpaidInvoice.id)),
          status: anchorUnpaidInvoice.status || null,
          paidAt: anchorUnpaidInvoice.paid_at || null,
          paymentGateway: anchorUnpaidInvoice.payment_gateway || null,
          notes: anchorUnpaidInvoice.notes || '',
          createdAt: anchorUnpaidInvoice.created_at || null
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
        customerDevice.getCustomerDeviceData(token,
          { expectedCustomerId: customer.id }),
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

  // P1-4: nomor WA bersama/ID numerik tetap kandidat terakhir,
  // tetapi kepemilikan modem wajib terbukti persis milik akun
  // ini sebelum menulis; ambigu ditolak jujur, tidak ditebak.
  let result = null;
  let ownershipResult = null;
  for (const token of tokens) {
    try {
      result = await customerDevice.updateSSID(token, newSsid,
        { type: 'customer', id: customer.id, customerId: customer.id });
      if (result && result.ownershipRejected && !ownershipResult) {
        ownershipResult = result;
      }
      if (result && (result.ok || result.partial)) break;
    } catch (_) {}
  }
  if (!(result && (result.ok || result.partial)) && ownershipResult) {
    result = ownershipResult;
  }

  if (result && (result.ok || result.partial)) {
    if (result.mainApplied) {
      try {
        db.prepare('UPDATE customers SET wifi_ssid = ? WHERE id = ?').run(newSsid, customer.id);
      } catch (_) {}
    }
    return res.json({
      success: result.ok === true,
      partial: result.partial === true,
      data: { ssid: newSsid, ssid5g: result.ssid5g, appliedBands: result.appliedBands, failedBands: result.failedBands },
      message: result.ok
        ? `Nama WiFi (SSID) berhasil diubah menjadi "${newSsid}". Silakan sambungkan ulang perangkat Anda.`
        : result.message
    });
  }

  return res.status(400).json({
    success: false,
    partial: false,
    message: (result && result.message) || 'Gagal mengubah SSID. Pastikan perangkat modem aktif.'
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

  let result = null;
  let ownershipResult = null;
  for (const token of tokens) {
    try {
      result = await customerDevice.updatePassword(token, newPass,
        { type: 'customer', id: customer.id, customerId: customer.id });
      if (result && result.ownershipRejected && !ownershipResult) {
        ownershipResult = result;
      }
      if (result && (result.ok || result.partial)) break;
    } catch (_) {}
  }
  if (!(result && (result.ok || result.partial)) && ownershipResult) {
    result = ownershipResult;
  }

  if (result && (result.ok || result.partial)) {
    return res.json({
      success: result.ok === true,
      partial: result.partial === true,
      data: { appliedBands: result.appliedBands, failedBands: result.failedBands },
      message: result.ok
        ? 'Sandi WiFi berhasil diperbarui! Silakan gunakan sandi baru untuk terhubung.'
        : result.message
    });
  }

  return res.status(400).json({
    success: false,
    partial: false,
    message: (result && result.message) || 'Gagal mengubah sandi WiFi. Pastikan perangkat modem aktif.'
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

  // Audit 30: objek {ok:false} truthy — dulu token pertama
  // selalu dianggap sukses dan token lain tidak pernah dicoba.
  let result = null;
  let ownershipResult = null;
  for (const token of tokens) {
    try {
      result = await customerDevice.requestReboot(token,
        { type: 'customer', id: customer.id, customerId: customer.id });
      if (result && result.ownershipRejected && !ownershipResult) {
        ownershipResult = result;
      }
      if (result && result.ok === true) break;
    } catch (_) {}
  }
  if (!(result && result.ok === true) && ownershipResult) {
    result = ownershipResult;
  }

  if (result && result.ok === true) {
    return res.json({
      success: true,
      message: 'Perintah restart modem telah dikirim. Modem akan menyala ulang dalam 1-2 menit.'
    });
  }

  return res.status(400).json({
    success: false,
    message: (result && result.message) || 'Gagal mengirim perintah restart modem. Pastikan perangkat modem aktif.'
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
      const completed = ['resolved','closed','done','completed','selesai','ditutup'].includes(String(t.status || '').trim().toLowerCase());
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
    const token = generateApiToken({ id: tech.id, techId: tech.id, name: tech.name, phone: tech.phone, username: tech.username, role: 'tech' });
    res.json({ success: true, token, tech: { id: tech.id, name: tech.name, phone: tech.phone } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Logout teknisi: token yang dipakai dicabut di server dan
// GPS live dihentikan. Bebas gerbang absen (authOnly), tetap
// wajib token sah. Token admin/kasir/seller tidak dicabut di sini.
function techLogoutHandler(req, res) {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const rawToken = extractHeaderToken(req);
    const payload = verifyApiToken(rawToken);
    if (!payload || payload.role !== 'tech') {
      return res.status(401).json({ success: false,
        message: 'Logout hanya untuk token teknisi.' });
    }
    revokeApiToken(rawToken, payload);
    try { techLocations.stop(actor.techId); } catch (_) {}
    return res.json({ success: true,
      message: 'Logout berhasil. Token sesi ini sudah dicabut di server.' });
  } catch (e) {
    return res.status(e.status || e.statusCode || 500)
      .json({ success: false, message: e.message });
  }
}
router.post('/app/tech/logout', requireTechApiAuth, techLogoutHandler);
router.post('/tech/logout', requireTechApiAuth, techLogoutHandler);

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
      customer_name: customerMap[t.customer_id]?.name || (t.customer_id ? `Pelanggan #${t.customer_id}` : 'Tugas Umum / Pemeliharaan Admin'),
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
    const takeResultLegacy = techSvc.takeTicket(req.params.id, actor.techId);
    // Audit 31: duplicate milik sendiri tanpa WA lagi.
    if (!takeResultLegacy.duplicate) {
      try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(req.params.id),
        fromStatus: 'open', toStatus: 'in_progress',
        actorName: actor.tech?.name || 'Teknisi' }); } catch (_) {}
    }
    const takenLegacy = db.prepare(
      'SELECT id, technician_id, status FROM tickets WHERE id = ?').get(req.params.id);
    res.json({ success: true, duplicate: takeResultLegacy.duplicate === true,
      message: takeResultLegacy.duplicate
        ? 'Tiket ini sudah Anda ambil.' : 'Tiket berhasil diambil.',
      ticketId: takenLegacy ? Number(takenLegacy.id) : Number(req.params.id),
      status: takenLegacy ? takenLegacy.status : 'in_progress',
      data: { id: takenLegacy ? Number(takenLegacy.id) : Number(req.params.id),
        ticketId: takenLegacy ? Number(takenLegacy.id) : Number(req.params.id),
        technicianId: takenLegacy && takenLegacy.technician_id
          ? Number(takenLegacy.technician_id) : actor.techId,
        duplicate: takeResultLegacy.duplicate === true,
        status: takenLegacy ? takenLegacy.status : 'in_progress' } });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false,
      code: e.code || null, message: e.message });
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
    const legacyGoods = assertLegacyTicketStockDeclaration(req, req.params.id, techId || prevRow.technician_id, finalStatus);
    // Ownership + wilayah ditegakkan di service; admin meneruskan null.
    techSvc.updateTicketStatus(req.params.id, techId, finalStatus,
      String(notes || '').trim() ? { notes: String(notes).trim() } : {});
    try { techWaNotify.notifyTicketStatusChanged({ ticketId: Number(req.params.id),
      fromStatus: prevLegacyStatus, toStatus: finalStatus, actorName: 'Teknisi' }); } catch (_) {}
    if (['resolved','closed'].includes(finalStatus)) {
      try { techWaNotify.notifyTicketCompleted({
        ticket: techTicketApi(getTechTicketRow(Number(req.params.id))), techName: 'Teknisi',
        extra: { goodsConfirmation: legacyGoods?.goodsConfirmation || [] } }); } catch (_) {}
    }
    const updatedLegacy = db.prepare(
      'SELECT id, technician_id, status FROM tickets WHERE id = ?').get(req.params.id);
    res.json({ success: true, message: 'Status tiket berhasil diperbarui.',
      ticketId: updatedLegacy ? Number(updatedLegacy.id) : Number(req.params.id),
      status: updatedLegacy ? updatedLegacy.status : finalStatus,
      data: { id: updatedLegacy ? Number(updatedLegacy.id) : Number(req.params.id),
        ticketId: updatedLegacy ? Number(updatedLegacy.id) : Number(req.params.id),
        technicianId: updatedLegacy && updatedLegacy.technician_id
          ? Number(updatedLegacy.technician_id) : null,
        status: updatedLegacy ? updatedLegacy.status : finalStatus } });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false,
      code: e.code || null, message: e.message });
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

// Cari Kode seller WEB: sesi cookie seller yang sama boleh
// memakai endpoint pencarian yang sama (CSRF Origin/Referer
// global melindungi POST cookie). Endpoint seller lain tetap
// token APK saja.
function requireAgentSearchAuth(req, res, next) {
  if (req.session && req.session.isAgent && req.session.agentId) {
    const agentSvc = require('../services/agentService');
    const agent = agentSvc.getAgentById(Number(req.session.agentId));
    if (agent && isActiveValue(agent.is_active)) {
      req.agent = { agentId: agent.id, name: agent.name,
        phone: agent.phone || '', balance: Number(agent.balance || 0) };
      return next();
    }
  }
  return requireAgentApiAuth(req, res, next);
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
    const token = generateApiToken({ id: agent.id, agentId: agent.id, name: agent.name, phone: agent.phone || '', username: agent.username, role: 'agent' });
    res.json({ success: true, token, agent: { id: agent.id, name: agent.name, balance: agent.balance } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ─── 9. API AGEN (Agent App) ────────────────────────────────────────────────
router.get(['/agent/dashboard', '/agent/dasbor'], requireAgentApiAuth, (req, res) => {
  try {
    const agentSvc = require('../services/agentService');
    const agent = agentSvc.getAgentById(req.agent.agentId) || req.agent;
    const prices = (agentSvc.getAgentPrices ? agentSvc.getAgentPrices(agent.id) : []).filter(p => p && moneyStatus42.isMoneyBooleanTrue(p.is_active));

    const txs = (agentSvc.listAgentTransactions ? agentSvc.listAgentTransactions({ agentId: agent.id, limit: 30 }) : []) || [];
    res.json({
      success: true,
      data: {
        agent: {
          id: agent.id,
          name: agent.name,
          username: agent.username,
          phone: agent.phone || '',
          balance: agent.balance === null || agent.balance === undefined ? null : Number(agent.balance),
          commission: agent.commission === null || agent.commission === undefined ? null : Number(agent.commission)
        },
        prices: prices,
        recentTransactions: txs.map(t => ({ ...t, ...moneyPolicy.sellerTxDelta(t), ...moneyPolicy.sellerTxStatus(t) }))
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
    // Seller hanya field minimum: tanpa alamat/IP/MAC/WA/tag/router.
    res.json({ success: true, data: invoices.slice(0, 20).map(r => moneyPolicy.sellerSearchSafe(r)) });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Cari Kode Voucher seller (Imam 2026-12-28): ketik kode, tampil
// sudah dipakai/belum + jam tercatat terpakai + batch + profil.
// Sinkron otomatis SATU kode ke MikroTik saat dicari (query nama
// persis, ringan, bukan tarik semua user): voucher fisik dan APK
// saling sinkron. Seller saling cek (Imam 2026-12-30): pembeli
// seller A komplain ke seller B, seller B BOLEH melihat detail
// voucher seller A (batch/fisik comment seller lain, termasuk
// sudah terpakai: IP/MAC/nama device + seller_name pemilik).
// Password tidak pernah dikirim. Pencarian voucher BUKAN milik
// pencari bersifat baca saja: status/piutang pemilik tidak
// diubah (tanpa UPDATE vouchers, tanpa reopen receivable).
const voucherCodeSearchHits = new Map();
router.post('/agent/voucher-code/search', requireAgentSearchAuth, express.json(), async (req, res) => {
  try {
    const code = String((req.body && req.body.code) || '').trim().slice(0, 64);
    if (!code) {
      return res.status(400).json({ success: false,
        message: 'Ketik kode voucher dulu.' });
    }
    const nowMs = Date.now();
    const hitKey = String(req.agent.agentId);
    const hits = (voucherCodeSearchHits.get(hitKey) || [])
      .filter(t => nowMs - t < 60000);
    if (hits.length >= 30) {
      return res.status(429).json({ success: false,
        message: 'Terlalu sering mencari kode. Tunggu sebentar lalu coba lagi.' });
    }
    hits.push(nowMs); voucherCodeSearchHits.set(hitKey, hits);

    const { voucherUsageLabel, batchSellerName, normSellerKey } =
      require('../utils/voucherSourceSummary');
    const { classifyBatchSync } = require('../utils/voucherBatchSync');
    const { normalizeHotspotUser } = require('../utils/hotspotUserList');
    const agentRow = db.prepare(
      'SELECT id, name, username FROM agents WHERE id = ?')
      .get(req.agent.agentId) || {};
    const agentNameText = String(agentRow.name || '');
    const agentKeys = new Set([agentRow.name,
      agentNameText.replace(/\([^)]*\)/g, ' ').replace(/@\S+/g, ' '),
      ...[...agentNameText.matchAll(/@([A-Za-z0-9_.-]+)/g)]
        .map(m => m[1]),
      agentRow.username,
      String(agentRow.username || '').replace(/^@+/, '')]
      .map(normSellerKey).filter(Boolean));
    const fmtWib = (v) => {
      if (!v) return null;
      const d = new Date(String(v).replace(' ', 'T') + '+07:00');
      return Number.isNaN(d.getTime()) ? String(v)
        : d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta',
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', hour12: false }) + ' WIB';
    };
    // Detail sedetail Cek Status Voucher: sesi aktif (online, IP,
    // MAC, sisa sesi), validity profil Mikhmon, nama device DHCP.
    // Semua query satu kode/MAC persis, ringan; gagal terbaca =
    // field kosong jujur, bukan karangan.
    const { buildVoucherCodeDetail } = require('../utils/voucherCodeDetail');
    const withMtTimeout = (p) => Promise.race([p,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('MikroTik lambat menjawab')), 10000))]);
    const fetchDetail = async ({ mtUser, codeName, routerId,
        batchValidity, usedDb, mikrotikRead = true }) => {
      const checkedAt = new Date();
      let active = null;
      let validity = batchValidity || null;
      if (mtUser) {
        const jobs = [
          withMtTimeout(mikrotikService.getHotspotActiveByUser(
            codeName, routerId)).catch(() => null)
        ];
        if (!validity && mtUser.profile) {
          jobs.push(withMtTimeout(
            mikrotikService.getHotspotUserProfiles(routerId))
            .then(profiles => {
              const p = (Array.isArray(profiles) ? profiles : [])
                .find(x => String(x.name || '') === mtUser.profile);
              const meta = p && require('../utils/mikhmonParser')
                .parseMikhmonOnLogin(p['on-login'] || p.onLogin || '',
                  { allowZeroPrice: true });
              return meta ? meta.validity : null;
            }).catch(() => null));
        }
        const settled = await Promise.all(jobs);
        active = settled[0] || null;
        if (!validity && settled[1]) validity = settled[1];
      }
      let deviceName = null;
      const mac = (active && active.macAddress) ||
        (mtUser && mtUser.macAddress) || null;
      if (mac) {
        const lease = await withMtTimeout(
          mikrotikService.getDhcpLeaseByMac(mac, routerId))
          .catch(() => null);
        deviceName = lease && lease.hostName ? lease.hostName : null;
      }
      return buildVoucherCodeDetail({ user: mtUser, active,
        validity, deviceName, checkedAt, usedDb, mikrotikRead });
    };

    const rows = db.prepare(`
      SELECT v.id, v.batch_id, v.router_id, v.code, v.password,
        v.profile_name,
        v.comment, v.status, v.used_at, v.last_seen_comment,
        v.last_seen_uptime, v.last_seen_at,
        b.profile_name AS batch_profile, b.price, b.validity,
        b.router_id AS batch_router_id,
        b.created_by_agent_id, a.name AS seller_agent_name,
        a.username AS seller_username, r.name AS router_name
      FROM vouchers v
      JOIN voucher_batches b ON b.id = v.batch_id
      LEFT JOIN agents a ON a.id = b.created_by_agent_id
      LEFT JOIN routers r ON r.id = COALESCE(v.router_id, b.router_id)
      WHERE v.code = ? OR LOWER(v.code) = LOWER(?)
      ORDER BY v.id DESC LIMIT 10`).all(code, code);
    // Seller saling cek (Imam 2026-12-30): batch seller lain
    // TETAP ditampilkan detailnya (termasuk sudah terpakai yang
    // comment MikroTiknya tinggal tanggal kedaluwarsa; pemilik
    // dibaca dari batch DB created_by_agent_id/comment), bukan
    // lagi disembunyikan seperti tidak ditemukan. Urutan pilih
    // bila kode ganda: milik pencari dulu, lalu seller lain,
    // terakhir stok admin/tanpa pemilik.
    const ownership = voucherCodeOwnership(
      rows, req.agent.agentId, agentKeys);
    // Klasifikasi pemilik per baris, cermin voucherCodeOwnership:
    // created_by_agent_id bukti terkuat; batch lama tanpa agent
    // id dibaca dari nama seller di comment.
    const rowOwnerKind = (r) => {
      if (!r) return 'unowned';
      const ownerId = Number(r.created_by_agent_id || 0);
      if (ownerId > 0) {
        return ownerId === Number(req.agent.agentId) ? 'own' : 'other';
      }
      const seller = batchSellerName({ id: r.batch_id,
        seller_agent_name: r.seller_agent_name, comment: r.comment });
      if (seller && normSellerKey(seller) !== 'admin') {
        return agentKeys.has(normSellerKey(seller)) ? 'own' : 'other';
      }
      return 'unowned';
    };
    // Bukti langsung batch milik seller pencari didahulukan.
    const ownRowDirect = rows.find(r =>
      Number(r.created_by_agent_id || 0) === Number(req.agent.agentId));
    const otherSellerRow = rows.find(r => rowOwnerKind(r) === 'other');
    const row = ownRowDirect || ownership.visibleRow || otherSellerRow;
    // Hanya voucher milik pencari yang boleh ditulis sinkronnya.
    // Voucher seller lain (dan stok admin/tanpa pemilik) baca
    // saja: sekadar mengecek tidak mengubah status/piutang
    // pemiliknya, data voucher lama tidak diganggu.
    const rowIsOwn = !!row && rowOwnerKind(row) === 'own';
    const rowIsOtherSeller = !!row && rowOwnerKind(row) === 'other';

    if (row) {
      // Sinkron satu kode ke MikroTik tujuan batch (ringan).
      let syncNote = 'Data Billing; MikroTik belum ditanya (router tidak tercatat).';
      let mtUser = null;
      let mikrotikRead = false;
      let syncAction = null;
      // Router voucher lama bisa hanya tercatat di batch-nya;
      // pakai itu agar detail MikroTik tetap terbaca (sama
      // COALESCE dengan router_name di query di atas).
      const routerId = row.router_id || row.batch_router_id || null;
      if (routerId) {
        try {
          const raw = await Promise.race([
            mikrotikService.getHotspotUserByName(row.code, routerId),
            new Promise((_, reject) => setTimeout(
              () => reject(new Error('MikroTik lambat menjawab')), 10000))
          ]);
          mtUser = raw ? normalizeHotspotUser(raw) : null;
          mikrotikRead = true;
          // Baris DB utuh (termasuk password internal, tidak
          // pernah dikirim ke seller) agar user asing berkode sama
          // tidak menyembuhkan/menandai voucher ini.
          const { actions } = classifyBatchSync(
            [row], mtUser ? [mtUser] : [],
            row.batch_profile || row.profile_name);
          const action = actions[0] ? actions[0].action : 'keep';
          syncAction = action;
          if (!rowIsOwn) {
            // Baca saja (seller saling cek): detail MikroTik
            // ditampilkan apa adanya, tetapi baris voucher
            // pemilik lain/stok admin TIDAK di-UPDATE sama
            // sekali (used/seen/healed/missing semua dilewati).
            syncNote = action === 'missing'
              ? 'Dicek baca saja dari MikroTik barusan: kode ini tidak ada lagi di MikroTik; data Billing pemilik tidak diubah.'
              : 'Dicek baca saja dari MikroTik barusan'
                + (rowIsOtherSeller
                  ? ' (voucher seller lain; data Billing pemilik tidak diubah).'
                  : ' (bukan voucher milik Anda; data Billing tidak diubah).');
          } else if (action === 'used') {
            db.prepare(`UPDATE vouchers SET used_at=(NOW_LOCAL()), status='used',
              last_seen_comment=?, last_seen_uptime=?, last_seen_at=(NOW_LOCAL())
              WHERE id=? AND used_at IS NULL
                AND LOWER(TRIM(COALESCE(status,''))) <> 'used'`)
              .run(mtUser.comment || '', mtUser.uptime || '', row.id);
            syncNote = 'Baru tersinkron dari MikroTik: voucher ini sudah dipakai.';
          } else if (action === 'seen') {
            db.prepare(`UPDATE vouchers SET last_seen_comment=?,
              last_seen_uptime=?, last_seen_at=(NOW_LOCAL()) WHERE id=?`)
              .run(mtUser.comment || '', mtUser.uptime || '', row.id);
            syncNote = 'Tersinkron dari MikroTik barusan.';
          } else if (action === 'healed') {
            // Missing/failed terbukti ada lagi di MikroTik
            // (kode+profile+password cocok): sembuh jadi siap,
            // sama sinkron batch web.
            db.prepare(`UPDATE vouchers SET status='created',
              last_seen_comment=?, last_seen_uptime=?,
              last_seen_at=(NOW_LOCAL()) WHERE id=? AND used_at IS NULL`)
              .run(mtUser.comment || '', mtUser.uptime || '', row.id);
            syncNote = 'Tersinkron dari MikroTik: voucher ini ada lagi dan siap dipakai.';
          } else if (action === 'blocked') {
            db.prepare(`UPDATE vouchers SET status='blocked',
              last_seen_at=(NOW_LOCAL()) WHERE id=? AND used_at IS NULL
                AND LOWER(TRIM(COALESCE(status,''))) <> 'used'`).run(row.id);
            syncNote = 'Tersinkron dari MikroTik: voucher ini ada tetapi terblokir (nonaktif/profil/password beda) — tidak siap jual.';
          } else if (action === 'missing') {
            db.prepare(`UPDATE vouchers SET status='missing',
              last_seen_at=(NOW_LOCAL()) WHERE id=? AND used_at IS NULL
                AND LOWER(TRIM(COALESCE(status,''))) <> 'used'`).run(row.id);
            syncNote = 'Tersinkron dari MikroTik: kode ini tidak ada lagi di MikroTik.';
          } else {
            syncNote = mtUser
              ? 'Tersinkron dari MikroTik; profil/statusnya dibiarkan apa adanya.'
              : 'Tersinkron dari MikroTik.';
          }
        } catch (e) {
          syncNote = 'MikroTik belum terbaca (' + e.message +
            '); yang tampil data Billing terakhir.';
        }
      }
      // Piutang baru sesudah setor lunas: voucher yang baru
      // terbukti jadi/terpakai di atas membuka lagi batch jadi
      // belum setor sebesar sisa tertagih; missing tidak ditagih.
      // HANYA batch milik pencari: mengecek voucher seller lain
      // tidak boleh membuka lagi piutang batch seller lain.
      let reopenedReceivable = null;
      try {
        const rec = rowIsOwn
          ? reopenSettledBatchReceivable(db, row.batch_id) : null;
        if (rec && rec.reopened) {
          reopenedReceivable = rec;
          syncNote += ' Batch ini tadinya sudah setor lunas; piutang baru Rp' +
            rec.amountDue.toLocaleString('id-ID') +
            ' tercatat dan batch dibuka lagi belum setor.';
        }
      } catch (_) {}
      const fresh = db.prepare(
        'SELECT status, used_at, last_seen_comment, last_seen_uptime, last_seen_at FROM vouchers WHERE id = ?')
        .get(row.id) || row;
      const used = !!(fresh.used_at || String(fresh.status).toLowerCase() === 'used');
      const detail = await fetchDetail({ mtUser, codeName: row.code,
        routerId, batchValidity: row.validity || null, usedDb: used,
        mikrotikRead });
      // Baca saja tidak menulis DB, jadi label tampil mengikuti
      // bukti MikroTik barusan agar tidak bertentangan dengan
      // detail (mis. seller lain sudah terpakai di MikroTik
      // tetapi baris Billing pemilik belum ditandai used).
      // Judul jujur: MikroTik belum terbaca / voucher nonaktif
      // TIDAK disebut BELUM TERPAKAI. Terpakai terbukti DB tetap
      // Sudah terpakai walau MikroTik belum terbaca.
      const statusKnown = !!(used || detail.used || mikrotikRead);
      const usageLabel = (used || detail.used) ? 'Sudah terpakai'
        : (!mikrotikRead ? 'Status belum terbaca (MikroTik belum terbaca)'
          : (detail.disabled ? 'Nonaktif di MikroTik'
            : (!rowIsOwn && syncAction === 'missing'
                ? 'Tidak ditemukan di MikroTik'
                : (!rowIsOwn && mtUser ? 'Belum terpakai'
                  : voucherUsageLabel(fresh)))));
      return res.json({ success: true, data: {
        found: true, code: row.code,
        used: used || detail.used, usage_label: usageLabel,
        mikrotik_read: mikrotikRead, status_known: statusKnown,
        ...detail,
        used_at: fresh.used_at || null,
        used_at_display: fresh.used_at ? fmtWib(fresh.used_at) : null,
        batch_id: row.batch_id,
        profile_name: row.batch_profile || row.profile_name,
        validity: row.validity || null,
        price: row.price === null || row.price === undefined ? null : Number(row.price),
        seller_name: batchSellerName({ id: row.batch_id,
          seller_agent_name: row.seller_agent_name, comment: row.comment })
          || row.seller_username || null,
        router_name: row.router_name || null,
        mikrotik_comment: (mtUser && mtUser.comment) || fresh.last_seen_comment || null,
        mikrotik_uptime: (mtUser && mtUser.uptime) || fresh.last_seen_uptime || null,
        last_sync_at_display: fresh.last_seen_at ? fmtWib(fresh.last_seen_at) : null,
        receivable_reopened: !!reopenedReceivable,
        receivable_due: reopenedReceivable
          ? reopenedReceivable.amountDue : null,
        sync_note: syncNote
      } });
    }

    // Tidak ada di batch Billing: mungkin voucher fisik generate
    // langsung Mikhmon/APK satuan. Tanya satu kode ke MikroTik
    // Voucher; tampil profil + dipakai/belum tanpa password.
    try {
      const raw = await Promise.race([
        mikrotikService.getHotspotUserByName(code, null),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error('MikroTik lambat menjawab')), 10000))
      ]);
      if (raw) {
        const u = normalizeHotspotUser(raw);
        const { isUsedEvidence } = require('../utils/voucherBatchSync');
        const used = isUsedEvidence(u);
        const src = parseVoucherCommentSource(u.comment);
        // Seller saling cek (Imam 2026-12-30): voucher fisik
        // comment seller lain TETAP ditampilkan detailnya
        // (IP/MAC/nama device), seller_name pemiliknya tampil.
        // Jalur fisik ini baca saja, tidak menulis DB apa pun.
        // Nama pemilik: batch DB (created_by_agent_id) bila
        // comment menyebut batch yang tercatat, selain itu nama
        // seller di comment fisik itu sendiri.
        let physicalSellerName = src && src.name ? src.name : null;
        if (src && src.batchId) {
          const batchRow = db.prepare(`
            SELECT b.id AS batch_id, b.created_by_agent_id,
              a.name AS seller_agent_name,
              a.username AS seller_username,
              (SELECT v.comment FROM vouchers v WHERE v.batch_id = b.id
                AND COALESCE(v.comment,'') <> ''
                ORDER BY v.id ASC LIMIT 1) AS comment
            FROM voucher_batches b
            LEFT JOIN agents a ON a.id = b.created_by_agent_id
            WHERE b.id = ?`).get(src.batchId);
          if (batchRow) {
            physicalSellerName = batchSellerName({
              id: batchRow.batch_id,
              seller_agent_name: batchRow.seller_agent_name,
              comment: batchRow.comment })
              || batchRow.seller_username
              || physicalSellerName;
          }
        }
        const detail = await fetchDetail({ mtUser: u,
          codeName: u.name || code, routerId: null,
          batchValidity: (src && src.validity) || null, usedDb: used });
        return res.json({ success: true, data: {
          found: true, code: u.name || code, used: used || detail.used,
          mikrotik_read: true, status_known: true,
          usage_label: (used || detail.used)
            ? 'Sudah terpakai'
            : (detail.disabled ? 'Nonaktif di MikroTik' : 'Belum terpakai'),
          ...detail,
          used_at: null, used_at_display: null,
          batch_id: src && src.batchId ? src.batchId : null,
          profile_name: u.profile || null,
          validity: (src && src.validity) || null, price: null,
          seller_name: physicalSellerName,
          router_name: null,
          mikrotik_comment: u.comment || null,
          mikrotik_uptime: u.uptime || null,
          last_sync_at_display: new Date().toLocaleString('id-ID',
            { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short',
              year: 'numeric', hour: '2-digit', minute: '2-digit',
              hour12: false }) + ' WIB',
          sync_note: 'Kode ini tidak tercatat di batch Billing (fisik/Mikhmon langsung); status dari MikroTik barusan.'
        } });
      }
    } catch (e) {
      return res.json({ success: true, data: { found: false, code,
        message: 'Kode tidak ditemukan di Billing, dan MikroTik belum terbaca (' +
          e.message + '). Periksa lagi kodenya.' } });
    }
    return res.json({ success: true, data: { found: false, code,
      message: 'Kode voucher tidak ditemukan. Periksa lagi huruf/angkanya.' } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Bayar invoice pelanggan via saldo agen
router.post('/agent/pay-invoice', requireAgentApiAuth, express.json(), async (req, res) => {
  if (!requireIdemKey(req, res)) return;
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey ? 'api-agent-pay:' + req.agent.agentId + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.body.invoiceId ?? req.body.invoice_id) ?? 0; // Audit46 #7
    if (!invoiceId) return res.status(400).json({ success: false, message: 'ID Tagihan tidak valid' });
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, String(invoiceId));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Pembayaran ini sedang diproses. Saldo tidak dipotong dua kali.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form pembayaran berubah. Muat ulang lalu coba lagi.' });
    }
    const note = String(req.body.note || 'Pembayaran via APK Agen POS').trim();

    const agentSvc = require('../services/agentService');
    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    const result = await agentSvc.payInvoiceAsAgent(req.agent.agentId, invoiceId, note);
    idemEffectDone = true;
    // Payload awal LENGKAP sebisa yang sudah diketahui: retry
    // sesudah crash/timeout tidak menerima struk kosong. Status WA
    // ditulis belum diketahui, bukan diklaim terkirim.
    if (idemScope) moneyIdemStore.complete(idemScope, {
      success: true, alreadyPaid: false, duplicate: false,
      unisolated: result.unisolated ?? null,
      unisolateStatus: result.unisolateStatus || 'belum_terbaca',
      waStatus: 'belum diketahui (periksa chat pelanggan sebelum kirim ulang)',
      message: 'Tagihan berhasil dibayar.', invoiceId,
      newBalance: (() => { const a = agentSvc.getAgentById(req.agent.agentId);
        return a?.balance === null || a?.balance === undefined ? null : Number(a.balance); })(),
      receipt: {
        type: 'invoice', invoiceId: result.invoice.id, customerId: result.invoice.customer_id,
        periodMonth: result.invoice.period_month, periodYear: result.invoice.period_year,
        customerName: result.invoice.customer_name || null,
        packageName: result.invoice.package_name || null,
        period: moneyPolicy.periodLabel(result.invoice.period_month, result.invoice.period_year),
        amount: moneyPolicy.parsePositiveIntMoney(result.invoice.amount),
        amountFormatted: moneyPolicy.moneyLabel(result.invoice.amount),
        deduct: result.tx?.cost === null || result.tx?.cost === undefined ? null : Number(result.tx.cost),
        deductFormatted: moneyPolicy.moneyLabel(result.tx?.cost),
        fee: result.tx?.fee === null || result.tx?.fee === undefined ? null : Number(result.tx.fee),
        feeFormatted: moneyPolicy.moneyLabel(result.tx?.fee),
        balanceBefore: result.tx?.before ?? null,
        balanceAfter: result.tx?.after ?? null,
        status: 'Lunas', paidAt: result.invoice.paid_at || null,
        unisolated: result.unisolated ?? null,
        unisolateStatus: result.unisolateStatus || 'belum_terbaca',
        waStatus: 'belum diketahui (periksa chat pelanggan sebelum kirim ulang)'
      }
    });

    // Kirim notifikasi WA ke pelanggan jika aktif; status jujur di struk.
    let waStatus = 'tidak dikirim (WA nonaktif/nomor tidak ada)';
    try {
      const customer = customerSvc.getCustomerById(result.invoice.customer_id);
      const settings = getSettingsWithCache();
      if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false) === true && customer && customer.phone) {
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

          const sent = await sendWA(customer.phone, msg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'payment_success' });
          waStatus = sent === true ? 'terkirim ke pelanggan' : 'gagal terkirim (pembayaran tetap lunas)';
        } else {
          waStatus = 'belum terkirim (bot WA belum terhubung; pembayaran tetap lunas)';
        }
      }
    } catch (_) { waStatus = 'gagal terkirim (pembayaran tetap lunas)'; }

    const updatedAgent = agentSvc.getAgentById(req.agent.agentId);
    const payload = {
      success: true, alreadyPaid: false, duplicate: false,
      unisolated: result.unisolated ?? null,
      unisolateStatus: result.unisolateStatus || 'belum_terbaca',
      waStatus,
      message: `Tagihan #${invoiceId} berhasil dibayar!` +
        (result.unisolateStatus === 'dibuka' ? ' Layanan pelanggan otomatis dibuka.'
          : result.unisolateStatus === 'maintenance' ? ' Buka isolir BELUM dijalankan karena maintenance.'
          : result.unisolateStatus === 'lokal_saja' ? ' Status lokal aktif, MikroTik belum terbukti; laporkan ke admin.'
          : result.unisolateStatus === 'gagal' ? ' Buka isolir GAGAL, laporkan ke admin.'
          : result.unisolateStatus === 'masih_ada_tunggakan' ? ' Isolir belum dibuka: masih ada tunggakan lain.'
          : ''),
      invoiceId: invoiceId,
      newBalance: updatedAgent?.balance === null || updatedAgent?.balance === undefined ? null : Number(updatedAgent.balance),
      receipt: {
        type: 'invoice',
        invoiceId: result.invoice.id, customerId: result.invoice.customer_id,
        periodMonth: result.invoice.period_month, periodYear: result.invoice.period_year,
        customerName: result.invoice.customer_name || null,
        packageName: result.invoice.package_name || null,
        period: `${moneyPolicy.periodLabel(result.invoice.period_month, result.invoice.period_year)}`,
        amount: moneyPolicy.parsePositiveIntMoney(result.invoice.amount),
        amountFormatted: moneyPolicy.moneyLabel(result.invoice.amount),
        deduct: result.tx?.cost === null || result.tx?.cost === undefined ? null : Number(result.tx.cost),
        deductFormatted: moneyPolicy.moneyLabel(result.tx?.cost),
        fee: result.tx?.fee === null || result.tx?.fee === undefined ? null : Number(result.tx.fee),
        feeFormatted: moneyPolicy.moneyLabel(result.tx?.fee),
        balanceBefore: result.tx?.before ?? null,
        balanceAfter: result.tx?.after ?? null,
        status: 'Lunas',
        waStatus,
        unisolated: result.unisolated ?? null,
        unisolateStatus: result.unisolateStatus || 'belum_terbaca',
        paidAt: result.invoice.paid_at || null
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) return res.json({ success: true, message: 'Pembayaran sudah diproses. Jangan ulangi; periksa riwayat transaksi.', invoiceId: require('../utils/moneyStatus').strictPositiveId44(req.body.invoiceId ?? req.body.invoice_id) ?? 0 });
    if (/sudah lunas/i.test(e.message || '')) {
      // Sudah lunas sebelumnya BUKAN duplicate retry sendiri:
      // saldo tidak dipotong, WA/struk tidak diulang.
      const invoiceId0 = customerSvc.strictPositiveId(
        req.body.invoiceId !== undefined ? req.body.invoiceId : req.body.invoice_id);
      const inv0 = invoiceId0 !== null ? billingSvc.getInvoiceById(invoiceId0) : null;
      if (!inv0 || !['paid', 'lunas'].includes(String(inv0.status || '').trim().toLowerCase())) {
        return res.status(500).json({ success: false,
          message: 'Hasil pembayaran belum terbaca cocok; saldo tidak dinyatakan terpotong. Periksa riwayat.' });
      }
      const cust0 = inv0 ? customerSvc.getCustomerById(inv0.customer_id) : null;
      const iso0 = unisolateState(cust0, inv0?.customer_id);
      const wa0 = 'tidak dikirim ulang (status WA pembayaran asal belum diketahui)';
      const agentSvc0 = require('../services/agentService');
      const agent0 = agentSvc0.getAgentById(req.agent.agentId);
      const alreadyPayload = {
        success: true, alreadyPaid: true, duplicate: false,
        invoiceId: invoiceId0,
        newBalance: agent0?.balance === null || agent0?.balance === undefined ? null : Number(agent0.balance),
        unisolated: iso0.unisolated, unisolateStatus: iso0.unisolateStatus,
        waStatus: wa0,
        message: `Tagihan #${invoiceId0} sudah lunas sebelumnya. Saldo tidak dipotong dan tidak diproses ulang.` +
          (iso0.unisolateStatus === 'masih_terisolir'
            ? ' Pelanggan masih terisolir; laporkan ke admin untuk buka isolir.' : ''),
        receipt: inv0 ? {
          type: 'invoice', invoiceId: inv0.id, customerId: inv0.customer_id,
          periodMonth: inv0.period_month, periodYear: inv0.period_year,
          customerName: inv0.customer_name || cust0?.name || null,
          period: moneyPolicy.periodLabel(inv0.period_month, inv0.period_year),
          amount: moneyPolicy.parsePositiveIntMoney(inv0.amount),
          amountFormatted: moneyPolicy.moneyLabel(inv0.amount),
          deduct: null, deductFormatted: 'belum terbaca',
          fee: null, feeFormatted: 'belum terbaca',
          balanceBefore: null, balanceAfter: null,
          status: 'Lunas', paidAt: inv0.paid_at || null,
          collectorName: inv0.paid_by_name || null,
          waStatus: wa0, unisolateStatus: iso0.unisolateStatus
        } : null
      };
      // Hasil akhir terbukti (sudah lunas sebelumnya): kunci
      // ditutup dengan hasil ini, bukan dilepas/dibiarkan macet.
      if (idemScope) moneyIdemStore.settleProven(idemScope, alreadyPayload);
      return res.json(alreadyPayload);
    }
    if (idemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(500).json({ success: false, message: e.message });
  }
});

// Cek otomatis hasil jual voucher seller yang jawabannya hilang
// di jalan (APK timeout/proses mati): server yang menjawab, seller
// tidak disuruh memeriksa riwayat manual.
// - done: hasil penjualan yang sama dikembalikan (kode sama,
//   saldo tidak dipotong lagi).
// - pending/uncertain: masih diproses/belum terbukti, kunci tetap.
// - retryable: terbukti tanpa efek, kunci lokal boleh dilepas.
// - belum sampai server: batu nisan 'cancelled' dipasang atomik,
//   kiriman lama yang terlambat tiba konflik dan tidak berefek,
//   jadi APK boleh melepas kunci lokal dan menjual isian baru.
router.post('/agent/buy-voucher/status', requireAgentApiAuth, express.json(), (req, res) => {
  if (!requireIdemKey(req, res)) return;
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = 'api-agent-buy:' + req.agent.agentId + ':' + idemKey;
  try {
    let row = moneyIdemStore.lookup(idemScope);
    if (!row) row = moneyIdemStore.cancelIfAbsent(idemScope);
    const state = row ? row.state : 'uncertain';
    if (state === 'done' && row.result && typeof row.result === 'object') {
      return res.json({ ...row.result, duplicate: true,
        idempotency_state: 'done' });
    }
    return res.json({ success: true, idempotency_state: state,
      data: { state, updated_at: row ? row.updated_at : null } });
  } catch (e) {
    return res.status(500).json({ success: false,
      message: 'Gagal memeriksa penjualan sebelumnya ke server. Coba lagi.' });
  }
});

// Beli & Cetak voucher hotspot via agen
router.post('/agent/buy-voucher', requireAgentApiAuth, express.json(), async (req, res) => {
  if (!requireIdemKey(req, res)) return;
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey ? 'api-agent-buy:' + req.agent.agentId + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    const { price_id, priceId, price_key, priceKey } = req.body || {};
    // Nomor pembeli dinormalisasi satu bentuk (08/+62/spasi/strip
    // sama) agar retry tidak dianggap isian berbeda.
    const buyerCheck = moneyPolicy.validateBuyerPhoneId(
      (req.body || {}).buyer_phone || '');
    if (!buyerCheck.ok) {
      return res.status(400).json({ success: false,
        message: buyerCheck.error });
    }
    const buyer_phone = buyerCheck.phone;
    const agentSvc = require('../services/agentService');
    const pId = String(price_key || priceKey || price_id || priceId || '').trim();
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, pId + ':' + String(buyer_phone || ''));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Penjualan voucher ini sedang diproses. Saldo tidak dipotong dua kali.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form penjualan berubah. Muat ulang daftar harga lalu coba lagi.' });
    }
    if (!pId || pId === '0') {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'paket belum dipilih sebelum efek apa pun');
      return res.status(400).json({ success: false, message: 'Pilih paket voucher dari daftar harga.' });
    }
    if (!agentSvc.sellVoucherAsAgent) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'layanan voucher belum tersedia sebelum efek apa pun');
      return res.status(501).json({ success: false, message: 'Layanan voucher agen belum tersedia.' });
    }

    let result;
    try {
      if (idemScope) moneyIdemStore.beginEffect(idemScope);
      result = await agentSvc.sellVoucherAsAgent(req.agent.agentId, pId, { buyer_phone });
      idemEffectDone = true;
    } catch (svcErr) {
      if (idemScope && definiteNoEffectError(svcErr)) {
        moneyIdemStore.releaseProvenNoEffect(idemScope, 'guard atomik seller terbukti tanpa efek: ' + svcErr.message);
        return res.status(400).json({ success: false, message: svcErr.message || 'Voucher gagal dibuat, saldo tidak dipotong.' });
      }
      return res.status(500).json({ success: false, uncertain: true,
        message: (svcErr.message || 'Voucher gagal dibuat.') + ' Hasilnya belum pasti; jangan buat lagi dari dialog ini, periksa riwayat transaksi/saldo dulu.' });
    }

    // Semua field dari hasil server apa adanya. Kode/password/
    // harga/paket/masa aktif yang hilang = null belum terbaca,
    // TIDAK ditebak dari isian client atau kode acak.
    const clean = (v) => {
      const t = String(v ?? '').trim();
      return (!t || t.toLowerCase() === 'null' || t.toLowerCase() === 'undefined') ? null : t;
    };
    const numOrNull = (v) => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const voucherCode = clean(result.receipt?.code);
    const voucherPass = clean(result.receipt?.password);
    const pkgName = clean(result.receipt?.profile);
    const sellPrice = moneyPolicy.parsePositiveIntMoney(result.receipt?.sell_price);
    const buyPrice = moneyPolicy.parsePositiveIntMoney(result.price?.buy_price);
    const val = clean(result.receipt?.validity);
    const routerName = clean(result.receipt?.router);
    const profit = (sellPrice !== null && buyPrice !== null) ? sellPrice - buyPrice : null;

    // Host hotspot diselesaikan SEBELUM payload awal disimpan:
    // retry idempotency sesudah crash/timeout membawa QR login
    // lengkap yang sama, bukan QR kosong.
    let hotspotDns = '';
    try {
      hotspotDns = (await resolveHotspotHost({
        settings: getSettingsWithCache(),
        routerId: result.price?.router_id ?? null,
        mikrotikService
      })).host || '';
    } catch (_) { hotspotDns = ''; }
    const voucherLoginUrl = loginUrl(hotspotDns, voucherCode, voucherPass) || null;
    const voucherQr = qrPayload(hotspotDns, voucherCode, voucherPass) || null;
    const balanceNow = () => {
      const a = agentSvc.getAgentById(req.agent.agentId);
      return a?.balance === null || a?.balance === undefined ? null : Number(a.balance);
    };
    const buildData = (waStatus) => ({
      voucherCode, voucherPass,
      profile: pkgName, packageName: pkgName, routerName,
      priceFormatted: sellPrice !== null ? moneyPolicy.moneyLabel(sellPrice) : null,
      sellPrice, buyPrice,
      profitFormatted: profit !== null ? moneyPolicy.moneyLabel(profit) : null,
      profit, validity: val,
      validity_label: val ? require('../utils/voucherWaImage').humanValidityLabel(val) : null,
      metadata_conflict_label:
        result.receipt?.metadata_conflict_label || null,
      hotspotDns: hotspotDns || null,
      loginUrl: voucherLoginUrl, qrPayload: voucherQr,
      waStatus, status: 'Berhasil', newBalance: balanceNow()
    });

    // Payload awal LENGKAP (kode/password/QR/harga/saldo); hanya
    // status WA yang belum diketahui pada titik ini.
    if (idemScope) moneyIdemStore.complete(idemScope, {
      success: true, duplicate: false,
      message: 'Voucher hotspot berhasil dibuat!',
      data: buildData(buyer_phone
        ? 'belum diketahui (periksa chat pembeli sebelum kirim ulang)'
        : 'tidak diminta')
    });

    // WA pembeli hanya bila kredensial lengkap; password hilang
    // tidak dikirim sebagai tebakan.
    let waStatus = buyer_phone ? 'belum terkirim' : 'tidak diminta';
    if (buyer_phone && (!voucherCode || !voucherPass)) {
      waStatus = 'tidak dikirim (kode/password voucher belum terbaca; voucher tetap jadi, periksa riwayat)';
    } else if (buyer_phone) {
      try {
        const settings = getSettingsWithCache();
        if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false) === true) {
          const waSvc = require('../services/whatsappService');
          const msg = require('../services/moneyAudit33Service').renderVoucherBuyerMessage({
            renderFn: waSvc.renderCustomerTemplateMessage,
            paket: pkgName || '-', masaAktif: val || '',
            kode: voucherCode, password: voucherPass,
            harga: sellPrice !== null ? moneyPolicy.moneyLabel(sellPrice) : '',
            rincian: hotspotDns ? `🌐 *Login:* http://${hotspotDns}` : '' });
          let heldReason = '';
          try {
            const sent = await require('../utils/voucherWaImage').sendVoucherWa(
              waSvc.sendWhatsAppMessage, buyer_phone, msg, {
              category: 'payment', recipientRole: 'customer',
              customerName: '', customerContext: 'voucher',
              eventType: 'seller_voucher_buyer',
              onHeld: (r) => { heldReason = String(r || ''); } },
              { profile: pkgName, validity: val ? formatVoucherValidity(val) : '',
                code: voucherCode, password: voucherPass,
                price: sellPrice !== null ? moneyPolicy.moneyLabel(sellPrice) : '',
                priceNumber: sellPrice || 0, hotspotHost: hotspotDns });
            waStatus = sent && sent.sent === true
              ? (sent.textOnly
                  ? 'terkirim ke pembeli (gambar gagal, hanya teks)'
                  : 'terkirim ke pembeli')
              : 'gagal terkirim (voucher tetap jadi)';
          } catch (e) {
            const reason = String((e && e.heldReason) || heldReason || '');
            waStatus = /jam tenang/i.test(reason)
              ? 'antre jam tenang (dikirim pagi; voucher tetap jadi)'
              : reason ? 'antre anti-spam (voucher tetap jadi)'
              : 'gagal terkirim (voucher tetap jadi)';
          }
        } else {
          waStatus = 'tidak dikirim (WA nonaktif; voucher tetap jadi)';
        }
      } catch (_) { waStatus = 'gagal terkirim (voucher tetap jadi)'; }
    }

    const payload = {
      success: true, duplicate: false,
      message: 'Voucher hotspot berhasil dibuat!',
      data: buildData(waStatus)
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) return res.json({ success: true, message: 'Voucher sudah dibuat. Jangan buat lagi; periksa riwayat transaksi.' });
    if (idemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(500).json({ success: false, message: e.message });
  }
});

// Riwayat transaksi agen
router.get('/agent/transactions', requireAgentApiAuth, (req, res) => {
  try {
    const agentSvc = require('../services/agentService');
    // Riwayat cari + halaman masuk akal: q (kode/paket/catatan),
    // page 1.., limit bawaan 50 maks 100.
    const q = String(req.query.q || '').trim().slice(0, 64);
    const { page, pageSize, offset } = moneyPolicy.parsePageParams(
      req.query, { defaultPageSize: 50, maxPageSize: 100 });
    const txs = (agentSvc.listAgentTransactions ? agentSvc.listAgentTransactions({ agentId: req.agent.agentId, limit: pageSize, offset, q }) : []) || [];
    let txTotal = txs.length;
    try { txTotal = agentSvc.countAgentTransactions
      ? agentSvc.countAgentTransactions({ agentId: req.agent.agentId, q })
      : Number(db.prepare('SELECT COUNT(*) AS c FROM agent_transactions WHERE agent_id = ?').get(req.agent.agentId)?.c || 0); } catch (_) {}
    const totalPages = Math.max(1, Math.ceil(txTotal / pageSize));
    res.json({ success: true,
      data: txs.map(t => ({ ...t, ...moneyPolicy.sellerTxDelta(t), ...moneyPolicy.sellerTxStatus(t) })),
      meta: { ...moneyPolicy.paginationMeta(txTotal, txs.length),
        limit: pageSize, page, pageSize, totalPages,
        hasMore: page < totalPages, q } });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Helper Gateway Configuration for Agent
function isAgentGatewayConfigured(settings, gateway) {
  // Satu sumber kebenaran dengan jalur lain: gateway wajib aktif
  // (enabled) DAN kredensial lengkap, bukan salah satunya.
  return paymentSvc.isGatewayConfigured(settings, gateway);
}

function resolveAgentGateway(settings) {
  const def = String(settings?.default_gateway || 'tripay').toLowerCase();
  const order = ['tripay', 'midtrans', 'xendit', 'duitku'];
  // QRIS statis bukan gateway online seller: jalurnya manual
  // verifikasi admin, jadi tidak pernah terpilih di sini.
  if (order.includes(def) && isAgentGatewayConfigured(settings, def)) return def;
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
  if (!requireIdemKey(req, res)) return;
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembuatan topup seller');
  } catch (maintErr) {
    return res.status(503).json({ success: false, message: maintErr.message });
  }
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey ? 'api-agent-topup-create:' + req.agent.agentId + ':' + idemKey : '';
  let idemEffectDone = false;
  try {
    if (idemScope) {
      const claim = moneyIdemStore.claim(idemScope, String(req.body?.amount || '') + ':' + String(req.body?.method || 'QRIS'));
      if (claim.state === 'done') {
        const doneData = { ...(claim.result?.data || {}) };
        const row0 = doneData.reqId
          ? db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?')
              .get(doneData.reqId, req.agent.agentId) : null;
        if (row0) {
          doneData.status = row0.status || doneData.status || null;
          // Cara bayar final dari payload tersimpan (payload awal
          // idempotency bisa belum berisi QR/link/VA).
          let p0 = {};
          try { p0 = row0.payment_payload ? JSON.parse(row0.payment_payload) : {}; } catch (_) {}
          if (p0.qr_kind !== 'qris_static') {
            if (p0.qr_image) doneData.qrImageBase64 = p0.qr_image;
            if (p0.qr_string) doneData.qrString = p0.qr_string;
          } else {
            doneData.qrImageBase64 = null; doneData.qrString = null;
          }
          if (row0.payment_link) doneData.paymentLink = row0.payment_link;
          if (p0.va_number) doneData.vaNumber = p0.va_number;
          if (p0.bank_account) doneData.bankAccount = p0.bank_account;
          if (p0.bank_holder) doneData.bankHolder = p0.bank_holder;
          if (p0.bank_name) doneData.bankName = p0.bank_name;
          if (p0.qr_label) doneData.qrLabel = p0.qr_label;
          if (p0.qr_warning !== undefined) doneData.qrWarning = p0.qr_warning;
          if (p0.qr_kind) doneData.qrKind = p0.qr_kind;
          if (p0.total_amount) doneData.totalAmount = Number(p0.total_amount);
          if (p0.unique_code) doneData.uniqueCode = Number(p0.unique_code);
        }
        const st0 = String(doneData.status || '').toLowerCase();
        if (['paid','lunas','success','settlement','refunded','expired','failed','cancelled','canceled','deny'].includes(st0)) { // Audit45 integrasi topup lunas terminal; Audit46 sintaks
          doneData.qrImageBase64 = null; doneData.qrString = null;
          doneData.paymentLink = null; doneData.vaNumber = null;
          doneData.bankAccount = null;
        }
        return res.json({ ...claim.result, data: doneData, duplicate: true });
      }
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Request topup ini sedang dibuat. Jangan buat lagi.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form topup berubah. Muat ulang lalu coba lagi.' });
    }
    const settings = getSettingsWithCache();
    const agentSvc = require('../services/agentService');
    const paymentSvc = require('../services/paymentService');
    const agent = agentSvc.getAgentById(req.agent.agentId);
    // Penolakan pasti WAJIB melepas kunci: dialog APK dibuka lagi
    // dan retry kunci yang sama (isian diperbaiki) tidak boleh
    // kena pending/conflict dari klaim penolakan ini.
    if (!agent) { if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'seller tidak ditemukan sebelum efek'); return res.status(404).json({ success: false, message: 'Agent tidak ditemukan' }); }

    const amount = Number(req.body.amount || 0);
    let method = String(req.body.method || 'QRIS').toUpperCase();

    if (!Number.isInteger(amount) || amount < 10000 || amount > 25000000) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'nominal topup ditolak sebelum baris dibuat');
      return res.status(400).json({ success: false, message: 'Deposit saldo harus Rp 10.000 sampai Rp 25.000.000 per transaksi.' });
    }
    // Samakan kontrak web seller: pending lama kedaluwarsa jujur,
    // pending aktif maks 3 per seller. NOW_LOCAL sama dengan
    // created_at/web seller (audit29), bukan 'localtime' OS.
    {
      const pendRows = db.prepare(`SELECT id, payment_expires_at, created_at
        FROM agent_topup_requests WHERE agent_id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`).all(agent.id);
      for (const pr of pendRows) {
        let expMs = null;
        if (pr.payment_expires_at) {
          expMs = customerSvc.parseWibDateTimeMs(pr.payment_expires_at);
          if (!Number.isFinite(expMs)) expMs = null;
        }
        const createdMs = customerSvc.parseWibDateTimeMs(pr.created_at);
        if ((expMs && expMs <= Date.now()) || (!expMs && createdMs && Date.now() - createdMs > 7 * 86400000)) {
          db.prepare(`UPDATE agent_topup_requests SET status='expired', updated_at=(NOW_LOCAL())
            WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`).run(pr.id);
        }
      }
    }
    const pendingAgentTopup = db.prepare(`SELECT COUNT(*) AS c FROM agent_topup_requests
      WHERE agent_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`).get(agent.id);
    if (Number(pendingAgentTopup?.c || 0) >= 3) {
      if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'batas pending topup sebelum baris dibuat');
      return res.status(409).json({ success: false,
        message: 'Masih ada 3 topup pending. Bayar atau tunggu kedaluwarsa dulu sebelum membuat topup baru.' });
    }

    // Kode unik allocator bersama (audit17): total pending seller
    // ikut registry invoice/voucher/topup pelanggan/donasi,
    // bukan rumus waktu yang bisa tabrakan nominal. Alokasi +
    // insert reservasi payload satu blok sinkron tanpa await.
    // Tanpa gateway = manual verifikasi admin eksplisit; tidak
    // ditambah kandidat payment-notif seller.
    const gateway = resolveAgentGateway(settings);
    // Method klien wajib saluran aktif gateway terpilih server
    // (sama kontrak web seller audit17): method manual/asing saat
    // gateway online dulu gagal di gateway lalu jatuh menampilkan
    // QR statis campuran jalur. Tolak sebelum baris dibuat.
    {
      const rejectMethod = (message) => {
        if (idemScope) moneyIdemStore.releaseProvenNoEffect(idemScope, 'method topup ditolak sebelum baris dibuat');
        return res.status(409).json({ success: false, message });
      };
      if (!gateway) {
        if (!['QRIS', 'MANUAL_BANK', 'QRIS_MANUAL'].includes(method)) {
          return rejectMethod('Metode pembayaran tidak aktif. Pilih QRIS atau Transfer Bank manual.');
        }
      } else if (gateway === 'tripay') {
        let candidates = [];
        try {
          const chans = await paymentSvc.getTripayChannels();
          candidates = (chans || []).filter((c) => {
            const minA = Number(c && (c.min_amount ?? c.minimum_amount) || 0);
            const maxA = Number(c && (c.max_amount ?? c.maximum_amount) || 0);
            return (!minA || amount >= minA) && (!maxA || amount <= maxA);
          }).map((c) => String(c && c.code || '').toUpperCase()).filter(Boolean);
        } catch (_) { candidates = []; }
        if (!candidates.length) {
          return rejectMethod('Saluran pembayaran online belum terbaca. Coba lagi sebentar; topup belum dibuat.');
        }
        if (!candidates.includes(method)) {
          return rejectMethod('Metode pembayaran tidak aktif untuk nominal ini. Muat ulang lalu pilih metode yang tampil.');
        }
      } else {
        const allowed = {
          midtrans: ['SNAP', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
          xendit: ['XENDIT', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
          duitku: ['DUITKU', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
        }[gateway] || [];
        if (!allowed.includes(method)) {
          return rejectMethod('Metode pembayaran tidak aktif. Muat ulang lalu pilih metode yang tampil.');
        }
      }
    }
    let manualVerification = !gateway;
    const alloc = uniqueCodeService.allocateUniqueCode(amount, { randomize: true });
    const uniqueCode = alloc.uniqueCode;
    const totalAmount = alloc.amountUnique;
    const reservation = {
      unique_code: uniqueCode, total_amount: totalAmount,
      credit_amount: totalAmount, method,
      manual_verification: manualVerification,
      verification: manualVerification ? 'manual_admin' : 'gateway_callback',
    };

    if (idemScope) moneyIdemStore.beginEffect(idemScope);
    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (_) {}
    let topupExpiresAt = paymentSvc.resolvePaymentExpiresAt(gateway || 'manual', null);
    const ins = db.prepare(`
      INSERT INTO agent_topup_requests (agent_id, amount, status, payment_gateway, payment_payload, qris_unique_code, qris_amount_unique, qris_assigned_at, payment_expires_at, created_at, updated_at)
      VALUES (?, ?, 'pending', ?, ?, ?, ?, (NOW_LOCAL()), ?, (NOW_LOCAL()), (NOW_LOCAL()))
    `).run(agent.id, amount, gateway || 'manual', JSON.stringify(reservation), uniqueCode, totalAmount, topupExpiresAt);
    idemEffectDone = true;
    const reqId = Number(ins.lastInsertRowid);
    if (idemScope) moneyIdemStore.complete(idemScope, {
      success: true, message: 'Request deposit berhasil dibuat',
      data: { reqId, orderId: `AGTOP${reqId}`, amount, totalAmount,
        uniqueCode, status: 'pending',
        paymentLink: null, qrImageBase64: null, vaNumber: null,
        bankAccount: null, bankHolder: null,
        qrLabel: null,
        qrWarning: 'Cara bayar belum terbaca pada percobaan ini. Periksa riwayat topup sebelum membayar; jangan buat topup baru.' }
    });

    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const appUrl = settings.app_url || `${protocol}://${req.get('host')}`;

    let paymentLink = `${appUrl}/agent?topup=${reqId}`;
    let paymentOrderId = `AGTOP${reqId}`;
    let qrString = '';
    let vaNumber = '';
    let bankName = settings.bank_name || '';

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
          topupExpiresAt = paymentSvc.resolvePaymentExpiresAt(gateway, result);
        } else {
          manualVerification = true;
          topupExpiresAt = paymentSvc.resolvePaymentExpiresAt('manual', null);
        }
      } catch (gwErr) {
        // Audit32: fallback manual tegas verifikasi admin.
        manualVerification = true;
        topupExpiresAt = paymentSvc.resolvePaymentExpiresAt('manual', null);
      }
    }

    let qrImageBase64 = '';
    let qrAmountEmbedded = Boolean(qrString);
    const staticPayload = manualVerification &&
      paymentSvc.isGatewayConfigured(settings, 'qris_static')
      ? String(settings.qris_static_payload || settings.qris_string || settings.qris_payload || '').trim() : '';
    if (!qrString && staticPayload) {
      try {
        const qrisUtil = require('../utils/qrisUtil');
        qrString = qrisUtil.convertStaticQrisToDynamic(staticPayload, totalAmount);
        qrAmountEmbedded = true;
      } catch (_) {
        // Payload statis TIDAK ditampilkan: nominal tidak tertanam,
        // seller bisa membayar tanpa kode unik dan tidak terverifikasi.
        qrString = '';
        qrAmountEmbedded = false;
      }
    }
    const qrInfo = moneyPolicy.qrTopupLabel({
      qrString, paymentLink, amountEmbedded: qrAmountEmbedded, total: totalAmount
    });

    if (qrString) {
      try {
        qrImageBase64 = await QRCode.toDataURL(qrString, { width: 500, margin: 2 });
      } catch (_) {}
    } else if (paymentLink) {
      try {
        qrImageBase64 = await QRCode.toDataURL(paymentLink, { width: 500, margin: 2 });
      } catch (_) {}
    }

    const manualWarning = manualVerification
      ? 'Bayar persis total termasuk kode unik: saldo masuk OTOMATIS bila notifikasi e-wallet cocok persis; bila tidak terbaca/tidak cocok, menunggu verifikasi manual admin.'
      : null;
    const payloadObj = {
      unique_code: uniqueCode,
      total_amount: totalAmount,
      credit_amount: totalAmount,
      method,
      manual_verification: manualVerification,
      verification: manualVerification ? 'manual_admin' : 'gateway_callback',
      qr_string: qrString,
      qr_image: qrImageBase64,
      qr_kind: qrInfo.kind, qr_label: qrInfo.label,
      qr_warning: manualWarning
        ? (qrInfo.warning ? qrInfo.warning + ' ' + manualWarning : manualWarning)
        : qrInfo.warning,
      va_number: vaNumber,
      bank_name: bankName,
      bank_account: settings.bank_account_number || '',
      bank_holder: settings.bank_account_holder || ''
    };

    db.prepare(`
      UPDATE agent_topup_requests
      SET payment_gateway=?, payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, payment_expires_at=?, updated_at=(NOW_LOCAL())
      WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
    `).run(manualVerification ? 'manual' : (gateway || 'manual'), paymentOrderId, paymentLink, paymentOrderId, JSON.stringify(payloadObj), topupExpiresAt, reqId);
    if (!manualVerification) {
      try { require('../services/moneyAudit32Service').recordPaymentLink(db, {
        entityType: 'agent_topup', entityId: reqId, orderId: paymentOrderId,
        gateway, method, link: paymentLink, expiresAt: topupExpiresAt }); } catch (_) {}
    }

    const payload = {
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
        qrKind: qrInfo.kind, qrLabel: qrInfo.label,
        qrWarning: payloadObj.qr_warning,
        manualVerification,
        verification: manualVerification ? 'manual_admin' : 'gateway_callback',
        verificationLabel: manualVerification
          ? 'Saldo masuk otomatis bila notifikasi e-wallet cocok persis nominal unik; bila belum terbaca, menunggu verifikasi manual admin.'
          : 'Saldo masuk otomatis sesudah pembayaran online terkonfirmasi.',
        vaNumber: vaNumber || null,
        bankName: bankName || null,
        bankAccount: settings.bank_account_number || null,
        bankHolder: settings.bank_account_holder || null,
        status: 'pending'
      }
    };
    if (idemScope) moneyIdemStore.complete(idemScope, payload);
    res.json(payload);
  } catch (e) {
    if (idemEffectDone) {
      return res.json({ success: true, message: 'Request topup sudah dibuat. Jangan buat lagi; periksa status topup.' });
    }
    if (idemScope && definiteNoEffectError(e)) {
      moneyIdemStore.releaseProvenNoEffect(idemScope, 'penolakan sebelum efek: ' + e.message);
    }
    res.status(500).json({ success: false, uncertain: true, message: e.message });
  }
});

// Cek Status Top-Up Deposit Agen
router.get('/agent/topup/status/:id', requireAgentApiAuth, (req, res) => {
  try {
    const reqId = require('../utils/moneyStatus').strictPositiveId44(req.params.id); // Audit45 integrasi ID ketat
    if (reqId === null) return res.status(404).json({ success: false, message: 'Request topup tidak ditemukan' });
    const topupReq = db.prepare('SELECT * FROM agent_topup_requests WHERE id = ? AND agent_id = ?').get(reqId, req.agent.agentId);
    if (!topupReq) return res.status(404).json({ success: false, message: 'Request topup tidak ditemukan' });

    let pObj = {};
    try {
      pObj = topupReq.payment_payload ? JSON.parse(topupReq.payment_payload) : {};
    } catch (_) {}
    const uniqueCode = pObj.unique_code === null || pObj.unique_code === undefined
      ? null : Number(pObj.unique_code);
    const totalAmount = pObj.total_amount === null || pObj.total_amount === undefined
      ? null : Number(pObj.total_amount);
    const st = String(topupReq.status || '').trim().toLowerCase();
    const terminal = ['paid','lunas','success','settlement','refunded','expired','failed','cancelled','canceled','deny'].includes(st); // Audit45 integrasi topup lunas terminal; Audit46 sintaks
    const manualVerification = pObj.manual_verification === true ||
      ['manual', 'qris_static'].includes(String(topupReq.payment_gateway || '').toLowerCase());

    const agentSvc = require('../services/agentService');
    const freshAgent = agentSvc.getAgentById(req.agent.agentId);

    res.json({
      success: true,
      data: {
        id: topupReq.id, reqId: topupReq.id,
        amount: topupReq.amount === null || topupReq.amount === undefined ? null : Number(topupReq.amount),
        uniqueCode, totalAmount,
        manualVerification,
        verification: manualVerification ? 'manual_admin' : 'gateway_callback',
        verificationLabel: manualVerification
          ? 'Saldo masuk otomatis bila notifikasi e-wallet cocok persis nominal unik; bila belum terbaca, menunggu verifikasi manual admin.'
          : 'Saldo masuk otomatis sesudah pembayaran online terkonfirmasi.',
        status: topupReq.status || null,
        paidAt: topupReq.paid_at || null,
        currentBalance: freshAgent?.balance === null || freshAgent?.balance === undefined
          ? null : Number(freshAgent.balance),
        // Cara bayar tersimpan untuk sheet yang QR/link-nya belum
        // terbaca pada percobaan pertama; terminal = dimatikan.
        paymentLink: terminal ? null : (topupReq.payment_link || null),
        // QR statis lama (qr_kind qris_static) tidak ditampilkan lagi.
        qrString: terminal || pObj.qr_kind === 'qris_static'
          ? null : (pObj.qr_string || null),
        qrImageBase64: terminal || pObj.qr_kind === 'qris_static'
          ? null : (pObj.qr_image || null),
        qrKind: pObj.qr_kind || null, qrLabel: pObj.qr_label || null,
        qrWarning: pObj.qr_kind === 'qris_static'
          ? 'QR lama belum berisi nominal dan tidak ditampilkan. Gunakan link/VA/rekening atau hubungi admin.'
          : (pObj.qr_warning ?? null),
        vaNumber: terminal ? null : (pObj.va_number || null),
        bankName: pObj.bank_name || null,
        bankAccount: terminal ? null : (pObj.bank_account || null),
        bankHolder: pObj.bank_holder || null,
        orderId: topupReq.payment_order_id || null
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

  const listBasis = uniqueCodeService.invoiceQrisBasis(customerId);
  const listBasisIds = new Set(listBasis.ids);
  res.json({
    success: true,
    data: invoices.map(inv => ({
      id: inv.id,
      invoiceNo: `#INV-${inv.id}`,
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      amount: Number.isSafeInteger(Number(inv.amount)) && Number(inv.amount) > 0
        ? Number(inv.amount) : null,
      // Rincian per bulan tetap amount di atas; nominal bayar
      // QR gabungan hanya basis s.d. bulan depan.
      qrisBasisIncluded: String(inv.status || '').trim().toLowerCase() === 'unpaid'
        ? listBasisIds.has(Number(inv.id)) : null,
      basisTotalAmount: listBasisIds.has(Number(inv.id))
        ? listBasis.total : null,
      status: inv.status || null,
      paidAt: inv.paid_at,
      paymentGateway: inv.payment_gateway,
      notes: inv.notes || '',
      createdAt: inv.created_at
    }))
  });
});

function ensureCustomerApiInvoiceQrisUnique(inv) {
  try {
    const r = uniqueCodeService.ensureInvoiceQrisUnique(inv, false);
    const uniqueCode = Number(r && r.uniqueCode);
    const amountUnique = Number(r && r.amountUnique);
    if (!Number.isSafeInteger(uniqueCode) || uniqueCode <= 0 ||
        !Number.isSafeInteger(amountUnique) || amountUnique <= uniqueCode) {
      return { uniqueCode: null, amountUnique: null };
    }
    return { uniqueCode, amountUnique };
  } catch (e) {
    // Nominal/kode lama TIDAK dipakai ulang sebagai tebakan:
    // bisa basi (tunggakan berubah) atau tagihan sudah lunas.
    // Tagihan di luar basis bayar-dulu (Februari) alasannya
    // jujur, bukan "nominal belum terbaca".
    return { uniqueCode: null, amountUnique: null,
      basisReason: e && e.qrisBasisBayarDulu
        ? 'belum_masuk_basis_bayar_dulu' : null };
  }
}
// Keadaan QRIS tagihan yang jujur untuk detail/gambar/cek publik:
// hanya status persis unpaid yang boleh menampilkan QR bayar;
// lunas/status tak dikenal/nominal rusak/konversi gagal = QR
// dimatikan. qrisBaseAmount = dasar nominal QRIS (jumlah semua
// tunggakan pelanggan menurut ensureInvoiceQrisUnique), bisa
// berbeda dari nominal satu tagihan ini — diekspos apa adanya
// agar UI tidak menampilkan pasangan nominal yang tidak cocok.
function invoiceQrisState(inv, settings) {
  const st = String(inv && inv.status || '').trim().toLowerCase();
  const baseAmount = Number(inv && inv.amount);
  const baseOk = Number.isSafeInteger(baseAmount) && baseAmount > 0;
  const out = {
    status: st || null,
    isPaid: st === 'paid' || st === 'lunas',
    baseAmount: baseOk ? baseAmount : null,
    qrisBaseAmount: null, uniqueCode: null, totalAmount: null,
    qrisPayload: '', qrisAvailable: false, qrisReason: null
  };
  if (out.isPaid) { out.qrisReason = 'sudah_lunas'; return out; }
  if (st !== 'unpaid') { out.qrisReason = 'status_belum_terbaca'; return out; }
  if (!baseOk) { out.qrisReason = 'nominal_belum_terbaca'; return out; }
  // QRIS statis yang dimatikan admin (enabled=false) tidak boleh
  // tetap menampilkan QR di detail/cek publik/gambar walau payload
  // lama masih tersimpan: uang masuk ke QR yang tidak dipantau.
  if (!paymentSvc.isGatewayConfigured(settings, 'qris_static')) {
    out.qrisReason = 'qris_belum_dikonfigurasi'; return out;
  }
  const info = ensureCustomerApiInvoiceQrisUnique(inv);
  if (info.uniqueCode === null || info.amountUnique === null) {
    out.qrisReason = info.basisReason || 'nominal_belum_terbaca'; return out;
  }
  out.uniqueCode = info.uniqueCode;
  out.totalAmount = info.amountUnique;
  out.qrisBaseAmount = info.amountUnique - info.uniqueCode;
  const rawPayload = String(settings && (settings.qris_static_payload || settings.qris_string || settings.qris_payload) || '').trim(); // Audit45 integrasi alias QRIS
  if (!rawPayload) { out.qrisReason = 'qris_belum_dikonfigurasi'; return out; }
  try {
    out.qrisPayload = qrisUtil.convertStaticQrisToDynamic(rawPayload, out.totalAmount);
  } catch (_) {
    // Payload statis mentah nominalnya tidak sama total: jangan
    // ditampilkan sebagai QRIS dinamis.
    out.qrisPayload = '';
    out.qrisReason = 'qris_tidak_valid';
    return out;
  }
  if (!out.qrisPayload || out.qrisPayload === rawPayload) {
    out.qrisPayload = '';
    out.qrisReason = 'qris_tidak_valid';
    return out;
  }
  out.qrisAvailable = true;
  return out;
}

// Middleware: Customer Auth or Public Invoice Token
function requireCustomerOrPublicInvoiceAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.substring(7).trim();
    const payload = verifyApiToken(token);
    // Sama ketatnya dengan requireCustomerApiAuth (audit20):
    // token pelanggan lama tanpa pwdv / sesudah password atau
    // nomor berubah, dan token pelanggan yang sudah dihapus,
    // tidak berlaku di detail/QRIS/status tagihan.
    if (payload && payload.role === 'customer' && !payload.scope &&
        tokenVersionOk(payload)) {
      const custId = payload.customerId || payload.id;
      const customer = custId
        ? customerSvc.getCustomerById(Number(custId)) : null;
      if (customer) {
        req.customer = payload;
        req.tokenPayload = payload;
        return next();
      }
    }
  }

  const pubToken = req.headers['x-invoice-token'] || req.query.token || req.query.t;
  if (pubToken) {
    const settings = getSettingsWithCache();
    const tokenUtil = require('../utils/tokenUtil');
    const p = tokenUtil.verifyPublicToken(pubToken, settings.session_secret);
    const invId = customerSvc.strictPositiveId(req.params.id);
    if (p && invId !== null && p.invoiceId === invId) {
      const inv = db.prepare('SELECT customer_id FROM invoices WHERE id = ?').get(invId);
      if (inv && customerSvc.strictPositiveId(inv.customer_id) === p.customerId) {
        req.publicInvoiceAuth = p;
        return next();
      }
    }
  }

  return res.status(401).json({ success: false, message: 'Autentikasi atau token tagihan diperlukan.' });
}

// Cek tagihan publik APK tanpa login: rate-limit per IP dan per
// IP+target, ID numerik pendek ditolak (enumerasi), POST diutamakan
// agar nomor tidak masuk URL/log. GET dipertahankan terbatas sama.
const publicCheckHits = new Map();
function publicCheckRateLimited(req, target) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const targetHash = require('crypto').createHash('sha256')
    .update(String(target || '').toLowerCase()).digest('hex').slice(0, 16);
  const buckets = [
    { key: 'ip|' + ip, max: 20 },
    { key: 'target|' + ip + '|' + targetHash, max: 5 },
  ];
  for (const b of buckets) {
    const hits = (publicCheckHits.get(b.key) || []).filter(t => now - t < windowMs);
    if (hits.length >= b.max) {
      publicCheckHits.set(b.key, hits);
      return Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000));
    }
  }
  for (const b of buckets) {
    const hits = (publicCheckHits.get(b.key) || []).filter(t => now - t < windowMs);
    hits.push(now);
    publicCheckHits.set(b.key, hits);
  }
  if (publicCheckHits.size > 10000) {
    for (const [k, v] of publicCheckHits.entries()) {
      if (!v.length || now - v[v.length - 1] >= windowMs) publicCheckHits.delete(k);
    }
  }
  return 0;
}
function publicCheckBillHandler(req, res) {
  const rawQ = req.body && req.body.q;
  const qStr = typeof rawQ === 'string' ? rawQ.trim() : '';
  if (!qStr || qStr.length > 64) {
    return res.status(400).json({ success: false, message: 'Nomor WhatsApp lengkap atau username PPPoE harus diisi.' });
  }
  const retryAfterSec = publicCheckRateLimited(req, qStr);
  if (retryAfterSec) {
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(429).json({ success: false, retryAfterSec,
      message: 'Terlalu banyak cek tagihan. Coba lagi dalam ' + retryAfterSec + ' detik.' });
  }
  const digits = qStr.replace(/\D/g, '');
  const phoneLike = /^\+?[\d\s.()/-]+$/.test(qStr);
  if (phoneLike && digits.length < 9) {
    return res.status(400).json({ success: false,
      message: 'Masukkan nomor WhatsApp lengkap (minimal 9 digit) atau username PPPoE persis. ID pendek tidak diterima.' });
  }
  if (!phoneLike && qStr.length < 3) {
    return res.status(400).json({ success: false, message: 'Username PPPoE terlalu pendek.' });
  }
  const phoneVariants = new Set([qStr, digits]);
  if (digits.startsWith('62')) phoneVariants.add('0' + digits.slice(2));
  if (digits.startsWith('0')) phoneVariants.add('62' + digits.slice(1));
  const variants = Array.from(phoneVariants).filter(Boolean);
  const placeholders = variants.map(() => '?').join(',');
  const matches = db.prepare(`
    SELECT c.id, c.name, c.phone, c.pppoe_username, c.status,
           p.name as package_name, p.price as package_price
    FROM customers c
    LEFT JOIN packages p ON p.id = c.package_id
    WHERE c.phone IN (${placeholders}) OR c.pppoe_username = ? OR c.genieacs_tag = ?
  `).all(...variants, qStr, qStr);
  const distinct = Array.from(new Map(matches.map(c => [c.id, c])).values());
  if (!distinct.length) {
    return res.status(404).json({ success: false, message: 'Data pelanggan tidak ditemukan. Periksa kembali nomor WhatsApp atau username PPPoE.' });
  }
  if (distinct.length > 1) {
    return res.status(409).json({ success: false,
      message: 'Data cocok lebih dari satu pelanggan. Login atau hubungi admin agar tidak salah tagihan.' });
  }
  const cust = distinct[0];

  // customer_id WAJIB ikut: ensureInvoiceQrisUnique menghitung
  // dasar QRIS = akumulasi semua tunggakan pelanggan. Urut tertua.
  const unpaidInvoices = db.prepare(`
    SELECT id, customer_id, period_month, period_year, amount, status, qris_unique_code, qris_amount_unique
    FROM invoices
    WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status,''))) = 'unpaid'
    ORDER BY period_year ASC, period_month ASC, id ASC
  `).all(cust.id);

  const settings = getSettingsWithCache();
  const tokenUtil = require('../utils/tokenUtil');

  const list = unpaidInvoices.map(inv => {
    const qrisState = invoiceQrisState(inv, settings);
    const pubToken = tokenUtil.signPublicToken({
      invoiceId: inv.id,
      customerId: cust.id,
      exp: Date.now() + 60 * 60 * 1000 // 1 jam
    }, settings.session_secret);
    return {
      id: inv.id,
      invoiceNo: `#INV-${inv.id}`,
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      baseAmount: qrisState.baseAmount,
      qrisBaseAmount: qrisState.qrisBaseAmount,
      uniqueCode: qrisState.uniqueCode,
      totalAmount: qrisState.totalAmount,
      qrisPayload: qrisState.qrisPayload,
      qrisAvailable: qrisState.qrisAvailable,
      qrisReason: qrisState.qrisReason,
      qrisImageEndpoint: qrisState.qrisAvailable
        ? `/api/customer/invoices/${inv.id}/qris-image` : null,
      publicToken: pubToken,
      status: inv.status
    };
  });
  if (list.some(item => !item.publicToken)) {
    return res.status(500).json({ success: false,
      message: 'Token pembayaran belum terbaca; tagihan tidak ditampilkan untuk dibayar. Hubungi admin.' });
  }

  res.json({
    success: true,
    data: {
      customer: {
        name: cust.name,
        phone: moneyPolicy.maskPhoneNormalized(cust.phone),
        status: cust.status || null,
        packageName: cust.package_name || null
      },
      unpaidCount: list.length,
      // Total yang harus dibayar = basis bayar-dulu (s.d. bulan
      // depan), sama dasar QR gabungan. Februari di luar basis
      // tidak ikut total, walau baris tagihannya tetap tampil
      // dengan qrisReason belum_masuk_basis_bayar_dulu.
      totalUnpaid: (() => {
        const basis = uniqueCodeService.invoiceQrisBasis(cust.id);
        return basis.ids.length && !basis.invalidBasisAmount
          ? basis.total : null;
      })(),
      qrisPayableTotal: list.length && list[0].qrisAvailable
        ? list[0].totalAmount : null,
      invoices: list
    }
  });
}
router.get('/public-check-bill', (req, res) => res.status(405).json({
  success: false, code: 'USE_POST',
  message: 'Cek tagihan publik wajib POST agar nomor/username tidak masuk URL dan log.'
}));
router.post('/public-check-bill', express.json(), publicCheckBillHandler);

router.get('/invoices/:id', requireCustomerOrPublicInvoiceAuth, (req, res) => {
  const invId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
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
  const qrisState = invoiceQrisState(inv, settings);
  const baseAmt = qrisState.baseAmount;
  const activeGateway = baseAmt === null ? null
    : paymentSvc.resolveConfiguredGatewayForAmount(settings, baseAmt);

  res.json({
    success: true,
    data: {
      id: inv.id,
      invoiceNo: `#INV-${inv.id}`,
      customerName: inv.customer_name,
      customerPhone: req.publicInvoiceAuth
        ? moneyPolicy.maskPhoneNormalized(inv.customer_phone)
        : inv.customer_phone,
      packageName: inv.package_name || null,
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      baseAmount: baseAmt,
      qrisBaseAmount: qrisState.qrisBaseAmount,
      uniqueCode: qrisState.uniqueCode,
      totalAmount: qrisState.totalAmount,
      qrisPayload: qrisState.qrisPayload,
      qrisAvailable: qrisState.qrisAvailable,
      qrisReason: qrisState.qrisReason,
      qrisImageEndpoint: qrisState.qrisAvailable
        ? `/api/customer/invoices/${inv.id}/qris-image` : null,
      status: inv.status || null,
      paidAt: inv.paid_at,
      activeGateway: activeGateway,
      paymentGateway: inv.payment_gateway || activeGateway,
      paymentOrderId: req.publicInvoiceAuth ? null : inv.payment_order_id,
      paymentLink: req.publicInvoiceAuth ? null : inv.payment_link,
      companyPhone: getResolvedAdminPhone(settings),
      adminPhone: getResolvedAdminPhone(settings),
      instructions: 'Transfer manual atau scan QRIS melalui m-Banking / e-Wallet (BCA, Mandiri, BRI, BNI, DANA, GoPay, OVO, ShopeePay).'
    }
  });
});

// Endpoint Gambar QRIS Dinamis Langsung (PNG Stream).
// Wajib autentikasi pelanggan pemilik / token tagihan publik yang
// sama dengan detail: gambar QRIS berisi nominal+kode unik
// pelanggan, tidak boleh diambil siapa pun yang menebak ID, dan
// tidak boleh masuk cache bersama (public).
router.get('/invoices/:id/qris-image', requireCustomerOrPublicInvoiceAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Authorization, x-invoice-token');
  try {
    const invId = /^\d+$/.test(String(req.params.id || ''))
      ? Number(req.params.id) : 0;
    if (!Number.isSafeInteger(invId) || invId <= 0) {
      return res.status(400).send('ID tagihan tidak valid');
    }
    const inv = db.prepare('SELECT id, customer_id, amount, status, qris_unique_code, qris_amount_unique FROM invoices WHERE id = ?').get(invId);
    if (!inv || (req.customer &&
        Number(inv.customer_id) !== Number(req.customer.customerId || req.customer.id))) {
      return res.status(404).send('Tagihan tidak ditemukan');
    }
    const settings = getSettingsWithCache();
    const qrisState = invoiceQrisState(inv, settings);
    if (qrisState.isPaid) {
      return res.status(409).send('Tagihan sudah lunas; QRIS tidak ditampilkan lagi');
    }
    if (!qrisState.qrisAvailable) {
      return res.status(409).send('QRIS tagihan belum terbaca; jangan bayar dulu, hubungi admin');
    }
    const buf = await QRCode.toBuffer(qrisState.qrisPayload, { width: 600, margin: 2 });
    res.setHeader('Content-Type', 'image/png');
    res.send(buf);
  } catch (e) {
    res.status(500).send('QRIS tagihan belum bisa dibuat; jangan bayar dulu, hubungi admin');
  }
});

// Request Pembayaran Gateway (Tripay, Midtrans, Duitku, Xendit, QRIS Dinamis)
router.post('/invoices/:id/pay', requireCustomerApiAuth, async (req, res) => {
  const invId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
  // Gateway TIDAK pernah diterima dari klien (audit18): req.body.gateway
  // yang menunjuk gateway nonaktif/asing dulu memaksa order ke
  // gateway itu (atau jatuh ke Tripay) lalu callback-nya ditolak
  // dan uang pelanggan nyangkut. Server yang memilih dari setting.
  const method = String((req.body && req.body.method) || 'QRIS').toUpperCase();
  const settings = getSettingsWithCache();
  const customer = req.customer;

  const inv = billingSvc.getInvoiceById(invId);
  if (!inv || Number(inv.customer_id) !== Number(customer.id)) {
    return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan.' });
  }
  const invStatus = String(inv.status || '').trim().toLowerCase();
  if (invStatus === 'paid' || invStatus === 'lunas') {
    return res.json({ success: true, alreadyPaid: true,
      message: 'Tagihan ini sudah lunas.', status: invStatus });
  }
  if (invStatus !== 'unpaid') {
    return res.status(409).json({ success: false,
      message: 'Status tagihan belum terbaca; pembayaran tidak dibuat. Muat ulang atau hubungi admin.' });
  }
  const invGuard = moneyPolicy.invoicePayableGuard(inv, { expectedCustomerId: customer.id });
  if (!invGuard.ok) {
    return res.status(409).json({ success: false,
      message: 'Nominal tagihan belum terbaca sah; pembayaran tidak dibuat. Hubungi admin.' });
  }

  const appUrl = (settings.public_base_url || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const returnPath = `/customer/invoice/${invId}`;
  const opts = { orderPrefix: 'INV', returnPath, callbackPath: '/customer/payment/callback' };

  const selectedGateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, inv.amount);
  if (!selectedGateway) {
    return res.status(409).json({ success: false,
      message: 'Metode pembayaran online belum aktif untuk nominal tagihan ini. Hubungi admin Gobes Net.' });
  }
  // Method klien hanya saluran di dalam gateway terpilih; method
  // jalur lain (QRIS_STATIC/manual/asing) tidak memindahkan jalur.
  const gatewayMethods = {
    midtrans: ['SNAP', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
    xendit: ['XENDIT', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
    duitku: ['DUITKU', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'],
  };
  const payMethod = selectedGateway === 'tripay'
    ? (/^[A-Z0-9_-]{1,32}$/.test(method) && !['QRIS_STATIC', 'MANUAL_BANK', 'QRIS_MANUAL'].includes(method)
        ? method : 'QRIS')
    : ((gatewayMethods[selectedGateway] || []).includes(method)
        ? method
        : (selectedGateway === 'midtrans' ? 'SNAP' : selectedGateway.toUpperCase()));

  // Gateway per-invoice + reuse link/idempotency wajib basis
  // bayar-dulu tunggal; gabungan/di luar basis ditolak jujur.
  if (selectedGateway !== 'qris_static') {
    const basisGuard = uniqueCodeService.gatewayInvoiceBasisGuard(inv.id);
    if (!basisGuard.ok) {
      return res.status(409).json({ success: false,
        code: 'BASIS_BAYAR_DULU', message: basisGuard.message });
    }
  }
  if (selectedGateway === 'qris_static') {
    const qrisState = invoiceQrisState(inv, settings);
    if (!qrisState.qrisAvailable) {
      return res.status(409).json({ success: false,
        message: 'QRIS tagihan belum terbaca; jangan bayar dulu, hubungi admin.' });
    }
    const totalAmt = qrisState.totalAmount;
    const qrisPayload = qrisState.qrisPayload;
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
          unique_code: qrisState.uniqueCode,
          qris_payload: qrisPayload
        }
      }
    });
  }

  // Dedupe pembuatan order gateway: kunci client bila ada, selain
  // itu jendela otomatis 10 menit per tagihan+gateway+metode agar
  // klik dobel/retry client lama tidak membuat order dobel.
  const payIdemKey = moneyPolicy.idempotencyKeyOf(req);
  const payIdemScope = 'api-invoice-pay:' + invId + ':' + selectedGateway + ':' +
    payMethod + ':' +
    (payIdemKey || ('auto-' + Math.floor(Date.now() / 600000)));
  // Reuse link aktif method sama belum kedaluwarsa (bucket apa pun).
  if (inv.payment_link && inv.payment_gateway === selectedGateway &&
      (!inv.payment_method || String(inv.payment_method).toUpperCase() === payMethod) &&
      inv.payment_expires_at && customerSvc.parseWibDateTimeMs(inv.payment_expires_at) > Date.now()) {
    return res.json({ success: true, reused: true, data: {
      invoiceId: inv.id, gateway: selectedGateway, method: payMethod,
      orderId: inv.payment_order_id, paymentLink: inv.payment_link,
      expiresAt: inv.payment_expires_at } });
  }
  {
    const claim = moneyIdemStore.claim(payIdemScope, String(inv.amount));
    if (claim.state === 'done') {
      const exp = claim.result?.data?.expiresAt;
      if (exp && customerSvc.parseWibDateTimeMs(exp) <= Date.now()) {
        // Link bucket kedaluwarsa tidak dikembalikan; buat scope baru.
        return res.status(409).json({ success: false, expiredLink: true,
          message: 'Link pembayaran sebelumnya kedaluwarsa. Muat ulang lalu buat link baru.' });
      }
      return res.json({ ...claim.result, duplicate: true });
    }
    if (claim.state === 'pending') {
      return res.status(409).json({ success: false,
        message: 'Pembayaran tagihan ini sedang dibuat. Tunggu, jangan buat lagi.' });
    }
    if (claim.state === 'conflict') {
      return res.status(409).json({ success: false,
        message: 'Nominal tagihan berubah. Muat ulang lalu coba lagi.' });
    }
    moneyIdemStore.beginEffect(payIdemScope);
  }
  try {
    let result;

    if (selectedGateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(inv, customer, payMethod === 'SNAP' ? 'snap' : payMethod, appUrl, opts);
    } else if (selectedGateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(inv, customer, payMethod, appUrl, opts);
    } else if (selectedGateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(inv, customer, payMethod, appUrl, opts);
    } else {
      result = await paymentSvc.createTripayTransaction(inv, customer, payMethod, appUrl, opts);
    }

    if (!result || !result.success) {
      // Gateway menolak membuat order = terbukti tanpa order baru.
      moneyIdemStore.releaseProvenNoEffect(payIdemScope,
        'gateway menolak membuat order: ' + String(result?.message || 'tanpa order'));
      return res.status(400).json({ success: false, message: result?.message || 'Gagal membuat transaksi pembayaran.' });
    }

    const payExpiresAt = paymentSvc.resolvePaymentExpiresAt(selectedGateway, result);
    const upd = billingSvc.updatePaymentInfo(inv.id, {
      gateway: selectedGateway, method: payMethod, order_id: result.order_id,
      link: result.link || result.payment_url || '', reference: result.reference || '',
      payload: result.payload || null, expires_at: payExpiresAt });
    if (!upd || upd.changes !== 1) {
      return res.status(409).json({ success: false, uncertain: true,
        message: 'Tagihan berubah saat link dibuat; link masuk review, jangan dibayar.' });
    }
    const payPayload = {
      success: true,
      data: {
        invoiceId: inv.id, gateway: selectedGateway, method: payMethod,
        orderId: result.order_id,
        paymentLink: result.link || result.payment_url || null,
        qrUrl: result.qr_url || result.qr_image || null,
        payload: result.payload || null, expiresAt: payExpiresAt
      }
    };
    moneyIdemStore.complete(payIdemScope, payPayload);
    res.json(payPayload);
  } catch (error) {
    // Order mungkin sudah jadi di gateway: kunci dipertahankan
    // (uncertain) agar retry tidak membuat order dobel.
    logger.error(`[CustomerAPI] Payment creation error: ${error.message}`);
    res.status(500).json({ success: false, uncertain: true, message: `Error membuat pembayaran: ${error.message}` });
  }
});

// Bayar tagihan pakai saldo pelanggan (atomik, idempoten).
router.post('/invoices/:id/pay-balance', requireCustomerApiAuth, async (req, res) => {
  try {
    const invId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    const scope = idemKey ? 'api-invoice-pay-balance:' + req.customer.id + ':' + invId + ':' + idemKey : '';
    if (scope) {
      const claim = moneyIdemStore.claim(scope, String(invId));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') return res.status(409).json({ success: false, message: 'Pembayaran saldo sedang diproses.' });
      if (claim.state === 'conflict') return res.status(409).json({ success: false, message: 'Form berubah. Muat ulang.' });
      moneyIdemStore.beginEffect(scope);
    }
    const result = require('../services/moneyReversalService')
      .payInvoiceWithCustomerBalance(db, {
        customerId: req.customer.id, invoiceId: invId,
        actor: { type: 'customer', id: req.customer.id, name: req.customer.name || 'Pelanggan' } });
    const payload = { success: true, message: 'Tagihan lunas memakai saldo.', data: result };
    if (scope) moneyIdemStore.complete(scope, payload);
    return res.json(payload);
  } catch (e) {
    return res.status(e.statusCode || 400).json({ success: false, message: e.message });
  }
});

// Cek Status Pembayaran Real-time (Support Customer Auth maupun Public Token)
router.get('/invoices/:id/check-status', requireCustomerOrPublicInvoiceAuth, (req, res) => {
  const invId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0; // Audit46 #7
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
      status: inv.status || null,
      isPaid: ['paid', 'lunas'].includes(
        String(inv.status || '').trim().toLowerCase()),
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
  // Audit44 #12: boolean/array/teks bukan angka.
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // Audit45 #7: GPS desimal koma sama techLocation.
  if (typeof v === 'string' &&
      /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(v.trim())) {
    const n = Number(v.trim().replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function techInt(v) {
  const n = techNum(v);
  return n === null ? null : Math.trunc(n);
}
function techBool(v) {
  return v === true || v === 1 ||
    ['1', 'true', 'yes', 'ya', 'on'].includes(
      String(v ?? '').trim().toLowerCase()); // Audit44 #12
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
  SELECT t.*, COALESCE(c.name, 'Tugas Umum / Pemeliharaan Admin') AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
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
  const unresolved = !['resolved','closed','done','completed','selesai','ditutup','cancelled'].includes(String(row.status || '').trim().toLowerCase());
  // Checklist sesuai jenis: Tugas Umum 5 item, Keluhan
  // pelanggan 8 + ekstra admin; tersimpan digabung template.
  const extraLabels = sopChecklist.configuredExtraLabels();
  const savedChecklist = sopChecklist.savedChecklistForTicket(
    row.checklist_json, row, extraLabels);
  const checklist = savedChecklist.checklist.length
    ? savedChecklist.checklist
    : sopChecklist.checklistTemplateForTicket(row, extraLabels);
  const kindInfo = sopChecklist.checklistKindForTicket(row);
  const sopTask = require('../utils/techTaskSop');
  const category = String(row.category || '').trim() || null;
  let photos = [];
  try { photos = row.photos ? JSON.parse(row.photos) : []; } catch (_) { photos = []; }
  const minutesBetween = (a, b) => {
    if (!a || !b) return null;
    const ms = new Date(String(b).replace(' ', 'T')) - new Date(String(a).replace(' ', 'T'));
    return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 60000) : null;
  };
  return {
    ...row,
    clientTicketId: row.client_ticket_id || null,
    // Jenis tugas/kategori + jadwal jelas untuk APK (v187):
    // task_kind 'umum' (Tugas Umum, checklist 5) atau
    // 'keluhan' (Keluhan Pelanggan, checklist 8).
    task_kind: kindInfo.kind,
    kind: kindInfo.kind,
    kind_label: kindInfo.kindLabel,
    is_consumer: kindInfo.isConsumer,
    checklist_type: kindInfo.checklistType,
    category,
    category_label: category ? sopTask.categoryLabel(category) : null,
    scheduled_at: row.scheduled_at || null,
    scheduledAt: row.scheduled_at || null,
    scheduled: Boolean(row.scheduled_at),
    is_cancelled: String(row.status || '').trim().toLowerCase() === 'cancelled',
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
// Audit37 #3: bukti tiket resolved/closed beku di SEMUA jalur
// mutasi teknisi (endpoint langsung maupun offline sync yang
// memakai core yang sama): foto, checklist, bahan, event,
// optical, speedtest, tools-left, catatan/foto status.
// Pengiriman ulang yang persis sama (idempotent) tetap
// diterima sebagai duplicate/no-op oleh pemanggil; isi baru
// atau berbeda ditolak 409. Koreksi stok sesudah penolakan
// admin tetap lewat laporan stok mandiri terverifikasi.
function ticketEvidenceFrozen(row) {
  // Audit42 #1: status selesai legacy membekukan bukti sama.
  return ['resolved','closed','done','completed','selesai','ditutup'].includes(
    String(row?.status || '').trim().toLowerCase());
}
// Tiket batal terminal di SEMUA jalur teknisi (langsung +
// sync memakai core yang sama): tidak bisa dihidupkan,
// berangkat/tiba/mulai/selesai, foto, checklist, bahan/stok,
// chat, optical/speedtest/tools. Admin membuat tugas baru
// bila pekerjaan dilanjutkan.
function ticketCancelled(row) {
  return String(row?.status || '').trim().toLowerCase() === 'cancelled';
}
function assertTicketNotCancelled(row) {
  if (ticketCancelled(row)) {
    const e = techErr(409,
      'Tiket/tugas ini sudah dibatalkan admin dan tidak bisa ' +
      'dihidupkan atau dikerjakan lagi. Buat tiket baru bila ' +
      'pekerjaan dilanjutkan.');
    e.code = 'TICKET_CANCELLED';
    throw e;
  }
}
function assertTicketEvidenceMutable(row) {
  assertTicketNotCancelled(row);
  if (ticketEvidenceFrozen(row)) {
    throw techErr(409,
      'Tiket sudah selesai; bukti tiket tidak bisa diubah lagi. ' +
      'Koreksi stok kirim lewat laporan stok mandiri agar ' +
      'diverifikasi Admin, kendala berulang buat tiket baru.');
  }
}
function techTicketLists(actor, limit = 20) {
  const lim = Math.min(100, Math.max(1, techInt(limit) || 20));
  const filter = techAreaFilter(actor);
  const today = techTodayLocal();
  const now = techNowLocal();
  // Audit41 #8: status legacy dinormalkan; aktif hanya
  // open/in_progress/pending, selesai legacy resolved/closed/
  // done/completed/selesai/ditutup (audit42 #1).
  // v188: satu definisi status+alias legacy sama Beranda SPK
  // (baru/dikerjakan/tertunda/batal dst tidak hilang di sini).
  const stIn = (canonical) => techSvc.statusInSql46('t.status', canonical);
  const poolWhere = `${stIn(['open'])} AND (t.technician_id IS NULL OR t.technician_id = 0) AND (t.customer_id IS NULL OR t.customer_id = 0 OR (${filter.where}))`;
  const q = (where, params, order = 't.created_at DESC') =>
    db.prepare(`${TECH_TICKET_SELECT} WHERE ${where} ORDER BY ${order} LIMIT ?`).all(...params, lim).map(techTicketApi);
  const count = (where, params) =>
    db.prepare(`SELECT COUNT(*) AS c FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id WHERE ${where}`).get(...params).c;
  const mine = 't.technician_id = ?';
  const unresolvedMine = `${mine} AND ${stIn(['open','in_progress','pending'])}`;
  const scheduledMineOrPool = `date(t.scheduled_at) = ? AND (${mine} OR (${poolWhere}))`;
  const data = {
    counts: {
      baru: count(poolWhere, filter.params),
      proses: count(`${mine} AND ${stIn(['in_progress'])}`, [actor.techId]),
      pending: count(`${mine} AND ${stIn(['pending'])}`, [actor.techId]),
      menunggu: count(`${mine} AND ${stIn(['pending'])}`, [actor.techId]),
      ditugaskanBelumProses: count(`${mine} AND ${stIn(['open'])}`, [actor.techId]),
      tugasAktifSaya: count(unresolvedMine, [actor.techId]),
      selesai: count(`${mine} AND ${stIn(['resolved','closed'])}`, [actor.techId]),
      selesaiHariIni: count(`${mine} AND ${stIn(['resolved','closed'])} AND date(COALESCE(NULLIF(TRIM(t.completed_at),''), NULLIF(TRIM(t.updated_at),''))) = ?`, [actor.techId, today]),
      terlambat: count(`${unresolvedMine} AND t.due_at IS NOT NULL AND t.due_at < ?`, [actor.techId, now]),
      terlambatPool: count(`${poolWhere} AND t.due_at IS NOT NULL AND t.due_at < ?`, [...filter.params, now]),
      jadwalHariIni: count(scheduledMineOrPool, [today, actor.techId, ...filter.params]),
      daruratAktif: count(`t.is_emergency = 1 AND ${stIn(['open','in_progress','pending'])} AND (${mine} OR (${poolWhere}))`, [actor.techId, ...filter.params])
    },
    baru: q(poolWhere, filter.params, "CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.due_at IS NULL, t.due_at ASC, t.created_at DESC"),
    // Ditugaskan admin tetapi masih open + pending milik saya wajib
    // tampil; dulu keduanya tidak masuk bucket mana pun (hilang/mati).
    ditugaskan: q(`${mine} AND ${stIn(['open'])}`, [actor.techId], 't.scheduled_at IS NULL, t.scheduled_at ASC, t.created_at DESC'),
    pending: q(`${mine} AND ${stIn(['pending'])}`, [actor.techId], 't.scheduled_at IS NULL, t.scheduled_at ASC, t.updated_at DESC'),
    proses: q(`${mine} AND ${stIn(['in_progress'])}`, [actor.techId], 't.scheduled_at IS NULL, t.scheduled_at ASC, t.created_at DESC'),
    selesai: q(`${mine} AND ${stIn(['resolved','closed'])}`, [actor.techId], 'COALESCE(t.completed_at, t.updated_at) DESC'),
    terlambat: q(`${unresolvedMine} AND t.due_at IS NOT NULL AND t.due_at < ?`, [actor.techId, now], 't.due_at ASC'),
    jadwalHariIni: q(scheduledMineOrPool, [today, actor.techId, ...filter.params], 't.scheduled_at ASC'),
    definitions: {
      baru: 'Tiket open belum diambil teknisi, dalam wilayah tugas.',
      proses: 'Tiket in_progress milik teknisi ini.',
      ditugaskan: 'Tiket open yang sudah ditugaskan ke teknisi ini, belum mulai dikerjakan.',
      pending: 'Tiket pending (menunggu) milik teknisi ini; tetap bisa dilanjutkan.',
      selesai: 'Tiket selesai milik teknisi ini.',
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
  if (status >= 500) {
    logger.error('[TechAPI] ' + e.message);
    // v188: error internal tidak tampil mentah ke teknisi.
    return res.status(status).json({ success: false,
      message: 'Server gagal memproses permintaan teknisi. Coba lagi; bila berulang, laporkan ke admin.' });
  }
  return res.status(status).json({ success: false, message: e.message,
    ...(e.code ? { code: e.code } : {}) });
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
  if (!buffer || buffer.length < (minBytes || 1024)) throw techErr(400, 'Gambar terlalu kecil/tidak terbaca, ambil ulang foto.');
  if (buffer.length > 10 * 1024 * 1024) throw techErr(400, 'Gambar melebihi 10 MB.');
  // Validasi struktur/decode dasar + strip EXIF/metadata (audit 13
  // #29): yang disimpan & di-hash adalah buffer bersih, bukan asli.
  let sanitized;
  try { sanitized = sanitizeImageBuffer(buffer); }
  catch (e) { throw techErr(400, e.message); }
  const kind = sanitized.kind;
  const clean = sanitized.buffer;
  const fs = require('fs');
  const path = require('path');
  const safeSubdir = String(subdir || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const dir = path.join(__dirname, '../public/uploads', safeSubdir);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${prefix}-${crypto.randomBytes(24).toString('hex')}.${kind.ext}`;
  fs.writeFileSync(path.join(dir, name), clean);
  return {
    filePath: `/uploads/${safeSubdir}/${name}`,
    fileName: name,
    mime: kind.mime,
    size: clean.length,
    sha256: crypto.createHash('sha256').update(clean).digest('hex')
  };
}
function removeUploadedFile(filePath) {
  try {
    if (!filePath || !String(filePath).startsWith('/uploads/')) return;
    const fs = require('fs');
    const path = require('path');
    // Guard path audit 13 #29: canonical wajib di dalam
    // public/uploads, symlink yang keluar tidak diikuti/dihapus.
    const uploadsRoot = path.resolve(__dirname, '../public/uploads');
    const rel = decodeURIComponent(String(filePath).slice('/uploads/'.length));
    const full = path.resolve(uploadsRoot, rel);
    if (full !== uploadsRoot && !full.startsWith(uploadsRoot + path.sep)) return;
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    const real = fs.realpathSync(full);
    const realRoot = fs.realpathSync(uploadsRoot);
    if (!real.startsWith(realRoot + path.sep)) return;
    fs.unlinkSync(full);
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
function insertTicketPhoto(actor, ticket, phase, imageInput, metaInput, clientPhotoId) {
  if (!['before', 'after', 'other', 'rx', 'speedtest'].includes(phase)) throw techErr(400, 'phase foto harus before, after, rx, speedtest, atau other.');
  if (clientPhotoId) {
    const existing = db.prepare('SELECT * FROM tech_ticket_photos WHERE technician_id = ? AND client_photo_id = ?').get(actor.techId, String(clientPhotoId));
    if (existing) {
      if (Number(existing.ticket_id) !== Number(ticket.id)) throw techErr(409, 'clientPhotoId sudah dipakai untuk tiket lain.');
      // Audit 32 #8: ID sama fase/isi beda = 409 sidik payload.
      // Dulu foto "before" ID-nya dipakai ulang sebagai "after"
      // lolos duplikat sukses tanpa bukti sesudah yang baru.
      const incoming = { phase };
      const stored = { phase: existing.phase };
      const capturedAt = parseTechDateTime(
        metaInput?.capturedAt || metaInput?.captured_at || metaInput?.takenAt);
      if (capturedAt) {
        incoming.capturedAt = capturedAt;
        stored.capturedAt = existing.captured_at;
      }
      if (metaInput?.lat !== undefined && metaInput?.lat !== null && metaInput?.lat !== '') {
        incoming.lat = techNum(metaInput.lat); stored.lat = techNum(existing.lat);
      }
      if (metaInput?.lng !== undefined && metaInput?.lng !== null && metaInput?.lng !== '') {
        incoming.lng = techNum(metaInput.lng); stored.lng = techNum(existing.lng);
      }
      try {
        const rawBuffer = imageInput?.buffer ||
          decodeBase64Image(imageInput?.base64 || imageInput?.photo || imageInput?.data, 'Foto');
        if (rawBuffer) {
          incoming.sha256 = crypto.createHash('sha256')
            .update(sanitizeImageBuffer(rawBuffer).buffer).digest('hex');
          stored.sha256 = existing.sha256;
        }
      } catch (_) {
        throw techErr(409, 'clientPhotoId sudah dipakai dan foto kiriman ulang tidak terbaca untuk dicocokkan. Muat ulang data lalu kirim dengan ID baru.');
      }
      try {
        techAudit32.assertSameClientPayload(stored, incoming, 'clientPhotoId');
      } catch (e) { throw techErr(e.statusCode || 409, e.message); }
      return { ...existing, duplicate: true };
    }
  }
  // Foto baru sesudah tiket selesai ditolak (duplicate persis
  // di atas tetap idempotent untuk retry sync).
  const freshTicket = db.prepare(
    'SELECT status FROM tickets WHERE id = ?').get(ticket.id);
  assertTicketEvidenceMutable(freshTicket || ticket);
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
  const clientEventId = input.clientEventId ? String(input.clientEventId) : null;
  if (clientEventId) {
    const existing = db.prepare('SELECT * FROM tech_ticket_events WHERE technician_id = ? AND client_event_id = ?').get(actor.techId, clientEventId);
    if (existing) {
      if (Number(existing.ticket_id) !== Number(row.id)) throw techErr(409, 'clientEventId sudah dipakai untuk tiket lain.');
      // Audit 32 #8: ID sama jenis/isi beda = 409. Dulu event
      // trip_started ID-nya dipakai ulang untuk arrived lolos
      // duplikat sukses padahal arrived_at tetap kosong.
      const incoming = { type };
      const stored = { type: existing.event_type };
      if (input.note !== undefined && input.note !== null) {
        incoming.note = String(input.note).trim().slice(0, 2000);
        stored.note = String(existing.note || '').trim();
      }
      if (input.lat !== undefined && input.lat !== null && input.lat !== '') {
        incoming.lat = techNum(input.lat); stored.lat = techNum(existing.lat);
      }
      if (input.lng !== undefined && input.lng !== null && input.lng !== '') {
        incoming.lng = techNum(input.lng); stored.lng = techNum(existing.lng);
      }
      const clientCreatedAt = parseTechDateTime(input.clientCreatedAt || input.createdAt);
      if (clientCreatedAt) {
        incoming.clientCreatedAt = clientCreatedAt;
        stored.clientCreatedAt = existing.client_created_at;
      }
      try {
        techAudit32.assertSameClientPayload(stored, incoming, 'clientEventId');
      } catch (e) { throw techErr(e.statusCode || 409, e.message); }
      return { event: existing, ticket: techTicketApi(getTechTicketRow(row.id)), duplicate: true };
    }
  }
  assertTicketNotCancelled(row);
  if (['resolved','closed','done','completed','selesai','ditutup'].includes(String(row.status || '').trim().toLowerCase())) throw techErr(409, 'Tiket sudah selesai.');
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
// Template checklist ekstra admin (audit 13 #22): item ekstra WAJIB
// gabungan dengan SOP baku di semua jalur (simpan, selesai, legacy),
// bukan hanya tampil di GET template.
function techChecklistExtraLabels() {
  return sopChecklist.configuredExtraLabels();
}
function saveChecklistCore(actor, ticketId, input) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  assertTicketNotCancelled(row);
  const incoming = normalizeChecklist(input.checklist ?? input);
  if (!incoming.length) throw techErr(400, 'checklist tidak boleh kosong.');
  // Checklist sesuai jenis: Tugas Umum 5 item, Keluhan 8 +
  // ekstra admin. Item wajib yang belum dikirim tetap
  // tersimpan (done=false), tidak hilang dari checklist.
  const merged = sopChecklist.validateChecklistForTicket(
    incoming, row, techChecklistExtraLabels());
  const checklist = merged.checklist;
  if (ticketEvidenceFrozen(row)) {
    // Retry persis sama = no-op; checklist berbeda ditolak.
    let stored = null;
    try { stored = JSON.parse(row.checklist_json || 'null'); } catch (_) {}
    if (JSON.stringify(stored) !== JSON.stringify(checklist)) {
      assertTicketEvidenceMutable(row);
    }
    return { checklist, allDone: merged.ok, missing: merged.missing,
      checklistType: merged.checklistType, duplicate: true };
  }
  db.prepare('UPDATE tickets SET checklist_json = ?, updated_at = (NOW_LOCAL()) WHERE id = ?').run(JSON.stringify(checklist), row.id);
  return { checklist, allDone: merged.ok, missing: merged.missing,
    checklistType: merged.checklistType };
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
  assertTicketNotCancelled(row);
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
  if (ticketEvidenceFrozen(row)) {
    const same = (v, stored) => v === null ||
      (stored !== null && stored !== undefined && Number(stored) === v);
    if (!(same(rx, row.optical_rx_dbm) && same(tx, row.optical_tx_dbm) &&
          same(att, row.attenuation_db))) {
      assertTicketEvidenceMutable(row);
    }
    return { rxDbm: row.optical_rx_dbm, txDbm: row.optical_tx_dbm,
      attenuationDb: row.attenuation_db, source: row.optical_source,
      recordedAt: row.optical_recorded_at, duplicate: true };
  }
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
  assertTicketNotCancelled(row);
  const down = techNum(input.downMbps ?? input.downloadMbps ?? input.speedtest_down_mbps);
  const up = techNum(input.upMbps ?? input.uploadMbps ?? input.speedtest_up_mbps);
  const ping = techNum(input.pingMs ?? input.ping_ms);
  if (down === null && up === null) throw techErr(400, 'Hasil speedtest download/upload wajib diisi.');
  for (const [label, v] of [['download', down], ['upload', up], ['ping', ping]]) {
    if (v !== null && (v < 0 || v > 100000)) throw techErr(400, `Nilai speedtest ${label} tidak valid.`);
  }
  if (ticketEvidenceFrozen(row)) {
    const same = (v, stored) => v === null ||
      (stored !== null && stored !== undefined && Number(stored) === v);
    if (!(same(down, row.speedtest_down_mbps) &&
          same(up, row.speedtest_up_mbps) &&
          same(ping, row.speedtest_ping_ms))) {
      assertTicketEvidenceMutable(row);
    }
    return { downMbps: row.speedtest_down_mbps,
      upMbps: row.speedtest_up_mbps, pingMs: row.speedtest_ping_ms,
      recordedAt: row.speedtest_at, duplicate: true };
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
  assertTicketNotCancelled(row);
  const tools = String(input.toolsLeft ?? input.tools_left ?? '').trim().slice(0, 1000);
  if (!tools) throw techErr(400, 'Alat tertinggal wajib dinyatakan (isi "tidak ada" bila tidak ada).');
  if (ticketEvidenceFrozen(row)) {
    if (String(row.tools_left || '').trim() !== tools) {
      assertTicketEvidenceMutable(row);
    }
    return { toolsLeft: tools, duplicate: true };
  }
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
  if (report && report.photo_source === 'konfirmasi_barang') {
    return report.usage_status !== 'none' ||
      String(report.no_material_reason || '').trim().length >= 10;
  }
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
  assertTicketNotCancelled(row);
  validateStockItemsQty(input);
  const items = techStockReports.parseItems(input);
  const stockReq = gudangPolicy.taskStockRequirement(
    input.taskCategory ?? input.task_category ?? row.category, row);
  let usageStatus = techStockReports.normalizeUsageStatus(input, items);
  if (!usageStatus && !stockReq.askStock && !items.length) usageStatus = 'none';
  if (!usageStatus) {
    throw techErr(400, stockReq.message);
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
    requirePhoto: options.requirePhoto !== false,
    taskCategory: stockReq.category,
    oldItems: input.oldItems ?? input.old_items ?? []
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
    // Penyelesaian kedua sesudah tugas dibuka lagi (penanda
    // event reopened): bahan yang sama persis dengan bahan
    // tercatat TIDAK dipotong lagi; tambahan hanya selisihnya
    // yang dibuatkan laporan. Bahan berbeda/subset ditolak
    // jujur, bukan ditebak.
    const reopenState = techSvc.ticketReopenState(row.id);
    if (reopenState.reopened && existingMaterials.length) {
      const keyOf = (itemId, qty) => `${Number(itemId)}:${Number(qty)}`;
      const recorded = new Map();
      for (const m of existingMaterials) {
        const k = Number(m.item_id);
        recorded.set(k, (recorded.get(k) || 0) + Number(m.quantity || 0));
      }
      const incoming = new Map();
      for (const it of items) {
        let k = Number(it.itemId ?? it.item_id ?? it.id);
        if (!k) {
          // Bahan dirujuk lewat stockId/serial: item-nya dari
          // baris stok, agar perbandingan bahan sama tetap sah.
          const stockId = Number(it.stockId ?? it.stock_id) || null;
          const serial = String(it.serialNumber ?? it.serial_number ?? '').trim();
          try {
            const stockRow = stockId
              ? db.prepare('SELECT item_id FROM inventory_stock WHERE id = ?').get(stockId)
              : serial
                ? db.prepare('SELECT item_id FROM inventory_stock WHERE serial_number = ?').get(serial)
                : null;
            k = Number(stockRow && stockRow.item_id) || 0;
          } catch (_) { k = 0; }
        }
        incoming.set(k, (incoming.get(k) || 0) +
          Number(it.quantity ?? it.qty ?? it.jumlah ?? 0));
      }
      const delta = [];
      let subsetOrDifferent = false;
      for (const [itemId, qty] of recorded) {
        if ((incoming.get(itemId) || 0) < qty) subsetOrDifferent = true;
      }
      for (const [itemId, qty] of incoming) {
        const extra = qty - (recorded.get(itemId) || 0);
        if (extra > 0) delta.push({ itemId, quantity: extra });
        if (!Number.isFinite(itemId) || itemId <= 0) subsetOrDifferent = true;
      }
      if (subsetOrDifferent) {
        throw techErr(409,
          'Bahan penyelesaian kedua berbeda dari bahan yang sudah ' +
          'tercatat pada penyelesaian pertama. Kirim bahan yang sama ' +
          'persis (tidak dipotong lagi) ditambah bahan baru bila ada, ' +
          'atau hubungi admin untuk koreksi stok.');
      }
      if (!delta.length) {
        const report = existingReport &&
            existingReport.usage_status === 'used'
          ? refreshStockReportEvidence(existingReport, input, options, photoPath)
          : existingReport;
        if (report) {
          db.prepare('UPDATE tickets SET stock_usage_status = ?, stock_report_id = ? WHERE id = ?')
            .run('used', report.id, row.id);
        }
        return { report, materials: existingMaterials,
          reopenedSameMaterials: true,
          completionCycle: reopenState.cycle };
      }
      const report = techStockReports.createTechStockReport(
        { ...base, items: delta });
      return { report,
        materials: ticketStockMaterials(row.id),
        reopenedDeltaOnly: true,
        completionCycle: reopenState.cycle };
    }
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
  assertTicketNotCancelled(row);
  if (['resolved','closed','done','completed','selesai','ditutup'].includes(String(row.status || '').trim().toLowerCase())) {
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
  validateStockItemsQty(input);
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
    assertTicketNotCancelled(ticket);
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
  assertTicketNotCancelled(row);
  if (['resolved','closed','done','completed','selesai','ditutup'].includes(String(row.status || '').trim().toLowerCase())) return null;
  const input = req.body || {};
  const actorTechId = techInt(techId) || techInt(row.technician_id);
  // Tiket tanpa teknisi yang diselesaikan admin: bukan penyelesaian
  // tugas teknisi, gerbang konfirmasi/checklist teknisi tidak berlaku
  // (sama ticketService). Teknisi yang mengambil tiket pool tetap
  // kena gerbang penuh di bawah.
  if (!row.technician_id && !actorTechId) return null;
  if (!actorTechId || (row.technician_id &&
      Number(row.technician_id) !== Number(actorTechId))) {
    throw techErr(403, 'Laporan stok penyelesaian hanya bisa dikirim teknisi pemilik tiket.');
  }
  const existingReport = techStockReports.validTicketStockReport(row.id);
  const items = techStockReports.parseItems(input);
  const stockReqLegacy = gudangPolicy.taskStockRequirement(row.category, row);
  const usageStatus = techStockReports.normalizeUsageStatus(input, items) ||
    (!stockReqLegacy.askStock && !items.length ? 'none' : null);
  if (!existingReport && !usageStatus) {
    throw techErr(400, 'Tiket tidak bisa diselesaikan tanpa konfirmasi barang/laporan stok: kirim stockUsage="used" beserta bahan, atau stockUsage="none" bila tidak pakai bahan, plus daftar barang diterima atau noGoods. Foto tidak wajib.');
  }
  // Audit 21 #6: deklarasi yang bertentangan dengan laporan
  // lama ditolak jujur sama web, bukan diabaikan diam-diam
  // (termasuk bahan dikirim padahal laporan lama "none",
  // karena normalizeUsageStatus menjadikannya "used").
  if (existingReport && usageStatus &&
      existingReport.usage_status !== usageStatus) {
    throw techErr(409, 'Deklarasi stok berbeda dengan laporan yang sudah masuk; hubungi admin untuk koreksi.');
  }
  // Konfirmasi barang/noGoods eksplisit untuk tiket
  // berpelanggan, juga bila laporan sah sudah masuk. Tugas
  // tanpa pelanggan (customer_id NULL) tidak dipaksa
  // konfirmasi barang/penerima.
  const hasCustomer = Boolean(row.customer_id);
  const goods = parseGoodsConfirmation(input,
    { requireExplicit: hasCustomer && stockReqLegacy.askStock });
  const tech = techSvc.getTechById(actorTechId);
  const actor = { techId: actorTechId, tech, isAdmin: false, role: 'tech' };
  // Checklist SOP baku + label ekstra admin wajib juga lewat jalur
  // lama, dicek sebelum stok dipotong: kiriman checklist lengkap
  // disimpan, atau yang sudah tersimpan lengkap diterima.
  const sopInput = (input.checklist === undefined || input.checklist === null ||
    (Array.isArray(input.checklist) && !input.checklist.length))
    ? (row.checklist_json || []) : input.checklist;
  const sopResult = sopChecklist.validateChecklistForTicket(
    sopInput, row, techChecklistExtraLabels());
  if (!sopResult.ok) {
    throw techErr(400, sopChecklist.sopChecklistError(sopResult.missing) +
      ' Gunakan penyelesaian lengkap di aplikasi teknisi.');
  }
  db.prepare('UPDATE tickets SET checklist_json = ?, updated_at = (NOW_LOCAL()) WHERE id = ?')
    .run(JSON.stringify(sopResult.checklist), row.id);
  // Audit 23 #5: goods legacy DISIMPAN (dulu hanya divalidasi
  // lalu hilang; WA selesai extra:{} tanpa barang dan scanner
  // tidak bisa memulihkannya). Event goods_confirmation dibaca
  // techWaNotifyService untuk semua jalur WA selesai. Koreksi
  // berikutnya menulis event baru; yang terbaru yang menang.
  const legacyReceiverName = String(input.receiverName ||
    input.recipientName || input.signatureName ||
    input.signerName || '').trim().slice(0, 200);
  // Tanpa pelanggan + tanpa konfirmasi dikirim: jangan
  // menyimpan event barang palsu.
  if (hasCustomer || goods.items.length || goods.noGoods) db.prepare(`
    INSERT INTO tech_ticket_events
      (ticket_id, technician_id, event_type, note, metadata_json)
    VALUES (?, ?, 'goods_confirmation', ?, ?)
  `).run(row.id, actorTechId,
    goods.noGoods ? 'Tidak ada barang diterima' : 'Konfirmasi barang diterima',
    JSON.stringify({ goodsConfirmation: goods.items,
      receiverName: legacyReceiverName, noGoods: goods.noGoods,
      source: 'legacy_ticket_update' }));
  const legacyGoods = { goodsConfirmation: goods.items,
    noGoods: goods.noGoods, receiverName: legacyReceiverName };
  const photoPath = saveStockReportPhoto(input, null, `stock-ticket-${row.id}`);
  try {
    // Foto/RX/speedtest/GPS tugas TIDAK wajib (keputusan Imam);
    // yang dikirim sukarela tetap disimpan sebagai bukti tambahan.
    const rxInput = input.rxScreenshot || input.rx_screenshot || input.rxPhoto;
    const speedInput = input.speedtestScreenshot || input.speedtest_screenshot || input.speedScreenshot;
    if (rxInput) insertTicketPhoto(actor, row, 'rx', { base64: rxInput },
      input.rxScreenshotMeta || input.rxPhotoMeta || input.screenshotMeta || input, input.rxClientPhotoId);
    if (speedInput) insertTicketPhoto(actor, row, 'speedtest', { base64: speedInput },
      input.speedtestScreenshotMeta || input.speedScreenshotMeta || input.screenshotMeta || input, input.speedtestClientPhotoId);
    if (existingReport) return { report: existingReport, ...legacyGoods };
    return { report: ensureTicketStockReport(actor, row, input, {
      photoPath: photoPath || existingAfterPhotoPath(row.id),
      photoMeta: input.stockPhotoMeta || input.photoMeta || input.afterPhotoMeta ||
        (!photoPath ? existingAfterPhotoMeta(row.id) : null),
      // Konfirmasi barang/noGoods eksplisit di atas = tanpa foto.
      requirePhoto: false,
      source: 'legacy_ticket_update'
    }).report, ...legacyGoods };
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
  const assignToMe = !actor.isAdmin && input.assignToMe !== false && !techBool(input.toPool);
  if (clientTicketId && actor.techId) {
    const dup = db.prepare(
      'SELECT id, customer_id, subject, message, priority, category, scheduled_at, due_at, technician_id FROM tickets WHERE technician_id = ? AND client_ticket_id = ?')
      .get(actor.techId, clientTicketId);
    if (dup) {
      // Audit 32 #8: ID sama isi beda = 409 sidik payload.
      try {
        techAudit32.assertSameClientPayload(
          { customerId: Number(dup.customer_id), subject: dup.subject,
            message: dup.message, priority: dup.priority,
            category: dup.category || '', scheduledAt: dup.scheduled_at || null,
            dueAt: dup.due_at || null,
            assignToMe: Number(dup.technician_id || 0) === Number(actor.techId) },
          { customerId, subject, message, priority,
            category: String(input.category || '').trim().slice(0, 100),
            scheduledAt: scheduledAt || null, dueAt: dueAt || null,
            assignToMe },
          'clientTicketId');
      } catch (e) { throw techErr(e.statusCode || 409, e.message); }
      return { ticket: techTicketApi(getTechTicketRow(dup.id)), duplicate: true };
    }
  }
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
function parseGoodsConfirmation(input = {}, opts = {}) {
  let raw = input.goodsConfirmation ?? input.goods_confirmation ??
    input.konfirmasiBarang ?? input.barangDiterima ?? null;
  if (typeof raw === 'string' && raw.trim()) {
    try { raw = JSON.parse(raw); } catch (_) { throw techErr(400, 'Konfirmasi barang harus JSON valid.'); }
  }
  const noPhoto = techBool(input.noPhoto ?? input.no_photo) ||
    String(input.confirmationMode || input.confirmation_mode || '').toLowerCase() === 'barang';
  const noGoods = techBool(input.noGoods ?? input.no_goods);
  if (!Array.isArray(raw)) {
    // Audit 13 #22: raw ADA tetapi bukan array = kiriman rusak,
    // ditolak keras, bukan dianggap kosong diam-diam. Raw kosong
    // hanya sah bila noGoods dinyatakan eksplisit (requireExplicit).
    if (raw !== null && raw !== undefined && raw !== '') {
      throw techErr(400, 'Konfirmasi barang wajib berupa daftar (array) barang.');
    }
    if (opts.requireExplicit && !noGoods) {
      throw techErr(400, 'Konfirmasi barang wajib: isi daftar barang diterima, atau centang tidak ada barang (noGoods).');
    }
    return { items: [], noPhoto, noGoods };
  }
  if (raw.length > 50) throw techErr(400, 'Maksimal 50 barang per konfirmasi.');
  const items = raw.map((g, idx) => {
    if (!g || typeof g !== 'object' || Array.isArray(g)) {
      throw techErr(400, `Konfirmasi barang baris ${idx + 1} tidak valid.`);
    }
    const name = String(g.name || g.nama || g.itemName || '').trim().slice(0, 200);
    if (!name) throw techErr(400, `Nama barang baris ${idx + 1} wajib diisi.`);
    const qtyRaw = g.qty ?? g.quantity ?? g.jumlah;
    const qty = qtyRaw === undefined || qtyRaw === null || qtyRaw === '' ? NaN : Number(qtyRaw);
    const condRaw = String(g.condition || g.kondisi || '').trim().toLowerCase();
    if (!['baik', 'rusak', 'broken', 'damaged', 'good'].includes(condRaw)) {
      throw techErr(400, `Kondisi barang "${name}" wajib baik/rusak.`);
    }
    const condition = ['rusak', 'broken', 'damaged'].includes(condRaw) ? 'rusak' : 'baik';
    const received = techBool(g.received ?? g.diterima ?? g.checked ?? false);
    return { name, qty, condition, received };
  });
  for (const g of items) {
    if (!Number.isInteger(g.qty) || g.qty < 1 || g.qty > 100000) {
      throw techErr(400, `Jumlah barang "${g.name}" tidak valid.`);
    }
    if (!g.received) throw techErr(400, `Barang "${g.name}" belum dicentang diterima.`);
  }
  if (opts.requireExplicit) {
    if (items.length > 0 && noGoods) {
      throw techErr(400, 'Konfirmasi barang bertentangan: ada daftar barang tetapi noGoods dicentang.');
    }
    if (!items.length && !noGoods) {
      throw techErr(400, 'Konfirmasi barang wajib: isi daftar barang diterima, atau centang tidak ada barang (noGoods).');
    }
  }
  return { items, noPhoto: noPhoto || items.length > 0 ||
    (opts.requireExplicit && noGoods), noGoods };
}
function validateStockItemsQty(input = {}) {
  let items = input.items || input.materials || null;
  if (typeof items === 'string' && items.trim()) {
    try { items = JSON.parse(items); } catch (_) { throw techErr(400, 'items/materials bahan harus array JSON.'); }
  }
  if (!Array.isArray(items)) return;
  for (const it of items) {
    const q = it?.quantity ?? it?.qty ?? it?.jumlah;
    if (q === undefined || q === null || q === '' || !Number.isInteger(Number(q)) || Number(q) < 1 || Number(q) > 100000) {
      throw techErr(400, 'Jumlah bahan wajib bilangan bulat positif.');
    }
  }
}
function completeTicketCore(actor, ticketId, input, files) {
  const row = getTechTicketRow(ticketId);
  assertOwnTicket(actor, row);
  assertTicketNotCancelled(row);
  if (['resolved','closed','done','completed','selesai','ditutup'].includes(String(row.status || '').trim().toLowerCase())) {
    // Audit 13 #20 anti WA dobel: tiket yang sudah selesai TIDAK
    // mengantre WA laporan lagi dari jalur ini. WA hanya dikirim
    // pemenang UPDATE guard status di bawah, tepat sekali.
    return {
      ticket: techTicketApi(row), alreadyCompleted: true, notification: null,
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
  // Checklist sesuai jenis: Tugas Umum 5, Keluhan 8+ekstra.
  const sopResult = sopChecklist.validateChecklistForTicket(
    sopInput, row, techChecklistExtraLabels());
  if (!sopResult.ok) throw techErr(400, sopChecklist.sopChecklistError(sopResult.missing));
  const checklist = sopResult.checklist;
  const toolsLeft = String(input.toolsLeft ?? input.tools_left ?? '').trim();
  if (!toolsLeft) throw techErr(400, 'Alat tertinggal wajib dinyatakan (isi "tidak ada" bila tidak ada).');
  // Penerimaan pekerjaan (Imam 2026-12-23): tanda tangan TIDAK lagi wajib
  // (kanvas tanda tangan di APK menyebabkan force close, sudah dihapus).
  // Bukti penerimaan = nama penerima + centang "Pekerjaan diterima" +
  // foto sesudah (wajib di bawah). Tanda tangan lama tetap diterima bila
  // antrean aplikasi lama masih mengirimnya, tetapi tidak diwajibkan.
  // Tugas tanpa pelanggan (customer_id NULL, mis. Tugas
  // Umum): tidak ada penerima, jadi nama penerima, centang
  // diterima, dan konfirmasi barang tidak dipaksa.
  const hasCustomer = Boolean(row.customer_id);
  const receiverName = String(input.receiverName || input.recipientName ||
    input.signatureName || input.signerName || '').trim();
  if (hasCustomer && !receiverName) throw techErr(400, 'Nama penerima pekerjaan wajib diisi.');
  const workAccepted = techBool(input.workAccepted ?? input.work_accepted ??
    input.accepted ?? input.pekerjaanDiterima);
  const sigBuffer = files?.signature?.buffer || decodeBase64Image(input.signature || input.signatureBase64, 'Tanda tangan');
  if (sigBuffer && !detectImage(sigBuffer)) throw techErr(400, 'Tanda tangan bukan gambar yang valid.');
  if (hasCustomer && !workAccepted && !sigBuffer) {
    throw techErr(400, 'Centang "Pekerjaan diterima" wajib diisi sebelum tiket selesai.');
  }
  const stockReqComplete = gudangPolicy.taskStockRequirement(row.category, row);
  const goods = parseGoodsConfirmation(input,
    { requireExplicit: hasCustomer && stockReqComplete.askStock });
  validateStockItemsQty(input);
  // Teknisi tanpa take foto tugas: tugas umum tanpa
  // pelanggan tidak pernah dipaksa foto/RX/speedtest.
  const noPhoto = goods.noPhoto || !hasCustomer;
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
  const stockUsage = techStockReports.normalizeUsageStatus(input, stockItems) ||
    (!stockReqComplete.askStock && !stockItems.length ? 'none' : null);
  if (!stockUsage) {
    throw techErr(400, stockReqComplete.message);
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
      // Audit37 #3: optical/speedtest bukti penyelesaian
      // ditulis SEBELUM status resolved (satu transaksi;
      // kalah balapan status = semua rollback), karena
      // sesudah resolved bukti beku untuk semua jalur.
      let optical = null;
      if (input.rxDbm !== undefined || input.txDbm !== undefined || input.attenuationDb !== undefined) optical = saveOpticalCore(actor, row.id, input);
      let speed = null;
      if (input.downMbps !== undefined || input.upMbps !== undefined) speed = saveSpeedtestResultCore(actor, row.id, input);
      // Guard status audit 13 #20: hanya pemenang transisi ke
      // resolved yang lanjut event + WA. Kalah balapan = batal
      // transaksi, tidak ada event/WA dobel.
      const upd = db.prepare(`
        UPDATE tickets SET status = 'resolved', technician_notes = ?, completion_notes = ?, checklist_json = ?,
          customer_signature_path = ?, signature_name = ?, signed_at = ?, completed_at = ?,
          receiver_name = ?, work_accepted = ?, work_accepted_at = ?,
          tools_left = ?, warranty_days = ?, warranty_until = ?, updated_at = (NOW_LOCAL())
        WHERE id = ? AND LOWER(TRIM(COALESCE(status,''))) NOT IN ('resolved','closed','done','completed','selesai','ditutup','cancelled')
      `).run(notes.slice(0, 5000), notes.slice(0, 5000), JSON.stringify(checklist),
        sig ? sig.filePath : (row.customer_signature_path || ''),
        sig ? receiverName.slice(0, 200) : (row.signature_name || ''),
        sig ? now : (row.signed_at || null), now,
        receiverName.slice(0, 200), workAccepted || sig ? 1 : 0, now,
        toolsLeft.slice(0, 1000), warrantyDays, warrantyUntil, row.id);
      if (!upd.changes) {
        const e = techErr(409, 'Tiket sudah diselesaikan proses lain.');
        e.code = 'ALREADY_COMPLETED'; throw e;
      }
      db.prepare(`
        INSERT INTO tech_ticket_events (ticket_id, technician_id, event_type, note, lat, lng, client_event_id, metadata_json)
        VALUES (?, ?, 'completed', ?, ?, ?, ?, ?)
      `).run(row.id, actor.techId, notes.slice(0, 500), techNum(afterMeta.lat), techNum(afterMeta.lng),
        input.clientEventId ? String(input.clientEventId) : null,
        JSON.stringify({ goodsConfirmation: goods.items, receiverName, noPhoto, noGoods: goods.noGoods }));
      const materials = stockResult.materials || [];
      const stockReport = stockResult.report;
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
    // Teknisi tidak bisa chat pada tiket batal; admin tetap
    // bisa memberi kabar pembatalan lewat chat.
    if (!actor.isAdmin) assertTicketNotCancelled(row);
  }
  const senderRole = actor.isAdmin ? 'admin' : 'tech';
  const senderId = actor.isAdmin ? 0 : actor.techId;
  const senderName = actor.isAdmin ? (reqAdminName(actor) || 'Admin') : (actor.tech?.name || 'Teknisi');
  const clientMessageId = input.clientMessageId ? String(input.clientMessageId) : null;
  if (clientMessageId) {
    const dup = db.prepare('SELECT * FROM tech_chat_messages WHERE sender_role = ? AND sender_id = ? AND client_message_id = ?')
      .get(senderRole, senderId, clientMessageId);
    if (dup) {
      // Audit 32 #8 sapu kelas sama: ID sama isi beda = 409.
      try {
        techAudit32.assertSameClientPayload(
          { technicianId: Number(dup.technician_id),
            ticketId: Number(dup.ticket_id) || null, message: dup.message },
          { technicianId, ticketId: ticketId || null, message },
          'clientMessageId');
      } catch (e) { throw techErr(e.statusCode || 409, e.message); }
      return { ...dup, clientMessageId: dup.client_message_id || null, duplicate: true };
    }
  }
  const info = db.prepare(`
    INSERT INTO tech_chat_messages (technician_id, ticket_id, sender_role, sender_id, sender_name, message, is_read_by_tech, is_read_by_admin, client_message_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(technicianId, ticketId || null, senderRole, senderId, senderName, message,
    senderRole === 'tech' ? 1 : 0, senderRole === 'admin' ? 1 : 0, clientMessageId);
  const savedChat = db.prepare('SELECT * FROM tech_chat_messages WHERE id = ?').get(info.lastInsertRowid);
  return { ...savedChat, clientMessageId: savedChat?.client_message_id || null, duplicate: false };
}
function reqAdminName(actor) { return actor.adminName || ''; }
function saveDailyReportCore(actor, input) {
  if (actor.isAdmin && !actor.techId) throw techErr(400, 'technicianId wajib diisi.');
  const today = techTodayLocal();
  const date = validDateTextWib(input.date || input.reportDate || today);
  if (!date) throw techErr(400, 'Tanggal laporan tidak valid.');
  if (date > today) throw techErr(400, 'Tanggal laporan tidak boleh di masa depan.');
  const summary = String(input.summary || '').trim().slice(0, 5000);
  if (!summary) throw techErr(400, 'Ringkasan laporan harian wajib diisi.');
  const obstacles = String(input.obstacles || '').trim().slice(0, 3000);
  const planTomorrow = String(input.planTomorrow || input.plan_tomorrow || '').trim().slice(0, 3000);
  const clientReportId = input.clientReportId ? String(input.clientReportId) : null;
  // Audit 17 #8: laporan baru hanya hari berjalan. Tanggal lampau
  // hanya REVISI eksplisit atas laporan yang sudah ada (bukan
  // backdate membuat laporan lama), dan edit isi yang sudah ada
  // juga wajib penanda revisi eksplisit. Isi sama persis = retry
  // idempotent, tanpa notifikasi ulang.
  const explicitRevision = input.revision === true || input.revision === 1 ||
    ['true', '1', 'yes'].includes(String(input.revision || '').trim().toLowerCase()) ||
    input.isRevision === true;
  const existing = db.prepare(
    'SELECT * FROM tech_daily_reports WHERE technician_id = ? AND report_date = ?'
  ).get(actor.techId, date) || null;
  if (date < today && !existing) {
    throw techErr(400, 'Laporan harian hanya bisa dibuat untuk hari ini. Tanggal lampau yang belum ada laporannya tidak bisa dibuat belakangan.');
  }
  if (date < today && !explicitRevision) {
    throw techErr(409, 'Laporan tanggal lampau hanya bisa diubah sebagai revisi eksplisit.');
  }
  const unchanged = Boolean(existing) &&
    String(existing.summary || '') === summary &&
    String(existing.obstacles || '') === obstacles &&
    String(existing.plan_tomorrow || '') === planTomorrow;
  if (existing && !unchanged && !explicitRevision) {
    const e = techErr(409, 'Laporan harian tanggal ini sudah terkirim. Kirim ulang sebagai revisi eksplisit bila memang ingin mengubah isinya; revisi tidak mengirim WA/Telegram ulang.');
    e.code = 'DAILY_REPORT_REVISION_REQUIRED'; throw e;
  }
  if (clientReportId && !explicitRevision) {
    // Audit 32 #8 sapu kelas sama: clientReportId laporan
    // harian sama isi/tanggal beda = 409, bukan laporan baru
    // diam-diam memakai ID lama.
    const byClientId = db.prepare(
      'SELECT * FROM tech_daily_reports WHERE technician_id = ? AND client_report_id = ?')
      .get(actor.techId, clientReportId);
    if (byClientId && (String(byClientId.report_date) !== String(date) ||
        String(byClientId.summary || '') !== summary ||
        String(byClientId.obstacles || '') !== obstacles ||
        String(byClientId.plan_tomorrow || '') !== planTomorrow)) {
      throw techErr(409, 'clientReportId laporan harian sudah dipakai untuk laporan dengan isi berbeda. Muat ulang data lalu kirim dengan ID baru bila ini laporan lain.');
    }
  }
  if (unchanged) return { ...existing, unchanged: true, revision: false };
  const isRevision = Boolean(existing);
  db.prepare(`
    INSERT INTO tech_daily_reports (technician_id, report_date, summary, obstacles, plan_tomorrow, client_report_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(technician_id, report_date) DO UPDATE SET
      summary = excluded.summary, obstacles = excluded.obstacles, plan_tomorrow = excluded.plan_tomorrow,
      client_report_id = COALESCE(excluded.client_report_id, tech_daily_reports.client_report_id),
      updated_at = (NOW_LOCAL())
  `).run(actor.techId, date, summary, obstacles, planTomorrow, clientReportId);
  const savedReport = db.prepare('SELECT * FROM tech_daily_reports WHERE technician_id = ? AND report_date = ?').get(actor.techId, date);
  try {
    // Laporan pertama: WA + Telegram + aplikasi. Revisi: riwayat
    // aplikasi saja, TIDAK WA/Telegram ulang (audit 17 #8).
    techWaNotify.notifyDailyReport({
      techId: actor.techId, techName: actor.tech?.name, report: savedReport,
      stats: dailyReportStats(actor.techId, date), revision: isRevision
    });
  } catch (e) { logger.warn('[TechWA] laporan harian: ' + e.message); }
  return { ...savedReport, unchanged: false, revision: isRevision };
}
function dailyReportStats(techId, date) {
  const completed = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE technician_id = ? AND LOWER(TRIM(COALESCE(status,''))) IN ('resolved','closed','done','completed','selesai','ditutup') AND date(COALESCE(NULLIF(TRIM(completed_at),''), NULLIF(TRIM(updated_at),''))) = ?`).get(techId, date).c;
  const inProgress = db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE technician_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'in_progress'`).get(techId).c;
  const events = db.prepare(`SELECT COUNT(*) AS c FROM tech_ticket_events WHERE technician_id = ? AND date(created_at) = ?`).get(techId, date).c;
  // Audit39 #4: sesi tengah malam + ganda diagregat sama
  // briefing/report admin (satu orang, durasi jumlah).
  const attendanceRows = db.prepare(`SELECT id, employee_id, employee_name, check_in_time, check_out_time, status, work_duration_minutes FROM attendance WHERE LOWER(TRIM(COALESCE(employee_type,''))) = 'technician' AND employee_id = ? AND (date(check_in_time) = ? OR (date(check_in_time) = date(?, '-1 day') AND (NULLIF(TRIM(check_out_time),'') IS NULL OR date(check_out_time) >= ?))) ORDER BY check_in_time ASC, id ASC`).all(techId, date, date, date);
  const attendanceAgg = require('../services/attendanceService')
    .aggregateAttendanceRows(attendanceRows).get(Number(techId)) || null;
  const attendance = attendanceAgg ? {
    check_in_time: attendanceAgg.checkIn,
    check_out_time: attendanceAgg.checkOut || null,
    status: attendanceAgg.status,
    work_duration_minutes: attendanceAgg.durationMinutes,
    sessions: attendanceAgg.sessions
  } : null;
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
      WHERE date(t.scheduled_at) = ? AND (t.technician_id = ? OR (REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') = 'open' AND (t.technician_id IS NULL OR t.technician_id = 0) AND (t.customer_id IS NULL OR t.customer_id = 0 OR (${filter.where}))))
      ORDER BY t.scheduled_at ASC LIMIT 100`).all(tomorrowRow.d, actor.techId, ...filter.params).map(techTicketApi);
    const jadwalBesokTotal = db.prepare(`SELECT COUNT(*) AS c FROM tickets t
      WHERE date(t.scheduled_at) = ? AND (t.technician_id = ? OR (REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') = 'open' AND (t.technician_id IS NULL OR t.technician_id = 0) AND (t.customer_id IS NULL OR t.customer_id = 0 OR (${filter.where}))))`).get(tomorrowRow.d, actor.techId, ...filter.params).c;
    const unreadChat = db.prepare("SELECT COUNT(*) AS c FROM tech_chat_messages WHERE technician_id = ? AND sender_role = 'admin' AND is_read_by_tech = 0").get(actor.techId).c;
    let unreadCustomerChat = 0;
    try { unreadCustomerChat = ticketChat.unreadTotalForTech(actor.techId); } catch (_) {}
    const rating = db.prepare('SELECT COUNT(*) AS c, AVG(stars) AS avg FROM tech_ticket_ratings WHERE technician_id = ?').get(actor.techId);
    res.json({
      success: true,
      data: {
        tech: actor.tech, date: today, serverTime: techNowLocal(),
        counts: data.counts, definitions: data.definitions,
        baru: data.baru, ditugaskan: data.ditugaskan, pending: data.pending,
        proses: data.proses, selesai: data.selesai,
        terlambat: data.terlambat, jadwalHariIni: data.jadwalHariIni, jadwalBesok, jadwalBesokTotal,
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
      return res.json({ success: true, data: { counts: data.counts, baru: data.baru, ditugaskan: data.ditugaskan, pending: data.pending,
        proses: data.proses, selesai: data.selesai, terlambat: data.terlambat, jadwalHariIni: data.jadwalHariIni } });
    }
    const map = { baru: 'baru', new: 'baru', ditugaskan: 'ditugaskan', assigned: 'ditugaskan', pending: 'pending', menunggu: 'pending', proses: 'proses', in_progress: 'proses', selesai: 'selesai', resolved: 'selesai', terlambat: 'terlambat', overdue: 'terlambat', jadwal: 'jadwalHariIni', schedule: 'jadwalHariIni' };
    if (!map[bucket]) return res.status(400).json({ success: false, message: 'bucket harus baru, ditugaskan, pending, proses, selesai, terlambat, jadwal, atau semua.' });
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
        AND (t.technician_id = ? OR (REPLACE(REPLACE(LOWER(TRIM(COALESCE(t.status,''))),'-','_'),' ','_') = 'open' AND (t.technician_id IS NULL OR t.technician_id = 0) AND (t.customer_id IS NULL OR t.customer_id = 0 OR (${filter.where}))))
      ORDER BY t.scheduled_at ASC LIMIT 200`).all(from, to, actor.techId, ...filter.params).map(techTicketApi);
    res.json({ success: true, data: rows, from, to });
  } catch (e) { handleTechError(res, e); }
});

// ── Cari & detail pelanggan ──
// Audit 22 #2: ALLOWLIST operasional teknisi, bukan denylist.
// Dulu balance/package_price/email/notes (dan field baru apa pun
// dari c.*) ikut terkirim ke detail/network/tiket teknisi.
// Nominal, identitas pribadi (NIK/email/tanggal lahir/catatan
// admin), dan password tidak pernah masuk; field asing masa
// depan gagal tertutup sampai sengaja ditambahkan di sini.
const TECH_CUSTOMER_FIELDS = [
  'id', 'name', 'phone', 'address', 'area', 'status',
  'package_id', 'package_name',
  'genieacs_tag', 'pppoe_username', 'pppoe_remote_address',
  'isolir_profile', 'auto_isolate', 'isolate_day',
  'install_date', 'expired_at', 'created_at',
  'connection_type', 'static_ip',
  'hotspot_username', 'hotspot_profile', 'wifi_ssid',
  'router_id', 'router_name', 'olt_id', 'olt_name',
  'odp_id', 'odp_name', 'pon_port',
  'lat', 'lng', 'latitude', 'longitude', 'cable_path',
  'is_radius', 'collector_id'
];
function techCustomerApi(c) {
  if (!c) return null;
  const safe = {};
  for (const f of TECH_CUSTOMER_FIELDS) {
    if (c[f] !== undefined) safe[f] = c[f];
  }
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
      // Audit 32 #5: router pelanggan dikunci bila ada; tanpa
      // router_id hanya MikroTik PPPoE aktif yang diperiksa,
      // router voucher tidak ikut (sesi AP bisa bernama sama).
      const routers = customer.router_id
        ? db.prepare(`SELECT id, name FROM routers WHERE id = ? AND ${moneyStatus42.moneyBooleanSql('is_active')}`).all(customer.router_id)
        : techPppoeRouters().map((r) => ({ id: r.id, name: r.name }));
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
          // Umur inform ACS + label data lama bila basi,
          // walau sesi PPPoE aktif (RX/SSID bisa data lama).
          const inform = techMonitoring.acsInformAge(
            device.lastInform, Date.now(), pppoe.active === true);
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
            lastInform: inform.lastInform,
            acsInformAgeSeconds: inform.ageSeconds,
            acsInformAgeLabel: inform.ageLabel,
            acsInformStale: inform.stale,
            acsDataLabel: inform.label,
            connectedUsers: Array.isArray(device.connectedUsers) ? device.connectedUsers : []
          };
        }
      } catch (err) {
        modem = { available: false, rxPowerDbm: null, reason: 'ACS tidak bisa dihubungi: ' + err.message };
      }
    }
    const odp = customer.odp_id ? odpPortInfo(customer.odp_id, techAreaFilter(actor)) : null;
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
    const apiRow = techTicketApi(row);
    const saved = apiRow.checklist;
    // Template sesuai jenis: Tugas Umum 5, Keluhan 8+ekstra.
    const template = sopChecklist.checklistTemplateForTicket(
      row, techChecklistExtraLabels());
    res.json({
      success: true,
      data: {
        checklist: saved,
        template,
        kind: apiRow.kind,
        kindLabel: apiRow.kind_label,
        checklistType: apiRow.checklist_type,
        category: apiRow.category,
        categoryLabel: apiRow.category_label,
        scheduledAt: apiRow.scheduledAt,
        note: apiRow.kind === 'keluhan'
          ? 'Checklist pelanggan 8 item wajib dicentang semua sebelum keluhan bisa diselesaikan.'
          : 'Checklist Tugas Umum 5 item wajib dicentang semua sebelum tugas bisa diselesaikan.'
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
    isAdmin: actor.isAdmin === true,
    clientOpId: body.clientOpId || body.client_op_id || ''
  });
  // Hasil idempoten (sync ulang sesudah crash) tidak notify ulang.
  if (!transfer.duplicate) notifyStockTransfer(transfer, transfer.status);
  return transfer;
}
router.get('/app/tech/stock-transfers', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    const transfers = techStockTransfers.listTransfers({
      technicianId: actor.techId, status: req.query.status || '', limit: req.query.limit || 100
    });
    const technicians = db.prepare(
      `SELECT id, name, area FROM technicians WHERE ${moneyStatus42.moneyBooleanSql('is_active', { nullAs: true })} AND id != ? ORDER BY name ASC`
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
    if (onlyAvailable) where += " AND COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND (REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available' OR (REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician' AND s.holder_technician_id = " + Number(actor.techId || 0) + "))),0) > 0";
    const items = db.prepare(`
      SELECT i.*, c.name AS category_name,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'available'),0) AS stock_available,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'assigned'),0) AS stock_assigned,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician'),0) AS stock_with_technician,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'with_technician' AND s.holder_technician_id = ${Number(actor.techId || 0)}),0) AS stock_mine,
        COALESCE((SELECT SUM(quantity) FROM inventory_stock s WHERE s.item_id = i.id AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(s.status,''))),'-','_'),' ','_') = 'broken'),0) AS stock_broken
      FROM inventory_items i LEFT JOIN inventory_categories c ON c.id = i.category_id
      WHERE ${where} ORDER BY i.name ASC LIMIT 500
    `).all(...params).map(item => ({
      ...item,
      low_stock: Number(item.stock_available) <= Number(item.min_stock || 0),
      available_units: db.prepare(`SELECT id, serial_number, quantity, condition, location FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'available' ORDER BY created_at ASC, id ASC LIMIT 100`).all(item.id),
      my_units: actor.techId
        ? db.prepare(`SELECT id, serial_number, quantity, condition, location FROM inventory_stock WHERE item_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') = 'with_technician' AND holder_technician_id = ? ORDER BY created_at ASC, id ASC LIMIT 100`).all(item.id, actor.techId)
        : []
    })).map(item => {
      const { purchase_price, price, ...safe } = item;
      return { ...safe,
        stock_display: gudangPolicy.isMeteredItem(item)
          ? gudangPolicy.metersDisplay(
              Number(item.stock_available || 0) + Number(item.stock_mine || 0),
              item.roll_meters).label
          : null };
    });
    gudangV194.ensureGudangV194Schema(db);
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
function odpPortInfo(odpId, areaFilter) {
  const odp = db.prepare('SELECT o.*, olt.name AS olt_name FROM odps o LEFT JOIN olts olt ON olt.id = o.olt_id WHERE o.id = ?').get(odpId);
  if (!odp) return null;
  const capacity = Number(odp.port_capacity || 16) || 16;
  const assignedAll = db.prepare('SELECT id, name, pon_port, area FROM customers WHERE odp_id = ? ORDER BY name ASC').all(odp.id);
  // Audit 25 #1: assigned_customers teknisi terbatas hanya
  // pelanggan wilayah tugasnya (ODP campuran tidak membocorkan
  // nama pelanggan wilayah lain). Hitungan port kosong tetap
  // dari semua pelanggan agar kapasitas jujur, tanpa identitas.
  const assignedVisible = (areaFilter && areaFilter.isRestricted)
    ? assignedAll.filter(c => (areaFilter.areas || [])
        .includes(techSvc.normalizeAreaName(c.area)))
    : assignedAll;
  const assigned = assignedVisible.map(c => ({
    id: c.id, name: c.name, pon_port: c.pon_port }));
  const usedPorts = [...new Set(assignedAll.map(c => String(c.pon_port || '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'id-ID', { numeric: true }));
  const usedNumeric = new Set(usedPorts.map(p => techInt(p)).filter(n => n !== null && n >= 1 && n <= capacity));
  const freePorts = [];
  for (let i = 1; i <= capacity; i++) if (!usedNumeric.has(i)) freePorts.push(i);
  const occupiedEstimate = Math.max(assignedAll.length, usedPorts.length);
  return {
    ...odp,
    port_capacity: capacity,
    assigned_customer_count: assigned.length,
    assigned_customers: assigned,
    used_ports: usedPorts,
    free_ports: freePorts,
    free_port_count: Math.max(0, capacity - occupiedEstimate),
    port_note: assignedAll.length !== usedPorts.length
      ? 'Jumlah pelanggan terhubung dan nomor port tercatat tidak sama; port kosong dihitung dari yang lebih besar agar tidak overclaim.'
      : null
  };
}
router.get('/app/tech/odps/nearest', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req);
    const { lat, lng } = techLatLng(req.query.lat, req.query.lng, true);
    const limit = Math.min(50, Math.max(1, techInt(req.query.limit) || 10));
    const onlyFree = techBool(req.query.onlyFree);
    // Audit 25 #1: ODP terdekat teknisi terbatas hanya ODP
    // langsung wilayah tugas; total meta ikut tersaring.
    const odps = techDirectOdps(actor,
      db.prepare('SELECT id, lat, lng FROM odps').all());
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
      const info = odpPortInfo(entry.id, techAreaFilter(actor));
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
    const actor = resolveTechActor(req);
    const odpId = techInt(req.params.id);
    // Audit 25 #1: ODP wilayah lain/kosong = tidak ditemukan
    // bagi teknisi terbatas.
    if (!techOdpDirectAllowed(actor, odpId,
        db.prepare('SELECT id FROM odps').all())) {
      return res.status(404).json({ success: false, message: 'ODP tidak ditemukan.' });
    }
    const info = odpPortInfo(odpId, techAreaFilter(actor));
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
    let where = "t.technician_id = ? AND LOWER(TRIM(COALESCE(t.status,''))) IN ('resolved','closed','done','completed','selesai','ditutup')";
    if (req.query.from) { where += " AND date(COALESCE(NULLIF(TRIM(t.completed_at),''), NULLIF(TRIM(t.updated_at),''))) >= ?"; params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) { where += " AND date(COALESCE(NULLIF(TRIM(t.completed_at),''), NULLIF(TRIM(t.updated_at),''))) <= ?"; params.push(String(req.query.to).slice(0, 10)); }
    const rows = db.prepare(`${TECH_TICKET_SELECT} WHERE ${where} ORDER BY COALESCE(NULLIF(TRIM(t.completed_at),''), NULLIF(TRIM(t.updated_at),'')) DESC LIMIT ?`)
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
    if (actor.role === 'tech') {
      assertTicketNotCancelled(getTechTicketRow(req.params.id));
    }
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
// v188: laporan boleh dibuat saat absen masuk hari ini ATAU
// menutup sesi kemarin belum pulang (zombie) — tanpa ini
// absen pulang menuntut laporan tetapi laporan ditolak
// gerbang absen = jebakan berputar (Imam 31 Des 00.46).
// Belum absen sama sekali / sudah pulang tetap ditolak.
function assertTechCanDailyReport(req, actor) {
  if (actor.isAdmin) return;
  const session = techAttendanceSession(actor.techId);
  if (session.checkedIn || session.zombieSession) return;
  const e = techErr(403, session.status === 'checked_out'
    ? 'Anda sudah absen pulang hari ini. Laporan kegiatan terkunci; absen masuk lagi bila masih bertugas.'
    : 'Absen masuk wajib dulu (foto kamera + GPS) sebelum membuat laporan kegiatan.');
  e.code = 'ATTENDANCE_REQUIRED'; throw e;
}
router.get('/app/tech/daily-report', requireTechApiAuth, (req, res) => {
  try {
    const actor = resolveTechActor(req, { requireTechId: true });
    assertTechCanDailyReport(req, actor);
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
    assertTechCanDailyReport(req, actor);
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
    const area = String(body.area || '').trim().slice(0, 200);
    const odpId = techInt(body.odpId ?? body.odp_id);
    const cause = String(body.cause || '').trim().slice(0, 200);
    const latitude = techNum(body.latitude ?? body.lat);
    const longitude = techNum(body.longitude ?? body.lng);
    const accuracy = techNum(body.accuracy); // Audit44 #12 GPS ketat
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
    // Audit44 #12: onlyActive 'false' string benar-benar
    // mati; prioritas alias darurat/tinggi dinormalkan.
    const onlyActive = body.onlyActive === undefined
      ? true : techBool(body.onlyActive);
    const prio44 = String(body.priority || 'urgent').trim().toLowerCase();
    const priority = ['high', 'tinggi'].includes(prio44) ? 'high' : 'urgent';
    const scheduledAt = parseTechDateTime(body.scheduledAt);
    const dueAtInput = parseTechDateTime(body.dueAt);
    let dueAt = dueAtInput;
    if (scheduledAt === undefined || dueAt === undefined) throw techErr(400, 'scheduledAt/dueAt tidak valid.');
    const slaHours = techNum(body.slaHours);
    if (!dueAt && slaHours && slaHours > 0) {
      const d = new Date(techNowLocal().replace(' ', 'T'));
      d.setMinutes(d.getMinutes() + Math.round(slaHours * 60));
      const pad = n => String(n).padStart(2, '0');
      dueAt = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
    const assignToMe = !actor.isAdmin &&
      techBool(body.assignToMe ?? body.assign_to_me); // Audit44 #12
    // Audit 32 #7: dedupe 15 menit ikut meng-hash ISI darurat
    // (keterangan, penyebab, prioritas, assign, jadwal, due),
    // bukan hanya judul+sasaran. Darurat kedua beda keterangan
    // dalam 15 menit tercatat + ternotifikasi, bukan hilang
    // sebagai duplicate sukses. GPS tidak ikut: titik bergeser
    // sedikit pada retry yang sama bukan darurat baru.
    const contentHash = techAudit32.payloadFingerprint({
      title: title.toLowerCase(), message, cause, priority,
      assignToMe, scheduledAt: scheduledAt || null,
      dueAt: dueAtInput || null, slaHours: slaHours || null
    }).slice(0, 24);
    if (clientRequestId && actor.techId) {
      const dup = db.prepare('SELECT * FROM tech_emergency_groups WHERE technician_id = ? AND client_request_id = ?').get(actor.techId, clientRequestId);
      if (dup) {
        // Audit 32 #8: clientRequestId sama isi beda = 409.
        const sameContent = String(dup.target_signature || '')
          .includes(`content:${contentHash}`) ||
          (String(dup.title || '').trim().toLowerCase() === title.toLowerCase() &&
           String(dup.message || '') === message &&
           String(dup.cause || '') === cause &&
           require('../services/techService').normalizeAreaName(dup.area) === require('../services/techService').normalizeAreaName(area) &&
           Number(dup.odp_id || 0) === Number(odpId || 0));
        if (!sameContent) {
          throw techErr(409, 'clientRequestId darurat sudah dipakai untuk laporan dengan isi berbeda. Muat ulang data lalu kirim dengan ID baru bila ini darurat lain.');
        }
        const tickets = db.prepare(`${TECH_TICKET_SELECT} WHERE t.emergency_group_id = ? ORDER BY t.id ASC`).all(dup.id).map(techTicketApi);
        return { status: 200, duplicate: true, data: { group: dup, groupId: dup.id, tickets, created: tickets.length, skipped: [], clientRequestId } };
      }
    }
    // Dedupe berdasarkan sasaran sebenarnya + isi, bukan hanya label.
    const targetSignature = [
      customerIds.length ? `customers:${customerIds.join(',')}` : 'customers:',
      `area:${require('../services/techService').normalizeAreaName(area)}`, // Audit44 #4
      `odp:${odpId || 0}`,
      `active:${onlyActive ? 1 : 0}`,
      `content:${contentHash}`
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
    if (area) { where += ` AND TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(c.area,''))),char(9),' '),'-',' '),'_',' '),'/',' '),'.',' '),'\\',' '),'–',' '),'—',' '),'  ',' '),'  ',' '),'  ',' '),'  ',' ')) = ?`; params.push(require('../services/techService').normalizeAreaName(area)); } // Audit44 #4/#12
    if (odpId) { where += ' AND c.odp_id = ?'; params.push(odpId); }
    if (onlyActive) where += " AND LOWER(TRIM(COALESCE(c.status,''))) = 'active'";
    const customers = db.prepare(
      `SELECT c.id, c.name, c.area, c.status FROM customers c WHERE ${where} ORDER BY c.name ASC LIMIT 501`
    ).all(...params);
    if (!customers.length) throw techErr(404, 'Tidak ada pelanggan aktif yang cocok dengan sasaran darurat.');
    if (customers.length > 500) throw techErr(400, 'Sasaran darurat maksimal 500 pelanggan per kiriman.');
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
        const existing = db.prepare(`SELECT id FROM tickets WHERE customer_id = ? AND is_emergency = 1 AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('open','in_progress','pending') LIMIT 1`).get(cust.id);
        if (existing) { skipped.push({ customerId: cust.id, customerName: cust.name, reason: `Sudah punya tiket darurat aktif #${existing.id}.` }); continue; }
        const info = db.prepare(`
          INSERT INTO tickets (customer_id, subject, message, status, technician_id, priority, category, scheduled_at, due_at,
            source, is_emergency, emergency_group_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'darurat', ?, ?, 'emergency', 1, ?, (NOW_LOCAL()), (NOW_LOCAL()))
        `).run(cust.id, title, ticketMessage, assignToMe ? 'in_progress' : 'open', assignToMe ? actor.techId : null,
          priority, scheduledAt, dueAt, groupId);
        createdIds.push(Number(info.lastInsertRowid));
      }
      // Audit 32 #7: grup SELALU tercatat walau semua sasaran
      // sudah punya tiket darurat aktif (ticket_count 0 +
      // skipped di respons). Keterangan darurat baru tidak
      // hilang; retry isi sama sesudahnya kena dedupe di atas.
      db.prepare(`INSERT INTO tech_emergency_groups
        (id, technician_id, title, message, area, odp_id, customer_count, ticket_count,
         cause, latitude, longitude, accuracy, client_created_at, client_request_id, target_signature)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(groupId, actor.techId || null, title, message, area, odpId || null,
          customers.length, createdIds.length, cause, latitude, longitude, accuracy,
          clientCreatedAt, clientRequestId, targetSignature);
    });
    run();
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
        tickets, skipped, recorded: true,
        targetCustomers: customers.length, targetSignature, clientRequestId } };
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
    const actor = resolveTechActor(req);
    const raw = await techMonitoring.getSnapshot({ force: req.query.force === '1' });
    // Sama seperti dashboard admin: monitoring langsung gagal/0
    // mencurigakan -> angka NOC cache segar berlabel sumber+umur,
    // bukan 0 online/semua offline palsu di APK teknisi/TV NOC.
    let nocSnapshot = null;
    try { nocSnapshot = require('../services/nocService').getCachedNocSnapshot(); } catch (_) {}
    const merged = techMonitoring.mergeNocCacheFallback(raw, nocSnapshot);
    // Pemantauan disaring wilayah teknisi seperti peta bila
    // teknisi punya wilayah; tanpa wilayah/admin tetap semua.
    // Penyaringan SESUDAH fallback agar angka global NOC tidak
    // bocor ke teknisi berwilayah.
    const filter = techAreaFilter(actor);
    const data = filter.isRestricted
      ? techMonitoring.filterSnapshotForAreas(merged, filter.areas)
      : { ...merged, areaScope: { restricted: false, areas: [] } };
    // Kode/username voucher & secret AP tidak dikirim ke teknisi:
    // monitoring teknisi hanya jumlah/sesi/AP (lokasi+status).
    const safeData = techMapPrivacy.scrubTechMonitoring(data);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: { ...safeData, latestEventId: techMonitoring.latestEventId() } });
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
function scrubMonitoringEvents(events) {
  // Event kritis baca-saja untuk teknisi: nominal keuangan tidak
  // pernah ikut, apa pun isi sumber event-nya.
  const drop = /amount|price|revenue|omzet|balance|saldo|fee|cost/i;
  const dropKey = (k) => drop.test(k) || techMapPrivacy.isMacKey(k);
  const scrub = (v) => {
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) if (!dropKey(k)) out[k] = scrub(val);
      return out;
    }
    return v;
  };
  return scrub(Array.isArray(events) ? events : []);
}
router.get('/app/tech/monitoring/events', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const afterId = techInt(req.query.afterId) || 0;
    const events = scrubMonitoringEvents(techMonitoring.listEvents(afterId, techInt(req.query.limit) || 100));
    res.json({ success: true, data: events, latestEventId: techMonitoring.latestEventId() });
  } catch (e) { handleTechError(res, e); }
});
router.get('/app/tech/monitoring/events/history', requireTechApiAuth, (req, res) => {
  try {
    resolveTechActor(req);
    const limit = Math.min(200, Math.max(1, techInt(req.query.limit) || 100));
    res.json({ success: true, data: scrubMonitoringEvents(techMonitoring.listEventHistory(limit, techInt(req.query.beforeId) || 0)), latestEventId: techMonitoring.latestEventId() });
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
      "SELECT id FROM tickets WHERE customer_id = ? AND REPLACE(REPLACE(LOWER(TRIM(COALESCE(status,''))),'-','_'),' ','_') IN ('open','in_progress','pending') ORDER BY id DESC LIMIT 1"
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
// Gerbang absen sync PER OPERASI (v187): operasi kerja wajib
// dibuat saat teknisi absen masuk. Antrean offline sah yang
// timestamp operasinya saat masih absen masuk tetap diterima
// walau sync sesudah absen pulang; operasi BARU yang dibuat
// sesudah absen pulang / sebelum absen masuk hari itu
// ditolak. Tanpa timestamp = operasi baru sekarang.
// Pengecualian sama gerbang langsung: absensi, darurat, chat.
const SYNC_ATTENDANCE_EXEMPT = new Set([
  // v188: chat tidak lagi bebas absen; antrean chat yang
  // dibuat saat absen masuk tetap diterima lewat cek interval.
  'attendance_checkin', 'attendance_checkout', 'emergency'
]);
function syncOpTimestamp(op) {
  const p = op.payload || {};
  const fields = ['createdAt', 'clientCreatedAt', 'queuedAt',
    'timestamp', 'occurredAt', 'recordedAt',
    'created_at', 'client_created_at', 'queued_at',
    'occurred_at', 'recorded_at'];
  for (const src of [op, p]) {
    for (const f of fields) {
      if (src[f] !== undefined && src[f] !== null && src[f] !== '') {
        const parsed = parseTechDateTime(src[f]);
        if (parsed === undefined) {
          throw techErr(400, `Timestamp operasi sync (${f}) tidak valid.`);
        }
        if (parsed) return parsed;
      }
    }
  }
  // Bukti foto/selfie membawa cap ambilnya sendiri.
  for (const f of ['photoCapturedAt', 'capturedAt',
      'photo_captured_at', 'captured_at']) {
    if (p[f]) {
      const parsed = parseTechDateTime(p[f]);
      if (parsed) return parsed;
    }
  }
  return null;
}
function assertSyncOpAttendance(actor, op, type) {
  if (SYNC_ATTENDANCE_EXEMPT.has(type)) return;
  if (type === 'daily_report') {
    // Laporan untuk absen pulang: sah saat sesi hari ini masih
    // terbuka atau sesi kemarin belum pulang (zombie), selain
    // antrean yang dibuat saat absen (cek interval di bawah).
    const session = techAttendanceSession(actor.techId);
    if (session.checkedIn || session.zombieSession) return;
  }
  const opTime = syncOpTimestamp(op) || techNowLocal();
  const now = techNowLocal();
  if (opTime > now) {
    const skewMs = wibTextToMs(opTime) - wibTextToMs(now);
    if (skewMs > 10 * 60 * 1000) {
      throw techErr(400,
        'Timestamp operasi sync berada di masa depan, periksa jam perangkat.');
    }
  }
  const covers = require('../services/attendanceService')
    .attendanceCoversOperation('technician', actor.techId, opTime);
  if (!covers) {
    const e = techErr(403,
      `Operasi dibuat ${opTime} saat Anda tidak tercatat absen masuk. ` +
      'Operasi baru hanya bisa dibuat sesudah absen masuk dan sebelum absen pulang; ' +
      'antrean offline yang dibuat saat absen masuk tetap diterima.');
    e.code = 'ATTENDANCE_REQUIRED';
    throw e;
  }
}
function runTechSyncOp(actor, op, fileMap) {
  const type = syncCanonicalType(op.type);
  const p = op.payload || {};
  assertSyncOpAttendance(actor, op, type);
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
      return decideStockTransferCore(actor, p.transferId ?? p.transfer_id,
        { ...p, clientOpId: p.clientOpId || op.clientOpId });
    case 'rating': return saveRatingCore(actor, ticketId, p);
    case 'optical': return saveOpticalCore(actor, ticketId, p);
    case 'speedtest_result': return saveSpeedtestResultCore(actor, ticketId, p);
    case 'tools_left': return saveToolsLeftCore(actor, ticketId, p);
    case 'chat_message': return postChatCore(actor, p);
    case 'ticket_customer_chat': case 'customer_chat': {
      assertTicketNotCancelled(getTechTicketRow(p.ticketId ?? ticketId));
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
function syncPayloadFingerprint(op, fileMap) {
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = stable(v[k]);
      return out;
    }
    return v;
  };
  const payload = stable(op?.payload || {});
  // Berkas ikut sidik: payload sama tetapi foto beda = conflict.
  const fileHashes = [];
  const walk = (v) => {
    if (typeof v === 'string' && fileMap && fileMap[v]) {
      fileHashes.push(v + ':' + crypto.createHash('sha256')
        .update(fileMap[v].buffer || Buffer.alloc(0)).digest('hex'));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(payload);
  return crypto.createHash('sha256').update(JSON.stringify({
    type: syncCanonicalType(op?.type), ticketId: op?.ticketId ?? null,
    payload, fileHashes: fileHashes.sort()
  })).digest('hex');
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
      const payloadFingerprint = syncPayloadFingerprint(op, fileMap);
      const existing = db.prepare('SELECT * FROM tech_sync_operations WHERE technician_id = ? AND client_op_id = ?').get(actor.techId, clientOpId);
      if (existing && existing.payload_fingerprint &&
          existing.payload_fingerprint !== payloadFingerprint) {
        results.push({ clientOpId, type: op.type, status: 'error', duplicate: false,
          statusCode: 409,
          error: 'clientOpId sama tetapi isi operasi berubah. Operasi tidak dijalankan ulang; periksa antrean.' });
        continue;
      }
      if (existing && syncCanonicalType(existing.op_type) !== canonicalType) {
        results.push({ clientOpId, type: op.type, status: 'error', duplicate: false,
          statusCode: 409,
          error: `clientOpId sudah dipakai untuk operasi ${existing.op_type}, tidak bisa dipakai ulang untuk ${op.type}.` });
        continue;
      }
      if (existing && existing.status === 'ok') {
        let stored = {};
        try { stored = JSON.parse(existing.result_json || '{}'); } catch (_) {}
        // Duplicate sync tidak mengantre WA lagi (audit 13 #20).
        results.push({ clientOpId, type: existing.op_type, status: 'ok', duplicate: true, result: stored });
        continue;
      }
      // Klaim clientOpId DALAM transaksi SEBELUM eksekusi (audit 13
      // #20): crash sesudah efek operasi tidak mengeksekusi ulang.
      // Lease 5 menit: processing segar = pending retryable (APK
      // menahan antrean), processing basi boleh diambil alih.
      const claimToken = new Date().toISOString() + ':' + crypto.randomBytes(8).toString('hex');
      const claimTicketId = techInt(op.ticketId ?? op.payload?.ticketId) || null;
      let claimed = false;
      db.transaction(() => {
        const ins = db.prepare(`
          INSERT INTO tech_sync_operations
            (technician_id, client_op_id, op_type, ticket_id, status, result_json, error, claimed_at, updated_at, payload_fingerprint)
          VALUES (?, ?, ?, ?, 'processing', '{}', '', ?, ?, ?)
          ON CONFLICT(technician_id, client_op_id) DO NOTHING
        `).run(actor.techId, clientOpId, canonicalType, claimTicketId, claimToken, claimToken, payloadFingerprint);
        if (ins.changes) { claimed = true; return; }
        const cur = db.prepare('SELECT * FROM tech_sync_operations WHERE technician_id = ? AND client_op_id = ?')
          .get(actor.techId, clientOpId);
        if (!cur || cur.status === 'ok') return;
        const claimedMs = Date.parse(String(cur.claimed_at || '').split(':').slice(0, 3).join(':'));
        const stale = cur.status !== 'processing' ||
          !Number.isFinite(claimedMs) || Date.now() - claimedMs > 5 * 60 * 1000;
        if (!stale) return;
        const upd = db.prepare(`
          UPDATE tech_sync_operations
             SET status = 'processing', op_type = ?, ticket_id = ?,
                 error = '', claimed_at = ?, updated_at = ?,
                 payload_fingerprint = ?
           WHERE technician_id = ? AND client_op_id = ?
             AND status = ? AND claimed_at IS ?
        `).run(canonicalType, claimTicketId, claimToken, claimToken, payloadFingerprint,
          actor.techId, clientOpId, cur.status, cur.claimed_at ?? null);
        claimed = Boolean(upd.changes);
      })();
      if (!claimed) {
        const cur = db.prepare('SELECT * FROM tech_sync_operations WHERE technician_id = ? AND client_op_id = ?')
          .get(actor.techId, clientOpId);
        if (cur && cur.status === 'ok') {
          let stored = {};
          try { stored = JSON.parse(cur.result_json || '{}'); } catch (_) {}
          results.push({ clientOpId, type: cur.op_type, status: 'ok', duplicate: true, result: stored });
        } else {
          results.push({ clientOpId, type: op.type, status: 'error', duplicate: false,
            statusCode: 409, retryable: true,
            error: 'Operasi ini sedang diproses server. Antrean ditahan, coba sync lagi sebentar lagi.' });
        }
        continue;
      }
      try {
        const result = runTechSyncOp(actor, op, fileMap);
        const ticketId = techInt(op.ticketId ?? op.payload?.ticketId ?? result?.ticket?.id ?? result?.ticket_id) || null;
        db.prepare(`
          UPDATE tech_sync_operations
             SET status = 'ok', result_json = ?, error = '', op_type = ?,
                 ticket_id = ?, updated_at = ?
           WHERE technician_id = ? AND client_op_id = ?
             AND status = 'processing' AND claimed_at = ?
        `).run(JSON.stringify(result), canonicalType, ticketId,
          new Date().toISOString(), actor.techId, clientOpId, claimToken);
        results.push({ clientOpId, type: op.type, status: 'ok', duplicate: false, result });
      } catch (err) {
        db.prepare(`
          UPDATE tech_sync_operations
             SET status = 'error', error = ?, op_type = ?, updated_at = ?
           WHERE technician_id = ? AND client_op_id = ?
             AND status = 'processing' AND claimed_at = ?
        `).run(err.message, canonicalType, new Date().toISOString(),
          actor.techId, clientOpId, claimToken);
        results.push({ clientOpId, type: op.type, status: 'error', duplicate: false, error: err.message, code: err.code || null, statusCode: err.statusCode || 500 });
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



// ─── v194 INTEGRASI LINGKUP 1: endpoint admin non-pembayaran ───
// Semua khusus admin utama (requireAdminOnlyApiAuth), memakai
// tabel/service yang sama dengan web. Tidak ada handler
// pelunasan/QR manual/gateway/MikroTik di blok ini; harga paket
// dan templat tagihan/lunas/isolir tetap web (label di APK).
function v194Page(req, defSize = 50, maxSize = 100) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.max(1, Math.min(maxSize,
    parseInt(req.query.pageSize || req.query.limit, 10) || defSize));
  const offsetRaw = parseInt(req.query.offset, 10);
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0
    ? offsetRaw : (page - 1) * pageSize;
  return { page: Math.floor(offset / pageSize) + 1, pageSize, offset };
}
function v194Meta(total, returned, pg) {
  return { ...moneyPolicy.paginationMeta(total, returned),
    page: pg.page, pageSize: pg.pageSize, offset: pg.offset,
    total, returned, hasMore: pg.offset + returned < total,
    nextOffset: pg.offset + returned < total
      ? pg.offset + returned : null };
}
function v194Audit(req, action, entityType, entityId, details) {
  try {
    auditTrail.logAuditTrail({ action, entity_type: entityType,
      entity_id: String(entityId ?? ''),
      actor_type: 'admin',
      actor_id: String(req.admin?.id || req.admin?.username || ''),
      actor_name: req.admin?.name || req.admin?.username || 'Admin',
      details: details || {},
      ip_address: req.ip || '',
      user_agent: req.headers['user-agent'] || '' });
  } catch (_) {}
}
function v194Id(raw) {
  const n = moneyStatus42.strictPositiveId44(raw);
  return n || 0;
}
function v194ValidDate(raw) {
  const t = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return '';
  const d = new Date(t + 'T00:00:00Z');
  return (!isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t)
    ? t : '';
}

// Kategori pengeluaran master (sama web financePortal).
router.get('/app/admin/expense-categories',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      gudangV194.ensureGudangV194Schema(db);
      const pg = v194Page(req, 100, 200);
      const total = Number(db.prepare(
        'SELECT COUNT(*) AS c FROM expense_categories').get()?.c || 0);
      const rows = db.prepare(`SELECT ec.*,
          (SELECT COUNT(*) FROM expenses e WHERE e.category = ec.name)
            AS used_count
        FROM expense_categories ec ORDER BY ec.name ASC
        LIMIT ? OFFSET ?`).all(pg.pageSize, pg.offset) || [];
      res.json({ success: true, data: rows,
        categories: rows.map(r => r.name),
        meta: v194Meta(total, rows.length, pg) });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
router.post('/app/admin/expense-categories/create',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'tambah kategori pengeluaran');
      gudangV194.ensureGudangV194Schema(db);
      const name = String(req.body?.name || '').trim().slice(0, 80);
      if (!name) return res.status(400).json({ success: false,
        message: 'Nama kategori wajib diisi.' });
      const dup = db.prepare(
        'SELECT id FROM expense_categories WHERE LOWER(name) = LOWER(?)')
        .get(name);
      if (dup) return res.status(409).json({ success: false,
        message: 'Nama kategori sudah dipakai kategori lain.' });
      const description = String(req.body?.description || '')
        .trim().slice(0, 300);
      const icon = /^bi bi-[a-z0-9-]+$/.test(String(req.body?.icon || ''))
        ? req.body.icon : 'bi bi-tag';
      const color = /^#[0-9a-fA-F]{6}$/.test(String(req.body?.color || ''))
        ? req.body.color : '#6366f1';
      const r = db.prepare(`INSERT INTO expense_categories
        (name, description, icon, color) VALUES (?, ?, ?, ?)`)
        .run(name, description, icon, color);
      v194Audit(req, 'EXPENSE_CATEGORY_CREATE', 'expense_category',
        r.lastInsertRowid, { name });
      res.json({ success: true, message: 'Kategori berhasil ditambahkan',
        data: { id: Number(r.lastInsertRowid), name } });
    } catch (e) {
      res.status(e.maintenance ? 503 : 500)
        .json({ success: false, message: e.message });
    }
  });
router.post('/app/admin/expense-categories/:id/update',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'ubah kategori pengeluaran');
      const id = v194Id(req.params.id);
      const old = id && db.prepare(
        'SELECT * FROM expense_categories WHERE id = ?').get(id);
      if (!old) return res.status(404).json({ success: false,
        message: 'Kategori tidak ditemukan.' });
      const name = String(req.body?.name ?? old.name).trim().slice(0, 80);
      if (!name) return res.status(400).json({ success: false,
        message: 'Nama kategori wajib diisi.' });
      const dup = db.prepare(`SELECT id FROM expense_categories
        WHERE LOWER(name) = LOWER(?) AND id <> ?`).get(name, id);
      if (dup) return res.status(409).json({ success: false,
        message: 'Nama kategori sudah dipakai kategori lain.' });
      const description = String(req.body?.description ?? old.description ?? '')
        .trim().slice(0, 300);
      const icon = /^bi bi-[a-z0-9-]+$/.test(String(req.body?.icon || ''))
        ? req.body.icon : (old.icon || 'bi bi-tag');
      const color = /^#[0-9a-fA-F]{6}$/.test(String(req.body?.color || ''))
        ? req.body.color : (old.color || '#6366f1');
      // Pengeluaran menyimpan nama kategori: ganti nama menyinkronkan
      // baris lama satu transaksi, sama web.
      db.transaction(() => {
        db.prepare(`UPDATE expense_categories
          SET name = ?, description = ?, icon = ?, color = ? WHERE id = ?`)
          .run(name, description, icon, color, id);
        if (name !== old.name) db.prepare(
          'UPDATE expenses SET category = ? WHERE category = ?')
          .run(name, old.name);
      })();
      v194Audit(req, 'EXPENSE_CATEGORY_UPDATE', 'expense_category', id,
        { from: old.name, to: name });
      res.json({ success: true,
        message: 'Kategori berhasil diubah' + (name !== old.name
          ? ' dan pengeluaran lama ikut tersinkron' : '') });
    } catch (e) {
      res.status(e.maintenance ? 503 : 500)
        .json({ success: false, message: e.message });
    }
  });
router.post('/app/admin/expense-categories/:id/delete',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'hapus kategori pengeluaran');
      const id = v194Id(req.params.id);
      const old = id && db.prepare(
        'SELECT * FROM expense_categories WHERE id = ?').get(id);
      if (!old) return res.status(404).json({ success: false,
        message: 'Kategori tidak ditemukan.' });
      const reason = String(req.body?.reason || '').trim();
      if (reason.length < 3) return res.status(400).json({ success: false,
        message: 'Alasan hapus kategori wajib diisi (minimal 3 karakter).' });
      const used = Number(db.prepare(
        'SELECT COUNT(*) AS c FROM expenses WHERE category = ?')
        .get(old.name)?.c || 0);
      if (used > 0) return res.status(409).json({ success: false,
        message: `Kategori masih dipakai ${used} pengeluaran; tidak boleh dihapus.` });
      const r = db.prepare('DELETE FROM expense_categories WHERE id = ?')
        .run(id);
      if (r.changes !== 1) return res.status(409).json({ success: false,
        message: 'Kategori berubah saat dihapus. Muat ulang.' });
      v194Audit(req, 'EXPENSE_CATEGORY_DELETE', 'expense_category', id,
        { name: old.name, reason });
      res.json({ success: true, message: 'Kategori berhasil dihapus' });
    } catch (e) {
      res.status(e.maintenance ? 503 : 500)
        .json({ success: false, message: e.message });
    }
  });

// Tolak pengajuan kolektor (sama web: hanya status rejected +
// alasan + audit; tagihan TIDAK dilunasi/diubah di sini).
router.post('/app/admin/collector-payments/reject',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'tolak pengajuan kolektor');
      const id = v194Id(req.body?.id);
      if (!id) return res.status(400).json({ success: false,
        message: 'ID pengajuan tidak valid' });
      const note = String(req.body?.decided_note || req.body?.reason || '')
        .trim().slice(0, 500);
      if (note.length < 3) return res.status(400).json({ success: false,
        message: 'Alasan penolakan wajib diisi (minimal 3 karakter) agar tercatat.' });
      const row = db.prepare(
        'SELECT * FROM collector_payment_requests WHERE id = ?').get(id);
      if (!row) return res.status(404).json({ success: false,
        message: 'Pengajuan tidak ditemukan' });
      if (String(row.status || '').trim().toLowerCase() !== 'pending') {
        return res.status(409).json({ success: false, alreadyDecided: true,
          message: 'Pengajuan sudah diproses. Muat ulang daftar.' });
      }
      const approver = req.admin?.name || req.admin?.username || 'Admin';
      const claim = db.prepare(`
        UPDATE collector_payment_requests
        SET status = 'rejected', decided_by_role = ?,
            decided_by_name = ?, decided_note = ?,
            decided_at = (NOW_LOCAL())
        WHERE id = ?
          AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
      `).run('admin', approver, note, id);
      if (!claim.changes) return res.status(409).json({ success: false,
        alreadyDecided: true,
        message: 'Pengajuan sudah diproses oleh orang lain. Muat ulang daftar.' });
      v194Audit(req, 'COLLECTOR_REJECT', 'collector_request', id,
        { amount: row.amount, invoiceId: row.invoice_id,
          customerId: row.customer_id, collectorId: row.collector_id,
          reason: note });
      res.json({ success: true,
        message: 'Pengajuan ditolak. Tagihan tidak dilunasi dari penolakan ini.' });
    } catch (e) {
      res.status(e.maintenance ? 503 : 500)
        .json({ success: false, message: e.message });
    }
  });

// Unduh/hapus cadangan APK (sama web: classifyBackupFile +
// basename; pulihkan tetap khusus web).
function v194BackupFile(rawName) {
  const path = require('path');
  const fs = require('fs');
  const backupSvc = require('../services/backupService');
  const fileName = path.basename(String(rawName || ''));
  if (!fileName || !backupSvc.classifyBackupFile(fileName)) return null;
  const backupDir = path.join(__dirname, '../backups');
  const filePath = path.join(backupDir, fileName);
  if (path.dirname(filePath) !== backupDir) return null;
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return null;
  }
  return { fileName, filePath };
}
router.get('/app/admin/backup/download/:fileName',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    const found = v194BackupFile(req.params.fileName);
    if (!found) return res.status(404).json({ success: false,
      message: 'File cadangan tidak ditemukan atau bukan file cadangan terklasifikasi.' });
    v194Audit(req, 'BACKUP_DOWNLOAD', 'backup', found.fileName, {});
    res.download(found.filePath, found.fileName, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ success: false,
          message: 'Gagal mengunduh file cadangan.' });
      }
    });
  });
router.post('/app/admin/backup/delete',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      if (!['1', 'true', 'on', 'yes'].includes(
          String(req.body?.confirm_delete || '').trim().toLowerCase())) {
        return res.status(409).json({ success: false, confirmRequired: true,
          message: 'Hapus cadangan wajib konfirmasi. File lama tidak dihapus.' });
      }
      const found = v194BackupFile(req.body?.fileName || req.body?.name);
      if (!found) return res.status(404).json({ success: false,
        message: 'File cadangan tidak ditemukan atau bukan file cadangan.' });
      require('fs').unlinkSync(found.filePath);
      v194Audit(req, 'BACKUP_DELETE', 'backup', found.fileName,
        { reason: String(req.body?.reason || '').trim().slice(0, 300) });
      res.json({ success: true,
        message: `Cadangan berhasil dihapus: ${found.fileName}` });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

// Buat tiket admin APK (service sama web; notifikasi lewat pintu
// resmi yang sama, tanpa WA langsung dari HP).
router.post('/app/admin/tickets/create',
  requireAdminApiAuth, requireAdminOnlyApiAuth, async (req, res) => {
    try {
      const subject = String(req.body?.subject || '').trim();
      const message = String(req.body?.message || '').trim();
      if (!subject || !message) return res.status(400).json({
        success: false, message: 'Subjek dan Detail Pesan wajib diisi.' });
      const techTaskSop = require('../utils/techTaskSop');
      const custRaw = req.body?.customer_id;
      const custId = (custRaw === undefined || custRaw === null ||
          String(custRaw).trim() === '' || String(custRaw).trim() === '0')
        ? null : techTaskSop.strictPositiveId(custRaw, 'Pelanggan');
      const techId = techTaskSop.strictPositiveId(
        req.body?.technician_id, 'Teknisi');
      const status = techTaskSop.normalizeStatus(
        req.body?.status || (techId ? 'in_progress' : 'open'));
      if (!['open', 'in_progress', 'pending'].includes(status)) {
        return res.status(400).json({ success: false,
          message: 'Tiket baru tidak bisa langsung selesai: teknisi wajib mengerjakan dan mengirim laporan stok dulu.' });
      }
      const result = ticketSvc.createTicket(custId, subject, message, {
        technicianId: techId, status });
      const ticketId = Number(result.lastInsertRowid);
      try {
        const cust = custId ? customerSvc.getCustomerById(custId) : null;
        const tech = techId ? techSvc.getTechById(techId) : null;
        require('../services/adminNotifyService').notify({
          dedupeKey: `ticket_new:${ticketId}`,
          type: 'ticket_new', severity: 'warning', immediate: true,
          title: `🎫 Tiket/tugas baru #${ticketId}`,
          body: `${cust ? cust.name : 'Tugas umum'}: ${subject} ${message}`.trim(),
          speech: `Tiket tugas baru nomor ${ticketId}. ${subject}`,
          payload: { ticketId, technicianId: techId },
          telegramText: `📌 *TUGAS TEKNISI BARU DARI ADMIN*\n\n` +
            `🎫 *ID Tiket:* #${ticketId}\n` +
            `👤 *Pelanggan/Objek:* ${cust ? cust.name : 'Tugas Umum / Maintenance Admin'}\n` +
            `🛠️ *Teknisi:* ${tech ? tech.name : 'belum ditugaskan (semua teknisi via aplikasi)'}\n` +
            `📝 *Kendala/Tugas:* ${subject}\n💬 *Detail Pesan:* ${message}`
        });
        require('../services/techWaNotifyService')
          .notifyTicketNew({ ticketId, source: 'Admin' });
      } catch (_) {}
      v194Audit(req, 'TICKET_CREATE', 'ticket', ticketId,
        { customerId: custId, technicianId: techId, subject });
      res.json({ success: true, message: 'Tiket/tugas baru berhasil dibuat!',
        data: { id: ticketId } });
    } catch (e) { res.status(400).json({ success: false, message: e.message }); }
  });

// Rekap absensi karyawan (sama web /admin/attendance, baca saja;
// foto tidak dikirim ke APK, hanya penanda ada/tidak).
router.get('/app/admin/attendance/rekap',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const attendanceSvc = require('../services/attendanceService');
      const date = v194ValidDate(req.query.date) ||
        getNowLocal().split(' ')[0];
      const pg = v194Page(req, 50, 200);
      const type = String(req.query.type || '').trim().toLowerCase();
      const all = (attendanceSvc.getAttendanceByDate(date) || [])
        .filter(r => !type ||
          String(r.employee_type || '').toLowerCase() === type);
      const rows = all.slice(pg.offset, pg.offset + pg.pageSize)
        .map(r => ({
          id: r.id, employee_type: r.employee_type,
          employee_id: r.employee_id, employee_name: r.employee_name,
          check_in_time: r.check_in_time,
          check_out_time: r.check_out_time || null,
          status: r.status,
          work_duration_minutes: r.work_duration_minutes ?? null,
          has_check_in_photo: Boolean(r.check_in_photo),
          has_check_out_photo: Boolean(r.check_out_photo)
        }));
      res.json({ success: true,
        data: { date, attendances: rows,
          stats: attendanceSvc.getAttendanceStats(date),
          lateCount: (attendanceSvc.getLateCheckIns(date) || []).length,
          notCheckedOutCount:
            (attendanceSvc.getNotCheckedOut(date) || []).length },
        meta: v194Meta(all.length, rows.length, pg) });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

// Paket voucher: daftar + ubah non-harga. Harga berbeda ditolak
// berlabel (wajib web + konfirmasi pengaturan uang di sana);
// masa/prefix/panjang kode/charset/aktif sama tabel web.
router.get('/app/admin/voucher-packages',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const pg = v194Page(req, 50, 200);
      const total = Number(db.prepare(
        'SELECT COUNT(*) AS c FROM voucher_packages').get()?.c || 0);
      const rows = db.prepare(`SELECT vp.*, r.name AS router_name
        FROM voucher_packages vp
        LEFT JOIN routers r ON r.id = vp.router_id
        ORDER BY vp.router_id ASC, vp.profile_name ASC
        LIMIT ? OFFSET ?`).all(pg.pageSize, pg.offset) || [];
      res.json({ success: true, data: rows,
        note: 'Harga paket voucher diubah di web Paket Voucher dengan konfirmasi; APK mengubah masa/prefix/panjang kode/charset/status.',
        meta: v194Meta(total, rows.length, pg) });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
router.post('/app/admin/voucher-packages/:id/update',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      require('../services/moneyAudit34Service')
        .assertNotMaintenance(db, 'ubah paket voucher');
      const id = v194Id(req.params.id);
      const old = id && db.prepare(
        'SELECT * FROM voucher_packages WHERE id = ?').get(id);
      if (!old) return res.status(404).json({ success: false,
        message: 'Paket voucher tidak ditemukan.' });
      if (req.body?.price !== undefined &&
          Number(req.body.price) !== Number(old.price)) {
        return res.status(409).json({ success: false,
          message: 'Harga paket voucher tidak diubah dari APK. Ubah harga di web Paket Voucher dengan konfirmasi pengaturan uang; field lain belum disimpan.' });
      }
      let validity = old.validity || '';
      if (req.body?.validity !== undefined) {
        const parsedValidity = normalizeVoucherValidityInput(
          String(req.body.validity || ''));
        if (!parsedValidity.ok) {
          return res.status(400).json({ success: false,
            message: parsedValidity.error });
        }
        validity = parsedValidity.validity;
      }
      const prefix = req.body?.prefix === undefined
        ? (old.prefix || '')
        : sanitizeVoucherPrefix(String(req.body.prefix || '')).slice(0, 16);
      let codeLength = old.code_length;
      if (req.body?.code_length !== undefined) {
        codeLength = Number(req.body.code_length);
        if (!Number.isInteger(codeLength) ||
            codeLength < 4 || codeLength > 16) {
          return res.status(400).json({ success: false,
            message: 'Panjang kode voucher harus angka bulat 4-16.' });
        }
      }
      const charset = req.body?.charset === undefined
        ? (old.charset || 'mixed')
        : normalizeVoucherCharset(String(req.body.charset || ''));
      if (req.body?.charset !== undefined && !charset) {
        return res.status(400).json({ success: false,
          message: 'Charset kode voucher tidak dikenal.' });
      }
      let isActive = old.is_active;
      if (req.body?.is_active !== undefined) {
        const parsed = moneyStatus42.parseMoneyBoolean(req.body.is_active);
        if (parsed === null) return res.status(400).json({ success: false,
          message: 'Status aktif paket voucher tidak terbaca.' });
        isActive = parsed ? 1 : 0;
      }
      const r = db.prepare(`UPDATE voucher_packages
        SET validity = ?, prefix = ?, code_length = ?, charset = ?,
            is_active = ?, updated_at = (NOW_LOCAL())
        WHERE id = ?`)
        .run(validity, prefix, codeLength, charset, isActive, id);
      if (!r.changes) return res.status(409).json({ success: false,
        message: 'Paket voucher berubah saat disimpan. Muat ulang.' });
      v194Audit(req, 'VOUCHER_PACKAGE_UPDATE', 'voucher_package', id,
        { profile: old.profile_name, validity, prefix, codeLength,
          charset, isActive });
      res.json({ success: true,
        message: 'Paket voucher diperbarui (harga tidak diubah dari APK).' });
    } catch (e) {
      res.status(e.maintenance ? 503 : 400)
        .json({ success: false, message: e.message });
    }
  });

// Laporan kasir per kasir (baca saja, definisi penerima sama web
// Laporan Kasir: utils/invoiceDisplay; rentang tanggal opsional).
router.get('/app/admin/cashier-report',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const pg = v194Page(req, 50, 200);
      let dateFrom = v194ValidDate(req.query.dateFrom);
      let dateTo = v194ValidDate(req.query.dateTo);
      if (dateFrom && dateTo && dateFrom > dateTo) {
        const tmp = dateFrom; dateFrom = dateTo; dateTo = tmp;
      }
      const cashiers = adminSvc.getAllCashiers() || [];
      const wantedId = v194Id(req.query.cashierId);
      const selected = wantedId
        ? cashiers.filter(c => Number(c.id) === wantedId) : cashiers;
      if (wantedId && !selected.length) {
        return res.json({ success: true,
          data: { cashiers: [], rows: [], dateFrom, dateTo,
            note: 'Kasir yang dipilih tidak ditemukan; laporan kosong, bukan melebar ke semua kasir.' },
          meta: v194Meta(0, 0, pg) });
      }
      const summaries = selected.map(c => {
        const match = cashierActorMatch.cashierReportMatch(cashiers, c);
        const actor = cashierActorMatch.cashierActorMatchSql(
          'i.paid_by_name', match);
        const where = [billingSvc.paidInvoiceSql('i.status'), actor.sql];
        const params = [...actor.params];
        if (dateFrom) { where.push('date(i.paid_at) >= date(?)'); params.push(dateFrom); }
        if (dateTo) { where.push('date(i.paid_at) <= date(?)'); params.push(dateTo); }
        const agg = db.prepare(`SELECT COUNT(*) AS cnt,
            COALESCE(SUM(i.amount), 0) AS total
          FROM invoices i WHERE ${where.join(' AND ')}`).get(...params);
        return { id: c.id, name: c.name, username: c.username,
          is_active: c.is_active,
          invoiceCount: Number(agg?.cnt || 0),
          invoiceTotal: Number(agg?.total || 0) };
      });
      // Rincian hanya untuk satu kasir terpilih (atau kasir pertama
      // bila daftar satu), berhalaman server.
      let rows = []; let totalRows = 0;
      if (selected.length === 1) {
        const match = cashierActorMatch.cashierReportMatch(
          cashiers, selected[0]);
        const actor = cashierActorMatch.cashierActorMatchSql(
          'i.paid_by_name', match);
        const where = [billingSvc.paidInvoiceSql('i.status'), actor.sql];
        const params = [...actor.params];
        if (dateFrom) { where.push('date(i.paid_at) >= date(?)'); params.push(dateFrom); }
        if (dateTo) { where.push('date(i.paid_at) <= date(?)'); params.push(dateTo); }
        totalRows = Number(db.prepare(
          `SELECT COUNT(*) AS c FROM invoices i WHERE ${where.join(' AND ')}`)
          .get(...params)?.c || 0);
        rows = db.prepare(`SELECT i.id AS ref_id, i.paid_at AS at,
            i.paid_by_name AS actor_name, i.amount, i.period_month,
            i.period_year, c.name AS customer_name,
            p.name AS package_name
          FROM invoices i
          JOIN customers c ON c.id = i.customer_id
          LEFT JOIN packages p ON p.id = c.package_id
          WHERE ${where.join(' AND ')}
          ORDER BY datetime(i.paid_at) DESC, i.id DESC
          LIMIT ? OFFSET ?`).all(...params, pg.pageSize, pg.offset) || [];
      }
      res.json({ success: true,
        data: { cashiers: summaries, rows, dateFrom, dateTo,
          note: selected.length === 1
            ? 'Rincian kasir terpilih, berhalaman server.'
            : 'Ringkasan per kasir; pilih satu kasir untuk rincian berhalaman.' },
        meta: v194Meta(totalRows, rows.length, pg) });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

// Templat WA non-tagihan: daftar + edit satu kunci per simpan.
// Templat tagihan/lunas/isolir/QR manual tetap web (tidak
// diterima di sini, ditolak berlabel bila dikirim).
const V194_WA_TEMPLATES = [
  ['whatsapp_gangguan_message', 'Gangguan'],
  ['whatsapp_broadcast_message', 'Broadcast Umum'],
  ['whatsapp_voucher_message', 'Voucher'],
  ['whatsapp_topup_message', 'Topup Seller'],
  ['whatsapp_registration_message', 'Pendaftaran'],
  ['whatsapp_otp_message', 'OTP'],
  ['whatsapp_birthday_message', 'Ulang Tahun'],
  ['whatsapp_briefing_message', 'Briefing Umum'],
  ['whatsapp_briefing_admin_message', 'Briefing Admin'],
  ['whatsapp_briefing_teknisi_message', 'Briefing Teknisi'],
  ['whatsapp_briefing_seller_message', 'Briefing Seller'],
  ['whatsapp_ticket_new_message', 'Tiket Baru'],
  ['whatsapp_ticket_assigned_message', 'Tiket Ditugaskan'],
  ['whatsapp_ticket_status_message', 'Status Tiket'],
  ['whatsapp_ticket_completed_message', 'Tiket Selesai']
];
router.get('/app/admin/wa-templates',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const whatsappService = require('../services/whatsappService');
      const ticketDefaults = require('../utils/ticketGreeting')
        .DEFAULT_TICKET_TEMPLATES;
      const templates = V194_WA_TEMPLATES.map(([key, label]) => {
        const stored = db.getAppSetting(key, '');
        const text = key.startsWith('whatsapp_ticket_')
          ? (stored || ticketDefaults[key] || '')
          : whatsappService.normalizeCustomerTemplate(key, stored);
        return { key, label, text };
      });
      res.json({ success: true, data: { templates },
        note: 'Templat tagihan/lunas/isolir/QR manual diubah di web Templat WhatsApp.' });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
router.post('/app/admin/wa-templates/update',
  requireAdminApiAuth, requireAdminOnlyApiAuth, (req, res) => {
    try {
      const key = String(req.body?.key || '').trim();
      const known = V194_WA_TEMPLATES.some(([k]) => k === key);
      if (!known) return res.status(400).json({ success: false,
        message: 'Templat ini tidak diubah dari APK. Templat tagihan/lunas/isolir/QR manual diubah di web Templat WhatsApp.' });
      const raw = String(req.body?.text ?? '').slice(0, 4000);
      const whatsappService = require('../services/whatsappService');
      const value = key.startsWith('whatsapp_ticket_')
        ? raw.trim()
        : whatsappService.normalizeCustomerTemplate(key, raw);
      if (!db.saveAppSetting(key, value)) {
        return res.status(500).json({ success: false,
          message: 'Gagal menyimpan templat.' });
      }
      v194Audit(req, 'WA_TEMPLATE_UPDATE', 'wa_template', key,
        { length: value.length });
      res.json({ success: true, message: 'Templat WhatsApp tersimpan.',
        data: { key, text: value } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });


router.__test = { apiLoginRateLimiter, apiLoginFailures, syncCanonicalType, parseTechDateTime, validDateTextWib };
router.__voiceAuth = { verifyApiToken, validateStaffPayload };
module.exports = router;
