const express = require('express');
const moneyPolicy = require('../utils/moneyRolePolicy');
const router = express.Router();
const customerDevice = require('../services/customerDeviceService');
const { getSettingsWithCache, getNowLocal, getCurrentTimeInfo, getNowLocalISO, formatDateLocal, formatTimeLocal } = require('../config/settingsManager');
const billingSvc = require('../services/billingService');
const pdfSvc = require('../services/pdfInvoiceService');
const paymentSvc = require('../services/paymentService');
const customerSvc = require('../services/customerService');
const mikrotikService = require('../services/mikrotikService');
const { resolveVoucherCodeOptions, generateVoucherCode } = require('../utils/voucherBatchCodes');
const { tryEnsureVoucherProfileFoundationByName } = require('../utils/voucherProfileFoundation');
const { logoutRoles, preservedRoleData, stampSessionCredential,
  sessionCredentialStamp, sessionCredentialOk,
  revokeStaleSessionRoles } = require('../utils/roleSession');
const { publicVoucherPackageState } = require('../utils/voucherPackageSync');
const callbackGuard = require('../utils/paymentCallbackGuard');
const { safeBackRedirect } = require('../utils/safeRedirect');
const { parseMikhmonOnLogin, formatVoucherValidity, voucherNameDurationMismatch } = require('../utils/mikhmonParser');
const { logger } = require('../config/logger');
const ticketSvc = require('../services/ticketService');
const customerTicketRatings = require('../services/customerTicketRatingService');
const ticketChatSvc = require('../services/ticketChatService');
const techLocations = require('../services/techLocationService');
// Tempel perkiraan tiba teknisi ke tiket pelanggan (tanpa koordinat teknisi).
function withTicketEta(tickets, customerId) {
  if (!Array.isArray(tickets) || !customerId) return tickets || [];
  let etaByTicket = {};
  try { etaByTicket = techLocations.etaForCustomerTickets(customerId) || {}; } catch (_) {}
  for (const t of tickets) t.eta = etaByTicket[Number(t.id)] || null;
  return tickets;
}
/**
 * Status jaringan publik jujur: pengumuman manual maintenance/issue
 * admin menang, tetapi pilihan manual "normal" tidak menimpa bukti
 * live NOC/ACS/AP yang segar dan degraded, dan data basi/tidak ada
 * tidak diklaim normal. Hanya membaca snapshot cache NOC (tanpa probe
 * baru dari pengunjung) dan hasilnya generik tanpa detail sensitif.
 */
function publicNetworkStatus(settings) {
  const { derivePublicNetworkStatus } = require('../utils/networkHealthStatus');
  let noc = null;
  try {
    const snap = require('../services/nocService').getCachedNocSnapshot();
    noc = snap ? snap.payload : null;
  } catch (_) { noc = null; }
  return derivePublicNetworkStatus({
    manualStatus: settings && settings.portal_network_status,
    manualText: settings && settings.portal_network_status_text,
    noc
  });
}
const crypto = require('crypto');
const db = require('../config/database');
const sidebarMenuSvc = require('../services/sidebarMenuService');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const _jimpMod = require('jimp');
const Jimp = _jimpMod.Jimp || _jimpMod;
const qrisUtil = require('../utils/qrisUtil');
const whatsappService = require('../services/whatsappService');
const uniqueCodeService = require('../services/uniqueCodeService');
const auditTrail = require('../services/auditTrailService');
const { uploadExists } = require('../middleware/attendanceUpload');
const { BinaryBitmap, HybridBinarizer, RGBLuminanceSource, MultiFormatReader, BarcodeFormat, DecodeHintType } = require('@zxing/library');

// Pembayaran wajib WA admin + Telegram + aplikasi (Imam 22 Des).
// Helper ini hanya notifikasi; logika/status/QR pembayaran tidak diubah.
function notifyPaymentAdminSafe(ev) {
  try { return require('../services/paymentNotifyService').notifyPaymentAdmin(ev); }
  catch (e) { logger.warn('[PaymentNotify] ' + e.message); return null; }
}
function notifyPaymentCustomerWa(phone, message, dedupeBase, type = 'payment_failed') {
  try {
    return require('../services/techWaNotifyService').enqueuePaymentCustomer({
      dedupeBase: dedupeBase || ('gateway:' + Date.now()), phone,
      type, message
    });
  } catch (_) { return { queued: 0 }; }
}

const _passThrough = (req, res, next) => next();
let loginRateLimiter = _passThrough;
let otpResendRateLimiter = _passThrough;
let otpVerifyRateLimiter = _passThrough;
let publicRateLimiter = _passThrough;
let registerRateLimiter = _passThrough;
try {
  const rlMod = require('../middleware/rateLimiter');
  if (typeof rlMod.loginRateLimiter === 'function') loginRateLimiter = rlMod.loginRateLimiter;
  if (typeof rlMod.otpResendRateLimiter === 'function') otpResendRateLimiter = rlMod.otpResendRateLimiter;
  if (typeof rlMod.otpVerifyRateLimiter === 'function') otpVerifyRateLimiter = rlMod.otpVerifyRateLimiter;
  if (typeof rlMod.publicRateLimiter === 'function') publicRateLimiter = rlMod.publicRateLimiter;
  if (typeof rlMod.registerRateLimiter === 'function') registerRateLimiter = rlMod.registerRateLimiter;
} catch (e) {}

// Unggahan gambar: nama acak kuat (128-bit, tidak tertebak dari
// waktu), ekstensi dari mimetype, lalu isi diverifikasi magic bytes
// dan ekstensi disamakan dengan isi terdeteksi. Berkas yang isinya
// bukan gambar dihapus dan ditolak. Folder tetap publik agar tautan
// bukti sah (WA/admin) tidak putus; nama tak tertebak adalah pagar
// utamanya — pemindahan ke penyimpanan privat + endpoint auth
// dicatat sebagai sisa karena konsumen tautan ada di banyak modul.
const IMAGE_EXT_BY_MIME = {
  'image/jpeg': '.jpg', 'image/png': '.png',
  'image/gif': '.gif', 'image/webp': '.webp'
};
function detectImageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf.toString('ascii', 0, 4) === 'GIF8') {
    return { ext: '.gif', mime: 'image/gif' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}
function verifyUploadedImageFile(file) {
  const fd = fs.openSync(file.path, 'r');
  const head = Buffer.alloc(16);
  let read = 0;
  try { read = fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  const kind = detectImageKind(head.subarray(0, read));
  if (!kind) throw new Error('Isi berkas bukan gambar yang valid (JPEG, PNG, GIF, WebP).');
  if (!String(file.filename || '').toLowerCase().endsWith(kind.ext)) {
    const renamed = String(file.filename || 'upload').replace(/\.[^.]*$/, '') + kind.ext;
    const target = path.join(path.dirname(file.path), renamed);
    fs.renameSync(file.path, target);
    file.filename = renamed;
    file.path = target;
  }
  file.mimetype = kind.mime;
  return file;
}
function collectUploadedFiles(req) {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...req.files);
  else if (req.files && typeof req.files === 'object') {
    for (const v of Object.values(req.files)) {
      if (Array.isArray(v)) files.push(...v);
    }
  }
  return files;
}
function verifiedImageUpload(multerMiddleware, fallbackPath) {
  return (req, res, next) => {
    multerMiddleware(req, res, (err) => {
      const files = collectUploadedFiles(req);
      const reject = (message) => {
        for (const f of files) {
          if (f && f.path) fs.promises.unlink(f.path).catch(() => {});
        }
        if (req.xhr || String(req.headers.accept || '').includes('json')) {
          return res.status(400).json({ ok: false, success: false, message });
        }
        if (req.session) req.session._msg = { type: 'danger', text: message };
        // Audit 26: pathname Referer //host/backslash = open
        // redirect; helper aman host sama saja.
        return res.redirect(safeBackRedirect(req, fallbackPath));
      };
      if (err) return reject(err.message || 'Unggahan ditolak.');
      try {
        for (const f of files) verifyUploadedImageFile(f);
      } catch (e) {
        return reject(e.message);
      }
      return next();
    });
  };
}

// Configure multer for customer photo uploads
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, '../public/uploads/tickets');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    cb(null, 'customer-' + crypto.randomBytes(16).toString('hex') +
      (IMAGE_EXT_BY_MIME[file.mimetype] || '.jpg'));
  }
});

const uploadCustomer = multer({
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 5, fields: 32, fieldSize: 64 * 1024 },
  fileFilter: function (req, file, cb) {
    const allowedTypes = /jpeg|jpg|png|gif|webp/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    if (mimetype && extname) {
      return cb(null, true);
    } else {
      cb(new Error('Hanya file gambar yang diperbolehkan (JPEG, PNG, GIF, WebP)'));
    }
  }
});

const proofStorage = multer.diskStorage({
  destination: function (req, file, cb) {
    const uploadDir = path.join(__dirname, '../public/uploads/payment_proofs');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    cb(null, 'proof-' + crypto.randomBytes(16).toString('hex') +
      (IMAGE_EXT_BY_MIME[file.mimetype] || '.jpg'));
  }
});

const uploadProof = multer({
  storage: proofStorage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 32, fieldSize: 64 * 1024 },
  fileFilter: function (req, file, cb) {
    const allowedTypes = /jpeg|jpg|png|webp/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    if (mimetype && extname) {
      return cb(null, true);
    } else {
      cb(new Error('Hanya file gambar yang diperbolehkan (JPEG, PNG, WebP)'));
    }
  }
});

const waSendDedup = new Map();
function normalizeWaDigits(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (!digits) return '';
  // P1-4: 08../628../+628../812.. adalah nomor yang sama.
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  if (digits.length < 8) return '';
  return digits;
}
function shouldSendWa(key, ttlMs = 15000) {
  const now = Date.now();
  const last = waSendDedup.get(key);
  if (last && (now - last) < ttlMs) return false;
  waSendDedup.set(key, now);
  if (waSendDedup.size > 5000) {
    for (const [k, t] of waSendDedup.entries()) {
      if ((now - t) > 10 * 60 * 1000) waSendDedup.delete(k);
    }
  }
  return true;
}


function buildCustomerDeviceTokens(loginId, profile) {
  const tokenCandidates = [];
  // Prioritaskan PPPoE username dan GenieACS tag di awal karena merupakan ID perangkat utama di GenieACS.
  // Serial ONU + hotspot username tercatat ikut kandidat agar
  // tulis (SSID/password/reboot/Poll) konsisten dengan
  // tampilan dashboard yang mengenali modem dari identitas
  // itu. P1-4: nomor WA/loginId tetap kandidat terakhir
  // (modem lama bertag nomor), tetapi customerDeviceService
  // wajib membuktikan kepemilikan persis sebelum
  // menulis/menampilkan; nomor yang dipakai bersama tidak
  // pernah ditebak jadi modem pertama.
  for (const value of [profile?.pppoe_username, profile?.genieacs_tag, profile?.onu_sn, profile?.hotspot_username, profile?.mac_address, loginId, profile?.phone]) {
    const token = String(value ?? '').replace(/[\r\n\t]+/g, '').trim();
    if (token && !tokenCandidates.some((t) =>
      t.toLowerCase() === token.toLowerCase())) {
      tokenCandidates.push(token);
    }
  }
  return tokenCandidates;
}

/** Rute portal yang boleh diakses saat status suspended (bayar publik, logout, dll.) */
function isSuspendedPortalExemptPath(reqPath) {
  const p = String(reqPath || '');
  if (
    p === '/login' ||
    p === '/register' ||
    p === '/login-otp' ||
    p === '/logout'
  ) return true;
  if (p.startsWith('/public/')) return true;
  if (p.startsWith('/payment/')) return true;
  // Bukti tagihan PDF tetap bisa diunduh pelanggan terisolir
  // (sesi OTP pemilik / token tagihan diverifikasi di route-nya).
  if (/^\/invoice\/\d+\/pdf$/.test(p)) return true;
  const staticPages = ['/tos', '/privacy', '/refund-policy', '/about', '/contact', '/check-billing', '/voucher'];
  if (staticPages.includes(p)) return true;
  return false;
}

function dashboardNotif(message, type = 'success') {
  if (!message) return null;
  return { text: message, type };
}

// ── Audit portal 26 Des 2026 (non-pembayaran) ─────────────────
// Tujuan sesudah login (`next`) HANYA path internal portal
// pelanggan: /customer atau /customer/... tanpa host, tanpa
// backslash/segmen terkode slash, dan bukan halaman login/logout
// (lingkaran). Query/hash internal dipertahankan (mis.
// /customer/topup/pay/123 dari redirect login top-up). Nilai
// lain (URL luar, //host, /admin, javascript:) dibuang ke null
// dan pemanggil memakai dashboard seperti semula.
function safeCustomerNextPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 512) return null;
  if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) return null;
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  if (/%(?:2f|5c)/i.test(raw)) return null;
  let parsed;
  try { parsed = new URL(raw, 'http://internal.invalid'); }
  catch (_) { return null; }
  const pathname = parsed.pathname;
  if (pathname !== '/customer' && !pathname.startsWith('/customer/')) return null;
  if (pathname.includes('//')) return null;
  if (pathname.split('/').some((seg) => {
    try { return decodeURIComponent(seg) === '..'; } catch (_) { return true; }
  })) return null;
  if (/^\/customer\/(?:login|login-otp|logout|register)(?:\/|$)/.test(pathname)) return null;
  return pathname + parsed.search + parsed.hash;
}
function customerLoginNextFromReq(req) {
  return safeCustomerNextPath(req && req.body && req.body.next) ||
    safeCustomerNextPath(req && req.query && req.query.next) ||
    safeCustomerNextPath(req && req.session && req.session.customer_login_next) ||
    null;
}
// Redirect sesudah login/OTP berhasil: pelanggan terisolir tetap
// ke /isolated seperti semula; selain itu `next` aman yang
// ditangkap SEBELUM regenerate sesi (regenerate membuang kunci
// sesi pelanggan lama), terakhir dashboard.
function postLoginRedirectTarget(customer, nextPath) {
  if (customer && require('../utils/moneyStatus')
      .isCustomerIsolatedLegacyStatus(customer.status)) return '/isolated';
  return safeCustomerNextPath(nextPath) || '/customer/dashboard';
}

// Cooldown per pelanggan per aksi perangkat (anti dobel-klik /
// hantam ACS-router beruntun). Aksi berbeda tidak saling
// mengunci, pelanggan berbeda tidak saling mengganggu, dan
// jeda pendek (10-30 detik) tidak mengganggu pemakaian normal.
const PORTAL_ACTION_COOLDOWN_MS = {
  'change-ssid': 30 * 1000,
  'change-password': 30 * 1000,
  reboot: 30 * 1000,
  'device-refresh': 10 * 1000,
  'poll-onu': 10 * 1000,
  reconnect: 15 * 1000
};
const PORTAL_ACTION_LABEL = {
  'change-ssid': 'mengubah nama WiFi (SSID)',
  'change-password': 'mengubah password WiFi',
  reboot: 'me-reboot modem',
  'device-refresh': 'meminta refresh data modem',
  'poll-onu': 'meminta poll ONU',
  reconnect: 'menyambung ulang internet'
};
const portalActionCooldowns = new Map(); // action:customerId -> ts klaim
// Klaim cooldown: 0 = boleh jalan (dan tercatat sekarang agar
// dobel-submit bersamaan tertahan); >0 = sisa tunggu detik.
function claimPortalCooldown(action, customerId) {
  const windowMs = PORTAL_ACTION_COOLDOWN_MS[action] || 0;
  if (!windowMs || !customerId) return 0;
  const now = Date.now();
  if (portalActionCooldowns.size > 5000) {
    for (const [k, t] of portalActionCooldowns.entries()) {
      if (now - t > 60 * 1000) portalActionCooldowns.delete(k);
    }
  }
  const key = action + ':' + Number(customerId);
  const last = portalActionCooldowns.get(key) || 0;
  if (last && now - last < windowMs) {
    return Math.max(1, Math.ceil((windowMs - (now - last)) / 1000));
  }
  portalActionCooldowns.set(key, now);
  return 0;
}
function portalCooldownMessage(action, waitSec) {
  const label = PORTAL_ACTION_LABEL[action] || 'melakukan aksi ini';
  return `Terlalu cepat. Tunggu ${waitSec} detik sebelum ${label} lagi.`;
}

// Rate limit sederhana tiket/chat web per pelanggan (bukan APK):
// tiket baru maks 5 per 10 menit, chat maks 30 per 5 menit.
// Pemakaian normal tidak kena; banjir pesan tertahan jujur.
const PORTAL_RATE_LIMITS = {
  'ticket-create': { max: 5, windowMs: 10 * 60 * 1000 },
  'ticket-chat': { max: 30, windowMs: 5 * 60 * 1000 }
};
const portalRateHits = new Map(); // kind:customerId -> [ts]
// Klaim satu jatah: 0 = boleh; >0 = sisa tunggu detik.
function claimPortalRate(kind, customerId) {
  const limit = PORTAL_RATE_LIMITS[kind];
  if (!limit || !customerId) return 0;
  const now = Date.now();
  if (portalRateHits.size > 5000) {
    for (const [k, hits] of portalRateHits.entries()) {
      if (!hits.some((t) => now - t < 10 * 60 * 1000)) portalRateHits.delete(k);
    }
  }
  const key = kind + ':' + Number(customerId);
  const hits = (portalRateHits.get(key) || [])
    .filter((t) => now - t < limit.windowMs);
  if (hits.length >= limit.max) {
    portalRateHits.set(key, hits);
    return Math.max(1, Math.ceil((limit.windowMs - (now - hits[0])) / 1000));
  }
  hits.push(now);
  portalRateHits.set(key, hits);
  return 0;
}
function portalRateMessage(kind, waitSec) {
  const menit = Math.max(1, Math.ceil(waitSec / 60));
  return kind === 'ticket-create'
    ? `Terlalu banyak tiket terkirim. Tunggu sekitar ${menit} menit sebelum membuat tiket baru, atau lanjutkan di chat tiket yang sudah ada.`
    : `Terlalu banyak pesan chat terkirim. Tunggu sekitar ${menit} menit sebelum mengirim pesan lagi.`;
}

// SATU format + resolver secret token publik (paymentService):
// token /isolated, cek tagihan, polling, dan bukti bayar saling
// bisa diverifikasi, termasuk saat session_secret masih bawaan.
function resolvePublicTokenSecret(settings) {
  return paymentSvc.resolvePublicTokenSecret(settings);
}
function signPublicToken(payload, secret) {
  return paymentSvc.signPublicToken(payload, secret);
}
function verifyPublicToken(token, secret) {
  return paymentSvc.verifyPublicToken(token, secret);
}

// --- Auth SEBELUM multer: file tidak boleh tertulis ke disk sebelum
//     kepemilikan (sesi pelanggan / token publik) terbukti. ---
function sessionProfile(req) {
  // Sesi pelanggan terikat customerId + sidik kredensial (audit25),
  // diverifikasi tiap request (middleware global app-customer.js
  // juga mencabutnya lebih dulu). Nomor/PPPoE/tag berubah atau
  // dipakai ulang pelanggan lain = sesi lama ditolak dan dicabut,
  // wajib login ulang; profil TIDAK pernah dicari dari nomor sesi.
  if (!req.session || !req.session.phone) return null;
  if (!sessionCredentialOk(req.session, 'customer')) {
    revokeStaleSessionRoles(req.session, ['customer']);
    return null;
  }
  return customerSvc.getCustomerById(req.session.customerId) || null;
}
function isCustomerLoggedIn(req) {
  return Boolean(req.session && req.session.phone &&
    sessionCredentialOk(req.session, 'customer'));
}
function requireCustomerSession(req, res, next) {
  const profile = sessionProfile(req);
  if (!profile) return res.redirect('/customer/login');
  req._customerProfile = profile;
  return next();
}
function requireTopupOwner(req, res, next) {
  const profile = sessionProfile(req);
  if (!profile) return res.redirect('/customer/login');
  const topup = db.prepare('SELECT * FROM customer_topup_requests WHERE id = ? AND customer_id = ?')
    .get(require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0, profile.id); // Audit46 #7
  if (!topup) return res.redirect('/customer/topup?err=' + encodeURIComponent('Top-up tidak ditemukan'));
  req._customerProfile = profile;
  req._topup = topup;
  return next();
}
// Bukti bayar invoice: token publik (query ?t=, karena body multipart belum
// terparse sebelum multer) ATAU sesi pemilik invoice.
function requireInvoiceProofAuth(req, res, next) {
  const settings = getSettingsWithCache();
  const secret = resolvePublicTokenSecret(settings);
  const token = String(req.query.t || req.query.token || '').trim();
  const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.params.invoiceId) ?? 0; // Audit46 #7
  const inv = invoiceId > 0 ? billingSvc.getInvoiceById(invoiceId) : null;
  if (!inv) return res.status(404).send('Tagihan tidak ditemukan');
  if (token) {
    const payload = verifyPublicToken(token, secret);
    if (payload && Number(payload.invoiceId) === invoiceId && Number(inv.customer_id) === Number(payload.customerId)) {
      req._proofPayload = payload;
      req._proofToken = token;
      return next();
    }
    return res.status(403).send('Forbidden');
  }
  const profile = sessionProfile(req);
  if (profile && Number(inv.customer_id) === Number(profile.id)) {
    req._customerProfile = profile;
    return next();
  }
  return res.status(403).send('Forbidden');
}
function requireVoucherProofAuth(req, res, next) {
  const settings = getSettingsWithCache();
  const secret = resolvePublicTokenSecret(settings);
  const token = String(req.query.t || req.query.token || '').trim();
  const orderId = require('../utils/moneyStatus').strictPositiveId44(req.params.orderId) ?? 0; // Audit46 #7
  const payload = token ? verifyPublicToken(token, secret) : null;
  if (!payload || Number(payload.voucherOrderId) !== orderId) return res.status(403).send('Forbidden');
  req._proofPayload = payload;
  req._proofToken = token;
  return next();
}
function cleanupUploadedFiles(req) {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...req.files);
  for (const f of files) {
    if (f && f.path) fs.promises.unlink(f.path).catch(() => {});
  }
}

// ── Bukti bayar: rate/cooldown + dedupe isi (audit17) ──────────
// Gate SEBELUM multer (file tidak tertulis saat ditolak):
// maks 5 percobaan per entitas+IP per 10 menit, dan cooldown
// 60 detik sesudah bukti diterima untuk entitas+IP yang sama.
// Dedupe notifikasi per entitas + hash isi file (bukan nama
// file acak): unggah ulang gambar sama tidak mengulang notif
// admin dan file duplikatnya dihapus.
const PROOF_RATE_WINDOW_MS = 10 * 60 * 1000;
const PROOF_RATE_MAX = 5;
const PROOF_COOLDOWN_MS = 60 * 1000;
const PROOF_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const proofRateMap = new Map(); // key -> { attempts:[ts], cooldownUntil }
const proofSeenMap = new Map(); // kind:id:hash -> ts
function proofEntityId(req, kind) {
  if (kind === 'invoice') return require('../utils/moneyStatus').strictPositiveId44(req.params.invoiceId) ?? 0; // Audit46 #7
  if (kind === 'voucher') return require('../utils/moneyStatus').strictPositiveId44(req.params.orderId) ?? 0;
  return require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0;
}
function proofGateKey(req, kind) {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  return `${kind}:${proofEntityId(req, kind)}:${ip}`;
}
function pruneProofMaps(now) {
  if (proofRateMap.size > 5000) {
    for (const [k, v] of proofRateMap.entries()) {
      if ((v.cooldownUntil || 0) < now &&
          !(v.attempts || []).some((t) => now - t < PROOF_RATE_WINDOW_MS)) {
        proofRateMap.delete(k);
      }
    }
  }
  if (proofSeenMap.size > 5000) {
    for (const [k, t] of proofSeenMap.entries()) {
      if (now - t > PROOF_DEDUPE_TTL_MS) proofSeenMap.delete(k);
    }
  }
}
function proofUploadGate(kind) {
  return (req, res, next) => {
    const now = Date.now();
    pruneProofMaps(now);
    const key = proofGateKey(req, kind);
    const entry = proofRateMap.get(key) || { attempts: [], cooldownUntil: 0 };
    entry.attempts = entry.attempts.filter((t) => now - t < PROOF_RATE_WINDOW_MS);
    const reject = (message) => {
      if (req.xhr || String(req.headers.accept || '').includes('json')) {
        return res.status(429).json({ ok: false, success: false, message });
      }
      if (req.session) req.session._msg = { type: 'danger', text: message };
      return res.redirect(safeBackRedirect(req, '/customer/dashboard'));
    };
    if (entry.cooldownUntil > now) {
      const waitSec = Math.max(1, Math.ceil((entry.cooldownUntil - now) / 1000));
      proofRateMap.set(key, entry);
      return reject(`Bukti baru saja diterima. Tunggu ${waitSec} detik sebelum mengunggah lagi.`);
    }
    if (entry.attempts.length >= PROOF_RATE_MAX) {
      proofRateMap.set(key, entry);
      return reject('Terlalu banyak unggahan bukti untuk data ini. Tunggu beberapa menit lalu coba lagi.');
    }
    entry.attempts.push(now);
    proofRateMap.set(key, entry);
    req._proofGateKey = key;
    return next();
  };
}
function markProofAccepted(req) {
  const key = req._proofGateKey;
  if (!key) return;
  const entry = proofRateMap.get(key) || { attempts: [], cooldownUntil: 0 };
  entry.cooldownUntil = Date.now() + PROOF_COOLDOWN_MS;
  proofRateMap.set(key, entry);
}
function proofContentHash(req) {
  if (!req.file || !req.file.path) return '';
  try {
    return crypto.createHash('sha256')
      .update(fs.readFileSync(req.file.path)).digest('hex');
  } catch (_) { return ''; }
}
function isDuplicateProof(kind, id, hash) {
  if (!hash) return false;
  // Audit32: registry persisten lintas entitas (restart aman,
  // gambar sama untuk invoice/voucher/topup lain ditolak).
  try {
    // Audit34 T12: cek saja TANPA klaim (hash tidak terbakar
    // sebelum bukti tersimpan); klaim di markProofSeen.
    require('../services/moneyAudit34Service').ensureSchema34(db);
    const existing = db.prepare('SELECT * FROM proof_hash_registry WHERE proof_hash=?')
      .get(String(hash).trim().toLowerCase());
    if (existing && String(existing.status || 'claimed') !== 'released') {
      const same = String(existing.entity_type) === String(kind) &&
        String(existing.entity_id) === String(id);
      if (!same) return true;
    }
    if (existing && String(existing.entity_type) === String(kind) &&
        String(existing.entity_id) === String(id) &&
        String(existing.status || 'claimed') !== 'released') {
      // Unggah ulang entitas sama: duplikat hanya bila proof
      // sebelumnya masih pending; claimProofHash mencatat pertama.
      const key = `${kind}:${Number(id || 0)}:${hash}`;
      const seenAt = proofSeenMap.get(key);
      if (seenAt && (Date.now() - seenAt) < PROOF_DEDUPE_TTL_MS) return true;
      // Sesudah restart map kosong: anggap duplikat (sudah tercatat).
      proofSeenMap.set(key, Date.now());
      return true;
    }
    // Integrasi Audit34: klaim registry bisa gagal senyap (mis.
    // skema lama); peta memori tetap bukti duplikat entitas sama.
    if (!existing) {
      const key = `${kind}:${Number(id || 0)}:${hash}`;
      const seenAt = proofSeenMap.get(key);
      if (seenAt && (Date.now() - seenAt) < PROOF_DEDUPE_TTL_MS) return true;
    }
    return false;
  } catch (_) {
    const key = `${kind}:${Number(id || 0)}:${hash}`;
    const seenAt = proofSeenMap.get(key);
    return Boolean(seenAt && (Date.now() - seenAt) < PROOF_DEDUPE_TTL_MS);
  }
}
function markProofSeen(kind, id, hash) {
  if (!hash) return;
  pruneProofMaps(Date.now());
  proofSeenMap.set(`${kind}:${Number(id || 0)}:${hash}`, Date.now());
  try { require('../services/moneyAudit34Service').claimProofHashAfterStored(db,
    { hash, entityType: kind, entityId: id, proofStored: true }); } catch (_) {}
}

// parseMikhmonOnLogin dipindahkan ke utils/mikhmonParser.js (shared utility)
// Dipakai oleh route handler dan voucherCacheWarmer agar konsisten

function normalizeBuyerPhone(input) {
  const digits = String(input || '').replace(/\D/g, '');
  if (digits.length < 8) return '';
  if (digits.startsWith('0')) return '62' + digits.slice(1);
  if (digits.startsWith('62')) return digits;
  return '62' + digits;
}



function isEnabledFlag(v) {
  // Audit44 #2: satu definisi boolean legacy (ya/aktif/on/1).
  return require('../utils/backupSchedule').parseBooleanSetting(v, false);
}

function isGatewayConfigured(settings, gateway) {
  const g = String(gateway || '').trim().toLowerCase();
  if (!settings) return false;
  if (g === 'qris_static') {
    return (
      require('../utils/backupSchedule').parseBooleanSetting(settings.qris_static_enabled, true) &&
      Boolean(String(settings.qris_static_payload || settings.qris_string || settings.qris_payload || settings.qris_static_qr_url || '').trim())
    );
  }
  if (g === 'tripay') {
    return (
      isEnabledFlag(settings.tripay_enabled) &&
      String(settings.tripay_api_key || '').trim() &&
      String(settings.tripay_private_key || '').trim() &&
      String(settings.tripay_merchant_code || '').trim()
    );
  }
  if (g === 'midtrans') {
    return isEnabledFlag(settings.midtrans_enabled) && String(settings.midtrans_server_key || '').trim();
  }
  if (g === 'xendit') {
    // Sama paymentService: callback token kosong = jangan
    // tawarkan/buat link Xendit (callback lunas ditolak).
    return isEnabledFlag(settings.xendit_enabled) &&
      String(settings.xendit_api_key || '').trim() &&
      String(settings.xendit_callback_token || '').trim();
  }
  if (g === 'duitku') {
    return (
      isEnabledFlag(settings.duitku_enabled) &&
      String(settings.duitku_merchant_code || '').trim() &&
      String(settings.duitku_api_key || '').trim()
    );
  }
  return false;
}

function resolveConfiguredGateway(settings) {
  const def = String(settings?.default_gateway || 'tripay').trim().toLowerCase();
  const order = ['qris_static', 'tripay', 'midtrans', 'xendit', 'duitku'];
  if (isGatewayConfigured(settings, def)) return def;
  for (const g of order) {
    if (isGatewayConfigured(settings, g)) return g;
  }
  return null;
}

function resolveConfiguredGatewayForAmount(settings, amount) {
  const amt = Number(amount || 0) || 0;
  const min = {
    qris_static: 0,  // QRIS Static: minimal 0
    tripay: 0,
    midtrans: 10000,
    xendit: 1000,
    duitku: 1000
  };

  const def = String(settings?.default_gateway || 'tripay').trim().toLowerCase();
  
  // Priority order: default gateway dulu, kemudian fallback ke gateway lain
  const fallbackOrder = ['qris_static', 'tripay', 'xendit', 'duitku', 'midtrans'];

  const ok = (g) => {
    // QRIS Static check
    if (g === 'qris_static') {
      const enabled = isGatewayConfigured(settings, 'qris_static');
      if (!enabled) return false;
      const minAmt = min[g] ?? 0;
      return amt >= minAmt;
    }
    
    // Gateway lainnya
    if (!isGatewayConfigured(settings, g)) return false;
    const minAmt = min[g] ?? 0;
    return amt >= minAmt;
  };

  // Cek default gateway dulu
  if (ok(def)) return def;
  
  // Fallback ke gateway lain
  for (const g of fallbackOrder) {
    if (g === def) continue;  // Skip default, sudah dicek
    if (ok(g)) return g;
  }
  
  return null;
}

function tripayMethodCandidatesForAmount(tripayChannels, amount) {
  const amt = Number(amount || 0) || 0;
  const list = Array.isArray(tripayChannels) ? tripayChannels : [];

  const pickNum = (obj, keys) => {
    for (const k of keys) {
      const v = obj?.[k];
      if (v === undefined || v === null || v === '') continue;
      const n = Number(String(v).replace(/[^\d.]/g, ''));
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  };

  const candidates = [];
  for (const ch of list) {
    const code = String(ch?.code || '').toUpperCase();
    if (!code) continue;
    const minAmt = pickNum(ch, ['min_amount', 'minAmount', 'minimum_amount', 'minimumAmount', 'min', 'minimum']);
    const maxAmt = pickNum(ch, ['max_amount', 'maxAmount', 'maximum_amount', 'maximumAmount', 'max', 'maximum']);
    if (minAmt != null && amt < minAmt) continue;
    if (maxAmt != null && amt > maxAmt) continue;
    candidates.push(code);
  }
  return Array.from(new Set(candidates));
}

function getStaticQrisQrUrl(settings) {
  // QRIS statis nonaktif/belum terkonfigurasi tidak menampilkan QR
  // walau payload/URL lama masih tersimpan (audit18).
  if (!isGatewayConfigured(settings, 'qris_static')) return '';
  const url = String(settings?.qris_static_qr_url || '').trim();
  return url || '';
}

function normalizeQrisPayloadRaw(raw) {
  let s = String(raw || '').replace(/[\r\n\t]+/g, '').trim();
  const idx = s.indexOf('000201');
  if (idx > 0) s = s.slice(idx);
  const lastCrc = s.lastIndexOf('6304');
  if (lastCrc >= 0 && s.length >= lastCrc + 8) {
    s = s.slice(0, lastCrc + 8);
  }
  return s;
}

function getStaticQrisPayload(settings) {
  if (!isGatewayConfigured(settings, 'qris_static')) return '';
  return normalizeQrisPayloadRaw(settings?.qris_static_payload || settings?.qris_string || settings?.qris_payload || ''); // Audit45 integrasi alias QRIS
}

let qrisDecodedCache = { file: '', mtimeMs: 0, payload: '' };
async function tryDecodeQrisPayloadFromUploadedQr(settings) {
  const url = getStaticQrisQrUrl(settings);
  const match = url.match(/^\/uploads\/qris\/([^/?#]+)$/i);
  if (!match || !match[1]) return '';
  const safeName = path.basename(String(match[1]));
  const filePath = path.join(__dirname, '../public/uploads/qris', safeName);
  let st = null;
  try {
    st = await fs.promises.stat(filePath);
  } catch {
    return '';
  }
  if (qrisDecodedCache.file === safeName && qrisDecodedCache.mtimeMs === st.mtimeMs && qrisDecodedCache.payload) {
    return qrisDecodedCache.payload;
  }
  try {
    const buf = await fs.promises.readFile(filePath);
    const payload = await qrisUtil.decodeQrisPayloadFromBuffer(buf);
    if (!payload) return '';
    qrisDecodedCache = { file: safeName, mtimeMs: st.mtimeMs, payload };
    return payload;
  } catch {
    return '';
  }
}

async function getStaticQrisQrUrlForAmount(settings, amountUnique) {
  const amt = Math.max(0, Math.floor(Number(amountUnique || 0) || 0));
  if (!amt) return '';
  let payload = getStaticQrisPayload(settings);
  if (!payload) payload = await tryDecodeQrisPayloadFromUploadedQr(settings);
  if (payload) {
    try {
      const dynamic = qrisUtil.convertStaticQrisToDynamic(payload, amt);
      return await QRCode.toDataURL(dynamic, { errorCorrectionLevel: 'M', margin: 1, width: 320 });
    } catch (e) {
      const msg = String(e?.message || e || '');
      const head = payload.slice(0, 24);
      const tail = payload.slice(Math.max(0, payload.length - 24));
      logger.error(`[QRIS] Dynamic QR build failed: ${msg} (payload_len=${payload.length} head=${head} tail=${tail})`);
    }
  }
  return getStaticQrisQrUrl(settings);
}

function getFirstAdminWaDigits(settings) {
  const list = Array.isArray(settings?.whatsapp_admin_numbers) ? settings.whatsapp_admin_numbers : [];
  for (const p of list) {
    const digits = normalizeWaDigits(p);
    if (digits) return digits;
  }
  return '';
}

function getBaseUrl(req, settings) {
  const protocol = req.protocol;
  const host = req.get('host');
  const base = settings?.app_url ? String(settings.app_url) : `${protocol}://${host}`;
  return base.replace(/\/+$/, '');
}

function isQrisAmountAvailable(amount, opts = {}) {
  return uniqueCodeService.isQrisAmountAvailable(amount, opts);
}

router.get('/qris/static.jpg', async (req, res) => {
  const wantsHtml = () => String(req.get('accept') || '').toLowerCase().includes('text/html');
  const sendPretty = (status, title, detail) => {
    if (!wantsHtml()) return res.status(status).send(title);
    const baseUrl = getBaseUrl(req, getSettingsWithCache());
    const loginLink = `${baseUrl}/customer/login`;
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(status).send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,Segoe UI,Arial; margin:0; background:#0b1220; color:#e5e7eb} .wrap{max-width:520px;margin:0 auto;padding:24px} .card{background:#0f172a;border:1px solid rgba(148,163,184,.18);border-radius:14px;padding:18px} h1{font-size:18px;margin:0 0 8px} p{margin:0 0 12px;color:#cbd5e1;line-height:1.45} a{display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 14px;border-radius:10px}</style></head><body><div class="wrap"><div class="card"><h1>${title}</h1><p>${detail || ''}</p><a href="${loginLink}">Buka Portal Pelanggan</a></div></div></body></html>`);
  };
  try {
    const amount = Math.max(0, Math.floor(Number(req.query.amount || 0) || 0));
    if (!amount) return sendPretty(400, 'Nominal belum ada', 'Tambahkan parameter amount, contoh: ?amount=3948');
    const settings = getSettingsWithCache();

    let payload = getStaticQrisPayload(settings);
    if (!payload) payload = await tryDecodeQrisPayloadFromUploadedQr(settings);
    if (payload) {
      try {
        const jpg = await qrisUtil.buildDynamicQrisJpgBuffer(payload, amount);
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'no-store');
        return res.status(200).send(jpg);
      } catch (e) {
        const msg = String(e?.message || e || '');
        const head = payload.slice(0, 24);
        const tail = payload.slice(Math.max(0, payload.length - 24));
        logger.error(`[QRIS] Dynamic QR build failed: ${msg} (payload_len=${payload.length} head=${head} tail=${tail})`);
      }
    }

    const url = getStaticQrisQrUrl(settings);
    if (url) {
      const match = url.match(/^\/uploads\/qris\/([^/?#]+)$/i);
      if (match && match[1]) {
        const safeName = path.basename(match[1]);
        const filePath = path.join(__dirname, '../public/uploads/qris', safeName);
        try {
          await fs.promises.access(filePath, fs.constants.R_OK);
          return res.sendFile(filePath);
        } catch {}
      }
      return res.redirect(url);
    }

    return sendPretty(404, 'QRIS tidak ditemukan', 'QRIS belum diatur oleh admin atau payload QRIS tidak valid.');
  } catch {
    return sendPretty(404, 'QRIS tidak ditemukan', 'Gagal memuat QRIS.');
  }
});

function ensureInvoiceQrisUnique(inv, force = false) {
  return uniqueCodeService.ensureInvoiceQrisUnique(inv, force);
}

/**
 * Nominal bayar dashboard/cek publik: satu basis bayar-dulu
 * s.d. bulan depan sama QR gabungan (Februari di luar basis
 * terpisah). QR diterbitkan (ensure) hanya bila QRIS statis
 * memang dikonfigurasi, agar nominal tampil persis nominal QR;
 * selain itu basisTotal tampil dengan label +kode unik di view.
 */
function qrisPayableForCustomer(customerId, settings) {
  try {
    const configured = paymentSvc.isGatewayConfigured(settings, 'qris_static');
    return uniqueCodeService.basisPayableSummary(customerId,
      { ensure: configured });
  } catch (_) { return null; }
}

// Kanal pembayaran dashboard dari sumber yang sama untuk semua
// render dashboard (dashboard normal maupun sesudah change-tag):
// gateway terkonfigurasi yang sama, daftar yang sama. Ini hanya
// daftar tampil; logika buat transaksi/callback tidak disentuh.
async function dashboardPaymentChannels(settings) {
  const gateway = resolveConfiguredGateway(settings);
  if (gateway === 'qris_static') {
    return [{ code: 'QRIS_STATIC', name: 'QRIS (Nominal Unik)', group: 'QRIS', active: true }];
  }
  if (gateway === 'tripay') {
    try {
      return await paymentSvc.getTripayChannels();
    } catch {
      return [];
    }
  }
  if (gateway) {
    const base = [
      { code: 'QRIS', name: 'QRIS', group: 'QRIS', active: true },
      { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
      { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
      { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
      { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
      { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
    ];
    if (gateway === 'midtrans') return [{ code: 'SNAP', name: 'Semua Metode (Snap)', group: 'E-Wallet', active: true }, ...base];
    if (gateway === 'xendit') return [{ code: 'XENDIT', name: 'Semua Metode', group: 'E-Wallet', active: true }, ...base];
    if (gateway === 'duitku') return [{ code: 'DUITKU', name: 'Semua Metode', group: 'E-Wallet', active: true }, ...base];
  }
  return [];
}

// Locals dashboard LENGKAP satu sumber: dashboard normal dan
// render sesudah change-tag memakai persis kunci yang sama
// (isLoggedIn, tickets asli, paymentChannels asli, saldo asli,
// skala trafik) agar tidak ada render setengah kosong.
async function buildDashboardLocals({ profile, deviceData, loginId, settings, notif, devicePending }) {
  const invoices = profile ? billingSvc.getInvoicesByCustomerId(profile.id) : [];
  const tickets = profile
    ? withTicketEta(ticketSvc.getTicketsByCustomerId(profile.id), profile.id)
    : [];
  const customerBalance = profile ? getCustomerBalance(profile.id) : 0;
  const paymentChannels = await dashboardPaymentChannels(settings);

  // Skala gauge jujur: speed_down/up tersimpan Kbps. Bila paket belum
  // tercatat, skala 10 Mbps hanya sementara dan diberi label begitu.
  let trafficMaxDownMbps = 10;
  let trafficMaxUpMbps = 10;
  let trafficScaleDownKnown = false;
  let trafficScaleUpKnown = false;
  if (profile) {
    const downKbps = Number(profile.speed_down || 0);
    const upKbps = Number(profile.speed_up || 0);
    if (Number.isFinite(downKbps) && downKbps > 0) {
      trafficMaxDownMbps = Math.max(0.1, Math.round(downKbps / 10) / 100);
      trafficScaleDownKnown = true;
    }
    if (Number.isFinite(upKbps) && upKbps > 0) {
      trafficMaxUpMbps = Math.max(0.1, Math.round(upKbps / 10) / 100);
      trafficScaleUpKnown = true;
    }
  }

  return {
    customer: deviceData || fallbackCustomer(loginId),
    profile: profile || null,
    invoices: invoices || [],
    qrisPayable: profile ? qrisPayableForCustomer(profile.id, settings) : null,
    tickets: tickets || [],
    settings,
    paymentChannels,
    trafficMaxDownMbps,
    trafficMaxUpMbps,
    trafficScaleDownKnown,
    trafficScaleUpKnown,
    connectedUsers: deviceData ? deviceData.connectedUsers : [],
    customerBalance,
    isLoggedIn: true,
    showPPOB: false, // Digiflazz/PPOB dihapus Imam 2026-12-21
    notif: notif || null,
    devicePending: devicePending === true
  };
}

function ensureVoucherOrderQrisUnique(order, force = false) {
  return uniqueCodeService.ensureVoucherOrderQrisUnique(order, force);
}

function ensureTopupQrisUnique(topup, force = false) {
  return uniqueCodeService.ensureTopupQrisUnique(topup, force);
}

function qrisDefaultExpiresAtIso() {
  return new Date(Date.now() + uniqueCodeService.VOUCHER_ORDER_EXPIRY_MS).toISOString();
}

function resolvePaymentExpiresAt(gateway, result) {
  return paymentSvc.resolvePaymentExpiresAt(gateway, result);
}
function gatewayDefaultExpiresAtIso(gateway, nowMs) {
  return paymentSvc.gatewayDefaultExpiresAtIso(gateway, nowMs);
}

const pppoeTrafficSamples = new Map();
// Respons trafik cache 2 dtk + single-flight per pelanggan:
// polling 3 dtk tidak login MikroTik baru tiap kali.
const pppoeTrafficResponseCache = new Map();

function prunePppoeTrafficSamples(now) {
  const maxAgeMs = 3 * 60 * 1000;
  for (const [k, v] of pppoeTrafficSamples.entries()) {
    if (!v || !v.t || now - v.t > maxAgeMs) pppoeTrafficSamples.delete(k);
  }
}

function numField(obj, keys) {
  for (const k of keys) {
    const v = obj && (obj[k] ?? obj[String(k)]);
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function strField(obj, keys) {
  for (const k of keys) {
    const v = obj && (obj[k] ?? obj[String(k)]);
    const s = String(v || '').trim();
    if (s) return s;
  }
  return '';
}

async function invokeRouterOsMenuCommand(menu, command, args) {
  if (!menu) return null;
  if (typeof menu.call === 'function') return await menu.call(command, args);
  if (typeof menu.command === 'function') return await menu.command(command, args);
  if (typeof menu.run === 'function') return await menu.run(command, args);
  return null;
}

function maskPhoneForOtp(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return 'nomor WhatsApp terdaftar';
  return digits.slice(0, 4) + '••••' + digits.slice(-3);
}
function maskPhonePublic(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return digits ? '••••' : '';
  return digits.slice(0, 4) + '••••' + digits.slice(-3);
}
// Regenerasi ID sesi sesudah login pelanggan (anti session
// fixation) TANPA menendang peran lain di cookie bersama yang
// sama: kunci admin/kasir/seller/kolektor/teknisi + bahasa
// dipertahankan, identitas pelanggan lama diganti data baru.
function regenerateSession(req, data, cb) {
  const preserved = preservedRoleData(req.session, ['customer']);
  const done = () => {
    Object.assign(req.session, preserved, data || {});
    cb();
  };
  if (req.session && typeof req.session.regenerate === 'function') {
    req.session.regenerate((err) => { if (err) logger.warn('[Session] regenerate gagal: ' + err.message); done(); });
  } else done();
}
// OTP portal default AKTIF: BC tagihan menjanjikan OTP
// WhatsApp, jadi instalasi baru dan instalasi lama yang
// belum pernah menyetel login_otp_enabled dianggap aktif.
// Pilihan admin yang eksplisit mematikan (false/'false'/0/
// 'tidak') tetap dihormati, tidak ditimpa default ini.
function loginOtpEnabled(settings) {
  return require('../utils/backupSchedule')
    .parseBooleanSetting(settings.login_otp_enabled, true);
}
function settingsWithLoginOtpDefault(settings) {
  return { ...settings, login_otp_enabled: loginOtpEnabled(settings) };
}
function otpViewLocals(req, settings, extra = {}) {
  const pending = req.session && req.session.pending_login;
  const now = Date.now();
  return {
    error: null,
    info: null,
    settings,
    // Nomor utuh tidak pernah ke halaman OTP; yang tampil hanya
    // samaran dari isian pengguna sendiri / teks generik, bukan
    // nomor terdaftar hasil pencarian (oracle keberadaan akun).
    phone: '',
    maskedPhone: pending
      ? (pending.displayMasked || 'nomor WhatsApp terdaftar')
      : 'nomor WhatsApp terdaftar',
    otpExpiresIn: pending ? Math.max(0, Math.ceil((pending.expiry - now) / 1000)) : 0,
    resendIn: pending ? Math.max(0, Math.ceil(((pending.lastSentAt || now) + 60000 - now) / 1000)) : 0,
    ...extra
  };
}
// Samaran tampilan OTP hanya dari isian pengguna: nomor yang ia
// ketik sendiri boleh disamarkan; tag/PPPoE tidak membuka nomor
// WhatsApp terdaftar milik pelanggan itu.
function loginOtpDisplayMasked(input) {
  const raw = String(input || '').trim();
  if (/^\+?[\d\s.()/-]+$/.test(raw) && raw.replace(/\D/g, '').length >= 9) {
    return maskPhoneForOtp(raw);
  }
  return 'nomor WhatsApp terdaftar';
}
let loginOtpSenderOverride = null; // hanya tes lokal
function __setLoginOtpSenderForTest(fn) { loginOtpSenderOverride = fn; }
// Penjaga kirim OTP per nomor tujuan (audit putaran 22): sesi/IP
// baru tidak bisa membanjiri WhatsApp pelanggan dengan OTP.
// Jeda 60 detik antar kiriman, maks 5 kiriman/jam/nomor; selama
// jeda kode yang sudah terkirim tetap berlaku dan dipakai ulang
// sesi berikutnya, percobaan salah dihitung lintas sesi.
const LOGIN_OTP_SEND_GAP_MS = 60000;
const LOGIN_OTP_MAX_SENDS_PER_HOUR = 5;
const loginOtpGuard = new Map(); // digits -> {otp, expiry, lastSentAt, sentTimes[], attempts}
function __resetLoginOtpGuardForTest() { loginOtpGuard.clear(); }
function pruneLoginOtpGuard(now) {
  for (const [key, rec] of loginOtpGuard.entries()) {
    rec.sentTimes = (rec.sentTimes || []).filter((t) => now - t < 3600000);
    if (!rec.sentTimes.length && (!rec.expiry || rec.expiry <= now)) {
      loginOtpGuard.delete(key);
    }
  }
}
/**
 * Terbitkan OTP login untuk pelanggan yang BENAR-BENAR ditemukan.
 * Hasil {otp, expiry} = kode yang terkirim (atau masih berlaku);
 * {decoy:true} = tidak ada kode yang dikirim (jeda/batas/gagal
 * kirim/nomor tidak sah) dan pemanggil wajib menjawab generik
 * yang sama seperti data tidak ditemukan.
 */
async function issueLoginOtp(settings, customerPhone) {
  const key = normalizeWaDigits(customerPhone);
  if (!key) return { decoy: true };
  const now = Date.now();
  if (loginOtpGuard.size > 5000) pruneLoginOtpGuard(now);
  let rec = loginOtpGuard.get(key);
  if (rec) {
    rec.sentTimes = (rec.sentTimes || []).filter((t) => now - t < 3600000);
    if (now - (rec.lastSentAt || 0) < LOGIN_OTP_SEND_GAP_MS) {
      if (rec.otp && rec.expiry > now) return { otp: rec.otp, expiry: rec.expiry };
      return { decoy: true };
    }
    if (rec.sentTimes.length >= LOGIN_OTP_MAX_SENDS_PER_HOUR) {
      return { decoy: true };
    }
  } else {
    rec = { otp: null, expiry: 0, lastSentAt: 0, sentTimes: [], attempts: 0 };
    loginOtpGuard.set(key, rec);
  }
  const otp = String(crypto.randomInt(1000, 10000));
  // Percobaan kirim pun dicatat: gateway WA mati tidak boleh
  // dihantam berulang tanpa jeda dari sesi/IP berganti-ganti.
  rec.lastSentAt = now;
  rec.sentTimes.push(now);
  try {
    await sendLoginOtp(settings, customerPhone, otp);
  } catch (e) {
    logger.error(`[Login] Gagal kirim OTP via WhatsApp: ${e.message}`);
    // Audit 26 #2: uncertain = OTP mungkin sudah sampai;
    // simpan kodenya agar tetap bisa diverifikasi, jangan
    // membuat kode yang diterima pelanggan tidak berlaku.
    if (e && (e.code === 'WA_SEND_UNCERTAIN' || e.uncertain === true)) {
      rec.otp = otp;
      rec.expiry = now + 5 * 60 * 1000;
      rec.attempts = 0;
      return { otp: rec.otp, expiry: rec.expiry, uncertain: true };
    }
    if (rec.otp && rec.expiry > now) return { otp: rec.otp, expiry: rec.expiry };
    return { decoy: true };
  }
  rec.otp = otp;
  rec.expiry = now + 5 * 60 * 1000;
  rec.attempts = 0;
  logger.info('[Login] OTP dikirim via WhatsApp.');
  return { otp: rec.otp, expiry: rec.expiry };
}
async function sendLoginOtp(settings, phone, otp) {
  if (!require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) throw new Error('OTP WhatsApp sedang tidak tersedia. Silakan hubungi CS resmi.');
  if (loginOtpSenderOverride) return loginOtpSenderOverride(phone, otp, settings);
  const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
  if (whatsappStatus.connection !== 'open') throw new Error('Sistem WhatsApp sedang tidak aktif. Silakan hubungi CS resmi.');
  const msg = whatsappService.renderCustomerTemplateMessage(
    'whatsapp_otp_message',
    { nama: '', kode: otp, masa_berlaku: '5 menit' });
  const sent = await sendWA(phone, msg, { category: 'otp', recipientRole: 'customer', customerContext: 'otp' });
  if (!moneyPolicy.normalizeWaSendResult(sent).sent) throw new Error('Gagal mengirim kode OTP melalui WhatsApp. Pastikan nomor Anda terdaftar di WhatsApp.');
}

// Route: Syarat & Ketentuan (TOS)
router.get('/tos', (req, res) => {
  const settings = getSettingsWithCache();
  res.render('tos', { 
    settings, 
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    isLoggedIn: isCustomerLoggedIn(req) 
  });
});

// Route: Kebijakan Privasi
router.get('/privacy', (req, res) => {
  const settings = getSettingsWithCache();
  res.render('privacy', { 
    settings, 
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    isLoggedIn: isCustomerLoggedIn(req) 
  });
});

// Route: Kebijakan Refund (URL resmi, bukan 404 JSON)
router.get('/refund-policy', (req, res) => {
  return res.redirect(302, '/customer/tos#refund');
});

// Route: Tentang Kami
router.get('/about', (req, res) => {
  const settings = getSettingsWithCache();
  res.render('about', { 
    settings, 
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    isLoggedIn: isCustomerLoggedIn(req) 
  });
});

// Route: Kontak Support
router.get('/contact', (req, res) => {
  const settings = getSettingsWithCache();
  res.render('contact', { 
    settings, 
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    isLoggedIn: isCustomerLoggedIn(req) 
  });
});

const {
  findDeviceByTag,
  findDeviceByPppoe,
  getCustomerDeviceData,
  fallbackCustomer,
  updateSSID,
  updatePassword,
  requestReboot,
  normalizeWifiSsid,
  normalizeWifiPassword,
  wifiChangeDedupeKey,
  wifiPartialNote,
  updateCustomerTag
} = customerDevice;

router.get('/', (req, res) => {
  if (isCustomerLoggedIn(req)) {
    return res.redirect('/customer/dashboard');
  }
  return res.redirect('/customer/login');
});

router.get('/login', (req, res) => {
  // `next` aman (hanya /customer/...) disimpan di sesi agar
  // dihormati sesudah login/OTP walau form login tidak membawa
  // kolom next; next tidak aman dibuang, bukan diikuti.
  const loginNext = safeCustomerNextPath(req.query && req.query.next);
  if (isCustomerLoggedIn(req)) {
    return res.redirect(loginNext || '/customer/dashboard');
  }
  if (req.session) {
    if (loginNext) req.session.customer_login_next = loginNext;
    else if (req.query && req.query.next !== undefined) {
      delete req.session.customer_login_next;
    }
  }
  const settings = settingsWithLoginOtpDefault(getSettingsWithCache());
  const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
  res.render('login', { error: null, settings, packages, publicNetworkStatus: publicNetworkStatus(settings) });
});

// Cek tagihan publik: pencarian HANYA lewat POST dengan potongan
// nomor (>=9 digit, cocok suffix tunggal) atau username/tag persis.
// Tanpa cari nama bebas, tanpa daftar hasil. GET hanya menampilkan
// form atau hasil dari token sel bertanda tangan.
router.post('/check-billing', publicRateLimiter, (req, res) => {
  const settings = getSettingsWithCache();
  const secret = resolvePublicTokenSecret(settings);
  const query = String((req.body && (req.body.q || req.body.query)) || '').trim();
  const fail = () => res.redirect('/customer/check-billing?err=' +
    encodeURIComponent('Data tidak ditemukan. Masukkan potongan nomor WhatsApp (minimal 9 digit terakhir) atau username PPPoE persis.'));
  if (!query || query.length > 64) return fail();
  let customer = null;
  const digits = query.replace(/\D/g, '');
  const phoneLike = /^\+?[\d\s.()/-]+$/.test(query);
  try {
    if (phoneLike) {
      if (digits.length < 9) return fail();
      const suffix = moneyPolicy.normalizePhoneId(digits).slice(-9);
      const rows = db.prepare('SELECT id, phone FROM customers WHERE phone LIKE ?')
        .all('%' + suffix.slice(-6));
      const hits = rows.filter((r) =>
        moneyPolicy.normalizePhoneId(r.phone).endsWith(suffix));
      if (hits.length !== 1) return fail();
      customer = customerSvc.getCustomerById(hits[0].id);
    } else {
      if (query.length < 4 || /\s/.test(query)) return fail();
      const row = db.prepare(
        'SELECT id FROM customers WHERE LOWER(pppoe_username) = LOWER(?) OR LOWER(genieacs_tag) = LOWER(?) LIMIT 2'
      ).all(query, query);
      if (!row || row.length !== 1) return fail();
      customer = customerSvc.getCustomerById(row[0].id);
    }
  } catch (_) { return fail(); }
  if (!customer) return fail();
  const sel = signPublicToken(
    { checkBillingCustomerId: Number(customer.id), exp: Date.now() + 15 * 60 * 1000 },
    secret);
  return res.redirect('/customer/check-billing?sel=' + encodeURIComponent(sel));
});

router.get('/check-billing', publicRateLimiter, async (req, res) => {
  const settings = getSettingsWithCache();
  const query = '';
  let error = String(req.query.err || '').trim() || null;
  const info = String(req.query.info || '').trim() || null;
  const secret = resolvePublicTokenSecret(settings);

  let customer = null;
  let invoices = [];
  let unpaidInvoices = [];
  let invoiceTokens = {};
  let matches = [];
  let paymentChannels = [];

  const gateway = resolveConfiguredGateway(settings);
  if (gateway === 'qris_static') {
    // View sudah menampilkan radio QRIS statis sendiri; jangan dobel di sini.
    paymentChannels = [];
  } else if (gateway === 'tripay') {
    try {
      paymentChannels = await paymentSvc.getTripayChannels();
    } catch {
      paymentChannels = [];
    }
  } else if (gateway) {
    const base = [
      { code: 'QRIS', name: 'QRIS', group: 'QRIS', active: true },
      { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
      { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
      { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
      { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
      { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
    ];
    if (gateway === 'midtrans') paymentChannels = [{ code: 'SNAP', name: 'Semua Metode (Snap)', group: 'E-Wallet', active: true }, ...base];
    else if (gateway === 'xendit') paymentChannels = [{ code: 'XENDIT', name: 'Semua Metode', group: 'E-Wallet', active: true }, ...base];
    else if (gateway === 'duitku') paymentChannels = [{ code: 'DUITKU', name: 'Semua Metode', group: 'E-Wallet', active: true }, ...base];
  }

  // Pilihan dari hasil pencarian nama memakai token bertanda tangan,
  // bukan ID pelanggan mentah yang bisa ditebak berurutan.
  const selPayload = req.query.sel ? verifyPublicToken(String(req.query.sel), secret) : null;
  if (selPayload && Number(selPayload.checkBillingCustomerId) > 0) {
    customer = customerSvc.getCustomerById(Number(selPayload.checkBillingCustomerId)) || null;
  } else if (req.query.q) {
    error = error || 'Pencarian tagihan memakai form di halaman ini (POST). Masukkan potongan nomor WhatsApp atau username PPPoE persis.';
  }

  if (customer) {
    const lookup = customer.pppoe_username || customer.genieacs_tag || customer.phone || String(customer.id);
    invoices = billingSvc.getInvoicesByCustomerId(customer.id) || [];
    unpaidInvoices = invoices.filter(i => String(i.status || '').trim().toLowerCase() === 'unpaid');
    const exp = Date.now() + 15 * 60 * 1000;
    invoiceTokens = unpaidInvoices.reduce((acc, inv) => {
      acc[String(inv.id)] = signPublicToken(
        { invoiceId: Number(inv.id), customerId: Number(inv.customer_id), lookup, exp },
        secret
      );
      return acc;
    }, {});
    // Jangan kirim nomor WA/alamat utuh ke halaman publik.
    customer = {
      id: customer.id,
      name: customer.name,
      phone_masked: maskPhonePublic(customer.phone),
      package_name: customer.package_name || null
    };
    invoices = invoices.map((i) => ({ ...i, customer_phone: undefined, customer_address: undefined }));
    unpaidInvoices = unpaidInvoices.map((i) => ({ ...i, customer_phone: undefined, customer_address: undefined }));
  }

  res.render('public_check_billing', {
    settings,
    query,
    customer,
    qrisPayable: customer ? qrisPayableForCustomer(customer.id, settings) : null,
    invoices,
    unpaidInvoices,
    invoiceTokens,
    matches,
    paymentChannels,
    error,
    info
  });
});

// Simpan hasil query profile terakhir yang berhasil (last-known-good)
// Dipakai sebagai fallback jika MikroTik timeout/gagal sesaat
// Bukan cache permanen — hilang saat server restart
let _voucherLastGoodProfiles = null;

router.get('/voucher', publicRateLimiter, async (req, res) => {
  // Halaman voucher memuat kode voucher: hanya boleh dibingkai origin sendiri.
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Content-Security-Policy', "frame-ancestors 'self'");
  const settings = getSettingsWithCache();
  const error = String(req.query.err || '').trim() || null;
  const info = String(req.query.info || '').trim() || null;

  const getConfiguredVoucherPrice = (routerId, profileName) => {
    const rid = routerId === undefined ? null : routerId;
    const name = String(profileName || '').trim();
    if (!name) return null;
    try {
      // ── Cek voucher_packages ──────────────────
      const pkgRow = db.prepare(`
        SELECT price, validity
        FROM voucher_packages
        WHERE router_id IS ? AND profile_name = ? AND ${require('../utils/moneyStatus').moneyBooleanSql('is_active')}
        LIMIT 1
      `).get(rid, name);
      if (pkgRow) {
        const price = Number(pkgRow.price || 0) || 0;
        const validity = String(pkgRow.validity || '').trim();
        if (price > 0) return { price, validity };
      }

      return null;
    } catch {
      return null;
    }
  };

  /**
   * Ambil voucher profiles — LANGSUNG dari database lokal (voucher_batches).
   * Tidak perlu koneksi ke MikroTik. Instan < 1ms karena SQLite lokal.
   * Profile dengan nama 'default' difilter otomatis.
   */
  const getVoucherProfiles = async () => {
    try {
      // ── SUMBER UTAMA: voucher_packages di SQLite lokal ──────────────────
      const activePackages = db.prepare(`
        SELECT router_id, profile_name, price, validity
        FROM voucher_packages
        WHERE ${require('../utils/moneyStatus').moneyBooleanSql('is_active')}
          AND LOWER(TRIM(profile_name)) != 'default'
        ORDER BY price ASC
      `).all();

      if (activePackages.length > 0) {
        const profiles = activePackages.map(row => ({
          name: String(row.profile_name || '').trim(),
          price: Number(row.price || 0),
          validity: String(row.validity || '-').trim() || '-',
          router_id: row.router_id ?? null
        })).filter(p => p.name && p.price > 0);

        logger.info(`[Voucher] DB-first: ${profiles.length} profile dari voucher_packages`);
        if (profiles.length > 0) {
          _voucherLastGoodProfiles = profiles;
          return profiles;
        }
      }

      // ── FALLBACK 1: voucher_batches di SQLite lokal ──────────────────
      // Ambil profile unik dengan harga terbaru (id MAX per profile_name)
      // Filter: price > 0 dan bukan nama 'default'
      const dbRows = db.prepare(`
        SELECT router_id, profile_name, price, validity
        FROM voucher_batches
        WHERE price > 0
          AND LOWER(TRIM(profile_name)) != 'default'
        GROUP BY profile_name
        HAVING id = MAX(id)
        ORDER BY price ASC
      `).all();

      if (dbRows.length > 0) {
        // Fallback batch hanya profile yang belum pernah
        // dikonfigurasi di voucher_packages router itu: baris
        // Nonaktif (is_active=0) adalah keputusan admin mematikan
        // penjualan publik, bukan celah harga batch (audit19).
        const profiles = dbRows.map(row => ({
          name: String(row.profile_name || '').trim(),
          price: Number(row.price || 0),
          validity: String(row.validity || '-').trim() || '-',
          router_id: row.router_id ?? null
        })).filter(p => p.name && p.price > 0 &&
          !publicVoucherPackageState(db, p.router_id, p.name).configured);

        logger.info(`[Voucher] Fallback: ${profiles.length} profile dari voucher_batches`);

        if (profiles.length > 0) {
          _voucherLastGoodProfiles = profiles;
          return profiles;
        }
      }

      logger.warn('[Voucher] voucher_batches kosong atau tidak ada harga — coba last-known-good');

      // ── FALLBACK: last-known-good dari query sebelumnya ────────────────
      // Cache lama tidak boleh menampilkan lagi paket yang barusan
      // dinonaktifkan admin.
      if (_voucherLastGoodProfiles && _voucherLastGoodProfiles.length > 0) {
        const stillSellable = _voucherLastGoodProfiles.filter(p =>
          !publicVoucherPackageState(db, p.router_id ?? null, p.name).inactive);
        if (stillSellable.length > 0) return stillSellable;
        _voucherLastGoodProfiles = null;
      }

      // ── LAST RESORT: coba MikroTik dengan timeout singkat 3 detik ──────
      logger.warn('[Voucher] Fallback ke MikroTik (last resort)...');
      const mikrotikHost = settings.mikrotik_host;
      const mikrotikUser = settings.mikrotik_user;
      const mikrotikPassword = settings.mikrotik_password;
      if (!mikrotikHost || !mikrotikUser || !mikrotikPassword) return [];

      const routers = mikrotikService.getAllRouters().filter(r => r.is_active);
      const routerList = routers.length > 0 ? routers : [{ id: null, name: 'default' }];

      const mikrotikResults = await Promise.allSettled(
        routerList.map(r =>
          Promise.race([
            mikrotikService.getHotspotUserProfiles(r.id),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 3000))
          ])
        )
      );

      const bestByName = new Map();
      for (let i = 0; i < mikrotikResults.length; i++) {
        const result = mikrotikResults[i];
        if (result.status !== 'fulfilled' || !Array.isArray(result.value)) continue;
        for (const p of result.value) {
          const name = String(p?.name || '').trim();
          if (!name || name.toLowerCase() === 'default') continue;
          const meta = parseMikhmonOnLogin(String(p?.onLogin || p?.['on-login'] || ''));
          const price = Number(meta?.price || 0) || 0;
          const validity = String(meta?.validity || '').trim();
          if (price <= 0) continue;
          // Profile yang sudah dikonfigurasi (termasuk Nonaktif)
          // tidak dihidupkan lagi lewat harga MikroTik (audit19).
          if (publicVoucherPackageState(db, routerList[i].id ?? null, name).configured) continue;
          if (!bestByName.has(name) || price < Number(bestByName.get(name).price || 0)) {
            bestByName.set(name, { name, price, validity: validity || '-', router_id: routerList[i].id ?? null });
          }
        }
      }

      const fallback = Array.from(bestByName.values()).sort((a, b) => a.price - b.price);
      if (fallback.length > 0) _voucherLastGoodProfiles = fallback;
      logger.info(`[Voucher] MikroTik fallback: ${fallback.length} profile`);
      return fallback;

    } catch (e) {
      logger.error('[Voucher] Error getVoucherProfiles: ' + e.message);
      try {
        return (_voucherLastGoodProfiles || []).filter(p =>
          !publicVoucherPackageState(db, p.router_id ?? null, p.name).inactive);
      } catch (_) {
        return [];
      }
    }
  };


  const resolveVoucherGateway = () => {
    return resolveConfiguredGateway(settings);
  };

  // Cache untuk payment channels
  // Set PAYMENT_CACHE_DURATION = 0 untuk disable cache
  const PAYMENT_CACHE_KEY = 'voucher_payment_channels_cache';
  const PAYMENT_CACHE_DURATION = 60 * 1000; // 1 menit (payment channels jarang berubah)
  
  const getVoucherPaymentChannels = async () => {
    // Cek apakah ada gateway yang aktif
    const gateway = resolveVoucherGateway();
    if (!gateway || gateway === 'qris_static') {
      return [];
    }
    
    // Cek cache terlebih dahulu (skip jika PAYMENT_CACHE_DURATION = 0)
    const cacheKey = `${PAYMENT_CACHE_KEY}_${gateway}`;
    if (PAYMENT_CACHE_DURATION > 0) {
      const cached = global[cacheKey];
      if (cached && (Date.now() - cached.timestamp) < PAYMENT_CACHE_DURATION) {
        logger.debug('[Voucher] Using cached payment channels');
        return cached.data;
      }
    }
    
    let channels = [];
    
    if (gateway === 'tripay') {
      try {
        // Timeout 1.5 detik untuk Tripay (lebih agresif)
        channels = await Promise.race([
          paymentSvc.getTripayChannels(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 1500))
        ]);
      } catch (e) {
        logger.warn('[Voucher] Tripay channels fetch failed or timeout: ' + e.message);
        channels = [];
      }
    } else if (gateway === 'midtrans') {
      channels = [{ code: 'SNAP', name: 'Semua Metode (Snap)', group: 'E-Wallet', active: true }];
    } else if (gateway === 'xendit') {
      channels = [{ code: 'XENDIT', name: 'Semua Metode', group: 'E-Wallet', active: true }];
    } else if (gateway === 'duitku') {
      channels = [{ code: 'DUITKU', name: 'Semua Metode', group: 'E-Wallet', active: true }];
    } else {
      channels = [];
    }
    
    // Simpan ke cache (jika enabled)
    if (PAYMENT_CACHE_DURATION > 0) {
      global[cacheKey] = {
        data: channels,
        timestamp: Date.now()
      };
      logger.debug(`[Voucher] Cached ${channels.length} payment channels for ${PAYMENT_CACHE_DURATION/1000}s`);
    }
    
    return channels;
  };

  // OPTIMASI UTAMA: Parallel execution untuk profiles dan payment channels
  // Tidak perlu menunggu satu selesai baru eksekusi yang lain
  const [profiles, paymentChannels] = await Promise.all([
    getVoucherProfiles().catch(e => {
      logger.error('[Voucher] Error getting profiles: ' + e.message);
      return [];
    }),
    getVoucherPaymentChannels().catch(e => {
      logger.error('[Voucher] Error getting payment channels: ' + e.message);
      return [];
    })
  ]);

  let order = null;
  let orderToken = null;
  const orderId = require('../utils/moneyStatus').strictPositiveId44(req.query.order) ?? 0; // Audit46 #7
  if (orderId) {
    const secret = resolvePublicTokenSecret(settings);
    const payload = verifyPublicToken(req.query.t, secret);
    if (payload && Number(payload.voucherOrderId) === orderId) {
      order = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId) || null;
      orderToken = String(req.query.t || '') || null;
    }
  }

  const gateway = resolveVoucherGateway();

  res.render('public_voucher', {
    settings,
    gateway,
    profiles: (profiles || []).map(p => ({ ...p, validity_label: formatVoucherValidity(p.validity), duration_mismatch: voucherNameDurationMismatch(p.name, p.validity) })),
    paymentChannels,
    order: order ? { ...order, validity_label: formatVoucherValidity(order.validity),
      status_info: moneyPolicy.voucherOrderStatusInfo(order.status, order.updated_at) } : order,
    orderToken,
    error,
    info
  });
});

router.get('/voucher/qris/:orderId', async (req, res) => {
  const settings = getSettingsWithCache();
  const orderId = require('../utils/moneyStatus').strictPositiveId44(req.params.orderId) ?? 0; // Audit46 #7
  const secret = resolvePublicTokenSecret(settings);
  const payload = verifyPublicToken(req.query.t, secret);
  if (!payload || Number(payload.voucherOrderId) !== orderId) {
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Link voucher tidak valid atau sudah kadaluarsa'));
  }

  try {
    const order = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId);
    if (!order) throw new Error('Order tidak ditemukan');
    if (String(order.status || '').trim().toLowerCase() === 'fulfilled' && order.voucher_code) {
      return res.redirect('/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(String(req.query.t || '')));
    }
    if (String(order.status || '').trim().toLowerCase() !== 'pending') {
      return res.redirect('/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(String(req.query.t || '')));
    }
    // URL halaman QR tidak memindahkan order gateway online ke
    // jalur QRIS statis (audit18).
    if (!['qris_static', ''].includes(String(order.payment_gateway || '').toLowerCase())) {
      return res.redirect('/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(String(req.query.t || '')) + '&err=' + encodeURIComponent('Order ini memakai pembayaran online, bukan QRIS statis.'));
    }

    const { uniqueCode, amountUnique } = ensureVoucherOrderQrisUnique(order, false);
    const qrisQrUrl = await getStaticQrisQrUrlForAmount(settings, amountUnique);
    if (!qrisQrUrl) throw new Error('QRIS statis belum diatur oleh admin');
    const adminWaDigits = getFirstAdminWaDigits(settings);

    return res.render('qris_static', {
      settings,
      backUrl: '/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(String(req.query.t || '')),
      error: null,
      info: null,
      kind: 'voucher',
      invoiceId: Number(orderId),
      periodText: `${order.profile_name || ''}${order.validity ? ' • ' + formatVoucherValidity(order.validity) : ''}`,
      customerName: order.buyer_phone ? `WA: ${order.buyer_phone}` : 'Pembeli Voucher',
      amountUnique,
      uniqueCode,
      qrisQrUrl,
      helpText: 'Setelah transfer, sistem akan otomatis memproses voucher jika notifikasi masuk.',
      adminWaDigits,
      publicToken: String(req.query.t || ''),
      proofUrl: String(order.proof_url || ''),
      proofActionUrl: '/customer/voucher/proof/' + encodeURIComponent(String(orderId))
    });
  } catch (e) {
    return res.redirect('/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(String(req.query.t || '')) + '&err=' + encodeURIComponent(String(e?.message || e || 'Gagal')));
  }
});
// API endpoint untuk cek status voucher order (untuk auto-polling di halaman QRIS)
router.get('/voucher/status/:orderId', async (req, res) => {
  const settings = getSettingsWithCache();
  const orderId = require('../utils/moneyStatus').strictPositiveId44(req.params.orderId) ?? 0; // Audit46 #7
  const secret = resolvePublicTokenSecret(settings);
  const payload = verifyPublicToken(req.query.t, secret);

  if (!payload || Number(payload.voucherOrderId) !== orderId) {
    return res.status(403).json({ error: 'Forbidden', status: 'error' });
  }

  try {
    const order = db.prepare('SELECT id, status, voucher_code, updated_at FROM public_voucher_orders WHERE id = ?').get(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order tidak ditemukan', status: 'error' });
    }
    const info = moneyPolicy.voucherOrderStatusInfo(order.status, order.updated_at);
    return res.json({
      success: true,
      status: info.status,
      status_label: info.statusLabel,
      is_fulfilling: info.isFulfilling,
      fulfilling_stale: info.fulfillingStale,
      payment_received: info.paymentReceived,
      message: info.message,
      voucher_code: info.isFulfilled ? order.voucher_code : null
    });
  } catch (e) {
    logger.error(`[VOUCHER-STATUS] Error: ${e && e.message ? e.message : String(e)}`);
    return res.status(500).json({ error: 'Internal error', status: 'error' });
  }
});


// Lupa kode voucher: kirim ulang HANYA ke WhatsApp pembeli yang tercatat.
// Kode tidak pernah ditampilkan di web dari nomor saja (siapa pun bisa
// mengetik nomor orang lain), dan jawabannya selalu generik agar tidak
// membocorkan ada/tidaknya pesanan untuk nomor tersebut.
const _voucherForgotCooldown = new Map();
router.post('/voucher/forgot', publicRateLimiter, async (req, res) => {
  const generic = 'Jika nomor tersebut memiliki voucher yang sudah dibayar, kode voucher akan dikirim ulang ke WhatsApp nomor itu. Periksa WhatsApp Anda beberapa saat lagi.';
  const buyerPhone = normalizeBuyerPhone(req.body.buyer_phone);
  if (!buyerPhone || !/^62\d{8,13}$/.test(buyerPhone)) {
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Nomor WhatsApp tidak valid'));
  }
  try {
    const now = Date.now();
    const last = _voucherForgotCooldown.get(buyerPhone) || 0;
    if (now - last >= 5 * 60 * 1000) {
      _voucherForgotCooldown.set(buyerPhone, now);
      if (_voucherForgotCooldown.size > 5000) _voucherForgotCooldown.clear();
      const settings = getSettingsWithCache();
      const waOn = require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, true);
      const order = db.prepare(`
        SELECT * FROM public_voucher_orders
        WHERE buyer_phone = ? AND LOWER(TRIM(COALESCE(status,''))) = 'fulfilled' AND voucher_code IS NOT NULL AND voucher_code != ''
          AND created_at >= datetime('now', 'localtime', '-30 days')
        ORDER BY id DESC LIMIT 1
      `).get(buyerPhone);
      if (order && waOn) {
        const msg = require('../services/moneyAudit33Service').renderVoucherBuyerMessage({
          renderFn: whatsappService.renderCustomerTemplateMessage,
          paket: order.profile_name || '-', masaAktif: formatVoucherValidity(order.validity),
          kode: order.voucher_code, password: order.voucher_password || order.voucher_code,
          harga: Number(order.price) > 0 ? `Rp ${Number(order.price).toLocaleString('id-ID')}` : '',
          rincian: 'Kirim ulang voucher hotspot.' });
        const waRes = await require('../utils/voucherWaImage').sendVoucherWa(
          whatsappService.sendWhatsAppMessage, buyerPhone, msg,
          { category: 'payment', recipientRole: 'customer', customerName: '', customerContext: 'voucher' },
          { profile: order.profile_name, validity: formatVoucherValidity(order.validity),
            code: order.voucher_code, password: order.voucher_password || order.voucher_code,
            price: Number(order.price) > 0 ? `Rp ${Number(order.price).toLocaleString('id-ID')}` : '',
            priceNumber: Number(order.price || 0) });
        if (!waRes || waRes.sent !== true) throw new Error('WA voucher belum terkirim');
        try {
          db.prepare(`UPDATE public_voucher_orders SET wa_sent = 1, wa_sent_at = (NOW_LOCAL()), wa_error = '', updated_at = (NOW_LOCAL()) WHERE id = ?`).run(order.id);
        } catch (_) {}
      }
    }
  } catch (e) {
    // Tetap generik ke publik; detail hanya di log server.
    logger.warn('[VoucherForgot] gagal kirim ulang: ' + (e && e.message ? e.message : e));
  }
  return res.redirect('/customer/voucher?info=' + encodeURIComponent(generic));
});

router.post('/public/voucher/create-payment', publicRateLimiter, async (req, res) => {
  const settings = getSettingsWithCache();
  // Audit35 integrasi: order voucher publik = mutasi uang,
  // ditolak selama maintenance restore (sebelum order dibuat).
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembelian voucher publik');
  } catch (e) {
    return res.redirect('/customer/voucher?err=' +
      encodeURIComponent(e.message));
  }

  const buyerPhone = normalizeBuyerPhone(req.body.buyer_phone);
  const profileName = String(req.body.profile_name || '').trim();
  const tosChecked = req.body.tos === 'on' || req.body.tos === '1' || req.body.tos === true || req.body.tos === 'true';

  if (!buyerPhone) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Nomor WhatsApp tidak valid'));
  if (!profileName) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Pilih paket voucher terlebih dahulu'));
  if (!tosChecked) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Harap centang persetujuan Syarat & Ketentuan (TOS) untuk melanjutkan.'));

  const getConfiguredVoucherPrice = (routerId, profileName) => {
    const rid = routerId === undefined ? null : routerId;
    const name = String(profileName || '').trim();
    if (!name) return null;
    try {
      // ── Cek voucher_packages router+profile ini ──────────────
      // Baris Nonaktif (is_active=0) = admin mematikan penjualan
      // publik paket ini di router tersebut: tolak eksplisit,
      // harga batch/MikroTik TIDAK menghidupkannya lagi (audit19).
      const state = publicVoucherPackageState(db, rid, name);
      if (state.inactive) return { inactive: true };
      if (state.configured) {
        const price = Number(state.row.price || 0) || 0;
        const validity = String(state.row.validity || '').trim();
        if (price > 0) return { price, validity };
        // Sudah dikonfigurasi tetapi harga belum sah: fallback
        // batch hanya untuk yang belum pernah dikonfigurasi.
        return { configured: true };
      }

      // ── Fallback: voucher_batches (belum pernah konfigurasi) ──
      const row = db.prepare(`
        SELECT price, validity
        FROM voucher_batches
        WHERE router_id IS ? AND profile_name = ? AND price > 0
        ORDER BY id DESC
        LIMIT 1
      `).get(rid, name);
      if (!row) return null;
      const price = Number(row.price || 0) || 0;
      const validity = String(row.validity || '').trim();
      if (price <= 0) return null;
      return { price, validity };
    } catch {
      return null;
    }
  };

  // Audit32: harga/profile/validity hanya paket+router tujuan
  // fulfillment (Voucher terkunci), bukan router termurah semua
  // router dan bukan on-login MikroTik.
  let selected = null;
  let selectedRouterId = null;
  let sawInactivePackage = false;
  try { selectedRouterId = mikrotikService.lockedVoucherRouterId(null); }
  catch (_) { selectedRouterId = null; }
  try {
    const raw = await mikrotikService.getHotspotUserProfiles(selectedRouterId);
    const list = Array.isArray(raw) ? raw : [];
    const found = list.find(p => String(p?.name || '').trim() === profileName);
    if (found) {
      const activePkg = getConfiguredVoucherPrice(selectedRouterId ?? null, profileName);
      if (activePkg && activePkg.inactive) sawInactivePackage = true;
      else if (activePkg && Number(activePkg.price) > 0) {
        selected = { name: profileName, validity: String(activePkg.validity || '').trim(), price: Number(activePkg.price) };
      }
    }
  } catch (_) {}
  if (!selected && !sawInactivePackage) {
    // Fallback DB hanya router tujuan yang sama.
    try {
      const anyPkg = db.prepare(`
        SELECT price, validity, router_id FROM voucher_packages
        WHERE profile_name = ? AND router_id IS ? AND ${require('../utils/moneyStatus').moneyBooleanSql('is_active')} AND price > 0
        ORDER BY id ASC LIMIT 1`).get(profileName, selectedRouterId ?? null);
      if (anyPkg) {
        selected = { name: profileName, validity: String(anyPkg.validity || '').trim(), price: Number(anyPkg.price) };
      } else if (publicVoucherPackageState(db, null, profileName).inactive &&
          !publicVoucherPackageState(db, selectedRouterId ?? null, profileName).configured) {
        sawInactivePackage = true;
      } else if (!publicVoucherPackageState(db, selectedRouterId ?? null, profileName).configured) {
        const anyBatch = db.prepare(`
          SELECT price, validity FROM voucher_batches
          WHERE profile_name = ? AND router_id IS ? AND price > 0
          ORDER BY id DESC LIMIT 1`).get(profileName, selectedRouterId ?? null);
        if (anyBatch) selected = { name: profileName, validity: String(anyBatch.validity || '').trim(), price: Number(anyBatch.price) };
      } else if (publicVoucherPackageState(db, selectedRouterId ?? null, profileName).inactive ||
          publicVoucherPackageState(db, null, profileName).inactive) {
        sawInactivePackage = true;
      }
    } catch (err) { logger.error(`[Voucher] Fallback DB resolution error: ${err.message}`); }
  }
  if (!selected && sawInactivePackage) {
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Paket voucher ini sedang tidak aktif dan tidak dapat dibeli.'));
  }
  if (!selected) return res.redirect('/customer/voucher?err=' + encodeURIComponent('Profile voucher tidak ditemukan'));
  if (!Number.isInteger(selected.price) || selected.price <= 0 || selected.price > 100000000)
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Harga voucher tidak valid'));
  if (!selected.validity || selected.validity === '-' || !/^\d+[smhdw]$/i.test(selected.validity))
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Masa berlaku paket voucher belum diatur admin; pembelian ditahan agar tidak gagal sesudah bayar.'));

  // Order dicatat di MikroTik Voucher tujuannya; fallback lama yang
  // menunjuk PPPoE diarahkan ke Voucher utama, bukan dibuat di PPPoE.
  // Pagar akhir persis router tujuan order: pengalihan router
  // (legacy/PPPoE -> Voucher utama) atau penonaktifan sesaat
  // tidak boleh membuat order untuk paket Nonaktif di router
  // tujuan fulfillment-nya.
  try {
    if (publicVoucherPackageState(db, selectedRouterId ?? null, profileName).inactive) {
      return res.redirect('/customer/voucher?err=' + encodeURIComponent('Paket voucher ini sedang tidak aktif dan tidak dapat dibeli.'));
    }
  } catch (err) {
    logger.error(`[Voucher] Cek paket Nonaktif gagal: ${err.message}`);
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Paket voucher belum dapat diverifikasi. Coba lagi sebentar.'));
  }
  let orderId = null;
  try {
    // Audit33 R5: idempotency pembuatan order. Kunci dari form/
    // header dipakai persisten; tanpa kunci, klik dobel jendela
    // 2 menit nomor+paket+harga sama memakai order pending yang
    // sama, bukan dua order.
    require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db);
    const idemKeyRaw = String(req.body.idempotency_key || req.body.idempotencyKey ||
      req.get('idempotency-key') || '').trim().slice(0, 200);
    const idemKey = idemKeyRaw ? 'voucher-public:' + idemKeyRaw : '';
    const m34 = require('../services/moneyAudit34Service');
    m34.ensureSchema34(db);
    const fingerprint34 = m34.voucherOrderFingerprint({
      routerId: selectedRouterId, profileName: selected.name,
      price: Math.floor(selected.price), buyerPhone, validity: selected.validity || '' });
    let continueOrderId = null;
    const reuseExistingOrder = (existing) => {
      if (!existing) return false;
      const decision = m34.voucherOrderIdempotencyDecision(existing, fingerprint34);
      if (decision.action === 'conflict') {
        res.redirect('/customer/voucher?err=' + encodeURIComponent(decision.message));
        return true;
      }
      const secret0 = resolvePublicTokenSecret(settings);
      const token0 = signPublicToken({ voucherOrderId: existing.id, exp: Date.now() + 24 * 60 * 60 * 1000 }, secret0);
      if (decision.action === 'continue_pending') {
        if (existing.payment_link) { res.redirect(existing.payment_link); return true; }
        if (String(existing.payment_gateway || '') === 'qris_static') {
          res.redirect('/customer/voucher/qris/' + encodeURIComponent(String(existing.id)) + '?t=' + encodeURIComponent(token0));
          return true;
        }
        continueOrderId = Number(existing.id); return false; // lanjut buat link order sama
      }
      res.redirect('/customer/voucher?order=' + encodeURIComponent(String(existing.id)) +
        '&t=' + encodeURIComponent(token0) + '&info=' +
        encodeURIComponent(decision.message || 'Pesanan yang sama sudah dibuat; tidak dibuat dobel.'));
      return true;
    };
    if (idemKey) {
      const existing = db.prepare('SELECT * FROM public_voucher_orders WHERE idempotency_key=?').get(idemKey);
      if (existing && reuseExistingOrder(existing)) return;
    } else {
      const recent = db.prepare(`SELECT * FROM public_voucher_orders
        WHERE buyer_phone=? AND profile_name=? AND price=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
          AND created_at >= datetime((NOW_LOCAL()),'-2 minutes')
        ORDER BY id DESC LIMIT 1`).get(buyerPhone, selected.name, Math.floor(selected.price));
      if (recent && reuseExistingOrder(recent)) return;
    }
    if (continueOrderId) {
      orderId = continueOrderId;
    } else {
      let ins;
      try {
        ins = db.prepare(`
          INSERT INTO public_voucher_orders (router_id, profile_name, validity, price, buyer_phone, status, idempotency_key, idempotency_fingerprint)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
        `).run(selectedRouterId, selected.name, selected.validity || '', Math.floor(selected.price), buyerPhone, idemKey || null, fingerprint34);
      } catch (e) {
        if (idemKey && /unique|constraint/i.test(String(e.message || ''))) {
          const existing = db.prepare('SELECT * FROM public_voucher_orders WHERE idempotency_key=?').get(idemKey);
          if (existing && reuseExistingOrder(existing)) return;
          if (continueOrderId) { orderId = continueOrderId; }
          else throw e;
        } else throw e;
      }
      if (!orderId) orderId = Number(ins.lastInsertRowid);
    }

    const protocol = req.protocol;
    const host = req.get('host');
    const appUrl = settings.app_url || `${protocol}://${host}`;

    let method = String(req.body.method || 'QRIS').toUpperCase();
    const gateway = resolveConfiguredGatewayForAmount(settings, selected.price);
    // Jalur hanya dari gateway terkonfigurasi server; method
    // QRIS_STATIC dari klien tidak memaksa QR statis (audit18).
    const isQrisStaticMethod = gateway === 'qris_static';

    if (isQrisStaticMethod) {
      const hasStaticQris = !!(getStaticQrisQrUrl(settings) || getStaticQrisPayload(settings));
      if (!hasStaticQris) throw new Error('QRIS statis belum diatur oleh admin');

      const orderRow = db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(orderId);
      const { uniqueCode, amountUnique } = ensureVoucherOrderQrisUnique(orderRow, false);

      const secret = resolvePublicTokenSecret(settings);
      const token = signPublicToken({ voucherOrderId: orderId, exp: Date.now() + 24 * 60 * 60 * 1000 }, secret);

      db.prepare(`
        UPDATE public_voucher_orders SET
          payment_gateway = ?,
          payment_order_id = ?,
          payment_link = ?,
          payment_reference = ?,
          payment_payload = ?,
          payment_expires_at = ?,
          qris_unique_code = ?,
          qris_amount_unique = ?,
          qris_assigned_at = COALESCE(qris_assigned_at, (NOW_LOCAL())),
          updated_at = (NOW_LOCAL())
        WHERE id = ?
      `).run(
        'qris_static',
        '',
        '',
        '',
        null,
        qrisDefaultExpiresAtIso(),
        uniqueCode,
        amountUnique,
        orderId
      );

      return res.redirect('/customer/voucher/qris/' + encodeURIComponent(String(orderId)) + '?t=' + encodeURIComponent(token));
    }

    if (!gateway) throw new Error('Payment gateway belum dikonfigurasi atau nominal terlalu kecil untuk gateway aktif');
    let tripayChannels = null;
    let tripayCandidates = null;

    if (gateway === 'tripay') {
      try {
        tripayChannels = await paymentSvc.getTripayChannels();
        const allowedList = (tripayChannels || []).map(c => String(c?.code || '').toUpperCase()).filter(Boolean);
        tripayCandidates = tripayMethodCandidatesForAmount(tripayChannels, selected.price);
        if (!tripayCandidates || tripayCandidates.length === 0) tripayCandidates = allowedList;
        const allowed = new Set(tripayCandidates);
        if (!allowed.has(method)) method = tripayCandidates[0] || 'QRIS';
      } catch {
        method = 'QRIS';
      }
    } else if (gateway === 'midtrans') {
      const allowed = new Set(['SNAP', 'QRIS']);
      if (!allowed.has(method)) method = 'SNAP';
    } else if (gateway === 'xendit') {
      const allowed = new Set(['XENDIT', 'QRIS']);
      if (!allowed.has(method)) method = 'XENDIT';
    } else if (gateway === 'duitku') {
      const allowed = new Set(['DUITKU', 'QRIS']);
      if (!allowed.has(method)) method = 'DUITKU';
    }

    const invoiceLike = {
      id: orderId,
      amount: Math.floor(selected.price),
      item_name: `Voucher Hotspot ${selected.name} (${selected.validity})`,
      sku: `VOUCHER-${orderId}`
    };
    const buyer = { name: 'Pembeli Voucher', phone: buyerPhone, email: '' };

    const secret = resolvePublicTokenSecret(settings);
    const token = signPublicToken({ voucherOrderId: orderId, exp: Date.now() + 24 * 60 * 60 * 1000 }, secret);
    const returnPath = `/customer/voucher?order=${encodeURIComponent(String(orderId))}&t=${encodeURIComponent(token)}`;

    let result;
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(invoiceLike, buyer, method === 'SNAP' ? 'snap' : method, appUrl, { returnPath, orderPrefix: 'VOUCHER', callbackPath: '/customer/payment/callback' });
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(invoiceLike, buyer, method === 'XENDIT' ? 'xendit' : method, appUrl, { returnPath, orderPrefix: 'VOUCHER', description: invoiceLike.item_name, callbackPath: '/customer/payment/callback' });
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(invoiceLike, buyer, method === 'DUITKU' ? 'duitku' : method, appUrl, { returnPath, orderPrefix: 'VOUCHER', itemName: invoiceLike.item_name, callbackPath: '/customer/payment/callback' });
    } else {
      try {
        result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'VOUCHER', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
      } catch (e) {
        const msg = String(e?.message || e || '');
        const canRetry =
          (msg.includes('Payment channel is not enabled') || msg.includes('Minimum payment amount')) &&
          Array.isArray(tripayChannels) &&
          tripayChannels.length > 0;
        if (!canRetry) throw e;

        const pool = (tripayCandidates && tripayCandidates.length > 0)
          ? tripayCandidates
          : tripayMethodCandidatesForAmount(tripayChannels, selected.price);
        const fallback = (pool || []).filter(code => code && code !== method)[0];
        if (!fallback) throw e;

        method = fallback;
        result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'VOUCHER', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
      }
    }

    if (!result.success) throw new Error(result.message || 'Gagal membuat transaksi');

    const voucherExpires = resolvePaymentExpiresAt(gateway, result) || gatewayDefaultExpiresAtIso(gateway);
    db.prepare(`
      UPDATE public_voucher_orders SET
        payment_gateway = ?, payment_order_id = ?, payment_link = ?,
        payment_reference = ?, payment_payload = ?, payment_expires_at = ?,
        updated_at = (NOW_LOCAL())
      WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
    `).run(gateway, result.order_id || '', result.link || '', result.reference || '',
      result.payload ? JSON.stringify(result.payload) : null, voucherExpires, orderId);
    try { require('../services/moneyAudit32Service').recordPaymentLink(db, {
      entityType: 'voucher_order', entityId: orderId, orderId: result.order_id,
      gateway, method, link: result.link, expiresAt: voucherExpires }); } catch (_) {}

    return res.redirect(result.link);
  } catch (e) {
    logger.error('[PublicVoucher] Create payment error: ' + (e?.message || e));
    // Jangan tinggalkan order pending yatim bila pembayaran gagal dibuat.
    if (orderId) {
      const provenNo = paymentSvc.isGatewayNoTransactionError && paymentSvc.isGatewayNoTransactionError(e);
      if (provenNo) {
        try { db.prepare("UPDATE public_voucher_orders SET status='expired', updated_at=(NOW_LOCAL()) WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND (payment_link IS NULL OR payment_link = '')").run(orderId); } catch (_) {}
      } else {
        // Uncertain: order dipertahankan agar callback tidak unknown.
        try { require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
          kind: 'voucher_gateway_uncertain', entityType: 'voucher_order', entityId: orderId,
          reason: 'Pembuatan pembayaran voucher belum pasti (gateway timeout/ambigu); order pending dipertahankan untuk callback.',
          dedupeKey: 'voucher-gateway-uncertain:' + orderId }); } catch (_) {}
      }
    }
    return res.redirect('/customer/voucher?err=' + encodeURIComponent('Gagal membuat pembayaran. Silakan coba lagi.'));
  }
});

// ─── REGISTRATION / PENDAFTARAN ─────────────────────────────────────────────
router.get('/register', (req, res) => {
  const settings = getSettingsWithCache();
  const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
  const requested = String(req.query.package || req.query.package_id || '').trim().toLowerCase();
  const selected = packages.find(p => String(p.id) === requested || String(p.name || '').trim().toLowerCase() === requested);
  res.render('register', { error: null, success: null, settings, packages, selectedPackageId: selected ? selected.id : null, form: {} });
});

router.post('/register', registerRateLimiter, async (req, res) => {
  const settings = getSettingsWithCache();
  const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
  const form = {
    name: String(req.body.name || '').trim(),
    phone: String(req.body.phone || '').trim(),
    email: String(req.body.email || '').trim(),
    birth_date: String(req.body.birth_date || '').trim(),
    address: String(req.body.address || '').trim(),
    package_id: String(req.body.package_id || '').trim(),
    lat: String(req.body.lat || '').trim(),
    lng: String(req.body.lng || '').trim()
  };
  const { name, email, birth_date, address, package_id, lat, lng } = form;
  let phone = form.phone;

  try {
    if (!name || !phone || !email || !birth_date || !address || !package_id || !lat || !lng) {
      throw new Error('Semua kolom wajib diisi dengan benar, termasuk email, tanggal lahir, dan lokasi di peta.');
    }
    if (name.length < 3) throw new Error('Nama lengkap minimal 3 karakter.');
    if (address.length < 10) throw new Error('Alamat pemasangan terlalu singkat. Sertakan RT/RW, desa, dan kecamatan.');
    // Telepon Indonesia: 08..., 628..., atau +628... (9-15 digit total).
    const phoneDigits = phone.replace(/[\s.()-]/g, '');
    if (!/^(\+62|62|0)8\d{7,12}$/.test(phoneDigits)) {
      throw new Error('Nomor WhatsApp tidak valid. Contoh yang benar: 081234567890.');
    }
    phone = phoneDigits.startsWith('+62') ? '0' + phoneDigits.slice(3)
      : phoneDigits.startsWith('62') ? '0' + phoneDigits.slice(2)
      : phoneDigits;
    form.phone = phone;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Email tidak valid.');
    const bd = new Date(birth_date + 'T00:00:00');
    const age = (Date.now() - bd.getTime()) / (365.25*24*3600*1000);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birth_date) || isNaN(bd) || bd.getFullYear()!==Number(birth_date.slice(0,4)) || bd.getMonth()+1!==Number(birth_date.slice(5,7)) || bd.getDate()!==Number(birth_date.slice(8,10)) || age < 5 || age > 120) throw new Error('Tanggal lahir tidak valid.');
    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90 ||
        !Number.isFinite(lngNum) || lngNum < -180 || lngNum > 180 ||
        (latNum === 0 && lngNum === 0)) {
      throw new Error('Koordinat lokasi tidak valid. Pilih titik lokasi di peta atau gunakan tombol GPS.');
    }
    const chosenPackage = packages.find(p => String(p.id) === String(package_id));
    if (!chosenPackage) throw new Error('Paket yang dipilih tidak tersedia. Silakan pilih paket aktif.');
    // Duplikat: nomor WA / email yang sama tidak boleh mendaftar berkali-kali.
    const wantedDigits = normalizeWaDigits(phone);
    const dupRows = db.prepare('SELECT phone, email FROM customers WHERE phone LIKE ? OR lower(email) = lower(?)')
      .all(`%${wantedDigits.slice(-9)}`, email);
    const isDup = dupRows.some((r) =>
      normalizeWaDigits(r.phone) === wantedDigits ||
      String(r.email || '').trim().toLowerCase() === email.toLowerCase());
    if (isDup) {
      throw new Error('Nomor WhatsApp atau email ini sudah terdaftar. Bila ini nomor Anda, silakan login atau hubungi CS resmi.');
    }

    // Buat pelanggan dengan status inactive (menunggu survei/pemasangan)
    customerSvc.createCustomer({
      name,
      phone,
      email,
      birth_date,
      address,
      package_id,
      lat: String(lat || '').trim(),
      lng: String(lng || '').trim(),
      status: 'inactive',
      notes: 'Pendaftar Baru via Online'
    });

    // Pendaftaran baru (Imam 23 Des): WA admin + WA pendaftar +
    // Telegram + aplikasi, satu pintu antrean + waGuard.
    try {
      const selectedPkg = packages.find(p => p.id.toString() === package_id.toString());
      const pkgName = selectedPkg ? selectedPkg.name : 'Tidak diketahui';
      const latStr = String(lat || '').trim();
      const lngStr = String(lng || '').trim();
      const mapLine = (latStr && lngStr) ? `\n🗺️ *Lokasi:* https://maps.google.com/?q=${encodeURIComponent(latStr)},${encodeURIComponent(lngStr)}` : '';
      let newCustomerId = '';
      try {
        const row = db.prepare('SELECT id FROM customers WHERE phone = ? ORDER BY id DESC LIMIT 1').get(phone);
        if (row) newCustomerId = row.id;
      } catch (_) {}
      require('../services/adminNotifyService').notify({
        dedupeKey: newCustomerId ? `customer_new:${newCustomerId}` : `customer_new:register:${normalizeWaDigits(phone)}`,
        type: 'customer_new', severity: 'info', immediate: true,
        title: `🆕 Pendaftaran baru: ${name}`,
        body: `${name} (${phone}) paket ${pkgName}, alamat ${address}. Perlu survei.`,
        speech: `Pendaftaran pelanggan baru. ${name}. Perlu survei.`,
        telegramText: `🔔 *PENDAFTARAN BARU - PERLU SURVEI*\n\nAda calon pelanggan baru yang mendaftar via web:\n\n👤 *Nama:* ${name}\n📞 *WA:* ${phone}\n📍 *Alamat:* ${address}\n📦 *Paket:* ${pkgName}${mapLine}\n\nSilakan cek di panel Admin, koordinasi jadwal survei teknisi.`,
        payload: { customerId: newCustomerId || null }
      });
      try {
        require('../services/techWaNotifyService').notifyNewRegistration({
          customerId: newCustomerId || null, name, phone, address,
          packageName: pkgName, lat: latStr, lng: lngStr });
      } catch (_) {}
    } catch (_) {}

    res.render('register', { error: null, success: 'Pendaftaran berhasil! Tim kami akan segera menghubungi Anda melalui WhatsApp.', settings, packages, selectedPackageId: package_id || null, form: {} });
  } catch (err) {
    res.render('register', { error: err.message, success: null, settings, packages, selectedPackageId: package_id || null, form });
  }
});

router.post('/login', loginRateLimiter, async (req, res) => {
  const phone = String((req.body && req.body.phone) || '').trim();
  // Tujuan sesudah login dari body/query/sesi, hanya path
  // /customer/... internal yang aman (lihat safeCustomerNextPath).
  const loginNext = customerLoginNextFromReq(req);
  const settings = settingsWithLoginOtpDefault(getSettingsWithCache());
  const startTime = Date.now();
  const renderLoginError = (error) => {
    const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
    return res.render('login', {
      error, settings, packages,
      publicNetworkStatus: publicNetworkStatus(settings)
    });
  };
  // Pesan generik yang sama untuk ID angka mentah, nomor/tag/PPPoE
  // tidak ditemukan, dan bentuk tidak sah: tidak membedakan mana
  // yang terdaftar (audit putaran 22).
  const GENERIC_LOGIN_ERROR =
    'ID/No. WhatsApp belum dapat diverifikasi. Periksa kembali, atau hubungi CS resmi bila nomor berubah.';

  let device = null;
  let pppoeUsername = null;
  let customerPhone = phone;

  // 1. Cari pelanggan HANYA lewat nomor WhatsApp / tag / username
  //    PPPoE persis seperti cek tagihan publik. ID numerik mentah
  //    (enumerasi berurutan), MAC, dan perangkat ACS tanpa baris
  //    pelanggan tidak pernah menjadi sesi/OTP.
  let customer = null;
  try {
    customer = phone ? customerSvc.findCustomerByAny(phone, { publicLogin: true }) : null;
  } catch (_) { customer = null; }

  if (customer) {
    logger.info(`[Login] Pelanggan ditemukan di DB (customerId=${customer.id || '-'}, pppoe=${customer.pppoe_username || '-'}).`);
    customerPhone = customer.phone || phone;
    pppoeUsername = customer.pppoe_username || null;

    // Prioritas: PPPoE username > genieacs_tag > mac_address > phone
    const searchTokens = [
      customer.pppoe_username,
      customer.genieacs_tag,
      customer.mac_address,
      customer.phone
    ].filter(Boolean);

    // Cari secara paralel dengan timeout 4.0s agar tidak menggantung jika GenieACS offline/lambat
    const acsSearchPromise = (async () => {
      const results = await Promise.allSettled(searchTokens.map(async (token) => {
        let d = await customerDevice.resolveDeviceToken(token,
          { expectedCustomerId: customer.id });
        if (d && !customerDevice.assessDeviceOwnership(d, customer.id).ok) d = null;
        if (!d) {
          const variants = await customerDevice.findDeviceWithTagVariants(token);
          if (variants && customerDevice
              .assessDeviceOwnership(variants.device, customer.id).ok) {
            d = variants.device;
          }
        }
        return d;
      }));
      return results.find(r => r.status === 'fulfilled' && r.value !== null)?.value || null;
    })();

    device = await Promise.race([
      acsSearchPromise,
      new Promise(resolve => setTimeout(() => resolve(null), 4000))
    ]);

    if (device) {
      logger.info('[Login] Perangkat terdeteksi di GenieACS (matched).');
      if (!pppoeUsername && device.pppoeUsername) {
        pppoeUsername = device.pppoeUsername;
        logger.info(`[Login] PPPoE username dari device: ${pppoeUsername}`);
      }
    } else {
      // Fallback varian tag hanya untuk pelanggan yang sudah sah
      // ditemukan; input mentah tidak dicari ke ACS sendirian.
      try {
        const directResult = await Promise.race([
          customerDevice.findDeviceWithTagVariants(phone),
          new Promise(resolve => setTimeout(() => resolve(null), 1500))
        ]);
        if (directResult && directResult.device && customerDevice
            .assessDeviceOwnership(directResult.device, customer.id).ok) {
          device = directResult.device;
          if (device.pppoeUsername && !pppoeUsername) {
            pppoeUsername = device.pppoeUsername;
          }
          logger.info('[Login] Perangkat ditemukan secara langsung di GenieACS (fallback).');
        }
      } catch (e) {}
    }
    if (!device) {
      logger.warn('[Login] Login dilanjutkan tanpa data ONU (device tidak ditemukan).');
    }
  }

  const loginTime = Date.now() - startTime;
  logger.info(`[Login] Proses login selesai dalam ${loginTime}ms`);

  // --- OTP LOGIC ---
  // Respons generik: ditemukan/tidak, ID angka, jeda/batas kirim,
  // dan gagal kirim semuanya berakhir di halaman OTP yang sama.
  // OTP hanya benar-benar dikirim ke nomor pelanggan yang sah dan
  // lolos penjaga anti-spam per nomor tujuan.
  // Audit45 #6: 'false'/'tidak'/'0' string TIDAK menghidupkan OTP;
  // satu definisi boolean settings (parseBooleanSetting pusat).
  // Default belum-disetel = AKTIF (loginOtpEnabled); WA mati
  // tidak membuka bypass login langsung — pelanggan diarahkan
  // ke CS resmi di bawah, admin bisa mematikan OTP eksplisit
  // di Pengaturan bila WA lama mati.
  if (loginOtpEnabled(settings)) {
    if (!require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
      // Keadaan global, sama untuk semua isian: jujur tanpa oracle.
      return renderLoginError('OTP WhatsApp sedang tidak tersedia. Silakan hubungi CS resmi.');
    }
    const now = Date.now();
    let issued = { decoy: true };
    const sharedCustomers = !customer ? customerSvc.findCustomersBySharedPhone(phone) : [];
    if (sharedCustomers.length > 1) { customerPhone = sharedCustomers[0].phone || phone; issued = await issueLoginOtp(settings, customerPhone); }
    else if (customer) issued = await issueLoginOtp(settings, customerPhone);
    if (!customer) {
      auditTrail.logLoginFailed({ portal: 'customer', username: phone, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'id_tidak_ditemukan', throttleMs: 60000 });
    }
    req.session.pending_login = {
      phone: (customer || sharedCustomers.length > 1) ? customerPhone : '',
      customerId: customer ? customer.id : null,
      sharedCustomerIds: sharedCustomers.length > 1 ? sharedCustomers.map(c=>c.id) : null,
      pppoeUsername: customer ? pppoeUsername : null,
      // Umpan: kode acak yang tidak pernah dikirim dan tidak
      // pernah sah diverifikasi (lihat pending.decoy).
      otp: issued.decoy ? String(crypto.randomInt(1000, 10000)) : issued.otp,
      decoy: !!issued.decoy,
      displayMasked: loginOtpDisplayMasked(phone),
      expiry: issued.decoy ? now + 5 * 60 * 1000 : issued.expiry,
      attempts: 0,
      resendCount: 0,
      lastSentAt: now,
      // Tujuan aman sesudah OTP/choose berhasil (sudah disaring).
      next: loginNext
    };
    return res.redirect('/customer/login-otp');
  }

  // --- DIRECT LOGIN (OTP mati, desain PIN/sesi Imam dipertahankan) ---
  if (!customer) {
    logger.warn('[Login] Gagal: pelanggan tidak ditemukan.');
    auditTrail.logLoginFailed({ portal: 'customer', username: phone, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'id_tidak_ditemukan', throttleMs: 60000 });
    return renderLoginError(GENERIC_LOGIN_ERROR);
  }
  logger.info('[Login] Login direct berhasil.');
  return regenerateSession(req, {
    phone: customerPhone, pppoe_username: pppoeUsername,
    customerId: customer.id,
    customerCredV: sessionCredentialStamp('customer', customer.id)
  }, () => {
    return res.redirect(postLoginRedirectTarget(customer, loginNext));
  });
});

router.get('/login-otp', (req, res) => {
  const settings = getSettingsWithCache();
  if (!req.session.pending_login) return res.redirect('/customer/login');
  res.render('login_otp', otpViewLocals(req, settings));
});

router.post('/login-otp/resend', otpResendRateLimiter, async (req, res) => {
  const settings = getSettingsWithCache();
  const pending = req.session.pending_login;
  if (!pending) return res.redirect('/customer/login');
  const now = Date.now();
  if (!(now <= pending.expiry)) {
    delete req.session.pending_login;
    const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
    return res.render('login', { error: 'Kode OTP telah kadaluarsa. Silakan login kembali.', settings: settingsWithLoginOtpDefault(settings), packages, publicNetworkStatus: publicNetworkStatus(settings) });
  }
  if (now < (pending.lastSentAt || 0) + 60000) {
    return res.render('login_otp', otpViewLocals(req, settings, { error: 'Tunggu sebentar sebelum meminta kode baru.' }));
  }
  if ((pending.resendCount || 0) >= 3) {
    return res.render('login_otp', otpViewLocals(req, settings, { error: 'Batas kirim ulang tercapai. Silakan login kembali atau hubungi CS resmi.' }));
  }
  // Kirim ulang yang benar-benar jalan mencabut status
  // verifiedShared: pilihan akun bersama tidak boleh dipakai
  // lagi dari OTP lama; wajib verifikasi kode baru dulu.
  delete pending.verifiedShared;
  // Generik untuk umpan maupun asli: jeda/batas per nomor dan
  // gagal kirim tidak dibedakan dari kiriman berhasil.
  pending.resendCount = (pending.resendCount || 0) + 1;
  pending.lastSentAt = now;
  pending.attempts = 0;
  if (!pending.decoy && pending.phone) {
    const issued = await issueLoginOtp(settings, pending.phone);
    if (issued.decoy) {
      pending.decoy = true;
      pending.otp = String(crypto.randomInt(1000, 10000));
      pending.expiry = now + 5 * 60 * 1000;
    } else {
      pending.otp = issued.otp;
      pending.expiry = issued.expiry;
    }
  } else {
    pending.otp = String(crypto.randomInt(1000, 10000));
    pending.expiry = now + 5 * 60 * 1000;
  }
  return res.render('login_otp', otpViewLocals(req, settings, {
    info: 'Jika data terdaftar, kode OTP baru dikirim via WhatsApp.'
  }));
});

router.post('/login-otp/choose', otpVerifyRateLimiter, (req, res) => {
  const pending = req.session.pending_login;
  if (!pending || !pending.verifiedShared || !Array.isArray(pending.sharedCustomerIds)) return res.redirect('/customer/login');
  // Pilihan akun bersama hanya sah selama OTP yang
  // memverifikasinya belum kedaluwarsa (sama batas POST
  // /login-otp); lewat itu wajib login + OTP ulang.
  if (!(Date.now() <= pending.expiry)) {
    auditTrail.logLoginFailed({ portal: 'customer', username: pending.phone, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'otp_kedaluwarsa', throttleMs: 60000 });
    delete req.session.pending_login;
    const settings = getSettingsWithCache();
    const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
    return res.render('login', { error: 'Kode OTP telah kadaluarsa. Silakan login kembali.', settings: settingsWithLoginOtpDefault(settings), packages, publicNetworkStatus: publicNetworkStatus(settings) });
  }
  const chosenId = Number(req.body && req.body.customerId);
  if (!pending.sharedCustomerIds.map(Number).includes(chosenId)) return res.redirect('/customer/login');
  const cust = customerSvc.getCustomerById(chosenId);
  if (!cust || normalizeWaDigits(cust.phone) !== normalizeWaDigits(pending.phone)) return res.redirect('/customer/login');
  const loginNext = safeCustomerNextPath(pending.next) || customerLoginNextFromReq(req);
  delete req.session.pending_login;
  return regenerateSession(req, { phone: cust.phone, pppoe_username: cust.pppoe_username || null, customerId: cust.id, customerCredV: sessionCredentialStamp('customer', cust.id) }, () => {
    return res.redirect(postLoginRedirectTarget(cust, loginNext));
  });
});
router.post('/login-otp', otpVerifyRateLimiter, (req, res) => {
  const otp = String((req.body && req.body.otp) || '').trim();
  const settings = getSettingsWithCache();
  const pending = req.session.pending_login;
  if (!pending) return res.redirect('/customer/login');
  if (!(Date.now() <= pending.expiry)) {
    auditTrail.logLoginFailed({ portal: 'customer', username: pending.phone, ip: req.ip, userAgent: req.headers['user-agent'], reason: 'otp_kedaluwarsa', throttleMs: 60000 });
    delete req.session.pending_login;
    const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
    return res.render('login', { error: 'Kode OTP telah kadaluarsa. Silakan login kembali.', settings: settingsWithLoginOtpDefault(settings), packages, publicNetworkStatus: publicNetworkStatus(settings) });
  }
  const expected = Buffer.from(String(pending.otp || ''));
  const given = Buffer.from(otp);
  // Umpan tidak pernah sah, termasuk bila tebakan kebetulan sama
  // dengan kode acak yang tidak pernah dikirim itu. Kode asli pun
  // hanya sah selama catatan penjaga masih memegang kode yang
  // sama: sesudah dipakai/dihanguskan, sesi lain yang memegang
  // salinan kode lama tidak bisa memakainya lagi.
  const guardRecNow = (!pending.decoy && pending.phone)
    ? loginOtpGuard.get(normalizeWaDigits(pending.phone)) : null;
  const valid = !pending.decoy && !!pending.phone &&
    !!guardRecNow && guardRecNow.otp === pending.otp &&
    guardRecNow.expiry > Date.now() &&
    expected.length === given.length && crypto.timingSafeEqual(expected, given);
  if (valid) {
    const verifiedPhone = pending.phone;
    if (Array.isArray(pending.sharedCustomerIds) && pending.sharedCustomerIds.length > 1 && !pending.verifiedShared) { pending.verifiedShared = true; const guardRec0 = loginOtpGuard.get(normalizeWaDigits(verifiedPhone)); if (guardRec0) { guardRec0.otp = null; guardRec0.expiry = 0; } const choices = pending.sharedCustomerIds.map(id=>customerSvc.getCustomerById(id)).filter(c=>c && normalizeWaDigits(c.phone)===normalizeWaDigits(verifiedPhone)).map(c=>({id:c.id,name:c.name,pppoe:c.pppoe_username||''})); return res.render('login_otp', otpViewLocals(req, settings, { choices, info:'Nomor ini dipakai beberapa pelanggan. Pilih akun Kakak:' })); }
    const verifiedPppoe = pending.pppoeUsername;
    const custAfterOtp = pending.customerId
      ? customerSvc.getCustomerById(pending.customerId)
      : customerSvc.findCustomerByAny(verifiedPhone, { allowNumericId: false, allowMac: false });
    if (!custAfterOtp ||
        normalizeWaDigits(custAfterOtp.phone) !== normalizeWaDigits(verifiedPhone)) {
      // Nomor berubah sesudah OTP dikirim: kode ke nomor lama
      // tidak menjadi sesi baris pelanggan yang sekarang.
      delete req.session.pending_login;
      const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
      return res.render('login', { error: 'Kode OTP salah. Silakan login kembali.', settings: settingsWithLoginOtpDefault(settings), packages, publicNetworkStatus: publicNetworkStatus(settings) });
    }
    logger.info('[Login] OTP berhasil diverifikasi.');
    // Kode sekali pakai: hanguskan di penjaga agar sesi lain yang
    // memegang kode sama tidak bisa memakainya lagi.
    const guardRec = loginOtpGuard.get(normalizeWaDigits(verifiedPhone));
    if (guardRec) { guardRec.otp = null; guardRec.expiry = 0; guardRec.attempts = 0; }
    const loginNext = safeCustomerNextPath(pending.next) || customerLoginNextFromReq(req);
    return regenerateSession(req, {
      phone: custAfterOtp.phone || verifiedPhone,
      pppoe_username: verifiedPppoe,
      customerId: custAfterOtp.id,
      customerCredV: sessionCredentialStamp('customer', custAfterOtp.id)
    }, () => {
      return res.redirect(postLoginRedirectTarget(custAfterOtp, loginNext));
    });
  }
  pending.attempts = (pending.attempts || 0) + 1;
  // Percobaan salah kode asli dihitung lintas sesi: sesi baru
  // tidak memberi jatah tebak 4 digit tambahan.
  let guardAttempts = 0;
  if (!pending.decoy && pending.phone) {
    const guardRec = loginOtpGuard.get(normalizeWaDigits(pending.phone));
    if (guardRec && guardRec.otp && guardRec.otp === pending.otp) {
      guardRec.attempts = (guardRec.attempts || 0) + 1;
      guardAttempts = guardRec.attempts;
      if (guardAttempts >= 5) { guardRec.otp = null; guardRec.expiry = 0; }
    }
  }
  auditTrail.logLoginFailed({ portal: 'customer', username: pending.phone, ip: req.ip, userAgent: req.headers['user-agent'], reason: pending.attempts >= 5 ? 'otp_terlalu_banyak_percobaan' : 'otp_salah', throttleMs: 60000 });
  if (pending.attempts >= 5 || guardAttempts >= 5) {
    delete req.session.pending_login;
    const packages = customerSvc.getAllPackages().filter(p => require('../utils/moneyStatus').moneyBooleanInt(p.is_active, 1) === 1) /* Audit45 #2 */;
    return res.render('login', { error: 'Terlalu banyak percobaan OTP. Silakan login kembali.', settings: settingsWithLoginOtpDefault(settings), packages, publicNetworkStatus: publicNetworkStatus(settings) });
  }
  return res.render('login_otp', otpViewLocals(req, settings, { error: 'Kode OTP salah. Silakan coba lagi.' }));
});

// Pelanggan terisolir: paksa halaman /isolated, kecuali cek tagihan / bayar / logout
router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.settings = getSettingsWithCache();
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.getNowLocal = getNowLocal;

  if (isSuspendedPortalExemptPath(req.path)) return next();
  if (!req.session || !req.session.phone) return next();
  const profile = sessionProfile(req);
  if (profile && require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(profile.status)) {
    return res.redirect('/isolated');
  }
  next();
});


router.post('/birth-date', (req, res) => {
  if (!req.session || !req.session.phone) return res.redirect('/customer/login');
  const profile = sessionProfile(req);
  const birth_date = String(req.body.birth_date || '').trim();
  const bd = new Date(birth_date + 'T00:00:00');
  const age = (Date.now() - bd.getTime()) / (365.25*24*3600*1000);
  if (!profile) {
    req.session._msg = { type: 'danger', text: 'Data pelanggan tidak ditemukan. Silakan login ulang atau hubungi CS resmi.' };
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(birth_date) || isNaN(bd) || bd.getFullYear()!==Number(birth_date.slice(0,4)) || bd.getMonth()+1!==Number(birth_date.slice(5,7)) || bd.getDate()!==Number(birth_date.slice(8,10)) || age < 5 || age > 120) {
    req.session._msg = { type: 'danger', text: 'Tanggal lahir tidak valid. Periksa kembali tanggal yang Anda isi.' };
  } else {
    try {
      db.prepare('UPDATE customers SET birth_date=? WHERE id=?').run(birth_date, profile.id);
      req.session._msg = { type: 'success', text: 'Tanggal lahir berhasil disimpan. Terima kasih.' };
    } catch (e) {
      logger.error('[BirthDate] Gagal simpan: ' + e.message);
      req.session._msg = { type: 'danger', text: 'Gagal menyimpan tanggal lahir. Silakan coba lagi.' };
    }
  }
  return res.redirect('/customer/dashboard');
});

router.get('/dashboard', async (req, res) => {
  // Debug logging
  logger.info(`[Dashboard] Phone: ${req.session?.phone ? moneyPolicy.maskPhoneNormalized(req.session.phone) : 'TIDAK ADA'}, PPPoE: ${req.session?.pppoe_username ? moneyPolicy.maskIdForLog(req.session.pppoe_username) : 'TIDAK ADA'}`);
  
  const loginId = req.session && req.session.phone;
  if (!loginId) return res.redirect('/customer/login');
  
  // Flash message
  let msgNotif = null;
  if (req.session._msg) {
    msgNotif = dashboardNotif(req.session._msg.text, req.session._msg.type);
    delete req.session._msg;
  }
  
  const profile = sessionProfile(req);
  if (!profile) return res.redirect('/customer/login');

  // Satu resolusi modem dari daftar ACS ringan + guard
  // kepemilikan persis (sama sumber admin/NOC). Dulu 5 query
  // penuh paralel dibuang race 5 detik: ACS lambat tampil
  // seolah modem tidak ditemukan.
  // Portal TIDAK menunggu ACS: data modem ditunggu maks
  // 1,5 dtk. Lewat itu halaman tampil dulu (tagihan/saldo/
  // tiket dari DB lokal), pencarian modem lanjut di latar
  // menghangatkan cache, dan browser memuat ulang sekali
  // sesudah /api/device-status menyatakan modem terbaca.
  // Dulu refresh menunggu daftar ACS 8+8 dtk + pencarian
  // langsung 5 dtk + data penuh 6 dtk berurutan.
  const devicePromise = customerDevice
    .getCustomerDeviceDataForProfile(profile)
    .catch(() => ({ deviceData: null, reason: 'acs_unavailable' }));
  let deviceTimer = null;
  const deviceResult = await Promise.race([
    devicePromise,
    new Promise((resolve) => {
      deviceTimer = setTimeout(
        () => resolve({ deviceData: null, reason: 'loading' }), 1500);
    })
  ]);
  if (deviceTimer) clearTimeout(deviceTimer);
  const devicePending = deviceResult.reason === 'loading';
  const deviceData = deviceResult.deviceData || null;
  const deviceReason = deviceResult.reason || 'not_found';
  if (profile && profile.router_id) {
    req.session.router_id = Number(profile.router_id);
  }
  const pppoeFromProfile = profile && String(profile.pppoe_username || '').trim();
  const pppoeFromDevice = deviceData && String(deviceData.pppoeUsername || '').trim();
  if (pppoeFromProfile) req.session.pppoe_username = pppoeFromProfile;
  else if (pppoeFromDevice) req.session.pppoe_username = pppoeFromDevice;

  const settings = getSettingsWithCache();
  // Locals lengkap satu sumber (invoice per customer_id, tiket,
  // saldo, kanal pembayaran, skala trafik): sama persis dengan
  // render sesudah change-tag, tidak ada versi setengah kosong.
  const locals = await buildDashboardLocals({
    profile, deviceData, loginId, settings, devicePending,
    notif: msgNotif || (deviceData ? null : dashboardNotif(
      devicePending
        ? 'Data modem sedang dimuat, halaman lain sudah bisa dipakai. Data modem tampil otomatis sesaat lagi.'
        : deviceReason === 'acs_unavailable' || deviceReason === 'acs_unconfigured'
        ? 'Data modem belum terbaca. Sistem ONU sedang lambat/tidak terjangkau, coba Poll ONU beberapa saat lagi.'
        : deviceReason === 'ambiguous' || deviceReason === 'mismatch' || deviceReason === 'unproven'
          ? 'Identitas modem belum cocok dengan akun ini. Hubungi admin agar data modem diperiksa, internet dan tagihan tetap bisa dipakai.'
          : 'Modem belum terhubung ke akun ini. Hubungi admin bila modem sudah terpasang, internet dan tagihan tetap bisa dipakai.',
      'warning'))
  });
  res.render('dashboard', locals);
});

// Status data modem pelanggan sesi ini (hanya alasan, tanpa
// data modem): dipakai dashboard yang tampil duluan saat ACS
// lambat, memuat ulang sekali bila modem akhirnya terbaca.
router.get('/api/device-status', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.status(401).json({ ok: false, reason: 'unauthorized' });
  const result = await customerDevice
    .getCustomerDeviceDataForProfile(profile)
    .catch(() => ({ deviceData: null, reason: 'acs_unavailable' }));
  return res.json({ ok: Boolean(result.deviceData),
    reason: result.deviceData ? 'ok' : (result.reason || 'not_found') });
});

// Bayar tagihan pakai saldo dari portal web (sesi pelanggan).
// Endpoint token APK tetap /api/customer/invoices/:id/pay-balance;
// keduanya memakai layanan atomik + idempotency yang sama.
const webPayBalanceIdemStore = moneyPolicy.createDbIdempotencyStore(db);
router.post('/invoices/:id/pay-balance', express.json(), async (req, res) => {
  try {
    const profile = sessionProfile(req);
    if (!profile) {
      return res.status(401).json({ success: false,
        message: 'Sesi berakhir. Login ulang lalu coba lagi.' });
    }
    const invId = require('../utils/moneyStatus').strictPositiveId44(req.params.id) ?? 0;
    if (!invId) return res.status(400).json({ success: false, message: 'ID tagihan tidak valid.' });
    const idemKey = moneyPolicy.idempotencyKeyOf(req);
    const scope = idemKey
      ? 'web-invoice-pay-balance:' + profile.id + ':' + invId + ':' + idemKey : '';
    if (scope) {
      const claim = webPayBalanceIdemStore.claim(scope, String(invId));
      if (claim.state === 'done') return res.json({ ...claim.result, duplicate: true });
      if (claim.state === 'pending') {
        return res.status(409).json({ success: false,
          message: 'Pembayaran saldo sedang diproses.' });
      }
      if (claim.state === 'conflict') {
        return res.status(409).json({ success: false, message: 'Form berubah. Muat ulang.' });
      }
      webPayBalanceIdemStore.beginEffect(scope);
    }
    const result = require('../services/moneyReversalService')
      .payInvoiceWithCustomerBalance(db, {
        customerId: profile.id, invoiceId: invId,
        actor: { type: 'customer', id: profile.id, name: profile.name || 'Pelanggan' } });
    const payload = { success: true, message: 'Tagihan lunas memakai saldo.', data: result };
    if (scope) webPayBalanceIdemStore.complete(scope, payload);
    return res.json(payload);
  } catch (e) {
    return res.status(e.statusCode || 400).json({ success: false, message: e.message });
  }
});

// ─── API: Get Active Promo Slides for Dashboard ────────────────────────────
router.get('/api/promo-slides', (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const slides = db.prepare(`
      SELECT id, title, description, image_path, url, open_in_new_tab
      FROM promo_slides
      WHERE ${require('../utils/moneyStatus').moneyBooleanSql('is_active')}
        AND (start_date IS NULL OR start_date <= ?)
        AND (end_date IS NULL OR end_date >= ?)
      ORDER BY sort_order ASC, id ASC
    `).all(today, today);

    // Slide yang file gambarnya hilang di disk tidak dikirim ke
    // pelanggan (carousel rusak); admin melihat badge File hilang.
    res.json((slides || []).filter((slide) =>
      slide.image_path && uploadExists(slide.image_path)));
  } catch (e) {
    res.json([]);
  }
});

router.get('/api/pppoe-traffic', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.status(401).json({ ok: false, error: 'unauthorized' });

  // Username/router hanya dari baris pelanggan sesi terverifikasi;
  // klaim pppoe_username/router_id di sesi tidak dipercaya sendiri.
  let routerId = profile.router_id ? Number(profile.router_id) : null;
  let username = String(profile.pppoe_username || '').trim();
  if (routerId) req.session.router_id = routerId;
  if (username) req.session.pppoe_username = username;

  if (!username) return res.json({ ok: true, available: false, online: false, downloadMbps: null, uploadMbps: null, rxMbps: null, txMbps: null });

  const now = Date.now();
  prunePppoeTrafficSamples(now);
  const trafficKey = `${routerId || 'default'}:${username}`;
  const cachedTraffic = pppoeTrafficResponseCache.get(trafficKey);
  if (cachedTraffic && cachedTraffic.data &&
      now - cachedTraffic.at < 2000) {
    return res.json(cachedTraffic.data);
  }
  if (cachedTraffic && cachedTraffic.promise) {
    const shared = await cachedTraffic.promise.catch(() => null);
    if (shared) return res.json(shared);
  }
  let resolveTraffic = null;
  const trafficPromise = new Promise((r) => { resolveTraffic = r; });
  pppoeTrafficResponseCache.set(trafficKey,
    { at: now, data: null, promise: trafficPromise });
  const origTrafficJson = res.json.bind(res);
  res.json = (data) => {
    pppoeTrafficResponseCache.set(trafficKey,
      { at: Date.now(), data, promise: null });
    if (resolveTraffic) resolveTraffic(data);
    return origTrafficJson(data);
  };

  let conn = null;
  try {
    conn = await mikrotikService.getConnection(routerId);
    const sessions = await conn.client.menu('/ppp/active').where('name', username).get();
    if (!sessions || sessions.length === 0) {
      return res.json({ ok: true, available: true, online: false, username, downloadMbps: null, uploadMbps: null, rxMbps: null, txMbps: null });
    }

    const s = sessions[0];
    let iface = strField(s, ['interface', 'interface-name', 'interfaceName', 'ifname', 'if-name', 'pppInterface']) || null;
    const baseSessionId = strField(s, ['.id', 'id', 'sessionId', 'session-id']) || `${username}`;
    const bytesIn = numField(s, ['bytesIn', 'bytes-in', 'bytes_in']);
    const bytesOut = numField(s, ['bytesOut', 'bytes-out', 'bytes_out']);
    const uptime = strField(s, ['uptime']) || null;

    if (!iface) {
      try {
        const pppoeSrvMenu = conn.client.menu('/interface/pppoe-server');
        let pppoeRows = [];
        try {
          pppoeRows = await pppoeSrvMenu.where('user', username).get();
        } catch {
          pppoeRows = await pppoeSrvMenu.get();
        }
        const hit = (Array.isArray(pppoeRows) ? pppoeRows : []).find(r => String(r.user || r['user'] || '').trim() === username);
        const ifaceName = strField(hit, ['name']);
        if (ifaceName) iface = ifaceName;
      } catch {}
    }

    const sessionId = `${baseSessionId}${iface ? `|${iface}` : ''}`;

    const key = `${routerId || 'default'}:${username}`;
    const prev = pppoeTrafficSamples.get(key);
    let rxBytes = bytesIn;
    let txBytes = bytesOut;
    let source = 'ppp-active';

    if (iface) {
      const ifMenu = conn.client.menu('/interface');
      if (ifMenu) {
        try {
          const mtRaw = await invokeRouterOsMenuCommand(ifMenu, 'monitor-traffic', { interface: iface, once: '' });
          const mt = Array.isArray(mtRaw) ? mtRaw[0] : mtRaw;
          const rxBps = numField(mt, ['rxBitsPerSecond', 'rx-bits-per-second', 'rx-bits-per-second']);
          const txBps = numField(mt, ['txBitsPerSecond', 'tx-bits-per-second', 'tx-bits-per-second']);
          if (rxBps || txBps) {
            return res.json({
              ok: true,
              online: true,
              username,
              iface,
              source: 'monitor-traffic',
              uptime,
              // Dari sisi MikroTik: RX = upload pelanggan, TX = download pelanggan.
              rxMbps: (Number(rxBps) || 0) / 1e6,
              txMbps: (Number(txBps) || 0) / 1e6,
              downloadMbps: (Number(txBps) || 0) / 1e6,
              uploadMbps: (Number(rxBps) || 0) / 1e6
            });
          }
        } catch {}
      }
    }

    if (iface) {
      try {
        const ifRows = await conn.client.menu('/interface').where('name', iface).get();
        if (ifRows && ifRows.length > 0) {
          const row = ifRows[0];
          const ifRx = numField(row, ['rxByte', 'rx-byte', 'rx-bytes', 'rxBytes']);
          const ifTx = numField(row, ['txByte', 'tx-byte', 'tx-bytes', 'txBytes']);
          if (ifRx || ifTx) {
            rxBytes = ifRx;
            txBytes = ifTx;
            source = 'interface';
          }
        }
      } catch {}
    }

    pppoeTrafficSamples.set(key, { t: now, sessionId, rxBytes, txBytes, source });

    if (!prev || prev.sessionId !== sessionId || !prev.t) {
      return res.json({
        ok: true,
        online: true,
        warmup: true,
        username,
        iface,
        source,
        uptime,
        downloadMbps: null,
        uploadMbps: null,
        rxMbps: null,
        txMbps: null
      });
    }

    const dtMs = Math.max(1, now - prev.t);
    const dIn = rxBytes - numField(prev, ['rxBytes']);
    const dOut = txBytes - numField(prev, ['txBytes']);
    if (dIn < 0 || dOut < 0) {
      return res.json({
        ok: true,
        online: true,
        warmup: true,
        username,
        iface,
        source,
        uptime,
        downloadMbps: null,
        uploadMbps: null,
        rxMbps: null,
        txMbps: null
      });
    }

    const rxMbps = (dIn * 8) / (dtMs / 1000) / 1e6;
    const txMbps = (dOut * 8) / (dtMs / 1000) / 1e6;

    return res.json({
      ok: true,
      online: true,
      username,
      iface,
      source,
      uptime,
      rxMbps: Number.isFinite(rxMbps) ? rxMbps : null,
      txMbps: Number.isFinite(txMbps) ? txMbps : null,
      downloadMbps: Number.isFinite(txMbps) ? txMbps : null,
      uploadMbps: Number.isFinite(rxMbps) ? rxMbps : null
    });
  } catch (e) {
    return res.json({ ok: false, error: e.message || 'failed' });
  } finally {
    if (conn && conn.api) conn.api.close();
  }
});

router.post('/change-ssid', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.redirect('/customer/login');
  const loginId = String(profile.phone || '').trim();
  const ssid = normalizeWifiSsid(req.body && req.body.ssid);
  // Validasi bentuk di depan (sumber sama customerDeviceService)
  // agar salah ketik tidak membakar cooldown; cooldown per
  // pelanggan sesudahnya menahan dobel-submit ke ACS.
  if (typeof customerDevice.validateWifiSsid === 'function') {
    const checked = customerDevice.validateWifiSsid(ssid);
    if (!checked.ok) {
      req.session._msg = { type: 'danger', text: checked.message };
      return res.redirect('/customer/dashboard');
    }
  }
  const ssidWaitSec = claimPortalCooldown('change-ssid', profile.id);
  if (ssidWaitSec > 0) {
    req.session._msg = { type: 'warning', text: portalCooldownMessage('change-ssid', ssidWaitSec) };
    return res.redirect('/customer/dashboard');
  }
  const tokenCandidates = Array.from(new Set([
    profile?.pppoe_username,
    profile?.genieacs_tag,
    profile?.mac_address,
    req.session?.pppoe_username,
    ...buildCustomerDeviceTokens(loginId, profile)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let result = null;
  let ownershipResult = null;
  for (const token of tokenCandidates) {
    result = await updateSSID(token, ssid,
      { type: 'customer', id: profile.id, customerId: profile.id });
    if (result && result.ownershipRejected && !ownershipResult) {
      ownershipResult = result;
    }
    if (result && (result.ok || result.partial)) break;
  }
  if (!(result && (result.ok || result.partial)) && ownershipResult) {
    result = ownershipResult;
  }
  const ok = !!(result && result.ok);

  if (result && result.mainApplied && profile) {
    try {
      db.prepare('UPDATE customers SET wifi_ssid = ? WHERE id = ?').run(ssid, profile.id);
    } catch (e) {}
  }

  req.session._msg = ok
    ? { type: 'success', text: 'Nama WiFi (SSID) berhasil diubah.' }
    : (result && result.partial)
      ? { type: 'warning', text: result.message }
      : { type: 'danger', text: (result && result.message) || 'Gagal mengubah SSID. Pastikan perangkat modem aktif.' };

  if (ok || (result && result.partial)) {
    try {
      const settings = getSettingsWithCache();
      if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
        if (profile && profile.phone) {
          const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
          if (whatsappStatus && whatsappStatus.connection === 'open') {
            const now = getNowLocal();
            const msg = `\ud83d\udcf6 *PERUBAHAN SSID WIFI*\n\n` +
              `\ud83d\udc64 *Pelanggan:* ${profile.name}\n` +
              `\ud83d\udd52 *Waktu:* ${now}\n\n` +
              `SSID WiFi Anda sudah diperbarui menjadi:\n` +
              `\ud83d\udce1 *${ssid}*\n\n` +
              `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
              (result.ssid5g ? `Nama WiFi 5GHz: *${result.ssid5g}*\n` : '') +
              `\u26a0\ufe0f Jangan bagikan info ini ke orang lain.` +
              wifiPartialNote(result);
            await sendWA(profile.phone, msg, { category: 'notification', recipientRole: 'customer', customerName: profile.name || '', customerContext: 'wifi', dedupeKey: wifiChangeDedupeKey('ssid', profile.id, ssid, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
          }
        }
      }
    } catch (e) { /* ignore WA notification errors */ }
  }

  res.redirect('/customer/dashboard');
});

router.post('/change-password', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.redirect('/customer/login');
  const loginId = String(profile.phone || '').trim();
  const password = normalizeWifiPassword(req.body ? req.body.password : '');
  // Validasi 8-63 di depan (sama customerDeviceService/customerAPI):
  // dulu >63 lolos ke semua kandidat ACS lalu gagal dengan pesan
  // menyesatkan "perangkat offline", padahal sandinya yang kepanjangan.
  if (password.length < 8 || password.length > 63) {
    req.session._msg = { type: 'danger', text: 'Gagal mengubah password WiFi. Password wajib 8-63 karakter (spasi di awal/akhir tidak dihitung).' };
    return res.redirect('/customer/dashboard');
  }
  const passwordWaitSec = claimPortalCooldown('change-password', profile.id);
  if (passwordWaitSec > 0) {
    req.session._msg = { type: 'warning', text: portalCooldownMessage('change-password', passwordWaitSec) };
    return res.redirect('/customer/dashboard');
  }

  const tokenCandidates = Array.from(new Set([
    profile?.pppoe_username,
    profile?.genieacs_tag,
    profile?.mac_address,
    req.session?.pppoe_username,
    ...buildCustomerDeviceTokens(loginId, profile)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let result = null;
  let ownershipResult = null;
  for (const token of tokenCandidates) {
    result = await updatePassword(token, password,
      { type: 'customer', id: profile.id, customerId: profile.id });
    if (result && result.ownershipRejected && !ownershipResult) {
      ownershipResult = result;
    }
    if (result && (result.ok || result.partial)) break;
  }
  if (!(result && (result.ok || result.partial)) && ownershipResult) {
    result = ownershipResult;
  }
  const ok = !!(result && result.ok);

  req.session._msg = ok
    ? { type: 'success', text: 'Password WiFi berhasil diubah.' }
    : (result && result.partial)
      ? { type: 'warning', text: result.message }
      : { type: 'danger', text: (result && result.message) || 'Gagal mengubah password. Perangkat mungkin offline atau sedang sibuk, silakan coba lagi.' };

  if (ok || (result && result.partial)) {
    try {
      const settings = getSettingsWithCache();
      if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
        if (profile && profile.phone) {
          const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
          if (whatsappStatus && whatsappStatus.connection === 'open') {
            const now = getNowLocal();
            const msg = `\ud83d\udd11 *PERUBAHAN PASSWORD WIFI*\n\n` +
              `\ud83d\udc64 *Pelanggan:* ${profile.name}\n` +
              `\ud83d\udd52 *Waktu:* ${now}\n\n` +
              `Password WiFi Anda sudah diperbarui menjadi:\n` +
              `\ud83d\udd10 *${password}*\n\n` +
              `Silakan gunakan password baru untuk terhubung.\n` +
              `\u26a0\ufe0f Jangan bagikan password ini ke orang lain.` +
              wifiPartialNote(result);
            await sendWA(profile.phone, msg, { category: 'alert', recipientRole: 'customer', customerName: profile.name || '', customerContext: 'wifi', dedupeKey: wifiChangeDedupeKey('password', profile.id, password, result.partial ? 'partial:' + result.failedBands.join(',') : 'full') });
          }
        }
      }
    } catch (e) { /* ignore WA notification errors */ }
  }

  res.redirect('/customer/dashboard');
});

router.post('/reboot', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.redirect('/customer/login');
  const rebootWaitSec = claimPortalCooldown('reboot', profile.id);
  if (rebootWaitSec > 0) {
    req.session._msg = { type: 'warning', text: portalCooldownMessage('reboot', rebootWaitSec) };
    return res.redirect('/customer/dashboard');
  }
  let r = { ok: false, message: 'Perangkat tidak ditemukan.' };
  let ownershipResult = null;
  for (const token of buildCustomerDeviceTokens(profile.phone, profile)) {
    r = await requestReboot(token,
      { type: 'customer', id: profile.id, customerId: profile.id });
    if (r && r.ownershipRejected && !ownershipResult) ownershipResult = r;
    if (r.ok) break;
  }
  if (!r.ok && ownershipResult) r = ownershipResult;
  
  req.session._msg = r.ok
    ? { type: 'success', text: 'Perangkat berhasil direboot. Silakan tunggu beberapa menit.' }
    : { type: 'danger', text: r.message || 'Gagal reboot.' };

  res.redirect('/customer/dashboard');
});

router.post('/api/device/refresh', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  const refreshWaitSec = claimPortalCooldown('device-refresh', profile.id);
  if (refreshWaitSec > 0) {
    return res.status(429).json({ ok: false, message: portalCooldownMessage('device-refresh', refreshWaitSec), retryAfterSec: refreshWaitSec });
  }
  const loginId = String(profile.phone || '').trim();
  const tokenCandidates = Array.from(new Set([
    req.session?.pppoe_username,
    ...buildCustomerDeviceTokens(loginId, profile)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  let result = null;
  let ownershipResult = null;
  for (const token of tokenCandidates) {
    result = await customerDevice.requestRefresh(token, {
      type: 'customer',
      id: profile?.id || null,
      customerId: profile?.id || null,
      name: profile?.name || loginId,
      ip: req.ip,
      userAgent: req.headers['user-agent']
    });
    if (result && result.ownershipRejected && !ownershipResult) {
      ownershipResult = result;
    }
    if (result && result.ok) break;
  }
  if (!(result && result.ok) && ownershipResult) result = ownershipResult;

  if (!result) {
    result = { ok: false, message: 'Perangkat tidak ditemukan.' };
  }

  return res.json(result);
});

router.get('/api/device/sync-status', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) return res.status(401).json({ ok: false, message: 'Unauthorized' });
  const loginId = String(profile.phone || '').trim();
  const tokenCandidates = Array.from(new Set([
    req.session?.pppoe_username,
    ...buildCustomerDeviceTokens(loginId, profile)
  ].map(v => String(v || '').trim()).filter(Boolean)));

  const syncResults = await Promise.all(tokenCandidates.map((token) =>
    Promise.resolve().then(() => customerDevice.getCustomerDeviceData(token,
      { expectedCustomerId: profile.id })).catch(() => null)
  ));
  const deviceData = syncResults.find(Boolean) || null;

  if (!deviceData) {
    return res.json({ ok: false, found: false, message: 'Perangkat tidak ditemukan.' });
  }

  return res.json({
    ok: true,
    found: true,
    status: deviceData.status,
    lastInform: deviceData.lastInform,
    lastInformAgo: deviceData.lastInformAgo,
    lastSync: deviceData.lastSync,
    lastSyncAgo: deviceData.lastSyncAgo,
    syncInProgress: !!deviceData.syncInProgress,
    syncPendingCount: Number(deviceData.syncPendingCount || 0),
    syncStatusLabel: String(deviceData.syncStatusLabel || 'Idle')
  });
});

router.post('/change-tag', async (req, res) => {
  const oldTag = req.session && req.session.phone;
  const newTag = (req.body.newTag || '').trim();
  if (!oldTag || !sessionProfile(req)) return res.redirect('/customer/login');
  const settings = getSettingsWithCache();

  if (!newTag || newTag === oldTag) {
    const ownProfile = sessionProfile(req);
    const data = await getCustomerDeviceData(oldTag,
      { expectedCustomerId: ownProfile?.id });
    // Render dashboard LENGKAP sama dashboard normal
    // (isLoggedIn, tiket asli, kanal pembayaran asli, saldo
    // asli), bukan daftar kosong/0 karangan.
    return res.render('dashboard', await buildDashboardLocals({
      profile: ownProfile, deviceData: data, loginId: oldTag, settings,
      notif: dashboardNotif('ID/Tag baru tidak boleh kosong atau sama dengan yang lama.', 'warning')
    }));
  }
  // Format tag ketat + anti tabrakan identitas pelanggan lain.
  // Tag adalah kunci login/perangkat: tidak boleh sama dengan nomor
  // HP, username PPPoE, atau genieacs_tag pelanggan LAIN.
  const ownProfile = sessionProfile(req);
  const tagFormatOk = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(newTag);
  const normPhone = (v) => {
    let d = String(v || '').replace(/\D/g, '');
    if (d.startsWith('0')) d = '62' + d.slice(1);
    return d;
  };
  const newTagLower = newTag.toLowerCase();
  const newTagPhone = normPhone(newTag);
  let collision = false;
  if (tagFormatOk) {
    for (const c of customerSvc.getAllCustomers()) {
      if (ownProfile && Number(c.id) === Number(ownProfile.id)) continue;
      const phoneHit = newTagPhone.length >= 9 &&
        normPhone(c.phone) === newTagPhone;
      const pppoeHit = String(c.pppoe_username || '').trim().toLowerCase() === newTagLower;
      const tagHit = String(c.genieacs_tag || '').trim().toLowerCase() === newTagLower;
      if (phoneHit || pppoeHit || tagHit) { collision = true; break; }
    }
  }

  let notif = null;
  let resolvedPhone = oldTag;
  if (!tagFormatOk) {
    notif = dashboardNotif('ID/Tag baru hanya boleh huruf, angka, titik, garis bawah, atau strip (3-64 karakter, tanpa spasi).', 'danger');
  } else if (collision) {
    notif = dashboardNotif('ID/Tag itu sudah dipakai pelanggan lain. Pilih ID/Tag yang berbeda.', 'danger');
  } else {
    const tagResult = await updateCustomerTag(oldTag, newTag,
      { expectedCustomerId: ownProfile?.id });
    if (!tagResult.ok) {
      notif = dashboardNotif(tagResult.message || 'Gagal mengubah ID/Tag pelanggan.', 'danger');
    } else if (ownProfile) {
      // Update HANYA kolom genieacs_tag (bukan spread profil), dengan
      // cek tabrakan ulang di transaksi yang sama. Sesi diganti
      // hanya sesudah ACS + database terbukti berubah.
      try {
        const changed = db.transaction(() => {
          const clash = db.prepare(
            `SELECT id FROM customers WHERE id <> ? AND (
               LOWER(COALESCE(genieacs_tag,'')) = LOWER(?) OR
               LOWER(COALESCE(pppoe_username,'')) = LOWER(?)) LIMIT 1`
          ).get(ownProfile.id, newTag, newTag);
          if (clash) return 0;
          return db.prepare('UPDATE customers SET genieacs_tag = ? WHERE id = ?')
            .run(newTag, ownProfile.id).changes;
        })();
        if (!changed) throw new Error('ID/Tag sudah dipakai pelanggan lain.');
        req.session.phone = newTag;
        // Tag ikut sidik kredensial: cap ulang sesi INI sesudah
        // perubahan sendiri terbukti, sesi lain tetap tercabut.
        stampSessionCredential(req.session, 'customer', ownProfile.id);
        resolvedPhone = newTag;
        notif = dashboardNotif('ID/Tag berhasil diubah.', 'success');
      } catch (dbErr) {
        logger.error(`[Portal] Gagal simpan tag ke DB: ${dbErr.message}`);
        // Kembalikan tag ACS agar tidak setengah berubah; sesi tetap lama.
        try { await updateCustomerTag(newTag, oldTag,
          { expectedCustomerId: ownProfile.id,
            deviceId: tagResult.deviceId }); } catch (_) {}
        notif = dashboardNotif('ID/Tag belum berubah: ' + dbErr.message, 'danger');
      }
    } else {
      notif = dashboardNotif('Sesi tidak valid. Silakan login ulang.', 'danger');
    }
  }
  const deviceData = await getCustomerDeviceData(resolvedPhone,
    { expectedCustomerId: req.session.customerId });
  const profile = customerSvc.getCustomerById(req.session.customerId) || null;
  // Render dashboard LENGKAP satu sumber dengan dashboard
  // normal (isLoggedIn, tickets, paymentChannels, saldo).
  res.render('dashboard', await buildDashboardLocals({
    profile, deviceData, loginId: resolvedPhone, settings, notif
  }));
});

router.post('/logout', (req, res) => {
  logoutRoles(req, res, ['customer'], '/customer/login');
});

router.get('/invoice/:id/pdf', async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.status(404).send('Invoice tidak ditemukan');

    const _sessCust = sessionProfile(req);
    const sessionCustId = Number(_sessCust?.id || 0);
    let _tokOk=false; try{const _t=req.query.token||req.query.t; if(_t){const _p=verifyPublicToken(_t, resolvePublicTokenSecret(getSettingsWithCache())); _tokOk=!!(_p&&Number(_p.invoiceId)===Number(inv.id)&&Number(_p.customerId)===Number(inv.customer_id));}}catch(_){}
    if (!req.session?.isAdmin && !_tokOk && (!sessionCustId || Number(inv.customer_id) !== sessionCustId)) {
      return res.status(403).send('Akses ditolak, silakan login pelanggan.');
    }

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const settings = getSettingsWithCache();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);

    const safeName = (customer.name || 'Pelanggan').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Invoice_INV-${String(inv.id).padStart(4, '0')}_${safeName}.pdf`;
    res.set({
      'Content-Type': 'application/pdf',
      // Unduh bukti tagihan: attachment agar HP menyimpan berkas,
      // bukan hanya membuka pratinjau inline yang sulit disimpan.
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': pdfBuffer.length
    });
    return res.send(pdfBuffer);
  } catch (err) {
    logger.error(`[Customer PDF Download] Error: ${err.message}`);
    return res.status(500).send('Gagal generate PDF invoice: ' + err.message);
  }
});

router.get('/invoice/:id/print', async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.status(404).send('Invoice tidak ditemukan');

    const _sessCust = sessionProfile(req);
    const sessionCustId = Number(_sessCust?.id || 0);
    let _tokOk=false; try{const _t=req.query.token||req.query.t; if(_t){const _p=verifyPublicToken(_t, resolvePublicTokenSecret(getSettingsWithCache())); _tokOk=!!(_p&&Number(_p.invoiceId)===Number(inv.id)&&Number(_p.customerId)===Number(inv.customer_id));}}catch(_){}
    if (!req.session?.isAdmin && !_tokOk && (!sessionCustId || Number(inv.customer_id) !== sessionCustId)) {
      return res.status(403).send('Akses ditolak, silakan login pelanggan.');
    }

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const settings = getSettingsWithCache();
    return res.render('admin/print_invoice', {
      invoice: inv,
      customer,
      company: String(settings.company_header || '').trim() || 'Gobes Net',
      settings,
      lang: 'id',
      t: (key, def) => def || key,
      getCurrentTimeInfo,
      formatDateLocal,
      getNowLocal
    });
  } catch (err) {
    logger.error(`[Customer Print Invoice] Error: ${err.message}`);
    return res.status(500).send('Gagal memuat invoice: ' + err.message);
  }
});

router.get('/invoice/:id/print-thermal', async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.status(404).send('Invoice tidak ditemukan');

    const _sessCust = sessionProfile(req);
    const sessionCustId = Number(_sessCust?.id || 0);
    let _tokOk=false; try{const _t=req.query.token||req.query.t; if(_t){const _p=verifyPublicToken(_t, resolvePublicTokenSecret(getSettingsWithCache())); _tokOk=!!(_p&&Number(_p.invoiceId)===Number(inv.id)&&Number(_p.customerId)===Number(inv.customer_id));}}catch(_){}
    if (!req.session?.isAdmin && !_tokOk && (!sessionCustId || Number(inv.customer_id) !== sessionCustId)) {
      return res.status(403).send('Akses ditolak, silakan login pelanggan.');
    }

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const settings = getSettingsWithCache();
    return res.render('collector/print_thermal', {
      invoice: inv,
      customer,
      company: String(settings.company_header || '').trim() || 'Gobes Net',
      settings,
      collectorName: 'Portal Pelanggan',
      formatDateLocal,
      formatTimeLocal,
      getNowLocal
    });
  } catch (err) {
    logger.error(`[Customer Print Thermal Error]: ${err.message}`);
    return res.status(500).send('Gagal memuat struk thermal: ' + err.message);
  }
});

router.post('/public/payment/create/:invoiceId', publicRateLimiter, async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = resolvePublicTokenSecret(settings);
  const payload = verifyPublicToken(req.body.token, secret);

  const redirectBack = (lookup, err, info) => {
    const custId = payload && Number.isSafeInteger(payload.customerId) && payload.customerId > 0
      ? payload.customerId : 0;
    const q = custId ? 'sel=' + encodeURIComponent(signPublicToken(
      { checkBillingCustomerId: custId, exp: Date.now() + 15 * 60 * 1000 }, secret)) : '';
    const e = err ? `err=${encodeURIComponent(String(err))}` : '';
    const i = info ? `info=${encodeURIComponent(String(info))}` : '';
    const qs = [q, e, i].filter(Boolean).join('&');
    return res.redirect(`/customer/check-billing${qs ? `?${qs}` : ''}`);
  };

  if (!payload) {
    return redirectBack('', 'Link pembayaran tidak valid atau sudah kadaluarsa.');
  }

  if (String(req.params.invoiceId) !== String(payload.invoiceId)) {
    return redirectBack(payload.lookup, 'Link pembayaran tidak valid.');
  }

  const tosChecked = req.body.tos === 'on' || req.body.tos === '1' || req.body.tos === true || req.body.tos === 'true';
  if (!tosChecked) {
    return redirectBack(payload.lookup, 'Harap centang persetujuan Syarat & Ketentuan (TOS) untuk melanjutkan.');
  }

  try {
    const inv = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    const guard = moneyPolicy.invoicePayableGuard(inv, { expectedCustomerId: payload.customerId });
    if (!guard.ok) {
      return redirectBack(payload.lookup, guard.alreadyPaid ? '' : guard.message,
        guard.alreadyPaid ? 'Tagihan ini sudah lunas.' : '');
    }

    const selectedMethod = String(req.body.method || 'QRIS').toUpperCase();
    const gateway = resolveConfiguredGatewayForAmount(settings, inv.amount);
    if (!gateway) throw new Error('Payment gateway belum dikonfigurasi atau nominal terlalu kecil untuk gateway aktif');
    // Gateway per-invoice + reuse link aktif wajib basis
    // bayar-dulu tunggal; gabungan/di luar basis ditolak jujur.
    if (gateway !== 'qris_static') {
      const basisGuard = uniqueCodeService.gatewayInvoiceBasisGuard(inv.id);
      if (!basisGuard.ok) throw new Error(basisGuard.message);
    }

    if (gateway === 'qris_static') {
      const { uniqueCode, amountUnique } = ensureInvoiceQrisUnique(inv, false);
      const qrisQrUrl = await getStaticQrisQrUrlForAmount(settings, amountUnique);
      if (!qrisQrUrl) throw new Error('QRIS statis belum diatur oleh admin');
      const adminWaDigits = getFirstAdminWaDigits(settings);
      return res.render('qris_static', {
        settings,
        backUrl: '/customer/check-billing',
        error: null,
        info: null,
        kind: 'invoice',
        invoiceId: Number(inv.id),
        periodText: `${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}`,
        customerName: inv.customer_name || '',
        amountUnique,
        uniqueCode,
        qrisQrUrl,
        helpText: 'Pastikan nominal dibayar sama persis agar sistem dapat mendeteksi pembayaran.',
        adminWaDigits,
        publicToken: String(req.body.token || ''),
        proofUrl: '',
        proofActionUrl: '/customer/payment/proof/' + encodeURIComponent(String(inv.id))
      });
    }

    const force = ['1', 'true', 'on'].includes(String(req.body?.force || '').toLowerCase());
    const storedMethod = String(inv.payment_method || '').toUpperCase();
    const methodMatches = !storedMethod || storedMethod === selectedMethod;
    if (inv.payment_link && inv.payment_gateway === gateway && methodMatches) {
      let expiresAtMs = inv.payment_expires_at ? customerSvc.parseWibDateTimeMs(inv.payment_expires_at) : 0;
      let payloadExpiresAt = null;
      if (inv.payment_payload) {
        try {
          const parsedPayload = typeof inv.payment_payload === 'string' ? JSON.parse(inv.payment_payload) : inv.payment_payload;
          payloadExpiresAt = resolvePaymentExpiresAt(inv.payment_gateway, { payload: parsedPayload });
          const ms = payloadExpiresAt ? customerSvc.parseWibDateTimeMs(payloadExpiresAt) : 0;
          if (Number.isFinite(ms) && ms > 0) expiresAtMs = ms;
        } catch {}
      }

      if (payloadExpiresAt && payloadExpiresAt !== inv.payment_expires_at) {
        try {
          billingSvc.updatePaymentInfo(inv.id, {
            gateway: inv.payment_gateway,
            order_id: inv.payment_order_id,
            link: inv.payment_link,
            reference: inv.payment_reference,
            payload: inv.payment_payload,
            expires_at: payloadExpiresAt
          });
        } catch {}
      }

      if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()) {
        logger.info(`[Payment] Reusing existing link for INV-${inv.id} (public)`);
        return res.redirect(inv.payment_link);
      }
    }

    let method = selectedMethod;
    const cust = customerSvc.getCustomerById(inv.customer_id);

    const protocol = req.protocol;
    const host = req.get('host');
    const appUrl = settings.app_url || `${protocol}://${host}`;

    let tripayChannels = null;
    let tripayCandidates = null;
    if (gateway === 'tripay') {
      try {
        tripayChannels = await paymentSvc.getTripayChannels();
        const allowedList = (tripayChannels || []).map(c => String(c?.code || '').toUpperCase()).filter(Boolean);
        tripayCandidates = tripayMethodCandidatesForAmount(tripayChannels, inv.amount);
        if (!tripayCandidates || tripayCandidates.length === 0) tripayCandidates = allowedList;
        const allowed = new Set(tripayCandidates);
        if (!allowed.has(method)) method = tripayCandidates[0] || 'QRIS';
      } catch {
        method = 'QRIS';
      }
    } else if (gateway === 'midtrans') {
      if (!['SNAP', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(method)) method = 'SNAP';
    } else if (gateway === 'xendit') {
      if (!['XENDIT', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(method)) method = 'XENDIT';
    } else if (gateway === 'duitku') {
      if (!['DUITKU', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(method)) method = 'DUITKU';
    }

    // Audit35 F1: klaim link HANYA di wrapper paymentService;
    // caller tidak mengklaim lagi (klaim dobel entity sama).
    let result;
    if (gateway === 'midtrans') {
      result = await paymentSvc.createMidtransTransaction(inv, cust, method === 'SNAP' ? 'snap' : method, appUrl);
    } else if (gateway === 'xendit') {
      result = await paymentSvc.createXenditTransaction(inv, cust, method === 'XENDIT' ? 'xendit' : method, appUrl);
    } else if (gateway === 'duitku') {
      result = await paymentSvc.createDuitkuTransaction(inv, cust, method === 'DUITKU' ? 'duitku' : method, appUrl);
    } else {
      try {
        result = await paymentSvc.createTripayTransaction(inv, cust, method, appUrl);
      } catch (e) {
        const msg = String(e?.message || e || '');
        const canRetry =
          (msg.includes('Payment channel is not enabled') || msg.includes('Minimum payment amount')) &&
          Array.isArray(tripayChannels) &&
          tripayChannels.length > 0;
        if (!canRetry) throw e;

        const pool = (tripayCandidates && tripayCandidates.length > 0)
          ? tripayCandidates
          : tripayMethodCandidatesForAmount(tripayChannels, inv.amount);
        const fallback = (pool || []).filter(code => code && code !== method)[0];
        if (!fallback) throw e;

        method = fallback;
        result = await paymentSvc.createTripayTransaction(inv, cust, method, appUrl);
      }
    }

    if (result.success) {
      const resolvedExpiresAt =
        resolvePaymentExpiresAt(gateway, result) ||
        gatewayDefaultExpiresAtIso(gateway);
      const upd = billingSvc.updatePaymentInfo(inv.id, {
        gateway: gateway, method,
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload,
        expires_at: resolvedExpiresAt
      });
      if (!upd || upd.changes !== 1) {
        try { require('../services/moneyAudit34Service').recordLinkSaveFailure(db, {
          entityType: 'invoice', entityId: inv.id, gateway, method,
          orderId: result.order_id, amount: inv.amount,
          error: 'updatePaymentInfo tidak berubah' }); } catch (_) {}
        throw new Error('Tagihan berubah saat link dibuat; link baru masuk review, jangan dibayar.');
      }

      logger.info(`[Payment] New link created for INV-${inv.id} via ${gateway} (public)`);
      return res.redirect(result.link);
    }

    throw new Error(result.message || 'Gagal membuat transaksi');
  } catch (error) {
    logger.error(`[Payment] Create Error (public): ${error.message}`);
    return redirectBack(payload.lookup, 'Terjadi kesalahan saat membuat transaksi pembayaran. Silakan coba lagi.');
  }
});

// ─── TICKETS / KELUHAN ─────────────────────────────────────────────────────

router.post('/tickets/:id/rating', requireCustomerSession, (req, res) => {
  const profile = req._customerProfile || sessionProfile(req);
  try {
    const result = customerTicketRatings.submitCustomerRating({
      customerId: profile.id,
      ticketId: req.params.id,
      stars: req.body.stars,
      comment: req.body.comment || '',
      source: 'customer_portal'
    });
    if (!result.duplicate) {
      try {
        require('../services/adminNotifyService').notify({
          dedupeKey: `ticket_rating:${result.ticket.id}`,
          type: result.needsFollowUp ? 'ticket_rating_low' : 'ticket_rating',
          severity: result.needsFollowUp ? 'warning' : 'info',
          title: result.needsFollowUp
            ? `⭐ Penilaian rendah ${result.rating.stars}/5 tiket #${result.ticket.id}`
            : `⭐ Penilaian pelanggan ${result.rating.stars}/5 tiket #${result.ticket.id}`,
          body: `${result.ticket.customer_name || 'Pelanggan'} menilai teknisi ${result.ticket.technician_name || '-'} ` +
            `${result.rating.stars}/5 untuk "${result.ticket.subject || 'tiket'}".` +
            (result.rating.comment ? ` Komentar: ${result.rating.comment}` : '') +
            (result.needsFollowUp ? ' Mohon admin tindak lanjuti.' : ''),
          speech: result.needsFollowUp
            ? `Penilaian rendah ${result.rating.stars} dari 5 untuk tiket ${result.ticket.id}. Mohon admin tindak lanjuti.`
            : `Penilaian pelanggan ${result.rating.stars} dari 5 untuk tiket ${result.ticket.id}.`,
          payload: { ticketId: result.ticket.id, technicianId: result.ticket.technician_id || null, stars: result.rating.stars }
        });
      } catch (e) { logger.warn('[TicketRating] notifikasi portal: ' + e.message); }
    }
    req.session._msg = {
      type: 'success',
      text: result.duplicate
        ? 'Penilaian tiket ini sudah tercatat sebelumnya. Terima kasih.'
        : 'Terima kasih, penilaian Anda sudah tercatat.'
    };
  } catch (e) {
    req.session._msg = { type: 'danger', text: e.message || 'Penilaian gagal disimpan.' };
  }
  return res.redirect('/customer/dashboard#ticket-section');
});

// Chat pelanggan <-> teknisi per tiket (admin melihat semua dari panel admin)
router.get('/tickets/:id/chat', requireCustomerSession, (req, res) => {
  const profile = req._customerProfile || sessionProfile(req);
  try {
    const actor = { role: 'customer', id: profile.id, name: profile.name };
    const data = ticketChatSvc.listMessages(actor, req.params.id, { limit: 200 });
    ticketChatSvc.markRead(actor, req.params.id);
    const msg = req.session._msg || null;
    delete req.session._msg;
    res.render('customer/ticket_chat', { ticket: data.ticket, messages: data.messages, msg });
  } catch (e) {
    req.session._msg = { type: 'danger', text: e.message || 'Chat tidak dapat dibuka.' };
    res.redirect('/customer/dashboard#ticket-section');
  }
});
router.post('/tickets/:id/chat', requireCustomerSession, (req, res) => {
  const profile = req._customerProfile || sessionProfile(req);
  // Batas web saja: pesan kosong ditolak jujur, pesan >4000
  // karakter ditolak (bukan dipotong diam-diam di service),
  // dan banjir chat per pelanggan ditahan rate limit.
  const chatMessage = typeof (req.body && req.body.message) === 'string'
    ? req.body.message.trim() : '';
  const chatReject = (text) => {
    req.session._msg = { type: 'danger', text };
    return res.redirect('/customer/tickets/' + (parseInt(req.params.id, 10) || 0) + '/chat');
  };
  if (!chatMessage) return chatReject('Pesan chat wajib diisi, tidak boleh kosong.');
  if (chatMessage.length > 4000) {
    return chatReject(`Pesan chat terlalu panjang (maksimal 4000 karakter, sekarang ${chatMessage.length}). Pendekkan pesan lalu kirim lagi.`);
  }
  const chatWaitSec = claimPortalRate('ticket-chat', profile.id);
  if (chatWaitSec > 0) return chatReject(portalRateMessage('ticket-chat', chatWaitSec));
  try {
    const result = ticketChatSvc.postMessage(
      { role: 'customer', id: profile.id, name: profile.name },
      req.params.id, { message: chatMessage });
    if (!result.duplicate) {
      try {
        require('../services/adminNotifyService').notify({
          dedupeKey: `ticket_chat:${result.message.id}`,
          type: 'ticket_chat', severity: 'info',
          title: `💬 Chat tiket #${result.ticket.id} dari pelanggan`,
          body: `${result.message.senderName}: ${String(result.message.message || '').slice(0, 300)}`,
          speech: `Pesan chat baru pada tiket ${result.ticket.id} dari pelanggan ${result.message.senderName}.`,
          payload: { ticketId: result.ticket.id, messageId: result.message.id, senderRole: 'customer', technicianId: Number(result.ticket.technician_id) || null, ticketPool: !(Number(result.ticket.technician_id) > 0) }
        });
      } catch (e) { logger.warn('[TicketChat] notifikasi portal: ' + e.message); }
    }
    req.session._msg = result.profanityWarning
      ? { type: 'danger', text: result.profanityWarning }
      : { type: 'success', text: 'Pesan terkirim ke teknisi.' };
  } catch (e) {
    req.session._msg = { type: 'danger', text: e.message || 'Pesan gagal terkirim.' };
  }
  res.redirect('/customer/tickets/' + (parseInt(req.params.id, 10) || 0) + '/chat');
});

router.post('/tickets/create', requireCustomerSession, verifiedImageUpload(uploadCustomer.array('photos', 5), '/customer/dashboard'), async (req, res) => {
  const loginId = req.session && req.session.phone;
  if (!loginId) return res.redirect('/customer/login');
  
  const profile = req._customerProfile || sessionProfile(req);
  // IDOR: customerId dari body TIDAK dipercaya; selalu profil sesi sendiri.
  const customerId = profile ? profile.id : null;
  // Batas web saja: judul/jenis kendala maks 120 karakter,
  // pesan maks 4000 karakter; kosong (termasuk hanya spasi)
  // ditolak jujur, dan banjir tiket per pelanggan ditahan.
  const subject = typeof (req.body && req.body.subject) === 'string'
    ? req.body.subject.trim() : '';
  const message = typeof (req.body && req.body.message) === 'string'
    ? req.body.message.trim() : '';
  const ticketReject = (text) => {
    cleanupUploadedFiles(req);
    req.session._msg = { type: 'danger', text };
    return res.redirect('/customer/dashboard');
  };
  if (!customerId) return ticketReject('Sesi tidak valid. Silakan login ulang.');
  if (!subject) return ticketReject('Jenis kendala/judul tiket wajib dipilih, tidak boleh kosong.');
  if (!message) return ticketReject('Pesan keluhan wajib diisi, tidak boleh kosong.');
  if (subject.length > 120) {
    return ticketReject(`Judul tiket terlalu panjang (maksimal 120 karakter, sekarang ${subject.length}). Pendekkan judul lalu kirim lagi.`);
  }
  if (message.length > 4000) {
    return ticketReject(`Pesan keluhan terlalu panjang (maksimal 4000 karakter, sekarang ${message.length}). Pendekkan pesan lalu kirim lagi.`);
  }
  const ticketWaitSec = claimPortalRate('ticket-create', customerId);
  if (ticketWaitSec > 0) return ticketReject(portalRateMessage('ticket-create', ticketWaitSec));

  try {
    // Prepare photo data
    let photoPaths = [];
    let photoMetadata = [];
    
    if (req.files && req.files.length > 0) {
      photoPaths = req.files.map(f => '/uploads/tickets/' + f.filename);
      photoMetadata = req.files.map((f, idx) => ({
        filename: f.filename,
        originalName: f.originalname,
        size: f.size,
        uploadedAt: new Date().toISOString(),
        lat: req.body.gps_lat || '',
        lng: req.body.gps_lng || ''
      }));
    }
    
    // Create ticket with photos
    const result = ticketSvc.createTicket(customerId, subject, message, {
      customerPhotos: JSON.stringify(photoPaths),
      customerPhotoMetadata: JSON.stringify(photoMetadata)
    });
    
    const ticketId = result.lastInsertRowid;
    
    req.session._msg = { type: 'success', text: 'Keluhan berhasil dikirim. Tim teknisi akan segera mengeceknya.' };

    // Tiket baru (Imam 23 Des): WA admin + WA pelanggan +
    // Telegram + aplikasi (ticket_new, dedupe scanner sama).
    try {
      const customer = customerSvc.getCustomerById(customerId);
      const photoCount = photoPaths.length;
      const photoText = photoCount > 0 ? `\n📸 *Foto Masalah:* ${photoCount} foto terlampir` : '';
      require('../services/adminNotifyService').notify({
        dedupeKey: `ticket_new:${ticketId}`,
        type: 'ticket_new', severity: 'warning', immediate: true,
        title: `🎫 Tiket gangguan baru #${ticketId}`,
        body: `${customer ? customer.name : 'Pelanggan'}: ${subject} ${message}`.trim(),
        speech: `Tiket gangguan baru. Pelanggan ${customer ? customer.name : 'tanpa nama'}. ${subject}`,
        payload: { ticketId },
        telegramText: `🎫 *TIKET KELUHAN BARU*\n\n` +
          `👤 *Pelanggan:* ${customer ? customer.name : 'Unknown'}\n` +
          `📞 *WhatsApp:* ${customer ? customer.phone : '-'}\n` +
          `📍 *Alamat:* ${customer ? customer.address : '-'}\n` +
          `📝 *Subjek:* ${subject}\n` +
          `💬 *Pesan:* ${message}${photoText}\n\n` +
          `Silakan cek di panel Admin/Teknisi untuk menindaklanjuti.`
      });
      try {
        require('../services/techWaNotifyService').notifyTicketNew({
          ticketId: Number(ticketId), source: 'Portal pelanggan' });
      } catch (_) {}
    } catch (tgErr) {
      logger.error(`[Ticket] Telegram notification error: ${tgErr.message}`);
    }

  } catch (error) {
    cleanupUploadedFiles(req);
    req.session._msg = { type: 'danger', text: 'Gagal mengirim keluhan: ' + error.message };
  }
  res.redirect('/customer/dashboard');
});

// ─── PAYMENT ROUTES ────────────────────────────────────────────────────────
// API endpoint untuk cek status invoice/payment (untuk auto-polling di halaman QRIS dan /isolated)
router.get('/payment/status/:invoiceId', async (req, res) => {
  try {
    const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.params.invoiceId) ?? 0; // Audit46 #7
    const inv = billingSvc.getInvoiceById(invoiceId);

    if (!inv) {
      return res.status(404).json({ error: 'Invoice tidak ditemukan', status: 'error' });
    }

    // CHECK 1: Session-based auth (existing)
    const loginId = req.session && req.session.phone;
    if (loginId) {
      const profile = sessionProfile(req);
      if (profile && Number(inv.customer_id) === Number(profile.id)) {
        return res.json({
          success: true,
          status: String(inv.status || 'unpaid'),
          paid_at: inv.paid_at || null
        });
      }
      // If session doesn't match, fall through to token check
    }

    // CHECK 2: Public token auth (NEW for /isolated polling)
    const publicToken = req.query.t;
    if (publicToken) {
      const settings = getSettingsWithCache();
      const payload = verifyPublicToken(publicToken, resolvePublicTokenSecret(settings));
      
      if (payload && String(payload.invoiceId) === String(invoiceId) && Number(payload.customerId) === Number(inv.customer_id)) {
        return res.json({
          success: true,
          status: String(inv.status || 'unpaid'),
          paid_at: inv.paid_at || null
        });
      }
    }

    return res.status(401).json({ error: 'Unauthorized', status: 'error' });
  } catch (e) {
    logger.error(`[PAYMENT-STATUS] Error: ${e && e.message ? e.message : String(e)}`);
    return res.status(500).json({ error: 'Internal error', status: 'error' });
  }
});

// GET /payment/create hanya halaman konfirmasi (tidak membuat
// transaksi, tidak mengalokasikan kode unik, force di query
// diabaikan). Transaksi dibuat POST + rate limit, satu klik
// tombol konfirmasi di halaman ini.
router.get('/payment/create/:invoiceId', async (req, res) => {
  const loginId = req.session && req.session.phone;
  const publicToken = String(req.query.t || '');
  if (!loginId && !publicToken) return res.redirect('/customer/login');
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  try {
    const settings = getSettingsWithCache();
    const inv = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    const payable = moneyPolicy.invoicePayableGuard(inv);
    if (!payable.ok) throw new Error(payable.alreadyPaid ? 'Tagihan ini sudah lunas.' : payable.message);
    let profile = null;
    if (loginId) {
      profile = sessionProfile(req);
      if (!profile || Number(inv.customer_id) !== Number(profile.id)) throw new Error('Tagihan tidak valid');
    } else {
      const payload = verifyPublicToken(publicToken, resolvePublicTokenSecret(settings));
      if (!payload || String(payload.invoiceId) !== String(inv.id) || Number(payload.customerId) !== Number(inv.customer_id)) throw new Error('Token tidak valid atau expired');
      profile = customerSvc.getCustomerById(inv.customer_id);
      if (!profile) throw new Error('Pelanggan tidak ditemukan');
    }
    const method = String(req.query.method || 'QRIS').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32) || 'QRIS';
    const amountText = 'Rp ' + Number(inv.amount || 0).toLocaleString('id-ID');
    const periodText = moneyPolicy.periodLabel(inv.period_month, inv.period_year);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(`<!doctype html><html lang="id"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Konfirmasi Pembayaran - GobesNet</title></head>` +
      `<body style="font-family:system-ui,sans-serif;padding:24px;max-width:560px;margin:auto">` +
      `<h2>Konfirmasi Pembayaran</h2>` +
      `<p>Pelanggan: <b>${esc(profile.name || inv.customer_name || '-')}</b><br>` +
      `Periode: <b>${esc(periodText)}</b><br>Nominal: <b>${esc(amountText)}</b><br>` +
      `Metode: <b>${esc(method)}</b></p>` +
      `<form method="POST" action="/customer/payment/create/${encodeURIComponent(String(inv.id))}">` +
      `<input type="hidden" name="method" value="${esc(method)}">` +
      (publicToken ? `<input type="hidden" name="t" value="${esc(publicToken)}">` : '') +
      `<label style="display:block;margin:12px 0"><input type="checkbox" name="force" value="1"> Buat link pembayaran baru (abaikan link lama)</label>` +
      `<button type="submit" style="font-size:17px;padding:12px 22px;border-radius:10px;border:0;background:#0f766e;color:#fff">Bayar Sekarang</button>` +
      `</form><p><a href="${loginId ? '/customer/dashboard' : '/isolated'}">Kembali</a></p></body></html>`);
  } catch (error) {
    const msg = esc(error.message || 'Pembayaran belum dapat dibuat');
    return res.status(503).send(`<!doctype html><html lang="id"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Pembayaran - GobesNet</title></head>` +
      `<body style="font-family:system-ui,sans-serif;padding:24px;max-width:560px;margin:auto">` +
      `<h2>Pembayaran belum dapat dibuat</h2><p>${msg}</p>` +
      `<p><a href="/customer/dashboard">Kembali ke dashboard</a></p></body></html>`);
  }
});

router.post('/payment/create/:invoiceId', publicRateLimiter, async (req, res) => {
  const loginId = req.session && req.session.phone;
  const publicToken = String(req.body?.t || req.body?.token || '');
  
  // CHECK 1: Session login
  if (!loginId && !publicToken) {
    return res.redirect('/customer/login');
  }
  
  try {
    const settings = getSettingsWithCache();
    const inv = billingSvc.getInvoiceById(req.params.invoiceId);
    
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    const payable = moneyPolicy.invoicePayableGuard(inv);
    if (!payable.ok) throw new Error(payable.alreadyPaid ? 'Tagihan ini sudah lunas.' : payable.message);

    // Verify loginId atau publicToken
    let profile = null;
    if (loginId) {
      profile = sessionProfile(req);
      if (!profile || Number(inv.customer_id) !== Number(profile.id)) throw new Error('Tagihan tidak valid');
    } else if (publicToken) {
      // Verify public token
      const payload = verifyPublicToken(publicToken, resolvePublicTokenSecret(settings));
      if (!payload || String(payload.invoiceId) !== String(inv.id) || Number(payload.customerId) !== Number(inv.customer_id)) throw new Error('Token tidak valid atau expired');
      // Get customer from invoice
      profile = customerSvc.getCustomerById(inv.customer_id);
      if (!profile) throw new Error('Pelanggan tidak ditemukan');
    } else {
      throw new Error('Akses tidak diizinkan');
    }

    const methodRaw = String(req.body?.method || 'QRIS').toUpperCase();
    const gateway = resolveConfiguredGatewayForAmount(settings, inv.amount);
    if (!gateway) throw new Error('Payment gateway belum dikonfigurasi atau nominal terlalu kecil untuk gateway aktif');
    // Gateway per-invoice + reuse link aktif wajib basis
    // bayar-dulu tunggal; gabungan/di luar basis ditolak jujur.
    if (gateway !== 'qris_static') {
      const basisGuard = uniqueCodeService.gatewayInvoiceBasisGuard(inv.id);
      if (!basisGuard.ok) throw new Error(basisGuard.message);
    }
    
    // Jika gateway adalah QRIS Static, auto-use QRIS_STATIC method
    if (gateway === 'qris_static') {
      const { uniqueCode, amountUnique } = ensureInvoiceQrisUnique(inv, false);
      const qrisQrUrl = await getStaticQrisQrUrlForAmount(settings, amountUnique);
      if (!qrisQrUrl) throw new Error('QRIS statis belum diatur oleh admin');
      const adminWaDigits = getFirstAdminWaDigits(settings);
      return res.render('qris_static', {
        settings,
        backUrl: loginId ? '/customer/dashboard#billing-section' : '/isolated',
        error: null,
        info: null,
        kind: 'invoice',
        invoiceId: Number(inv.id),
        periodText: `${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}`,
        customerName: profile?.name || inv.customer_name || '',
        amountUnique,
        uniqueCode,
        qrisQrUrl,
        helpText: 'Pastikan nominal dibayar sama persis agar sistem dapat mendeteksi pembayaran.',
        adminWaDigits,
        publicToken: publicToken || '',
        proofUrl: '',
        proofActionUrl: '/customer/payment/proof/' + encodeURIComponent(String(inv.id))
      });
    }

    const force = ['1', 'true', 'on'].includes(String(req.body?.force || '').toLowerCase());
    const storedMethod = String(inv.payment_method || '').toUpperCase();
    const methodMatches = !storedMethod || storedMethod === methodRaw;
    if (inv.payment_link && inv.payment_gateway === gateway && methodMatches) {
      let expiresAtMs = inv.payment_expires_at ? customerSvc.parseWibDateTimeMs(inv.payment_expires_at) : 0;
      let payloadExpiresAt = null;
      if (inv.payment_payload) {
        try {
          const parsedPayload = typeof inv.payment_payload === 'string' ? JSON.parse(inv.payment_payload) : inv.payment_payload;
          payloadExpiresAt = resolvePaymentExpiresAt(inv.payment_gateway, { payload: parsedPayload });
          const ms = payloadExpiresAt ? customerSvc.parseWibDateTimeMs(payloadExpiresAt) : 0;
          if (Number.isFinite(ms) && ms > 0) expiresAtMs = ms;
        } catch {}
      }

      if (payloadExpiresAt && payloadExpiresAt !== inv.payment_expires_at) {
        try {
          billingSvc.updatePaymentInfo(inv.id, {
            gateway: inv.payment_gateway,
            order_id: inv.payment_order_id,
            link: inv.payment_link,
            reference: inv.payment_reference,
            payload: inv.payment_payload,
            expires_at: payloadExpiresAt
          });
        } catch {}
      }

      if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()) {
        logger.info(`[Payment] Reusing existing link for INV-${inv.id}`);
        return res.redirect(inv.payment_link);
      }
    }
    
    // Method asing/jalur lain dari klien dinormalkan ke saluran
    // gateway terpilih server, tidak memindahkan jalur (audit18).
    let method =
      gateway === 'midtrans'
        ? (['SNAP', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(methodRaw)
            ? (methodRaw === 'SNAP' ? 'snap' : methodRaw) : 'snap') :
      gateway === 'xendit'
        ? (['XENDIT', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(methodRaw)
            ? (methodRaw === 'XENDIT' ? 'xendit' : methodRaw) : 'xendit') :
      gateway === 'duitku'
        ? (['DUITKU', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(methodRaw)
            ? (methodRaw === 'DUITKU' ? 'duitku' : methodRaw) : 'duitku') :
      methodRaw;
    const cust = customerSvc.getCustomerById(inv.customer_id);
    
    logger.info(`[Payment] Creating payment for INV-${inv.id}, Gateway: ${gateway}, Method: ${method}, Auth: ${loginId ? 'session' : 'publicToken'}`);
    
    // Tentukan base URL aplikasi untuk callback
    const protocol = req.protocol;
    const host = req.get('host');
    const appUrl = settings.app_url || `${protocol}://${host}`;

    let tripayChannels = null;
    let tripayCandidates = null;
    if (gateway === 'tripay') {
      try {
        tripayChannels = await paymentSvc.getTripayChannels();
        const allowedList = (tripayChannels || []).map(c => String(c?.code || '').toUpperCase()).filter(Boolean);
        tripayCandidates = tripayMethodCandidatesForAmount(tripayChannels, inv.amount);
        if (!tripayCandidates || tripayCandidates.length === 0) tripayCandidates = allowedList;
        const allowed = new Set(tripayCandidates);
        if (!allowed.has(method)) method = tripayCandidates[0] || 'QRIS';
      } catch (e) {
        throw new Error('Metode pembayaran Tripay tidak tersedia');
      }
    }

    // Audit35 F1: klaim link HANYA di wrapper paymentService;
    // caller tidak mengklaim lagi (klaim dobel entity sama).
    let result;
    if (gateway === 'midtrans') result = await paymentSvc.createMidtransTransaction(inv, cust, method, appUrl);
    else if (gateway === 'xendit') result = await paymentSvc.createXenditTransaction(inv, cust, method, appUrl);
    else if (gateway === 'duitku') result = await paymentSvc.createDuitkuTransaction(inv, cust, method, appUrl);
    else {
      try {
        result = await paymentSvc.createTripayTransaction(inv, cust, method, appUrl);
      } catch (e) {
        const msg = String(e?.message || e || '');
        const canRetry =
          (msg.includes('Payment channel is not enabled') || msg.includes('Minimum payment amount')) &&
          Array.isArray(tripayChannels) &&
          tripayChannels.length > 0;
        if (!canRetry) throw e;

        const pool = (tripayCandidates && tripayCandidates.length > 0)
          ? tripayCandidates
          : tripayMethodCandidatesForAmount(tripayChannels, inv.amount);
        const fallback = (pool || []).filter(code => code && code !== method)[0];
        if (!fallback) throw e;

        method = fallback;
        result = await paymentSvc.createTripayTransaction(inv, cust, method, appUrl);
      }
    }
    
    if (result.success) {
      const resolvedExpiresAt =
        resolvePaymentExpiresAt(gateway, result) ||
        gatewayDefaultExpiresAtIso(gateway);
      // Simpan info pembayaran ke database
      const upd = billingSvc.updatePaymentInfo(inv.id, {
        gateway: gateway, method,
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload,
        expires_at: resolvedExpiresAt
      });
      if (!upd || upd.changes !== 1) {
        try { require('../services/moneyAudit34Service').recordLinkSaveFailure(db, {
          entityType: 'invoice', entityId: inv.id, gateway, method,
          orderId: result.order_id, amount: inv.amount,
          error: 'updatePaymentInfo tidak berubah' }); } catch (_) {}
        throw new Error('Tagihan berubah saat link dibuat; link baru masuk review, jangan dibayar.');
      }

      logger.info(`[Payment] New link created for INV-${inv.id} via ${gateway}`);
      res.redirect(result.link);
    } else {
      throw new Error(result.message || 'Gagal membuat transaksi');
    }
  } catch (error) {
    logger.error(`[Payment] Create Error: ${error.message}`);
    const msg = String(error.message || 'Pembayaran belum dapat dibuat').replace(/[<>&"]/g, '');
    res.status(503).send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pembayaran - GobesNet</title></head><body style="font-family:system-ui,sans-serif;padding:24px;max-width:560px;margin:auto"><h2>Pembayaran belum dapat dibuat</h2><p>${msg}</p><p>Silakan hubungi admin Gobes Net atau coba lagi nanti.</p><p><a href="/customer/dashboard">Kembali ke dashboard</a></p></body></html>`);
  }
});

router.post('/payment/proof/:invoiceId', requireInvoiceProofAuth, proofUploadGate('invoice'), verifiedImageUpload(uploadProof.single('proof'), '/customer/dashboard'), async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = resolvePublicTokenSecret(settings);
  const token = String((req.body && req.body.token) || req._proofToken || '').trim();
  const payload = req._proofPayload || (token ? verifyPublicToken(token, secret) : null);
  const profile = payload ? null : (req._customerProfile || sessionProfile(req));

  const invoiceId = require('../utils/moneyStatus').strictPositiveId44(req.params.invoiceId) ?? 0; // Audit46 #7
  if (!Number.isFinite(invoiceId) || invoiceId <= 0) {
    cleanupUploadedFiles(req);
    return res.status(400).send('Invoice ID tidak valid');
  }

  try {
    const inv = billingSvc.getInvoiceById(invoiceId);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    const proofGuard = moneyPolicy.invoicePayableGuard(inv);
    if (!proofGuard.ok) throw new Error(proofGuard.alreadyPaid
      ? 'Tagihan sudah lunas.' : 'Tagihan sudah tidak bisa dikonfirmasi: ' + proofGuard.message);

    if (payload) {
      if (Number(inv.customer_id) !== Number(payload.customerId)) throw new Error('Tagihan tidak valid');
    } else {
      if (!profile) throw new Error('Sesi tidak valid, silakan login ulang.');
      if (Number(inv.customer_id) !== Number(profile.id)) throw new Error('Tagihan tidak valid');
    }

    if (!req.file) throw new Error('Bukti transfer belum dipilih');
    const proofHash = proofContentHash(req);
    if (isDuplicateProof('invoice', inv.id, proofHash)) {
      cleanupUploadedFiles(req);
      const backUrlDup = payload ? '/customer/check-billing' : '/customer/dashboard#billing-section';
      return res.render('qris_static', {
        settings, backUrl: backUrlDup, error: null,
        info: 'Bukti yang sama sudah diterima sebelumnya dan sedang menunggu verifikasi admin.',
        kind: 'invoice', invoiceId: Number(inv.id),
        periodText: `${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}`,
        customerName: payload ? (inv.customer_name || '') : (profile?.name || inv.customer_name || ''),
        // Nominal tampil wajib QR basis terbit; Feb di luar
        // basis tampil 0, bukan nominal QR basi sendirian.
        amountUnique: (() => { try {
          return ensureInvoiceQrisUnique(inv, false).amountUnique;
        } catch (_) { return 0; } })(),
        uniqueCode: (() => { try {
          return ensureInvoiceQrisUnique(inv, false).uniqueCode;
        } catch (_) { return 0; } })(),
        qrisQrUrl: getStaticQrisQrUrl(settings), helpText: '',
        adminWaDigits: getFirstAdminWaDigits(settings),
        publicToken: payload ? token : '', proofUrl: '',
        proofActionUrl: '/customer/payment/proof/' + encodeURIComponent(String(inv.id))
      });
    }

    const { uniqueCode, amountUnique } = ensureInvoiceQrisUnique(inv, false);
    const qrisQrUrl = await getStaticQrisQrUrlForAmount(settings, amountUnique);
    if (!qrisQrUrl) throw new Error('QRIS statis belum diatur oleh admin');

    const relPath = '/uploads/payment_proofs/' + String(req.file.filename || '');
    if (!relPath || relPath.endsWith('/')) throw new Error('Gagal menyimpan bukti');

    const baseUrl = getBaseUrl(req, settings);
    const proofUrl = `${baseUrl}${relPath}`;

    try {
      const noteLine = `Bukti bayar: ${proofUrl}`;
      try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db);
        db.prepare("UPDATE invoices SET proof_url=?, proof_status='pending', proof_hash=? WHERE id=?")
          .run(proofUrl, proofHash || null, invoiceId); } catch (_) {}
      db.prepare(`
        UPDATE invoices
        SET notes=CASE
          WHEN notes IS NULL OR TRIM(notes) = '' THEN ?
          ELSE notes || '\n' || ?
        END
        WHERE id=?
      `).run(noteLine, noteLine, invoiceId);
    } catch (e) {
      logger.error('[PaymentProof] Gagal simpan note: ' + (e?.message || e));
    }

    markProofSeen('invoice', inv.id, proofHash);
    markProofAccepted(req);
    try {
      // Bukti bayar QRIS admin: WA admin + Telegram + aplikasi
      // (pembayaran wajib WA, Imam 22 Des).
      const who = payload ? (inv.customer_name || 'Pelanggan') : (profile?.name || inv.customer_name || 'Pelanggan');
      require('../services/paymentNotifyService').notifyPaymentAdmin({
        dedupeKey: `payment-proof:invoice:${inv.id}:${proofHash || proofUrl}`,
        type: 'payment_proof_admin', severity: 'info', immediate: true,
        title: `🧾 Bukti bayar QRIS INV-${inv.id}`,
        body: `${who} mengunggah bukti bayar Rp ${Number(amountUnique).toLocaleString('id-ID')} periode ${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}.`,
        speech: `Bukti pembayaran QRIS baru dari ${who}. Mohon diverifikasi admin.`,
        payload: { invoiceId: inv.id, proofUrl },
        text: `🧾 *KONFIRMASI PEMBAYARAN (QRIS STATIS)*\n\n` +
          `👤 *Nama:* ${who}\n` +
          `🧾 *Invoice:* INV-${inv.id}\n` +
          `📅 *Periode:* ${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}\n` +
          `💰 *Nominal:* Rp ${Number(amountUnique).toLocaleString('id-ID')} (kode ${String(uniqueCode).padStart(3, '0')})\n` +
          `📎 *Bukti:* ${proofUrl}\n`
      });
    } catch (e) {
      logger.error('[PaymentProof] Telegram error: ' + (e?.message || e));
    }

    const adminWaDigits = getFirstAdminWaDigits(settings);
    const backUrl = payload
      ? '/customer/check-billing'
      : '/customer/dashboard#billing-section';

    return res.render('qris_static', {
      settings,
      backUrl,
      error: null,
      info: 'Bukti transfer berhasil diupload. Silakan kirim konfirmasi ke admin.',
      kind: 'invoice',
      invoiceId: Number(inv.id),
      periodText: `${moneyPolicy.periodLabel(inv.period_month, inv.period_year)}`,
      customerName: payload ? (inv.customer_name || '') : (profile?.name || inv.customer_name || ''),
      amountUnique,
      uniqueCode,
      qrisQrUrl,
      helpText: 'Pastikan nominal dibayar sama persis agar sistem dapat mendeteksi pembayaran.',
      adminWaDigits,
      publicToken: payload ? token : '',
      proofUrl,
      proofActionUrl: '/customer/payment/proof/' + encodeURIComponent(String(inv.id))
    });
  } catch (e) {
    cleanupUploadedFiles(req);
    const backUrl = payload
      ? '/customer/check-billing'
      : '/customer/dashboard#billing-section';
    return res.render('qris_static', {
      settings,
      backUrl,
      error: String(e?.message || e || 'Gagal'),
      info: null,
      kind: 'invoice',
      invoiceId,
      periodText: '',
      customerName: '',
      amountUnique: 0,
      uniqueCode: 0,
      qrisQrUrl: getStaticQrisQrUrl(settings),
      helpText: '',
      adminWaDigits: getFirstAdminWaDigits(settings),
      publicToken: payload ? token : '',
      proofUrl: '',
      proofActionUrl: '/customer/payment/proof/' + encodeURIComponent(String(invoiceId))
    });
  }
});

router.post('/voucher/proof/:orderId', requireVoucherProofAuth, proofUploadGate('voucher'), verifiedImageUpload(uploadProof.single('proof'), '/customer/dashboard'), async (req, res) => {
  const settings = getSettingsWithCache();
  const secret = resolvePublicTokenSecret(settings);
  const token = String((req.body && req.body.token) || req._proofToken || '').trim();
  const payload = req._proofPayload || verifyPublicToken(token, secret);
  const orderId = require('../utils/moneyStatus').strictPositiveId44(req.params.orderId) ?? 0; // Audit46 #7
  if (!Number.isFinite(orderId) || orderId <= 0) {
    cleanupUploadedFiles(req);
    return res.status(400).send('Order ID tidak valid');
  }
  if (!payload || Number(payload.voucherOrderId) !== orderId) {
    cleanupUploadedFiles(req);
    return res.status(403).send('Forbidden');
  }

  try {
    const order = db.prepare('SELECT * FROM public_voucher_orders WHERE id=?').get(orderId);
    if (!order) throw new Error('Order tidak ditemukan');
    if (String(order.status || '').trim().toLowerCase() !== 'pending') throw new Error('Order sudah tidak bisa dikonfirmasi (status bukan pending).');

    if (!req.file) throw new Error('Bukti transfer belum dipilih');
    const proofHash = proofContentHash(req);
    if (isDuplicateProof('voucher', orderId, proofHash)) {
      cleanupUploadedFiles(req);
      return res.redirect('/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(token) + '&info=' + encodeURIComponent('Bukti yang sama sudah diterima sebelumnya dan sedang menunggu verifikasi admin.'));
    }

    const { uniqueCode, amountUnique } = ensureVoucherOrderQrisUnique(order, false);
    const qrisQrUrl = await getStaticQrisQrUrlForAmount(settings, amountUnique);
    if (!qrisQrUrl) throw new Error('QRIS statis belum diatur oleh admin');

    const relPath = '/uploads/payment_proofs/' + String(req.file.filename || '');
    if (!relPath || relPath.endsWith('/')) throw new Error('Gagal menyimpan bukti');
    const baseUrl = getBaseUrl(req, settings);
    const proofUrl = `${baseUrl}${relPath}`;

    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (_) {}
    db.prepare(`
      UPDATE public_voucher_orders
      SET proof_url=?,
          proof_status='pending',
          proof_hash=?,
          updated_at=(NOW_LOCAL())
      WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
    `).run(proofUrl, proofHash || null, orderId);
    markProofSeen('voucher', orderId, proofHash);
    markProofAccepted(req);

    try {
      require('../services/paymentNotifyService').notifyPaymentAdmin({
        dedupeKey: `payment-proof:voucher:${orderId}:${proofHash || proofUrl}`,
        type: 'payment_proof_admin', severity: 'info', immediate: true,
        title: `🎫 Bukti bayar voucher QRIS #${orderId}`,
        body: `Order voucher ${order.profile_name || '-'} Rp ${Number(amountUnique).toLocaleString('id-ID')} menunggu verifikasi admin.`,
        speech: 'Bukti pembayaran voucher QRIS baru. Mohon diverifikasi admin.',
        payload: { voucherOrderId: orderId, proofUrl },
        text: `🎫 *KONFIRMASI PEMBAYARAN VOUCHER (QRIS STATIS)*\n\n` +
          `🧾 *Order:* VOUCHER-${orderId}\n` +
          `📦 *Paket:* ${order.profile_name || '-'}${order.validity ? ' (' + formatVoucherValidity(order.validity) + ')' : ''}\n` +
          `💰 *Nominal:* Rp ${Number(amountUnique).toLocaleString('id-ID')} (kode ${String(uniqueCode).padStart(3, '0')})\n` +
          `📞 *WA Pembeli:* ${order.buyer_phone || '-'}\n` +
          `📎 *Bukti:* ${proofUrl}\n`
      });
    } catch (e) {
      logger.error('[VoucherProof] Telegram error: ' + (e?.message || e));
    }

    const adminWaDigits = getFirstAdminWaDigits(settings);
    return res.render('qris_static', {
      settings,
      backUrl: '/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(token),
      error: null,
      info: 'Bukti transfer berhasil diupload. Menunggu verifikasi/auto-detect notifikasi.',
      kind: 'voucher',
      invoiceId: Number(orderId),
      periodText: `${order.profile_name || ''}${order.validity ? ' • ' + formatVoucherValidity(order.validity) : ''}`,
      customerName: order.buyer_phone ? `WA: ${order.buyer_phone}` : 'Pembeli Voucher',
      amountUnique,
      uniqueCode,
      qrisQrUrl,
      helpText: 'Jika notifikasi e-wallet sudah masuk ke sistem, voucher akan otomatis diproses.',
      adminWaDigits,
      publicToken: token,
      proofUrl,
      proofActionUrl: '/customer/voucher/proof/' + encodeURIComponent(String(orderId))
    });
  } catch (e) {
    cleanupUploadedFiles(req);
    return res.redirect('/customer/voucher?order=' + encodeURIComponent(String(orderId)) + '&t=' + encodeURIComponent(token) + '&err=' + encodeURIComponent(String(e?.message || e || 'Gagal')));
  }
});

/**
 * Webhook Callback (Multi-Gateway)
 */
router.get('/payment/callback', (req, res) => {
  res.json({ success: true, message: 'OK. Use POST for gateway notifications.' });
});
router.head('/payment/callback', (req, res) => res.status(200).end());
router.post('/payment/callback', express.json({
  verify: (req, res, buf) => {
    try {
      req.rawBody = buf.toString('utf8');
    } catch {}
  }
}), async (req, res) => {
  const settings = getSettingsWithCache();
  const tripaySignature = req.headers['x-callback-signature'];
  const midtransSignature = req.headers['x-callback-token']; // Midtrans usually uses Basic Auth or IP whitelist, but let's check payload
  
  const jsonBody = req.rawBody || JSON.stringify(req.body);
  let gatewayOrderId = null;
  let orderPrefix = null;
  let targetIdCandidate = null;
  let status = null;
  let gateway = null;
  let gatewayReview = null;
  let refundPartial = false; // Audit33 T4

  // --- DETEKSI TRIPAY ---
  if (tripaySignature) {
    if (!paymentSvc.isGatewayConfigured(settings, 'tripay')) {
      logger.error('[Webhook] Tripay tidak aktif/belum terkonfigurasi, callback ditolak.');
      return res.status(503).json({ success: false, message: 'Tripay gateway not configured' });
    }
    if (paymentSvc.verifyTripayWebhook(jsonBody, tripaySignature, String(settings.tripay_private_key || '').trim())) {
      const { merchant_ref, status: tpStatus } = req.body;
      const parts = String(merchant_ref || '').split('-');
      gatewayOrderId = String(merchant_ref || '') || null;
      orderPrefix = (parts[0] || '').toUpperCase();
      targetIdCandidate = parts[1] || null;
      status = String(tpStatus||'').trim().toUpperCase() === 'PAID' ? 'paid' : (['REFUND','REFUNDED','CHARGEBACK','PARTIAL_REFUND'].includes(String(tpStatus||'').trim().toUpperCase()) ? 'refund' : tpStatus); refundPartial = String(tpStatus||'').trim().toUpperCase() === 'PARTIAL_REFUND';
      gateway = 'Tripay';
    } else {
      logger.error('[Webhook] Signature Tripay tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }
  } 
  // --- DETEKSI MIDTRANS ---
  else if (req.body.transaction_status && req.body.order_id) {
    if (!paymentSvc.isGatewayConfigured(settings, 'midtrans')) {
      logger.error('[Webhook] Midtrans tidak aktif/belum terkonfigurasi, callback ditolak.');
      return res.status(503).json({ success: false, message: 'Midtrans gateway not configured' });
    }
    const serverKey = String(settings.midtrans_server_key || '').trim();
    if (paymentSvc.verifyMidtransWebhook(req.body, serverKey)) {
      const { order_id, transaction_status, status_code, fraud_status } = req.body;
      const parts = String(order_id || '').split('-');
      gatewayOrderId = String(order_id || '') || null;
      orderPrefix = (parts[0] || '').toUpperCase();
      targetIdCandidate = parts[1] || null;
      // Lunas HANYA settlement/capture + status_code 200 +
      // fraud_status accept (audit20). Challenge/kode lain =
      // pending review jujur, deny = ditolak; tidak pernah lunas.
      const txStatus = String(transaction_status || '').trim().toLowerCase();
      const fraudStatus = String(fraud_status || '').trim().toLowerCase();
      if (txStatus === 'settlement' || txStatus === 'capture') {
        if (String(status_code ?? '').trim() === '200' && fraudStatus === 'accept') {
          status = 'paid';
        } else if (fraudStatus === 'deny') {
          status = 'deny';
        } else {
          status = 'pending_review';
          gatewayReview = { txStatus, fraudStatus: fraudStatus || '(kosong)',
            statusCode: String(status_code ?? '').trim() || '(kosong)' };
        }
      } else if (['refund', 'partial_refund', 'chargeback',
          'partial_chargeback'].includes(txStatus)) {
        status = 'refund';
        refundPartial = txStatus.startsWith('partial_');
      } else {
        status = transaction_status;
      }
      gateway = 'Midtrans';
    } else {
      logger.error('[Webhook] Signature Midtrans tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }
  }
  // --- DETEKSI XENDIT ---
  else if (req.body.external_id && req.body.status && !tripaySignature) {
    const xenditToken = req.headers['x-callback-token'];
    const configuredToken = String(settings.xendit_callback_token || '').trim();
    const xenditConfigured = paymentSvc.isGatewayConfigured(settings, 'xendit');
    if (!xenditConfigured) {
      logger.error('[Webhook] Xendit tidak aktif/belum terkonfigurasi, callback ditolak.');
      return res.status(503).json({ success: false, message: 'Xendit gateway not configured' });
    }
    if (!configuredToken) {
      logger.error('[Webhook] Callback Token Xendit belum diatur');
      return res.status(401).json({ success: false, message: 'Xendit callback token not configured' });
    }

    if (moneyPolicy.timingSafeStringEqual(String(xenditToken || '').trim(), configuredToken)) {
      const { external_id, status: xStatus } = req.body;
      const parts = String(external_id || '').split('-');
      gatewayOrderId = String(external_id || '') || null;
      orderPrefix = (parts[0] || '').toUpperCase();
      targetIdCandidate = parts[1] || null;
      status = ['PAID','SETTLED'].includes(String(xStatus||'').trim().toUpperCase()) ? 'paid' : (['REFUNDED','REFUND','CHARGEBACK'].includes(String(xStatus||'').trim().toUpperCase()) ? 'refund' : xStatus);
      gateway = 'Xendit';
    } else {
      logger.error('[Webhook] Callback Token Xendit tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }
  }
  // --- DETEKSI DUITKU ---
  else if (req.body.merchantCode && req.body.merchantOrderId && req.body.resultCode) {
    if (!paymentSvc.isGatewayConfigured(settings, 'duitku')) {
      logger.error('[Webhook] Duitku tidak aktif/belum terkonfigurasi, callback ditolak.');
      return res.status(503).json({ success: false, message: 'Duitku gateway not configured' });
    }
    if (paymentSvc.verifyDuitkuWebhook(req.body, String(settings.duitku_api_key || '').trim(), String(settings.duitku_merchant_code || '').trim())) {
      const { merchantOrderId, resultCode } = req.body;
      const parts = String(merchantOrderId || '').split('-');
      gatewayOrderId = String(merchantOrderId || '') || null;
      orderPrefix = (parts[0] || '').toUpperCase();
      targetIdCandidate = parts[1] || null;
      status = resultCode === '00' ? 'paid' : resultCode;
      gateway = 'Duitku';
    } else {
      logger.error('[Webhook] Signature Duitku tidak valid');
      return res.status(401).json({ success: false, message: 'Invalid signature' });
    }
  }

  // Audit32/33: refund/chargeback = reversal idempoten HANYA
  // bila order+gateway+nominal persis; link superseded/partial/
  // mismatch = review manual, bukan membalik pembayaran aktif.
  // (Integrasi: blok ini khusus status refund; callback paid
  // lanjut ke jalur kredit di bawah, tidak tertahan di sini.)
  if (gatewayOrderId && status === 'refund') {
    try {
      const core32 = require('../services/moneyAudit32Service');
      const linkState = core32.paymentLinkState(db, gatewayOrderId);
      const amount = callbackGuard.parseGatewayCallbackAmount(gateway, req.body);
      let kind = null, row = null, baseAmount = null;
      const byOrder = (table) => db.prepare(
        `SELECT * FROM ${table} WHERE payment_order_id = ?`).get(gatewayOrderId);
      if (orderPrefix === 'TOPUP' || gatewayOrderId.startsWith('TOPUP')) {
        kind = 'customer_topup'; row = byOrder('customer_topup_requests');
        baseAmount = row ? Number(row.amount) : null;
      } else if (orderPrefix === 'AGTOP' || gatewayOrderId.startsWith('AGTOP')) {
        kind = 'agent_topup'; row = byOrder('agent_topup_requests');
        baseAmount = row ? Number(row.amount) : null;
      } else if (orderPrefix === 'VOUCHER' || gatewayOrderId.startsWith('VOUCHER')) {
        kind = 'voucher_order'; row = byOrder('public_voucher_orders');
        baseAmount = row ? Number(row.price) : null;
      } else if (orderPrefix === 'INV' || gatewayOrderId.startsWith('INV')) {
        kind = 'invoice';
        row = db.prepare('SELECT * FROM invoices WHERE payment_order_id = ?')
          .get(gatewayOrderId) || null;
        baseAmount = row ? Number(row.amount) : null;
      }
      const reviewRefund = (reasonText, reasonCode) => {
        try {
          core32.queueReviewAndAlert(db, {
            kind: 'gateway_refund_' + String(reasonCode || 'unknown').replace(/[^a-z_]/g, '_'), entityType: kind || 'gateway',
            entityId: row ? row.id : 0, orderId: gatewayOrderId,
            amount: amount || baseAmount || 0, reason: reasonText,
            dedupeKey: `refund-review:${reasonCode || 'unknown'}:${gatewayOrderId}:${amount ?? 'tanpa-nominal'}` });
        } catch (e) {
          logger.error('[Webhook] Antre review refund gagal: ' + e.message);
        }
        return res.json({ success: true, review: true, reason: reasonCode || 'unknown' });
      };
      const decision = require('../services/moneyAudit33Service').refundDecision({
        row: row ? { ...row, payment_gateway: row.payment_gateway || linkState?.gateway || '' } : row,
        gatewayOrderId, gateway, amount, baseAmount,
        partial: refundPartial, linkStatus: linkState?.status || '' });
      if (decision.action !== 'reverse') {
        const reasons = {
          unknown: 'Callback refund/chargeback order tidak persis tersimpan/nominal tidak terbaca; reversal manual admin.',
          'order-mismatch': 'Order refund tidak sama persis dengan order tersimpan; reversal manual admin.',
          'gateway-mismatch': `Gateway refund (${gateway}) tidak sama dengan gateway tersimpan; reversal manual admin.`,
          superseded: 'Refund untuk link lama (superseded); reversal manual admin agar tidak membalik pembayaran link aktif.',
          partial: `Refund sebagian Rp ${Number(amount || 0).toLocaleString('id-ID')} dari Rp ${Number(baseAmount || 0).toLocaleString('id-ID')}; tidak dibalik penuh otomatis, proses manual admin.`,
        };
        return reviewRefund(reasons[decision.reason] || 'Refund perlu review manual admin.', decision.reason);
      }
      const reversal = require('../services/moneyReversalService').reverseGatewayPayment(db, {
        kind, entityId: row.id, orderId: gatewayOrderId,
        amount: Math.min(amount, Number(baseAmount) || amount), gateway,
        reason: 'Refund/chargeback gateway ' + gateway,
        actor: { type: 'gateway', name: 'Gateway ' + gateway } });
      if (kind === 'voucher_order' && row.voucher_code && !reversal.duplicate) {
        try {
          const user = await mikrotikService.getHotspotUserByName(row.voucher_code, row.router_id ?? null);
          if (user) {
            await mikrotikService.deleteHotspotUser(user.id || user['.id'], row.router_id ?? null);
            const still = await mikrotikService.getHotspotUserByName(row.voucher_code, row.router_id ?? null);
            if (still) throw new Error('user MikroTik masih ada sesudah delete');
          }
          try {
            const revRow35 = db.prepare("SELECT id FROM money_review_queue WHERE dedupe_key=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'")
              .get(reversal.reversalKey + ':mikrotik');
            if (revRow35) require('../services/moneyAudit35Service').resolveMoneyReview(db, {
              id: revRow35.id, actor: { type: 'system', name: 'Sistem webhook' },
              reason: 'user MikroTik tercabut terverifikasi' });
          } catch (_) {}
        } catch (e) {
          logger.error('[Webhook] Cabut voucher refund gagal: ' + e.message);
        }
      }
      return res.json({ success: true, reversal: !reversal.duplicate, duplicate: Boolean(reversal.duplicate) });
    } catch (e) {
      logger.error('[Webhook] Reversal refund gagal: ' + e.message);
      return res.status(500).json({ success: false, uncertain: true, message: 'Reversal belum terbukti; coba lagi.' });
    }
  }

  if (gatewayOrderId && status === 'paid') {
    // Guard audit31: callback lunas hanya dikredit bila order
    // tersimpan + gateway + nominal callback cocok persis.
    // Mismatch/basi/tidak dikenal/dobel sesudah lunas tidak
    // dikredit dan admin di-alert untuk review/refund (dedupe
    // per order+alasan+nominal, jadi retry gateway tidak spam).
    // Signature dan pembuatan transaksi gateway tidak diubah.
    const callbackAmount = callbackGuard.parseGatewayCallbackAmount(gateway, req.body);
    const alertCallbackReview = ({ kind, reason, expectedAmount = null, storedStatus = '' }) => {
      const reasonLabel = {
        amount_unreadable: 'nominal callback tidak terbaca',
        amount_mismatch: 'nominal callback tidak sama dengan nominal order tersimpan',
        stale_order: 'order callback basi (order tersimpan sudah berbeda)',
        stale_gateway: 'gateway callback berbeda dari gateway order tersimpan',
        unknown_order: 'order callback tidak dikenal',
        already_paid: 'callback lunas diterima lagi sesudah status lunas',
        stale_status: 'status order tersimpan bukan menunggu pembayaran',
        manual_lane: 'order jalur manual tidak boleh dikredit callback gateway',
        inconsistent_total: 'total tersimpan tidak konsisten',
      }[reason] || reason;
      const rp = (v) => v === null || v === undefined
        ? 'tidak terbaca' : 'Rp ' + Number(v).toLocaleString('id-ID');
      logger.error(`[Webhook] Callback ${kind} ${gatewayOrderId} ditahan review admin: ${reason} callback=${callbackAmount} diharapkan=${expectedAmount} status=${storedStatus || '-'}`);
      try {
        const causeMap = { amount_mismatch: 'mismatch', amount_unreadable: 'mismatch',
          unknown_order: 'unknown', already_paid: 'already-paid',
          stale_order: 'stale', stale_gateway: 'stale', stale_status: 'stale',
          manual_lane: 'mismatch', inconsistent_total: 'mismatch' };
        require('../services/moneyAudit34Service').queueCallbackReview(db, {
          cause: causeMap[reason] || 'unknown', entityType: kind,
          entityId: gatewayOrderId, orderId: gatewayOrderId,
          amount: callbackAmount || expectedAmount || 0, gateway,
          detail: reasonLabel + ' (status tersimpan ' + (storedStatus || '-') + ')' });
      } catch (e) { logger.error('[Webhook] Antre Money Review callback gagal: ' + e.message); }
      notifyPaymentAdminSafe({
        dedupeKey: `payment-review:callback:${reason}:${gatewayOrderId}:${callbackAmount ?? 'tanpa-nominal'}`,
        type: 'payment_review', severity: 'warning',
        title: `⚠️ Callback pembayaran perlu review/refund ${gatewayOrderId}`,
        body: `${kind} via ${gateway}: ${reasonLabel}. Nominal callback ${rp(callbackAmount)}, nominal order tersimpan ${rp(expectedAmount)}. Tidak dikredit dobel.`,
        speech: 'Peringatan. Callback pembayaran perlu review admin. Tidak dikredit dobel.',
        payload: { gatewayOrderId, gateway, kind, reason, callbackAmount, expectedAmount, storedStatus },
        text: `⚠️ *CALLBACK PEMBAYARAN PERLU REVIEW/REFUND*\n\n🧾 *Jenis:* ${kind}\n🔖 *Order:* ${gatewayOrderId}\n🏷️ *Via:* ${gateway}\n📌 *Sebab:* ${reasonLabel}\n💰 *Nominal callback:* ${rp(callbackAmount)}\n💰 *Nominal order tersimpan:* ${rp(expectedAmount)}${storedStatus ? `\n📌 *Status tersimpan:* ${storedStatus}` : ''}\n\nSaldo/tagihan/voucher TIDAK dikredit (ulang) otomatis. Periksa transaksi ini di dashboard gateway: bila ini pembayaran kedua/uangnya memang masuk, proses refund atau tindak lanjut manual; bila hanya pengiriman ulang callback yang sama, abaikan.`
      });
    };
    const matchCallback = (kind, row, baseAmount) => {
      const match = callbackGuard.matchStoredCallbackOrder({
        gateway, gatewayOrderId, body: req.body, row, baseAmount });
      if (!match.ok) {
        alertCallbackReview({ kind, reason: match.reason,
          expectedAmount: match.expectedAmount,
          storedStatus: row ? String(row.status || '') : '' });
      }
      return match;
    };

    // --- 1. Cek Request Top-Up Saldo Pelanggan (Prefix TOPUP) ---
    if (orderPrefix === 'TOPUP' || gatewayOrderId.startsWith('TOPUP')) {
      const topupEntityId = callbackGuard.extractCallbackEntityId('TOPUP', gatewayOrderId);
      const topupReq = db.prepare('SELECT * FROM customer_topup_requests WHERE payment_order_id = ? OR id = ?').get(gatewayOrderId, topupEntityId);
      if (!topupReq) {
        alertCallbackReview({ kind: 'Top-up saldo pelanggan', reason: 'unknown_order' });
        return res.json({ success: true, review: true });
      }
      if (!matchCallback('Top-up saldo pelanggan', topupReq, topupReq.amount).ok) {
        return res.json({ success: true, review: true });
      }
      if (String(topupReq.status || '').trim().toLowerCase() !== 'pending') {
        alertCallbackReview({ kind: 'Top-up saldo pelanggan',
          reason: String(topupReq.status).trim().toLowerCase() === 'paid'
            ? 'already_paid' : 'stale_status',
          expectedAmount: topupReq.amount, storedStatus: String(topupReq.status || '') });
        return res.json({ success: true, review: true });
      }
      if (String(topupReq.status || '').trim().toLowerCase() === 'pending') {
        const reqId = Number(topupReq.id);
        logger.info(`[Webhook] Pembayaran Top-Up Pelanggan diterima via ${gateway} untuk Request ID: ${reqId}`);
        
        // Pemilik hilang/nominal tidak sah/saldo tidak bergerak =
        // rollback (request kembali pending) + respons uncertain
        // 500 agar gateway mencoba lagi; TIDAK pernah sukses palsu.
        const topupAmount = Number(topupReq.amount);
        let topupClaimed = false;
        let topupCredit = null;
        try {
          if (!Number.isSafeInteger(topupAmount) || topupAmount <= 0) {
            throw new Error('Nominal top-up tidak sah');
          }
          // Audit33 integrasi: offset hutang refund open tertua
          // dari kredit callback ini, atomik anti-dobel.
          topupCredit = require('../services/moneyAudit33Service')
            .creditGatewayTopup(db, { kind: 'customer_topup',
              requestId: reqId, creditAmount: topupAmount,
              actorName: 'Gateway ' + gateway, gateway });
          topupClaimed = topupCredit.claimed === true;
        } catch (topupErr) {
          logger.error('[Webhook] Top-up saldo dibatalkan (uncertain): ' + topupErr.message);
          return res.status(500).json({ success: false, uncertain: true,
            message: 'Top-up belum terbukti masuk saldo; coba lagi.' });
        }
        if (!topupClaimed) {
          if (topupCredit && topupCredit.reversalReview) {
            return res.json({ success: true, review: true, reversalReview: true });
          }
          alertCallbackReview({ kind: 'Top-up saldo pelanggan', reason: 'already_paid',
            expectedAmount: topupReq.amount, storedStatus: 'paid' });
          return res.json({ success: true, review: true });
        }

        const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(topupReq.customer_id);
        notifyPaymentAdminSafe({
          dedupeKey: `payment:topup:${reqId}`, type: 'payment',
          title: `💰 Top-up saldo lunas #${reqId}`,
          body: `${customer?.name || 'Pelanggan'} Rp ${Number(topupReq.amount).toLocaleString('id-ID')} via ${gateway}.`,
          speech: `Top-up saldo ${customer?.name || 'pelanggan'} lunas.`,
          payload: { topupId: reqId, customerId: topupReq.customer_id, amount: topupReq.amount },
          text: `✅ *TOP-UP SALDO LUNAS*\n\n👤 *Nama:* ${customer?.name || 'Pelanggan'}\n🧾 *Top-Up:* #${reqId}\n💰 *Nominal:* Rp ${Number(topupReq.amount).toLocaleString('id-ID')}\n🏷️ *Via:* ${gateway}`
        });
        // Kirim notifikasi WA ke pelanggan
        if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false) && customer && customer.phone) {
          try {
            const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
            if (whatsappStatus.connection === 'open') {
              const currentBalance = db.prepare('SELECT balance FROM customers WHERE id = ?').get(customer.id)?.balance || 0;
              const waMsg = 
                `✅ *TOP-UP SALDO BERHASIL*\n\n` +
                `👤 *Nama:* ${customer.name}\n` +
                `💰 *Nominal:* Rp ${Number(topupReq.amount).toLocaleString('id-ID')}\n` +
                (topupCredit && topupCredit.offsetTotal > 0
                  ? `🧾 *Potong hutang refund:* Rp ${Number(topupCredit.offsetTotal).toLocaleString('id-ID')} (saldo masuk Rp ${Number(topupCredit.creditAfterOffset).toLocaleString('id-ID')})\n` : '') +
                `💳 *Total Saldo:* Rp ${Number(currentBalance).toLocaleString('id-ID')}\n` +
                `🏷️ *Via:* ${gateway}\n\n` +
                `Saldo tercatat di akun pelanggan.`;
              await sendWA(customer.phone, waMsg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'topup', dedupeKey: 'payment:topup:' + reqId });
            }
          } catch(waErr) { logger.error('[Topup Webhook] WA error: ' + waErr.message); }
        }
      }
      return res.json({ success: true });
    }

    // --- 2. Cek Request Top-Up Saldo Agen (Prefix AGTOP) ---
    if (orderPrefix === 'AGTOP' || gatewayOrderId.startsWith('AGTOP')) {
      const agentEntityId = callbackGuard.extractCallbackEntityId('AGTOP', gatewayOrderId);
      const agentTopupReq = db.prepare('SELECT * FROM agent_topup_requests WHERE payment_order_id = ? OR id = ?').get(gatewayOrderId, agentEntityId);
      if (!agentTopupReq) {
        alertCallbackReview({ kind: 'Top-up deposit seller', reason: 'unknown_order' });
        return res.json({ success: true, review: true });
      }
      {
        const reqId = Number(agentTopupReq.id);
        logger.info(`[Webhook] Pembayaran Top-Up Agen diterima via ${gateway} untuk Request ID: ${reqId}`);

        let pObj = {};
        try {
          pObj = agentTopupReq.payment_payload ? JSON.parse(agentTopupReq.payment_payload) : {};
        } catch (_) {}
        const uniqueCode = Number(pObj.unique_code || 0);
        const creditAmount = Number(pObj.total_amount || (Number(agentTopupReq.amount || 0) + uniqueCode));
        // Jalur manual tegas terpisah (audit17): topup manual/
        // QRIS statis tidak pernah dikredit callback gateway;
        // saldo hanya lewat verifikasi manual admin. Baris lama
        // method manual yang terlanjur masuk gateway juga ditahan
        // untuk review admin (nominal gateway lama = amount,
        // total berkode unik tidak terbukti dibayar). Matching
        // gateway tidak diubah; ini guard kreditnya.
        const storedGateway = String(agentTopupReq.payment_gateway || '').trim().toLowerCase();
        const storedMethod = String(pObj.method || '').trim().toUpperCase();
        const manualLaneStored = pObj.manual_verification === true ||
          ['manual', 'qris_static'].includes(storedGateway) ||
          ['MANUAL_BANK', 'QRIS_MANUAL'].includes(storedMethod);
        // Konsisten = kredit persis amount (gateway web, termasuk
        // baris lama yang unique_code-nya tersimpan tetapi total
        // memang amount) atau persis amount + kode unik (API/
        // manual yang dibayar totalnya). Selain itu ditahan.
        const totalConsistent = Number.isSafeInteger(creditAmount) &&
          Number.isSafeInteger(Number(agentTopupReq.amount)) &&
          Number.isSafeInteger(uniqueCode) && uniqueCode >= 0 && uniqueCode <= 999 &&
          (creditAmount === Number(agentTopupReq.amount) ||
           creditAmount === Number(agentTopupReq.amount) + uniqueCode);
        if (String(agentTopupReq.status || '').trim().toLowerCase() !== 'pending') {
          const m = matchCallback('Top-up deposit seller', agentTopupReq, creditAmount);
          if (m.ok) {
            alertCallbackReview({ kind: 'Top-up deposit seller',
              reason: String(agentTopupReq.status).trim().toLowerCase() === 'paid'
                ? 'already_paid' : 'stale_status',
              expectedAmount: creditAmount,
              storedStatus: String(agentTopupReq.status || '') });
          }
          return res.json({ success: true, review: true });
        }
        if (manualLaneStored || !totalConsistent) {
          logger.error(`[Webhook] Top-up seller #${reqId} ditahan review admin: manual=${manualLaneStored} totalKonsisten=${totalConsistent} gateway=${storedGateway || '-'} method=${storedMethod || '-'}`);
          alertCallbackReview({ kind: 'Top-up deposit seller',
            reason: manualLaneStored ? 'manual_lane' : 'inconsistent_total',
            expectedAmount: creditAmount, storedStatus: String(agentTopupReq.status || '') });
          return res.status(500).json({ success: false, uncertain: true,
            message: 'Top-up seller perlu verifikasi manual admin; saldo belum ditambah otomatis.' });
        }
        if (!matchCallback('Top-up deposit seller', agentTopupReq, creditAmount).ok) {
          return res.json({ success: true, review: true });
        }

        let agentTopupClaimed = false;
        let agentTopupCredit = null;
        try {
          if (!Number.isSafeInteger(creditAmount) || creditAmount <= 0) {
            throw new Error('Nominal top-up seller tidak sah');
          }
          // Audit33 integrasi: offset hutang refund open tertua
          // dari kredit callback ini, atomik anti-dobel; ledger
          // balance_after = saldo akhir sesudah offset.
          agentTopupCredit = require('../services/moneyAudit33Service')
            .creditGatewayTopup(db, { kind: 'agent_topup',
              requestId: reqId, creditAmount,
              actorName: 'Gateway ' + gateway, gateway, uniqueCode });
          agentTopupClaimed = agentTopupCredit.claimed === true;
        } catch (agentTopupErr) {
          logger.error('[Webhook] Top-up seller dibatalkan (uncertain): ' + agentTopupErr.message);
          return res.status(500).json({ success: false, uncertain: true,
            message: 'Top-up seller belum terbukti masuk saldo; coba lagi.' });
        }
        if (!agentTopupClaimed) {
          if (agentTopupCredit && agentTopupCredit.reversalReview) {
            return res.json({ success: true, review: true, reversalReview: true });
          }
          alertCallbackReview({ kind: 'Top-up deposit seller', reason: 'already_paid',
            expectedAmount: creditAmount, storedStatus: 'paid' });
          return res.json({ success: true, review: true });
        }

        const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentTopupReq.agent_id);
        notifyPaymentAdminSafe({
          dedupeKey: `payment:agent-topup:${reqId}`, type: 'payment',
          title: `💰 Top-up deposit seller lunas #${reqId}`,
          body: `${agent?.name || 'Seller'} Rp ${Number(creditAmount).toLocaleString('id-ID')} via ${gateway}.`,
          speech: `Top-up deposit seller ${agent?.name || ''} lunas.`,
          payload: { agentTopupId: reqId, agentId: agentTopupReq.agent_id, amount: creditAmount },
          text: `✅ *TOP-UP DEPOSIT SELLER LUNAS*\n\n👤 *Seller:* ${agent?.name || 'Seller'}\n🧾 *Top-Up:* #${reqId}\n💰 *Saldo masuk:* Rp ${Number(creditAmount).toLocaleString('id-ID')}\n🏷️ *Via:* ${gateway}`
        });
        // Kirim notifikasi WA ke Agen
        if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false) && agent && agent.phone) {
          try {
            const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
            if (whatsappStatus.connection === 'open') {
              const currentBalance = db.prepare('SELECT balance FROM agents WHERE id = ?').get(agent.id)?.balance || 0;
              const waMsg = 
                `✅ *TOP-UP DEPOSIT AGEN BERHASIL*\n\n` +
                `👤 *Nama Agen:* ${agent.name}\n` +
                `💰 *Nominal Top-Up:* Rp ${Number(agentTopupReq.amount).toLocaleString('id-ID')}\n` +
                `${uniqueCode > 0 ? `🏷️ *Kode Unik:* +Rp ${uniqueCode.toLocaleString('id-ID')}\n` : ''}` +
                (agentTopupCredit && agentTopupCredit.offsetTotal > 0
                  ? `🧾 *Potong hutang refund:* Rp ${Number(agentTopupCredit.offsetTotal).toLocaleString('id-ID')}\n` : '') +
                `💵 *Total Saldo Masuk:* Rp ${Number(agentTopupCredit ? agentTopupCredit.creditAfterOffset : creditAmount).toLocaleString('id-ID')}\n` +
                `💳 *Total Saldo Sekarang:* Rp ${Number(currentBalance).toLocaleString('id-ID')}\n` +
                `🏷️ *Via:* ${gateway}\n\n` +
                `Deposit sudah bertambah dan bisa digunakan kembali.`;
              await sendWA(agent.phone, waMsg, { category: 'payment', recipientRole: 'seller', dedupeKey: 'payment:agent-topup:' + reqId });
            }
          } catch(waErr) { logger.error('[AgentTopup Webhook] WA error: ' + waErr.message); }
        }
      }
      return res.json({ success: true });
    }

    // --- 3. Cek Pesanan Voucher Hotspot (Prefix VOUCHER) ---
    if (orderPrefix === 'VOUCHER' || gatewayOrderId.startsWith('VOUCHER')) {
      const voucherEntityId = callbackGuard.extractCallbackEntityId('VOUCHER', gatewayOrderId);
      const order = db.prepare('SELECT * FROM public_voucher_orders WHERE payment_order_id = ? OR id = ?').get(gatewayOrderId, voucherEntityId);
      if (!order) {
        alertCallbackReview({ kind: 'Voucher hotspot', reason: 'unknown_order' });
        return res.json({ success: true, review: true });
      }
      if (order) {
        const orderId = Number(order.id || 0);
        if (!Number.isFinite(orderId) || orderId <= 0) return res.json({ success: true });
        if (!matchCallback('Voucher hotspot', order, order.price).ok) {
          return res.json({ success: true, review: true });
        }
        // Audit41: callback voucher tidak lewat markAsPaid/kredit
        // topup, jadi guard maintenance eksplisit sebelum status
        // paid/fulfillment MikroTik. 500 uncertain = gateway retry
        // sesudah restore, pembayaran tidak hilang/dikredit dobel.
        try {
          require('../services/moneyAudit34Service')
            .assertNotMaintenance(db, 'callback voucher gateway');
        } catch (maintErr) {
          return res.status(500).json({ success: false, uncertain: true,
            maintenance: true,
            message: 'Sistem sedang pemeliharaan; callback voucher ditahan untuk dicoba lagi.' });
        }

        // Anomali 26 Des #2: refund mendahului lunas menahan
        // pelunasan/fulfillment voucher order yang sama.
        const voucherReversalGuard = require('../services/moneyReversalService')
          .guardPaidAgainstPendingReversal(db, { kind: 'voucher_order',
            entityId: orderId, orderId: gatewayOrderId, amount: order.price });
        if (voucherReversalGuard.blocked) {
          return res.json({ success: true, review: true, reversalReview: true });
        }

        logger.info(`[Webhook] Pembayaran diterima via ${gateway} untuk Voucher Order ID: ${orderId}`);

        if (String(order.status || '').trim().toLowerCase() === 'pending') {
          db.prepare(`
            UPDATE public_voucher_orders
            SET status='paid', paid_at=(NOW_LOCAL()), updated_at=(NOW_LOCAL())
            WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
          `).run(orderId);
        }

        const fresh = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId);
        if (!fresh) return res.json({ success: true });
        if (String(fresh.status || '').trim().toLowerCase() === 'fulfilled' && fresh.voucher_code) {
          alertCallbackReview({ kind: 'Voucher hotspot', reason: 'already_paid',
            expectedAmount: fresh.price, storedStatus: String(fresh.status || '') });
          return res.json({ success: true, review: true });
        }
        // Status paid belum fulfilled = fulfillment sebelumnya
        // gagal; callback ulang yang cocok tetap melanjutkan
        // fulfillment (bukan kredit dobel). Fulfilling = proses
        // bersamaan yang sama, cukup diakui. Status lain
        // (expired/cancelled/dll) = basi, review/refund.
        if (String(fresh.status || '').trim().toLowerCase() === 'fulfilling') {
          try { require('../services/moneyAudit34Service').queueCallbackReview(db, {
            cause: 'stale', entityType: 'voucher_order', entityId: orderId,
            orderId: gatewayOrderId, amount: fresh.price, gateway,
            detail: 'callback ulang saat order fulfilling tanpa voucher terbukti' }); } catch (_) {}
          return res.json({ success: false, status: 'fulfilling', review: true,
            message: 'Pembayaran diterima, voucher belum terbukti dibuat; sedang dipulihkan.' });
        }
        if (String(fresh.status || '').trim().toLowerCase() !== 'paid') {
          alertCallbackReview({ kind: 'Voucher hotspot', reason: 'stale_status',
            expectedAmount: fresh.price, storedStatus: String(fresh.status || '') });
          return res.json({ success: true, review: true });
        }
        // Klaim atomik SEBELUM membuat kode MikroTik: callback
        // dobel bersamaan hanya satu yang menang.
        const voucherClaim = db.prepare(`
          UPDATE public_voucher_orders
          SET status='fulfilling', updated_at=(NOW_LOCAL())
          WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='paid'
        `).run(orderId);
        if (voucherClaim.changes !== 1) return res.json({ success: true });

        try {
          let created = null;
          let attempt = 0;
          
          // ── Load Paket Voucher Config ──────────────────
          // SATU aturan panjang/charset/prefix dengan batch web+API
          // (resolveVoucherCodeOptions): total kode TEPAT codeLength
          // (tanpa lantai 4 inti), charset paket yang sama, tanpa
          // paket default 8 angka. Prefix >= panjang ditolak jujur
          // ke catch fulfillment (admin diberi tahu), bukan kode
          // diam-diam lebih panjang dari aturan paket.
          let pkg = null;
          // Paket yang dinonaktifkan admin sesudah order dibuat/
          // dibayar tidak dibuatkan voucher MikroTik: order
          // kembali 'paid' lewat catch di bawah + admin diberi
          // tahu untuk tindak lanjut/refund manual (audit19).
          const pkgState = publicVoucherPackageState(
            db, fresh.router_id ?? null, fresh.profile_name);
          if (pkgState.inactive) {
            throw new Error('Paket voucher ' + fresh.profile_name +
              ' sedang tidak aktif; voucher tidak dibuat.');
          }
          pkg = pkgState.row;
          const codeOpts = resolveVoucherCodeOptions({}, pkg, { strongCore: true });
          const prefix = codeOpts.prefix;
          const codeLength = codeOpts.codeLength;
          const charset = codeOpts.charset;
          // Fondasi remc upaya-terbaik: pesanan sudah dibayar,
          // gagal perbaikan tidak menggagalkan voucher pembeli.
          await tryEnsureVoucherProfileFoundationByName({
            profileName: fresh.profile_name,
            routerId: fresh.router_id ?? null, pkg, mikrotikService,
            audit: ({ action, entityType, entityId, details }) =>
              require('../services/auditTrailService').logAuditTrail({
                action, entity_type: entityType,
                entity_id: String(entityId ?? ''),
                actor_type: 'system', actor_id: 'public-fulfillment',
                actor_name: 'Fulfillment Publik',
                details: { ...details, via: 'public-order' } }),
            onError: (e) => logger.warn(
              '[Voucher] Auto-fix fondasi remc fulfillment gagal: ' + e.message)
          });

          while (attempt < 10) {
            attempt++;
            const coreLen = codeLength - prefix.length;
            const code = prefix + generateVoucherCode(coreLen, charset);
            const pass = code;
            const now = new Date();
            const dd = String(now.getDate()).padStart(2, '0');
            const mm = String(now.getMonth() + 1).padStart(2, '0');
            const yy = String(now.getFullYear()).slice(-2);
            const comment = `vc-online-${dd}.${mm}.${yy}`;
            const userData = {
              server: 'all',
              name: code,
              password: pass,
              profile: fresh.profile_name,
              comment
            };
            if (fresh.validity) userData['limit-uptime'] = fresh.validity;

            try {
              await mikrotikService.addHotspotUser(userData, fresh.router_id ?? null);
              created = { code, pass, comment };
              break;
            } catch (e) {
              const msg = String(e?.message || e || '').toLowerCase();
              const isDup = msg.includes('already') || msg.includes('exist') || msg.includes('duplicate');
              if (isDup) continue;
              // Audit32 timeout: cek user kode sama sebelum retry.
              try {
                const existingUser = await mikrotikService.getHotspotUserByName(code, fresh.router_id ?? null);
                if (existingUser && String(existingUser.comment || '') === comment) {
                  created = { code, pass, comment }; break;
                }
                if (existingUser) continue;
              } catch (_) {
                try { require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
                  kind: 'voucher_orphan_check_failed', entityType: 'voucher_order', entityId: orderId,
                  amount: fresh.price,
                  reason: 'Fulfillment voucher timeout dan keberadaan user MikroTik belum terbaca; periksa orphan.',
                  dedupeKey: 'orphan-voucher:' + orderId + ':' + code }); } catch (_) {}
              }
              throw e;
            }
          }
          if (!created) throw new Error('Gagal membuat voucher (kode duplikat terlalu sering)');

          const fulfilledUpd = db.prepare(`
            UPDATE public_voucher_orders
            SET status='fulfilled',
                fulfilled_at=(NOW_LOCAL()),
                voucher_code=?,
                voucher_password=?,
                voucher_comment=?,
                updated_at=(NOW_LOCAL())
            WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling'
          `).run(created.code, created.pass, created.comment, orderId);
          if (fulfilledUpd.changes !== 1) {
            // Order berubah: bersihkan user yatim + alert.
            try {
              const orphan = await mikrotikService.getHotspotUserByName(created.code, fresh.router_id ?? null);
              if (orphan && String(orphan.comment || '') === created.comment)
                await mikrotikService.deleteHotspotUser(orphan.id || orphan['.id'], fresh.router_id ?? null);
            } catch (_) {
              try { require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
                kind: 'voucher_orphan_cleanup_failed', entityType: 'voucher_order', entityId: orderId,
                reason: 'Order voucher berubah sesudah user MikroTik dibuat dan cleanup belum terbukti.',
                dedupeKey: 'orphan-cleanup-voucher:' + orderId }); } catch (_) {}
            }
            throw new Error('Order voucher berubah saat fulfillment; voucher yatim dibersihkan/dialert.');
          }

          try { auditTrail.logAuditTrail({
            action: 'VOUCHER_GATEWAY_FULFILLED', entity_type: 'voucher_order',
            entity_id: String(orderId), actor_type: 'gateway',
            actor_name: 'Gateway ' + gateway,
            details: { gateway, gatewayOrderId, amount: fresh.price,
              profile: fresh.profile_name || '' } }); } catch (_) {}
          try {
            const soundboxSvc = require('../services/soundboxService');
            soundboxSvc.queueSoundboxEvent({
              type: 'voucher',
              title: 'Voucher #' + orderId,
              amount: fresh.price,
              customerName: fresh.profile_name || 'Hotspot', dedupeKey: 'payment:voucher:' + orderId
            });
          } catch (e) {
            logger.warn('[Soundbox] CP voucher event error: ' + (e?.message || e));
          }

          notifyPaymentAdminSafe({
            dedupeKey: `payment:voucher:${orderId}`, type: 'payment',
            title: `💰 Pembayaran voucher lunas #${orderId}`,
            body: `Voucher ${fresh.profile_name || '-'} Rp ${Number(fresh.price || 0).toLocaleString('id-ID')} via ${gateway}.`,
            speech: `Pembayaran voucher ${fresh.profile_name || ''} lunas.`,
            payload: { voucherOrderId: orderId, amount: fresh.price },
            text: `✅ *PEMBAYARAN VOUCHER LUNAS*\n\n🧾 *Order:* VOUCHER-${orderId}\n📦 *Paket:* ${fresh.profile_name || '-'}\n💰 *Nominal:* Rp ${Number(fresh.price || 0).toLocaleString('id-ID')}\n📞 *WA Pembeli:* ${fresh.buyer_phone || '-'}\n🏷️ *Via:* ${gateway}`
          });
          if (require('../utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
            try {
              const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
              if (whatsappStatus.connection !== 'open') throw new Error('Bot WhatsApp belum terhubung');
              if (!fresh.buyer_phone) throw new Error('Nomor WhatsApp pembeli kosong');
              const msg = require('../services/moneyAudit33Service').renderVoucherBuyerMessage({
                renderFn: whatsappService.renderCustomerTemplateMessage,
                paket: fresh.profile_name || '-', masaAktif: formatVoucherValidity(fresh.validity),
                kode: created.code, password: created.pass,
                harga: `Rp ${Number(fresh.price || 0).toLocaleString('id-ID')}`,
                rincian: `✅ Pembayaran diterima via *${gateway}*` });
              const waSent = await require('../utils/voucherWaImage').sendVoucherWa(
                sendWA, fresh.buyer_phone, msg,
                { category: 'payment', recipientRole: 'customer', customerName: '', customerContext: 'voucher', dedupeKey: 'payment:voucher:' + orderId },
                { profile: fresh.profile_name, validity: formatVoucherValidity(fresh.validity),
                  code: created.code, password: created.pass,
                  price: `Rp ${Number(fresh.price || 0).toLocaleString('id-ID')}`,
                  priceNumber: Number(fresh.price || 0) });
              if (!moneyPolicy.normalizeWaSendResult(waSent).sent) {
                throw new Error('WA voucher tidak terkirim');
              }
              db.prepare(`
                UPDATE public_voucher_orders
                SET wa_sent=1, wa_sent_at=(NOW_LOCAL()), wa_error='', updated_at=(NOW_LOCAL())
                WHERE id=?
              `).run(orderId);
            } catch (waErr) {
              db.prepare(`
                UPDATE public_voucher_orders
                SET wa_sent=0, wa_error=?, updated_at=(NOW_LOCAL())
                WHERE id=?
              `).run(String(waErr?.message || waErr || ''), orderId);
            }
          }
        } catch (e) {
          try {
            db.prepare(`UPDATE public_voucher_orders SET status='paid', updated_at=(NOW_LOCAL())
              WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling' AND (voucher_code IS NULL OR voucher_code='')`).run(orderId);
          } catch (_) {}
          logger.error(`[Webhook] Voucher fulfill gagal (order=${orderId}): ${e.message}`);
          notifyPaymentAdminSafe({
            dedupeKey: `payment-failed:voucher-fulfill:${orderId}`, type: 'payment_failed',
            severity: 'warning',
            title: `⚠️ Voucher lunas gagal dibuat #${orderId}`,
            body: `Pembayaran voucher ${fresh.profile_name || '-'} Rp ${Number(fresh.price || 0).toLocaleString('id-ID')} sudah diterima via ${gateway}, tetapi voucher gagal dibuat: ${e.message}`,
            speech: 'Peringatan. Pembayaran voucher diterima tetapi voucher gagal dibuat.',
            payload: { voucherOrderId: orderId, amount: fresh.price },
            text: `⚠️ *VOUCHER LUNAS GAGAL DIBUAT*\n\n🧾 *Order:* VOUCHER-${orderId}\n📦 *Paket:* ${fresh.profile_name || '-'}\n💰 *Nominal:* Rp ${Number(fresh.price || 0).toLocaleString('id-ID')}\n🏷️ *Via:* ${gateway}\n❌ *Sebab:* ${e.message}\n\nMohon admin tindak lanjuti.`
          });
        }
      }
      return res.json({ success: true });
    }

    // --- 4. Cek Tagihan Bulanan / Pelanggan (Prefix INV) ---
    const idNum = callbackGuard.extractCallbackEntityId('INV', gatewayOrderId) ||
      Number(targetIdCandidate || 0);
    if (orderPrefix && orderPrefix !== 'INV' && !gatewayOrderId.startsWith('INV')) {
      alertCallbackReview({ kind: 'Pembayaran gateway', reason: 'unknown_order' });
      return res.json({ success: true, review: true });
    }
    if (idNum > 0 && (orderPrefix === 'INV' || !orderPrefix || gatewayOrderId.startsWith('INV'))) {
      logger.info(`[Webhook] Pembayaran diterima via ${gateway} untuk Invoice ID: ${idNum}`);

      const checkInv = billingSvc.getInvoiceById(idNum);
      if (!checkInv) {
        alertCallbackReview({ kind: 'Tagihan pelanggan', reason: 'unknown_order' });
        return res.json({ success: true, review: true });
      }
      if (!matchCallback('Tagihan pelanggan', checkInv, checkInv.amount).ok) {
        return res.json({ success: true, review: true });
      }
      if (billingSvc.isPaidInvoiceStatus(checkInv.status)) {
        alertCallbackReview({ kind: 'Tagihan pelanggan', reason: 'already_paid',
          expectedAmount: checkInv.amount, storedStatus: String(checkInv.status || '') });
        return res.json({ success: true, review: true });
      }
      if (String(checkInv.status || '').trim().toLowerCase() !== 'unpaid') {
        alertCallbackReview({ kind: 'Tagihan pelanggan', reason: 'stale_status',
          expectedAmount: checkInv.amount, storedStatus: String(checkInv.status || '') });
        return res.json({ success: true, review: true });
      }
      // Audit42 #2: maintenance = 500 uncertain agar gateway
      // RETRY sesudah restore selesai. Bukan sukses+review yang
      // menghentikan retry padahal tagihan belum dikreditkan.
      try {
        require('../services/moneyAudit34Service')
          .assertNotMaintenance(db, 'callback tagihan gateway');
      } catch (maintErr) {
        return res.status(500).json({ success: false, uncertain: true,
          maintenance: true,
          message: 'Server sedang maintenance; callback tagihan belum diproses, coba lagi.' });
      }
      const paidRes = billingSvc.markAsPaid(idNum, gateway, `Otomatis via Webhook ${gateway}`, { type: 'gateway', name: 'Gateway ' + gateway, expectedCustomerId: checkInv.customer_id, expectedAmount: checkInv.amount });
      if (paidRes && paidRes.maintenance) {
        return res.status(500).json({ success: false, uncertain: true,
          maintenance: true,
          message: 'Server sedang maintenance; callback tagihan belum diproses, coba lagi.' });
      }
      if (!paidRes || paidRes.changes !== 1) {
        alertCallbackReview({ kind: 'Tagihan pelanggan',
          reason: paidRes && paidRes.alreadyPaid ? 'already_paid' : 'stale_status',
          expectedAmount: checkInv.amount,
          storedStatus: String((paidRes && paidRes.invoice && paidRes.invoice.status) || checkInv.status || '') });
        return res.json({ success: true, review: true });
      }
      if (checkInv && paidRes && paidRes.changes === 1) {

        const customer = customerSvc.getCustomerById(checkInv.customer_id);
        
        try {
          const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
          if (whatsappStatus.connection !== 'open') {
            throw new Error('Bot WhatsApp belum terhubung');
          }
          if (!customer.phone) {
            throw new Error('Nomor WhatsApp pelanggan kosong');
          }
          const appUrl = (getSettingsWithCache().public_base_url || appUrlFromReq(req) || '').replace(/\/$/, '');
          const portalUrl = `${appUrl}/customer`;
          const template = db.getAppSetting('whatsapp_payment_success_message', '');

          const formattedMsg = whatsappService.formatPaymentSuccessMessage({
            customerName: customer.name || checkInv.customer_name || 'Pelanggan',
            invoiceId: checkInv.id,
            customerUsername: customer.pppoe_username || customer.id || '-',
            packageName: checkInv.package_name || '-',
            periodMonth: checkInv.period_month,
            periodYear: checkInv.period_year,
            amount: checkInv.amount,
            paymentMethod: gateway || 'Online Gateway',
            paidAt: checkInv.paid_at || new Date(),
            companyName: settings.company_header || 'GOBESNET',
            companyPhone: settings.company_phone || '',
            portalUrl,
            customTemplate: template
          });

          await sendWA(customer.phone, formattedMsg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'payment_success', dedupeKey: 'payment:invoice:' + idNum });
        } catch (waErr) {
          logger.error(`[Webhook] Gagal kirim notif WA: ${waErr.message}`);
        }

        if (customer && require('../utils/moneyStatus').isCustomerIsolatedLegacyStatus(customer.status)) {
          const _nowD=new Date(); const unpaidCount = billingSvc.getUnpaidInvoicesByCustomerId(customer.id).filter(i=>Number(i.period_year)<_nowD.getFullYear()||(Number(i.period_year)===_nowD.getFullYear()&&Number(i.period_month)<=_nowD.getMonth()+1)).length;
          if (unpaidCount === 0) {
            const act42 = require('../utils/activateResult')
              .interpretActivateResult(
                await customerSvc.activateCustomer(customer.id));
            if (act42.ok) {
              logger.info(`[Webhook] Pelanggan ${customer.name} aktif kembali terbukti.`);
            } else {
              logger.warn(`[Webhook] Pembayaran lunas, buka isolir ${customer.name} belum terbukti: ${act42.message}`);
            }
          }
        }
      }
    }
  }

  // Midtrans challenge / settlement belum accept: belum lunas,
  // admin diberi tahu untuk review di dashboard Midtrans.
  // Pelanggan tidak dikirimi pesan gagal (belum final) dan
  // status tagihan/saldo/voucher tidak diubah.
  if (gatewayOrderId && gatewayReview) {
    logger.warn(`[Webhook] Midtrans ${gatewayOrderId} pending review: tx=${gatewayReview.txStatus} status_code=${gatewayReview.statusCode} fraud=${gatewayReview.fraudStatus}; belum lunas.`);
    notifyPaymentAdminSafe({
      dedupeKey: `payment-review:gateway:${gatewayOrderId}:${gatewayReview.txStatus}:${gatewayReview.statusCode}:${gatewayReview.fraudStatus}`,
      type: 'payment_review', severity: 'warning',
      title: `⚠️ Pembayaran Midtrans menunggu review ${gatewayOrderId}`,
      body: `Status ${gatewayReview.txStatus}, kode ${gatewayReview.statusCode}, fraud ${gatewayReview.fraudStatus}. Belum lunas, periksa dashboard Midtrans.`,
      speech: 'Peringatan. Ada pembayaran Midtrans menunggu review. Belum lunas.',
      payload: { gatewayOrderId, status: 'pending_review', ...gatewayReview },
      text: `⚠️ *PEMBAYARAN MIDTRANS MENUNGGU REVIEW*\n\n🧾 *Order:* ${gatewayOrderId}\n📌 *Status:* ${gatewayReview.txStatus} (kode ${gatewayReview.statusCode}, fraud ${gatewayReview.fraudStatus})\n\nBelum lunas. Periksa/putuskan di dashboard Midtrans; jangan aktifkan manual sebelum settlement accept.`
    });
  }

  // Pembayaran gagal/kedaluwarsa/dibatalkan gateway: wajib WA admin
  // + Telegram + aplikasi, dan WA pelanggan/pembeli/seller. Status
  // pembayaran tidak diubah di sini (hanya notifikasi kejadian).
  const terminalFail = ['failed','failure','expired','expire','cancel','cancelled','canceled','deny','denied','refunded','refund'];
  const statusNorm = String(status || '').trim().toLowerCase();
  // Status gateway tidak dikenal tidak boleh sukses diam:
  // uang bisa masuk/chargeback tanpa kredit/reversal.
  // Masuk Money Review + alert, tidak dikredit otomatis.
  const knownGatewayStatus = ['paid', 'refund', 'pending_review',
    'pending', 'unpaid', 'authorize', 'capture', 'settlement',
    ...terminalFail];
  if (gatewayOrderId && statusNorm &&
      !knownGatewayStatus.includes(statusNorm)) {
    try {
      require('../services/moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'gateway_unknown_status', entityType: 'gateway',
        entityId: 0, orderId: gatewayOrderId,
        amount: callbackGuard.parseGatewayCallbackAmount(gateway, req.body) || 0,
        reason: `Callback ${gateway || 'gateway'} order ${gatewayOrderId} berstatus tidak dikenal "${String(status).slice(0, 60)}"; tidak dikredit/direversal otomatis. Periksa dashboard gateway: bila uang masuk, kredit manual; bila chargeback, reversal manual.`,
        dedupeKey: `gateway-unknown-status:${gatewayOrderId}:${statusNorm}` });
    } catch (_) {}
  }
  if (gatewayOrderId && statusNorm && statusNorm !== 'paid' && terminalFail.includes(statusNorm)) {
    const statusLabel = { failed: 'gagal', failure: 'gagal', expired: 'kedaluwarsa', expire: 'kedaluwarsa',
      cancel: 'dibatalkan', cancelled: 'dibatalkan', canceled: 'dibatalkan', deny: 'ditolak',
      denied: 'ditolak', refunded: 'dikembalikan (refund)', refund: 'dikembalikan (refund)' }[statusNorm] || statusNorm;
    let kind = 'Pembayaran', entityId = gatewayOrderId, amount = 0, who = '', phone = '';
    try {
      if (orderPrefix === 'TOPUP' || gatewayOrderId.startsWith('TOPUP')) {
        const r = db.prepare('SELECT * FROM customer_topup_requests WHERE payment_order_id=? OR id=?').get(gatewayOrderId, gatewayOrderId.replace('TOPUP','').replace(/^-/,''));
        if (r) { kind = 'Top-up saldo'; entityId = '#' + r.id; amount = r.amount;
          const c = db.prepare('SELECT name, phone FROM customers WHERE id=?').get(r.customer_id);
          who = c?.name || ''; phone = c?.phone || ''; }
      } else if (orderPrefix === 'AGTOP' || gatewayOrderId.startsWith('AGTOP')) {
        const r = db.prepare('SELECT * FROM agent_topup_requests WHERE payment_order_id=? OR id=?').get(gatewayOrderId, gatewayOrderId.replace('AGTOP','').replace(/^-/,''));
        if (r) { kind = 'Top-up deposit seller'; entityId = '#' + r.id; amount = r.amount;
          const a = db.prepare('SELECT name, phone FROM agents WHERE id=?').get(r.agent_id);
          who = a?.name || ''; phone = a?.phone || ''; }
      } else if (orderPrefix === 'VOUCHER' || gatewayOrderId.startsWith('VOUCHER')) {
        const r = db.prepare('SELECT * FROM public_voucher_orders WHERE payment_order_id=? OR id=?').get(gatewayOrderId, targetIdCandidate);
        if (r) { kind = 'Voucher ' + (r.profile_name || ''); entityId = 'VOUCHER-' + r.id; amount = r.price; phone = r.buyer_phone || ''; }
      } else if (Number(targetIdCandidate) > 0) {
        const inv = billingSvc.getInvoiceById(Number(targetIdCandidate));
        if (inv) { kind = 'Tagihan'; entityId = 'INV-' + inv.id; amount = inv.amount; who = inv.customer_name || '';
          const c = customerSvc.getCustomerById(inv.customer_id); phone = c?.phone || ''; who = who || c?.name || ''; }
      }
    } catch (_) {}
    const failText = `❌ *PEMBAYARAN ${statusLabel.toUpperCase()}*\n\n🧾 *Jenis:* ${kind} ${entityId}\n${who ? `👤 *Nama:* ${who}\n` : ''}💰 *Nominal:* Rp ${Number(amount || 0).toLocaleString('id-ID')}\n🏷️ *Via:* ${gateway || 'Gateway'}\n📌 *Status gateway:* ${status}`;
    notifyPaymentAdminSafe({
      dedupeKey: `payment-failed:gateway:${gatewayOrderId}:${statusNorm}`,
      type: 'payment_failed', severity: 'warning',
      title: `❌ Pembayaran ${statusLabel} ${entityId}`,
      body: `${kind} ${who ? who + ' ' : ''}Rp ${Number(amount || 0).toLocaleString('id-ID')} via ${gateway || 'Gateway'} berstatus ${statusLabel}.`,
      speech: `Pembayaran ${statusLabel}. ${kind}.`,
      payload: { gatewayOrderId, status: statusNorm, amount },
      text: failText
    });
    if (phone) {
      notifyPaymentCustomerWa(phone,
        `❌ *PEMBAYARAN ${statusLabel.toUpperCase()}*\n\n${kind} ${entityId} sebesar Rp ${Number(amount || 0).toLocaleString('id-ID')} berstatus *${statusLabel}*.\nSilakan coba lagi atau hubungi admin Gobes Net.`,
        `gateway:${gatewayOrderId}:${statusNorm}`,
        (orderPrefix === 'AGTOP' || gatewayOrderId.startsWith('AGTOP'))
          ? 'payment_seller_failed' : 'payment_failed');
    }
  }

  res.json({ success: true });
});

// ─── PPOB & SALDO PELANGGAN ───────────────────────────────────────────────────

const agentSvc = require('../services/agentService');

function getCustomerBalance(customerId) {
  const row = db.prepare('SELECT balance FROM customers WHERE id = ?').get(customerId);
  return Number(row?.balance || 0);
}

function adjustCustomerBalance(customerId, delta, note = '') {
  if (!Number.isSafeInteger(delta)) throw new Error('Perubahan saldo wajib angka bulat.');
  return db.transaction(() => {
    const fresh = db.prepare('SELECT balance FROM customers WHERE id = ?').get(customerId);
    if (!fresh) throw new Error('Pemilik saldo tidak ditemukan; saldo tidak diubah.');
    const before = Number(fresh.balance);
    if (!Number.isSafeInteger(before) || before < 0) {
      throw new Error('Saldo pelanggan belum terbaca utuh; saldo tidak diubah.');
    }
    if (before + delta < 0) throw new Error('Saldo tidak cukup; penyesuaian ditolak, bukan clamp Rp0.');
    const after = before + delta;
    const upd = db.prepare('UPDATE customers SET balance = ? WHERE id = ? AND balance = ?')
      .run(after, customerId, before);
    if (upd.changes !== 1) throw new Error('Saldo pelanggan berubah bersamaan; muat ulang lalu coba lagi.');
    return { before, after };
  })();
}

// Digiflazz/PPOB dihapus dari semua permukaan (Imam 2026-12-21).
router.all(['/ppob', '/ppob/*'], (req, res) => res.status(404).send('Layanan PPOB sudah dihapus dan tidak digunakan lagi.'));

// ─── TOP-UP SALDO via Payment Gateway ────────────────────────────────────────

const TOPUP_MIN = 10000;
const TOPUP_MAX = 2000000;
const TOPUP_MAX_ACTIVE_PENDING = 3;
const topupIdemStore = moneyPolicy.createDbIdempotencyStore(db);
function expireStaleTopupPending(customerId) {
  try {
    db.prepare(`UPDATE customer_topup_requests
      SET status = 'expired', updated_at = (NOW_LOCAL())
      WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND (payment_expires_at IS NULL OR payment_expires_at = '')
        AND created_at < datetime((NOW_LOCAL()), '-24 hours')`)
      .run(customerId);
  } catch (_) {}
}

// Halaman request top-up saldo pelanggan
router.get('/topup', async (req, res) => {
  const settings = getSettingsWithCache();
  if (!req.session.phone) return res.redirect('/customer/login?next=/customer/topup');
  const customer = sessionProfile(req);
  if (!customer) return res.redirect('/customer/login');

  let paymentChannels = [];
  try {
    const gateway = resolveConfiguredGateway(settings);
    if (!gateway) {
      paymentChannels = [];
    } else if (gateway === 'qris_static') {
      paymentChannels = [
        { code: 'QRIS_STATIC', name: 'QRIS Dinamis (Kode Unik)', group: 'E-Wallet', active: true }
      ];
    } else if (gateway === 'tripay') {
      paymentChannels = await paymentSvc.getTripayChannels();
    } else if (gateway === 'midtrans') {
      paymentChannels = [
        { code: 'SNAP', name: 'Semua Metode (Snap)', group: 'E-Wallet', active: true },
        { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', active: true },
        { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
        { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
        { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
        { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
        { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
      ];
    } else if (gateway === 'xendit') {
      paymentChannels = [
        { code: 'XENDIT', name: 'Semua Metode', group: 'E-Wallet', active: true },
        { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', active: true },
        { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
        { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
        { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
        { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
        { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
      ];
    } else if (gateway === 'duitku') {
      paymentChannels = [
        { code: 'DUITKU', name: 'Semua Metode', group: 'E-Wallet', active: true },
        { code: 'QRIS', name: 'QRIS', group: 'E-Wallet', active: true },
        { code: 'BCAVA', name: 'BCA Virtual Account', group: 'Virtual Account', active: true },
        { code: 'BNIVA', name: 'BNI Virtual Account', group: 'Virtual Account', active: true },
        { code: 'BRIVA', name: 'BRI Virtual Account', group: 'Virtual Account', active: true },
        { code: 'PERMATAVA', name: 'Permata Virtual Account', group: 'Virtual Account', active: true },
        { code: 'MANDIRIVA', name: 'Mandiri Virtual Account', group: 'Virtual Account', active: true }
      ];
    }
  } catch(e) {
    logger.error('[TopUp] Error fetching payment channels:', e.message);
    paymentChannels = [];
  }

  expireStaleTopupPending(customer.id);
  const history = db.prepare(`SELECT * FROM customer_topup_requests WHERE customer_id = ? ORDER BY id DESC LIMIT 10`).all(customer.id);

  res.render('customer/topup', {
    settings,
    customer: { ...customer, balance: getCustomerBalance(customer.id) },
    paymentChannels,
    history,
    error: req.query.err ? String(req.query.err) : (!resolveConfiguredGateway(settings) ? 'Payment gateway belum dikonfigurasi. Silakan aktifkan dan isi API key di Admin → Settings.' : null),
    info: req.query.info ? String(req.query.info) : null,
  });
});

// Proses request top-up → redirect ke Payment Gateway atau QRIS Dinamis
router.post('/topup/create', express.urlencoded({ extended: true }), async (req, res) => {
  const settings = getSettingsWithCache();
  const redirectErr = (msg) => res.redirect('/customer/topup?err=' + encodeURIComponent(msg));
  if (!req.session.phone) return res.redirect('/customer/login');
  const customer = sessionProfile(req);
  if (!customer) return redirectErr('Sesi tidak valid');

  // Audit35 integrasi: topup web pelanggan ditolak selama
  // maintenance restore, sebelum klaim idempotency.
  try {
    require('../services/moneyAudit34Service')
      .assertNotMaintenance(db, 'pembuatan topup pelanggan');
  } catch (e) { return redirectErr(e.message); }
  const amount = moneyPolicy.parsePositiveIntMoney(req.body.amount);
  let method = String(req.body.method || 'QRIS').toUpperCase();
  if (!amount || amount < TOPUP_MIN) return redirectErr(`Minimal top-up Rp ${TOPUP_MIN.toLocaleString('id-ID')}`);
  if (amount > TOPUP_MAX) return redirectErr(`Maksimal top-up Rp ${TOPUP_MAX.toLocaleString('id-ID')} per transaksi. Nominal lebih besar hubungi admin.`);

  expireStaleTopupPending(customer.id);

  // Idempotency per dialog/form bila klien mengirim kunci; tanpa
  // kunci, klik dobel nominal sama dalam 2 menit memakai pending
  // yang sama, bukan membuat tagihan top-up baru.
  const idemKey = moneyPolicy.idempotencyKeyOf(req);
  const idemScope = idemKey ? 'web-customer-topup:' + customer.id + ':' + idemKey : '';
  if (idemScope) {
    const claim = topupIdemStore.claim(idemScope, amount + ':' + method);
    if (claim.state === 'done') {
      const doneId = Number(claim.result?.reqId || 0);
      const row = doneId ? db.prepare(
        'SELECT * FROM customer_topup_requests WHERE id = ? AND customer_id = ?'
      ).get(doneId, customer.id) : null;
      if (row && String(row.status || '').trim().toLowerCase() === 'pending' && row.payment_link) return res.redirect(row.payment_link);
      return res.redirect('/customer/topup?info=' + encodeURIComponent('Top-up ini sudah pernah dibuat, tidak dibuat lagi. Periksa riwayat top-up.'));
    }
    if (claim.state === 'pending') return redirectErr('Top-up ini sedang dibuat. Tunggu, jangan buat lagi.');
    if (claim.state === 'conflict') return redirectErr('Form top-up berubah. Muat ulang halaman lalu coba lagi.');
  } else {
    const recent = db.prepare(`SELECT * FROM customer_topup_requests
      WHERE customer_id = ? AND amount = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
        AND created_at >= datetime((NOW_LOCAL()), '-2 minutes')
      ORDER BY id DESC LIMIT 1`).get(customer.id, amount);
    if (recent) {
      if (recent.payment_link) return res.redirect(recent.payment_link);
      return res.redirect('/customer/topup?info=' + encodeURIComponent('Top-up nominal sama baru saja dibuat dan masih menunggu pembayaran. Selesaikan yang itu dulu.'));
    }
  }

  const activePending = Number(db.prepare(
    "SELECT COUNT(*) AS c FROM customer_topup_requests WHERE customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'"
  ).get(customer.id)?.c || 0);
  if (activePending >= TOPUP_MAX_ACTIVE_PENDING) {
    if (idemScope) topupIdemStore.release(idemScope);
    return redirectErr(`Masih ada ${activePending} top-up menunggu pembayaran. Selesaikan atau tunggu kedaluwarsa (24 jam) sebelum membuat lagi.`);
  }

  // Gateway dipilih server dari setting+nominal; tidak ada gateway
  // aktif untuk nominal ini = tolak jujur sebelum baris topup
  // dibuat, bukan jatuh ke gateway karangan (audit18).
  const gateway = resolveConfiguredGatewayForAmount(settings, amount);
  if (!gateway) {
    if (idemScope) topupIdemStore.release(idemScope);
    return redirectErr('Metode pembayaran online belum aktif untuk nominal ini. Hubungi admin Gobes Net.');
  }

  let topupReqId = null;
  let topupCompleted = false;
  try {
    if (idemScope) topupIdemStore.beginEffect(idemScope);
    const ins = db.prepare(`INSERT INTO customer_topup_requests (customer_id, amount, status) VALUES (?, ?, 'pending')`).run(customer.id, amount);
    const reqId = Number(ins.lastInsertRowid);
    topupReqId = reqId;
    // Idempotency TIDAK diselesaikan di sini (audit25): dulu
    // complete sebelum gateway membuat pending yatim tanpa link
    // yang tidak bisa di-expire/dilepas saat gateway gagal.
    // Complete hanya sesudah link pembayaran tersimpan; gagal
    // terbukti tanpa transaksi meng-expire pending + melepas
    // kunci agar retry kunci sama bisa membuat topup baru.

    const protocol = req.protocol;
    const appUrl = settings.app_url || `${protocol}://${req.get('host')}`;

    // Jika gateway aktif adalah QRIS Dinamis (kode unik); method
    // QRIS_STATIC dari klien tidak memaksa jalur ini.
    if (gateway === 'qris_static') {
      const topupRow = db.prepare('SELECT * FROM customer_topup_requests WHERE id=?').get(reqId);
      const { uniqueCode, amountUnique } = ensureTopupQrisUnique(topupRow, false);
      const payLink = `/customer/topup/pay/${reqId}`;
      const payloadObj = { total_amount: amountUnique, unique_code: uniqueCode, method: 'QRIS_STATIC' };
      db.prepare(`UPDATE customer_topup_requests SET payment_gateway='qris_static', payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, updated_at=(NOW_LOCAL()) WHERE id=?`)
        .run(`TOPUP-${reqId}`, payLink, `TOPUP-${reqId}`, JSON.stringify(payloadObj), reqId);
      topupCompleted = true;
      if (idemScope) topupIdemStore.complete(idemScope, { reqId, amount });
      return res.redirect(payLink);
    }

    let tripayChannels = null;
    let tripayCandidates = null;
    if (gateway === 'tripay') {
      try {
        tripayChannels = await paymentSvc.getTripayChannels();
        const allowedList = (tripayChannels || []).map(c => String(c?.code || '').toUpperCase()).filter(Boolean);
        tripayCandidates = tripayMethodCandidatesForAmount(tripayChannels, amount);
        if (!tripayCandidates || tripayCandidates.length === 0) tripayCandidates = allowedList;
        const allowed = new Set(tripayCandidates);
        if (!allowed.has(method)) method = tripayCandidates[0] || 'QRIS';
      } catch {
        method = 'QRIS';
      }
    } else if (gateway === 'midtrans') {
      if (!['SNAP', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(method)) method = 'SNAP';
    } else if (gateway === 'xendit') {
      if (!['XENDIT', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(method)) method = 'XENDIT';
    } else if (gateway === 'duitku') {
      if (!['DUITKU', 'QRIS', 'BCAVA', 'BNIVA', 'BRIVA', 'PERMATAVA', 'MANDIRIVA'].includes(method)) method = 'DUITKU';
    }

    const invoiceLike = { id: `TOPUP${reqId}`, amount, item_name: `Top-Up Saldo ${customer.name}`, sku: `TOPUP-${reqId}` };
    const buyer = { name: customer.name, phone: customer.phone || '', email: customer.email || '' };
    const returnPath = `/customer/topup?info=${encodeURIComponent('Menunggu konfirmasi pembayaran...')}`;

    let result;
    if (gateway === 'midtrans') result = await paymentSvc.createMidtransTransaction(invoiceLike, buyer, method === 'SNAP' ? 'snap' : method, appUrl, { returnPath, orderPrefix: 'TOPUP', itemName: invoiceLike.item_name });
    else if (gateway === 'xendit') result = await paymentSvc.createXenditTransaction(invoiceLike, buyer, method === 'XENDIT' ? 'xendit' : method, appUrl, { returnPath, orderPrefix: 'TOPUP', description: invoiceLike.item_name });
    else if (gateway === 'duitku') result = await paymentSvc.createDuitkuTransaction(invoiceLike, buyer, method === 'DUITKU' ? 'duitku' : method, appUrl, { returnPath, orderPrefix: 'TOPUP', itemName: invoiceLike.item_name });
    else {
      try {
        result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'TOPUP', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
      } catch (e) {
        const msg = String(e?.message || e || '');
        const canRetry =
          (msg.includes('Payment channel is not enabled') || msg.includes('Minimum payment amount')) &&
          Array.isArray(tripayChannels) &&
          tripayChannels.length > 0;
        if (!canRetry) throw e;

        const pool = (tripayCandidates && tripayCandidates.length > 0)
          ? tripayCandidates
          : tripayMethodCandidatesForAmount(tripayChannels, amount);
        const fallback = (pool || []).filter(code => code && code !== method)[0];
        if (!fallback) throw e;

        method = fallback;
        result = await paymentSvc.createTripayTransaction(invoiceLike, buyer, method, appUrl, { returnPath, orderPrefix: 'TOPUP', itemName: invoiceLike.item_name, sku: invoiceLike.sku, callbackPath: '/customer/payment/callback' });
      }
    }

    if (!result.success) {
      throw paymentSvc.gatewayNoTransactionError(
        result.message || 'Gagal membuat transaksi');
    }
    if (!result.link) {
      throw new Error('Gateway menerima permintaan tetapi link pembayaran tidak terbaca; status transaksi belum pasti.');
    }

    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (_) {}
    const topupExpires = resolvePaymentExpiresAt(gateway, result) || gatewayDefaultExpiresAtIso(gateway);
    try {
      db.prepare(`UPDATE customer_topup_requests SET payment_gateway=?, payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, payment_expires_at=?, updated_at=(NOW_LOCAL()) WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`)
        .run(gateway, result.order_id||'', result.link||'', result.reference||'', result.payload ? JSON.stringify(result.payload) : null, topupExpires, reqId);
    } catch (e) {
      if (!/no such column|has no column/i.test(String(e.message || e))) throw e;
      db.prepare(`UPDATE customer_topup_requests SET payment_gateway=?, payment_order_id=?, payment_link=?, payment_reference=?, payment_payload=?, updated_at=(NOW_LOCAL()) WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'`)
        .run(gateway, result.order_id||'', result.link||'', result.reference||'', result.payload ? JSON.stringify(result.payload) : null, reqId);
    }
    try { require('../services/moneyAudit32Service').recordPaymentLink(db, {
      entityType: 'customer_topup', entityId: reqId, orderId: result.order_id,
      gateway, method, link: result.link, expiresAt: topupExpires }); } catch (_) {}
    topupCompleted = true;
    if (idemScope) topupIdemStore.complete(idemScope, { reqId, amount });

    return res.redirect(result.link);
  } catch(e) {
    logger.error('[Topup] Error: ' + e.message);
    // Gagal terbukti tanpa transaksi (penolakan gateway/sebelum
    // request, QRIS statis lokal gagal, atau baris belum dibuat):
    // pending yatim di-expire dan kunci idempotency dilepas,
    // retry bisa. Gagal belum pasti (timeout/5xx/link hilang):
    // pending + kunci dipertahankan (callback mungkin datang),
    // retry kunci sama membaca topup yang sama.
    const provenNoTransaction = !topupCompleted &&
      (paymentSvc.isGatewayNoTransactionError(e) ||
       gateway === 'qris_static' || !topupReqId);
    let released = false;
    if (provenNoTransaction) {
      let expired = !topupReqId;
      if (topupReqId) {
        try {
          expired = db.prepare(`UPDATE customer_topup_requests
            SET status = 'expired', updated_at = (NOW_LOCAL())
            WHERE id = ? AND customer_id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
              AND (payment_link IS NULL OR payment_link = '')`)
            .run(topupReqId, customer.id).changes === 1;
        } catch (_) { expired = false; }
      }
      if (expired && idemScope) {
        released = topupIdemStore.releaseProvenNoEffect(idemScope,
          'topup pelanggan gagal terbukti tanpa transaksi gateway: ' + e.message);
      } else if (expired) {
        released = true;
      }
    }
    if (!released && topupReqId && idemScope) {
      topupIdemStore.complete(idemScope,
        { reqId: topupReqId, amount, uncertain: true });
    }
    return redirectErr('Gagal membuat pembayaran: ' + e.message +
      (released ? ' Silakan coba lagi.'
        : topupReqId
          ? ' Status belum pasti; periksa riwayat top-up dan jangan buat top-up baru dulu.'
          : ''));
  }
});

// Halaman Pembayaran QRIS Top-Up Pelanggan
router.get('/topup/pay/:id', async (req, res) => {
  try {
    if (!req.session.phone) return res.redirect('/customer/login?next=' + encodeURIComponent(req.originalUrl));
    const customer = sessionProfile(req);
    if (!customer) return res.redirect('/customer/login');

    const topupId = require('../utils/moneyStatus').strictPositiveId44(req.params.id); // Audit45 integrasi ID ketat
    const topup = db.prepare('SELECT * FROM customer_topup_requests WHERE id = ? AND customer_id = ?').get(topupId, customer.id);
    if (!topup) return res.redirect('/customer/topup?err=' + encodeURIComponent('Data top-up tidak ditemukan.'));

    if (require('../utils/moneyStatus').isPaidTopupStatus(topup.status)) { // Audit45 integrasi lunas/success
      return res.redirect('/customer/topup?info=' + encodeURIComponent('Top-up ini sudah berhasil dibayar.'));
    }
    if (String(topup.status || '').trim().toLowerCase() !== 'pending' ||
        (topup.payment_expires_at && customerSvc.parseWibDateTimeMs(topup.payment_expires_at) <= Date.now())) {
      return res.redirect('/customer/topup?err=' + encodeURIComponent('Top-up ini sudah kedaluwarsa/dibatalkan. Buat top-up baru.'));
    }
    if (!['qris_static', ''].includes(String(topup.payment_gateway || '').toLowerCase())) {
      return res.redirect('/customer/topup?err=' + encodeURIComponent('Top-up ini memakai pembayaran online, bukan QRIS statis.'));
    }

    const settings = getSettingsWithCache();
    const { uniqueCode, amountUnique } = ensureTopupQrisUnique(topup, false);
    const qrisQrUrl = await getStaticQrisQrUrlForAmount(settings, amountUnique);
    if (!qrisQrUrl) throw new Error('QRIS statis belum diatur oleh admin');
    const adminWaDigits = getFirstAdminWaDigits(settings);

    let proofUrl = '';
    try {
      const pObj = topup.payment_payload ? JSON.parse(topup.payment_payload) : {};
      if (pObj && pObj.proof_url) proofUrl = pObj.proof_url;
    } catch {}

    return res.render('qris_static', {
      settings,
      backUrl: '/customer/topup',
      error: null,
      info: req.query.info ? String(req.query.info) : null,
      kind: 'topup',
      invoiceId: Number(topup.id),
      periodText: 'Top-Up Saldo Pelanggan',
      customerName: customer.name || '',
      amountUnique,
      uniqueCode,
      qrisQrUrl,
      helpText: 'Pastikan nominal transfer/scan QRIS tepat hingga 3 digit terakhir agar saldo otomatis masuk.',
      adminWaDigits,
      publicToken: '',
      proofUrl,
      proofActionUrl: '/customer/topup/proof/' + encodeURIComponent(String(topup.id))
    });
  } catch (e) {
    logger.error(`[TopupPay] Error: ${e.message}`);
    return res.redirect('/customer/topup?err=' + encodeURIComponent('Gagal membuka halaman pembayaran: ' + e.message));
  }
});

// Cek status Top-Up untuk auto-polling. Gerbang baca saja:
// wajib sesi pemilik top-up itu (pemanggil UI halaman QRIS
// top-up memang sudah login pemilik + fetch same-origin,
// jadi polling tetap jalan); tanpa sesi 401, top-up milik
// pelanggan lain 404 sama seperti tidak ditemukan. Logika
// pembayaran/QRIS/topup create/callback/proof tidak diubah.
router.get('/topup/status/:id', async (req, res) => {
  try {
    const profile = sessionProfile(req);
    if (!profile) return res.status(401).json({ error: 'Unauthorized', status: 'error' });
    const id = require('../utils/moneyStatus').strictPositiveId44(req.params.id); // Audit45 integrasi ID ketat
    if (id === null) return res.status(404).json({ error: 'Top-up tidak ditemukan', status: 'error' });
    const topup = db.prepare('SELECT id, customer_id, amount, status, paid_at FROM customer_topup_requests WHERE id = ? AND customer_id = ?').get(id, profile.id);
    if (!topup) return res.status(404).json({ error: 'Top-up tidak ditemukan', status: 'error' });

    return res.json({
      success: true,
      // Audit46 #4: lunas/success keluar kanonis paid.
      status: require('../utils/moneyStatus').canonicalPaidStatus46(topup.status || 'pending'),
      paid_at: topup.paid_at || null
    });
  } catch (e) {
    return res.status(500).json({ error: 'Internal error', status: 'error' });
  }
});

// Upload Bukti Pembayaran Top-Up
router.post('/topup/proof/:id', requireTopupOwner, proofUploadGate('topup'), verifiedImageUpload(uploadProof.single('proof'), '/customer/dashboard'), async (req, res) => {
  try {
    if (!req.session.phone) { cleanupUploadedFiles(req); return res.redirect('/customer/login'); }
    const customer = sessionProfile(req);
    if (!customer) { cleanupUploadedFiles(req); return res.redirect('/customer/login'); }

    const topupId = require('../utils/moneyStatus').strictPositiveId44(req.params.id); // Audit45 integrasi ID ketat
    const topup = db.prepare('SELECT * FROM customer_topup_requests WHERE id = ? AND customer_id = ?').get(topupId, customer.id);
    if (!topup) { cleanupUploadedFiles(req); return res.redirect('/customer/topup?err=' + encodeURIComponent('Top-up tidak ditemukan')); }

    if (require('../utils/moneyStatus').isPaidTopupStatus(topup.status)) { // Audit45 integrasi lunas/success
      cleanupUploadedFiles(req);
      return res.redirect('/customer/topup?info=' + encodeURIComponent('Top-up ini sudah lunas.'));
    }
    if (String(topup.status || '').trim().toLowerCase() !== 'pending') {
      cleanupUploadedFiles(req);
      return res.redirect('/customer/topup?err=' + encodeURIComponent('Top-up ini sudah kedaluwarsa/dibatalkan dan tidak bisa dikonfirmasi.'));
    }

    if (!req.file) {
      return res.redirect('/customer/topup/pay/' + topupId + '?err=' + encodeURIComponent('File bukti transfer wajib diunggah.'));
    }

    const proofHash = proofContentHash(req);
    if (isDuplicateProof('topup', topupId, proofHash)) {
      cleanupUploadedFiles(req);
      return res.redirect('/customer/topup/pay/' + topupId + '?info=' + encodeURIComponent('Bukti yang sama sudah diterima sebelumnya dan sedang menunggu verifikasi admin/sistem.'));
    }
    const proofUrl = `/uploads/payment_proofs/${req.file.filename}`;
    let pObj = {};
    try { pObj = topup.payment_payload ? JSON.parse(topup.payment_payload) : {}; } catch {}
    pObj.proof_url = proofUrl;
    pObj.proof_uploaded_at = new Date().toISOString();

    try { require('../services/moneyAudit32Service').ensureMoneyAudit32Schema(db); } catch (_) {}
    db.prepare("UPDATE customer_topup_requests SET payment_payload = ?, proof_url = ?, proof_status = 'pending', proof_hash = ?, updated_at = (NOW_LOCAL()) WHERE id = ? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'")
      .run(JSON.stringify(pObj), proofUrl, proofHash || null, topupId);
    markProofSeen('topup', topupId, proofHash);
    markProofAccepted(req);

    // Bukti bayar top-up QRIS ke admin: WA admin + Telegram + aplikasi.
    // Logika pembayaran/QR tidak diubah, hanya notifikasi sesudah simpan.
    try {
      const amountUnique = Number(pObj.total_amount || topup.amount || 0);
      const baseUrl = getBaseUrl(req, getSettingsWithCache());
      const fullProofUrl = `${baseUrl}${proofUrl}`;
      require('../services/paymentNotifyService').notifyPaymentAdmin({
        dedupeKey: `payment-proof:topup:${topupId}:${proofHash || proofUrl}`,
        type: 'payment_proof_admin', severity: 'info', immediate: true,
        title: `🧾 Bukti bayar top-up QRIS #${topupId}`,
        body: `${customer.name || 'Pelanggan'} mengunggah bukti top-up Rp ${amountUnique.toLocaleString('id-ID')}.`,
        speech: `Bukti pembayaran top-up QRIS baru dari ${customer.name || 'pelanggan'}. Mohon diverifikasi admin.`,
        payload: { topupId, customerId: customer.id, proofUrl },
        text: `🧾 *KONFIRMASI TOP-UP SALDO (QRIS STATIS)*\n\n` +
          `👤 *Nama:* ${customer.name || 'Pelanggan'}\n` +
          `🧾 *Top-Up:* #${topupId}\n` +
          `💰 *Nominal:* Rp ${amountUnique.toLocaleString('id-ID')}${pObj.unique_code ? ` (kode ${String(pObj.unique_code).padStart(3, '0')})` : ''}\n` +
          `📎 *Bukti:* ${fullProofUrl}\n`
      });
    } catch (e) { logger.error('[TopupProof] notifikasi admin error: ' + (e?.message || e)); }

    return res.redirect('/customer/topup/pay/' + topupId + '?info=' + encodeURIComponent('Bukti transfer berhasil diunggah. Menunggu verifikasi admin/sistem.'));
  } catch (e) {
    cleanupUploadedFiles(req);
    return res.redirect('/customer/topup?err=' + encodeURIComponent('Gagal upload bukti: ' + e.message));
  }
});

// Route lama POST /customer/agent-topup/create dihapus (audit17):
// tidak ada pemakai di views/public/APK (topup seller web memakai
// /agent/topup/create, APK memakai /api/customer/agent/topup/create),
// dan route lama tanpa batas pending/maksimum/integer ketat.

// Poll ONU sekarang: minta refresh data perangkat pelanggan sesi ini.
router.post('/poll-onu', async (req, res) => {
  const profile = sessionProfile(req);
  if (!profile) {
    return res.status(401).json({ ok: false, message: 'Silakan login terlebih dahulu' });
  }
  const pollWaitSec = claimPortalCooldown('poll-onu', profile.id);
  if (pollWaitSec > 0) {
    return res.status(429).json({ ok: false, message: portalCooldownMessage('poll-onu', pollWaitSec), retryAfterSec: pollWaitSec });
  }
  const tokenCandidates = Array.from(new Set([
    req.session.pppoe_username,
    ...buildCustomerDeviceTokens(profile.phone, profile)
  ].map(v => String(v || '').trim()).filter(Boolean)));
  const results = await Promise.all(tokenCandidates.map((token) =>
    Promise.race([
      Promise.resolve().then(() => customerDevice.requestRefresh(token, {
        type: 'customer',
        id: profile.id,
        customerId: profile.id,
        name: profile.name,
        ip: req.ip,
        userAgent: req.headers['user-agent']
      })).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), 5000))
    ])
  ));
  const ok = results.find((r) => r && r.ok);
  if (ok) return res.json({ ok: true, message: 'Permintaan poll ONU terkirim.' });
  const ownershipResult = results.find((r) => r && r.ownershipRejected);
  return res.json({ ok: false, message: ownershipResult
    ? ownershipResult.message
    : 'Perangkat tidak ditemukan atau sedang offline.' });
});

// ─── RECONNECT / REFRESH INTERNET INSTAN ───────────────────────────────────
router.post(['/reconnect', '/customer/reconnect'], async (req, res) => {
  try {
    const customer = sessionProfile(req);
    if (!customer) {
      if (req.xhr || req.headers.accept?.includes('json')) {
        return res.status(401).json({ success: false, message: 'Silakan login terlebih dahulu' });
      }
      return res.redirect('/customer/login');
    }


    // Username HANYA yang tercatat di baris pelanggan sesi ini:
    // PPPoE dan/atau hotspot. TIDAK PERNAH fallback ke nama
    // pelanggan — nama bisa sama dengan username orang lain dan
    // kick-nya memutus sesi pelanggan lain.
    const pppoeUsername = String(customer.pppoe_username || '').trim();
    const hotspotUsername = String(customer.hotspot_username || '').trim();
    if (!pppoeUsername && !hotspotUsername) {
      const message = 'Username PPPoE/hotspot belum tercatat di akun Anda, jadi sesi internet belum bisa disambung ulang dari sini. Hubungi admin agar username koneksi Anda dicatat.';
      if (req.xhr || req.headers.accept?.includes('json')) {
        return res.json({ success: false, reconnected: false, message });
      }
      req.session._msg = { type: 'warning', text: message };
      return res.redirect('/customer/dashboard');
    }
    const reconnectWaitSec = claimPortalCooldown('reconnect', customer.id);
    if (reconnectWaitSec > 0) {
      const message = portalCooldownMessage('reconnect', reconnectWaitSec);
      if (req.xhr || req.headers.accept?.includes('json')) {
        return res.status(429).json({ success: false, reconnected: false, message, retryAfterSec: reconnectWaitSec });
      }
      req.session._msg = { type: 'warning', text: message };
      return res.redirect('/customer/dashboard');
    }
    const radiusSvc = require('../services/radiusServerService');
    const mikrotikSvc = require('../services/mikrotikService');

    // Hasil kick dilaporkan jujur: sukses hanya bila RADIUS atau
    // MikroTik benar-benar memutus sesi aktif. Tidak ada sesi /
    // router tidak terjangkau bukan "berhasil direfresh".
    // PPPoE tercatat di-kick lewat RADIUS+PPPoE, hotspot tercatat
    // lewat RADIUS+hotspot; username sama tidak di-kick dobel.
    const attempts = [];
    const safe = async (label, fn) => {
      try { attempts.push({ label, ok: Boolean(await fn()) }); }
      catch (e) { attempts.push({ label, ok: false, error: e.message }); }
    };
    if (pppoeUsername) {
      await safe('radius', () => radiusSvc.disconnectSession(pppoeUsername));
      await safe('pppoe', () => mikrotikSvc.kickPppoeUser(pppoeUsername, customer.router_id));
    }
    if (hotspotUsername) {
      if (hotspotUsername !== pppoeUsername) {
        await safe('radius', () => radiusSvc.disconnectSession(hotspotUsername));
      }
      await safe('hotspot', () => mikrotikSvc.kickHotspotUser(hotspotUsername, customer.router_id));
    }
    const reconnected = attempts.some((a) => a.ok);
    const message = reconnected
      ? 'Sesi internet Anda berhasil diputus dari router agar terhubung ulang. Silakan tunggu beberapa detik sampai koneksi kembali.'
      : 'Tidak ada sesi aktif yang berhasil diputus saat ini (mungkin sudah terputus, modem offline, atau router belum terjangkau). Periksa modem lalu coba lagi.';
    if (req.xhr || req.headers.accept?.includes('json')) {
      return res.json({ success: reconnected, reconnected, message });
    }
    req.session._msg = { type: reconnected ? 'success' : 'warning', text: message };
    return res.redirect('/customer/dashboard');
  } catch (e) {
    logger.error('[Customer Reconnect] Error: ' + e.message);
    if (req.xhr || req.headers.accept?.includes('json')) {
      return res.status(500).json({ success: false, message: 'Gagal refresh koneksi: ' + e.message });
    }
    req.session._msg = { type: 'error', text: 'Gagal refresh koneksi: ' + e.message };
    return res.redirect('/customer/dashboard');
  }
});

router.ensureInvoiceQrisUnique = ensureInvoiceQrisUnique;
router.getStaticQrisQrUrlForAmount = getStaticQrisQrUrlForAmount;
router.__loginOtpEnabledForTest = loginOtpEnabled;
router.__setLoginOtpSenderForTest = __setLoginOtpSenderForTest;
router.__resetLoginOtpGuardForTest = __resetLoginOtpGuardForTest;
router.__loginOtpGuardForTest = loginOtpGuard;
// Audit portal 26 Des 2026: helper murni untuk fixture lokal.
router.__safeCustomerNextPathForTest = safeCustomerNextPath;
router.__postLoginRedirectTargetForTest = postLoginRedirectTarget;
router.__claimPortalCooldownForTest = claimPortalCooldown;
router.__claimPortalRateForTest = claimPortalRate;
router.__resetPortalAuditGuardsForTest = () => {
  portalActionCooldowns.clear();
  portalRateHits.clear();
};

module.exports = router;
