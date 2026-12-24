/**
 * Route Admin Dashboard — termasuk Billing System
 */
const express = require('express');
const router = express.Router();
const { getSetting, getSettings, getSettingsWithCache, saveSettings, normalizeBroadcastDelaySeconds, getBroadcastDelaySeconds, saveBroadcastDelaySeconds, getNowLocal, getCurrentDateInTimezone, getCurrentTimeInfo, getNowLocalISO, formatDateLocal, formatDateWib, formatTimeLocal, parseDateInTimezone } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');
const customerDevice = require('../services/customerDeviceService');
const customerSvc = require('../services/customerService');
const ticketChatSvc = require('../services/ticketChatService');
const billingSvc = require('../services/billingService');
const receivablePeriod = require('../utils/receivablePeriod');
const voucherReportFinance = require('../utils/voucherReportFinance');
const ewalletLog = require('../utils/ewalletLog');
const { clearRoleKeys, logoutRoles } = require('../utils/roleSession');
const anomalyHealthSvc = require('../services/anomalyHealthService');
const pdfSvc = require('../services/pdfInvoiceService');
const mikrotikService = require('../services/mikrotikService');
const adminSvc = require('../services/adminService');
const agentSvc = require('../services/agentService');
const oltSvc = require('../services/oltService');
const odpSvc = require('../services/odpService');
const topologySvc = require('../services/topologyService');
const uniqueCodeService = require('../services/uniqueCodeService');
const fs = require('fs');
const path = require('path');
const os = require('os');
const XLSX = require('xlsx');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const qrisUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

// Promo slides upload storage
const promoSlidesStorage = multer.diskStorage({
  destination: function(req, file, cb) {
    const uploadDir = path.resolve(__dirname, '..', 'public', 'uploads', 'promo_slides');
    // Ensure directory exists
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: function(req, file, cb) {
    // Generate unique filename
    const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
    const ext = extMap[file.mimetype] || '.jpg';
    const name = 'slide-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9) + ext;
    cb(null, name);
  }
});

const promoUpload = multer({
  storage: promoSlidesStorage,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB max
  fileFilter: function(req, file, cb) {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar (JPEG, PNG, GIF, WebP) yang diperbolehkan'), false);
    }
  }
});
const odpPhotoStorage = multer.diskStorage({
  destination: function(req, file, cb) {
    const dir = path.resolve(__dirname, '..', 'public', 'uploads', 'odp');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: function(req, file, cb) {
    const extMap = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
    cb(null, 'odp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 11) + (extMap[file.mimetype] || '.jpg'));
  }
});
const odpUpload = multer({ storage: odpPhotoStorage, limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: function(req, file, cb) {
    cb(['image/jpeg','image/png','image/webp'].includes(file.mimetype) ? null : new Error('Foto ODP harus JPEG, PNG, atau WebP.'), ['image/jpeg','image/png','image/webp'].includes(file.mimetype));
  } });
const backupSvc = require('../services/backupService');
const monitoringSvc = require('../services/monitoringService');
const inventorySvc = require('../services/inventoryService');
const techStockReports = require('../services/techStockReportService');
const techStockHoldings = require('../services/techStockHoldingService');
const techStockTransfers = require('../services/techStockTransferService');
const techLocations = require('../services/techLocationService');
const techRouteHistory = require('../services/techRouteHistoryService');
const ticketChatArchives = require('../services/ticketChatArchiveService');
const auditSvc = require('../services/auditTrailService');
// Log Aktivitas untuk kejadian penting admin (login, update). Pemanggil
// hanya menyerahkan field aman (status/versi/pesan); password, token, dan
// secret lain tidak pernah dicatat. Kegagalan mencatat tidak menggagalkan aksi.
function logAdminActivity(req, action, entityType, actorName, details) {
  try {
    auditSvc.logAuditTrail({
      action,
      entity_type: entityType,
      entity_id: null,
      actor_type: 'admin',
      actor_id: String(actorName || 'admin').slice(0, 80),
      actor_name: String(actorName || 'Admin').slice(0, 80),
      details: details || null,
      ip_address: req.ip || req.connection?.remoteAddress || null,
      user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null
    });
  } catch (_) {}
}
/**
 * Router default nyata untuk satu peran ('pppoe' | 'voucher').
 * Tanpa ini halaman Monitoring/Voucher jatuh ke "-- Default --" yang
 * diteruskan sebagai routerId kosong ke MikroTik pertama/settings lama:
 * profile hotspot kosong dan sesi hotspot error berulang karena yang
 * ditanya router PPPoE, bukan router Voucher.
 */
function defaultRoleRouterId(role) {
  try {
    const nocService = require('../services/nocService');
    const id = nocService.getRoleRouterId(role);
    // 'settings_json' adalah router PPPoE nyata dari settings.json dan
    // WAJIB diteruskan apa adanya: mengubahnya jadi null membuat
    // getConnection(null) memilih router aktif pertama di DB, yang bisa
    // MikroTik Voucher, sehingga data PPPoE tercampur sumbernya.
    return (id === null || id === undefined) ? null : id;
  } catch (_) {
    return null;
  }
}
/** routerId query kosong -> router peran terkait; eksplisit dihormati. */
function roleRouterIdOrDefault(rawRouterId, role) {
  const raw = String(rawRouterId ?? '').trim();
  if (raw && raw !== 'null' && raw !== 'undefined' && raw !== 'all') return rawRouterId;
  return defaultRoleRouterId(role);
}
/**
 * Tujuan voucher (Imam): bisa MikroTik Voucher mana pun, default
 * aman Voucher utama, MikroTik PPPoE/belum teridentifikasi hanya
 * dengan konfirmasi jelas sesudah peringatan.
 */
function voucherDestinationRouterId(req, rawRouterId) {
  const confirm = String(
    (req && req.query && req.query.confirmPppoeRouter)
    ?? (req && req.body && req.body.confirmPppoeRouter) ?? ''
  ).trim();
  return mikrotikService.lockedVoucherRouterId(rawRouterId, {
    confirmPppoeRouter: confirm === '1' || confirm.toLowerCase() === 'true'
  });
}
function annotateVoucherRouters(routers) {
  const info = mikrotikService.voucherRouterInfo();
  const roleOf = (id) => {
    if (info.voucherRouters.some(r => String(r.id) === String(id))) return 'voucher';
    if (info.pppoeRouters.some(r => String(r.id) === String(id))) return 'pppoe';
    return 'unknown';
  };
  return {
    info,
    routers: (routers || []).map(r => ({ ...r, voucher_role: roleOf(r.id) }))
  };
}
/**
 * Pilihan router eksplisit PER HALAMAN (bukan sesi global halaman lain):
 * ?router_id=all  -> semua router (selectedRouterId null, explicitAll)
 * ?router_id=<id> -> router itu bila ada di daftar
 * tanpa parameter -> router peran halaman ini (PPPoE/Voucher nyata)
 * Dulu 'all' dibaca Number('all')=NaN lalu jatuh ke default peran,
 * sehingga pilihan "Semua Router" tidak pernah benar-benar semua.
 */
function pageRouterSelection(req, routers, role) {
  const list = Array.isArray(routers) ? routers : [];
  const raw = req && req.query ? req.query.router_id : undefined;
  if (raw !== undefined && String(raw).trim() !== '') {
    if (String(raw).trim() === 'all' || String(raw).trim() === '0') {
      return { selectedRouterId: null, explicitAll: true };
    }
    const explicit = Number(raw);
    if (explicit > 0 && list.some(r => String(r.id) === String(explicit))) {
      return { selectedRouterId: explicit, explicitAll: false };
    }
    // Router PPPoE dari settings.json adalah pilihan eksplisit yang sah
    // walau tidak ada barisnya di tabel routers.
    if (String(raw).trim() === 'settings_json' && role === 'pppoe') {
      return { selectedRouterId: 'settings_json', explicitAll: false };
    }
  }
  const def = defaultRoleRouterId(role);
  // Default peran settings_json tetap dipilih (halaman Monitoring
  // menyisipkan entri itu ke dropdown); jangan jatuh ke router DB
  // pertama yang bisa jadi MikroTik Voucher.
  const selectedRouterId = (def && (list.some(r => String(r.id) === String(def)) ||
      (def === 'settings_json' && role === 'pppoe')))
    ? def : null;
  return { selectedRouterId, explicitAll: false };
}
/**
 * Pilihan router halaman daftar (Pelanggan/Paket/Order/Stiker):
 * HANYA query eksplisit halaman itu, default Semua Router (null).
 * Pilihan halaman lain/sesi lama tidak boleh terbawa menyaring daftar.
 */
function explicitPageRouterId(req, routers) {
  const raw = req && req.query ? req.query.router_id : undefined;
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text || text === 'all' || text === '0') return null;
  const id = Number(text);
  if (!(id > 0) || !Number.isInteger(id)) return null;
  if (Array.isArray(routers) && routers.length &&
      !routers.some(r => String(r.id) === String(id))) return null;
  return id;
}
/** Nama router PPPoE & Voucher nyata untuk label sumber yang jujur. */
function roleRouterLabels() {
  try {
    const nocService = require('../services/nocService');
    const list = nocService.getNocRouters() || [];
    const pick = (role) => {
      const r = list.find(x => x.role === role || x.role === 'dual');
      return r ? { id: r.id, name: r.name || null } : null;
    };
    return { pppoeRouter: pick('pppoe'), voucherRouter: pick('voucher') };
  } catch (_) {
    return { pppoeRouter: null, voucherRouter: null };
  }
}
/**
 * Peran satu router DB untuk label sumber di Manajemen Router:
 * 'pppoe' (PPPoE Rumahan) | 'voucher' (Hotspot Voucher) | 'dual' | null.
 * Diambil dari resolusi peran yang sama dengan NOC/Monitoring supaya
 * label tidak pernah berbeda antarhalaman.
 */
function routerRoleOf(routerId) {
  const { pppoeRouter, voucherRouter } = roleRouterLabels();
  const isPppoe = Boolean(pppoeRouter && String(pppoeRouter.id) === String(routerId));
  const isVoucher = Boolean(voucherRouter && String(voucherRouter.id) === String(routerId));
  if (isPppoe && isVoucher) return 'dual';
  if (isPppoe) return 'pppoe';
  if (isVoucher) return 'voucher';
  return null;
}
function routerRoleLabel(role, name) {
  const suffix = name ? ` — ${name}` : '';
  if (role === 'pppoe') return `PPPoE${suffix}`;
  if (role === 'voucher') return `Hotspot Voucher${suffix}`;
  if (role === 'dual') return `PPPoE + Hotspot Voucher${suffix}`;
  return `Router${suffix}`;
}
const whatsappService = require('../services/whatsappService');
const { renderMikhmonPrint } = require('../utils/mikhmonPrintTemplate');
const { resolveHotspotHost, qrPayload, loginUrl, normalizeHost, hostFromSettings, sanitizeVoucherPrefix } = require('../utils/hotspotLoginQr');
const { parseMikhmonOnLogin, resolveVoucherProfileMetadata, formatVoucherValidity, voucherValidityLabelForProfile, parseVoucherValiditySeconds, voucherNameDurationMismatch, voucherMismatchLabel } = require('../utils/mikhmonParser');
const { paginateHotspotUsers } = require('../utils/hotspotUserList');
const { syncVoucherPackagesFromProfiles } = require('../utils/voucherPackageSync');
const { classifyBatchSync } = require('../utils/voucherBatchSync');
const { deleteVoucherBatchUsers } = require('../utils/voucherBatchDelete');
const { voucherStatusLabel, voucherBatchStatusLabel, reconcilePackageStock, pickPrintPhone, buildMikhmonVoucherComment, parseVoucherCommentSource } = require('../utils/voucherSourceSummary');
const diagnosticsSvc = require('../services/diagnosticsService');
const attendanceSvc = require('../services/attendanceService');
const payrollSvc = require('../services/payrollService');
const sidebarMenuSvc = require('../services/sidebarMenuService');
const areaSvc = require('../services/areaService');
const axios = require('axios');
const crypto = require('crypto');
const _jimpMod = require('jimp');
const Jimp = _jimpMod.Jimp || _jimpMod;
const jsQR = require('jsqr');
const qrisUtil = require('../utils/qrisUtil');
const { MultiFormatReader, BarcodeFormat, DecodeHintType, BinaryBitmap, HybridBinarizer, RGBLuminanceSource } = require('@zxing/library');
const QRCode = require('qrcode');
const acsPortal = require('./acsPortal');
const { uploadAttendance, removeAttendanceFile, uploadExists, annotateAttendancePhotos } = require('../middleware/attendanceUpload');
const telegramAi = require('../services/telegramAiService');
const gobesnetUpdate = require('../services/gobesnetUpdateService');
const voiceTts = require('../services/voiceTtsService');
const securityWatchdog = require('../services/securityWatchdogService');

async function extractQrTextFromImageBuffer(buffer) {
  const buf = buffer && Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!buf.length) return '';
  return await qrisUtil.decodeQrisPayloadFromBuffer(buf);
}

const pppoeTrafficSamples = new Map();
function prunePppoeTrafficSamples(now) {
  for (const [k, v] of pppoeTrafficSamples.entries()) {
    if (!v || !v.t || (now - v.t) > 15000) pppoeTrafficSamples.delete(k);
  }
}

function numField(obj, keys) {
  if (!obj) return 0;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
      const n = Number(obj[k]);
      if (Number.isFinite(n)) return n;
    }
    if (obj[String(k).toLowerCase()] !== undefined && obj[String(k).toLowerCase()] !== null && obj[String(k).toLowerCase()] !== '') {
      const n = Number(obj[String(k).toLowerCase()]);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function strField(obj, keys) {
  if (!obj) return '';
  for (const k of keys) {
    const v = obj[k] !== undefined ? obj[k] : obj[String(k).toLowerCase()];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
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

// ─── AUTH ──────────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  const adminKey = getSetting('admin_api_key', '');
  const providedKey = req.headers['x-admin-key'];
  if (adminKey && providedKey === adminKey) return next();
  return res.status(401).json({ error: 'Unauthorized - Admin/Staff access required' });
}

// Kasir hanya pembayaran aman + pelanggan/paket lihat + menu CS yang
// memang untuk kasir. Sisanya Admin saja, ditegakkan terpusat agar
// route baru tidak bocor. Path di sini relatif terhadap /admin.
const CASHIER_ADMIN_ONLY = [
  /^(GET|POST) \/map$/,
  /^GET \/api\/customers\/live-sessions$/,
  /^GET \/api\/customers\/\d+\/pppoe-traffic$/,
  /^POST \/api\/customers\/\d+\/cable-path$/,
  /^(GET|POST) \/odps(\/|$)/,
  /^(GET|POST) \/routers(\/|$)/,
  /^(GET|POST) \/api\/routers(\/|$)/,
  /^(GET|POST) \/mikrotik(\/|$)/,
  /^(GET|POST) \/api\/mikrotik\/(secrets|hotspot-users|hotspot-profiles|pppoe-profiles|backup|monitoring-display-data|hotspot-summary|active-pppoe|active-hotspot|ip-pools|users|profiles)(\/|$)/,
  /^POST \/api\/mikrotik\/hotspot-user-profiles(\/|$)/,
  /^(GET|POST) \/(devices|bulk|onu-stickers)(\/|$)/,
  /^GET \/customers\/\d+\/sticker-onu$/,
  /^(GET|POST) \/api\/(devices|device|bulk|genieacs|security|health|metrics)(\/|$)/,
  /^GET \/api\/mikrotik\/traffic-stream$/,
  /^POST \/api\/telegram\/sync$/,
  /^(GET|POST) \/backup(\/|$)/,
  /^(GET|POST) \/attendance(\/|$)/,
  /^(GET|POST) \/api\/attendance(\/|$)/,
  /^POST \/customers$/,
  /^POST \/customers\/(delete-bulk|import)$/,
  /^POST \/customers\/\d+\/(update|delete|disconnect|isolate|unisolate)$/,
  /^GET \/customers\/export$/,
  /^POST \/customers\/\d+\/billing\/(generate|reset-promo-cycles|install-prorata)$/,
  /^POST \/packages(\/|$)/,
  /^POST \/api\/vouchers\/packages(\/|$)/,
  /^POST \/billing\/(generate|delete-bulk)$/,
  /^POST \/billing\/\d+\/(unpay|qris-assign|qris-clear|whatsapp|delete|send-pdf-wa)$/,
  /^POST \/areas(\/|$)/,
  /^POST \/tickets\/\d+\/delete$/,
  /^(GET|POST) \/promo-slides(\/|$)/,
  /^GET \/api\/promo-slides(\/|$)/,
  /^POST \/api\/vouchers\/batches\/\d+\/(sync|delete)$/,
  /^GET \/api\/webhook\/payment-notif\/logs$/
];
function cashierAdminOnlyGuard(req, res, next) {
  if (!req.session?.isCashier || req.session?.isAdmin) return next();
  const key = `${req.method} ${req.path}`;
  if (!CASHIER_ADMIN_ONLY.some(rx => rx.test(key))) return next();
  if (String(req.path || '').includes('/api/')) {
    return res.status(403).json({ ok: false, success: false, error: 'Hanya Admin yang dapat mengakses fitur ini.' });
  }
  if (String(req.path || '').includes('/api/')) {
    return res.status(403).json({ ok: false, success: false, error: 'Hanya Admin yang dapat mengakses fitur ini.' });
  }
  req.session._msg = { type: 'error', text: 'Hanya Admin yang dapat mengakses halaman ini.' };
  return res.redirect('/admin');
}

function requireAdminSession(req, res, next) {
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  // Endpoint fetch Update GobesNet: jawab JSON 401 rinci, jangan redirect
  // ke halaman login HTML. Sesudah restart PM2 sesi di memori hilang,
  // redirect HTML membuat halaman gagal parse JSON dan menampilkan
  // error generik yang membingungkan.
  if (String(req.path || '').includes('/update/gobesnet/')) {
    res.set('Cache-Control', 'no-store');
    return res.status(401).json({
      ok: false, code: 'SESSION_EXPIRED',
      error: 'Sesi admin habis (server mungkin baru restart sesudah update). ' +
        'Ini bukan tanda update gagal: login lagi, lalu buka halaman Update ' +
        'untuk melihat status akhir (Berhasil + versi) sebelum update lagi.'
    });
  }
  return res.redirect('/admin/login');
}

function resolvePaidByName(req, fallback) {
  const fb = String(fallback || '').trim();
  if (req.session?.isCashier) {
    const nm = String(req.session.cashierName || '').trim();
    const un = String(req.session.cashierUsername || '').trim();
    if (nm && un) return `Kasir ${nm} (@${un})`;
    if (nm) return `Kasir ${nm}`;
    return 'Kasir';
  }
  if (req.session?.isAdmin) return fb || 'Admin';
  return fb || 'Admin';
}

function routerContextMiddleware(req, res, next) {
  try {
    const multiRouterMode = getSetting('multi_router_mode', 'disabled') === 'active';
    const activeRouters = mikrotikService.getAllRouters() || [];
    // TIDAK ada filter router global di sesi: pilihan router hanya
    // query eksplisit halaman yang sedang dibuka. Membuka Pelanggan
    // sesudah memilih router di MikroTik/Voucher tidak boleh diam-diam
    // menyaring daftar; default setiap halaman daftar = Semua Router.
    const selectedRouterId = explicitPageRouterId(req, activeRouters);
    res.locals.multiRouterMode = multiRouterMode;
    res.locals.allActiveRouters = activeRouters;
    res.locals.selectedRouterId = selectedRouterId;
    res.locals.sidebarSelectedRouterId = selectedRouterId;
    req.selectedRouterId = selectedRouterId;
  } catch (e) {
    res.locals.multiRouterMode = false;
    res.locals.allActiveRouters = [];
    res.locals.selectedRouterId = null;
    res.locals.sidebarSelectedRouterId = null;
    req.selectedRouterId = null;
  }
  next();
}

router.use(routerContextMiddleware);
router.use(cashierAdminOnlyGuard);

// Kembali ke halaman asal DENGAN router_id pilihan baru menempel di
// URL halaman itu (query lain dipertahankan), tanpa menyimpan sesi
// global. Halaman lain yang dibuka sesudahnya tetap default sendiri.
function safeRouterRedirectPath(req, routerId) {
  try {
    const referer = String(req.headers.referer || '');
    if (!referer) return '/admin';
    const url = new URL(referer, 'http://' + (req.headers.host || 'localhost'));
    if (req.headers.host && url.host !== req.headers.host) return '/admin';
    if (!url.pathname.startsWith('/admin')) return '/admin';
    if (url.pathname === '/admin/set-active-router') return '/admin';
    url.searchParams.set('router_id', routerId === null ? 'all' : String(routerId));
    const qs = url.searchParams.toString();
    return url.pathname + (qs ? '?' + qs : '');
  } catch (_) {
    return '/admin';
  }
}

router.get('/set-active-router', requireAdminSession, (req, res) => {
  let routers = [];
  try { routers = mikrotikService.getAllRouters() || []; } catch (_) {}
  const routerId = explicitPageRouterId(req, routers);
  return res.redirect(safeRouterRedirectPath(req, routerId));
});

async function trySendWhatsappPayment(customerPhone, message) {
  try {
    if (!getSetting('whatsapp_enabled', false)) return false;
    const to = String(customerPhone || '').trim();
    if (!to) return false;
    const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (!whatsappStatus || whatsappStatus.connection !== 'open') return false;
    await sendWA(to, String(message || '').trim());
    return true;
  } catch {
    return false;
  }
}

async function sendPaymentSuccessWA(customerPhone, customerName, periodText, amountText, paidBy, extraOpts = {}) {
  try {
    const defaultTemplate = whatsappService.DEFAULT_PAYMENT_SUCCESS_TEMPLATE;
    const template = db.getAppSetting('whatsapp_payment_success_message', defaultTemplate);
    const settings = getSettings();
    const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
    const portalUrl = appUrl ? `${appUrl}/customer` : '';

    let periodMonth = '';
    let periodYear = '';
    if (periodText && String(periodText).includes('/')) {
      const p = String(periodText).split('/');
      periodMonth = p[0];
      periodYear = p[1];
    }

    const custId = extraOpts.customerId || extraOpts.customer_id;

    const formattedMsg = whatsappService.formatPaymentSuccessMessage({
      customerId: custId || null,
      customerName: customerName || 'Pelanggan',
      invoiceId: extraOpts.invoiceId || '',
      customerUsername: extraOpts.username || custId || '-',
      packageName: extraOpts.packageName || '-',
      periodMonth: periodMonth || periodText,
      periodYear: periodYear || '',
      amount: String(amountText || '0').replace(/[^\d]/g, ''),
      paymentMethod: paidBy || 'Kasir / Admin',
      paidAt: extraOpts.paidAt || new Date(),
      companyName: company(),
      companyPhone: settings.company_phone || '',
      portalUrl,
      customTemplate: template,
      remainingUnpaidInvoices: extraOpts.remainingUnpaidInvoices || null
    });

    return await trySendWhatsappPayment(customerPhone, formattedMsg);
  } catch (e) {
    return false;
  }
}

// Middleware strictly for Admin
function restrictToAdmin(req, res, next) {
  if (req.session?.isAdmin) return next();
  if (String(req.path || '').includes('/update/gobesnet/')) {
    res.set('Cache-Control', 'no-store');
    return res.status(403).json({
      ok: false, code: 'ADMIN_ONLY',
      error: 'Hanya Admin utama yang dapat memakai Update GobesNet. ' +
        'Login sebagai admin utama, lalu coba lagi.'
    });
  }
  req.session._msg = { type: 'error', text: 'Hanya Admin yang dapat mengakses halaman ini.' };
  return res.redirect('/admin');
}

function company() { return getSetting('company_header', 'GobesNet'); }

// Secret tidak pernah ditanam di HTML (termasuk type=password: nilainya tetap
// terbaca di view-source). Form secret dikirim kosong = nilai tersimpan tetap;
// isi "__HAPUS__" untuk benar-benar mengosongkan secret.
const SECRET_SETTING_KEYS = [
  'telegram_bot_token', 'gemini_api_key', 'openai_api_key', 'deepseek_api_key',
  'groq_api_key', 'openrouter_api_key', 'custom_ai_api_key', 'genieacs_password',
  'mikrotik_password', 'digiflazz_api_key', 'digiflazz_webhook_secret',
  'admin_password', 'admin_api_key', 'tripay_api_key', 'tripay_private_key',
  'midtrans_server_key', 'xendit_api_key', 'xendit_callback_token',
  'duitku_api_key', 'session_secret', 'webhook_secret', 'voice_api_token',
  'fonnte_token', 'meta_access_token', 'meta_verify_token', 'radius_secret',
  'olt_password',
  // Payload QRIS: dimask di halaman Pengaturan (tidak ditanam di HTML);
  // kosong = tetap memakai payload tersimpan, __HAPUS__ = mengosongkan.
  'qris_static_payload', 'donation_qris_payload'
];
function settingsForRender(settings) {
  const safe = { ...(settings || {}) };
  for (const key of SECRET_SETTING_KEYS) delete safe[key];
  for (const key of Object.keys(safe)) {
    if (/(password|secret|api_?key|private_?key|server_?key|access_?token|bot_?token|verify_?token)$/i.test(key)) delete safe[key];
  }
  return safe;
}
function stripEmptySecrets(obj, keys) {
  for (const key of keys) {
    if (!(key in obj)) continue;
    const value = typeof obj[key] === 'string' ? obj[key].trim() : obj[key];
    if (value === '__HAPUS__') obj[key] = '';
    else if (!value) delete obj[key];
    else obj[key] = value;
  }
  return obj;
}
function withoutPassword(rows) {
  return (rows || []).map((row) => {
    const safe = { ...row };
    delete safe.password;
    delete safe.pppoe_password;
    delete safe.hotspot_password;
    delete safe.snmp_community;
    delete safe.web_password;
    delete safe.enable_password;
    return safe;
  });
}

// Password operasional (seller/teknisi/kasir/kolektor/pelanggan)
// tampil PENUH khusus admin login agar mudah identifikasi (Imam
// 2026-12-22, ditegaskan lagi 2026-12-23: jangan sensor admin).
// Kasir/seller/publik/export tetap tanpa password:
// field display hanya ditambah bila sesi isAdmin, dan nilai
// ter-hash tidak dikarang (tampil status reset).
function withAdminPasswordDisplay(rows, req, fields = ['password']) {
  const isAdmin = Boolean(req && req.session && req.session.isAdmin);
  const { sellerPasswordState } = require('../utils/sellerPasswordReveal');
  return (rows || []).map((row) => {
    const safe = withoutPassword([row])[0];
    if (!isAdmin) return safe;
    for (const field of fields) {
      const state = sellerPasswordState(row ? row[field] : '');
      safe[field + '_display'] = state.revealable ? String(row[field]) : '';
      safe[field + '_hashed'] = Boolean(state.hasPassword && !state.revealable);
    }
    return safe;
  });
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

function safeAdminPath(rawPath, fallback = '/admin/sidebar-settings') {
  const candidate = String(rawPath || '').trim();
  if (!candidate.startsWith('/admin')) return fallback;
  if (candidate.startsWith('/admin/logout')) return fallback;
  return candidate;
}

function requireSidebarMenuAccess(menuKey) {
  return (req, res, next) => {
    const access = sidebarMenuSvc.evaluateMenuAccess(menuKey, req.session);
    if (access.allowed) return next();

    const label = access.menu ? access.menu.labelDefault : menuKey;
    const message = access.reason === 'hidden'
      ? `Menu "${label}" sedang disembunyikan dari sidebar.`
      : access.reason === 'locked'
        ? `Menu "${label}" terkunci. Aktivasi lifetime Rp250.000 verifikasi manual: hubungi WhatsApp ${sidebarMenuSvc.getFeatureContactPhone()} dengan ID instalasi dari Pengaturan Sidebar.`
        : 'Anda tidak memiliki akses ke menu ini.';
    // Endpoint API/fetch: jawab JSON 403, jangan redirect HTML yang
    // membuat halaman mengira sesi berakhir / data rusak.
    if (String(req.path || '').includes('/api/') || /\/stats$/.test(String(req.path || ''))) {
      return res.status(403).json({ ok: false, success: false, error: message, reason: access.reason });
    }
    req.session._msg = { type: 'error', text: message };
    return res.redirect(access.reason === 'locked' ? '/admin/sidebar-settings' : '/admin');
  };
}

function genCode(len, charset) {
  const n = Math.max(4, Math.min(16, Number(len) || 6));
  let chars = '0123456789';
  if (charset === 'letters') chars = 'abcdefghjkmnpqrstuvwxyz';
  else if (charset === 'mixed') chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < n; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  // Avoid starting with 0 if it's only numbers
  if (charset === 'numbers' && out[0] === '0') out = '1' + out.slice(1);
  return out;
}

async function createVoucherBatchAsync(batchId) {
  const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
  if (!batch) return;

  // Batch pending diarahkan ke MikroTik Voucher tujuannya; batch
  // lama yang terlanjur tercatat di router PPPoE/kosong diperbaiki
  // catatannya ke Voucher utama, bukan dibuat di PPPoE.
  let routerId;
  try {
    routerId = mikrotikService.lockedVoucherRouterId(batch.router_id ?? null);
  } catch (_) {
    routerId = mikrotikService.lockedVoucherRouterId(null);
  }
  if (String(batch.router_id ?? '') !== String(routerId)) {
    try {
      db.prepare('UPDATE voucher_batches SET router_id = ? WHERE id = ?').run(routerId, batchId);
      db.prepare('UPDATE vouchers SET router_id = ? WHERE batch_id = ?').run(routerId, batchId);
    } catch (_) {}
  }
  const vouchers = db.prepare('SELECT id, code, password, profile_name, comment FROM vouchers WHERE batch_id = ? ORDER BY id ASC').all(batchId);

  const updateVoucher = db.prepare('UPDATE vouchers SET code=?, password=?, comment=?, status=?, created_at=created_at WHERE id=?');
  const markVoucherCreated = db.prepare('UPDATE vouchers SET status=? WHERE id=?');
  const incCreated = db.prepare("UPDATE voucher_batches SET qty_created = qty_created + 1, updated_at = (NOW_LOCAL()) WHERE id=?");
  const incFailed = db.prepare("UPDATE voucher_batches SET qty_failed = qty_failed + 1, updated_at = (NOW_LOCAL()) WHERE id=?");
  const setBatchStatus = db.prepare("UPDATE voucher_batches SET status=?, updated_at = (NOW_LOCAL()) WHERE id=?");

  const existsCode = db.prepare('SELECT 1 FROM vouchers WHERE router_id IS ? AND code = ? LIMIT 1');

  const makeUniqueCode = () => {
    const prefix = sanitizeVoucherPrefix(batch.prefix, batch.charset || 'numbers');
    const coreLen = Math.max(4, Math.min(16, (Number(batch.code_length) || 8) - prefix.length));
    const userCode = prefix + genCode(coreLen, batch.charset || 'numbers');
    
    let passCode = userCode;
    if (batch.mode === 'member') {
      passCode = genCode(coreLen, batch.charset || 'numbers');
    }
    
    return { userCode, passCode };
  };

  const poolLimit = 8;
  let idx = 0;

  const worker = async () => {
    while (idx < vouchers.length) {
      const current = vouchers[idx++];
      let generated = { userCode: current.code, passCode: current.password || current.code };
      let attempt = 0;
      while (attempt < 10) {
        attempt++;

        if (existsCode.get(routerId, generated.userCode) && generated.userCode !== current.code) {
          generated = makeUniqueCode();
          continue;
        }

        try {
          // Comment tersimpan wajib dikirim apa adanya ke MikroTik:
          // itulah ciri seller di filter Comment Mikhmon. Fallback
          // tetap format Mikhmon, bukan vc-<admin> polos.
          const comment = String(current.comment || '').trim() || buildMikhmonVoucherComment({
            batchId, date: batch.created_at, owner: batch.created_by || 'admin',
            validity: batch.validity
          });
          const userData = {
            server: 'all',
            name: generated.userCode,
            password: generated.passCode,
            profile: batch.profile_name,
            comment
          };
          if (batch.validity) userData['limit-uptime'] = batch.validity;

          await mikrotikService.addHotspotUser(userData, routerId);

          if (generated.userCode !== current.code || generated.passCode !== current.password) {
            updateVoucher.run(generated.userCode, generated.passCode, comment, 'created', current.id);
          } else {
            markVoucherCreated.run('created', current.id);
          }
          incCreated.run(batchId);
          break;
        } catch (e) {
          const msg = String(e?.message || e || '');
          const isDup = msg.toLowerCase().includes('already') || msg.toLowerCase().includes('exist') || msg.toLowerCase().includes('duplicate');
          if (isDup) {
            generated = makeUniqueCode();
            continue;
          }
          markVoucherCreated.run('failed', current.id);
          incFailed.run(batchId);
          break;
        }
      }
      if (attempt >= 10) {
        markVoucherCreated.run('failed', current.id);
        incFailed.run(batchId);
      }
    }
  };

  setBatchStatus.run('creating', batchId);
  const workers = Array.from({ length: poolLimit }, () => worker());
  await Promise.all(workers);

  const final = db.prepare('SELECT qty_total, qty_created, qty_failed FROM voucher_batches WHERE id=?').get(batchId);
  if (final.qty_created >= final.qty_total && final.qty_failed === 0) setBatchStatus.run('ready', batchId);
  else if (final.qty_created > 0) setBatchStatus.run('partial', batchId);
  else setBatchStatus.run('failed', batchId);
}

// Global locals middleware
router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.sidebarSections = sidebarMenuSvc.getSidebarSections(req.session);
  res.locals.sidebarBottomNavItems = sidebarMenuSvc.getBottomNavItems(req.session);
  res.locals.assetVersion = sidebarMenuSvc.getAssetVersion();
  res.locals.settings = getSettings();
  res.locals.company = company();
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.formatDateWib = formatDateWib;
  res.locals.formatTimeLocal = formatTimeLocal;
  res.locals.parseDateInTimezone = parseDateInTimezone;
  res.locals.getNowLocal = getNowLocal;
  res.locals.getCurrentTimeInfo = getCurrentTimeInfo;
  next();
});

let loginRateLimiter = (req, res, next) => next();
try {
  const rlMod = require('../middleware/rateLimiter');
  if (rlMod && typeof rlMod.loginRateLimiter === 'function') {
    loginRateLimiter = rlMod.loginRateLimiter;
  }
} catch (e) {}

// ─── AUTH ROUTES ───────────────────────────────────────────────────────────
router.get('/login', (req, res) => {
  if (req.session?.isAdmin || req.session?.isCashier) return res.redirect('/admin');
  res.render('admin/login', { title: 'Admin Login', company: company(), error: null });
});

router.post('/login', loginRateLimiter, express.urlencoded({ extended: true }), async (req, res) => {
  const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';
  if (securityWatchdog.isIpBlocked(ip)) {
    return res.render('admin/login', { 
      title: 'Admin Login', 
      company: company(), 
      error: 'Akses login diblokir sementara karena terdeteksi percobaan login berulang kali. Silakan hubungi administrator atau coba lagi nanti.' 
    });
  }

  const { username, password } = req.body;
  const configuredAdminPassword = String(getSetting('admin_password', '') || '');
  if (configuredAdminPassword && username === getSetting('admin_username', 'admin') && password === configuredAdminPassword) {
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin', username, ip, success: true });
    logAdminActivity(req, 'LOGIN', 'admin_login', username, { message: 'Login admin berhasil' });
    // Admin/kasir identitas alternatif portal yang sama: login satu
    // mengganti yang lain, peran portal lain tidak disentuh.
    clearRoleKeys(req.session, ['cashier']);
    req.session.isAdmin = true;
    req.session.adminUser = username;
    return res.redirect('/admin');
  }
  
  // Check Cashier
  const cashier = adminSvc.authenticateCashier(username, password);
  if (cashier) {
    await securityWatchdog.recordAppLoginAttempt({ type: 'cashier', username, ip, success: true });
    clearRoleKeys(req.session, ['admin']);
    req.session.isCashier = true;
    req.session.cashierId = cashier.id;
    req.session.cashierName = cashier.name;
    req.session.cashierUsername = cashier.username;
    return res.redirect('/admin');
  }

  await securityWatchdog.recordAppLoginAttempt({ 
    type: 'admin', 
    username: username || '', 
    ip, 
    success: false, 
    userAgent: req.get('user-agent') 
  });

  res.render('admin/login', { title: 'Admin Login', company: company(), error: 'Username atau password salah' });
});

// Logout hanya kunci admin/kasir; sesi cookie bersama dihancurkan
// hanya bila tidak ada peran lain (seller/kolektor/teknisi/pelanggan).
router.get('/logout', (req, res) => logoutRoles(req, res, ['admin', 'cashier'], '/admin/login'));

// ─── OLT MANAGEMENT ────────────────────────────────────────────────────────
router.get('/olts', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  // Halaman restrictToAdmin: community/password OLT tampil penuh
  // khusus admin login (Imam 2026-12-22). Form edit kosong tetap
  // berarti tidak diubah di server.
  const olts = oltSvc.getAllOlts().map((o) => ({
    id: o.id, name: o.name, host: o.host, snmp_port: o.snmp_port,
    brand: o.brand, description: o.description || '', is_active: o.is_active,
    web_user: o.web_user || '', telnet_port: o.telnet_port,
    api_base_url: o.api_base_url || '',
    snmp_community: o.snmp_community || '',
    web_password: o.web_password || '',
    enable_password: o.enable_password || '',
    has_snmp_community: Boolean(o.snmp_community),
    has_web_password: Boolean(o.web_password),
    has_enable_password: Boolean(o.enable_password)
  }));
  
  res.render('admin/olts', { 
    title: 'Manajemen OLT', 
    company: company(), 
    activePage: 'olts', 
    olts, 
    msg: flashMsg(req) 
  });
});

router.get('/olts/all/stats', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    const stats = await oltSvc.getAllOltsStats(req.query.full === 'true', { forceRefresh: req.query.refresh === '1' });
    res.json(stats);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/olts/:id/stats', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    const stats = await oltSvc.getOltStats(req.params.id, req.query.full === 'true', { forceRefresh: req.query.refresh === '1' });
    res.json(stats);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/test-connection', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.json(), async (req, res) => {
  try {
    const payload = { ...(req.body || {}) };
    // Edit OLT: field rahasia kosong berarti pakai yang tersimpan di
    // server, bukan default public/admin dan bukan dikirim ke browser.
    if (payload.id) {
      const stored = oltSvc.getOltById(payload.id);
      if (stored) {
        if (!payload.snmp_community) payload.snmp_community = stored.snmp_community;
        if (!payload.web_password) payload.web_password = stored.web_password;
        if (!payload.enable_password) payload.enable_password = stored.enable_password;
        if (!payload.web_user) payload.web_user = stored.web_user;
      }
    }
    const result = await oltSvc.testOltConnection(payload);
    res.json(result);
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/olts/:id/test-connection', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    const olt = oltSvc.getOltById(req.params.id);
    if (!olt) return res.status(404).json({ success: false, message: 'OLT tidak ditemukan' });
    const result = await oltSvc.testOltConnection(olt);
    res.json(result);
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.post('/olts/:id/onu/:index/reboot', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), async (req, res) => {
  try {
    await oltSvc.rebootOnu(req.params.id, req.params.index);
    res.json({ success: true, message: 'Perintah reboot berhasil dikirim.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/:id/onu/:index/rename', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) throw new Error('Nama tidak boleh kosong');
    await oltSvc.renameOnu(req.params.id, req.params.index, name);
    res.json({ success: true, message: 'Nama ONU berhasil diubah.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/:id/onu/authorize', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const output = await oltSvc.authorizeOnu(req.params.id, req.body);
    res.json({ success: true, message: 'Otorisasi berhasil.', output });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts/:id/onu/configure-wan', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { method, sn } = req.body;
    let output;
    if (method === 'tr069') {
      output = await oltSvc.configureWanViaAcs(sn, req.body);
    } else {
      output = await oltSvc.configureOnuWan(req.params.id, req.body);
    }
    res.json({ success: true, message: 'Konfigurasi WAN berhasil.', output });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/olts', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    oltSvc.createOlt(req.body);
    req.session._msg = { type: 'success', text: 'OLT berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/olts');
});

router.post('/olts/:id/update', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    oltSvc.updateOlt(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'OLT berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/olts');
});

router.post('/olts/:id/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('olts'), (req, res) => {
  try {
    oltSvc.deleteOlt(req.params.id);
    req.session._msg = { type: 'success', text: 'OLT berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/olts');
});

function topologySlack(){return {slackPercent:Number(getSetting('topology_slack_percent',10)),slackMeters:Number(getSetting('topology_slack_meters',20))};}
async function onuDistanceRows(){
  try{
    const stats=await Promise.race([oltSvc.getAllOltsStats(true),new Promise(r=>setTimeout(()=>r([]),3000))]);
    const list=Array.isArray(stats)?stats:(stats&&stats.onus)||[];
    return list;
  }catch(_){return [];}
}
// ─── ODP & MAP MANAGEMENT ───────────────────────────────────────────────────
router.get('/map', requireAdminSession, requireSidebarMenuAccess('map'), async (req, res) => {
  // Panel topologi sama persis dengan AP Voucher: AP diambil dari ringkasan
  // NOC yang sama (secret tidak diinput Billing = AP voucheran).
  let apSummary = { available: false, items: [] };
  let apStatusAt = null;
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    apSummary = (data.clients && data.clients.apVoucher) || apSummary;
    apStatusAt = data.timestamp || null;
    var presence = data.clients && data.clients.customerPresence;
  } catch (e) { logger.error('[MapTopology] ' + e.message); }
  const onuRows = await onuDistanceRows();
  const customers = topologySvc.matchOnuDistances(withoutPassword(customerSvc.getAllCustomers()), onuRows)
    .map(c => ({ ...c,
      pppoeOnline: presence && presence.available
        ? (presence.onlineUsernames || []).includes(String(c.pppoe_username || '').trim().toLowerCase())
        : null,
      pppoeStatusAt: presence ? presence.at : null }));
  const odps = odpSvc.getAllOdps();
  try { require('../services/apVoucherService').attachOutageHistory(apSummary); } catch (_) {}
  const apItems = (apSummary.items || []).map(i => ({ profileId:i.profileId, name:i.displayName||i.locationName||i.secretName,
    secret:i.secretName, status:i.status, hasActiveSession:Boolean(i.hasActiveSession),
    lat:i.latitude, lng:i.longitude, seller:i.sellerName, sellerActive:i.sellerActive,
    mode:i.apModeLabel, ssidPppoe:i.ssidPppoe, ssidVoucher:i.ssidVoucher, vlanPppoe:i.vlanPppoe,
    vlanVoucher:i.vlanVoucher, odpId:i.odpId, odpName:i.odpName,
    address:i.address || null, uptime:i.uptime || null,
    voucherUsersOnline:(i.voucherUsersOnline === undefined ? null : i.voucherUsersOnline),
    voucherUsersNote:i.voucherUsersNote || '',
    offlineDuration:i.offlineDuration || null, offlineSinceTs:i.offlineSinceTs || null,
    lastSeenTs:i.lastSeenTs || null, outageHistory:i.outageHistory || [],
    trafficLabel: (() => { const tr=i.traffic;
      if (!tr || tr.downloadBps == null || tr.uploadBps == null) return null;
      const fmt=b=>{ const n=Number(b)||0; return n>=1e6 ? (n/1e6).toFixed(2).replace('.',',')+' Mbps' : n>0 ? Math.max(1,Math.round(n/1000))+' Kbps' : '0 Mbps'; };
      return '↓ ' + fmt(tr.downloadBps) + ' / ↑ ' + fmt(tr.uploadBps); })() }));
  res.render('admin/map', {
    title: 'Peta PPPoE',
    company: company(),
    activePage: 'map',
    customers,
    odps,
    apItems,
    apStatusAt,
    topology: topologySvc.buildLinks({odps,
      aps: topologySvc.matchOnuDistances((apSummary.items||[]).map(i=>({id:i.profileId||('secret:'+i.secretName),location_name:i.locationName,display_name:i.displayName,secret_name:i.secretName,latitude:i.latitude,longitude:i.longitude,odp_id:i.odpId,ap_mode:i.apMode,cable_path:i.cablePath,status:i.status})),onuRows),
      customers, ...topologySlack()}),
    olts: oltSvc.getAllOlts().map(o => ({ id:o.id, name:o.name })),
    msg: flashMsg(req),
    settings: { office_lat: getSetting('office_lat', ''), office_lng: getSetting('office_lng', '') }
  });
});

router.get('/api/customers/live-sessions', requireAdminSession, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.query.force === 'true';
    const activeMap = await mikrotikService.getAllActiveSessionsMap(force);
    const sessionsObj = {};
    for (const [uname, session] of activeMap.entries()) {
      sessionsObj[uname] = session;
    }
    return res.json({ ok: true, sessions: sessionsObj });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/api/customers/:id/pppoe-traffic', requireAdminSession, async (req, res) => {
  const customerId = Number(req.params.id);
  if (!customerId) return res.status(400).json({ ok: false, error: 'invalid_customer' });

  const customer = customerSvc.getCustomerById(customerId);
  if (!customer) return res.status(404).json({ ok: false, error: 'not_found' });

  const routerId = customer.router_id ? Number(customer.router_id) : null;
  const username = String(customer.pppoe_username || '').trim();

  if (!routerId || !username) {
    return res.json({ ok: true, available: false, online: false, username: username || null, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
  }

  const now = Date.now();
  prunePppoeTrafficSamples(now);

  let conn = null;
  try {
    conn = await mikrotikService.getConnection(routerId);
    const sessions = await conn.client.menu('/ppp/active').where('name', username).get();
    if (!sessions || sessions.length === 0) {
      return res.json({ ok: true, available: true, online: false, username, rxMbps: null, txMbps: null, downloadMbps: null, uploadMbps: null });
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
              available: true,
              online: true,
              username,
              iface,
              source: 'monitor-traffic',
              uptime,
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
        available: true,
        online: true,
        warmup: true,
        username,
        iface,
        source,
        uptime,
        rxMbps: 0,
        txMbps: 0
      });
    }

    const dtMs = Math.max(1, now - prev.t);
    const dIn = rxBytes - numField(prev, ['rxBytes']);
    const dOut = txBytes - numField(prev, ['txBytes']);
    if (dIn < 0 || dOut < 0) {
      return res.json({
        ok: true,
        available: true,
        online: true,
        warmup: true,
        username,
        iface,
        source,
        uptime,
        rxMbps: 0,
        txMbps: 0
      });
    }

    const rxMbps = (dIn * 8) / (dtMs / 1000) / 1e6;
    const txMbps = (dOut * 8) / (dtMs / 1000) / 1e6;

    return res.json({
      ok: true,
      available: true,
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

router.post('/api/customers/:id/cable-path', requireAdminSession, (req, res) => {
  try {
    const id = Number(req.params.id);
    const { path } = req.body;
    if (!id) throw new Error('ID pelanggan tidak valid');
    customerSvc.updateCustomerCablePath(id, path);
    res.json({ ok: true });
  } catch (e) {
    console.error('[API] Save Cable Path Error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

function odpReturnTo(req) {
  return req.body && req.body.return_to === '/admin/ap-voucher' ? '/admin/ap-voucher' : '/admin/map';
}
router.post('/odps', requireAdminSession, restrictToAdmin, odpUpload.single('photo'), (req, res) => {
  try {
    odpSvc.createOdp({ ...req.body, photo_path: req.file ? '/uploads/odp/' + req.file.filename : '' });
    req.session._msg = { type: 'success', text: 'ODP berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(odpReturnTo(req));
});

router.post('/odps/:id/update', requireAdminSession, restrictToAdmin, odpUpload.single('photo'), (req, res) => {
  try {
    odpSvc.updateOdp(req.params.id, { ...req.body, photo_path: req.file ? '/uploads/odp/' + req.file.filename : '' });
    req.session._msg = { type: 'success', text: 'ODP berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(odpReturnTo(req));
});

router.post('/odps/:id/delete', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    odpSvc.deleteOdp(req.params.id);
    req.session._msg = { type: 'success', text: 'ODP berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect(odpReturnTo(req));
});

// --- TECHNICIAN MANAGEMENT ---
router.get('/technicians', requireAdminSession, requireSidebarMenuAccess('technicians'), restrictToAdmin, (req, res) => {
  const technicians = withAdminPasswordDisplay(adminSvc.getAllTechnicians(), req);
  const masterAreas = areaSvc.getAllAreas();
  res.render('admin/technicians', { title: 'Manajemen Teknisi', company: company(), activePage: 'technicians', technicians, masterAreas, msg: flashMsg(req) });
});

// Riwayat rute teknisi per hari (khusus admin utama, kasir tidak bisa).
router.get('/technicians/route-history', requireAdminSession, requireSidebarMenuAccess('technicians'), restrictToAdmin, (req, res) => {
  try {
    const date = techRouteHistory.validDateText(req.query.date) || techRouteHistory.todayWib();
    const summaries = techRouteHistory.listDailySummaries(db, { date });
    let selectedTechId = Number(req.query.technicianId || 0) || null;
    if (!selectedTechId || !summaries.some(s => Number(s.technician_id) === selectedTechId)) {
      const withRoute = summaries.find(s => s.summary.point_count > 0);
      selectedTechId = withRoute ? withRoute.technician_id
        : (summaries.length ? summaries[0].technician_id : null);
    }
    const route = selectedTechId
      ? techRouteHistory.getDailyRoute(db, { technicianId: selectedTechId, date })
      : null;
    res.render('admin/tech_route_history', {
      title: 'Riwayat Rute Teknisi', company: company(), activePage: 'technicians',
      date, summaries, selectedTechId, route, msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat riwayat rute: ' + e.message };
    res.redirect('/admin/technicians');
  }
});
router.get('/technicians/live-locations', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    res.json({ success: true, data: techLocations.listLive(), generated_at: new Date().toISOString() });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.get('/technicians/:id/route', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    res.json({ success: true, data: techLocations.routeFor(req.params.id) });
  } catch (e) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

router.post('/technicians', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.createTechnician(req.body);
    req.session._msg = { type: 'success', text: 'Teknisi berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/technicians');
});

router.post('/technicians/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.updateTechnician(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data teknisi diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/technicians');
});

router.post('/technicians/:id/delete', requireAdminSession, restrictToAdmin, (req, res) => {
  adminSvc.deleteTechnician(req.params.id);
  req.session._msg = { type: 'success', text: 'Teknisi berhasil dihapus.' };
  res.redirect('/admin/technicians');
});

// --- CASHIER MANAGEMENT ---
router.get('/cashiers', requireAdminSession, requireSidebarMenuAccess('cashiers'), restrictToAdmin, (req, res) => {
  const cashiers = withAdminPasswordDisplay(adminSvc.getAllCashiers(), req);
  res.render('admin/cashiers', { title: 'Manajemen Kasir', company: company(), activePage: 'cashiers', cashiers, msg: flashMsg(req) });
});

router.post('/cashiers', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.createCashier(req.body);
    req.session._msg = { type: 'success', text: 'Kasir berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/cashiers');
});

router.post('/cashiers/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.updateCashier(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data kasir diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/cashiers');
});

router.post('/cashiers/:id/delete', requireAdminSession, restrictToAdmin, (req, res) => {
  adminSvc.deleteCashier(req.params.id);
  req.session._msg = { type: 'success', text: 'Kasir berhasil dihapus.' };
  res.redirect('/admin/cashiers');
});

// --- COLLECTOR MANAGEMENT ---
router.get('/collectors', requireAdminSession, requireSidebarMenuAccess('collectors'), restrictToAdmin, (req, res) => {
  const collectors = withAdminPasswordDisplay(adminSvc.getAllCollectors(), req);
  const masterAreas = areaSvc.getAllAreas();
  res.render('admin/collectors', { title: 'Manajemen Kolektor', company: company(), activePage: 'collectors', collectors, masterAreas, msg: flashMsg(req) });
});

router.post('/collectors', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.createCollector(req.body);
    req.session._msg = { type: 'success', text: 'Kolektor berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/collectors');
});

router.post('/collectors/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    adminSvc.updateCollector(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data kolektor diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/collectors');
});

router.post('/collectors/:id/delete', requireAdminSession, restrictToAdmin, (req, res) => {
  adminSvc.deleteCollector(req.params.id);
  req.session._msg = { type: 'success', text: 'Kolektor berhasil dihapus.' };
  res.redirect('/admin/collectors');
});

// --- AREA MANAGEMENT ---
router.get('/areas', requireAdminSession, requireSidebarMenuAccess('areas'), (req, res) => {
  const areas = areaSvc.getAllAreas();
  const areaSummary = areaSvc.getAreaReconciliation ? areaSvc.getAreaReconciliation() : null;
  res.render('admin/areas', { title: 'Manajemen Area', company: company(), activePage: 'areas', areas, areaSummary, msg: flashMsg(req) });
});

router.post('/areas', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    areaSvc.createArea(req.body);
    req.session._msg = { type: 'success', text: 'Area berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/areas');
});

router.post('/areas/:id/update', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    areaSvc.updateArea(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data area berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/areas');
});

router.post('/areas/:id/delete', requireAdminSession, (req, res) => {
  try {
    areaSvc.deleteArea(req.params.id);
    req.session._msg = { type: 'success', text: 'Area berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/areas');
});


// --- AP VOUCHER ---
// Aturan Imam: secret PPPoE tidak diinput Billing = AP voucheran.
// Menu khusus admin; nominal penjualan seller tidak tampil ke kasir/teknisi.
router.get('/ap-voucher', requireAdminSession, requireSidebarMenuAccess('ap_voucher'), restrictToAdmin, async (req, res) => {
  const apVoucherService = require('../services/apVoucherService');
  let summary = { available: false, items: [] };
  let categories = {};
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    summary = (data.clients && data.clients.apVoucher) || summary;
    categories = (data.clients && data.clients.categories) || {};
  } catch (e) {
    logger.error('[APVoucher] ' + e.message);
  }
  try { apVoucherService.attachOutageHistory(summary); } catch (_) {}
  const onuRows = await onuDistanceRows();
  const allCustomers = topologySvc.matchOnuDistances(customerSvc.getAllCustomers(), onuRows);
  res.render('admin/ap_voucher', {
    title: 'Peta Voucher', company: company(), activePage: 'ap_voucher',
    summary, categories, topology: topologySvc.buildLinks({odps: odpSvc.getAllOdps(), aps:topologySvc.matchOnuDistances((summary.items||[]).map(i=>({id:i.profileId||('secret:'+i.secretName),location_name:i.locationName,secret_name:i.secretName,latitude:i.latitude,longitude:i.longitude,odp_id:i.odpId,ap_mode:i.apMode,cable_path:i.cablePath,status:i.status})),onuRows), customers: allCustomers, ...topologySlack()}), sellers: apVoucherService.sellers(), odps: odpSvc.getAllOdps(), mapCustomers: allCustomers.map(c=>({id:c.id,name:c.name,status:c.status,lat:c.lat,lng:c.lng,odpId:c.odp_id,odpName:c.odp_name,pppoeUsername:c.pppoe_username,rxPower:c.rx_power??c.rxPower??null,onuDistanceM:c.onu_distance_m??null})), olts: oltSvc.getAllOlts().map(o => ({ id:o.id, name:o.name })), msg: flashMsg(req)
  });
});
router.post('/ap-voucher/profile', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const apVoucherService = require('../services/apVoucherService');
    apVoucherService.saveProfile({
      routerKey: req.body.router_key, secretName: req.body.secret_name,
      locationName: req.body.location_name, sellerAgentId: req.body.seller_agent_id,
      latitude: req.body.latitude, longitude: req.body.longitude, notes: req.body.notes,
      apMode: req.body.ap_mode, ssidPppoe: req.body.ssid_pppoe,
      ssidVoucher: req.body.ssid_voucher, vlanPppoe: req.body.vlan_pppoe,
      vlanVoucher: req.body.vlan_voucher, odpId: req.body.odp_id
    });
    req.session._msg = { type: 'success', text: 'AP voucher berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyimpan AP: ' + e.message };
  }
  res.redirect('/admin/ap-voucher');
});
router.get('/api/ap-voucher/summary', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    try { require('../services/apVoucherService').attachOutageHistory(data.clients && data.clients.apVoucher); } catch (_) {}
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: {
      apVoucher: data.clients ? data.clients.apVoucher : null,
      categories: data.clients ? data.clients.categories : null,
      // Presence pelanggan yang sama persis dengan render awal Peta
      // PPPoE, agar auto-refresh peta tidak menebak online/offline
      // dari sumber lain. Belum terbaca = available false.
      customerPresence: data.clients ? (data.clients.customerPresence || null) : null,
      timestamp: data.timestamp || null
    }});
  } catch (e) {
    res.status(500).json({ success: false, message: 'Data AP voucher belum terbaca.' });
  }
});

router.get('/ap-voucher/export.csv', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(null);
    const ap = (data.clients && data.clients.apVoucher) || { items: [] };
    const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const rows = [['jenis','nama','secret/status','seller','mode','ssid_pppoe','vlan_pppoe','ssid_voucher','vlan_voucher','odp','olt','pon','kapasitas','terpakai','sisa','latitude','longitude','induk_jenis','induk_id']];
    for (const o of odpSvc.getAllOdps()) rows.push([(o.node_kind==='odc'?'ODC':'ODP'),o.name,'','','','','','','','',o.olt_name||'',o.pon_port||'',o.port_capacity,o.used_count,o.remaining_ports,o.lat,o.lng,o.parent_type||'',o.parent_id||'']);
    for (const a of ap.items || []) rows.push(['AP',a.locationName||a.secretName,a.secretName+' / '+a.status,a.sellerName||'',a.apModeLabel,a.ssidPppoe||'',a.vlanPppoe||'',a.ssidVoucher||'',a.vlanVoucher||'',a.odpName||'','','','','','',a.latitude??'',a.longitude??'','odp',a.odpId||'']);
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="odp-ap-voucher.csv"');
    res.send('\ufeff' + rows.map(r=>r.map(esc).join(',')).join('\n'));
  } catch (e) { res.status(500).send('Ekspor belum bisa dibuat.'); }
});

// --- TOPOLOGI PETA: Server/MikroTik/OLT -> ODP -> AP/Pelanggan ---
// Edit hanya Admin utama. Teknisi melihat lewat peta teknisi (baca saja).
router.get('/api/topology', requireAdminSession, restrictToAdmin, (req,res)=>{
  try{ res.setHeader('Cache-Control','no-store'); res.json({success:true,data:topologySvc.buildLinks()}); }
  catch(e){ res.status(500).json({success:false,message:e.message}); }
});
router.post('/api/topology/node', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ res.json({success:true,data:topologySvc.saveNode(req.body||{})}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/node/:id/delete', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ topologySvc.deleteNode(Number(req.params.id)); res.json({success:true}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/connect', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ topologySvc.connect(req.body.child, req.body.parent||null, req.body.path); res.json({success:true,data:topologySvc.buildLinks()}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/path', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ res.json({success:true,data:{path:topologySvc.setPath(req.body.child,req.body.path||[])}}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/bulk-odp', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ const n=topologySvc.bulkConnectOdp(req.body.odpIds||[],req.body.parent||null); res.json({success:true,data:{count:n,topology:topologySvc.buildLinks()}}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.post('/api/topology/slack', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{
    const pct=Number(req.body.slackPercent), meters=Number(req.body.slackMeters);
    if(!Number.isFinite(pct)||pct<0||pct>100||!Number.isFinite(meters)||meters<0||meters>1000)throw new Error('Slack harus 0-100% dan 0-1000 meter.');
    saveSettings({topology_slack_percent:pct,topology_slack_meters:meters});
    res.json({success:true,data:{slackPercent:pct,slackMeters:meters}});
  }catch(e){res.status(400).json({success:false,message:e.message});}
});
router.post('/api/topology/undo', requireAdminSession, restrictToAdmin, express.json(), (req,res)=>{
  try{ const r=topologySvc.undoLast(); res.json({success:true,data:{label:r.label,topology:topologySvc.buildLinks()}}); }
  catch(e){ res.status(400).json({success:false,message:e.message}); }
});
router.get('/collector-payments', requireAdminSession, requireSidebarMenuAccess('collector_payments'), (req, res) => {
  const status = String(req.query.status || 'pending').trim() || 'pending';
  const rows = db.prepare(`
    SELECT r.*,
           col.name as collector_name, col.username as collector_username,
           i.period_month, i.period_year, i.amount as invoice_amount, i.status as invoice_status,
           c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.lat, c.lng
    FROM collector_payment_requests r
    JOIN collectors col ON col.id = r.collector_id
    JOIN invoices i ON i.id = r.invoice_id
    JOIN customers c ON c.id = r.customer_id
    WHERE r.status = ?
    ORDER BY r.id DESC
    LIMIT 500
  `).all(status);

  res.render('admin/collector_payments', {
    title: 'Approval Pembayaran Kolektor',
    company: company(),
    activePage: 'collector_payments',
    status,
    rows,
    msg: flashMsg(req)
  });
});

router.post('/collector-payments/:id/approve', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const id = Number(req.params.id || 0);
    if (!Number.isFinite(id) || id <= 0) throw new Error('ID tidak valid');
    const decidedNote = String(req.body.decided_note || '').trim();

    const row = db.prepare(`
      SELECT r.*, col.name as collector_name, col.username as collector_username
      FROM collector_payment_requests r
      JOIN collectors col ON col.id = r.collector_id
      WHERE r.id = ?
    `).get(id);
    if (!row) throw new Error('Request tidak ditemukan');
    if (String(row.status) !== 'pending') throw new Error('Request sudah diproses');

    const inv = billingSvc.getInvoiceById(row.invoice_id);
    if (!inv) throw new Error('Invoice tidak ditemukan');
    if (String(inv.status) === 'paid') {
      db.prepare(`
        UPDATE collector_payment_requests
        SET status='rejected', decided_by_role=?, decided_by_name=?, decided_note=?, decided_at=(NOW_LOCAL())
        WHERE id=?
      `).run(req.session.isCashier ? 'cashier' : 'admin', resolvePaidByName(req, 'Admin'), 'Invoice sudah lunas', id);
      req.session._msg = { type: 'error', text: 'Invoice sudah lunas, request ditolak.' };
      return res.redirect('back');
    }

    const collectorLabel =
      (`Kolektor ${(String(row.collector_name || '').trim())}` +
        (String(row.collector_username || '').trim() ? ` (@${String(row.collector_username).trim()})` : '')).trim();

    const approver = resolvePaidByName(req, 'Admin');
    const notesParts = [
      'Via Kolektor',
      collectorLabel,
      `Approved oleh ${approver}`,
    ];
    if (row.note) notesParts.push(String(row.note));
    if (decidedNote) notesParts.push(`Approval: ${decidedNote}`);
    const notes = notesParts.join(' | ');

    billingSvc.markAsPaid(Number(row.invoice_id), collectorLabel, notes);

    db.prepare(`
      UPDATE collector_payment_requests
      SET status='approved', decided_by_role=?, decided_by_name=?, decided_note=?, decided_at=(NOW_LOCAL())
      WHERE id=?
    `).run(req.session.isCashier ? 'cashier' : 'admin', approver, decidedNote, id);

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (customer && customer.phone) {
      const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      await sendPaymentSuccessWA(
        customer.phone,
        customer.name,
        `${inv.period_month}/${inv.period_year}`,
        Number(inv.amount || 0).toLocaleString('id-ID'),
        collectorLabel,
        {
          customerId: customer.id,
          invoiceId: inv.id,
          username: customer.pppoe_username || customer.id,
          packageName: pkg?.name || customer.package_name || '-',
          paidAt: new Date()
        }
      );
    }

    const freshCustomer = customerSvc.getAllCustomers().find(c => Number(c.id) === Number(inv.customer_id));
    if (freshCustomer && freshCustomer.status === 'suspended' && freshCustomer.unpaid_count === 0) {
      await customerSvc.activateCustomer(inv.customer_id);
    }

    req.session._msg = { type: 'success', text: 'Request disetujui dan invoice dilunasi.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + (e.message || String(e)) };
  }
  res.redirect('back');
});

router.post('/collector-payments/:id/reject', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const id = Number(req.params.id || 0);
    if (!Number.isFinite(id) || id <= 0) throw new Error('ID tidak valid');
    const decidedNote = String(req.body.decided_note || '').trim();
    const row = db.prepare(`SELECT * FROM collector_payment_requests WHERE id=?`).get(id);
    if (!row) throw new Error('Request tidak ditemukan');
    if (String(row.status) !== 'pending') throw new Error('Request sudah diproses');
    const approver = resolvePaidByName(req, 'Admin');
    db.prepare(`
      UPDATE collector_payment_requests
      SET status='rejected', decided_by_role=?, decided_by_name=?, decided_note=?, decided_at=(NOW_LOCAL())
      WHERE id=?
    `).run(req.session.isCashier ? 'cashier' : 'admin', approver, decidedNote, id);
    req.session._msg = { type: 'success', text: 'Request ditolak.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + (e.message || String(e)) };
  }
  res.redirect('back');
});
// ─── CASHIER ATTENDANCE ──────────────────────────────────────────────────────
router.get('/cashiers/attendance', requireAdminSession, requireSidebarMenuAccess('cashier_attendance'), (req, res) => {
  try {
    const cashierId = req.session.cashierId || null;
    const cashierName = req.session.cashierName || req.session.username || 'Kasir';
    
    if (!cashierId) {
      req.session._msg = { type: 'error', text: 'Session kasir tidak valid' };
      return res.redirect('/admin');
    }

    const todayAttendance = annotateAttendancePhotos(attendanceSvc.getTodayAttendance('cashier', cashierId));
    const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory('cashier', cashierId, 10));
    
    const now = getCurrentDateInTimezone();
    const summary = attendanceSvc.getMonthlyAttendanceSummary(
      'cashier', 
      cashierId, 
      now.getFullYear(), 
      now.getMonth() + 1
    );
    
    res.render('admin/cashier_attendance', {
      title: 'Absensi Saya',
      company: company(),
      activePage: 'cashier_attendance',
      session: req.session,
      cashierName,
      todayAttendance,
      history,
      summary,
      msg: flashMsg(req),
      t: (key, defaultVal) => defaultVal || key
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat absensi: ' + e.message };
    res.redirect('/admin');
  }
});

router.post('/cashiers/attendance/checkin', requireAdminSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const cashierId = req.session.cashierId;
    const cashierName = req.session.cashierName || req.session.username;
    
    if (!cashierId) {
      return res.json({ success: false, message: 'Session kasir tidak valid' });
    }

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-in wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah melakukan check-in hari ini' });
    }
    
    const result = attendanceSvc.checkIn({
      employee_type: 'cashier',
      employee_id: cashierId,
      employee_name: cashierName,
      lat: req.body.lat || '',
      lng: req.body.lng || '',
      note: req.body.note || '',
      photo: req.file ? '/uploads/attendance/' + req.file.filename : ''
    });
    
    res.json({ success: true, message: 'Check-in berhasil!', id: result.lastInsertRowid });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-in: ' + e.message });
  }
});

router.post('/cashiers/attendance/checkout', requireAdminSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const cashierId = req.session.cashierId;
    
    if (!cashierId) {
      return res.json({ success: false, message: 'Session kasir tidak valid' });
    }

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-out wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('cashier', cashierId);
    if (!today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda belum check-in hari ini' });
    }
    
    if (today.status === 'checked_out') {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah check-out hari ini' });
    }
    
    attendanceSvc.checkOut(today.id, {
      lat: req.body.lat || '',
      lng: req.body.lng || '',
      note: req.body.note || '',
      photo: req.file ? '/uploads/attendance/' + req.file.filename : ''
    });
    
    res.json({ success: true, message: 'Check-out berhasil!' });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-out: ' + e.message });
  }
});


router.get('/cashiers/reports', requireAdminSession, requireSidebarMenuAccess('cashiers_reports'), (req, res) => {
  const allCashiers = adminSvc.getAllCashiers();
  const isAdmin = Boolean(req.session?.isAdmin);
  const isCashier = Boolean(req.session?.isCashier);

  const requested = req.query.cashierId != null && String(req.query.cashierId).trim() !== ''
    ? Number(req.query.cashierId)
    : null;

  const cashierId =
    isCashier && !isAdmin
      ? Number(req.session.cashierId || 0) || null
      : requested;

  const selectedCashier = cashierId
    ? (allCashiers || []).find(c => Number(c.id) === Number(cashierId)) || null
    : null;

  const paidByExact = selectedCashier
    ? (`Kasir ${(String(selectedCashier.name || '').trim())}` + (String(selectedCashier.username || '').trim() ? ` (@${String(selectedCashier.username).trim()})` : '')).trim()
    : null;

  // Filter tanggal server-side (baca saja): format YYYY-MM-DD valid saja yang
  // dipakai; terbalik ditukar agar rentang tetap masuk akal, bukan kosong diam-diam.
  const validDate = (v) => {
    const t = String(v || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return '';
    const d = new Date(t + 'T00:00:00');
    return (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t) ? t : '';
  };
  let dateFrom = validDate(req.query.dateFrom);
  let dateTo = validDate(req.query.dateTo);
  if (dateFrom && dateTo && dateFrom > dateTo) { const tmp = dateFrom; dateFrom = dateTo; dateTo = tmp; }

  const invWhere = [];
  const invParams = [];
  invWhere.push(billingSvc.paidInvoiceSql('i.status')); // lunas = paid+lunas, definisi bersama
  invWhere.push(`i.paid_by_name LIKE 'Kasir %'`);
  if (paidByExact) {
    invWhere.push(`i.paid_by_name = ?`);
    invParams.push(paidByExact);
  }
  if (dateFrom) { invWhere.push(`date(i.paid_at) >= date(?)`); invParams.push(dateFrom); }
  if (dateTo) { invWhere.push(`date(i.paid_at) <= date(?)`); invParams.push(dateTo); }

  const invoiceRows = db.prepare(`
    SELECT i.id as ref_id,
           i.paid_at as at,
           i.paid_by_name as actor_name,
           i.amount as amount,
           i.notes as notes,
           i.period_month,
           i.period_year,
           c.name as customer_name,
           c.phone as customer_phone,
           p.name as package_name
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    LEFT JOIN packages p ON c.package_id = p.id
    WHERE ${invWhere.join(' AND ')}
    ORDER BY datetime(i.paid_at) DESC, i.id DESC
    LIMIT 500
  `).all(...invParams).map(r => ({
    kind: 'invoice',
    at: r.at,
    actor_name: r.actor_name,
    amount: Number(r.amount || 0),
    notes: r.notes || '',
    ref_id: r.ref_id,
    customer_name: r.customer_name || '',
    customer_phone: r.customer_phone || '',
    period_month: r.period_month,
    period_year: r.period_year,
    package_name: r.package_name || ''
  }));

  const topupWhere = [];
  const topupParams = [];
  topupWhere.push(`t.type='topup'`);
  topupWhere.push(`t.note LIKE 'Kasir %:%'`);
  if (paidByExact) {
    topupWhere.push(`t.note LIKE ?`);
    topupParams.push(`${paidByExact}:%`);
  }
  if (dateFrom) { topupWhere.push(`date(t.created_at) >= date(?)`); topupParams.push(dateFrom); }
  if (dateTo) { topupWhere.push(`date(t.created_at) <= date(?)`); topupParams.push(dateTo); }

  const topupRows = db.prepare(`
    SELECT t.id as ref_id,
           t.created_at as at,
           t.amount_buy as amount,
           t.note as notes,
           a.name as agent_name,
           a.username as agent_username
    FROM agent_transactions t
    JOIN agents a ON t.agent_id = a.id
    WHERE ${topupWhere.join(' AND ')}
    ORDER BY datetime(t.created_at) DESC, t.id DESC
    LIMIT 500
  `).all(...topupParams).map(r => {
    const rawNote = String(r.notes || '');
    const idx = rawNote.indexOf(':');
    const actor = idx > 0 ? rawNote.slice(0, idx).trim() : '';
    const rest = idx > 0 ? rawNote.slice(idx + 1).trim() : rawNote.trim();
    return {
      kind: 'agent_topup',
      at: r.at,
      actor_name: actor || 'Kasir',
      amount: Number(r.amount || 0),
      notes: rest,
      ref_id: r.ref_id,
      agent_name: r.agent_name || '',
      agent_username: r.agent_username || ''
    };
  });

  const rows = [...invoiceRows, ...topupRows].sort((a, b) => {
    const atA = a && a.at ? String(a.at) : '';
    const atB = b && b.at ? String(b.at) : '';
    if (atA !== atB) return atB.localeCompare(atA);
    return Number(b?.ref_id || 0) - Number(a?.ref_id || 0);
  }).slice(0, 800);

  const invSumRow = db.prepare(`
    SELECT COUNT(1) as cnt, SUM(i.amount) as total
    FROM invoices i
    WHERE ${invWhere.join(' AND ')}
  `).get(...invParams);

  const topupSumRow = db.prepare(`
    SELECT COUNT(1) as cnt, SUM(t.amount_buy) as total
    FROM agent_transactions t
    WHERE ${topupWhere.join(' AND ')}
  `).get(...topupParams);

  const safeCashiers = withoutPassword(isAdmin
    ? allCashiers
    : selectedCashier
      ? [selectedCashier]
      : []);

  res.render('admin/cashier_reports', {
    title: 'Laporan Kasir',
    company: company(),
    activePage: 'cashiers_reports',
    cashiers: safeCashiers,
    cashierId: cashierId || '',
    dateFrom,
    dateTo,
    cashierLocked: Boolean(isCashier && !isAdmin),
    paidByExact: paidByExact || '',
    rows,
    summary: {
      count: Number(invSumRow?.cnt || 0) + Number(topupSumRow?.cnt || 0),
      total: Number(invSumRow?.total || 0) + Number(topupSumRow?.total || 0),
      invoice_count: Number(invSumRow?.cnt || 0),
      invoice_total: Number(invSumRow?.total || 0),
      topup_count: Number(topupSumRow?.cnt || 0),
      topup_total: Number(topupSumRow?.total || 0)
    },
    msg: flashMsg(req)
  });
});

// --- AGENT MANAGEMENT ---
router.get('/agents', requireAdminSession, requireSidebarMenuAccess('agents'), (req, res) => {
  // Password seller tampil penuh khusus admin login (Imam
  // 2026-12-22); kasir tidak melihat kolomnya dan export tidak
  // membawa password. Salin tetap lewat endpoint teraudit.
  // Tampil PENUH khusus admin (Imam 2026-12-23): password_display
  // hanya ada pada sesi isAdmin (helper di atas); kasir tidak
  // menerima nilainya. Salin tetap lewat endpoint teraudit.
  const agents = withAdminPasswordDisplay(agentSvc.getAllAgents(), req);
  const routers = withoutPassword(mikrotikService.getAllRouters());
  res.render('admin/agents', {
    title: 'Seller Voucher',
    company: company(),
    activePage: 'agents',
    agents,
    routers,
    msg: flashMsg(req)
  });
});

router.post('/agents', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    agentSvc.createAgent(req.body);
    req.session._msg = { type: 'success', text: 'Agent berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/agents');
});

router.post('/agents/:id/update', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    agentSvc.updateAgent(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data agent diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/agents');
});

router.post('/agents/:id/delete', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    agentSvc.deleteAgent(req.params.id);
    req.session._msg = { type: 'success', text: 'Agent berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/agents');
});

// Lihat/salin password seller: KHUSUS admin login (bukan kasir,
// bukan seller lain, bukan API key, bukan publik/export). Nilai
// tidak pernah ditanam di HTML; tiap lihat/salin dicatat audit log
// tanpa mencatat passwordnya. Hash lama tidak bisa dibaca: jujur
// minta reset lewat modal Ubah Seller Voucher.
router.post('/agents/:id/password/reveal', express.json(), (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  res.set('Pragma', 'no-cache');
  if (!req.session?.isAdmin) {
    return res.status(403).json({ success: false,
      error: 'Hanya Admin login yang dapat melihat password Seller Voucher.' });
  }
  if (req.get('x-gobes-admin-action') !== 'reveal-seller-password') {
    return res.status(403).json({ success: false, error: 'Permintaan tidak valid.' });
  }
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) {
        return res.status(403).json({ success: false, error: 'Permintaan lintas situs ditolak.' });
      }
    } catch (_) {
      return res.status(403).json({ success: false, error: 'Permintaan tidak valid.' });
    }
  }
  const agent = agentSvc.getAgentById(Number(req.params.id) || 0);
  const purpose = ['view', 'copy', 'modal-view', 'modal-copy'].includes(req.body?.purpose)
    ? req.body.purpose : 'view';
  const { revealSellerPassword } = require('../utils/sellerPasswordReveal');
  const result = revealSellerPassword(agent);
  try {
    auditSvc.logAuditTrail({
      action: result.ok ? 'REVEAL_SELLER_PASSWORD' : 'REVEAL_SELLER_PASSWORD_FAILED',
      entity_type: 'agent',
      entity_id: agent ? String(agent.id) : String(req.params.id || ''),
      actor_type: 'admin',
      actor_id: String(req.session.adminUser || 'admin').slice(0, 80),
      actor_name: String(req.session.adminUser || 'Admin').slice(0, 80),
      details: {
        seller_name: agent ? agent.name : null,
        seller_username: agent ? agent.username : null,
        purpose,
        result: result.ok ? 'revealed' : result.code
        // password TIDAK dicatat
      },
      ip_address: req.ip || req.connection?.remoteAddress || null,
      user_agent: String(req.get?.('user-agent') || '').slice(0, 300) || null
    });
  } catch (_) {}
  if (!result.ok) {
    return res.status(result.code === 'NOT_FOUND' ? 404 : 409)
      .json({ success: false, code: result.code, error: result.error });
  }
  return res.json({ success: true, username: result.username, password: result.password });
});

router.post('/agents/:id/topup', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const amount = Number(req.body.amount || 0);
    const note = String(req.body.note || '').trim();
    const actorName = req.session?.isCashier ? resolvePaidByName(req, 'Kasir') : (req.session.adminUser || 'Admin');
    agentSvc.topupAgent(req.params.id, amount, note, actorName);
    req.session._msg = { type: 'success', text: 'Topup saldo berhasil.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal topup: ' + e.message };
  }
  res.redirect('/admin/agents');
});

// Laporan omzet voucher ala Mikhmon: report keseluruhan + halaman
// khusus detail seller. Dropdown nama seller langsung diarahkan ke
// /admin/agents/reports/seller/:id. Anti dobel comment seller
// fisik/generate ada di buildVoucherSalesReport.
async function renderVoucherSalesReport(req, res, agentId) {
  const agents = withoutPassword(agentSvc.getAllAgents());
  const seller = agentId
    ? agents.find(a => Number(a.id) === Number(agentId)) : null;
  if (agentId && !seller) {
    req.session._msg = { type: 'error', text: 'Seller Voucher tidak ditemukan.' };
    return res.redirect('/admin/agents/reports');
  }
  const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
  const day = Number(req.query.day) > 0 ? Math.min(31, Number(req.query.day)) : null;
  let report = null;
  try {
    report = await require('../services/voucherOmzetService').getVoucherSalesReport({
      year, month, day, agentId: agentId || null,
      source: agentId ? null : (req.query.source || null),
      q: req.query.q || '', page: req.query.page, pageSize: req.query.pageSize
    });
  } catch (e) {
    report = { year, month, day, agentId: agentId || null, source: null, q: '',
      reportAvailable: false, partial: true,
      partialLabel: 'laporan omzet voucher belum terbaca',
      reportError: e.message, total: null, filteredTotal: null,
      reconciliation: null, unmatched: [],
      bySeller: [], bySource: [], byProfile: [], rows: [],
      page: 1, pageSize: 10, totalPages: 1, filteredCount: 0,
      duplicatesRecorded: 0, sourceLabels: {} };
  }
  // Riwayat transaksi saldo seller mengikuti filter yang sama:
  // seller + hari/bulan/tahun + cari. Filter sumber selain
  // seller buat sendiri tidak punya riwayat saldo seller.
  const txFrom = day
    ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    : `${year}-${String(month).padStart(2, '0')}-01`;
  const txToDate = day
    ? new Date(Date.UTC(year, month - 1, day + 1))
    : new Date(Date.UTC(year, month, 1));
  const txTo = txToDate.toISOString().slice(0, 10);
  const sourceFilter = agentId ? null : (req.query.source || null);
  // Lingkup router voucher report yang sama untuk voucher_sale
  // riwayat: Buat Sendiri report = voucher_sale riwayat persis.
  const txRouterId = report && Array.isArray(report.routers)
    && report.routers.length === 1 ? report.routers[0].id : null;
  const emptyTxSummary = { count: 0, voucherCount: 0, voucherBuy: 0,
    voucherSell: 0, voucherFee: 0, totalBuy: 0, totalSell: 0, totalFee: 0,
    topupCount: 0, topupAmount: 0, invoiceCount: 0, invoiceBuy: 0,
    invoiceAmount: 0, invoiceFee: 0, otherCount: 0, otherDelta: 0 };
  const txRows = sourceFilter && sourceFilter !== 'seller-generate'
    ? []
    : agentSvc.listAgentTransactions({
      agentId: agentId || null, limit: 1000,
      dateFrom: txFrom, dateTo: txTo, q: req.query.q || '',
      routerId: txRouterId,
      type: sourceFilter === 'seller-generate' ? 'voucher_sale' : null
    });
  const txSummary = sourceFilter && sourceFilter !== 'seller-generate'
    ? emptyTxSummary
    : agentSvc.summarizeAgentTransactions({
      agentId: agentId || null, dateFrom: txFrom, dateTo: txTo,
      q: req.query.q || '', routerId: txRouterId,
      type: sourceFilter === 'seller-generate' ? 'voucher_sale' : null
    });
  // ISI SALDO periode selalu dihitung eksplisit walau filter sumber
  // mengeluarkannya dari riwayat tampil: tidak boleh tampak hilang/Rp0
  // seolah tidak ada. q kode voucher tidak menyaring isi saldo periode.
  const txPeriodSummary = agentSvc.summarizeAgentTransactions({
    agentId: agentId || null, dateFrom: txFrom, dateTo: txTo,
    q: '', routerId: txRouterId, type: null
  });
  // Halaman ini restrictToAdmin: kode + password voucher tampil
  // penuh untuk admin login (Imam 2026-12-22), tidak disensor.
  const txs = txRows.map((tx) => ({ ...tx }));
  const years = [];
  for (let y = nowParts.year; y >= nowParts.year - 3; y--) years.push(y);
  if (!years.includes(year)) years.push(year);
  res.render('admin/agent_reports', {
    title: seller ? `Laporan Seller ${seller.name}` : 'Laporan Omzet Voucher',
    company: company(),
    activePage: 'agents_reports',
    agents, agentId: agentId || null, seller, report, years,
    monthNames: ['Januari','Februari','Maret','April','Mei','Juni','Juli',
      'Agustus','September','Oktober','November','Desember'],
    txs, txSummary, txPeriodSummary, sourceFilter,
    msg: flashMsg(req)
  });
}

router.get('/agents/reports', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  // Tautan lama ?agentId= diarahkan ke halaman khusus detail seller.
  const legacyAgentId = Number(req.query.agentId) > 0 ? Number(req.query.agentId) : null;
  if (legacyAgentId) {
    const params = new URLSearchParams();
    for (const key of ['day', 'month', 'year', 'q']) {
      if (req.query[key]) params.set(key, req.query[key]);
    }
    const qs = params.toString();
    return res.redirect(`/admin/agents/reports/seller/${legacyAgentId}${qs ? '?' + qs : ''}`);
  }
  return renderVoucherSalesReport(req, res, null);
});

router.get('/agents/reports/seller/:id', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  return renderVoucherSalesReport(req, res, Number(req.params.id) || null);
});

// Cetak SELURUH baris terfilter (bukan 100 baris halaman layar).
router.get('/agents/reports/print', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  const agents = withoutPassword(agentSvc.getAllAgents());
  const agentId = Number(req.query.agentId) > 0 ? Number(req.query.agentId) : null;
  const seller = agentId ? agents.find(a => Number(a.id) === agentId) : null;
  if (agentId && !seller) {
    req.session._msg = { type: 'error', text: 'Seller Voucher tidak ditemukan.' };
    return res.redirect('/admin/agents/reports');
  }
  const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
  const day = Number(req.query.day) > 0 ? Math.min(31, Number(req.query.day)) : null;
  const report = await require('../services/voucherOmzetService').getVoucherSalesReport({
    year, month, day, agentId,
    source: agentId ? null : (req.query.source || null),
    q: req.query.q || '', page: 1, pageSize: 1000
  });
  res.render('admin/agent_reports_print', {
    title: seller ? `Laporan Seller ${seller.name}` : 'Laporan Omzet Voucher',
    company: company(), seller, report,
    monthNames: ['Januari','Februari','Maret','April','Mei','Juni','Juli',
      'Agustus','September','Oktober','November','Desember']
  });
});

router.get('/agents/reports.csv', requireAdminSession, requireSidebarMenuAccess('agents_reports'), restrictToAdmin, async (req, res) => {
  const nowParts = require('../utils/voucherSourceSummary').jakartaParts(new Date());
  const year = Math.min(2100, Math.max(2000, Number(req.query.year) || nowParts.year));
  const month = Math.min(12, Math.max(1, Number(req.query.month) || nowParts.month));
  const day = Number(req.query.day) > 0 ? Math.min(31, Number(req.query.day)) : null;
  const agentId = Number(req.query.agentId) > 0 ? Number(req.query.agentId) : null;
  const report = await require('../services/voucherOmzetService').getVoucherSalesReport({
    year, month, day, agentId,
    source: agentId ? null : (req.query.source || null),
    q: req.query.q || '', page: 1, pageSize: 1000
  });
  const cell = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  let csv = 'No,Tanggal,Jam,Username,Profil,Seller,Sumber,Comment,Harga\n';
  (report.allFilteredRows || []).forEach((r, i) => {
    csv += [i + 1, r.date, r.time, r.username, r.profile, r.agentName || '',
      (report.sourceLabels || {})[r.source] || r.source, r.comment,
      r.amountKnown ? r.amount : ''].map(cell).join(',') + '\n';
  });
  csv += ['', '', '', '', '', '', '', (req.query.source || req.query.q) ? 'SUBTOTAL SESUAI FILTER' : 'TOTAL',
    report.filteredTotal ? report.filteredTotal.amount : ''].map(cell).join(',') + '\n';
  const rec = report.reconciliation;
  if (rec && rec.reportAvailable && !agentId) {
    const line = (label, count, amount) => {
      csv += ['', '', '', '', '', '', '', label,
        amount === null || amount === undefined ? '' : amount].map(cell).join(',')
        + ` # ${count} transaksi\n`;
    };
    csv += '\nREKONSILIASI BILLING VS MIKHMON (periode, sebelum filter sumber/cari)\n';
    line('Total Mikhmon mentah', rec.mikhmonRawCount, rec.mikhmonRawAmount);
    line('Duplikat script persis dikeluarkan', rec.duplicatesReport, -rec.duplicatesReportAmount);
    line('Selisih harga jual tercatat vs harga profil', rec.priceDifferenceCount, rec.priceDifference);
    line('Tercatat periode ini belum teraktivasi periode ini', rec.recordedUnmatchedCount, rec.recordedUnmatchedAmount);
    line('Aktivasi tercatat di luar periode', rec.matchedOutsidePeriodCount, -rec.matchedOutsidePeriodAmount);
    line('Total Billing', rec.billingCount, rec.billingAmount);
    line('Sisa belum jelas (wajib 0)', 0, rec.residual);
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="laporan-omzet-voucher-${year}-${String(month).padStart(2, '0')}.csv"`);
  res.send('\uFEFF' + csv);
});

// Middleware auth khusus JSON API Agen
function requireAdminForAgentApi(req, res, next) {
  if (req.session?.isAdmin) return next();
  const adminKey = getSetting('admin_api_key', '');
  const providedKey = req.headers['x-admin-key'];
  if (adminKey && providedKey === adminKey) return next();
  return res.status(403).json({ success: false, error: 'Akses ditolak: Hanya Admin yang dapat mengelola harga Seller Voucher.' });
}

router.get('/api/agents/:id/prices', requireAdminForAgentApi, (req, res) => {
  try {
    const agentId = Number(req.params.id);
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Seller Voucher tidak ditemukan' });
    }
    const rows = agentSvc.getAgentPrices(agentId, { includeInactive: true });
    res.json({
      success: true,
      agent: {
        id: agent.id,
        name: agent.name,
        username: agent.username,
        phone: agent.phone,
        balance: agent.balance,
        billing_fee: agent.billing_fee,
        router_id: agent.router_id,
        router_name: agent.router_name
      },
      prices: (rows || []).map(r => ({ ...r, validity_label: formatVoucherValidity(r.validity), duration_mismatch: r.duration_mismatch || voucherNameDurationMismatch(r.profile_name, r.validity) }))
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/api/agents/:id/prices', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = Number(req.params.id);
    const result = agentSvc.upsertAgentHotspotPrice(agentId, req.body);
    res.json({ success: true, message: 'Harga paket berhasil disimpan', result });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/api/agents/:id/prices/batch', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = Number(req.params.id);
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Seller Voucher tidak ditemukan' });
    }

    const { billing_fee, items } = req.body || {};

    if (billing_fee !== undefined && billing_fee !== null && billing_fee !== '') {
      const feeNum = Math.max(0, Number(billing_fee) || 0);
      agentSvc.updateAgent(agentId, { billing_fee: feeNum });
    }

    let updatedCount = 0;
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!item || !item.profile_name) continue;
        agentSvc.upsertAgentHotspotPrice(agentId, item);
        updatedCount++;
      }
    }

    const updatedAgent = agentSvc.getAgentById(agentId);
    const updatedPrices = agentSvc.getAgentPrices(agentId, { includeInactive: true });

    res.json({
      success: true,
      message: 'Semua pengaturan harga dan fee agen berhasil disimpan',
      updatedCount,
      agent: withoutPassword([updatedAgent])[0],
      prices: updatedPrices
    });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/api/agents/:id/prices/reset', requireAdminForAgentApi, express.json(), (req, res) => {
  try {
    const agentId = Number(req.params.id);
    const agent = agentSvc.getAgentById(agentId);
    if (!agent) {
      return res.status(404).json({ success: false, error: 'Seller Voucher tidak ditemukan' });
    }

    agentSvc.resetAgentHotspotPrices(agentId);
    const updatedPrices = agentSvc.getAgentPrices(agentId, { includeInactive: true });

    res.json({
      success: true,
      message: 'Harga voucher hotspot agen berhasil dikembalikan ke master default',
      prices: updatedPrices
    });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/api/agents/:id/prices/:priceId/delete', requireAdminForAgentApi, (req, res) => {
  try {
    const agentId = Number(req.params.id);
    const priceId = Number(req.params.priceId);
    const result = agentSvc.deleteAgentHotspotPrice(agentId, priceId);
    res.json({ success: true, message: 'Kustomisasi harga berhasil dihapus', result });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ─── DASHBOARD ─────────────────────────────────────────────────────────────
router.get('/', requireAdminSession, requireSidebarMenuAccess('dashboard'), async (req, res) => {
  try {
    const settings = getSettings(); // Get current settings
    // Satu snapshot bersama Dashboard/NOC/APK (billing, pelanggan,
    // keuangan, voucher): angka + label sebagian voucher sama
    // persis antar permukaan, id/waktu snapshot ikut terkirim.
    const snapshot = await require('../services/dashboardSnapshotService')
      .getDashboardSnapshot();
    const billing = snapshot.billing;
    const custStats = snapshot.custStats;
    const dashboardFinance = snapshot.finance;
    res.render('admin/dashboard', {
      title: 'Dashboard', company: company(), version: '2.0.0',
      activePage: 'dashboard', billing, custStats, settings, dashboardFinance,
      dashboardSnapshot: { id: snapshot.id, generatedAt: snapshot.generatedAt, voucher: snapshot.voucher }
    });
  } catch (e) {
    logger.error('Admin dashboard error:', e);
    res.status(500).send('Error loading dashboard: ' + e.message);
  }
});

// ─── DEVICE ROUTES (existing) ───────────────────────────────────────────────
router.get('/devices', requireAdminSession, (req, res) => {
  const settings = getSettings();
  res.render('admin/dashboard', { title: 'Monitoring ONU', company: company(), version: '2.0.0', activePage: 'devices', billing: null, custStats: null, settings });
});

router.get('/bulk', requireAdminSession, (req, res) => {
  const settings = getSettings();
  res.render('admin/dashboard', { title: 'Konfigurasi Massal', company: company(), version: '2.0.0', activePage: 'bulk', billing: null, custStats: null, settings });
});

// ─── ONU MODEM STICKER PRINT ───────────────────────────────────────────────
router.get('/onu-stickers', requireAdminSession, requireSidebarMenuAccess('onu_stickers'), async (req, res) => {
  try {
    const settings = getSettings();
    const mode = req.query.mode === 'customers' ? 'customers' : 'blank';
    const count = Math.max(1, Math.min(100, Number(req.query.count || 10)));
    const searchQuery = String(req.query.q || '').trim();
    const csPhone = req.query.cs_phone || settings.company_phone || settings.company_whatsapp || '08xxxxxxxxxx';
    const serverBaseUrl = `${req.protocol}://${req.get('host')}`;

    const routers = mikrotikService.getAllRouters();
    const selectedRouterId = explicitPageRouterId(req, routers);
    let stickers = [];

    if (mode === 'blank') {
      const qrPayload = `${serverBaseUrl}/app/connect`;
      const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
        margin: 1,
        width: 250,
        errorCorrectionLevel: 'M'
      });

      for (let i = 0; i < count; i++) {
        stickers.push({
          name: '',
          id_display: '',
          package_name: '',
          qrCodeDataUrl
        });
      }
    } else {
      const customers = customerSvc.getAllCustomers(searchQuery, selectedRouterId, 'active');
      const targetCusts = (customers || []).slice(0, 100);

      for (const c of targetCusts) {
        const qrPayload = `${serverBaseUrl}/app/connect?cid=${encodeURIComponent(c.pppoe_username || c.id)}`;
        const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
          margin: 1,
          width: 250,
          errorCorrectionLevel: 'M'
        });

        stickers.push({
          name: c.name,
          id_display: `${c.pppoe_username || ('ID:' + c.id)}`,
          package_name: c.package_name || 'Reguler',
          qrCodeDataUrl
        });
      }
    }

    res.render('admin/onu_stickers', {
      company: company(),
      companyLogo: settings.company_logo || '',
      csPhone,
      mode,
      count,
      searchQuery,
      selectedRouterId,
      sidebarSelectedRouterId: selectedRouterId,
      sidebarRouterPage: '/admin/onu-stickers',
      routers,
      stickers
    });
  } catch (e) {
    logger.error(`[ONU Stickers] Error: ${e.message}`);
    res.status(500).send(`Gagal memuat stiker: ${e.message}`);
  }
});

router.get('/customers/:id/sticker-onu', requireAdminSession, async (req, res) => {
  try {
    const settings = getSettings();
    const customer = customerSvc.getCustomerById(req.params.id);
    if (!customer) return res.status(404).send('Pelanggan tidak ditemukan');

    const csPhone = settings.company_phone || settings.company_whatsapp || '08xxxxxxxxxx';
    const serverBaseUrl = `${req.protocol}://${req.get('host')}`;

    const qrPayload = `${serverBaseUrl}/app/connect?cid=${encodeURIComponent(customer.pppoe_username || customer.id)}`;
    const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
      margin: 1,
      width: 250,
      errorCorrectionLevel: 'M'
    });

    const stickers = [{
      name: customer.name,
      id_display: `${customer.pppoe_username || ('ID:' + customer.id)}`,
      package_name: customer.package_name || 'Reguler',
      qrCodeDataUrl
    }];

    res.render('admin/onu_stickers', {
      company: company(),
      companyLogo: settings.company_logo || '',
      csPhone,
      mode: 'customers',
      count: 1,
      searchQuery: '',
      selectedRouterId: null,
      routers: [],
      stickers
    });
  } catch (e) {
    res.status(500).send(`Gagal memuat stiker: ${e.message}`);
  }
});

// ─── CUSTOMERS ─────────────────────────────────────────────────────────────
// Pencarian pelanggan global Ctrl+K: SELECT sempit, tanpa NIK/password/WA penuh.
router.get('/api/global-search', requireAdminSession, requireSidebarMenuAccess('customers'), (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) return res.json({ customers: [] });
  const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
  try {
    const customers = db.prepare(`
      SELECT id, name, phone, pppoe_username, area, status FROM customers
      WHERE name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\'
      ORDER BY name ASC LIMIT 8`).all(like, like, like)
      .map((c) => ({ id: c.id, name: c.name, phoneMasked: c.phone ? String(c.phone).replace(/(\d{4})\d+(\d{3})$/, '$1•••$2') : '', pppoe: c.pppoe_username || '', area: c.area || '', status: c.status || '' }));
    res.json({ customers });
  } catch (_) { res.json({ customers: [] }); }
});
router.get('/customers', requireAdminSession, requireSidebarMenuAccess('customers'), async (req, res) => {
  const { search = '', status: filterStatus = '', area: filterArea = '' } = req.query;
  // Hanya field aman ke HTML: password router & community/password OLT
  // tidak pernah ditanam (routers-data JSON / dropdown).
  const routers = mikrotikService.getAllRouters().map((r) => ({
    id: r.id, name: r.name, host: r.host, is_active: r.is_active
  }));
  const selectedRouterId = explicitPageRouterId(req, routers);
  const customers = withAdminPasswordDisplay(
    customerSvc.getAllCustomers(search, selectedRouterId, filterStatus, filterArea),
    req, ['pppoe_password', 'hotspot_password']);
  const stats = customerSvc.getCustomerStats();
  const packages = customerSvc.getAllPackages(selectedRouterId);
  const olts = oltSvc.getAllOlts().map((o) => ({ id: o.id, name: o.name, brand: o.brand }));
  const odps = odpSvc.getAllOdps();
  const collectors = withoutPassword(adminSvc.getAllCollectors());
  const areas = customerSvc.getAllCustomerAreas();
  const masterAreas = areaSvc.getAllAreas();

  let activeSessionsMap = new Map();
  try {
    activeSessionsMap = await mikrotikService.getAllActiveSessionsMap();
  } catch (e) {
    logger.warn('[Customers] Failed to fetch active sessions map:', e.message);
  }

  res.render('admin/customers', {
    title: 'Data Pelanggan', company: company(), activePage: 'customers',
    customers, stats, packages, routers, olts, odps, collectors, areas, masterAreas, activeSessionsMap, search, filterStatus, filterArea, selectedRouterId,
    sidebarSelectedRouterId: selectedRouterId, sidebarRouterPage: '/admin/customers', msg: flashMsg(req),
    settings: { radius_enabled: getSetting('radius_enabled', '0') }
  });
});

router.post('/customers', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const connectionType = String(req.body.connection_type || 'pppoe').trim().toLowerCase() || 'pppoe';
    req.body.connection_type = connectionType;

    if (connectionType !== 'pppoe') req.body.pppoe_username = '';
    if (connectionType !== 'static') req.body.static_ip = '';
    if (connectionType !== 'hotspot') {
      req.body.hotspot_username = '';
      req.body.hotspot_password = '';
      req.body.hotspot_profile = '';
    }

    const multiRouterMode = getSetting('multi_router_mode', 'disabled') === 'active';
    const defaultRouterId = multiRouterMode ? null : getSetting('default_router_id', null);

    if (connectionType === 'pppoe') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.pppoe_username || '').trim();
      const password = String(req.body.pppoe_password || '').trim();
      const remoteAddress = String(req.body.pppoe_remote_address || '').trim();
      
      req.body.pppoe_username = username;
      req.body.pppoe_password = password;
      req.body.pppoe_remote_address = remoteAddress;
      
      if (!username) throw new Error('PPPoE Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi PPPoE (fungsi isolir & profile management membutuhkan router)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(effectiveRouterId, username);
      if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

      // Only validate against MikroTik if password is not provided (meaning it's from MikroTik list)
      if (!password) {
        let conn = null;
        try {
          conn = await mikrotikService.getConnection(effectiveRouterId);
          const results = await conn.client.menu('/ppp/secret')
            .where('service', 'pppoe')
            .where('name', username)
            .get();
          if (!Array.isArray(results) || results.length === 0) throw new Error('PPPoE Username tidak ditemukan di MikroTik');
        } finally {
          if (conn && conn.api) conn.api.close();
        }
      }
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'static') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const staticIp = String(req.body.static_ip || '').trim();
      req.body.static_ip = staticIp;
      if (!staticIp) throw new Error('Static IP tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Static IP (untuk management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND static_ip = ? LIMIT 1').get(effectiveRouterId, staticIp);
      if (existing) throw new Error(`Static IP sudah dipakai pelanggan lain: ${existing.name}`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'hotspot') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.hotspot_username || '').trim();
      req.body.hotspot_username = username;
      if (!username) throw new Error('Hotspot Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Hotspot (untuk user management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND hotspot_username = ? LIMIT 1').get(effectiveRouterId, username);
      if (existing) throw new Error(`Hotspot Username sudah dipakai pelanggan lain: ${existing.name}`);

      const password = String(req.body.hotspot_password || '').trim() || username;
      req.body.hotspot_password = password;

      let profile = String(req.body.hotspot_profile || '').trim();
      if (!profile && req.body.package_id) {
        const pkg = customerSvc.getPackageById(req.body.package_id);
        if (pkg) profile = String(pkg.name || '').trim();
      }
      req.body.hotspot_profile = profile;
      if (!profile) throw new Error('Hotspot User Profile tidak boleh kosong');

      const profs = await mikrotikService.getHotspotUserProfiles(effectiveRouterId);
      const ok = Array.isArray(profs) && profs.some(p => String(p?.name || '').trim() === profile);
      if (!ok) throw new Error(`Hotspot User Profile "${profile}" tidak ditemukan di MikroTik`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    const radiusEnabled = getSetting('radius_enabled', '0') === '1';
    // Ketika RADIUS offline, paksa is_radius = 0 (MikroTik mode) agar secret SELALU dibuat ke MikroTik
    const isRadius = radiusEnabled ? (req.body.is_radius !== undefined ? (Number(req.body.is_radius) === 1 ? 1 : 0) : 0) : 0;
    req.body.is_radius = isRadius;

    customerSvc.createCustomer(req.body);
    
    // ========================================================================
    // SYNC KE MIKROTIK - PENTING: SECRET TIDAK PERNAH DIHAPUS!
    // ========================================================================
    // Logika:
    // - Jika RADIUS OFFLINE: SELALU create/update secret ke MikroTik
    // - Jika RADIUS AKTIF tapi is_radius=0: Hybrid mode, tetap ke MikroTik
    // - Jika RADIUS AKTIF dan is_radius=1: Full RADIUS mode, skip MikroTik
    // 
    // CATATAN: Kode ini TIDAK PERNAH menghapus secret dari MikroTik!
    //          Hanya CREATE (jika belum ada) atau UPDATE PROFILE (jika sudah ada)
    // ========================================================================
    const shouldSyncToMikrotik = !radiusEnabled || !isRadius;
    if (connectionType === 'pppoe' && req.body.pppoe_username && shouldSyncToMikrotik) {
      const password = String(req.body.pppoe_password || '').trim();
      const remoteAddress = String(req.body.pppoe_remote_address || '').trim();
      
      // If manual input (password provided), create PPPoE secret in MikroTik
      if (password) {
        let targetProfile = '';
        if (req.body.status === 'suspended') {
          targetProfile = req.body.isolir_profile || 'isolir';
        } else if (req.body.package_id) {
          const pkg = customerSvc.getPackageById(req.body.package_id);
          if (pkg) targetProfile = pkg.name;
        }
        
        if (targetProfile) {
          try {
            await mikrotikService.createPppoeSecret({
              username: req.body.pppoe_username,
              password: password,
              profile: targetProfile,
              remoteAddress: remoteAddress,
              routerId: req.body.router_id
            });
            logger.info(`[Add Customer] Created PPPoE secret "${req.body.pppoe_username}" in MikroTik (RADIUS ${radiusEnabled ? 'ON' : 'OFF'})`);
          } catch (mErr) {
            logger.error('Mikrotik create PPPoE secret error:', mErr);
          }
        }
      } else {
        // If from MikroTik list (no password input), just update profile
        let targetProfile = '';
        if (req.body.status === 'suspended') {
          targetProfile = req.body.isolir_profile || 'isolir';
        } else if (req.body.package_id) {
          const pkg = customerSvc.getPackageById(req.body.package_id);
          if (pkg) targetProfile = pkg.name;
        }
        if (targetProfile) {
          try {
            await mikrotikService.setPppoeProfile(req.body.pppoe_username, targetProfile, req.body.router_id);
            logger.info(`[Add Customer] Updated PPPoE profile for "${req.body.pppoe_username}" to "${targetProfile}"`);
          } catch (mErr) {
            logger.error('Mikrotik sync error (create):', mErr);
          }
        }
      }
    }
    if (connectionType === 'hotspot' && req.body.hotspot_username) {
      const disabled = String(req.body.status || 'active').toLowerCase() !== 'active';
      try {
        await mikrotikService.upsertHotspotUser({
          username: String(req.body.hotspot_username || '').trim(),
          password: String(req.body.hotspot_password || '').trim(),
          profile: String(req.body.hotspot_profile || '').trim(),
          macAddress: String(req.body.mac_address || '').trim(),
          disabled
        }, req.body.router_id ? Number(req.body.router_id) : null);
      } catch (mErr) {
        console.error('Mikrotik sync error (create hotspot):', mErr);
      }
    }

    req.session._msg = { type: 'success', text: `Pelanggan "${req.body.name}" berhasil ditambahkan.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambahkan pelanggan: ' + e.message };
  }
  res.redirect('/admin/customers');
});

router.post('/customers/:id/update', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const customerId = Number(req.params.id);
    const connectionType = String(req.body.connection_type || 'pppoe').trim().toLowerCase() || 'pppoe';
    req.body.connection_type = connectionType;

    if (connectionType !== 'pppoe') req.body.pppoe_username = '';
    if (connectionType !== 'static') req.body.static_ip = '';
    if (connectionType !== 'hotspot') {
      req.body.hotspot_username = '';
      req.body.hotspot_password = '';
      req.body.hotspot_profile = '';
    }

    const multiRouterMode = getSetting('multi_router_mode', 'disabled') === 'active';
    const defaultRouterId = multiRouterMode ? null : getSetting('default_router_id', null);

    if (connectionType === 'pppoe') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.pppoe_username || '').trim();
      req.body.pppoe_username = username;
      if (!username) throw new Error('PPPoE Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi PPPoE (fungsi isolir & profile management membutuhkan router)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? AND id != ? LIMIT 1').get(effectiveRouterId, username, customerId);
      if (existing) throw new Error(`PPPoE Username sudah dipakai pelanggan lain: ${existing.name}`);

      let conn = null;
      try {
        conn = await mikrotikService.getConnection(effectiveRouterId);
        const results = await conn.client.menu('/ppp/secret')
          .where('service', 'pppoe')
          .where('name', username)
          .get();
        if (!Array.isArray(results) || results.length === 0) throw new Error('PPPoE Username tidak ditemukan di MikroTik');
      } finally {
        if (conn && conn.api) conn.api.close();
      }
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'static') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const staticIp = String(req.body.static_ip || '').trim();
      req.body.static_ip = staticIp;
      if (!staticIp) throw new Error('Static IP tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Static IP (untuk management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND static_ip = ? AND id != ? LIMIT 1').get(effectiveRouterId, staticIp, customerId);
      if (existing) throw new Error(`Static IP sudah dipakai pelanggan lain: ${existing.name}`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    if (connectionType === 'hotspot') {
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const username = String(req.body.hotspot_username || '').trim();
      req.body.hotspot_username = username;
      if (!username) throw new Error('Hotspot Username tidak boleh kosong');
      
      // Router validation - required only if multi-router mode is active
      const effectiveRouterId = multiRouterMode ? routerId : (routerId || customerSvc.getEffectiveRouterId(null));
      if (!effectiveRouterId || effectiveRouterId <= 0) {
        if (multiRouterMode) {
          throw new Error('Router MikroTik WAJIB dipilih untuk koneksi Hotspot (untuk user management & isolir)');
        } else {
          throw new Error('Router MikroTik tidak tersedia. Pastikan ada minimal 1 router aktif yang di-setting atau set default router di halaman Pengaturan');
        }
      }
      
      const existing = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND hotspot_username = ? AND id != ? LIMIT 1').get(effectiveRouterId, username, customerId);
      if (existing) throw new Error(`Hotspot Username sudah dipakai pelanggan lain: ${existing.name}`);

      const password = String(req.body.hotspot_password || '').trim();
      req.body.hotspot_password = password; // kosong diputuskan di bawah (tetap / = username baru)

      let profile = String(req.body.hotspot_profile || '').trim();
      if (!profile && req.body.package_id) {
        const pkg = customerSvc.getPackageById(req.body.package_id);
        if (pkg) profile = String(pkg.name || '').trim();
      }
      req.body.hotspot_profile = profile;
      if (!profile) throw new Error('Hotspot User Profile tidak boleh kosong');

      const profs = await mikrotikService.getHotspotUserProfiles(effectiveRouterId);
      const ok = Array.isArray(profs) && profs.some(p => String(p?.name || '').trim() === profile);
      if (!ok) throw new Error(`Hotspot User Profile "${profile}" tidak ditemukan di MikroTik`);
      
      // Set effective router ID
      req.body.router_id = effectiveRouterId;
    }

    const radiusEnabled = getSetting('radius_enabled', '0') === '1';
    // Ketika RADIUS offline, paksa is_radius = 0 (MikroTik mode) agar secret SELALU ada di MikroTik
    const isRadius = radiusEnabled ? (req.body.is_radius !== undefined ? (Number(req.body.is_radius) === 1 ? 1 : 0) : 0) : 0;
    req.body.is_radius = isRadius;

    // Get old customer data to detect username changes
    const oldCustomer = customerSvc.getCustomerById(customerId);
    // Password tidak ditanam di halaman edit: kosong = tetap pakai tersimpan.
    // Hotspot: username berubah + password kosong = sama dengan username baru
    // (perilaku lama), username sama + kosong = password lama dipertahankan.
    {
      const oldCustForSecret = oldCustomer;
      if (connectionType === 'pppoe' && !String(req.body.pppoe_password || '').trim()) {
        req.body.pppoe_password = oldCustForSecret ? (oldCustForSecret.pppoe_password || '') : '';
      }
      if (connectionType === 'hotspot' && !String(req.body.hotspot_password || '').trim()) {
        const oldHotspotUsername = oldCustForSecret ? String(oldCustForSecret.hotspot_username || '').trim() : '';
        req.body.hotspot_password = (oldHotspotUsername && oldHotspotUsername === String(req.body.hotspot_username || '').trim())
          ? (oldCustForSecret.hotspot_password || oldHotspotUsername)
          : String(req.body.hotspot_username || '').trim();
      }
    }

    customerSvc.updateCustomer(req.params.id, req.body);
    
    // ========================================================================
    // SYNC KE MIKROTIK SAAT EDIT - PENTING: SECRET TIDAK PERNAH DIHAPUS!
    // ========================================================================
    // Logika:
    // - Jika RADIUS OFFLINE: SELALU sync ke MikroTik
    // - Jika RADIUS AKTIF tapi is_radius=0: Hybrid mode, tetap sync ke MikroTik  
    // - Jika RADIUS AKTIF dan is_radius=1: Full RADIUS mode, skip MikroTik
    //
    // Proses:
    // 1. Cek apakah secret sudah ada di MikroTik
    // 2. Jika sudah ada: UPDATE PROFILE saja (TIDAK HAPUS!)
    // 3. Jika belum ada: CREATE secret baru (jika ada password)
    // 
    // CATATAN: Kode ini TIDAK PERNAH menghapus secret dari MikroTik!
    // ========================================================================
    const shouldSyncToMikrotik = !radiusEnabled || !isRadius;
    if (connectionType === 'pppoe' && req.body.pppoe_username && shouldSyncToMikrotik) {
      try {
        const newUsername = String(req.body.pppoe_username || '').trim();
        const newPassword = String(req.body.pppoe_password || '').trim();
        const remoteAddress = String(req.body.pppoe_remote_address || '').trim();
        
        let targetProfile = '';
        if (req.body.status === 'suspended') {
          targetProfile = req.body.isolir_profile || 'isolir';
        } else if (req.body.package_id) {
          const pkg = customerSvc.getPackageById(req.body.package_id);
          if (pkg) targetProfile = pkg.name;
        }
        
        if (targetProfile) {
          try {
            // Cek apakah secret sudah ada di MikroTik
            const secrets = await mikrotikService.getPppoeSecrets(req.body.router_id);
            const existingSecret = secrets.find(s => String(s.name || '').trim() === newUsername);
            
            if (existingSecret) {
              // Secret sudah ada, hanya update profile
              await mikrotikService.setPppoeProfile(newUsername, targetProfile, req.body.router_id);
              logger.info(`[Edit Customer] Updated PPPoE profile for "${newUsername}" to "${targetProfile}"`);
            } else if (newPassword) {
              // Secret belum ada DAN ada password, create secret baru ke MikroTik
              await mikrotikService.createPppoeSecret({
                username: newUsername,
                password: newPassword,
                profile: targetProfile,
                remoteAddress: remoteAddress,
                routerId: req.body.router_id
              });
              logger.info(`[Edit Customer] Created NEW PPPoE secret for "${newUsername}" in MikroTik`);
            } else {
              logger.warn(`[Edit Customer] Cannot create PPPoE secret for "${newUsername}" - password not provided`);
            }
          } catch (mErr) {
            logger.error('Mikrotik sync error (update PPPoE):', mErr.message);
          }
        }
      } catch (syncErr) {
        logger.warn(`[Update] MikroTik API sync skipped/failed for customer ${customerId}: ${syncErr.message}`);
      }
    }
    if (connectionType === 'hotspot' && req.body.hotspot_username) {
      try {
        const oldUsername = oldCustomer ? String(oldCustomer.hotspot_username || '').trim() : '';
        const newUsername = String(req.body.hotspot_username || '').trim();
        const oldRouterIdForOldUser = oldCustomer ? oldCustomer.router_id : null;
        const oldEffectiveRouterId = oldCustomer ? customerSvc.getEffectiveRouterId(oldRouterIdForOldUser) : null;
        
        // If username changed, handle old one first
        if (oldUsername && oldUsername !== newUsername && oldEffectiveRouterId) {
          try {
            logger.info(`[Update] Hotspot username changed: "${oldUsername}" → "${newUsername}" for customer ${customerId}`);
            const oldUser = await mikrotikService.getHotspotUserByName(oldUsername, oldEffectiveRouterId);
            if (oldUser && (oldUser.id || oldUser['.id'])) {
              const userId = oldUser['.id'] || oldUser.id;
              await mikrotikService.deleteHotspotUser(userId, oldEffectiveRouterId);
              logger.info(`[Update] Deleted old Hotspot user: ${oldUsername} from router ${oldEffectiveRouterId}`);
            }
          } catch (err) {
            logger.warn(`[Update] Failed to delete old Hotspot user ${oldUsername}: ${err.message}`);
          }
        }
        
        // Now handle new username
        const disabled = String(req.body.status || 'active').toLowerCase() !== 'active';
        await mikrotikService.upsertHotspotUser({
          username: newUsername,
          password: String(req.body.hotspot_password || '').trim(),
          profile: String(req.body.hotspot_profile || '').trim(),
          macAddress: String(req.body.mac_address || '').trim(),
          disabled
        }, req.body.router_id ? Number(req.body.router_id) : null);
      } catch (mErr) {
        logger.warn(`[Update] Mikrotik sync error (update hotspot): ${mErr.message}`);
      }
    }

    req.session._msg = { type: 'success', text: 'Data pelanggan berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui: ' + e.message };
  }
  res.redirect('/admin/customers');
});

router.post('/customers/delete-bulk', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { customer_ids } = req.body;
    const ids = Array.isArray(customer_ids) ? customer_ids : [customer_ids];
    const clean = ids
      .map(x => Number(x))
      .filter(n => Number.isFinite(n) && n > 0);
    if (!clean || clean.length === 0) throw new Error('Tidak ada pelanggan yang dipilih.');

    const deleted = await customerSvc.bulkDeleteCustomers(clean);
    req.session._msg = { type: 'success', text: `${deleted} data pelanggan berhasil dihapus (Akun PPPoE di MikroTik tetap aman).` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus massal: ' + e.message };
  }
  res.redirect('/admin/customers');
});

router.post('/customers/:id/delete', requireAdminSession, async (req, res) => {
  try {
    await customerSvc.deleteCustomer(req.params.id);
    req.session._msg = { type: 'success', text: 'Pelanggan berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/customers');
});

router.post('/customers/:id/topup', requireAdminSession, async (req, res) => {
  try {
    const custId = Number(req.params.id);
    const amount = Number(req.body.amount);
    const actionType = req.body.action_type === 'deduct' ? 'deduct' : 'add';
    const note = req.body.note ? String(req.body.note).trim() : '';
    const sendWhatsApp = req.body.send_wa === 'on' || req.body.send_wa === 'true' || req.body.send_wa === true;
    const actorName = req.session?.isCashier ? resolvePaidByName(req, 'Kasir') : (req.session.adminUser || 'Admin');

    if (!custId || isNaN(amount) || amount <= 0) {
      throw new Error('Nominal saldo harus lebih dari 0.');
    }

    const result = await customerSvc.topupCustomerBalance(custId, amount, note, actorName, actionType, sendWhatsApp);
    const actionText = actionType === 'deduct' ? 'dipotong' : 'ditambahkan';
    req.session._msg = {
      type: 'success',
      text: `Saldo pelanggan ${result.customer?.name || ''} berhasil ${actionText} Rp ${amount.toLocaleString('id-ID')}. Sisa saldo: Rp ${result.after.toLocaleString('id-ID')}`
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal kelola saldo: ' + e.message };
  }
  res.redirect('/admin/customers');
});


router.post('/customers/:id/disconnect', requireAdminSession, async (req, res) => {
  try {
    const custId = Number(req.params.id);
    const customer = customerSvc.getCustomerById(custId);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');

    const pppoeUser = String(customer.pppoe_username || '').trim();
    const hotspotUser = String(customer.hotspot_username || '').trim();
    const username = pppoeUser || hotspotUser || String(customer.name || '').trim();

    let kicked = false;
    if (pppoeUser) {
      kicked = await mikrotikService.kickPppoeUser(pppoeUser, customer.router_id);
    } else if (hotspotUser) {
      kicked = await mikrotikService.kickHotspotUser(hotspotUser, customer.router_id);
    } else if (username) {
      kicked = await mikrotikService.kickPppoeUser(username, customer.router_id) || await mikrotikService.kickHotspotUser(username, customer.router_id);
    }

    if (kicked) {
      req.session._msg = { type: 'success', text: `Sesi koneksi aktif untuk "${customer.name}" berhasil diputus dari MikroTik.` };
    } else {
      req.session._msg = { type: 'error', text: `Sesi aktif untuk "${customer.name}" tidak ditemukan di MikroTik atau gagal diputus.` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memutus koneksi: ' + (e.message || String(e)) };
  }
  res.redirect('/admin/customers');
});

// ─── EXPORT/IMPORT CUSTOMERS ──────────────────────────────────────
router.get('/customers/export', requireAdminSession, requireSidebarMenuAccess('customers'), (req, res) => {
  try {
    const customers = customerSvc.getAllCustomers();
    const data = customers.map(c => ({
      'ID': c.id,
      'NIK': c.nik || '',
      'Nama': c.name,
      'Telepon': c.phone,
      'Email': c.email || '',
      'Alamat': c.address,
      'Area': c.area || '',
      'Paket': c.package_name || '-',
      'Router': c.router_name || '-',
      'Tipe Koneksi': c.connection_type || 'pppoe',
      'Tag ONU': c.genieacs_tag,
      'PPPoE Username': c.pppoe_username,
      'Hotspot Username': c.hotspot_username || '',
      'Static IP': c.static_ip || '',
      'Isolir Profile': c.isolir_profile,
      'Status': c.status,
      'Tanggal Pasang': c.install_date,
      'Auto Isolir': c.auto_isolate === 1 ? 'YA' : 'TIDAK',
      'Tgl Isolir': c.isolate_day,
      'ODP': c.odp_name || '-',
      'Latitude': c.lat || '',
      'Longitude': c.lng || '',
      'Catatan': c.notes
    }));

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Pelanggan');
    
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename=daftar_pelanggan.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) {
    logger.error('Export error:', e);
    res.status(500).send('Gagal export data.');
  }
});

router.post('/customers/import', requireAdminSession, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) throw new Error('File tidak ditemukan');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws);
    const { normalizeImportRow, mergeImportWithExisting, findExistingCustomer } =
      require('../utils/customerImport');
    const packages = customerSvc.getAllPackages();
    const odps = odpSvc.getAllOdps();
    const routers = mikrotikService.getAllRouters();
    let created = 0, updated = 0, skipped = 0;
    const skipReasons = [];
    for (const row of rows) {
      const cleanRow = {};
      Object.keys(row).forEach(key => { cleanRow[key.trim()] = row[key]; });
      const norm = normalizeImportRow(cleanRow, { packages, odps, routers });
      if (!norm.ok) { skipped++; if (skipReasons.length < 5) skipReasons.push(norm.reason); continue; }
      // Dedupe: ID lama, atau username PPPoE sama pada router sama.
      // Data lama digabung agar kolom kosong (termasuk password)
      // tidak mengosongkan nilai tersimpan.
      const existingList = customerSvc.getAllCustomers();
      const existing = findExistingCustomer(norm.id, norm.data, existingList);
      if (existing) {
        customerSvc.updateCustomer(existing.id, mergeImportWithExisting(norm.data, existing));
        updated++;
      } else {
        customerSvc.createCustomer(norm.data);
        created++;
      }
    }
    req.session._msg = { type: skipped ? 'warning' : 'success',
      text: `Impor pelanggan selesai: ${created} baru, ${updated} diperbarui, ${skipped} dilewati` +
        (skipReasons.length ? ` (${skipReasons.join('; ')})` : '') +
        '. Password lama tidak dikosongkan; ekspor tetap tanpa password.' };
  } catch (e) {
    logger.error('Import error:', e);
    req.session._msg = { type: 'error', text: 'Gagal impor: ' + e.message };
  }
  res.redirect('/admin/customers');
});

// Cek sinkron PPPoE BACA-SAJA: tidak mengubah MikroTik, tanpa password.
router.get('/api/customers/pppoe-sync-check', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const routerId = req.query.routerId ? Number(req.query.routerId) : null;
    const customers = customerSvc.getAllCustomers('', routerId);
    let secrets = [], readable = true;
    try {
      secrets = await mikrotikService.getPppoeSecrets(routerId);
      // getPppoeSecrets mengembalikan [] saat error; kosong padahal ada
      // pelanggan PPPoE = belum terbaca, bukan "semua secret hilang".
      if (!Array.isArray(secrets) || (!secrets.length &&
          customers.some(c => c.pppoe_username))) readable = false;
    } catch (_) { readable = false; }
    const { checkPppoeSync } = require('../utils/pppoeSyncCheck');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: checkPppoeSync(customers, secrets || [], { readable, routerId }) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Cek sinkron PPPoE belum bisa dijalankan.' });
  }
});

router.post('/customers/:id/isolate', requireAdminSession, async (req, res) => {
  try {
    await customerSvc.suspendCustomer(req.params.id);
    const customer = customerSvc.getCustomerById(req.params.id);
    req.session._msg = { type: 'success', text: `Pelanggan "${customer.name}" berhasil di-isolir manual.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal isolir: ' + e.message };
  }
  res.redirect('back');
});

router.post('/customers/:id/unisolate', requireAdminSession, async (req, res) => {
  try {
    const customer = customerSvc.getCustomerById(req.params.id);
    if (!customer) throw new Error('Pelanggan tidak ditemukan');
    const unpaid = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid'").get(req.params.id)?.cnt || 0;
    const targetStatus = unpaid > 0 ? 'ditangguhkan' : 'active';
    await customerSvc.activateCustomer(req.params.id, targetStatus);
    const statusLabel = targetStatus === 'ditangguhkan' ? 'DITANGGUHKAN (Bebas auto-isolir sampai awal bulan berikutnya)' : 'AKTIF';
    req.session._msg = { type: 'success', text: `Layanan pelanggan "${customer.name}" berhasil diaktifkan kembali (${statusLabel}).` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal aktivasi: ' + e.message };
  }
  res.redirect('back');
});

router.post('/customers/:id/billing/generate', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { month, year } = req.body;
    const result = billingSvc.generateInvoiceForCustomer(req.params.id, parseInt(month), parseInt(year));
    if (result.created) {
      req.session._msg = { type: 'success', text: `Tagihan berhasil dibuat untuk "${result.customerName}" periode ${month}/${year}.` };
    } else {
      req.session._msg = { type: 'success', text: `Tagihan sudah ada untuk "${result.customerName}" periode ${month}/${year}.` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal generate tagihan: ' + e.message };
  }
  res.redirect('back');
});

router.post('/customers/:id/billing/reset-promo-cycles', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    const r = customerSvc.resetPromoCyclesUsed(req.params.id);
    if (!r.changes) {
      req.session._msg = { type: 'error', text: 'Pelanggan tidak ditemukan.' };
    } else {
      const c = customerSvc.getCustomerById(req.params.id);
      req.session._msg = { type: 'success', text: `Counter promo untuk "${c ? c.name : req.params.id}" di-reset (siklus promo dihitung ulang dari awal).` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message || String(e) };
  }
  res.redirect('back');
});

router.post('/customers/:id/billing/install-prorata', requireAdminSession, restrictToAdmin, (req, res) => {
  try {
    const out = billingSvc.createInstallProrataCatchUpInvoice(req.params.id);
    req.session._msg = {
      type: 'success',
      text: `Tagihan susulan prorata untuk "${out.customerName}" periode ${String(out.periodMonth).padStart(2, '0')}/${out.periodYear} sebesar Rp ${Number(out.amount).toLocaleString('id-ID')} (${out.billableDays}/${out.daysInMonth} hari).`
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message || String(e) };
  }
  res.redirect('back');
});

router.post('/customers/:id/billing/pay', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { month, months, year, paid_by_name, notes } = req.body;
    const y = parseInt(year);
    const paidBy = resolvePaidByName(req, paid_by_name);
    const customer = customerSvc.getCustomerById(req.params.id);

    if (months != null) {
      const sum = billingSvc.payInvoicesForCustomerMonths(req.params.id, y, months, paidBy, notes);
      const done = sum.paidMonths.length;
      const already = sum.alreadyPaidMonths.length;
      const created = sum.createdMonths.length;
      const total = Number(sum.totalAmount) || 0;
      req.session._msg = { type: 'success', text: `Pembayaran berhasil untuk "${sum.customerName}" tahun ${sum.year}. Total: Rp ${total.toLocaleString('id-ID')} (${sum.totalMonths || 0} bulan). Dibayar: ${done} bulan, dibuat: ${created}, sudah lunas: ${already}.` };

      if (customer && customer.phone && done > 0) {
        const monthsText = (sum.paidMonths || []).join(', ');
        const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
        await sendPaymentSuccessWA(
          customer.phone,
          customer.name,
          `${monthsText} / ${sum.year}`,
          Number(total || 0).toLocaleString('id-ID'),
          paidBy,
          {
            customerId: customer.id,
            invoiceId: '',
            username: customer.pppoe_username || customer.id,
            packageName: pkg?.name || customer.package_name || '-',
            paidAt: new Date()
          }
        );
      }
    } else {
      const m = parseInt(month);
      const result = billingSvc.payInvoiceForCustomerPeriod(req.params.id, m, y, paidBy, notes);
      if (result.alreadyPaid) {
        req.session._msg = { type: 'success', text: `Tagihan periode ${m}/${y} untuk "${result.customerName}" sudah lunas.` };
      } else {
        const verb = result.created ? 'dibuat & dilunasi' : 'dilunasi';
        req.session._msg = { type: 'success', text: `Tagihan periode ${m}/${y} untuk "${result.customerName}" berhasil ${verb}.` };

        if (customer && customer.phone) {
          const invs = billingSvc.getInvoicesByAny(String(req.params.id)) || [];
          const inv = (Array.isArray(invs) ? invs : []).find(i => Number(i?.period_month) === Number(m) && Number(i?.period_year) === Number(y)) || null;
          const amount = inv ? Number(inv.amount || 0) : 0;
          const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
          await sendPaymentSuccessWA(
            customer.phone,
            customer.name,
            `${m}/${y}`,
            amount.toLocaleString('id-ID'),
            paidBy,
            {
              customerId: customer.id,
              invoiceId: inv ? inv.id : '',
              username: customer.pppoe_username || customer.id,
              packageName: pkg?.name || customer.package_name || '-',
              paidAt: new Date()
            }
          );
        }
      }
    }

    const freshCustomer = customerSvc.getAllCustomers().find(c => String(c.id) === String(req.params.id));
    if (freshCustomer && freshCustomer.status === 'suspended' && freshCustomer.unpaid_count === 0) {
      await customerSvc.activateCustomer(req.params.id);
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal bayar: ' + e.message };
  }
  res.redirect('back');
});

// ─── PACKAGES ──────────────────────────────────────────────────────────────
router.get('/packages', requireAdminSession, requireSidebarMenuAccess('packages'), (req, res) => {
  const routers = withoutPassword(mikrotikService.getAllRouters());
  const selectedRouterId = explicitPageRouterId(req, routers);
  const packages = customerSvc.getAllPackages(selectedRouterId);
  res.render('admin/packages', {
    title: 'Paket Internet', company: company(), activePage: 'packages',
    packages, routers, selectedRouterId,
    sidebarSelectedRouterId: selectedRouterId, sidebarRouterPage: '/admin/packages',
    msg: flashMsg(req)
  });
});

router.post('/packages', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    customerSvc.createPackage(req.body);
    req.session._msg = { type: 'success', text: `Paket "${req.body.name}" berhasil ditambahkan.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/packages');
});

router.post('/packages/:id/update', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    customerSvc.updatePackage(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Paket berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/packages');
});

router.post('/packages/:id/delete', requireAdminSession, (req, res) => {
  try {
    customerSvc.deletePackage(req.params.id);
    req.session._msg = { type: 'success', text: 'Paket berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/packages');
});

// ─── VOUCHER PACKAGES (ON-DEMAND REAL-TIME CONFIGURATION) ────────────────────
// Filter router eksplisit per halaman: default router Voucher nyata,
// ?router_id=all = semua. Sesi router halaman lain (mis. Monitoring
// PPPoE/Rumahan) tidak boleh menyaring paket voucher sampai hilang.
router.get('/vouchers/packages', requireAdminSession, requireSidebarMenuAccess('voucher_packages'), (req, res) => {
  const annotated = annotateVoucherRouters(
    db.prepare('SELECT id, name, description, is_active FROM routers WHERE is_active = 1').all());
  const routers = annotated.routers;
  const { selectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'voucher');
  res.render('admin/vouchers_packages', {
    title: 'Paket Voucher Hotspot', company: company(), activePage: 'voucher_packages',
    routers, selectedRouterId, explicitAll, ...roleRouterLabels(), msg: flashMsg(req),
    voucherRouters: annotated.info.voucherRouters,
    pppoeRouters: annotated.info.pppoeRouters,
    defaultVoucherRouterId: annotated.info.voucherRouter ? annotated.info.voucherRouter.id : null,
    sidebarSelectedRouterId: explicitAll ? null : selectedRouterId,
    sidebarRouterPage: '/admin/vouchers/packages'
  });
});

// Sinkron paket dari profile MikroTik dibatasi 60 detik per router
// (tombol Sinkron memakai ?sync=1 untuk memaksa sekarang).
const voucherPackageSyncAt = new Map(); // routerId -> {ts, result} sinkron sukses terakhir
async function syncVoucherPackagesForRouter(routerId, force) {
  const rid = Number(routerId);
  if (!(rid > 0)) return { routerId: rid, ok: false, skipped: true };
  const last = voucherPackageSyncAt.get(rid);
  if (!force && last && Date.now() - last.ts < 60000) {
    // Hasil sinkron terakhir dipertahankan (termasuk staleNames) agar
    // peringatan profile hilang tidak lenyap hanya karena cache 60 detik.
    return { ...last.result, ok: true, cached: true };
  }
  const profiles = await mikrotikService.getHotspotUserProfiles(rid);
  const result = syncVoucherPackagesFromProfiles(db, rid, profiles);
  voucherPackageSyncAt.set(rid, { ts: Date.now(), result });
  return { ...result, ok: true };
}

router.get('/api/vouchers/packages', requireAdminSession, async (req, res) => {
  try {
    const routers = db.prepare('SELECT id, name FROM routers WHERE is_active = 1').all();
    const { selectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'voucher');
    const forceSync = String(req.query.sync || '') === '1';
    // Profile MikroTik adalah bukti harga/durasi. Sinkron hanya
    // menambah profile baru sebagai Nonaktif (mis. 30-Hari) dan
    // menandai konflik; harga/durasi baris lama tidak diubah tanpa
    // keputusan Imam/admin. Pilihan halaman kosong tetap membaca
    // router Voucher nyata, bukan berhenti tanpa profile.
    const isCashierOnly = req.session?.isCashier && !req.session?.isAdmin;
    const info = mikrotikService.voucherRouterInfo();
    const fallbackRouterId = info.voucherRouter ? info.voucherRouter.id : null;
    // Filter PPPoE tidak menyinkronkan profil PPPoE jadi paket
    // voucher; sinkron hanya MikroTik Voucher mana pun yang dipilih,
    // atau semua MikroTik Voucher pada Semua Router.
    const selectedIsVoucher = selectedRouterId
      && info.voucherRouters.some(r => String(r.id) === String(selectedRouterId));
    const effectiveRouterId = explicitAll ? null
      : (selectedIsVoucher ? selectedRouterId : fallbackRouterId);
    const syncTargets = isCashierOnly ? [] : (explicitAll
      ? info.voucherRouters.map(r => r.id)
      : (effectiveRouterId ? [effectiveRouterId] : []));
    const sync = [];
    for (const rid of syncTargets) {
      try {
        sync.push(await syncVoucherPackagesForRouter(rid, forceSync));
      } catch (e) {
        sync.push({ routerId: Number(rid), ok: false, error: e.message });
      }
    }
    // Filter router tertentu hanya router itu. Legacy router_id NULL
    // dihitung terpisah dan hanya tampil penuh pada Semua Router,
    // supaya tidak terhitung di semua router.
    let rows;
    if (!explicitAll && effectiveRouterId && Number(effectiveRouterId) > 0) {
      rows = db.prepare(`
        SELECT vp.*, r.name AS router_name
        FROM voucher_packages vp
        LEFT JOIN routers r ON r.id = vp.router_id
        WHERE vp.router_id = ?
        ORDER BY vp.price ASC
      `).all(effectiveRouterId);
    } else {
      rows = db.prepare(`
        SELECT vp.*, r.name AS router_name
        FROM voucher_packages vp
        LEFT JOIN routers r ON r.id = vp.router_id
        ORDER BY vp.price ASC
      `).all();
    }
    const legacyCount = Number(db.prepare(
      'SELECT COUNT(*) AS c FROM voucher_packages WHERE router_id IS NULL'
    ).get()?.c || 0);
    const staleByRouter = new Map();
    const conflictById = new Map();
    for (const x of sync) {
      if (x && x.ok && Array.isArray(x.staleNames) && x.staleNames.length) {
        staleByRouter.set(Number(x.routerId), new Set(x.staleNames));
      }
      for (const c of (x && Array.isArray(x.conflictRows) ? x.conflictRows : [])) {
        conflictById.set(Number(c.id), c);
      }
    }
    let voucherSource = null;
    try {
      voucherSource = await Promise.race([
        require('../services/voucherOmzetService').getVoucherSourceSummary({
          routerId: explicitAll ? null : effectiveRouterId,
          force: forceSync
        }),
        new Promise(resolve => setTimeout(() => resolve(null),
          require('../services/dashboardSnapshotService').VOUCHER_TIMEOUT_MS))
      ]);
    } catch (_) {}
    // Stok ditempel per router+profile dan profile MikroTik yang
    // belum ada di tabel paket (mis. 30-Hari/profil lain) ditambah
    // sebagai baris penanda, supaya total tabel rekonsiliasi dengan
    // total stok MikroTik, bukan selisih tanpa nama.
    const mappedRows = rows.map(r => {
        const conflict = conflictById.get(Number(r.id)) || null;
        return {
          ...r,
          router_name: r.router_name || 'Router tidak tercatat',
          legacy: r.router_id === null || r.router_id === undefined,
          validity_label: formatVoucherValidity(r.validity),
          duration_mismatch: voucherNameDurationMismatch(r.profile_name, r.validity),
          profile_missing: !!(r.router_id != null
            && staleByRouter.get(Number(r.router_id))?.has(String(r.profile_name))),
          conflict,
          mikrotik_price: conflict ? conflict.mikrotik_price : null,
          mikrotik_validity: conflict ? conflict.mikrotik_validity : null,
          mikrotik_validity_label: conflict
            ? formatVoucherValidity(conflict.mikrotik_validity) : null
        };
      });
    const reconciled = reconcilePackageStock(
      mappedRows, voucherSource ? voucherSource.stock : null);
    res.json({
      ok: true,
      selectedRouterId: explicitAll ? null : effectiveRouterId,
      explicitAll,
      legacyCount,
      sync,
      voucherSource,
      stockReconciliation: reconciled.reconciliation,
      rows: reconciled.rows
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/vouchers/packages', requireAdminSession, express.json(), (req, res) => {
  try {
    const { id, router_id, profile_name, price, validity, prefix, code_length, charset, is_active } = req.body;
    
    // Paket voucher diarahkan ke MikroTik Voucher mana pun yang
    // dipilih; PPPoE/belum teridentifikasi hanya dengan konfirmasi.
    let lockedRouterId;
    try {
      lockedRouterId = voucherDestinationRouterId(req, router_id);
    } catch (e) {
      return res.status(400).json({ ok: false, error: e.message, code: e.code || null });
    }
    const router = db.prepare('SELECT id FROM routers WHERE id = ? LIMIT 1').get(Number(lockedRouterId));
    if (!router) return res.status(400).json({ ok: false, error: 'Router tidak ditemukan di database' });
    
    const profileName = String(profile_name || '').trim();
    if (!profileName) return res.status(400).json({ ok: false, error: 'Nama profil wajib diisi' });
    const intentionallyDisabled30 = voucherReportFinance.isIntentionallyDisabledVoucherProfile(profileName);
    // 30-Hari sengaja dimatikan Imam: jangan aktifkan dan jangan
    // mengarang harga. Rp0 jujur boleh disimpan hanya sebagai Nonaktif.
    if (!intentionallyDisabled30 && (!price || !(Number(price) > 0) || !Number.isFinite(Number(price)))) return res.status(400).json({ ok: false, error: 'Harga harus lebih besar dari 0' });
    if (intentionallyDisabled30 && price !== undefined && price !== null && price !== '' && (!Number.isFinite(Number(price)) || Number(price) < 0)) return res.status(400).json({ ok: false, error: 'Harga 30-Hari tidak valid; biarkan Rp0 karena paket sengaja Nonaktif' });
    const validityText = String(validity || '').trim();
    if (!validityText) return res.status(400).json({ ok: false, error: 'Durasi/masa aktif wajib diisi' });
    if (!(parseVoucherValiditySeconds(validityText) > 0)) return res.status(400).json({ ok: false, error: 'Durasi tidak terbaca. Contoh yang benar: 12h, 1d, 7d, 4w, 4w2d' });

    // Nama ≠ durasi (mis. 7-Hari berdurasi 4w=28 hari) hanya ditandai:
    // simpan tetap jalan sesuai isian admin, harga/durasi/voucher aktif
    // tidak diubah otomatis. Perbaikan nama/durasi keputusan pemilik.
    const durationMismatch = voucherNameDurationMismatch(profileName, validityText);
    const warning = durationMismatch
      ? `${voucherMismatchLabel(profileName, validityText)}. Paket tersimpan apa adanya; perbaiki nama profile atau durasi di MikroTik bila tidak sesuai maksud.`
      : null;
    const rId = Number(lockedRouterId);
    const prc = intentionallyDisabled30 ? Math.max(0, Math.floor(Number(price) || 0)) : Math.floor(Number(price));
    const len = Math.max(4, Math.min(16, Number(code_length) || 8));
    const act = intentionallyDisabled30 ? 0 : (is_active === false || is_active === 0 || is_active === '0' ? 0 : 1);

    const editId = Number(id) || null;
    if (editId) {
      const existing = db.prepare('SELECT id FROM voucher_packages WHERE id = ?').get(editId);
      if (!existing) return res.status(404).json({ ok: false, error: 'Paket voucher tidak ditemukan' });
      const clash = db.prepare('SELECT id FROM voucher_packages WHERE router_id = ? AND profile_name = ? AND id <> ?').get(rId, profileName, editId);
      if (clash) return res.status(409).json({ ok: false, error: 'Profile itu sudah ada di router ini. Edit paket yang sudah ada.' });
      db.prepare(`UPDATE voucher_packages SET router_id=?, profile_name=?, price=?, validity=?,
        prefix=?, code_length=?, charset=?, is_active=?, updated_at=(NOW_LOCAL()) WHERE id=?`)
        .run(rId, profileName, prc, validityText, String(prefix || '').trim(), len, charset || 'mixed', act, editId);
      return res.json({ ok: true, id: editId, duration_mismatch: durationMismatch, warning });
    }
    const stmt = db.prepare(`
      INSERT INTO voucher_packages (router_id, profile_name, price, validity, prefix, code_length, charset, is_active, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, (NOW_LOCAL()))
      ON CONFLICT(router_id, profile_name) DO UPDATE SET
        price=excluded.price,
        validity=excluded.validity,
        prefix=excluded.prefix,
        code_length=excluded.code_length,
        charset=excluded.charset,
        is_active=excluded.is_active,
        updated_at=(NOW_LOCAL())
    `);
    const info = stmt.run(rId, profileName, prc, validityText, String(prefix || '').trim(), len, charset || 'mixed', act);
    const row = db.prepare('SELECT id FROM voucher_packages WHERE router_id = ? AND profile_name = ?').get(rId, profileName);
    res.json({ ok: true, id: row ? row.id : Number(info.lastInsertRowid), duration_mismatch: durationMismatch, warning });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/vouchers/packages/:id/delete', requireAdminSession, (req, res) => {
  try {
    db.prepare('DELETE FROM voucher_packages WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── VOUCHER ONLINE TRANSACTIONS (PUBLIC VOUCHER ORDERS) ───────────────────
router.get('/vouchers/orders', requireAdminSession, requireSidebarMenuAccess('voucher_orders'), (req, res) => {
  const routers = db.prepare('SELECT id, name FROM routers WHERE is_active = 1').all();
  const selectedRouterId = explicitPageRouterId(req, routers);
  res.render('admin/vouchers_orders', {
    title: 'Riwayat Transaksi Voucher Online',
    company: company(),
    activePage: 'voucher_orders',
    routers,
    selectedRouterId,
    sidebarSelectedRouterId: selectedRouterId,
    sidebarRouterPage: '/admin/vouchers/orders',
    msg: flashMsg(req)
  });
});

router.get('/api/vouchers/orders', requireAdminSession, (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const status = String(req.query.status || '').trim();
    const routerId = explicitPageRouterId(req, null);
    const q = String(req.query.q || '').trim();

    const where = [];
    const params = [];

    if (status) {
      where.push('pvo.status = ?');
      params.push(status);
    }
    if (routerId && routerId > 0) {
      where.push('pvo.router_id = ?');
      params.push(routerId);
    }
    if (q) {
      where.push('(pvo.voucher_code LIKE ? OR pvo.buyer_phone LIKE ? OR pvo.profile_name LIKE ? OR CAST(pvo.id AS TEXT) LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    // Summary statistics
    const statsRow = db.prepare(`
      SELECT 
        COUNT(*) as total_orders,
        SUM(CASE WHEN status IN ('paid', 'fulfilled') THEN price ELSE 0 END) as total_revenue,
        SUM(CASE WHEN status = 'fulfilled' THEN 1 ELSE 0 END) as fulfilled_count,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) as expired_count
      FROM public_voucher_orders
    `).get();

    // Total count for current filter
    const totalCount = db.prepare(`
      SELECT COUNT(*) as cnt 
      FROM public_voucher_orders pvo
      ${whereSql}
    `).get(...params).cnt;

    // Paginated list
    const rows = db.prepare(`
      SELECT pvo.*, r.name as router_name
      FROM public_voucher_orders pvo
      LEFT JOIN routers r ON r.id = pvo.router_id
      ${whereSql}
      ORDER BY pvo.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    // Format dates to local. Satu waktu tampil saja: formatDateLocal
    // mengabaikan pola format, jadi kolom lama menampilkan tanggal
    // yang sama dua kali (paid_at + "time_ago" yang bukan relatif).
    const relativeAgo = (value) => {
      const d = value ? parseDateInTimezone(value) : null;
      if (!d || isNaN(d.getTime())) return '';
      const sec = Math.floor((Date.now() - d.getTime()) / 1000);
      if (sec < 60) return 'baru saja';
      if (sec < 3600) return `${Math.floor(sec / 60)} menit lalu`;
      if (sec < 86400) return `${Math.floor(sec / 3600)} jam lalu`;
      return `${Math.floor(sec / 86400)} hari lalu`;
    };
    const formattedRows = rows.map(r => {
      const displayDate = r.paid_at || r.created_at;
      return {
        ...r,
        // '7-Jam' tidak diulang jadi '7-Jam (7 jam (7h))'.
        validity_label: voucherValidityLabelForProfile(r.profile_name, r.validity),
        duration_mismatch: voucherNameDurationMismatch(r.profile_name, r.validity),
        router_name: (r.router_name && String(r.router_name).trim()) ? r.router_name : 'Router tidak tercatat',
        created_at: r.created_at ? formatDateLocal(r.created_at) : null,
        paid_at: r.paid_at ? formatDateLocal(r.paid_at) : null,
        fulfilled_at: r.fulfilled_at ? formatDateLocal(r.fulfilled_at) : null,
        display_at: displayDate ? formatDateLocal(displayDate) : '-',
        display_label: r.paid_at ? 'Dibayar' : 'Dibuat',
        time_ago: relativeAgo(displayDate)
      };
    });

    res.json({
      ok: true,
      rows: formattedRows,
      stats: statsRow || {},
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limit) || 1
      }
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/vouchers/orders/:id/resend-wa', requireAdminSession, async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    const order = db.prepare('SELECT * FROM public_voucher_orders WHERE id = ?').get(orderId);
    if (!order) return res.status(404).json({ ok: false, error: 'Pesanan voucher tidak ditemukan' });
    if (!order.buyer_phone) return res.status(400).json({ ok: false, error: 'Nomor WhatsApp pembeli tidak tercatat' });
    if (!order.voucher_code) return res.status(400).json({ ok: false, error: 'Kode voucher belum digenerate untuk pesanan ini' });

    const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') {
      return res.status(400).json({ ok: false, error: 'Bot WhatsApp sedang tidak terhubung' });
    }

    const gateway = (order.payment_gateway || 'QRIS').toUpperCase();
    const msg =
      `🎫 *KIRIM ULANG VOUCHER HOTSPOT*\n\n` +
      `✅ Pembayaran diterima via *${gateway}*\n` +
      `📦 Paket: *${order.profile_name}* (${formatVoucherValidity(order.validity)})\n` +
      `💰 Harga: Rp ${Number(order.price || 0).toLocaleString('id-ID')}\n\n` +
      `👤 User: *${order.voucher_code}*\n` +
      `🔑 Pass: *${order.voucher_password || order.voucher_code}*\n\n` +
      `Terima kasih telah menggunakan layanan kami.`;

    await sendWA(order.buyer_phone, msg);

    db.prepare(`
      UPDATE public_voucher_orders
      SET wa_sent = 1, wa_sent_at = (NOW_LOCAL()), wa_error = '', updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(orderId);

    res.json({ ok: true, message: 'Voucher berhasil dikirim ulang ke WhatsApp' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── BILLING ───────────────────────────────────────────────────────────────
router.get('/billing', requireAdminSession, requireSidebarMenuAccess('billing'), (req, res) => {
  const timeInfo = getCurrentTimeInfo();
  // Validasi filter: bulan/tahun/status tak valid tidak boleh menghasilkan
  // label "undefined" atau ringkasan yang beda dari daftar.
  const _m = parseInt(req.query.month, 10);
  const filterMonth = (_m >= 1 && _m <= 12) ? _m : '';
  const _y = parseInt(req.query.year, 10);
  const filterYear = (_y >= 2000 && _y <= timeInfo.year + 2) ? _y : timeInfo.year;
  const filterStatus = ['all', 'paid', 'unpaid'].includes(String(req.query.status || 'all')) ? String(req.query.status || 'all') : 'all';
  const search = String(req.query.search || '').slice(0, 100);
  const summary = billingSvc.getInvoiceSummary(filterMonth || null, filterYear);
  const invoices = billingSvc.getAllInvoices({ month: filterMonth, year: filterYear, status: filterStatus, search });
  res.render('admin/billing', {
    title: 'Tagihan', company: company(), activePage: 'billing',
    invoices, summary, filterMonth, filterYear: parseInt(filterYear), filterStatus, search, msg: flashMsg(req),
    currentPeriodIndex: receivablePeriod.currentPeriodIndex(getCurrentDateInTimezone())
  });
});

router.get('/billing/:id/print', requireAdminSession, (req, res) => {
  const inv = billingSvc.getInvoiceById(req.params.id);
  if (!inv) return res.status(404).send('Invoice tidak ditemukan');
  
  const customer = customerSvc.getCustomerById(inv.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

  const settings = getSettings();
  res.render('admin/print_invoice', {
    invoice: inv,
    customer,
    company: settings.company_header || 'GOBESNET',
    settings
  });
});

router.get('/billing/:id/print-thermal', requireAdminSession, (req, res) => {
  const inv = billingSvc.getInvoiceById(req.params.id);
  if (!inv) return res.status(404).send('Invoice tidak ditemukan');
  
  const customer = customerSvc.getCustomerById(inv.customer_id);
  if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

  const settings = getSettings();
  res.render('collector/print_thermal', {
    invoice: inv,
    customer,
    company: settings.company_header || 'GOBESNET',
    settings,
    collectorName: req.session.adminUsername || 'Admin',
    formatDateLocal,
    formatTimeLocal,
    getNowLocal
  });
});

router.get('/billing/:id/pdf', requireAdminSession, async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.status(404).send('Invoice tidak ditemukan');
    
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);
    
    const safeName = (customer.name || 'Pelanggan').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Invoice_INV-${String(inv.id).padStart(4, '0')}_${safeName}.pdf`;
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Content-Length': pdfBuffer.length
    });
    return res.send(pdfBuffer);
  } catch (err) {
    logger.error(`[PDF Download] Error: ${err.message}`);
    return res.status(500).send('Gagal generate PDF invoice: ' + err.message);
  }
});

router.post('/billing/:id/send-pdf-wa', requireAdminSession, async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) return res.json({ success: false, message: 'Invoice tidak ditemukan' });
    
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.json({ success: false, message: 'Data pelanggan tidak ditemukan' });
    if (!customer.phone) return res.json({ success: false, message: 'Nomor WhatsApp pelanggan belum terisi' });

    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);

    const mns = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agt','Sep','Okt','Nov','Des'];
    const periodStr = `${mns[(inv.period_month || 1) - 1]} ${inv.period_year}`;
    const safeName = (customer.name || 'Pelanggan').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Invoice_${inv.id}_${safeName}.pdf`;
    const statusText = billingSvc.isPaidInvoiceStatus(inv.status) ? 'LUNAS' : 'BELUM BAYAR';
    
    const caption = `📄 *INVOICE PEMBAYARAN INTERNET*\n\nYth. *${customer.name}*,\nBerikut kami lampirkan dokumen resmi Invoice Pembayaran Internet untuk periode *${periodStr}*.\n\n💰 *Total Tagihan:* Rp ${Number(inv.amount || 0).toLocaleString('id-ID')}\n📌 *Status:* *${statusText}*\n\nTerima kasih telah menggunakan layanan *${settings.company_header || 'GOBESNET'}*!`;

    const { sendWADocument, whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') {
      return res.json({ success: false, message: 'Bot WhatsApp belum terhubung' });
    }

    const sent = await sendWADocument(customer.phone, pdfBuffer, filename, caption);
    if (sent) {
      return res.json({ success: true, message: `Invoice PDF berhasil dikirim ke WhatsApp ${customer.name} (${customer.phone})` });
    } else {
      return res.json({ success: false, message: 'Gagal mengirim dokumen PDF ke WhatsApp' });
    }
  } catch (err) {
    logger.error(`[Send PDF WA] Error: ${err.message}`);
    return res.json({ success: false, message: 'Gagal kirim PDF: ' + err.message });
  }
});

router.post('/billing/generate', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { month, year } = req.body;
    const count = billingSvc.generateMonthlyInvoices(parseInt(month), parseInt(year));
    req.session._msg = { type: 'success', text: `${count} tagihan baru berhasil digenerate untuk periode ${month}/${year}.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal generate: ' + e.message };
  }
  res.redirect('/admin/billing');
});

router.get('/api/billing/unpaid/:customerId', requireAdmin, (req, res) => {
  try {
    const invoices = billingSvc.getUnpaidInvoicesByCustomerId(req.params.customerId);
    res.json(invoices);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/customers/:id/paid-months', requireAdmin, (req, res) => {
  try {
    const year = parseInt(req.query.year || getCurrentTimeInfo().year);
    const months = billingSvc.getPaidMonthsForCustomerYear(req.params.id, year);
    res.json({ year, months });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/customers/:id/billing-year', requireAdmin, (req, res) => {
  try {
    const year = parseInt(req.query.year || getCurrentTimeInfo().year);
    const summary = billingSvc.getCustomerBillingYearSummary(req.params.id, year);
    res.json(summary);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/billing/pay-bulk', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { invoice_ids, paid_by_name, notes } = req.body;
    const ids = Array.isArray(invoice_ids) ? invoice_ids : [invoice_ids];
    const paidBy = resolvePaidByName(req, paid_by_name);
    
    if (!ids || ids.length === 0) throw new Error('Tidak ada tagihan yang dipilih');

    const paidByCustomer = new Map();
    const touchedCustomerIds = new Set();
    let processed = 0;
    for (const id of ids) {
      const inv = billingSvc.getInvoiceById(id);
      if (inv) {
        processed++;
        const customerId = Number(inv.customer_id || 0);
        if (Number.isFinite(customerId) && customerId > 0) touchedCustomerIds.add(customerId);
        const wasPaid = String(inv.status || '').toLowerCase() === 'paid';
        billingSvc.markAsPaid(id, paidBy, notes);
        if (!wasPaid) {
          if (!paidByCustomer.has(customerId)) paidByCustomer.set(customerId, []);
          paidByCustomer.get(customerId).push({
            id: inv.id,
            amount: Number(inv.amount || 0),
            period_month: inv.period_month,
            period_year: inv.period_year
          });
        }
      }
    }

    const customersSnapshot = customerSvc.getAllCustomers();
    for (const customerId of touchedCustomerIds) {
      const freshCustomer = customersSnapshot.find(c => Number(c.id) === Number(customerId));
      if (freshCustomer && freshCustomer.status === 'suspended' && Number(freshCustomer.unpaid_count || 0) === 0) {
        await customerSvc.activateCustomer(customerId);
      }
    }

    for (const [customerId, paidInvoices] of paidByCustomer.entries()) {
      if (!paidInvoices || paidInvoices.length === 0) continue;
      const customer = customerSvc.getCustomerById(customerId);
      if (customer && customer.phone) {
        const total = paidInvoices.reduce((a, b) => a + Number(b.amount || 0), 0);
        const periods = paidInvoices
          .map(x => whatsappService.formatIndonesianPeriod(x.period_month, x.period_year))
          .slice(0, 10)
          .join(', ') + (paidInvoices.length > 10 ? `, +${paidInvoices.length - 10} lainnya` : '');
        const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
        await sendPaymentSuccessWA(
          customer.phone,
          customer.name,
          periods,
          Number(total || 0).toLocaleString('id-ID'),
          paidBy,
          {
            customerId: customer.id,
            invoiceId: paidInvoices.map(x => x.id).join(', '),
            username: customer.pppoe_username || customer.id,
            packageName: pkg?.name || customer.package_name || '-',
            paidAt: new Date()
          }
        );
      }
    }

    req.session._msg = { type: 'success', text: `${processed} tagihan berhasil diproses.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal bayar massal: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/delete-bulk', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { invoice_ids } = req.body;
    const ids = Array.isArray(invoice_ids) ? invoice_ids : [invoice_ids];
    const clean = ids
      .map(x => Number(x))
      .filter(n => Number.isFinite(n) && n > 0);
    if (!clean || clean.length === 0) throw new Error('Tidak ada tagihan yang dipilih');

    let deleted = 0;
    for (const id of clean) {
      try {
        billingSvc.deleteInvoice(id);
        deleted++;
      } catch {}
    }

    req.session._msg = { type: 'success', text: `${deleted} tagihan berhasil dihapus.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus massal: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/:id/pay', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) throw new Error('Tagihan tidak ditemukan');

    const paidBy = resolvePaidByName(req, req.body.paid_by_name);
    const wasPaid = String(inv.status || '').toLowerCase() === 'paid';
    if (!wasPaid) {
      billingSvc.markAsPaid(req.params.id, paidBy, req.body.notes);
    }
    
    // Check if customer is currently suspended and has no more unpaid invoices
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!wasPaid && customer && customer.phone) {
      const pkg = customer.package_id ? customerSvc.getPackageById(customer.package_id) : null;
      await sendPaymentSuccessWA(
        customer.phone,
        customer.name,
        `${inv.period_month}/${inv.period_year}`,
        Number(inv.amount || 0).toLocaleString('id-ID'),
        paidBy,
        {
          customerId: customer.id,
          invoiceId: inv.id,
          username: customer.pppoe_username || customer.id,
          packageName: pkg?.name || customer.package_name || '-',
          paidAt: new Date()
        }
      );
    }
    if (customer && customer.status === 'suspended') {
      const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid'").get(inv.customer_id)?.cnt || 0;
      if (unpaidCount === 0) {
        await customerSvc.activateCustomer(inv.customer_id);
      }
    }

    req.session._msg = { type: 'success', text: wasPaid ? 'Tagihan ini memang sudah lunas sebelumnya.' : 'Tagihan berhasil ditandai lunas.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/:id/unpay', requireAdminSession, (req, res) => {
  try {
    billingSvc.markAsUnpaid(req.params.id);
    req.session._msg = { type: 'success', text: 'Status tagihan direset ke Belum Bayar.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/:id/qris-assign', requireAdminSession, (req, res) => {
  try {
    const invId = Number(req.params.id);
    if (!Number.isFinite(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');

    const force = String(req.query.force || '') === '1';
    const inv = db.prepare('SELECT id, status, amount, qris_amount_unique, customer_id FROM invoices WHERE id=?').get(invId);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    if (String(inv.status) !== 'unpaid') throw new Error('Hanya tagihan BELUM BAYAR yang bisa dibuat kode QRIS.');

    if (!force && inv.qris_amount_unique) {
      req.session._msg = { type: 'success', text: 'Kode QRIS sudah ada untuk tagihan ini.' };
      return res.redirect('back');
    }

    const { uniqueCode, amountUnique } = uniqueCodeService.ensureInvoiceQrisUnique(inv, force);
    req.session._msg = { type: 'success', text: `Kode QRIS dibuat: Rp ${Number(amountUnique).toLocaleString('id-ID')} (kode ${uniqueCode}).` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuat kode QRIS: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/:id/qris-clear', requireAdminSession, (req, res) => {
  try {
    const invId = Number(req.params.id);
    if (!Number.isFinite(invId) || invId <= 0) throw new Error('Invoice ID tidak valid');
    db.prepare(`
      UPDATE invoices
      SET qris_unique_code=NULL, qris_amount_unique=NULL, qris_assigned_at=NULL
      WHERE id=?
    `).run(invId);
    req.session._msg = { type: 'success', text: 'Kode QRIS dihapus dari tagihan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menghapus kode QRIS: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/:id/whatsapp', requireAdminSession, async (req, res) => {
  try {
    const waEnabled = getSetting('whatsapp_enabled', false);
    const billingEnabled = getSetting('whatsapp_billing_to_customer_enabled', true);
    if (!waEnabled) throw new Error('Notifikasi WhatsApp sedang dinonaktifkan di Pengaturan.');
    if (!billingEnabled) throw new Error('Notifikasi tagihan WhatsApp ke pelanggan sedang dinonaktifkan.');

    const inv = billingSvc.getInvoiceById(req.params.id);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    
    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer || !customer.phone) throw new Error('Nomor WhatsApp pelanggan tidak ditemukan');

    const { sendWA, sendWAImage, whatsappStatus } = await import('../services/whatsappBot.mjs');
    
    if (whatsappStatus.connection !== 'open') {
      throw new Error('Bot WhatsApp belum terhubung. Silakan cek status WhatsApp di menu Admin.');
    }

    const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(customer.id);
    const summary = whatsappService.formatUnpaidInvoicesSummary(
      (unpaidInvoices && unpaidInvoices.length > 0) ? unpaidInvoices : [inv]
    );
    const totalTagihan = summary.totalAmount > 0 ? summary.totalAmount : Number(inv.amount || 0);
    const rincianBulan = summary.periodText;
    const rincianDetail = summary.isMultiple ? `📋 *Rincian Tunggakan:*\n${summary.breakdownText}\n` : '';

    let qrisAmountUnique = Number(inv.qris_amount_unique || 0) || 0;
    let qrisCode = Number(inv.qris_unique_code || 0) || 0;
    const qrisQrUrl = String(getSetting('qris_static_qr_url', '') || '').trim();
    const qrisPayloadSetting = String(getSetting('qris_static_payload', '') || '');
    const qrisEnabledRaw = getSetting('qris_static_enabled', true);
    const qrisEnabled = !(qrisEnabledRaw === false || qrisEnabledRaw === 'false' || qrisEnabledRaw === 0 || qrisEnabledRaw === '0');
    const hasStaticQris = qrisEnabled && (!!qrisQrUrl || !!String(qrisPayloadSetting || '').trim());

    const baseAmount = totalTagihan > 0 ? totalTagihan : Number(inv.amount || 0);

    if (hasStaticQris && String(inv.status) === 'unpaid' && (!qrisAmountUnique || !qrisCode || (qrisAmountUnique - qrisCode !== baseAmount))) {
      try {
        const ensured = uniqueCodeService.ensureInvoiceQrisUnique(inv, false);
        qrisAmountUnique = ensured.amountUnique;
        qrisCode = ensured.uniqueCode;
      } catch (_) {}
    }

    const normalizeQrisPayload = (raw) => {
      let s = String(raw || '').replace(/[\r\n\t]+/g, '').trim();
      const idx = s.indexOf('000201');
      if (idx > 0) s = s.slice(idx);
      const lastCrc = s.lastIndexOf('6304');
      if (lastCrc >= 0 && s.length >= lastCrc + 8) {
        s = s.slice(0, lastCrc + 8);
      }
      return s;
    };
    const crc16CcittFalse = (input) => {
      const s = String(input || '');
      let crc = 0xffff;
      for (let i = 0; i < s.length; i++) {
        crc ^= (s.charCodeAt(i) & 0xff) << 8;
        for (let b = 0; b < 8; b++) {
          if (crc & 0x8000) crc = ((crc << 1) ^ 0x1021) & 0xffff;
          else crc = (crc << 1) & 0xffff;
        }
      }
      return crc & 0xffff;
    };
    const parseEmvTlvString = (input) => {
      const raw = String(input || '').replace(/[\r\n\t]+/g, '').trim();
      if (!raw) throw new Error('QRIS payload kosong');
      if (raw.length < 8) throw new Error('QRIS payload terlalu pendek');
      const items = [];
      let i = 0;
      while (i < raw.length) {
        if (i + 4 > raw.length) throw new Error('QRIS payload TLV tidak valid');
        const tag = raw.slice(i, i + 2);
        const lenStr = raw.slice(i + 2, i + 4);
        if (!/^\d{2}$/.test(lenStr)) throw new Error('QRIS payload TLV length tidak valid');
        const len = Number(lenStr);
        const start = i + 4;
        const end = start + len;
        if (end > raw.length) throw new Error('QRIS payload TLV length melebihi data');
        const value = raw.slice(start, end);
        items.push({ tag, value });
        i = end;
      }
      return items;
    };
    const buildEmvTlvString = (items) => {
      const list = Array.isArray(items) ? items : [];
      let out = '';
      for (const it of list) {
        const tag = String(it?.tag || '');
        const value = String(it?.value ?? '');
        const len = value.length;
        if (!/^\d{2}$/.test(tag)) throw new Error('Tag TLV tidak valid');
        if (len > 99) throw new Error('TLV length > 99 tidak didukung');
        out += tag + String(len).padStart(2, '0') + value;
      }
      return out;
    };
    const convertStaticQrisToDynamic = (staticPayload, amount) => {
      const amt = Math.max(0, Math.floor(Number(amount || 0) || 0));
      if (!amt) throw new Error('Nominal QRIS dinamis tidak valid');
      const source = parseEmvTlvString(staticPayload)
        .filter(x => x && x.tag)
        .map(x => ({ tag: String(x.tag), value: String(x.value ?? '') }));
      const managed = new Set(['54', '55', '56', '57', '63']);
      const result = [];
      let amountInserted = false;
      for (const el of source) {
        if (managed.has(el.tag)) continue;
        if (el.tag === '01') {
          result.push({ tag: '01', value: '12' });
          continue;
        }
        if (el.tag === '58' && !amountInserted) {
          result.push({ tag: '54', value: String(amt) });
          amountInserted = true;
        }
        result.push(el);
      }
      if (!amountInserted) result.push({ tag: '54', value: String(amt) });
      const body = buildEmvTlvString(result);
      const partial = body + '6304';
      const crc = crc16CcittFalse(partial).toString(16).toUpperCase().padStart(4, '0');
      return partial + crc;
    };

    let _decodedCache = global.__adminQrisDecodedCache || { file: '', mtimeMs: 0, payload: '' };
    const decodeQrisPayloadFromUploadedQr = async () => {
      const m = String(qrisQrUrl || '').match(/^\/uploads\/qris\/([^/?#]+)$/i);
      if (!m || !m[1]) return '';
      const safeName = path.basename(String(m[1]));
      const filePath = path.join(__dirname, '../public/uploads/qris', safeName);
      let st = null;
      try {
        st = await fs.promises.stat(filePath);
      } catch {
        return '';
      }
      if (_decodedCache.file === safeName && _decodedCache.mtimeMs === st.mtimeMs && _decodedCache.payload) {
        return _decodedCache.payload;
      }
      try {
        const buf = await fs.promises.readFile(filePath);
        const img = await Jimp.read(buf);
        const rgba = new Uint8ClampedArray(img.bitmap.data.buffer, img.bitmap.data.byteOffset, img.bitmap.data.byteLength);
        const source = new RGBLuminanceSource(rgba, img.bitmap.width, img.bitmap.height);
        const bitmap = new BinaryBitmap(new HybridBinarizer(source));
        const reader = new MultiFormatReader();
        const hints = new Map();
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]);
        reader.setHints(hints);
        const decoded = reader.decode(bitmap);
        const text = typeof decoded?.getText === 'function' ? decoded.getText() : String(decoded?.text || '');
        const payload = normalizeQrisPayload(text);
        if (!payload) return '';
        _decodedCache = { file: safeName, mtimeMs: st.mtimeMs, payload };
        global.__adminQrisDecodedCache = _decodedCache;
        return payload;
      } catch {
        return '';
      }
    };

    const resolveQrisStaticPayload = async () => {
      const fromSetting = normalizeQrisPayload(qrisPayloadSetting);
      if (fromSetting) return fromSetting;
      return await decodeQrisPayloadFromUploadedQr();
    };

    // Generate Link Login
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    let baseUrl = String(getSetting('app_url', '') || `${protocol}://${host}`).replace(/\/+$/, '');
    try {
      const parsed = new URL(baseUrl);
      baseUrl = parsed.origin;
    } catch {}
    const loginLink = `${baseUrl}/customer/login`;
    const qrisJpgLink = `${baseUrl}/customer/qris.jpg?amount=${qrisAmountUnique}`;

    const comp = company();
    const defaultAutoBilling = `{Halo|Selamat Pagi|Yth.} Pelanggan {{nama}},\n\n{Ini adalah|Berikut} pengingat {sebelum tanggal jatuh tempo|pembayaran tagihan internet} Anda.\n\n📦 *Paket:* {{paket}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}\n📅 *Periode:* {{rincian}}\n\n{Mohon|Silakan} {segera lakukan|lakukan} pembayaran melalui portal pelanggan: {{link}}\n\n{Terima kasih atas perhatian dan kerja samanya.|Terima kasih.}\nSalam,\nAdmin ${comp}`;
    
    const defaultQris = `{Halo|Selamat Pagi|Yth.} Pelanggan {{nama}},\n\n{Berikut|Ini adalah} rincian tagihan manual + Kode Bayar QRIS Anda:\n\n📦 *Paket:* {{paket}}\n📅 *Periode:* {{periode}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}\n\n{{qris_qr}}\n\nPortal pelanggan: {{link}}\n\nTerima kasih.`;

    const templateQris = whatsappService.normalizeQrisManualTemplate(db.getAppSetting('whatsapp_billing_qris_message', defaultQris));
    const template = whatsappService.normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message', defaultAutoBilling));

    const isQrisCase = (qrisAmountUnique > 0 && qrisCode > 0);
    const finalNominal = qrisAmountUnique > 0 ? qrisAmountUnique : totalTagihan;
    const finalNominalStr = Number(finalNominal).toLocaleString('id-ID');
    const totalTagihanStr = Number(totalTagihan).toLocaleString('id-ID');

    const displayPeriode = summary.isMultiple
      ? `${rincianBulan}\n\n${rincianDetail}`.trim()
      : rincianBulan;

    const qrisJpgCaption = isQrisCase
      ? templateQris
          .replace(/{{nama}}/gi, customer.name || 'Pelanggan')
          .replace(/{{rincian_detail}}/gi, rincianDetail)
          .replace(/{{periode}}/gi, displayPeriode)
          .replace(/{{rincian}}/gi, displayPeriode)
          .replace(/{{paket}}/gi, inv.package_name || customer.package_name || '-')
          .replace(/{{qris_nominal}}/gi, finalNominalStr)
          .replace(/{{tagihan}}/gi, totalTagihanStr)
          .replace(/{{qris_kode}}/gi, String(qrisCode).padStart(3, '0'))
          .replace(/{{qris_qr}}/gi, 'Silakan scan gambar QRIS terlampir untuk melakukan pembayaran.')
          .replace(/{{link_portal}}/gi, loginLink)
          .replace(/{{link}}/gi, loginLink)
      : '';

    const formattedMsg = isQrisCase
      ? templateQris
          .replace(/{{nama}}/gi, customer.name || 'Pelanggan')
          .replace(/{{rincian_detail}}/gi, rincianDetail)
          .replace(/{{periode}}/gi, displayPeriode)
          .replace(/{{rincian}}/gi, displayPeriode)
          .replace(/{{paket}}/gi, inv.package_name || customer.package_name || '-')
          .replace(/{{qris_nominal}}/gi, finalNominalStr)
          .replace(/{{tagihan}}/gi, totalTagihanStr)
          .replace(/{{qris_kode}}/gi, String(qrisCode).padStart(3, '0'))
          .replace(/{{qris_qr}}/gi, `🔗 Link QRIS JPG: ${qrisJpgLink}`)
          .replace(/{{link_portal}}/gi, loginLink)
          .replace(/{{link}}/gi, loginLink)
      : template
          .replace(/{{nama}}/gi, customer.name || 'Pelanggan')
          .replace(/{{tagihan}}/gi, totalTagihanStr)
          .replace(/{{qris_nominal}}/gi, finalNominalStr)
          .replace(/{{rincian_detail}}/gi, rincianDetail)
          .replace(/{{periode}}/gi, displayPeriode)
          .replace(/{{rincian}}/gi, displayPeriode)
          .replace(/{{paket}}/gi, inv.package_name || customer.package_name || '-')
          .replace(/{{qris_kode}}/gi, String(qrisCode || 0).padStart(3, '0'))
          .replace(/{{qris_qr}}/gi, 'QRIS tersedia di portal pelanggan di bawah ini.')
          .replace(/{{link_portal}}/gi, loginLink)
          .replace(/{{link}}/gi, loginLink);

    let sent = false;
    if (isQrisCase) {
      try {
        const payloadNorm = await resolveQrisStaticPayload();
        if (payloadNorm) {
          const jpg = await qrisUtil.buildDynamicQrisJpgBuffer(payloadNorm, qrisAmountUnique, {
            customerName: customer.name,
            invoiceNumber: inv.invoice_number,
            packageName: inv.package_name || customer.package_name || '-'
          });
          sent = await sendWAImage(customer.phone, jpg, qrisJpgCaption);
        }
      } catch (e) {
        sent = false;
      }
    }
    if (!sent) {
      sent = await sendWA(customer.phone, formattedMsg);
    }
    if (!sent) throw new Error('Gagal mengirim pesan melalui WhatsApp Bot.');

    req.session._msg = { type: 'success', text: `Tagihan WhatsApp berhasil dikirim ke ${customer.name}.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal kirim WA: ' + e.message };
  }
  res.redirect('back');
});

router.post('/billing/:id/delete', requireAdminSession, (req, res) => {
  try {
    billingSvc.deleteInvoice(req.params.id);
    req.session._msg = { type: 'success', text: 'Tagihan berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('back');
});

// ─── TICKETS ───────────────────────────────────────────────────────────────
const ticketSvc = require('../services/ticketService');

router.get('/tickets', requireAdminSession, requireSidebarMenuAccess('tickets'), (req, res) => {
  const { status = 'all' } = req.query;
  const tickets = ticketSvc.getAllTickets(status);
  const stats = ticketSvc.getTicketStats();
  const customers = customerSvc.getAllCustomers();
  const techSvc = require('../services/techService');
  const technicians = techSvc.getAllTechnicians().filter(t => t.is_active === 1)
    .map(t => ({ ...t, name: adminSvc.cleanPersonName(t.name) }));
  
  res.render('admin/tickets', {
    title: 'Keluhan & Tugas Teknisi', company: company(), activePage: 'tickets',
    tickets, stats, customers, technicians, filterStatus: status, msg: flashMsg(req)
  });
});

// Arsip chat per tiket: khusus admin utama (kasir tidak ikut), bisa dicari,
// di-snapshot, dan diekspor sebagai transkrip teks.
function requireTicketChatArchiveAdmin(req, res, next) {
  if (req.session?.isCashier && !req.session?.isAdmin) {
    return res.status(403).json({ success: false, message: 'Arsip chat tiket khusus admin.' });
  }
  return next();
}
router.get('/tickets/chat-archives', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    res.json({ success: true, data: ticketChatArchives.listTicketChatArchives(db, {
      search: req.query.q || '', limit: req.query.limit
    }) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/tickets/:id/chat-archive', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    res.json({ success: true, data: ticketChatArchives.getTicketChatArchive(db, req.params.id, {
      search: req.query.q || '', limit: req.query.limit, offset: req.query.offset
    }) });
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.post('/tickets/:id/chat-archive', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
  try {
    const data = ticketChatArchives.archiveTicketChat(db, req.params.id, {
      archivedBy: req.session?.adminUser || 'Admin'
    });
    res.json({ success: true, message: 'Arsip chat tiket tersimpan.', data });
  } catch (e) {
    res.status(/tidak ditemukan/.test(e.message) ? 404 : 400)
      .json({ success: false, message: e.message });
  }
});
router.get('/tickets/:id/chat-archive/export', requireAdminSession, requireTicketChatArchiveAdmin, (req, res) => {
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

// ─── CHAT TEKNISI–PELANGGAN: admin melihat semua (kasir ditolak) ───
router.get('/ticket-chats', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('ticket_chats'), (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const { conversations, totalUnread } = ticketChatSvc.listConversationsForAdmin({ q, limit: 100 });
    const wantedId = parseInt(req.query.ticketId, 10) || (conversations[0] ? conversations[0].ticket_id : 0);
    let selected = null;
    let messages = [];
    if (wantedId) {
      const data = ticketChatSvc.listMessages({ role: 'admin', id: 0, name: 'Admin' }, wantedId, { limit: 200 });
      selected = data.ticket;
      messages = data.messages;
      ticketChatSvc.markRead({ role: 'admin', id: 0, name: 'Admin' }, wantedId);
    }
    res.render('admin/ticket_chats', {
      title: 'Chat Teknisi–Pelanggan', company: company(), activePage: 'ticket_chats',
      conversations, totalUnread, selected, messages, q, msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuka chat: ' + e.message };
    res.redirect('/admin/tickets');
  }
});
router.post('/ticket-chats/:id/messages', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('ticket_chats'),
  express.urlencoded({ extended: true }), (req, res) => {
    const ticketId = parseInt(req.params.id, 10) || 0;
    try {
      ticketChatSvc.postMessage(
        { role: 'admin', id: 0, name: String(req.session.adminName || req.session.username || 'Admin') },
        ticketId, { message: req.body.message });
      req.session._msg = { type: 'success', text: 'Pesan admin terkirim ke pelanggan dan teknisi.' };
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal mengirim pesan: ' + e.message };
    }
    res.redirect('/admin/ticket-chats?ticketId=' + ticketId);
  });

router.post('/tickets/create', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { customer_id, subject, message, technician_id, status } = req.body;
    if (!subject || !message) {
      req.session._msg = { type: 'error', text: 'Subjek dan Detail Pesan wajib diisi.' };
      return res.redirect('/admin/tickets');
    }

    const custId = customer_id ? parseInt(customer_id, 10) : 0;
    const techId = technician_id ? parseInt(technician_id, 10) : null;
    const ticketStatus = String(status || (techId ? 'in_progress' : 'open')).trim().toLowerCase();
    if (!['open', 'in_progress', 'pending'].includes(ticketStatus)) {
      req.session._msg = { type: 'error', text: 'Tiket baru tidak bisa langsung selesai: teknisi wajib mengerjakan dan mengirim laporan stok dulu (ada bahan terpakai atau tidak pakai bahan).' };
      return res.redirect('/admin/tickets');
    }

    const result = ticketSvc.createTicket(custId, subject, message, {
      technicianId: techId,
      status: ticketStatus
    });

    const ticketId = result.lastInsertRowid;
    req.session._msg = { type: 'success', text: 'Tiket/tugas baru berhasil dibuat!' };

    // Tugas/tiket baru (Imam 23 Des): WA admin + WA pelanggan
    // (bila ada pelanggan) + Telegram + aplikasi.
    try {
      const cust = custId ? customerSvc.getCustomerById(custId) : null;
      const techSvc = require('../services/techService');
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
          `📞 *Kontak:* ${cust ? cust.phone : '-'}\n` +
          `📍 *Alamat:* ${cust ? cust.address : '-'}\n` +
          `🛠️ *Teknisi:* ${tech ? tech.name : 'belum ditugaskan (semua teknisi via aplikasi)'}\n` +
          `📝 *Kendala/Tugas:* ${subject}\n` +
          `💬 *Detail Pesan:* ${message}\n\n` +
          `Silakan cek di portal teknisi/admin untuk menindaklanjuti.`
      });
      try {
        require('../services/techWaNotifyService').notifyTicketNew({
          ticketId: Number(ticketId), source: 'Admin' });
      } catch (_) {}
    } catch (tgErr) {
      console.error(`[AdminPortal] Telegram ticket create notification error: ${tgErr.message}`);
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membuat tiket: ' + e.message };
  }
  res.redirect('/admin/tickets');
});

router.post('/tickets/:id/update', requireAdminSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { status, technician_id, subject, message, edit_reason } = req.body;
    const ticketId = req.params.id;
    const oldTicket = ticketSvc.getTicketById(ticketId);
    if (!oldTicket) {
      req.session._msg = { type: 'error', text: 'Tiket tidak ditemukan.' };
      return res.redirect('/admin/tickets');
    }
    // Edit subjek/pesan (form terisi data lama). Bila berubah, alasan
    // wajib dan perubahan dicatat ke Log Aktivitas sesudah tersimpan.
    const contentChanged = subject !== undefined && message !== undefined &&
      (String(subject).trim() !== String(oldTicket.subject || '').trim() ||
       String(message).trim() !== String(oldTicket.message || '').trim());
    if (contentChanged && !String(edit_reason || '').trim()) {
      req.session._msg = { type: 'error', text: 'Alasan mengubah subjek/pesan keluhan wajib diisi.' };
      return res.redirect('back');
    }
    
    const techId = (technician_id && parseInt(technician_id, 10) > 0) ? parseInt(technician_id, 10) : null;
    if (['resolved', 'closed'].includes(String(status || '').toLowerCase()) && oldTicket &&
        (oldTicket.technician_id || techId) &&
        !['resolved', 'closed'].includes(String(oldTicket.status || '').toLowerCase())) {
      const hasStockReport = techStockReports.validTicketStockReport(Number(ticketId));
      if (!hasStockReport) {
        req.session._msg = { type: 'error', text: 'Tiket teknisi belum bisa diselesaikan: laporan stok wajib masuk dulu (ada bahan terpakai atau tidak pakai bahan).' };
        return res.redirect('/admin/tickets');
      }
    }
    if (contentChanged) ticketSvc.updateTicketContent(ticketId, { subject, message });
    ticketSvc.updateTicketStatus(ticketId, status, techId);
    if (contentChanged) {
      logAdminActivity(req, 'UPDATE', 'tickets',
        req.session.adminName || req.session.username || 'Admin',
        { message: `Subjek/pesan tiket #${ticketId} diubah dari "${String(oldTicket.subject || '').slice(0, 80)}" menjadi "${String(subject).trim().slice(0, 80)}". Alasan: ${String(edit_reason).trim().slice(0, 150)}` });
    }
    try { require('../services/techWaNotifyService').notifyTicketStatusChanged({
      ticketId: Number(ticketId), fromStatus: oldTicket?.status, toStatus: status, actorName: 'Admin' }); } catch (_) {}
    req.session._msg = { type: 'success', text: contentChanged ? 'Keluhan berhasil diperbarui (subjek/pesan, status & penugasan).' : 'Status & penugasan keluhan berhasil diperbarui.' };

    // Penugasan teknisi (Imam 23 Des): WA admin + WA pelanggan +
    // Telegram + aplikasi.
    if (techId && (!oldTicket || Number(oldTicket.technician_id) !== techId)) {
      try {
        const techSvc = require('../services/techService');
        const newTech = techSvc.getTechById(techId);
        const updatedTicket = ticketSvc.getTicketById(ticketId);
        if (newTech && updatedTicket) {
          require('../services/adminNotifyService').notify({
            dedupeKey: `ticket:assigned:${updatedTicket.id}:${techId}`,
            telegramDedupeKey: `ticket:assigned:${updatedTicket.id}:${techId}`,
            type: 'ticket_assigned', severity: 'info', immediate: true,
            title: `📌 Tiket #${updatedTicket.id} ditugaskan ke ${newTech.name}`,
            body: `${updatedTicket.customer_name || 'Pelanggan'}: ${updatedTicket.subject || ''}`,
            speech: `Tiket nomor ${updatedTicket.id} ditugaskan ke teknisi ${newTech.name}.`,
            payload: { ticketId: updatedTicket.id, technicianId: techId },
            telegramText: `📌 *PENUGASAN TIKET OLEH ADMIN*\n\n` +
              `🎫 *ID Tiket:* #${updatedTicket.id}\n` +
              `🛠️ *Teknisi:* ${newTech.name}\n` +
              `👤 *Pelanggan/Objek:* ${updatedTicket.customer_name}\n` +
              `📞 *Kontak:* ${updatedTicket.customer_phone || '-'}\n` +
              `📍 *Alamat:* ${updatedTicket.customer_address || '-'}\n` +
              `📝 *Kendala/Tugas:* ${updatedTicket.subject}\n` +
              `💬 *Detail Pesan:* ${updatedTicket.message}\n` +
              `📊 *Status:* ${status}\n\n` +
              `Silakan cek portal teknisi untuk memproses tugas ini.`
          });
          try {
            require('../services/techWaNotifyService').notifyTicketAssigned({
              ticketId: Number(updatedTicket.id), technicianId: techId, techName: newTech.name });
          } catch (_) {}
        }
      } catch (tgErr) {
        console.error(`[AdminPortal] Telegram assign notification error: ${tgErr.message}`);
      }
    }

    // Tiket selesai (Imam 23 Des): WA admin + WA pelanggan/user +
    // Telegram + aplikasi, satu pintu techWaNotify (dedupe+waGuard).
    if (['resolved', 'closed'].includes(String(status || '').toLowerCase()) && oldTicket) {
      // Retry tiket sudah selesai juga mengantre WA lagi; dedupe
      // per tiket+completed_at+nomor mencegah dobel.
      try {
        const ticket = ticketSvc.getTicketById(ticketId);
        if (ticket) {
          require('../services/techWaNotifyService').notifyTicketCompleted({
            ticket, techName: ticket.technician_name || 'Admin', extra: {}
          });
        }
      } catch (tgErr) {
        console.error(`[AdminPortal] Ticket resolved notification error: ${tgErr.message}`);
      }
    }

  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal update keluhan: ' + e.message };
  }
  res.redirect('back');
});

router.post('/tickets/:id/delete', requireAdminSession, (req, res) => {
  try {
    ticketSvc.deleteTicket(req.params.id);
    req.session._msg = { type: 'success', text: 'Keluhan berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus keluhan: ' + e.message };
  }
  res.redirect('back');
});

async function currentVoucherOmzetForReport() {
  try {
    // Snapshot bersama yang sama dengan Dashboard/NOC/APK: timeout
    // dan label sebagian omzet voucher tidak beda antar laporan.
    const snapshot = await require('../services/dashboardSnapshotService')
      .getDashboardSnapshot();
    return snapshot.voucherSource && snapshot.voucherSource.omzet
      ? snapshot.voucherSource.omzet : null;
  } catch (_) { return null; }
}
function voucherOmzetForReportMonth(year, month, currentOmzet) {
  const now = new Date();
  const curY = now.getFullYear(); const curM = now.getMonth() + 1;
  return voucherReportFinance.reconcileVoucherReportMonth({
    recorded: voucherReportFinance.recordedVoucherMonth(db, year, month),
    currentOmzet,
    isCurrentMonth: year === curY && month === curM,
    isPastMonth: year < curY || (year === curY && month < curM)
  });
}

// ─── REPORTS ───────────────────────────────────────────────────────────────
router.get('/reports', requireAdminSession, requireSidebarMenuAccess('reports'), async (req, res) => {
  const now = new Date();
  const _ry = parseInt(req.query.year, 10);
  const filterYear = (_ry >= 2000 && _ry <= now.getFullYear() + 2) ? _ry : now.getFullYear();
  const _rm = parseInt(req.query.month, 10);
  const filterMonth = (_rm >= 1 && _rm <= 12) ? _rm : (filterYear === now.getFullYear() ? (now.getMonth() + 1) : 1);
  const recentPayments = billingSvc.getRecentPayments(10);
  const topUnpaid = billingSvc.getTopUnpaid(5);
  const customerStats = customerSvc.getCustomerStats();
  const activeCustomers = customerStats.active;

  const yStr = String(filterYear);

  // 12-Month Detailed Breakdown
  const monthlyData = [];
  let cashInYear = 0;
  let expensesYear = 0;
  let revenueYearDirect = 0;
  let agentDepositYear = 0;
  let customCashInYear = 0;
  let voucherYear = 0; // kas voucher publik saja
  let voucherOmzetYear = 0;
  let voucherOmzetPartialLabels = [];
  const currentVoucherOmzet = await currentVoucherOmzetForReport();
  let donationYear = 0;

  for (let m = 1; m <= 12; m++) {
    const loopMStr = String(m).padStart(2, '0');

    // Tagihan menurut periode penagihan bulan m
    const invPeriod = db.prepare(`
      SELECT 
        COUNT(*) as total_invoices,
        SUM(CASE WHEN status IN ('paid','lunas') THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN status='unpaid' THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN status IN ('paid','lunas') THEN amount ELSE 0 END) as invoice_revenue,
        SUM(CASE WHEN status='unpaid' THEN amount ELSE 0 END) as unpaid_amount,
        SUM(CASE WHEN LOWER(COALESCE(status,'')) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count,
        SUM(CASE WHEN LOWER(COALESCE(status,'')) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END) as other_amount,
        SUM(amount) as total_amount
      FROM invoices 
      WHERE period_year = ? AND period_month = ?
    `).get(filterYear, m);

    // Kas masuk riil bulan berjalan:
    // 1. Tagihan langsung (bukan lewat saldo agen) yang dibayar pada bulan m
    const dirPaid = db.prepare(`
      SELECT SUM(amount) as t 
      FROM invoices 
      WHERE LOWER(COALESCE(status,'')) IN ('paid','lunas') 
        AND strftime('%Y', paid_at) = ? 
        AND strftime('%m', paid_at) = ? 
        AND (paid_by_name IS NULL OR paid_by_name NOT LIKE 'Agent %')
    `).get(yStr, loopMStr)?.t || 0;

    // 2. Deposit / topup saldo agen pada bulan m
    const agTopup = db.prepare(`
      SELECT SUM(amount_buy) as t 
      FROM agent_transactions 
      WHERE type='topup' 
        AND strftime('%Y', created_at) = ? 
        AND strftime('%m', created_at) = ?
    `).get(yStr, loopMStr)?.t || 0;

    // 3. Voucher hotspot online berbayar
    const vPaid = db.prepare(`
      SELECT SUM(price) as t 
      FROM public_voucher_orders 
      WHERE status IN ('paid','fulfilled') 
        AND strftime('%Y', COALESCE(paid_at, fulfilled_at, created_at)) = ? 
        AND strftime('%m', COALESCE(paid_at, fulfilled_at, created_at)) = ?
    `).get(yStr, loopMStr)?.t || 0;

    // 4. Donasi publik online
    const voucherOmzet = voucherOmzetForReportMonth(filterYear, m, currentVoucherOmzet);
    const donPaid = db.prepare(`
      SELECT SUM(COALESCE(qris_amount_unique, amount)) as t 
      FROM public_donation_orders 
      WHERE status='paid' 
        AND strftime('%Y', COALESCE(paid_at, created_at)) = ? 
        AND strftime('%m', COALESCE(paid_at, created_at)) = ?
    `).get(yStr, loopMStr)?.t || 0;

    // 5. Kas masuk manual
    const cIn = db.prepare(`
      SELECT SUM(amount) as t 
      FROM cash_in 
      WHERE strftime('%Y', date) = ? 
        AND strftime('%m', date) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const mIncome = dirPaid + agTopup + vPaid + donPaid + cIn;

    // Pengeluaran operasional & gaji pada bulan m
    const expReg = db.prepare(`
      SELECT SUM(amount) as t 
      FROM expenses 
      WHERE strftime('%Y', date) = ? 
        AND strftime('%m', date) = ?
    `).get(yStr, loopMStr)?.t || 0;

    // Modal produk digital historis pada bulan m
    const digiCost = db.prepare(`
      SELECT SUM(digi_price) as t 
      FROM agent_transactions 
      WHERE type='pulsa' 
        AND digi_status='sukses' 
        AND strftime('%Y', created_at) = ? 
        AND strftime('%m', created_at) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const mExpense = expReg + digiCost;
    const mNetProfit = mIncome - mExpense;

    cashInYear += mIncome;
    expensesYear += mExpense;
    revenueYearDirect += dirPaid;
    agentDepositYear += agTopup;
    customCashInYear += cIn;
    voucherYear += vPaid;
    voucherOmzetYear += voucherOmzet.amount;
    if (voucherOmzet.partialLabel) voucherOmzetPartialLabels.push(voucherOmzet.partialLabel);
    donationYear += donPaid;

    monthlyData.push({
      month: m,
      total_invoices: invPeriod?.total_invoices || 0,
      paid_count: invPeriod?.paid_count || 0,
      unpaid_count: invPeriod?.unpaid_count || 0,
      revenue: invPeriod?.invoice_revenue || 0,
      unpaid_amount: Number(invPeriod?.unpaid_amount || 0),
      other_count: Number(invPeriod?.other_count || 0),
      other_amount: Number(invPeriod?.other_amount || 0),
      total_amount: Number(invPeriod?.total_amount || 0),
      income: mIncome,
      cash_components: { direct: dirPaid, agent_topup: agTopup, voucher: vPaid, donation: donPaid, manual: cIn },
      voucher_omzet: voucherOmzet,
      expense: mExpense,
      net_profit: mNetProfit
    });
  }

  // Total invoice billing revenue for whole year
  const revenueYearAllRow = db.prepare(
    "SELECT SUM(amount) as t FROM invoices WHERE status IN ('paid','lunas') AND period_year = ?"
  ).get(filterYear);
  const totalRevenue = Number(revenueYearAllRow?.t || 0) + voucherOmzetYear + donationYear + customCashInYear;

  // Selected Month Figures
  const selectedMonthObj = monthlyData[filterMonth - 1] || { income: 0, expense: 0, net_profit: 0, revenue: 0 };
  const cashInThisMonth = selectedMonthObj.income;
  const expensesMonth = selectedMonthObj.expense;
  const netProfitMonth = selectedMonthObj.net_profit;
  const thisMonth = selectedMonthObj.revenue;

  const netProfitYear = cashInYear - expensesYear;

  // Piutang SEMUA periode (bukan hanya bulan terpilih) — label di layar
  // wajib menyebut cakupan ini, plus angka periode terpilih pembandingnya,
  // agar tidak terkesan jauh dari sisa tagihan bulan berjalan di dashboard.
  const _split = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
  const pendingAmount = _split.dueAmount;
  const pendingCount = _split.dueCount;
  const pendingFutureAmount = _split.futureAmount;
  const pendingFutureCount = _split.futureCount;
  const pendingAllAmount = _split.allAmount;
  const pendingAllCount = _split.allCount;
  const pendingPeriodRow = db.prepare("SELECT SUM(amount) as t, COUNT(*) as c FROM invoices WHERE status='unpaid' AND period_month = ? AND period_year = ?").get(filterMonth, filterYear);
  const pendingPeriodAmount = Number(pendingPeriodRow?.t || 0);
  const pendingPeriodCount = Number(pendingPeriodRow?.c || 0);

  const expensesByCategory = db.prepare("SELECT COALESCE(NULLIF(TRIM(category),''),'Tanpa Kategori') as category, SUM(amount) as total FROM expenses WHERE strftime('%Y', date) = ? GROUP BY 1").all(yStr);
  const digiflazzCostYear = Number(db.prepare("SELECT SUM(digi_price) as t FROM agent_transactions WHERE type='pulsa' AND digi_status='sukses' AND strftime('%Y', created_at) = ?").get(yStr)?.t || 0);
  if (digiflazzCostYear > 0) {
    expensesByCategory.push({ category: 'Modal Produk Digital (riwayat)', total: digiflazzCostYear });
  }
  expensesByCategory.sort((a, b) => b.total - a.total);

  res.render('admin/reports', {
    title: 'Laporan Laba / Rugi', company: company(), activePage: 'reports',
    filterYear, filterMonth, monthlyData, chartData: monthlyData, recentPayments, topUnpaid,
    totalRevenue,
    revenueComponents: { invoicePeriod: Number(revenueYearAllRow?.t || 0), voucherOnline: voucherYear, voucherOmzet: voucherOmzetYear, voucherPartialLabel: [...new Set(voucherOmzetPartialLabels)].join('; ') || null, donation: donationYear, manual: customCashInYear },
    thisMonth,
    pendingAmount,
    pendingCount,
    pendingFutureAmount,
    pendingFutureCount,
    pendingAllAmount,
    pendingAllCount,
    pendingPeriodAmount,
    pendingPeriodCount,
    activeCustomers,
    customerStats,
    agentDepositYear,
    customCashInYear,
    revenueYearDirect,
    voucherYear,
    voucherOmzetYear,
    voucherOmzetPartialLabel: [...new Set(voucherOmzetPartialLabels)].join('; ') || null,
    donationYear,
    cashComponentsYear: { direct: revenueYearDirect, agent_topup: agentDepositYear, voucher: voucherYear, donation: donationYear, manual: customCashInYear },
    cashComponentsMonth: selectedMonthObj.cash_components || { direct: 0, agent_topup: 0, voucher: 0, donation: 0, manual: 0 },
    weeklyReport: anomalyHealthSvc.getWeeklyReport(getCurrentDateInTimezone()),
    cashInYear,
    cashInThisMonth,
    expensesYear,
    expensesMonth,
    netProfitYear,
    netProfitMonth,
    expensesByCategory
  });
});

router.get('/reports/print', requireAdminSession, requireSidebarMenuAccess('reports'), async (req, res) => {
  const filterYear = parseInt(req.query.year) || new Date().getFullYear();
  const yStr = String(filterYear);
  const settings = getSettingsWithCache();
  const activeCustomers = customerSvc.getCustomerStats().active;

  // Reconciled 12-Month Detailed Breakdown
  const monthlyData = [];
  let cashInYear = 0;
  let expensesYear = 0;
  let voucherOmzetYear = 0;
  let voucherOmzetPartialLabels = [];
  const currentVoucherOmzet = await currentVoucherOmzetForReport();

  for (let m = 1; m <= 12; m++) {
    const loopMStr = String(m).padStart(2, '0');

    const invPeriod = db.prepare(`
      SELECT 
        COUNT(*) as total_invoices,
        SUM(CASE WHEN status IN ('paid','lunas') THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN status='unpaid' THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN status IN ('paid','lunas') THEN amount ELSE 0 END) as invoice_revenue,
        SUM(CASE WHEN status='unpaid' THEN amount ELSE 0 END) as unpaid_amount,
        SUM(CASE WHEN LOWER(COALESCE(status,'')) NOT IN ('paid','lunas','unpaid') THEN 1 ELSE 0 END) as other_count,
        SUM(CASE WHEN LOWER(COALESCE(status,'')) NOT IN ('paid','lunas','unpaid') THEN amount ELSE 0 END) as other_amount,
        SUM(amount) as total_amount
      FROM invoices 
      WHERE period_year = ? AND period_month = ?
    `).get(filterYear, m);

    const dirPaid = db.prepare(`
      SELECT SUM(amount) as t 
      FROM invoices 
      WHERE LOWER(COALESCE(status,'')) IN ('paid','lunas') 
        AND strftime('%Y', paid_at) = ? 
        AND strftime('%m', paid_at) = ? 
        AND (paid_by_name IS NULL OR paid_by_name NOT LIKE 'Agent %')
    `).get(yStr, loopMStr)?.t || 0;

    const agTopup = db.prepare(`
      SELECT SUM(amount_buy) as t 
      FROM agent_transactions 
      WHERE type='topup' 
        AND strftime('%Y', created_at) = ? 
        AND strftime('%m', created_at) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const vPaid = db.prepare(`
      SELECT SUM(price) as t 
      FROM public_voucher_orders 
      WHERE status IN ('paid','fulfilled') 
        AND strftime('%Y', COALESCE(paid_at, fulfilled_at, created_at)) = ? 
        AND strftime('%m', COALESCE(paid_at, created_at)) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const voucherOmzet = voucherOmzetForReportMonth(filterYear, m, currentVoucherOmzet);
    const donPaid = db.prepare(`
      SELECT SUM(COALESCE(qris_amount_unique, amount)) as t 
      FROM public_donation_orders 
      WHERE status='paid' 
        AND strftime('%Y', COALESCE(paid_at, created_at)) = ? 
        AND strftime('%m', COALESCE(paid_at, created_at)) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const cIn = db.prepare(`
      SELECT SUM(amount) as t 
      FROM cash_in 
      WHERE strftime('%Y', date) = ? 
        AND strftime('%m', date) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const mIncome = dirPaid + agTopup + vPaid + donPaid + cIn;

    const expReg = db.prepare(`
      SELECT SUM(amount) as t 
      FROM expenses 
      WHERE strftime('%Y', date) = ? 
        AND strftime('%m', date) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const digiCost = db.prepare(`
      SELECT SUM(digi_price) as t 
      FROM agent_transactions 
      WHERE type='pulsa' 
        AND digi_status='sukses' 
        AND strftime('%Y', created_at) = ? 
        AND strftime('%m', created_at) = ?
    `).get(yStr, loopMStr)?.t || 0;

    const mExpense = expReg + digiCost;
    const mNetProfit = mIncome - mExpense;

    cashInYear += mIncome;
    expensesYear += mExpense;
    voucherOmzetYear += voucherOmzet.amount;
    if (voucherOmzet.partialLabel) voucherOmzetPartialLabels.push(voucherOmzet.partialLabel);

    monthlyData.push({
      month: m,
      total_invoices: invPeriod?.total_invoices || 0,
      paid_count: invPeriod?.paid_count || 0,
      unpaid_count: invPeriod?.unpaid_count || 0,
      revenue: invPeriod?.invoice_revenue || 0,
      unpaid_amount: Number(invPeriod?.unpaid_amount || 0),
      other_count: Number(invPeriod?.other_count || 0),
      other_amount: Number(invPeriod?.other_amount || 0),
      total_amount: Number(invPeriod?.total_amount || 0),
      income: mIncome,
      cash_components: { direct: dirPaid, agent_topup: agTopup, voucher: vPaid, donation: donPaid, manual: cIn },
      voucher_omzet: voucherOmzet,
      expense: mExpense,
      net_profit: mNetProfit
    });
  }

  const netProfitYear = cashInYear - expensesYear;
  const cashComponentsYear = monthlyData.reduce((acc, m) => {
    const c = m.cash_components || {};
    acc.direct += Number(c.direct || 0); acc.agent_topup += Number(c.agent_topup || 0);
    acc.voucher += Number(c.voucher || 0); acc.donation += Number(c.donation || 0);
    acc.manual += Number(c.manual || 0); return acc;
  }, { direct: 0, agent_topup: 0, voucher: 0, donation: 0, manual: 0 });

  // Piutang tertagih = periode berjalan & sebelumnya, sama persis dengan
  // kartu di layar laporan; periode depan dicetak terpisah.
  const _splitPrint = receivablePeriod.getReceivableSplit(db, getCurrentDateInTimezone());
  const pendingAmount = _splitPrint.dueAmount;
  const pendingCount = _splitPrint.dueCount;
  const pendingFutureAmount = _splitPrint.futureAmount;
  const pendingFutureCount = _splitPrint.futureCount;
  const pendingAllAmount = _splitPrint.allAmount;
  const pendingAllCount = _splitPrint.allCount;

  const expensesByCategory = db.prepare("SELECT COALESCE(NULLIF(TRIM(category),''),'Tanpa Kategori') as category, SUM(amount) as total FROM expenses WHERE strftime('%Y', date) = ? GROUP BY 1").all(yStr);
  const digiflazzCostYear = Number(db.prepare("SELECT SUM(digi_price) as t FROM agent_transactions WHERE type='pulsa' AND digi_status='sukses' AND strftime('%Y', created_at) = ?").get(yStr)?.t || 0);
  if (digiflazzCostYear > 0) {
    expensesByCategory.push({ category: 'Modal Produk Digital (riwayat)', total: digiflazzCostYear });
  }
  expensesByCategory.sort((a, b) => b.total - a.total);

  res.render('admin/reports_print', {
    company: company(),
    settings,
    filterYear,
    cashInYear,
    expensesYear,
    netProfitYear,
    pendingAmount,
    pendingCount,
    pendingFutureAmount,
    pendingFutureCount,
    pendingAllAmount,
    pendingAllCount,
    activeCustomers,
    monthlyData,
    voucherOmzetYear,
    voucherOmzetPartialLabel: [...new Set(voucherOmzetPartialLabels)].join('; ') || null,
    cashComponentsYear,
    weeklyReport: anomalyHealthSvc.getWeeklyReport(getCurrentDateInTimezone()),
    expensesByCategory,
    formatDateLocal,
    getNowLocal
  });
});

router.get('/reports/export-csv', requireAdminSession, requireSidebarMenuAccess('reports'), async (req, res) => {
  const filterYear = parseInt(req.query.year) || new Date().getFullYear();
  const _rm = parseInt(req.query.month, 10);
  const filterMonth = (_rm >= 1 && _rm <= 12) ? _rm : null;
  const yStr = filterMonth ? `${filterYear}-${String(filterMonth).padStart(2, '0')}` : String(filterYear);
  const periodLen = yStr.length;

  // Ambil data detail pengeluaran & pemasukan
  const expenses = db.prepare("SELECT date, category, amount, description FROM expenses WHERE substr(date, 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  const cashIn = db.prepare("SELECT date, category, amount, description FROM cash_in WHERE substr(date, 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  const voucherOrders = db.prepare("SELECT COALESCE(paid_at, fulfilled_at, created_at) as date, profile_name AS plan_name, price, buyer_phone FROM public_voucher_orders WHERE status IN ('paid','fulfilled') AND substr(COALESCE(paid_at, fulfilled_at, created_at), 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  const sellerVoucherSales = db.prepare("SELECT created_at as date, profile_name AS plan_name, amount_sell AS price, agent_id FROM agent_transactions WHERE type='voucher_sale' AND substr(created_at, 1, ?) = ? ORDER BY date ASC").all(periodLen, yStr);
  const currentVoucherOmzet = await currentVoucherOmzetForReport();
  const voucherMonths = filterMonth ? [filterMonth] : [1,2,3,4,5,6,7,8,9,10,11,12];
  const voucherOmzetRows = voucherMonths.map(m => ({ month: m, ...voucherOmzetForReportMonth(filterYear, m, currentVoucherOmzet) }));
  const voucherOmzetTotal = voucherOmzetRows.reduce((a, r) => a + Number(r.amount || 0), 0);
  const voucherOmzetPartial = [...new Set(voucherOmzetRows.map(r => r.partialLabel).filter(Boolean))].join('; ');

  // Sel CSV aman: kutip di-escape, awalan = + - @ dinetralkan (formula injection).
  const csvCell = (v) => {
    let t = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return '"' + t.replace(/"/g, '""') + '"';
  };
  let csvContent = `Laporan Keuangan ${company()} - Periode ${yStr}\n`;
  csvContent += 'Catatan: Omzet voucher = Seller tercatat + publik tercatat + aktivasi Mikhmon belum tercatat (bulan berjalan). Kas riil tidak menambah penjualan Seller/aktivasi fisik lagi agar tidak dobel dengan topup/setoran.\n\n';
  // Ringkasan 5 komponen Kas Masuk Riil (definisi sama dengan Laporan):
  const _sumYear = (sql) => Number(db.prepare(sql).get(periodLen, yStr)?.t || 0);
  const _comp = {
    direct: _sumYear("SELECT SUM(amount) as t FROM invoices WHERE LOWER(COALESCE(status,'')) IN ('paid','lunas') AND substr(paid_at, 1, ?) = ? AND (paid_by_name IS NULL OR paid_by_name NOT LIKE 'Agent %')"),
    agent_topup: _sumYear("SELECT SUM(amount_buy) as t FROM agent_transactions WHERE type='topup' AND substr(created_at, 1, ?) = ?"),
    voucher: _sumYear("SELECT SUM(price) as t FROM public_voucher_orders WHERE status IN ('paid','fulfilled') AND substr(COALESCE(paid_at, fulfilled_at, created_at), 1, ?) = ?"),
    donation: _sumYear("SELECT SUM(COALESCE(qris_amount_unique, amount)) as t FROM public_donation_orders WHERE status='paid' AND substr(COALESCE(paid_at, created_at), 1, ?) = ?"),
    manual: _sumYear("SELECT SUM(amount) as t FROM cash_in WHERE substr(date, 1, ?) = ?"),
  };
  csvContent += '=== RINGKASAN KAS MASUK RIIL ===\nKomponen,Nominal\n';
  csvContent += `Tagihan langsung,${_comp.direct}\nTopup saldo Seller Voucher,${_comp.agent_topup}\nVoucher publik (kas),${_comp.voucher}\nDonasi online,${_comp.donation}\nKas manual lain-lain,${_comp.manual}\n`;
  csvContent += `TOTAL KAS MASUK RIIL,${_comp.direct + _comp.agent_topup + _comp.voucher + _comp.donation + _comp.manual}\n\n`;
  csvContent += '=== REKONSILIASI OMZET VOUCHER (bukan tambahan kas) ===\nBulan,Omzet voucher,Seller tercatat,Publik tercatat,Aktivasi Mikhmon belum tercatat,Catatan\n';
  voucherOmzetRows.forEach(r => {
    csvContent += `${filterYear}-${String(r.month).padStart(2, '0')},${r.amount},${r.sellerRecorded?.amount || 0},${r.publicRecorded?.amount || 0},${r.activationUnrecorded?.amount === null || r.activationUnrecorded?.amount === undefined ? 'belum terbaca' : r.activationUnrecorded.amount},${csvCell(r.partialLabel || r.source || '')}\n`;
  });
  csvContent += `TOTAL OMZET VOUCHER,${voucherOmzetTotal},,,,${csvCell(voucherOmzetPartial)}\n\n`;
  
  csvContent += "=== DATA PENGELUARAN ===\nTanggal,Kategori,Nominal,Deskripsi\n";
  let csvExpTotal = 0;
  expenses.forEach(e => {
    csvExpTotal += Number(e.amount) || 0;
    csvContent += `${csvCell(e.date)},${csvCell(e.category || 'Tanpa Kategori')},${Number(e.amount) || 0},${csvCell(e.description || '')}\n`;
  });
  csvContent += `,TOTAL PENGELUARAN,${csvExpTotal},\n`;

  csvContent += "\n=== DATA KAS MASUK TAMBAHAN ===\nTanggal,Sumber/Kategori,Nominal,Deskripsi\n";
  let csvCashTotal = 0;
  cashIn.forEach(c => {
    csvCashTotal += Number(c.amount) || 0;
    csvContent += `${csvCell(c.date)},${csvCell(c.category || 'Tanpa Kategori')},${Number(c.amount) || 0},${csvCell(c.description || '')}\n`;
  });
  csvContent += `,TOTAL KAS MASUK MANUAL,${csvCashTotal},\n`;

  if (voucherOrders.length > 0 || sellerVoucherSales.length > 0) {
    csvContent += "\n=== DATA PENJUALAN VOUCHER TERCATAT ===\nTanggal,Sumber,Paket,Nominal,Keterangan\n";
    let csvVchTotal = 0;
    voucherOrders.forEach(v => {
      csvVchTotal += Number(v.price) || 0;
      csvContent += `${csvCell(v.date)},Publik,${csvCell(v.plan_name || '-')},${Number(v.price) || 0},${csvCell(v.buyer_phone || '')}\n`;
    });
    sellerVoucherSales.forEach(v => {
      csvVchTotal += Number(v.price) || 0;
      csvContent += `${csvCell(v.date)},Seller Voucher,${csvCell(v.plan_name || '-')},${Number(v.price) || 0},${csvCell('Seller #' + (v.agent_id || '-'))}\n`;
    });
    csvContent += `,TOTAL VOUCHER TERCATAT,,${csvVchTotal},Aktivasi Mikhmon belum tercatat ada di rekonsiliasi omzet di atas\n`;
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="Laporan_Keuangan_${yStr}.csv"`);
  res.send(csvContent);
});

// ─── SETTINGS ──────────────────────────────────────────────────────────────
router.get('/sidebar-settings', requireAdminSession, (req, res) => {
  res.render('admin/sidebar_settings', {
    title: 'Pengaturan Sidebar',
    company: company(),
    activePage: 'sidebar_settings',
    msg: flashMsg(req),
    canManageSidebar: Boolean(req.session?.isAdmin),
    menuConfigs: sidebarMenuSvc.getConfigMenus(req.session),
    featureContactPhone: sidebarMenuSvc.getFeatureContactPhone(),
    premiumLock: sidebarMenuSvc.getPremiumLockInfo()
  });
});

router.post('/sidebar-settings', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const activationCode = String(req.body.activation_code || '').trim();
    const menuStates = sidebarMenuSvc.sanitizeMenuStates(req.body.menu_state || {});
    // Kode aktivasi sekali pakai hanya diminta saat membuka menu premium
    // di instalasi baru yang belum aktif lifetime. Mengatur menu inti,
    // menyembunyikan/mengunci lagi, instalasi lama, dan device yang sudah
    // aktif lifetime tidak dimintai kode.
    const change = sidebarMenuSvc.validateMenuStateChange(
      sidebarMenuSvc.getStoredMenuStates(), menuStates);
    let activationSerial = null;
    if (activationCode) {
      // Kode yang dimasukkan selalu ditukar/ditolak secara eksplisit agar
      // kode bekas atau kode device lain tidak terkesan berhasil.
      const redeemed = sidebarMenuSvc.redeemActivationCode(activationCode);
      if (!redeemed.ok) throw new Error(redeemed.message);
      activationSerial = redeemed.serial;
    } else if (change.requiresActivationCode) {
      const info = sidebarMenuSvc.getPremiumLockInfo();
      throw new Error(
        'Menu premium memerlukan kode aktivasi lifetime Rp250.000 untuk 1 device. ' +
        'Kirim bukti donasi + ID instalasi ' + info.installId +
        ' lewat WhatsApp ' + sidebarMenuSvc.getFeatureContactPhone() +
        ' untuk verifikasi manual, lalu masukkan kode sekali pakai khusus device ini.');
    }

    const success = sidebarMenuSvc.saveMenuStates(menuStates);
    if (!success) throw new Error('Gagal menyimpan pengaturan sidebar');

    if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
      auditSvc.logAuditTrail({
        action: 'UPDATE',
        entity_type: 'sidebar_settings',
        entity_id: 'global',
        actor_type: req.session?.isAdmin ? 'admin' : 'cashier',
        actor_id: String(req.session?.adminUser || req.session?.cashierUsername || ''),
        actor_name: req.session?.adminUser || req.session?.cashierName || 'Admin',
        details: { menuStates, activation_serial: activationSerial, premium_activated: Boolean(activationSerial) },
        ip_address: req.ip,
        user_agent: req.get('user-agent')
      });
    }

    req.session._msg = { type: 'success', text: activationSerial ? 'Aktivasi premium lifetime berhasil untuk device ini. Pengaturan sidebar berhasil disimpan.' : 'Pengaturan sidebar berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyimpan pengaturan sidebar: ' + e.message };
  }
  res.redirect('/admin/sidebar-settings');
});

router.get('/settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), (req, res) => {
  const rawSettings = getSettings();
  const settings = settingsForRender(rawSettings);
  // Nilai lama bisa tersimpan sebagai string "false"/"0": normalkan agar
  // pilihan Aktif/Nonaktif di form sama dengan yang dijalankan server.
  settings.auto_backup_enabled = backupSvc.parseBooleanSetting(rawSettings.auto_backup_enabled, true);
  settings.telegram_enabled = backupSvc.parseBooleanSetting(rawSettings.telegram_enabled, false);
  settings.auto_backup_schedule = String(rawSettings.auto_backup_schedule || backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE);
  settings.whatsapp_broadcast_delay = getBroadcastDelaySeconds();
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  const baseUrl = (settings && settings.app_url ? String(settings.app_url) : `${protocol}://${host}`).replace(/\/+$/, '');
  const paymentWebhookUrl = `${baseUrl}/customer/payment/callback`;
  res.render('admin/settings', {
    title: 'Pengaturan Sistem', company: company(), activePage: 'settings',
    settings, msg: flashMsg(req),
    paymentWebhookUrl,
    telegramNotifyStatus: (() => { try { return require('../utils/telegramGuard').status(); } catch (_) { return null; } })(),
    // Password operasional perangkat tampil penuh khusus admin;
    // token/API key/QRIS/admin login tetap tidak ditanam.
    operationalPasswordDisplay: {
      genieacs_password: String(rawSettings.genieacs_password || ''),
      mikrotik_password: String(rawSettings.mikrotik_password || '')
    },
    qrisStaticPayloadSaved: Boolean(String(rawSettings.qris_static_payload || '').trim()),
    donationQrisPayloadSaved: Boolean(String(rawSettings.donation_qris_payload || '').trim())
  });
});


// Pengaturan -> MikroTik: penandaan interface hanya di aplikasi.
// Admin saja; tidak mengubah port/interface MikroTik.
router.get('/api/settings/mikrotik-interfaces', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getMikrotikInterfaceSetup();
    return res.json({ ok: true, ...data });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'Data interface MikroTik belum terbaca: ' + e.message });
  }
});
router.post('/api/settings/mikrotik-interface-role', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), express.json(), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const nocService = require('../services/nocService');
    const data = Array.isArray(req.body && req.body.assignments)
      ? await nocService.setMikrotikInterfaceRoles(req.body.routerId, req.body.assignments)
      : await nocService.setMikrotikInterfaceRole(
        req.body && req.body.routerId,
        req.body && req.body.interfaceName,
        req.body && req.body.role
      );
    return res.json({ ok: true, message: 'Pilihan interface tersimpan. Berlaku langsung tanpa restart.', ...data });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
});

// URL webhook MacroDroid lengkap (berisi secret_key) TIDAK ditanam di HTML.
// Tombol salin mengambilnya dari endpoint admin terautentikasi ini sesaat
// sebelum menyalin; respons no-store agar tidak mengendap di cache.
router.get('/api/settings/macro-webhook-url', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('settings'), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const secret = String(getSetting('webhook_secret', '') || process.env.MY_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return res.status(404).json({ ok: false, error: 'Secret webhook belum dikonfigurasi di server.' });
  }
  const settings = getSettings();
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const base = String(settings.public_base_url || settings.app_url || `${protocol}://${req.get('host')}`).replace(/\/+$/, '');
  return res.json({
    ok: true,
    url: base + '/api/webhook/v1/payment-notif?secret_key=' + encodeURIComponent(secret)
  });
});

router.get('/ewallet-logs', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('ewallet_logs'), (req, res) => {
  const settings = settingsForRender(getSettings());
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  const baseUrl = (settings && settings.app_url ? String(settings.app_url) : `${protocol}://${host}`).replace(/\/+$/, '');
  const paymentWebhookUrl = `${baseUrl}/customer/payment/callback`;
  res.render('admin/settings', {
    title: 'Log Notifikasi E-Wallet', company: company(), activePage: 'ewallet_logs',
    settings, msg: flashMsg(req),
    paymentWebhookUrl,
    viewMode: 'ewallet_logs'
  });
});

router.post('/settings/qris-upload', requireAdminSession, restrictToAdmin, qrisUpload.single('qris_file'), async (req, res) => {
  try {
    const f = req.file;
    if (!f || !f.buffer || !f.originalname) throw new Error('File QRIS tidak ditemukan');

    const ext = String(path.extname(f.originalname || '') || '').toLowerCase();
    const allowedExt = new Set(['.png', '.jpg', '.jpeg', '.webp']);
    const allowedMime = new Set(['image/png', 'image/jpeg', 'image/webp']);
    if (!allowedExt.has(ext) || !allowedMime.has(String(f.mimetype || '').toLowerCase())) {
      throw new Error('Format file tidak didukung. Gunakan PNG/JPG/WebP');
    }

    const dir = path.join(__dirname, '../public/uploads/qris');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const name = `qris-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    const fullPath = path.join(dir, name);
    fs.writeFileSync(fullPath, f.buffer);

    const url = `/uploads/qris/${name}`;
    let payload = '';
    const payloadFromClient = String(req.body?.qris_payload || '').trim();
    try {
      if (payloadFromClient) {
        payload = payloadFromClient.replace(/[\r\n\t]+/g, '').trim();
      } else {
        payload = await extractQrTextFromImageBuffer(f.buffer);
      }
      if (!payload.startsWith('000201')) payload = '';
      if (payload.includes('Boku Labs') || payload.includes('ID1026517082354') || payload.toLowerCase().includes('tipzy')) {
        throw new Error('Payload QRIS ini terdeteksi sebagai QRIS penyerang / tidak diizinkan.');
      }
    } catch (e) {
      if (e.message && e.message.includes('terdeteksi sebagai QRIS penyerang')) throw e;
      payload = '';
    }

    const ok = saveSettings({ qris_static_qr_url: url, qris_static_enabled: true, ...(payload ? { qris_static_payload: payload } : {}) });
    if (!ok) throw new Error('Gagal menyimpan pengaturan QRIS');

    if (payload) {
      req.session._msg = { type: 'success', text: 'QRIS berhasil di-upload. Payload QRIS berhasil terbaca otomatis.' };
    } else {
      req.session._msg = { type: 'success', text: 'QRIS berhasil di-upload, tetapi payload QRIS tidak terbaca otomatis. Silakan isi QRIS Static Payload (String) secara manual.' };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal upload QRIS: ' + (e?.message || e) };
  }
  res.redirect('/admin/settings');
});

router.post('/settings/logo-upload', requireAdminSession, restrictToAdmin, qrisUpload.single('logo_file'), async (req, res) => {
  try {
    const f = req.file;
    if (!f || !f.buffer || !f.originalname) throw new Error('File logo tidak ditemukan');

    const ext = String(path.extname(f.originalname || '') || '').toLowerCase();
    const allowedExt = new Set(['.png', '.jpg', '.jpeg', '.webp']);
    const allowedMime = new Set(['image/png', 'image/jpeg', 'image/webp']);
    if (!allowedExt.has(ext) || !allowedMime.has(String(f.mimetype || '').toLowerCase())) {
      throw new Error('Format file tidak didukung. Gunakan PNG/JPG/WebP');
    }

    const dir = path.join(__dirname, '../public/img');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const fullPath = path.join(dir, 'logo.png');
    fs.writeFileSync(fullPath, f.buffer);

    req.session._msg = { type: 'success', text: 'Logo aplikasi berhasil diperbarui!' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal upload logo: ' + (e?.message || e) };
  }
  res.redirect('/admin/settings');
});

// Halaman Digiflazz dihapus Imam 2026-12-21 karena tidak digunakan.
// Data historis dipertahankan; permukaan admin wajib 404 jujur.
router.all(['/digiflazz', '/digiflazz/*'], requireAdminSession, restrictToAdmin, (req, res) => {
  return res.status(404).send('Halaman Digiflazz sudah dihapus dan tidak digunakan lagi.');
});

// Nama PM2 + port health-check mengikuti proses yang BENAR-BENAR jalan:
// - PM2 mengisi process.env.name dengan nama app aktual (mis. billing-rtrw)
//   dan pm_id bila proses di bawah PM2. Settings contoh lama
//   "gobesnet-billing" tidak boleh mengalahkan nama aktual itu.
// - Port listen berasal dari server_port settings (app-customer.js tidak
//   memakai env PORT), dan port aktual socket request ini adalah bukti
//   paling kuat; global.appSettings.port sudah diperbarui sesudah listen
//   (termasuk fallback port+1000).
function resolveUpdateRuntime(req) {
  const underPm2 = process.env.pm_id !== undefined;
  const actualName = underPm2 ? String(process.env.name || '').trim() : '';
  const configured = String(getSetting('pm2_app_name', '') || '').trim();
  const pm2AppName = actualName
    || (configured && configured !== 'gobesnet-billing' ? configured : 'billing-rtrw');
  const socketPort = Number(req && req.socket && req.socket.localPort) || 0;
  const runningPort = Number(global.appSettings && global.appSettings.port) || 0;
  const configuredPort = Number(getSetting('server_port', 3001)) || 0;
  const port = socketPort || runningPort || configuredPort || 3001;
  return { pm2AppName, port };
}

function noStoreUpdate(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
}

router.get('/update', requireAdminSession, requireSidebarMenuAccess('update'), restrictToAdmin, (req, res) => {
  noStoreUpdate(res);
  const repoRoot = path.resolve(__dirname, '..');
  if (!req.session._gobesnetUpdateToken) {
    req.session._gobesnetUpdateToken = crypto.randomBytes(24).toString('hex');
  }
  res.render('admin/update', {
    title: 'Update Aplikasi',
    company: company(),
    activePage: 'update',
    msg: flashMsg(req),
    gobesnetToken: req.session._gobesnetUpdateToken,
    gobesnetLast: gobesnetUpdate.getLastResult(repoRoot),
    gobesnetInstalled: gobesnetUpdate.getInstalledManifest(repoRoot)
  });
});

// Update GobesNet satu tombol: khusus admin utama (restrictToAdmin = isAdmin,
// kasir/teknisi/seller ditolak). Cek GitHub Imam, backup, pasang file permanen,
// restart PM2, health check, rollback otomatis. Data tidak disentuh.
router.get('/update/gobesnet/check', requireAdminSession, restrictToAdmin, async (req, res) => {
  noStoreUpdate(res);
  try {
    const check = await gobesnetUpdate.checkForUpdate({
      pm2AppName: resolveUpdateRuntime(req).pm2AppName
    });
    const { manifest, manifestBuffer, ...safe } = check;
    res.json(safe);
  } catch (e) {
    // Pesan service sudah rinci (sumber + HTTP/jaringan per mirror);
    // jangan diganti pesan generik.
    logger.error('[GobesNetUpdate] Gagal cek: ' + (e?.message || e));
    res.status(502).json({
      ok: false, code: e?.code || 'GOBESNET_CHECK_FAILED',
      error: 'Gagal cek GitHub GobesNet: ' + String(e?.message || e || 'penyebab tidak diketahui')
    });
  }
});

router.get('/update/gobesnet/status', requireAdminSession, restrictToAdmin, (req, res) => {
  noStoreUpdate(res);
  // getLastResult merekonsiliasi status restarting basi (helper mati).
  res.json({ ok: true, last: gobesnetUpdate.getLastResult(path.resolve(__dirname, '..')) });
});

const _updateFailureLogSeen = new Map(); // pesan -> ts, anti-spam Log Aktivitas
router.post('/update/gobesnet/run', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), async (req, res) => {
  noStoreUpdate(res);
  const token = String(req.body?.token || '');
  const current = String(req.session._gobesnetUpdateToken || '');
  const tokenOk = current.length > 0 && token.length === current.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(current));
  // Token selalu dirotasi dan token BARU dikembalikan ke halaman, sukses
  // maupun gagal. Dulu token dirotasi sebelum update jalan tanpa memberi
  // tahu halaman, jadi sesudah update gagal (mis. ukuran tidak cocok)
  // pencet ulang selalu ditolak "token tidak valid" sampai reload manual.
  req.session._gobesnetUpdateToken = crypto.randomBytes(24).toString('hex');
  const gobesnetToken = req.session._gobesnetUpdateToken;
  if (!tokenOk) {
    return res.status(403).json({ ok: false, gobesnetToken, error: 'Token update diperbarui, pencet Ya sekali lagi' });
  }
  try {
    const runtime = resolveUpdateRuntime(req);
    const result = await gobesnetUpdate.runUpdate({
      pm2AppName: runtime.pm2AppName,
      port: runtime.port
    });
    logger.info('[GobesNetUpdate] ' + result.status + ' versi ' + (result.version || '-') +
      ' oleh admin ' + (req.session.adminUser || 'admin'));
    logAdminActivity(req, 'UPDATE', 'gobesnet_update', req.session.adminUser || 'admin', {
      message: 'Update GobesNet: ' + String(result.status || '-') +
        (result.version ? ' (versi ' + result.version + ')' : ''),
      status: String(result.status || '-'),
      version: result.version || null
    });
    res.json({ ...result, gobesnetToken });
  } catch (e) {
    logger.error('[GobesNetUpdate] Gagal: ' + (e?.message || e));
    const _failMsg = String((e.result && e.result.error) || e?.message || e || 'penyebab tidak diketahui').slice(0, 300);
    const _failSeenAt = _updateFailureLogSeen.get(_failMsg) || 0;
    if (Date.now() - _failSeenAt < 15 * 60 * 1000) {
      // Kegagalan identik berulang (mis. hash sama) tidak memenuhi
      // Log Aktivitas; satu catatan per 15 menit sudah cukup.
    } else logAdminActivity(req, 'UPDATE', 'gobesnet_update', req.session.adminUser || 'admin', {
      message: 'Update GobesNet gagal: ' + _failMsg,
      status: String((e.result && e.result.status) || 'failed'),
      version: (e.result && e.result.version) || null
    });
    _updateFailureLogSeen.set(_failMsg, Date.now());
    res.status(500).json({
      ...(e.result || {}), ok: false,
      code: e?.code || (e.result && e.result.code) || 'GOBESNET_UPDATE_FAILED',
      error: String((e.result && e.result.error) || e?.message || e || 'penyebab tidak diketahui'),
      gobesnetToken
    });
  }
});

router.post('/api/telegram/sync', requireAdminSession, async (req, res) => {
  try {
    const { initTelegram } = require('../services/telegramBot');
    initTelegram();
    res.json({ success: true, message: 'Bot Telegram berhasil disinkronkan.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/settings', requireAdminSession, restrictToAdmin, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const newSettings = stripEmptySecrets({ ...req.body }, SECRET_SETTING_KEYS);
    if (newSettings.whatsapp_enabled === 'true') newSettings.whatsapp_enabled = true;
    else if (newSettings.whatsapp_enabled === 'false') newSettings.whatsapp_enabled = false;

    if (newSettings.qris_static_enabled === 'true') newSettings.qris_static_enabled = true;
    else if (newSettings.qris_static_enabled === 'false') newSettings.qris_static_enabled = false;
    if (newSettings.donation_qris_enabled === 'true') newSettings.donation_qris_enabled = true;
    else if (newSettings.donation_qris_enabled === 'disabled') newSettings.donation_qris_enabled = 'disabled';
    else if (newSettings.donation_qris_enabled === 'false') newSettings.donation_qris_enabled = false;
    
    if (newSettings.tripay_enabled === 'true') newSettings.tripay_enabled = true;
    else if (newSettings.tripay_enabled === 'false') newSettings.tripay_enabled = false;
    
    if (newSettings.midtrans_enabled === 'true') newSettings.midtrans_enabled = true;
    else if (newSettings.midtrans_enabled === 'false') newSettings.midtrans_enabled = false;

    if (newSettings.xendit_enabled === 'true') newSettings.xendit_enabled = true;
    else if (newSettings.xendit_enabled === 'false') newSettings.xendit_enabled = false;

    if (newSettings.duitku_enabled === 'true') newSettings.duitku_enabled = true;
    else if (newSettings.duitku_enabled === 'false') newSettings.duitku_enabled = false;

    if (newSettings.default_gateway) newSettings.default_gateway = newSettings.default_gateway.toLowerCase();

    if (typeof newSettings.whatsapp_admin_numbers === 'string') {
      newSettings.whatsapp_admin_numbers = newSettings.whatsapp_admin_numbers.split(',').map(n => n.trim()).filter(Boolean);
    }
    // whatsapp_tech_numbers removed - now automatically fetched from technicians table
    if (newSettings.hotspot_dns !== undefined) {
      const rawHotspot = String(newSettings.hotspot_dns || '').trim();
      newSettings.hotspot_dns = normalizeHost(rawHotspot);
      if (rawHotspot && !newSettings.hotspot_dns) newSettings.hotspot_dns = '';
    }
    if (newSettings.server_port) newSettings.server_port = parseInt(newSettings.server_port);
    if (newSettings.mikrotik_port) newSettings.mikrotik_port = parseInt(newSettings.mikrotik_port);
    for (const capacityKey of ['noc_capacity_rx_mbps', 'noc_capacity_tx_mbps']) {
      if (newSettings[capacityKey] !== undefined) {
        const capacityValue = Number(newSettings[capacityKey]);
        newSettings[capacityKey] = Number.isFinite(capacityValue) && capacityValue > 0
          ? Math.min(100000, Math.round(capacityValue)) : '';
      }
    }
    if (newSettings.whatsapp_broadcast_delay !== undefined && newSettings.whatsapp_broadcast_delay !== '')
      newSettings.whatsapp_broadcast_delay = normalizeBroadcastDelaySeconds(newSettings.whatsapp_broadcast_delay);
    
    newSettings.login_otp_enabled = (newSettings.login_otp_enabled === 'true');
    newSettings.telegram_enabled = backupSvc.parseBooleanSetting(newSettings.telegram_enabled, false);
    newSettings.telegram_group_ai_enabled = (newSettings.telegram_group_ai_enabled === 'true');
    newSettings.telegram_welcome_enabled = (newSettings.telegram_welcome_enabled === 'true');
    newSettings.telegram_notify_outage_enabled = (newSettings.telegram_notify_outage_enabled === 'true');
    newSettings.telegram_notify_bruteforce_enabled = (newSettings.telegram_notify_bruteforce_enabled === 'true');
    newSettings.morning_briefing_enabled = (newSettings.morning_briefing_enabled === 'true');
    if (newSettings.tech_daily_admin_report_enabled !== undefined) {
      newSettings.tech_daily_admin_report_enabled =
        (newSettings.tech_daily_admin_report_enabled === 'true' || newSettings.tech_daily_admin_report_enabled === true);
    }
    if (newSettings.tech_daily_admin_report_time !== undefined &&
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(newSettings.tech_daily_admin_report_time))) {
      newSettings.tech_daily_admin_report_time = '17:10';
    }
    newSettings.security_auto_block_enabled = (newSettings.security_auto_block_enabled === 'true');
    if (newSettings.security_admin_threshold !== undefined) {
      newSettings.security_admin_threshold = Math.max(parseInt(newSettings.security_admin_threshold, 10) || 5, 2);
    }
    if (newSettings.security_hotspot_threshold !== undefined) {
      newSettings.security_hotspot_threshold = Math.max(parseInt(newSettings.security_hotspot_threshold, 10) || 5, 2);
    }
    if (newSettings.whatsapp_ai_enabled === 'admin_only') {
      newSettings.whatsapp_ai_enabled = 'admin_only';
    } else if (newSettings.whatsapp_ai_enabled === 'true' || newSettings.whatsapp_ai_enabled === true) {
      newSettings.whatsapp_ai_enabled = true;
    } else {
      newSettings.whatsapp_ai_enabled = false;
    }
    if (newSettings.auto_backup_enabled !== undefined) newSettings.auto_backup_enabled = backupSvc.parseBooleanSetting(newSettings.auto_backup_enabled, true);
    let backupScheduleWarning = '';
    if (newSettings.auto_backup_schedule !== undefined) {
      const wantedSchedule = String(newSettings.auto_backup_schedule || '').trim();
      if (backupSvc.isValidCronSchedule(wantedSchedule)) {
        newSettings.auto_backup_schedule = wantedSchedule;
      } else {
        const previousSchedule = String(getSetting('auto_backup_schedule', backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE) || '').trim();
        newSettings.auto_backup_schedule = backupSvc.isValidCronSchedule(previousSchedule)
          ? previousSchedule : backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE;
        backupScheduleWarning = ` Jadwal backup "${wantedSchedule || '(kosong)'}" tidak valid, tetap memakai ${newSettings.auto_backup_schedule} (${backupSvc.describeCronSchedule(newSettings.auto_backup_schedule)}).`;
      }
    }
    newSettings.use_builtin_acs = (newSettings.use_builtin_acs === 'true' || newSettings.use_builtin_acs === true);
    newSettings.portal_banner_enabled = (newSettings.portal_banner_enabled === 'true' || newSettings.portal_banner_enabled === true);

    // AI Provider & API Settings
    if (newSettings.ai_provider) newSettings.ai_provider = String(newSettings.ai_provider).trim().toLowerCase();
    if (newSettings.gemini_api_key) newSettings.gemini_api_key = String(newSettings.gemini_api_key).trim();
    if (newSettings.openai_api_key) newSettings.openai_api_key = String(newSettings.openai_api_key).trim();
    if (newSettings.openai_model) newSettings.openai_model = String(newSettings.openai_model).trim();
    if (newSettings.deepseek_api_key) newSettings.deepseek_api_key = String(newSettings.deepseek_api_key).trim();
    if (newSettings.deepseek_model) newSettings.deepseek_model = String(newSettings.deepseek_model).trim();
    if (newSettings.groq_api_key) newSettings.groq_api_key = String(newSettings.groq_api_key).trim();
    if (newSettings.groq_model) newSettings.groq_model = String(newSettings.groq_model).trim();
    if (newSettings.openrouter_api_key) newSettings.openrouter_api_key = String(newSettings.openrouter_api_key).trim();
    if (newSettings.openrouter_model) newSettings.openrouter_model = String(newSettings.openrouter_model).trim();
    if (newSettings.custom_ai_api_key) newSettings.custom_ai_api_key = String(newSettings.custom_ai_api_key).trim();
    if (newSettings.custom_ai_base_url) newSettings.custom_ai_base_url = String(newSettings.custom_ai_base_url).trim();
    if (newSettings.custom_ai_model) newSettings.custom_ai_model = String(newSettings.custom_ai_model).trim();

    // Multi-Router Mode settings
    if (!newSettings.multi_router_mode) newSettings.multi_router_mode = 'disabled';
    if (newSettings.default_router_id) newSettings.default_router_id = parseInt(newSettings.default_router_id) || null;

    // ✅ NEW: Jika switching dari disabled ke active, auto-assign default router ke pelanggan NULL
    const oldMode = getSetting('multi_router_mode', 'disabled');
    if (oldMode === 'disabled' && newSettings.multi_router_mode === 'active') {
      const defaultRouterId = newSettings.default_router_id;
      if (defaultRouterId && defaultRouterId > 0) {
        // Auto-assign default router to customers with NULL router_id
        const result = db.prepare(
          "UPDATE customers SET router_id = ? WHERE router_id IS NULL AND (pppoe_username != '' OR hotspot_username != '' OR static_ip != '')"
        ).run(defaultRouterId);
        logger.info(`[Settings] Auto-assigned router ${defaultRouterId} to ${result.changes} customers with NULL router_id`);
      } else {
        // Jika tidak ada default router, cari router pertama yang aktif
        const router = db.prepare('SELECT id FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
        if (router) {
          const result = db.prepare(
            "UPDATE customers SET router_id = ? WHERE router_id IS NULL AND (pppoe_username != '' OR hotspot_username != '' OR static_ip != '')"
          ).run(router.id);
          logger.info(`[Settings] Auto-assigned router ${router.id} to ${result.changes} customers with NULL router_id`);
        }
      }
    }

    const success = saveSettings(newSettings);
    if (success) {
      // Re-init services if needed
      if (newSettings.telegram_enabled) {
        require('../services/telegramBot').initTelegram();
      } else {
        require('../services/telegramBot').initTelegram(); // This will stop it if it was running
      }
      try { backupSvc.scheduleAutoBackup(); } catch (e) { logger.warn('[Backup] pasang ulang jadwal: ' + e.message); }
      req.session._msg = { type: backupScheduleWarning ? 'warning' : 'success', text: 'Pengaturan berhasil disimpan.' + backupScheduleWarning };
    } else {
      req.session._msg = { type: 'error', text: 'Gagal menyimpan pengaturan' };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/settings');
});

// ─── BACKUP & RECOVERY ──────────────────────────────────────────────────────
router.get('/backup', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), (req, res) => {
  const result = backupSvc.listBackups();
  res.render('admin/backup', {
    title: 'Backup & Pemulihan',
    company: company(),
    activePage: 'backup',
    msg: flashMsg(req),
    backups: result.backups || [],
    total: result.total || 0,
    databaseCount: result.databaseCount || 0,
    settingsCount: result.settingsCount || 0,
    totalSize: result.totalSize || 0,
    updateCount: result.updateCount || 0,
    updateSize: result.updateSize || 0,
    lastBackup: result.lastBackup || null,
    lastDatabaseBackup: result.lastDatabaseBackup || null,
    autoBackup: backupSvc.getAutoBackupStatus(),
    getSetting
  });
});

router.post('/backup/auto-enable', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const currentSchedule = String(getSetting('auto_backup_schedule', backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE) || '').trim();
    const schedule = backupSvc.isValidCronSchedule(currentSchedule)
      ? currentSchedule : backupSvc.DEFAULT_AUTO_BACKUP_SCHEDULE;
    if (!saveSettings({ auto_backup_enabled: true, auto_backup_schedule: schedule })) {
      throw new Error('Gagal menyimpan pengaturan backup otomatis.');
    }
    const status = backupSvc.scheduleAutoBackup({ catchUp: false });
    // Langsung buat backup lokal agar status basi pulih sekarang juga;
    // Telegram tidak dipaksa — kiriman mengikuti jadwal normal bila aktif.
    const result = await backupSvc.backupAll();
    req.session._msg = result.success
      ? { type: 'success', text: `Backup otomatis aktif (${status.scheduleLabel}, ${status.timezone}). Backup lokal baru dibuat: ${result.fileName}. Telegram tidak dikirim pada langkah ini.` }
      : { type: 'warning', text: `Backup otomatis aktif (${status.scheduleLabel}, ${status.timezone}), tetapi backup lokal sekarang gagal: ${result.error || 'penyebab tidak diketahui'}` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengaktifkan backup otomatis: ' + e.message };
  }
  res.redirect('/admin/backup');
});

router.get('/backup/download/:fileName', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), (req, res) => {
  try {
    const rawFileName = req.params.fileName;
    const fileName = path.basename(rawFileName);
    const backupDir = path.join(__dirname, '../backups');
    const filePath = path.join(backupDir, fileName);

    if (!fs.existsSync(filePath)) {
      req.session._msg = { type: 'error', text: 'File backup tidak ditemukan.' };
      return res.redirect('/admin/backup');
    }

    res.download(filePath, fileName, (err) => {
      if (err && !res.headersSent) {
        logger.error(`[Backup] Error downloading file ${fileName}:`, err);
        req.session._msg = { type: 'error', text: 'Gagal mendownload file backup.' };
        res.redirect('/admin/backup');
      }
    });
  } catch (e) {
    logger.error('[Backup] Download error:', e);
    req.session._msg = { type: 'error', text: 'Gagal mendownload backup: ' + e.message };
    res.redirect('/admin/backup');
  }
});

router.post('/backup/create', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { type } = req.body;
    let result;

    if (type === 'all') {
      result = await backupSvc.backupAll();
    } else if (type === 'database') {
      result = await backupSvc.backupDatabase();
    } else if (type === 'settings') {
      result = backupSvc.backupSettings();
    } else {
      req.session._msg = { type: 'error', text: 'Tipe backup tidak valid' };
      return res.redirect('/admin/backup');
    }

    if (result && result.success) {
      const fileNames = (type === 'all')
        ? `${result.database?.fileName} & ${result.settings?.fileName}`
        : result.fileName;
      req.session._msg = { type: 'success', text: `Backup berhasil dibuat: ${fileNames}` };
    } else {
      req.session._msg = { type: 'error', text: `Gagal backup: ${result?.error || 'Error tidak diketahui'}` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/restore', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { fileName, type } = req.body;
    let result;

    if (type === 'database') {
      result = await backupSvc.restoreDatabase(fileName);
    } else if (type === 'settings') {
      result = backupSvc.restoreSettings(fileName);
    } else if (type === 'uploads') {
      result = backupSvc.restoreUploadsFromTar(fileName);
    } else {
      req.session._msg = { type: 'error', text: 'Tipe restore tidak valid' };
      return res.redirect('/admin/backup');
    }

    if (result && result.success) {
      const reloadInfo = type === 'uploads'
        ? ` ${result.restored || 0} file uploads dipulihkan; ${result.skippedProtected || 0} file payment/qris sengaja tidak ditimpa.`
        : (result.isPm2 ? ' Layanan aplikasi sedang dimuat ulang oleh PM2...' : ' Silakan restart aplikasi jika perlu.');
      req.session._msg = { type: 'success', text: `Restore berhasil dari: ${fileName}.${reloadInfo}` };
    } else {
      req.session._msg = { type: 'error', text: `Gagal restore: ${result?.error || 'Error tidak diketahui'}` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/upload-restore', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), upload.single('backupFile'), async (req, res) => {
  try {
    const file = req.file;
    if (!file || !file.buffer || !file.originalname) {
      throw new Error('File backup tidak ditemukan.');
    }

    const originalName = path.basename(file.originalname);
    const ext = path.extname(originalName).toLowerCase();
    const timestamp = Date.now();
    const backupDir = path.join(__dirname, '../backups');

    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    let result;
    let savedFileName = '';

    if (originalName.toLowerCase().endsWith('.tar.gz') ||
        originalName.toLowerCase().endsWith('.tgz') || ext === '.tar') {
      savedFileName = `uploaded_uploads_${timestamp}_${originalName}`;
      const savePath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savePath, file.buffer);
      // Hanya public/uploads yang dipulihkan dari tar; database,
      // settings, sesi WA, payment_proofs, dan qris tidak disentuh.
      result = backupSvc.restoreUploadsFromTar(savedFileName);
    } else if (ext === '.db' || ext === '.sqlite' || originalName.includes('billing_db')) {
      savedFileName = `uploaded_db_${timestamp}_${originalName}`;
      const savePath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savePath, file.buffer);
      result = await backupSvc.restoreDatabase(savedFileName);
    } else if (ext === '.json' || originalName.includes('settings')) {
      savedFileName = `uploaded_settings_${timestamp}_${originalName}`;
      const savePath = path.join(backupDir, savedFileName);
      fs.writeFileSync(savePath, file.buffer);

      // Verify JSON validity before restoring settings
      try {
        JSON.parse(file.buffer.toString('utf8'));
      } catch (jsonErr) {
        fs.unlinkSync(savePath);
        throw new Error('Format JSON file settings tidak valid: ' + jsonErr.message);
      }

      result = backupSvc.restoreSettings(savedFileName);
    } else {
      throw new Error('Format file tidak didukung. Harap upload file .db (database), .json (settings), atau .tar.gz (uploads).');
    }

    if (result && result.success) {
      const reloadInfo = result.isPm2 ? ' Layanan aplikasi sedang dimuat ulang oleh PM2.' : '';
      req.session._msg = {
        type: 'success',
        text: result.restored !== undefined
          ? `File backup "${originalName}" berhasil di-upload: ${result.restored} file uploads dipulihkan, ${result.skippedProtected || 0} file payment/qris sengaja tidak ditimpa. Database/settings tidak disentuh.`
          : `File backup "${originalName}" berhasil di-upload dan di-restore! Backup keselamatan sebelum restore telah dibuat (${result.preRestoreBackup || '-'}).${reloadInfo}`
      };
    } else {
      req.session._msg = { type: 'error', text: `Gagal restore: ${result ? result.error : 'Error tidak diketahui'}` };
    }
  } catch (e) {
    logger.error('[Backup] Upload & restore error:', e);
    req.session._msg = { type: 'error', text: 'Gagal upload & restore: ' + e.message };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const rawFileName = req.body.fileName;
    const fileName = path.basename(rawFileName || '');
    if (!fileName) throw new Error('Nama file backup tidak valid');

    const backupDir = path.join(__dirname, '../backups');
    const backupFilePath = path.join(backupDir, fileName);

    if (!backupSvc.classifyBackupFile(fileName) || !fs.existsSync(backupFilePath) || !fs.statSync(backupFilePath).isFile()) {
      req.session._msg = { type: 'error', text: 'File backup tidak ditemukan atau bukan file backup.' };
      return res.redirect('/admin/backup');
    }

    fs.unlinkSync(backupFilePath);
    logger.info(`[Backup] Backup deleted: ${fileName}`);
    req.session._msg = { type: 'success', text: `Backup berhasil dihapus: ${fileName}` };
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal menghapus: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

router.post('/backup/cleanup', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('backup'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const { retentionDays } = req.body;
    const result = backupSvc.cleanupOldBackups(parseInt(retentionDays) || 30);

    if (result.success) {
      req.session._msg = { type: 'success', text: `Cleanup selesai: ${result.deletedCount} backup lama dihapus` };
    } else {
      req.session._msg = { type: 'error', text: `Gagal cleanup: ${result.error}` };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: `Gagal: ${e.message}` };
  }
  res.redirect('/admin/backup');
});

// ─── INVENTORY / WAREHOUSE ──────────────────────────────────────────────────
router.get('/inventory', requireAdminSession, requireSidebarMenuAccess('inventory'), (req, res) => {
  const selectedCat = req.query.category_id ? Number(req.query.category_id) : null;
  const items = inventorySvc.getAllItems(req.query.q, selectedCat);
  const categories = inventorySvc.getAllCategories();
  const logs = inventorySvc.getInventoryLogs({
    limit: 150,
    search: req.query.log_q || '',
    type: req.query.log_type || null,
    itemId: req.query.log_item_id || null
  });
  const stats = inventorySvc.getInventoryStats();
  let techStockReportRows = [];
  let techStockPendingCount = 0;
  let techStockHoldingsByTech = [];
  let techStockTransferRows = [];
  try {
    techStockReportRows = techStockReports.listTechStockReports({
      status: req.query.report_status || '', limit: 150
    });
    techStockPendingCount = techStockReports.pendingTechStockReportCount();
    techStockHoldingsByTech = techStockHoldings.summaryByTechnician();
    techStockTransferRows = techStockTransfers.listTransfers({ limit: 100 });
  } catch (e) {
    logger.warn('[Inventory] laporan stok teknisi: ' + e.message);
  }

  let customers = [];
  try {
    customers = db.prepare('SELECT id, name, pppoe_username as pppoe_user, phone FROM customers ORDER BY name ASC').all() || [];
  } catch (e) {
    customers = [];
  }

  let technicians = [];
  try {
    technicians = db.prepare('SELECT id, name, phone FROM technicians WHERE is_active = 1 ORDER BY name ASC').all() || [];
  } catch (e) {
    technicians = [];
  }

  res.render('admin/inventory', {
    title: 'Manajemen Inventaris & Stok Gudang',
    company: company(),
    activePage: 'inventory',
    msg: flashMsg(req),
    items,
    categories,
    logs,
    stats,
    customers,
    technicians,
    techStockReports: techStockReportRows,
    techStockPendingCount,
    techStockHoldingsByTech,
    techStockTransfers: techStockTransferRows,
    query: req.query
  });
});

// JSON API Detail Barang untuk Modal & Kartu Stok
router.get('/api/inventory/item/:id', requireAdminSession, (req, res) => {
  try {
    const detail = inventorySvc.getItemDetail(req.params.id);
    if (!detail) return res.status(404).json({ success: false, message: 'Barang tidak ditemukan' });
    res.json({ success: true, data: detail });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// JSON API List Serial Number Available untuk Dropdown Modal
router.get('/api/inventory/serials/:itemId', requireAdminSession, (req, res) => {
  try {
    const serials = inventorySvc.getAvailableSerialNumbers(req.params.itemId);
    res.json({ success: true, data: serials });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Kategori: Tambah
router.post('/inventory/category/add', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.createCategory(req.body);
    req.session._msg = { type: 'success', text: 'Kategori barang berhasil ditambahkan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambah kategori: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=categories');
});

// Kategori: Edit
router.post('/inventory/category/edit/:id', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.updateCategory(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Kategori barang berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui kategori: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=categories');
});

// Kategori: Hapus
router.post('/inventory/category/delete/:id', requireAdminSession, (req, res) => {
  try {
    inventorySvc.deleteCategory(req.params.id);
    req.session._msg = { type: 'success', text: 'Kategori berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menghapus kategori: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=categories');
});

// Master Barang: Tambah
router.post('/inventory/item/add', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.createItem(req.body);
    req.session._msg = { type: 'success', text: 'Data barang baru berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambah barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Master Barang: Edit
router.post('/inventory/item/edit/:id', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    inventorySvc.updateItem(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Data barang berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Master Barang: Hapus
router.post('/inventory/item/delete/:id', requireAdminSession, (req, res) => {
  try {
    inventorySvc.deleteItem(req.params.id);
    req.session._msg = { type: 'success', text: 'Data barang berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menghapus barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 1. Stok Masuk (IN)
router.post('/inventory/stock/add', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.addStock(req.body, actor);
    req.session._msg = { 
      type: 'success', 
      text: `Stok berhasil ditambahkan! Sisa stok tersedia saat ini: ${result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menambah stok: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 2. Pengeluaran Barang (OUT / ISSUE)
router.post('/inventory/stock/out', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.issueStock(req.body, actor);
    req.session._msg = { 
      type: 'success', 
      text: `Pengeluaran barang berhasil dicatat! (-${result.qtyDeducted}). Sisa stok di gudang: ${result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengeluarkan barang: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 3. Penyesuaian Stok (STOCK OPNAME / ADJUST)
router.post('/inventory/stock/adjust', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.adjustStock(req.body, actor);
    const diffSign = result.diff > 0 ? '+' : '';
    req.session._msg = { 
      type: 'success', 
      text: `Penyesuaian stok berhasil! Selisih: ${diffSign}${result.diff}. Sisa stok fisik sekarang: ${result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal penyesuaian stok: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Transaksi: 4. Pengembalian Barang (RETURN / COPOTAN)
router.post('/inventory/stock/return', requireAdminSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    const result = inventorySvc.returnStock(req.body, actor);
    req.session._msg = { 
      type: 'success', 
      text: `Pengembalian barang berhasil dicatat! Sisa stok tersedia di gudang: ${result.remainingStock}` 
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mencatat pengembalian: ' + e.message };
  }
  res.redirect('/admin/inventory');
});

// Verifikasi laporan stok teknisi: khusus admin utama. Menolak laporan
// pending mengembalikan stok dari alokasi asal tepat sekali (service).
router.post('/inventory/tech-stock-reports/:id/verify', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), (req, res) => {
  const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
  try {
    const result = techStockReports.verifyTechStockReport(req.params.id, {
      decision: req.body.decision,
      note: req.body.note || '',
      actor
    });
    const restoredText = result.status === 'rejected'
      ? ` Stok dikembalikan: ${(result.restored || []).length} alokasi` +
        ((result.unrestored || []).length ? `, ${(result.unrestored || []).length} perlu penyesuaian manual.` : '.')
      : '';
    req.session._msg = {
      type: 'success',
      text: `Laporan stok teknisi #${result.id} ${result.status === 'verified' ? 'diverifikasi' : 'ditolak'}.${restoredText}`
    };
    logAdminActivity(req, 'verify_tech_stock_report', 'inventory', actor,
      `Laporan #${result.id} ${result.status}; teknisi ${result.technician_name || result.technician_id || '-'}`);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal verifikasi laporan stok: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=tech-stock');
});

// Serah terima stok bawaan per teknisi (admin utama): gudang <-> teknisi.
// Hanya memindahkan kepemilikan; total stok tidak berubah.
function adminTechHoldingTransfer(direction) {
  return (req, res) => {
    const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
    try {
      const input = {
        technicianId: req.body.technician_id,
        itemId: req.body.item_id,
        quantity: req.body.quantity,
        serialNumber: req.body.serial_number || '',
        note: req.body.note || '',
        actor
      };
      const result = direction === 'issue'
        ? techStockHoldings.issueToTechnician(input)
        : techStockHoldings.returnFromTechnician(input);
      req.session._msg = {
        type: 'success',
        text: direction === 'issue'
          ? `${result.quantity} ${result.unit} ${result.item_name} diserahkan ke ${result.technician_name}. Bawaan sekarang ${result.holding_quantity}, gudang ${result.gudang_available}.`
          : `${result.quantity} ${result.unit} ${result.item_name} kembali ke gudang dari ${result.technician_name}. Bawaan sekarang ${result.holding_quantity}, gudang ${result.gudang_available}.`
      };
      logAdminActivity(req, direction === 'issue' ? 'tech_stock_issue' : 'tech_stock_return',
        'inventory', actor,
        `${result.item_name} x${result.quantity} ${direction === 'issue' ? 'ke' : 'dari'} ${result.technician_name}`);
    } catch (e) {
      req.session._msg = { type: 'error', text: 'Gagal serah terima stok teknisi: ' + e.message };
    }
    res.redirect('/admin/inventory?tab=tech-holdings');
  };
}
router.post('/inventory/tech-holdings/issue', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), adminTechHoldingTransfer('issue'));
router.post('/inventory/tech-holdings/return', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), adminTechHoldingTransfer('return'));

// Batalkan serah terima antar teknisi yang masih pending (admin).
router.post('/inventory/tech-stock-transfers/:id/cancel', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('inventory'), express.urlencoded({ extended: true }), (req, res) => {
  const actor = req.session.adminUser || (req.session.user && req.session.user.name) || 'Admin';
  try {
    const transfer = techStockTransfers.decideTransfer(req.params.id, {
      decision: 'cancelled', isAdmin: true, note: String(req.body.note || '').trim()
    });
    req.session._msg = { type: 'success',
      text: `Serah terima #${transfer.id} dibatalkan; stok tetap bawaan ${transfer.from_technician_name || 'pengirim'}.` };
    logAdminActivity(req, 'cancel_tech_stock_transfer', 'inventory', actor,
      `Serah terima #${transfer.id} ${transfer.from_technician_name || ''} -> ${transfer.to_technician_name || ''} dibatalkan`);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal membatalkan serah terima: ' + e.message };
  }
  res.redirect('/admin/inventory?tab=tech-holdings');
});

router.get('/audit-logs', requireAdminSession, requireSidebarMenuAccess('audit_logs'), restrictToAdmin, (req, res) => {
  const filters = {
    action: req.query.action || null,
    entity_type: req.query.entity_type || null,
    limit: 50, offset: Math.max(0,(parseInt(req.query.page)||1)-1)*50
  };
  const page=Math.max(1,parseInt(req.query.page)||1); const totalFiltered=auditSvc.countAuditTrail?auditSvc.countAuditTrail(filters):0;
  const logs = auditSvc.getAuditTrail(filters);
  const stats = auditSvc.getAuditStats();

  res.render('admin/audit_logs', {
    title: 'Audit Trail / Log Aktivitas',
    company: company(),
    activePage: 'audit_logs',
    logs,
    stats,
    filters, page, totalFiltered, totalPages: Math.max(1,Math.ceil(totalFiltered/50))
  });
});

// ─── MONITORING ──────────────────────────────────────────────────────────────
router.get('/monitoring', requireAdminSession, requireSidebarMenuAccess('monitoring'), restrictToAdmin, async (req, res) => {
  const hostHealthStatus = monitoringSvc.getHealthStatus();
  const performanceSummary = monitoringSvc.getPerformanceSummary();
  const anomalyHealth = anomalyHealthSvc.getAnomalies();
  const healthChecks = anomalyHealthSvc.getHealthChecks(hostHealthStatus);
  // Badge besar wajib ikut anomali/cek kritis (backup basi, tiket kritis),
  // bukan hanya CPU/RAM/disk host.
  const healthStatus = anomalyHealthSvc.combineHealthStatus(
    hostHealthStatus, anomalyHealth.anomalies, healthChecks);
  const dependencies = await diagnosticsSvc.checkDependencies();
  const recentErrors = diagnosticsSvc.getRecentErrors(10);
  const settings = settingsForRender(getSettings()); // secret tidak dikirim ke view

  res.render('admin/monitoring', {
      title: 'Monitoring Sistem',
      company: company(),
      activePage: 'monitoring',
      healthStatus,
      performanceSummary,
      anomalies: anomalyHealth.anomalies,
      backupHealth: anomalyHealth.backup,
      healthChecks,
      dependencies,
      recentErrors,
      settings // Pass settings to view
    });
});

router.get('/api/health', requireAdmin, (req, res) => {
  const healthStatus = monitoringSvc.getHealthStatus();
  res.json(healthStatus);
});

router.post('/api/self-heal/run', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const selfHealingSvc = require('../services/selfHealingService');
    const result = await selfHealingSvc.autoRepair((typeof req.session?.adminUser === 'string' ? req.session.adminUser : req.session?.adminUser?.name) || 'Web Admin');
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/self-heal/diagnose', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const selfHealingSvc = require('../services/selfHealingService');
    const result = await selfHealingSvc.diagnose();
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── AI SECURITY WATCHDOG API ─────────────────────────────────────────────
router.get('/api/security/status', requireAdminSession, async (req, res) => {
  try {
    const detailed = await securityWatchdog.getDetailedSecurityStatus();
    res.json({
      success: true,
      data: {
        ...detailed,
        activeBlockedIps: detailed.appBlockedIps || []
      }
    });
  } catch (err) {
    res.json({ success: true, data: ({}) });
  }
});

router.post('/api/security/unblock', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const target = String(req.body.target || req.body.ip || '').trim();
    const routerId = req.body.routerId ? parseInt(req.body.routerId, 10) : null;
    if (!target) return res.status(400).json({ success: false, message: 'IP atau MAC diperlukan' });

    const appRemoved = securityWatchdog.unblockIp(target);
    const mtRes = await securityWatchdog.unblockMikrotikTarget({ target, routerId });

    if (mtRes && mtRes.success) {
      return res.json({ success: true, message: mtRes.message || `Blokir ${target} berhasil dibuka di MikroTik & Portal`, details: mtRes.unblockedDetails || [] });
    }
    if (appRemoved) {
      return res.json({ success: true, message: `IP ${target} berhasil dibuka blokirnya dari Portal Aplikasi` });
    }
    res.json({ success: false, message: (mtRes && mtRes.message) || `Target ${target} tidak ditemukan dalam daftar blokir aktif.` });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal membuka blokir: ' + err.message });
  }
});

router.post('/api/security/test-alert', requireAdminSession, restrictToAdmin, async (req, res) => {
  try {
    const testIp = req.body.ip || '192.168.1.99';
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'admin', ip: testIp, success: false });
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'root', ip: testIp, success: false });
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'user', ip: testIp, success: false });
    await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'administrator', ip: testIp, success: false });
    const result = await securityWatchdog.recordAppLoginAttempt({ type: 'admin-test', username: 'support', ip: testIp, success: false });
    res.json({ success: true, message: 'Simulasi brute-force berhasil dikirim ke Soundbox dan sistem peringatan', result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/metrics', requireAdmin, (req, res) => {
  const metrics = monitoringSvc.getAllMetrics();
  res.json(metrics);
});

router.get('/api/metrics/history', requireAdmin, (req, res) => {
  const limit = parseInt(req.query.limit) || 10;
  const history = monitoringSvc.getMetricsHistory(limit);
  res.json(history);
});

// ─── GENIEACS SETTINGS API ──────────────────────────────────────────────────
router.post('/api/genieacs/settings', requireAdmin, async (req, res) => {
  try {
    const { genieacs_timeout, genieacs_rxpower_threshold, genieacs_monitoring_interval, genieacs_monitoring_enabled } = req.body;
    
    // Validate input
    if (genieacs_timeout < 5000 || genieacs_timeout > 120000) {
      return res.json({ success: false, message: 'Timeout harus antara 5000-120000 ms' });
    }
    if (genieacs_rxpower_threshold < -40 || genieacs_rxpower_threshold > -15) {
      return res.json({ success: false, message: 'RX Power threshold harus antara -40 sampai -15 dBm' });
    }
    if (genieacs_monitoring_interval < 1 || genieacs_monitoring_interval > 24) {
      return res.json({ success: false, message: 'Monitoring interval harus antara 1-24 jam' });
    }

    // Update settings
    const currentSettings = getSettings();
    currentSettings.genieacs_timeout = parseInt(genieacs_timeout);
    currentSettings.genieacs_rxpower_threshold = parseFloat(genieacs_rxpower_threshold);
    currentSettings.genieacs_monitoring_interval = parseInt(genieacs_monitoring_interval);
    currentSettings.genieacs_monitoring_enabled = Boolean(genieacs_monitoring_enabled);

    // Save to file
    const fs = require('fs');
    const path = require('path');
    const settingsPath = path.join(__dirname, '../settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2), 'utf8');

    // Log audit
    try {
      if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
        auditSvc.logAuditTrail({
          action: 'UPDATE',
          entity_type: 'genieacs_settings',
          entity_id: 'settings.json',
          actor_type: req.session.isAdmin ? 'admin' : 'cashier',
          actor_id: req.session.adminUser || req.session.cashierUsername || 'admin',
          actor_name: req.session.adminUser || req.session.cashierName || 'Admin',
          details: {
            timeout: genieacs_timeout,
            rxpower_threshold: genieacs_rxpower_threshold,
            monitoring_interval: genieacs_monitoring_interval,
            monitoring_enabled: genieacs_monitoring_enabled
          },
          ip_address: req.ip || req.connection.remoteAddress,
          user_agent: req.headers['user-agent']
        });
      } else {
        logger.warn('[API] auditSvc.logAuditTrail is not available');
      }
    } catch (auditError) {
      logger.error('[API] Error logging audit trail:', auditError);
    }

    res.json({ 
      success: true, 
      message: 'Pengaturan ACS berhasil disimpan. Restart aplikasi untuk menerapkan perubahan timeout.' 
    });
  } catch (error) {
    logger.error('[API] Error saving GenieACS settings:', error);
    res.json({ success: false, message: 'Error: ' + error.message });
  }
});

router.get('/api/genieacs/test', requireAdmin, async (req, res) => {
  try {
    // Uji SEMUA sumber ACS terkonfigurasi (bawaan/eksternal/tambahan),
    // sama seperti dashboard & NOC. Dulu hanya genieacs_url yang dicek:
    // bila ACS nyata terdaftar sebagai server tambahan, tes ini bilang
    // "belum dikonfigurasi" padahal 227 modem online.
    const result = await customerDevice.listAllDevices(999999);
    if (!result.ok) {
      return res.json({ success: false, message: result.message || 'ACS belum terbaca', deviceCount: 0 });
    }
    res.json({
      success: true,
      message: 'Koneksi ke ACS berhasil!' +
        (result.partial ? ` (sebagian sumber tidak terjangkau: ${(result.failedServers || []).join(', ')})` : ''),
      deviceCount: result.devices.length,
      partial: !!result.partial,
      failedServers: result.failedServers || []
    });
  } catch (error) {
    logger.error('[API] Error testing ACS connection:', error);
    res.json({ success: false, message: 'Koneksi gagal: ' + error.message });
  }
});

// ─── API ROUTES (existing) ──────────────────────────────────────────────────
router.get('/api/stats', requireAdmin, async (req, res) => {
  // Dashboard ONU: utamakan ACS. Bila ACS gagal/kosong (mis. Default ACS
  // 404), pakai data OLT asli. Bila dua-duanya belum terbaca, jawab
  // total:null + error jujur — JANGAN 0, karena 0 terbaca seolah memang
  // tidak ada ONU padahal sumbernya yang gagal.
  let acsError = null;
  let acsHealth = null;
  let acsSnap = null;
  // RX + alert ACS selalu dari snapshot bersama yang sama dengan
  // NOC (dashboardSnapshotService.getAcsSnapshot), di jalur mana
  // pun kartu total/online berasal. Jalur fallback tidak menghitung
  // RX sendiri lagi: definisinya dulu beda (semua umur inform,
  // kritis ikut lemah, onus_weak OLT) sehingga Dashboard != NOC.
  const acsRxFields = () => ({
    warning: acsSnap ? acsSnap.warning : null,
    weak: acsSnap ? acsSnap.weak : null,
    critical: acsSnap ? acsSnap.critical : null,
    staleWeak: acsSnap ? acsSnap.staleWeak : null,
    staleCritical: acsSnap ? acsSnap.staleCritical : null,
    losCount: acsSnap ? acsSnap.losCount : null,
    losFresh: acsSnap ? acsSnap.losFresh : null,
    losStale: acsSnap ? acsSnap.losStale : null,
    rxKnown: acsSnap ? acsSnap.rxKnown : null,
    rxUnknown: acsSnap ? acsSnap.rxUnknown : null,
    rxTotal: acsSnap ? acsSnap.total : null,
    weakThresholdDbm: acsSnap ? acsSnap.weakThresholdDbm : -25,
    criticalThresholdDbm: acsSnap ? acsSnap.criticalThresholdDbm : -27,
    acsAlerts: acsSnap ? acsSnap.alerts : [],
    acsHealth
  });
  const cleanLabel = (v) => {
    const t = String(v ?? '').trim();
    return /^(?:-|n\/a|null|undefined)$/i.test(t) ? '' : t;
  };
  const shapeOffline = (x) => ({
    // Nama wajib manusiawi: pelanggan/AP/secret, atau jujur
    // "Belum cocok akun PPPoE" — bukan N/A, kosong, atau serial mentah.
    name: cleanLabel(x.displayLabel || x.label) || cleanLabel(x.customerName) ||
      cleanLabel(x.secretName) || 'Belum cocok akun PPPoE',
    serialNumber: cleanLabel(x.serial || x.serialNumber) || '-',
    detail: x.detail || (x.offlineMinutes !== null && x.offlineMinutes !== undefined
      ? `Offline ${x.offlineMinutes} menit` : null),
    lastInform: x.lastInform || null,
    matched: x.matched === true,
    category: x.category || null,
    customerName: cleanLabel(x.customerName) || null,
    secretName: cleanLabel(x.secretName) || null
  });
  // Sumber pertama harus sama persis dengan NOC/Monitoring. Dulu Dashboard
  // memakai jalur customerDevice sendiri; bila jalur itu 404/timeout dan
  // fallback OLT dingin melewati batas tunggu, kartu tampil belum terbaca
  // padahal NOC membaca 227 ONT dari ACS yang sama.
  try {
    acsSnap = await require('../services/dashboardSnapshotService')
      .getAcsSnapshot();
    const nocAcs = acsSnap;
    if (nocAcs) {
      const { longestOffline, alerts, ...summary } = nocAcs;
      acsHealth = summary;
    }
    // Total > 0 tampil juga saat ACS terputus tetapi data terakhir
    // retained (available:false + stale): banner acs-offline +
    // acs-stale menyebutnya, bukan jatuh ke fallback tanpa label.
    if (nocAcs && Number(nocAcs.total) > 0) {
      let oltTotal = null, oltCachedAt = null, oltStale = false;
      let oltCompareStatus = 'unread', oltCompareErrors = 0;
      try {
        const olt = await Promise.race([
          oltSvc.getAllOltsStats(true),
          new Promise((resolve) => setTimeout(() => resolve(null), 1500))
        ]);
        if (olt && Number.isFinite(Number(olt.onus_total)) && olt.onus_total !== null) {
          oltTotal = Number(olt.onus_total);
          oltCachedAt = olt.cached_at || null;
          oltStale = Boolean(olt.stale);
          oltCompareErrors = Array.isArray(olt.errors) ? olt.errors.length : 0;
          oltCompareStatus = (olt.error || oltCompareErrors > 0) ? 'partial' : 'ok';
        }
      } catch (_) {}
      const total = Number(nocAcs.total) || 0;
      const online = Number(nocAcs.online) || 0;
      return res.json({
        ok: true, source: 'ACS',
        sourceDetail: 'ACS yang sama dengan NOC/Monitoring',
        total, online, offline: Math.max(0, total - online),
        // warning = lemah segar + kritis segar (RX <=-25) dari
        // snapshot yang sama dengan alert rx-weak/rx-critical NOC.
        ...acsRxFields(),
        acsTotal: total, oltTotal,
        acsPartial: Boolean(nocAcs.partial),
        acsFailedServers: nocAcs.failedServers || [],
        oltCachedAt, oltStale, oltCompareStatus, oltCompareErrors,
        oltCacheAgeMs: oltCachedAt ? Math.max(0, Date.now() - new Date(oltCachedAt).getTime()) : null,
        stale: Boolean(nocAcs.stale),
        ageMs: nocAcs.ageMs ?? null,
        cached_at: nocAcs.lastSuccessAt || nocAcs.lastUpdated || null,
        offlineDevices: (Array.isArray(nocAcs.longestOffline) ? nocAcs.longestOffline : [])
          .slice(0, 5).map(shapeOffline),
        lastUpdate: getNowLocalISO()
      });
    }
    if (nocAcs && nocAcs.configured && !nocAcs.available && !nocAcs.pending) {
      acsError = 'ACS NOC belum terhubung';
    }
  } catch (e) {
    acsError = e.message;
  }
  try {
    const result = await customerDevice.listAllDevices(999999);
    if (!result.ok) {
      acsError = result.message || 'ACS belum terbaca';
    } else if (result.devices.length > 0) {
      const mikrotikService = require('../services/mikrotikService');
      const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap().catch(() => new Map());
      let online = 0, offline = 0;
      // RX tidak dihitung di jalur ini (definisinya dulu beda dari
      // NOC); kartu RX memakai snapshot ACS bersama via acsRxFields.
      const offlineDevices = [];
      result.devices.forEach(d => {
        const rawUser = customerDevice.extractPppoeUser(d);
        const pppoeUser = String(rawUser || '').trim();
        const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
        const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
        if (String(mapped.status || 'offline').toLowerCase() === 'online') online++;
        else {
          offline++;
          offlineDevices.push({
            label: cleanLabel(Array.isArray(d._tags) && d._tags[0]),
            tags: Array.isArray(d._tags) ? d._tags.map(cleanLabel).filter(Boolean) : [],
            pppoeUsername: cleanLabel(pppoeUser),
            serial: cleanLabel(mapped.serialNumber),
            lastInform: d._lastInform || null
          });
        }
      });
      offlineDevices.sort((a, b) => String(b.lastInform || '').localeCompare(String(a.lastInform || '')));
      // Pembanding total OLT (cache hangat = seketika; dingin = dibiarkan
      // menghangat di latar, dashboard tidak ditahan walk SNMP penuh).
      // Selisih OLT vs ACS wajar: OLT menghitung semua ONU di PON, ACS
      // hanya modem yang sudah inform TR-069.
      let oltTotal = null, oltCachedAt = null, oltStale = false;
      let oltCompareStatus = 'unread'; // ok | partial | unread
      let oltCompareErrors = 0;
      try {
        const olt = await Promise.race([
          oltSvc.getAllOltsStats(true),
          new Promise((resolve) => setTimeout(() => resolve(null), 2500))
        ]);
        if (olt && olt.onus_total !== null && olt.onus_total !== undefined
            && Number.isFinite(Number(olt.onus_total))) {
          oltTotal = Number(olt.onus_total);
          oltCachedAt = olt.cached_at || null;
          oltStale = Boolean(olt.stale);
          oltCompareErrors = Array.isArray(olt.errors) ? olt.errors.length : 0;
          oltCompareStatus = (olt.error || oltCompareErrors > 0) ? 'partial' : 'ok';
        }
      } catch (_) {}
      return res.json({
        ok: true, source: 'ACS',
        total: result.devices.length, online, offline,
        ...acsRxFields(),
        acsTotal: result.devices.length, oltTotal,
        acsPartial: !!result.partial, acsFailedServers: result.failedServers || [],
        oltCachedAt, oltStale, oltCompareStatus, oltCompareErrors,
        oltCacheAgeMs: oltCachedAt ? Math.max(0, Date.now() - new Date(oltCachedAt).getTime()) : null,
        stale: Boolean(acsSnap && acsSnap.stale),
        ageMs: acsSnap ? acsSnap.ageMs : null,
        offlineDevices: (() => {
          try {
            const nocService = require('../services/nocService');
            return nocService.enrichOntAlerts(offlineDevices.slice(0, 5)).map(shapeOffline);
          } catch (_) { return offlineDevices.slice(0, 5).map(shapeOffline); }
        })(),
        lastUpdate: getNowLocalISO()
      });
    } else {
      acsError = 'ACS tidak mengembalikan perangkat';
    }
  } catch (e) {
    acsError = e.message;
  }

  try {
    const olt = await Promise.race([
      oltSvc.getAllOltsStats(true),
      new Promise((resolve) => setTimeout(() => resolve(null), 8000))
    ]);
    if (olt && Number(olt.onus_total) > 0) {
      const offlineRaw = (Array.isArray(olt.onus) ? olt.onus : [])
        .filter((o) => o && o.online === false)
        .slice(0, 5)
        .map((o) => ({
          label: cleanLabel(o.customer_name) || cleanLabel(o.name),
          customerName: cleanLabel(o.customer_name),
          pppoeUsername: cleanLabel(o.pppoe_username || o.secret_name),
          tags: [cleanLabel(o.name)].filter(Boolean),
          serial: cleanLabel(o.sn || o.mac),
          macAddress: cleanLabel(o.mac),
          detail: 'PON ' + (o.pon_port ?? '-') + ' ONU ' + (o.onu_id ?? '-') +
            (o.offline_reason ? ' · ' + o.offline_reason : ''),
          lastInform: null
        }));
      let offlineDevices;
      try {
        const nocService = require('../services/nocService');
        offlineDevices = nocService.enrichOntAlerts(offlineRaw).map((x, i) => ({
          ...shapeOffline(x), detail: offlineRaw[i].detail
        }));
      } catch (_) { offlineDevices = offlineRaw.map(shapeOffline); }
      const _onus = Array.isArray(olt.onus) ? olt.onus : [];
      const _rxKnown = _onus.filter(o => {
        const n = Number(o && (o.rx_dbm !== undefined && o.rx_dbm !== null ? o.rx_dbm : parseFloat(o.rx)));
        return Number.isFinite(n) && n > -50 && n < 0;
      }).length;
      const _los = _onus.filter(o => /los/i.test(String((o && (o.offline_reason || o.status_raw || o.rx)) || ''))).length;
      return res.json({
        ok: true, source: 'OLT',
        total: Number(olt.onus_total) || 0,
        online: Number(olt.onus_online) || 0,
        offline: Number(olt.onus_offline) || 0,
        // Kartu RX tetap snapshot ACS/NOC; angka OLT (onus_weak =
        // semua RX <=-25 tanpa kesegaran inform) hanya info
        // pembanding berlabel sendiri, tidak dicampur ke kartu.
        ...acsRxFields(),
        oltWeak: (olt.onus_weak === null || olt.onus_weak === undefined) ? null : Number(olt.onus_weak),
        oltRxKnown: _onus.length ? _rxKnown : null,
        oltLosCount: _los,
        acsTotal: acsSnap ? acsSnap.total : null,
        oltTotal: Number(olt.onus_total) || 0,
        offlineDevices,
        cached_at: olt.cached_at || null,
        cache_age_ms: olt.cache_age_ms ?? null,
        ageMs: olt.cache_age_ms ?? null,
        stale: Boolean(olt.stale) || Boolean(acsSnap && acsSnap.stale),
        oltErrors: Array.isArray(olt.errors) ? olt.errors : [],
        acsError,
        lastUpdate: getNowLocalISO()
      });
    }
    if (olt && olt.error) acsError = (acsError ? acsError + '; ' : '') + 'OLT: ' + olt.error;
  } catch (e) {
    acsError = (acsError ? acsError + '; ' : '') + 'OLT: ' + e.message;
  }

  return res.status(502).json({
    ok: false, source: null,
    total: null, online: null, offline: null,
    ...acsRxFields(),
    error: 'Data ONU belum terbaca dari ACS maupun OLT' + (acsError ? ' (' + acsError + ')' : ''),
    lastUpdate: getNowLocalISO()
  });
});

router.get('/api/devices', requireAdmin, async (req, res) => {
  try {
    const { search, status, limit = 999999, offset = 0 } = req.query;
    const result = await customerDevice.listAllDevices(999999);
    if (!result.ok || !Array.isArray(result.devices) || result.devices.length === 0) {
      // Fallback monitoring: ACS belum terbaca/kosong -> tampilkan ONU
      // asli dari OLT (baca saja), jangan tabel kosong/error padahal
      // data OLT ada. Kartu ringkasan tetap milik /api/stats.
      try {
        const olt = await Promise.race([
          oltSvc.getAllOltsStats(true),
          new Promise((resolve) => setTimeout(() => resolve(null), 15000))
        ]);
        const onus = olt && Array.isArray(olt.onus) ? olt.onus : [];
        if (onus.length > 0) {
          let devices = onus.map((o) => ({
            id: 'olt:' + (o.olt_id ?? '-') + ':' + (o.index ?? o.id ?? '-'),
            tags: [o.customer_name || o.name || o.sn || o.mac || '-'],
            serialNumber: String(o.sn || o.mac || '-'),
            lastInform: null, lastInformLabel: '-', lastInformAgo: '-',
            lastSync: olt.cached_at || '', lastSyncLabel: '-', lastSyncAgo: '-',
            syncInProgress: false, syncPendingCount: 0,
            syncStatusLabel: olt.stale ? 'OLT (cache)' : 'OLT',
            status: o.online === true || String(o.status || '').toLowerCase() === 'online' ? 'online' : 'offline',
            pppoeIP: '-', pppoeUsername: String(o.customer_name || '-'),
            rxPower: String(o.rx || '-'), uptime: String(o.uptime || '-'),
            model: String(o.olt_name || 'OLT'), softwareVersion: '-',
            userConnected: '-', ssid: '-',
            acs_server_id: 'olt', acs_server_name: 'OLT',
            source: 'OLT', olt_id: o.olt_id ?? null, olt_name: o.olt_name || null,
            pon_port: o.pon_port ?? null, onu_id: o.onu_id ?? null,
            offline_reason: o.offline_reason || null
          }));
          if (search) {
            const q = String(search).toLowerCase();
            devices = devices.filter((d) => JSON.stringify(d).toLowerCase().includes(q));
          }
          if (status && status !== 'all') devices = devices.filter((d) => d.status === status);
          const total = devices.length;
          const paginated = devices.slice(parseInt(offset), parseInt(offset) + parseInt(limit));
          return res.json({
            devices: paginated, total, limit: parseInt(limit), offset: parseInt(offset),
            source: 'OLT', cached_at: olt.cached_at || null,
            cache_age_ms: olt.cache_age_ms ?? null, stale: Boolean(olt.stale),
            acsError: result.ok ? 'ACS tidak mengembalikan perangkat' : (result.message || 'ACS belum terbaca')
          });
        }
      } catch (_) { /* jatuh ke error ACS di bawah */ }
      if (!result.ok) return res.json({ error: result.message });
      return res.json({ devices: [], total: 0, limit: parseInt(limit), offset: parseInt(offset), source: 'ACS' });
    }
    const mikrotikService = require('../services/mikrotikService');
    const activeSessionsMap = await mikrotikService.getActivePppoeSessionsMap().catch(() => new Map());

    let devices = result.devices.map(d => {
      const rawUser = customerDevice.extractPppoeUser(d);
      const pppoeUser = String(rawUser || '').trim();
      const isPppoeActive = pppoeUser && pppoeUser !== 'N/A' && pppoeUser !== '-' && activeSessionsMap.has(pppoeUser.toLowerCase());
      const mapped = customerDevice.mapDeviceData(d, d._tags?.[0] || d._id, isPppoeActive) || {};
      const tagsArr = Array.isArray(d._tags) ? d._tags.filter(Boolean).map(String) : [];
      return {
        id: String(d._id || ''),
        tags: tagsArr,
        serialNumber: String(mapped.serialNumber || '-'),
        lastInform: d._lastInform,
        lastInformLabel: String(mapped.lastInform || '-'),
        lastInformAgo: String(mapped.lastInformAgo || '-'),
        lastSync: d._updatedAt || mapped.lastSyncRaw || d._lastInform || '',
        lastSyncLabel: String(mapped.lastSync || '-'),
        lastSyncAgo: String(mapped.lastSyncAgo || '-'),
        syncInProgress: !!mapped.syncInProgress,
        syncPendingCount: Number(mapped.syncPendingCount || 0),
        syncStatusLabel: String(mapped.syncStatusLabel || 'Idle'),
        status: String(mapped.status || 'unknown').toLowerCase(),
        pppoeIP: String(mapped.pppoeIP || '-'),
        pppoeUsername: String(mapped.pppoeUsername || '-'),
        rxPower: String(mapped.rxPower || '-'),
        uptime: String(mapped.uptime || '-'),
        model: String(mapped.model || '-'),
        softwareVersion: String(mapped.softwareVersion || '-'),
        userConnected: mapped.totalAssociations ?? '-',
        ssid: String(mapped.ssid || '-'),
        acs_server_id: d._acs_server_id || 'legacy',
        acs_server_name: d._acs_server_name || 'Default ACS'
      };
    });
    if (search) { 
      const s = search.toLowerCase();
      const billingCustomers = customerSvc.getAllCustomers(s);
      const matchingTags = new Set(billingCustomers.map(c => c.genieacs_tag?.toLowerCase()).filter(Boolean));
      const matchingPppoes = new Set(billingCustomers.map(c => c.pppoe_username?.toLowerCase()).filter(Boolean));

      devices = devices.filter(d => 
        String(d.id || '').toLowerCase().includes(s) ||
        (Array.isArray(d.tags) && d.tags.some(t => String(t || '').toLowerCase().includes(s) || matchingTags.has(String(t || '').toLowerCase()))) || 
        String(d.serialNumber || '').toLowerCase().includes(s) || 
        String(d.pppoeIP || '').toLowerCase().includes(s) ||
        (String(d.pppoeUsername || '') !== 'N/A' && String(d.pppoeUsername || '').toLowerCase().includes(s)) ||
        matchingPppoes.has(String(d.pppoeUsername || '').toLowerCase())
      ); 
    }
    if (status && status !== 'all') devices = devices.filter(d => d.status === status);
    const total = devices.length;
    const paginated = devices.slice(parseInt(offset), parseInt(offset) + parseInt(limit));
    res.json({ devices: paginated, total, limit: parseInt(limit), offset: parseInt(offset) });
  } catch (e) {
    res.status(500).json({ error: 'Failed to get devices', detail: e.message });
  }
});

router.get('/api/device/:tag', requireAdmin, async (req, res) => {
  try {
    const data = await customerDevice.getCustomerDeviceData(req.params.tag);
    if (!data || data.status === 'Tidak ditemukan') return res.status(404).json({ error: 'Device not found' });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Failed to get device details' });
  }
});

router.post('/api/device/:tag/ssid', requireAdmin, express.json(), async (req, res) => {
  const { ssid } = req.body;
  if (!ssid) return res.status(400).json({ error: 'SSID required' });
  const ok = await customerDevice.updateSSID(req.params.tag, ssid);
  // Kirim notifikasi WhatsApp ke pelanggan
  if (ok) {
    try {
      const tag = req.params.tag;
      const cust = customerSvc.findCustomerByAny(tag);
      if (cust && cust.phone) {
        const now = getNowLocal();
        const msg = `📶 *PERUBAHAN SSID WIFI*\n\n` +
          `👤 *Pelanggan:* ${cust.name}\n` +
          `🕒 *Waktu:* ${now}\n\n` +
          `SSID WiFi Anda sudah diperbarui menjadi:\n` +
          `📡 *${ssid}*\n\n` +
          `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
          `⚠️ Jangan bagikan info ini ke orang lain.`;
        await trySendWhatsappPayment(cust.phone, msg);
      }
    } catch (e) { logger.error('[Admin] Gagal kirim notif SSID via WA: ' + (e.message || e)); }
  }
  res.json({ success: ok });
});

router.post('/api/device/:tag/password', requireAdmin, express.json(), async (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password minimal 8 karakter' });
  const ok = await customerDevice.updatePassword(req.params.tag, password);
  // Kirim notifikasi WhatsApp ke pelanggan
  if (ok) {
    try {
      const tag = req.params.tag;
      const cust = customerSvc.findCustomerByAny(tag);
      if (cust && cust.phone) {
        const now = getNowLocal();
        const msg = `🔑 *PERUBAHAN PASSWORD WIFI*\n\n` +
          `👤 *Pelanggan:* ${cust.name}\n` +
          `🕒 *Waktu:* ${now}\n\n` +
          `Password WiFi Anda sudah diperbarui menjadi:\n` +
          `🔐 *${password}*\n\n` +
          `Silakan gunakan password baru untuk terhubung.\n` +
          `⚠️ Jangan bagikan password ini ke orang lain.`;
        await trySendWhatsappPayment(cust.phone, msg);
      }
    } catch (e) { logger.error('[Admin] Gagal kirim notif Password via WA: ' + (e.message || e)); }
  }
  res.json({ success: ok });
});

router.post('/api/device/:tag/reboot', requireAdmin, async (req, res) => {
  const result = await customerDevice.requestReboot(req.params.tag);
  res.json(result);
});

router.post('/api/bulk/ssid', requireAdmin, express.json(), async (req, res) => {
  const { tags, ssid } = req.body;
  if (!Array.isArray(tags) || !ssid) return res.status(400).json({ error: 'Tags and SSID required' });
  const results = [];
  for (const tag of tags) {
    try {
      const success = await customerDevice.updateSSID(tag, ssid);
      results.push({ tag, success });
      // Kirim notifikasi WhatsApp ke pelanggan
      if (success) {
        try {
          const cust = customerSvc.findCustomerByAny(tag);
          if (cust && cust.phone) {
            const now = getNowLocal();
            const msg = `📶 *PERUBAHAN SSID WIFI*\n\n` +
              `👤 *Pelanggan:* ${cust.name}\n` +
              `🕒 *Waktu:* ${now}\n\n` +
              `SSID WiFi Anda sudah diperbarui menjadi:\n` +
              `📡 *${ssid}*\n\n` +
              `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
              `⚠️ Jangan bagikan info ini ke orang lain.`;
            await trySendWhatsappPayment(cust.phone, msg);
          }
        } catch (e) { /* ignore per-customer WA notification errors */ }
      }
    }
    catch (e) { results.push({ tag, success: false, error: e.message }); }
  }
  res.json({ results, total: tags.length, success: results.filter(r => r.success).length });
});

router.get('/api/mikrotik/profiles', requireAdmin, async (req, res) => {
  try {
    const profiles = await mikrotikService.getPppoeProfiles(roleRouterIdOrDefault(req.query.routerId, 'pppoe'));
    res.json(profiles);
  } catch (e) {
    res.status(503).json({ error: 'MikroTik belum terhubung: ' + e.message });
  }
});

router.get('/api/mikrotik/users', requireAdmin, async (req, res) => {
  try {
    // User PPPoE: kosong = router PPPoE nyata (termasuk settings_json),
    // bukan router DB pertama yang bisa MikroTik Voucher. Pilihan
    // eksplisit dihormati apa adanya.
    const routerId = roleRouterIdOrDefault(req.query.routerId, 'pppoe');
    const onlyUnused = String(req.query.onlyUnused || '') === '1';
    const excludeCustomerId = req.query.excludeCustomerId ? Number(req.query.excludeCustomerId) : null;
    const users = (await mikrotikService.getPppoeUsers(routerId) || [])
      .map(u => { const safe = { ...u }; if (!req.session?.isAdmin) delete safe.password; return safe; });
    if (!onlyUnused) return res.json(users);

    // Pelanggan legacy router_id NULL/0 milik router PPPoE settings.
    const legacy = routerId === 'settings_json' || routerId === null;
    const rows = legacy
      ? (excludeCustomerId
        ? db.prepare("SELECT pppoe_username FROM customers WHERE (router_id IS NULL OR router_id = 0) AND id != ? AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all(excludeCustomerId)
        : db.prepare("SELECT pppoe_username FROM customers WHERE (router_id IS NULL OR router_id = 0) AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all())
      : (excludeCustomerId
        ? db.prepare("SELECT pppoe_username FROM customers WHERE router_id IS ? AND id != ? AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all(routerId, excludeCustomerId)
        : db.prepare("SELECT pppoe_username FROM customers WHERE router_id IS ? AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all(routerId));
    const used = new Set(rows.map(r => String(r.pppoe_username).trim()).filter(Boolean));
    const filtered = (Array.isArray(users) ? users : []).filter(u => u && u.name && !used.has(String(u.name).trim()));
    res.json(filtered);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── MIKROTIK MONITORING ───────────────────────────────────────────────────
router.get('/mikrotik', requireAdminSession, requireSidebarMenuAccess('mikrotik'), (req, res) => {
  const dbRouters = withoutPassword(mikrotikService.getAllRouters());
  const settings = getSettings();
  const settingsRouter = {
    id: 'settings_json',
    name: settings.mikrotik_host ? `MikroTik (settings.json - ${settings.mikrotik_host})` : 'MikroTik (settings.json)',
    host: settings.mikrotik_host || '',
    user: settings.mikrotik_user || '',
    port: settings.mikrotik_port || 8728,
    is_active: true
  };
  
  const labels = roleRouterLabels();
  const routers = dbRouters.length > 0 ? [...dbRouters] : [settingsRouter];
  // PPPoE nyata bisa berasal dari settings.json sementara tabel routers
  // hanya berisi MikroTik Voucher. Entri settings wajib tampil di
  // dropdown dan terpilih sebagai default; tanpa ini halaman jatuh ke
  // router DB pertama (Voucher) tetapi berlabel PPPoE.
  if (labels.pppoeRouter && String(labels.pppoeRouter.id) === 'settings_json' &&
      !routers.some(r => String(r.id) === 'settings_json')) {
    routers.unshift({
      ...settingsRouter,
      id: 'settings_json',
      name: labels.pppoeRouter.name || settings.mikrotik_name || 'MikroTik PPPoE'
    });
  }
  // Dropdown halaman ini = router PPPoE (secret/sesi PPPoE). Data
  // Hotspot selalu dari router Voucher nyata dan dilabeli begitu;
  // keduanya tidak dicampur dan tidak ada pilihan "Semua Router"
  // yang diam-diam berarti router pertama/settings lama.
  // Default = PPPoE nyata (mis. Rumahan); pilihan eksplisit dihormati;
  // sesi lama halaman lain tidak menggeser default peran halaman ini.
  const { selectedRouterId: pageSelectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'pppoe');
  const activeRouterId = pageSelectedRouterId
    ?? (routers[0] ? routers[0].id : '');
  const pppoeRouter = routers.find(r => String(r.id) === String(activeRouterId)) || labels.pppoeRouter;

  res.render('admin/mikrotik', {
    title: 'Monitoring MikroTik', company: company(), activePage: 'mikrotik',
    routers, activeRouterId, selectedRouterId: explicitAll ? null : (activeRouterId || null), explicitAll,
    // pppoeRouter = router terpilih sumber data PPPoE halaman ini
    // (label mengikuti pilihan); pppoeRoleRouter = PPPoE nyata untuk
    // suffix peran di dropdown.
    pppoeRouter: pppoeRouter ? { id: pppoeRouter.id, name: pppoeRouter.name || null } : null,
    pppoeRoleRouter: labels.pppoeRouter,
    voucherRouter: labels.voucherRouter,
    // Sidebar = dropdown halaman ini persis (termasuk entri
    // settings_json bila ada), bukan pilihan halaman lain/Semua.
    allActiveRouters: routers,
    sidebarSelectedRouterId: activeRouterId || null,
    sidebarRouterPage: '/admin/mikrotik',
    sidebarRouterAllOption: false,
    msg: flashMsg(req)
  });
});

// NOC display admin: wajib sesi admin/kasir dan gerbang premium yang sama
// dengan /noc publik, supaya URL admin tidak melewati kunci aktivasi.
function nocPremiumLocked() {
  try { return !sidebarMenuSvc.isMenuStateVisible('noc_wallboard'); } catch (_) { return true; }
}
function rejectLockedNocAdmin(req, res) {
  if (!nocPremiumLocked()) return false;
  const info = sidebarMenuSvc.getPremiumLockInfo();
  const message = `Menu premium "NOC Wallboard" terkunci. Aktivasi lifetime Rp250.000 sekali donasi untuk 1 device, verifikasi manual lewat WhatsApp ${sidebarMenuSvc.getFeatureContactPhone()} dengan ID instalasi ${info.installId}. Kode sekali pakai khusus device ini.`;
  if (String(req.path || '').includes('/api/')) {
    res.status(403).json({ ok: false, success: false, locked: true, error: message });
  } else {
    res.status(403).send(message);
  }
  return true;
}

router.get('/mikrotik/display', requireAdminSession, (req, res) => {
  if (rejectLockedNocAdmin(req, res)) return;
  const nocService = require('../services/nocService');
  // Sama seperti /noc: wallboard harus tetap 200 walau MikroTik/DB belum siap.
  let allRouters = [{ id: 'settings_json', name: 'MikroTik PPPoE' }];
  let settings = {};
  try {
    const found = nocService.getNocRouters();
    if (Array.isArray(found) && found.length > 0) allRouters = found;
  } catch (e) {
    logger.error('[NOC Display] getNocRouters error:', e.message);
  }
  try {
    settings = getSettings() || {};
  } catch (e) {
    logger.error('[NOC Display] getSettings error:', e.message);
  }

  res.render('admin/mikrotik_display', {
    title: 'MikroTik NOC Display',
    company: company(),
    routers: (allRouters || []).map((r) => ({ id: r.id, name: r.name, role: r.role || null })),
    msg: flashMsg(req),
    settings: {},
    isPublicNoc: false,
    nocApiUrl: '/admin/api/mikrotik/monitoring-display-data',
    lang: req.session?.lang || 'id'
  });
});


// Jam batch: skema lama server live memakai DEFAULT CURRENT_TIMESTAMP
// (UTC), instalasi baru NOW_LOCAL (zona setting). Tampilan WIB mengikuti
// asal timestamp skema itu, bukan asal memberi label WIB pada jam UTC.
let batchCreatedIsUtcCache = null;
function formatBatchCreatedWib(value) {
  if (!value) return '-';
  const raw = String(value).trim();
  if (batchCreatedIsUtcCache === null) {
    try {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='voucher_batches'").get();
      batchCreatedIsUtcCache = /CURRENT_TIMESTAMP/i.test(String((row && row.sql) || ''));
    } catch (_) { batchCreatedIsUtcCache = false; }
  }
  if (batchCreatedIsUtcCache && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    return formatDateWib(new Date(raw.replace(' ', 'T') + 'Z'));
  }
  return formatDateWib(raw);
}

router.get('/vouchers', requireAdminSession, requireSidebarMenuAccess('vouchers'), async (req, res) => {
  const annotated = annotateVoucherRouters(withoutPassword(mikrotikService.getAllRouters()));
  const routers = annotated.routers;
  // Default Manajemen Voucher = router Voucher/Hotspot nyata, supaya
  // profile hotspot langsung terisi. Dulu default "-- Default --"
  // (routerId kosong) menanya router PPPoE/settings lama -> profile
  // kosong. Pilihan eksplisit ?router_id= dihormati; sesi dari halaman
  // lain (mis. Monitoring PPPoE) tidak menggeser default ini.
  // ?router_id=all benar-benar semua router (dulu NaN -> default
  // Voucher, batch di router lain/legacy tak pernah tampil).
  const { selectedRouterId, explicitAll } = pageRouterSelection(req, routers, 'voucher');
  let voucherSellers = [];
  try {
    voucherSellers = db.prepare(
      'SELECT id, name, username FROM agents WHERE COALESCE(is_active, 1) = 1 ORDER BY name ASC'
    ).all();
  } catch (_) {}
  // QR contoh pratinjau cetak: payload sama seperti cetak asli
  // (URL login hotspot + kode contoh), bukan kode saja. Alamat dari
  // setting; bila kosong dicoba dns-name MikroTik router voucher.
  const allSettings = getSettings();
  let previewHotspotHost = hostFromSettings(allSettings);
  if (!previewHotspotHost) {
    try {
      const resolved = await resolveHotspotHost({ settings: allSettings, routerId: annotated.info.voucherRouter ? annotated.info.voucherRouter.id : null, mikrotikService });
      previewHotspotHost = resolved.host || '';
    } catch (_) {}
  }
  let previewQrLogin = '';
  try { previewQrLogin = await QRCode.toDataURL(qrPayload(previewHotspotHost, '12345678', '12345678'), { width: 160, margin: 1 }); } catch (_) {}
  res.render('admin/vouchers', {
    title: 'Manajemen Voucher', company: company(), activePage: 'vouchers',
    previewQrLogin, previewHotspotHost,
    previewLoginUrl: loginUrl(previewHotspotHost, '12345678', '12345678'),
    routers, selectedRouterId, explicitAll, voucherSellers, ...roleRouterLabels(),
    voucherRouters: annotated.info.voucherRouters,
    pppoeRouters: annotated.info.pppoeRouters,
    defaultVoucherRouterId: annotated.info.voucherRouter ? annotated.info.voucherRouter.id : null,
    msg: flashMsg(req), settings: settingsForRender(getSettings()),
    sidebarSelectedRouterId: explicitAll ? null : selectedRouterId,
    sidebarRouterPage: '/admin/vouchers'
  });
});

// Templat khusus tidak boleh kosong: bagian atas, baris voucher,
// dan bagian bawah yang kosong diisi templat bawaan Sederhana
// (sama dengan pilihan templat di halaman Voucher), supaya editor
// dan hasil cetak selalu terisi.
const DEFAULT_VOUCHER_TEMPLATE = {
  header: `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{border:1.5px solid #334155;border-radius:10px;padding:8px 8px 22px;min-height:110px;position:relative;break-inside:avoid}
.hd{font-weight:800;font-size:11px}
.code{font-weight:900;font-size:22px;letter-spacing:2px;margin-top:6px;font-family:Consolas,monospace}
.meta{font-size:10px;color:#334155;margin-top:4px}
.wa{position:absolute;left:50%;bottom:6px;transform:translateX(-50%);font-size:9.5px;color:#334155;white-space:nowrap}
.rowflex{display:flex;gap:8px;align-items:flex-start}.txt{flex:1;min-width:0}.qrcol{flex:none;width:70px;text-align:center}.qrcol img{display:block;width:64px;height:64px;margin:0 auto}.host{font-size:7.5px;font-weight:700;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:2px}
</style>
<div class="grid">`,
  row: `<div class="card"><div class="rowflex"><div class="txt">
  <div class="hd">%company%</div>
  <div class="meta">%profile% • %validityText% • %currency% %priceText%</div>
  <div class="code">%username%</div>
  <div class="meta">%password%</div>
  <div class="meta">Simpan voucher sebelum masa aktif habis, jika hilang tidak ada garansi. Scan QR untuk langsung login.</div>
  </div><div class="qrcol">%qrcode%<div class="host">%hotspot_host%</div></div></div>
  <div class="wa">WA: %phone%</div>
</div>`,
  footer: `</div>`
};
function voucherTemplateWithDefaults(header, row, footer) {
  // Baris templat khusus lama bawaan (tanpa QR/keterangan) dinaikkan ke
  // bawaan baru; templat buatan admin sendiri tidak diubah.
  const rowText = String(row || '');
  const isOldDefaultRow = rowText.includes('%username%') && rowText.includes('%password%')
    && !rowText.includes('%qrcode%') && !rowText.includes('Scan QR')
    && rowText.includes('class="card"') && rowText.includes('WA: %phone%')
    && rowText.trim().split('\n').length <= 8;
  return {
    header: String(header || '').trim() ? String(header) : DEFAULT_VOUCHER_TEMPLATE.header,
    row: (String(row || '').trim() && !isOldDefaultRow) ? String(row) : DEFAULT_VOUCHER_TEMPLATE.row,
    footer: String(footer || '').trim() ? String(footer) : DEFAULT_VOUCHER_TEMPLATE.footer
  };
}

router.get('/api/vouchers/template', requireAdminSession, (req, res) => {
  const settings = getSettings();
  const tpl = voucherTemplateWithDefaults(
    settings.voucher_print_template_header,
    settings.voucher_print_template_row,
    settings.voucher_print_template_footer
  );
  res.json({
    use_template: !!settings.voucher_print_use_template,
    default_style: String(settings.voucher_print_default_style || ''),
    header: tpl.header,
    row: tpl.row,
    footer: tpl.footer
  });
});

router.post('/api/vouchers/template', requireAdminSession, restrictToAdmin, express.json({ limit: '1mb' }), (req, res) => {
  try {
    const useTemplate = !!req.body.use_template;
    const rawDefaultStyle = String(req.body.default_style || '').trim().toLowerCase();
    const defaultStyle = ['cards','mks','simple','minimal','template'].includes(rawDefaultStyle) ? rawDefaultStyle : 'mks';
    const tpl = voucherTemplateWithDefaults(req.body.header, req.body.row, req.body.footer);
    const header = tpl.header;
    const row = tpl.row;
    const footer = tpl.footer;
    saveSettings({
      voucher_print_use_template: useTemplate,
      voucher_print_default_style: defaultStyle,
      voucher_print_template_header: header,
      voucher_print_template_row: row,
      voucher_print_template_footer: footer
    });
    res.json({ success: true, use_template: useTemplate, default_style: defaultStyle });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/webhook/payment-notif/logs', requireAdminSession, (req, res) => {
  try {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
    const service = String(req.query.service || '').trim();
    const q = String(req.query.q || '').trim();
    const statusRaw = String(req.query.status || 'pembayaran').trim();
    const status = ['semua','pembayaran','tercocok','belum_cocok','bukan_pembayaran'].includes(statusRaw) ? statusRaw : 'pembayaran';

    const where = [];
    const params = [];
    if (status !== 'semua') where.push(ewalletLog.STATUS_SQL[status]);
    if (service) {
      where.push('service LIKE ?');
      params.push(`%${service}%`);
    }
    if (q) {
      where.push('(content LIKE ? OR service LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }

    const sql = `
      SELECT id, created_at, service, content, parsed_amount, parsed_ok, matched_invoice_id, matched_voucher_order_id, matched_donation_order_id, matched_topup_request_id, ip
      FROM webhook_payment_notifs
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY id DESC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...params, limit);

    const counts = {};
    for (const key of ['pembayaran','tercocok','belum_cocok','bukan_pembayaran']) {
      try {
        counts[key] = Number(db.prepare(`SELECT COUNT(*) AS c FROM webhook_payment_notifs WHERE ${ewalletLog.STATUS_SQL[key]}`).get().c || 0);
      } catch (_) { counts[key] = null; }
    }
    try { counts.semua = Number(db.prepare('SELECT COUNT(*) AS c FROM webhook_payment_notifs').get().c || 0); }
    catch (_) { counts.semua = null; }
    // Convert created_at to local timezone
    const rowsWithLocalTime = ewalletLog.dedupeEwalletRows(rows).map(row => ewalletLog.decorateEwalletLog({
      ...row,
      created_at: row.created_at ? formatDateLocal(row.created_at) : null,
      created_at_display: row.created_at ? formatDateWib(row.created_at) : '-'
    }));

    res.json({ ok: true, status, counts, rows: rowsWithLocalTime });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/webhook/payment-notif/clear', requireAdminSession, restrictToAdmin, express.json(), (req, res) => {
  try {
    db.prepare('DELETE FROM webhook_payment_notifs').run();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/vouchers/batches/:id/print', requireAdminSession, requireSidebarMenuAccess('vouchers'), async (req, res) => {
  const batchId = Number(req.params.id);
  const batch = db.prepare(`
    SELECT b.*, r.name AS router_name
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    WHERE b.id = ?
  `).get(batchId);
  if (!batch) return res.status(404).send('Batch tidak ditemukan');

  const vouchers = db.prepare(`
    SELECT code, password, profile_name, comment, used_at
    FROM vouchers
    WHERE batch_id = ?
    ORDER BY code ASC
  `).all(batchId);

  const settings = getSettings();
  const requestedStyle = String(req.query.style || '').trim().toLowerCase();
  const style = requestedStyle || String(settings.voucher_print_default_style || '').trim().toLowerCase() || (settings.voucher_print_use_template ? 'template' : 'mks');

  // QR scan langsung login: URL hotspot router batch + kode (bukan kode saja).
  const hotspot = await resolveHotspotHost({ settings, routerId: batch.router_id, mikrotikService });
  const qrByCode = {};
  for (const v of vouchers) { try { qrByCode[v.code] = await QRCode.toDataURL(qrPayload(hotspot.host, v.code, v.password), { width: 160, margin: 1 }); } catch (_) {} }
  const hotspotQrNotice = hotspot.host ? '' : 'Alamat login hotspot belum ketemu (setting hotspot_dns kosong dan dns-name profil hotspot MikroTik tidak terbaca), QR sementara berisi kode saja dan belum bisa scan langsung login.';

  const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const stripUnsafe = (html) => {
    let out = String(html || '');
    out = out.replace(/<\?(?:php)?[\s\S]*?\?>/gi, '');
    out = out.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
    out = out.replace(/\son\w+\s*=\s*(['"]).*?\1/gi, '');
    return out;
  };

  const applyVars = (tpl, vars) => {
    let out = String(tpl || '');
    out = out.replace(/%([a-zA-Z0-9_#]+)%/g, (m, k) => (vars[k] != null ? vars[k] : m));
    out = out.replace(/\{\{\s*([a-zA-Z0-9_#]+)\s*\}\}/g, (m, k) => (vars[k] != null ? vars[k] : m));
    return out;
  };

  // Satu formatter durasi untuk semua tampilan (utils/mikhmonParser.js):
  // '4w' terbaca '28 hari', bukan mentah yang mudah salah tafsir.
  const formatValidity = (v) => formatVoucherValidity(v, { withRaw: false });

  let renderedHtml = '';
  let templateError = '';
  const builtinTemplate = (name) => {
    const phone = pickPrintPhone(settings);
    const companyName = settings.company_header || company();
    const timeStamp = new Date().toISOString();
    const priceNumber = Number(batch.price || 0);
    const priceText = priceNumber.toLocaleString('id-ID');
    const validityText = formatValidity(batch.validity);

    const rows = (vouchers || []).map((v, i) => {
      const credential = (String(v.code) === String(v.password))
        ? escapeHtml(String(v.code))
        : `U: ${escapeHtml(v.code)}<br>P: ${escapeHtml(v.password)}`;
      return {
        idx: i + 1,
        username: escapeHtml(v.code),
        password: escapeHtml(v.password),
        credential,
        profile: escapeHtml(batch.profile_name || v.profile_name || ''),
        company: escapeHtml(companyName),
        phone: escapeHtml(phone),
        timeStamp: escapeHtml(timeStamp),
        currency: 'Rp',
        price: escapeHtml(String(priceNumber)),
        priceText: escapeHtml(priceText),
        validity: escapeHtml(batch.validity || ''),
        validityText: escapeHtml(validityText),
        qr: qrByCode[v.code] || '',
        loginUrl: escapeHtml(loginUrl(hotspot.host, v.code, v.password)),
        host: escapeHtml(hotspot.host || ''),
      };
    });

    if (name === 'mks') {
      const css = `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.v-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.vc{border:1px solid #0f172a;border-radius:10px;min-height:110px;padding:8px;position:relative;break-inside:avoid;overflow:hidden}
.vc:before{content:"";position:absolute;inset:0;background:linear-gradient(120deg,rgba(59,130,246,.03),rgba(16,185,129,.025))}
.vc>*{position:relative}
.vh{font-weight:900;font-size:11px;letter-spacing:.2px}
.vp{position:absolute;top:8px;right:8px;font-size:10.5px;font-weight:800;background:rgba(16,185,129,.16);border:1px solid rgba(16,185,129,.35);padding:2px 7px;border-radius:999px}
.vm{font-size:10px;color:#334155;margin-top:6px}
.vu{font-weight:950;font-size:18px;letter-spacing:1px;margin-top:8px;font-family:Consolas,monospace;line-height:1.15}
.vf{position:absolute;left:50%;bottom:6px;transform:translateX(-50%);font-size:9.5px;color:#334155;white-space:nowrap}
</style>`;
      const html = rows.map(r => `<div class="vc">
  <div class="vh">${r.company}</div>
  <div class="vp">${r.currency} ${r.priceText}</div>
  <div class="vm">${r.profile} • ${r.validityText}</div>
  <div class="vu">${r.credential}</div>
  <div class="vf">WA: ${r.phone}</div>
</div>`).join('\n');
      return `${css}<div class="v-grid">\n${html}\n</div>`;
    }

    if (name === 'simple') {
      const css = `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{border:1.5px solid #334155;border-radius:10px;padding:8px 8px 22px;min-height:110px;position:relative;break-inside:avoid}
.hd{font-weight:800;font-size:11px}
.code{font-weight:900;font-size:22px;letter-spacing:2px;margin-top:6px;font-family:Consolas,monospace}
.meta{font-size:10px;color:#334155;margin-top:4px}
.wa{position:absolute;left:50%;bottom:6px;transform:translateX(-50%);font-size:9.5px;color:#334155;white-space:nowrap}
.rowflex{display:flex;gap:8px;align-items:flex-start}.txt{flex:1;min-width:0}.qrcol{flex:none;width:70px;text-align:center}.qrcol img{display:block;width:64px;height:64px;margin:0 auto}.host{font-size:7.5px;font-weight:700;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:2px}
</style>`;
      const html = rows.map(r => `<div class="card"><div class="rowflex"><div class="txt">
  <div class="hd">${r.company}</div>
  <div class="meta">${r.profile} • ${r.validityText} • ${r.currency} ${r.priceText}</div>
  <div class="code">${r.username}</div>
  <div class="meta">${r.password}</div>
  <div class="meta">Simpan voucher sebelum masa aktif habis, jika hilang tidak ada garansi. Scan QR untuk langsung login.</div>
  </div><div class="qrcol">${r.qr ? `<img src="${r.qr}" alt="QR login">` : ''}<div class="host">${r.host}</div></div></div>
  <div class="wa">WA: ${r.phone}</div>
</div>`).join('\n');
      return `${css}<div class="grid">\n${html}\n</div>`;
    }

    if (name === 'minimal') {
      const css = `<style>
@page{size:A4;margin:6mm}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;color:#0f172a}
.g{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.c{border:1px dashed #334155;border-radius:8px;padding:6px 6px 18px;min-height:84px;position:relative;break-inside:avoid}
.t{font-weight:900;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.m{font-size:9.5px;color:#334155;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.k{font-weight:950;font-size:18px;letter-spacing:2px;margin-top:8px;font-family:Consolas,monospace}
.w{position:absolute;left:6px;right:6px;bottom:5px;font-size:9px;color:#334155;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rowflex{display:flex;gap:6px;align-items:flex-start}.txt{flex:1;min-width:0}.qrcol{flex:none;width:54px;text-align:center}.qrcol img{display:block;width:48px;height:48px;margin:0 auto}.host{font-size:7px;font-weight:700;color:#334155;overflow-wrap:anywhere;line-height:1.2;margin-top:2px}
</style>`;
      const html = rows.map(r => `<div class="c"><div class="rowflex"><div class="txt">
  <div class="t">${r.company}</div>
  <div class="m">${r.profile}</div>
  <div class="k">${r.username}</div>
  <div class="m" style="white-space:normal">Simpan voucher, jika hilang tidak ada garansi. Scan QR langsung login.</div>
  </div><div class="qrcol">${r.qr ? `<img src="${r.qr}" alt="QR login">` : ''}<div class="host">${r.host}</div></div></div>
  <div class="w">${r.validityText} • ${r.currency} ${r.priceText} • ${r.phone}</div>
</div>`).join('\n');
      return `${css}<div class="g">\n${html}\n</div>`;
    }

    return '';
  };

  if (style === 'mks') {
    renderedHtml = renderMikhmonPrint({ vouchers, batch, logo: '/img/logo-voucher-gobesnet.svg?v=20261222b', qrByCode, hotspotHost: hotspot.host || '' });
  } else if (style === 'simple' || style === 'minimal') {
    renderedHtml = builtinTemplate(style);
  } else if (style === 'template') {
    const tpl = voucherTemplateWithDefaults(
      settings.voucher_print_template_header,
      settings.voucher_print_template_row,
      settings.voucher_print_template_footer
    );
    const headerTpl = tpl.header;
    const rowTpl = tpl.row;
    const footerTpl = tpl.footer;

    if (rowTpl.trim()) {
      const looksLikePhpOnly = (tpl) => {
        const s = String(tpl || '');
        const hasHtml = /<\s*[a-zA-Z][^>]*>/.test(s);
        const phpSignals = /(\$[a-zA-Z_])|(\bif\s*\()|(\bsubstr\s*\()|(\bstrlen\s*\()|(\belse(if)?\b)|(\bforeach\b)/.test(s);
        const manyPhp = (s.match(/\$/g) || []).length >= 3;
        return !hasHtml && (phpSignals || manyPhp);
      };
      const combined = `${headerTpl}\n${rowTpl}\n${footerTpl}`;
      if (/<\?(?:php)?/i.test(combined) || looksLikePhpOnly(combined)) {
        templateError = 'Templat yang ditempel masih format PHP (Mikhmon). Di sini hanya mendukung templat HTML + penanda (%username% dan seterusnya).';
      }

      const phone = pickPrintPhone(settings);
      const timeStamp = new Date().toISOString();
      const priceNumber = Number(batch.price || 0);
      const priceText = priceNumber.toLocaleString('id-ID');
      const validityText = formatValidity(batch.validity);

      const parts = [];
      parts.push(stripUnsafe(applyVars(headerTpl, {
        company: escapeHtml(settings.company_header || company()),
        phone: escapeHtml(phone),
        timeStamp: escapeHtml(timeStamp),
        currency: 'Rp',
        validityText: escapeHtml(validityText),
        priceText: escapeHtml(priceText)
      })));

      vouchers.forEach((v, i) => {
        const credential = (String(v.code) === String(v.password))
          ? escapeHtml(String(v.code))
          : `U: ${escapeHtml(v.code)}<br>P: ${escapeHtml(v.password)}`;
        const vars = {
          username: escapeHtml(v.code),
          password: escapeHtml(v.password),
          profile: escapeHtml(batch.profile_name || v.profile_name || ''),
          validity: escapeHtml(batch.validity || ''),
          validityText: escapeHtml(validityText),
          price: escapeHtml(String(priceNumber)),
          priceText: escapeHtml(priceText),
          currency: 'Rp',
          company: escapeHtml(settings.company_header || company()),
          phone: escapeHtml(phone),
          timeStamp: escapeHtml(timeStamp),
          '#': escapeHtml(String(i + 1)),
          qrcode: qrByCode[v.code] ? `<img src="${qrByCode[v.code]}" alt="QR login" style="width:64px;height:64px">` : '',
          login_url: escapeHtml(loginUrl(hotspot.host, v.code, v.password)),
          hotspot_host: escapeHtml(hotspot.host || ''),
          credential
        };
        parts.push(stripUnsafe(applyVars(rowTpl, vars)));
      });

      parts.push(stripUnsafe(applyVars(footerTpl, {
        company: escapeHtml(settings.company_header || company()),
        phone: escapeHtml(phone),
        timeStamp: escapeHtml(timeStamp),
        currency: 'Rp',
        validityText: escapeHtml(validityText),
        priceText: escapeHtml(priceText)
      })));

      renderedHtml = parts.join('\n');
    }
  }

  let finalStyle = style;
  if (finalStyle === 'mks' && !String(renderedHtml||'').trim()) finalStyle = 'cards';
  if (finalStyle === 'template') {
    const s = String(renderedHtml || '').trim();
    if (!s || !/<\s*[a-zA-Z][^>]*>/.test(s) || templateError) {
      renderedHtml = '';
      finalStyle = 'cards';
    }
  }

  res.render('admin/print_vouchers', {
    title: 'Cetak Voucher',
    company: company(),
    settings,
    batch: { ...batch, validity_label: formatVoucherValidity(batch.validity, { withRaw: false }) },
    vouchers,
    style: finalStyle,
    renderedHtml,
    qrByCode,
    hotspotHost: hotspot.host || '',
    hotspotQrNotice,
    templateError,
    printPhone: pickPrintPhone(settings)
  });
});

router.get('/vouchers/batches/:id/export.csv', requireAdminSession, requireSidebarMenuAccess('vouchers'), (req, res) => {
  const batchId = Number(req.params.id);
  const batch = db.prepare(`
    SELECT b.*, r.name AS router_name
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    WHERE b.id = ?
  `).get(batchId);
  if (!batch) return res.status(404).send('Batch tidak ditemukan');

  const vouchers = db.prepare(`
    SELECT code, password, profile_name, used_at
    FROM vouchers
    WHERE batch_id = ?
    ORDER BY code ASC
  `).all(batchId);

  const lines = [];
  lines.push(['code', 'password', 'profile', 'validity', 'price', 'router', 'batch_id', 'created_at', 'used_at'].join(','));
  const createdAt = batch.created_at || '';
  const validity = batch.validity || '';
  const price = Number(batch.price || 0);
  const routerName = batch.router_name || '';
  for (const v of vouchers) {
    const row = [
      v.code,
      v.password,
      v.profile_name,
      validity,
      price,
      routerName,
      batchId,
      createdAt,
      v.used_at || ''
    ].map(x => `"${String(x ?? '').replace(/"/g, '""')}"`).join(',');
    lines.push(row);
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=vouchers_batch_${batchId}.csv`);
  res.send(lines.join('\n'));
});

router.get('/api/vouchers/batches', requireAdmin, async (req, res) => {
  // Filter router tertentu hanya router itu. Batch legacy tanpa
  // router dihitung terpisah, tidak masuk stok router mana pun.
  const rawRouterId = String(req.query.routerId ?? '').trim();
  if (rawRouterId && rawRouterId !== 'all' && !(Number(rawRouterId) > 0)) {
    return res.status(400).json({ error: 'Filter router tidak valid' });
  }
  const routerId = (rawRouterId && rawRouterId !== 'all')
    ? Number(rawRouterId) : null;
  const q = String(req.query.q || '').trim().slice(0, 80);
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.max(5, Math.min(100, Number(req.query.pageSize) || 20));
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const where = `(? IS NULL OR b.router_id = ?)
    AND (? = '' OR b.profile_name LIKE ? OR CAST(b.id AS TEXT) LIKE ?
      OR COALESCE(b.created_by,'') LIKE ? OR COALESCE(r.name,'') LIKE ?)`;
  const params = [routerId, routerId, q, like, like, like, like];
  const filtered = db.prepare(`
    SELECT COUNT(DISTINCT b.id) AS batches_filtered,
      COUNT(v.id) AS vouchers_filtered,
      SUM(CASE WHEN v.used_at IS NOT NULL OR v.status='used' THEN 1 ELSE 0 END) AS used_filtered,
      SUM(CASE WHEN b.router_id IS NOT NULL
        AND v.used_at IS NULL AND COALESCE(v.status,'') IN ('created','ready','seen')
        THEN 1 ELSE 0 END) AS ready_filtered,
      SUM(CASE WHEN COALESCE(v.status,'') IN ('missing','failed','pending')
        THEN 1 ELSE 0 END) AS unverified_filtered
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    LEFT JOIN vouchers v ON v.batch_id = b.id
    WHERE ${where}
  `).get(...params) || {};
  const totalPages = Math.max(1, Math.ceil(Number(filtered.batches_filtered || 0) / pageSize));
  const safePage = Math.min(page, totalPages);
  const rows = db.prepare(`
    SELECT
      b.*,
      r.name AS router_name,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id) AS vouchers_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND (v.used_at IS NOT NULL OR v.status='used')) AS used_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND b.router_id IS NOT NULL AND v.used_at IS NULL
        AND COALESCE(v.status,'') IN ('created','ready','seen')) AS ready_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND COALESCE(v.status,'') IN ('missing','failed','pending')) AS unverified_count
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    WHERE ${where}
    ORDER BY b.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (safePage - 1) * pageSize);
  const totals = db.prepare(`
    SELECT
      (SELECT COUNT(1) FROM voucher_batches) AS batches_all,
      (SELECT COUNT(1) FROM vouchers) AS vouchers_all,
      (SELECT COUNT(1) FROM voucher_batches WHERE router_id IS NULL) AS batches_legacy,
      (SELECT COUNT(1) FROM vouchers v JOIN voucher_batches b ON b.id=v.batch_id
        WHERE b.router_id IS NULL) AS vouchers_legacy
  `).get() || {};
  let voucherSource = null;
  let stockRouterId = null;
  try { stockRouterId = voucherDestinationRouterId(req, req.query.destRouterId ?? routerId); } catch (_) {}
  try {
    voucherSource = await Promise.race([
      require('../services/voucherOmzetService').getVoucherSourceSummary({
        routerId: stockRouterId, force: String(req.query.sync || '') === '1'
      }),
      new Promise(resolve => setTimeout(() => resolve(null),
          require('../services/dashboardSnapshotService').VOUCHER_TIMEOUT_MS))
    ]);
  } catch (_) {}
  res.json({
    rows: rows.map(r => ({
      ...r,
      router_name: r.router_name || 'Router tidak tercatat',
      legacy: r.router_id === null || r.router_id === undefined,
      status_label: voucherBatchStatusLabel(r),
      validity_label: formatVoucherValidity(r.validity),
      created_at_display: r.created_at ? formatBatchCreatedWib(r.created_at) : '-'
    })),
    routerId,
    q,
    page: safePage,
    pageSize,
    totalPages,
    batchesAll: Number(totals.batches_all || 0),
    vouchersAll: Number(totals.vouchers_all || 0),
    batchesLegacy: Number(totals.batches_legacy || 0),
    vouchersLegacy: Number(totals.vouchers_legacy || 0),
    batchesFiltered: Number(filtered.batches_filtered || 0),
    vouchersFiltered: Number(filtered.vouchers_filtered || 0),
    usedFiltered: Number(filtered.used_filtered || 0),
    readyFiltered: Number(filtered.ready_filtered || 0),
    unverifiedFiltered: Number(filtered.unverified_filtered || 0),
    voucherSource,
    stockRouterId,
    voucherRouters: mikrotikService.voucherRouterInfo().voucherRouters,
    truncated: Number(filtered.batches_filtered || 0) > rows.length
  });
});

router.get('/api/vouchers/batches/:id', requireAdmin, (req, res) => {
  const batchId = Number(req.params.id);
  const batch = db.prepare(`
    SELECT
      b.*,
      r.name AS router_name,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id) AS vouchers_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND (v.used_at IS NOT NULL OR v.status='used')) AS used_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND b.router_id IS NOT NULL AND v.used_at IS NULL
        AND COALESCE(v.status,'') IN ('created','ready','seen')) AS ready_count,
      (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = b.id
        AND COALESCE(v.status,'') IN ('missing','failed','pending')) AS unverified_count
    FROM voucher_batches b
    LEFT JOIN routers r ON r.id = b.router_id
    WHERE b.id = ?
  `).get(batchId);
  if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });

  const vouchers = db.prepare(`
    SELECT id, code, password, profile_name, status, used_at, last_seen_comment, last_seen_uptime, last_seen_at
    FROM vouchers
    WHERE batch_id = ?
    ORDER BY code ASC
    LIMIT 2000
  `).all(batchId);
  res.json({
    batch: {
      ...batch,
      router_name: batch.router_name || 'Router tidak tercatat',
      legacy: batch.router_id === null || batch.router_id === undefined,
      status_label: voucherBatchStatusLabel(batch),
      validity_label: formatVoucherValidity(batch.validity),
      created_at_display: batch.created_at ? formatBatchCreatedWib(batch.created_at) : '-'
    },
    vouchers: vouchers.map(v => ({ ...v, status_label: voucherStatusLabel(v.status), used_at_display: v.used_at ? formatDateWib(v.used_at) : '-', last_seen_at_display: v.last_seen_at ? formatDateWib(v.last_seen_at) : '-' })),
    vouchersTotal: Number(batch.vouchers_count || 0),
    truncated: Number(batch.vouchers_count || 0) > vouchers.length
  });
});

router.post('/api/vouchers/batches', requireAdmin, express.json(), async (req, res) => {
  try {
    // Batch baru diarahkan ke MikroTik Voucher mana pun yang dipilih
    // (query/body routerId); kosong/all = Voucher utama. PPPoE hanya
    // dengan konfirmasi jelas sesudah peringatan.
    let routerId;
    try {
      routerId = voucherDestinationRouterId(
        req, req.query.routerId ?? (req.body && req.body.routerId));
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    const profileName = String(req.body.profile || '').trim();
    const qty = Math.max(1, Math.min(5000, Number(req.body.qty) || 0));
    const priceInput = req.body.price;
    if (!profileName) return res.status(400).json({ error: 'Profile wajib diisi' });
    if (!qty) return res.status(400).json({ error: 'Jumlah voucher wajib diisi' });

    const profiles = await mikrotikService.getHotspotUserProfiles(routerId);
    const matchingProfiles = (Array.isArray(profiles) ? profiles : [])
      .filter(p => String((p && p.name) || '').trim() === profileName);
    if (!matchingProfiles.length) return res.status(400).json({ error: 'Profile Hotspot tidak ditemukan di MikroTik' });

    // Metadata efektif satu sumber dengan tampilan/Paket Voucher:
    // on-login MikroTik bila sah, Paket Voucher router+profile yang
    // sama bila bacaan on-login sesaat kosong/parsial. Profil tampil
    // 7-Jam Rp2.500 \u2022 7h tidak boleh ditolak generate.
    let pkg = null;
    try {
      pkg = db.prepare(`
        SELECT price, validity, prefix, code_length, charset, is_active
        FROM voucher_packages
        WHERE router_id = ? AND profile_name = ?
      `).get(routerId, profileName) || null;
    } catch (_) {}
    if (pkg && !pkg.is_active) return res.status(400).json({ error: 'Paket voucher nonaktif tidak bisa digenerate. Aktifkan paket dulu bila memang akan dijual.' });
    let profile = matchingProfiles[0];
    let meta = null;
    for (const candidate of matchingProfiles) {
      const resolved = resolveVoucherProfileMetadata(candidate, pkg);
      if (resolved) { profile = candidate; meta = resolved; break; }
    }
    if (!meta || !meta.validity) return res.status(400).json({ error: 'Profile belum memiliki metadata harga/durasi di MikroTik maupun Paket Voucher. Sinkronkan Paket Voucher dari MikroTik lalu coba lagi.' });
    const has = (key) => req.body[key] !== undefined && req.body[key] !== null
      && String(req.body[key]).trim() !== '';
    const prefix = has('prefix') ? String(req.body.prefix).trim()
      : String((pkg && pkg.prefix) || '').trim();
    const codeLength = Math.max(4, Math.min(16,
      Number(has('codeLength') ? req.body.codeLength : (pkg && pkg.code_length)) || 8));
    const mode = String(req.body.mode || 'voucher').trim().toLowerCase();
    const charset = String(has('charset') ? req.body.charset
      : ((pkg && pkg.charset) || 'numbers')).trim().toLowerCase();
    if (!['voucher', 'member'].includes(mode)) {
      return res.status(400).json({ error: 'Mode voucher tidak valid' });
    }
    if (!['numbers', 'letters', 'mixed'].includes(charset)) {
      return res.status(400).json({ error: 'Karakter kode tidak valid' });
    }
    // Hanya Angka panjang 8 berarti 8 digit penuh; awalan paket lama
    // 7h tidak dipaksakan. Awalan yang cocok karakter tetap dipakai.
    const cleanPrefix = sanitizeVoucherPrefix(prefix, charset);
    if (prefix.length >= codeLength) return res.status(400).json({ error: 'Prefix terlalu panjang' });

    const createdBy = req.session?.isAdmin ? (req.session.adminUser || 'admin') : (req.session.cashierName || 'kasir');
    let price = Number(meta.price || 0);
    if (priceInput !== undefined && priceInput !== null && String(priceInput).trim() !== '') {
      const p = Number(priceInput);
      if (!Number.isFinite(p) || p < 0) return res.status(400).json({ error: 'Harga tidak valid' });
      price = Math.floor(p);
    }

    // Batch fisik untuk seller: comment adalah ciri omzetnya.
    // Format persis pola Mikhmon existing Imam:
    // vc-<batch>-MM.DD.YY-<seller> <durasi>, mis.
    // vc-9-12.22.26-Adhar 7h (filter Mikhmon: 7-Jam [5]). Tanpa seller, pemiliknya
    // admin pembuat, tetap terbaca filter Comment Mikhmon.
    let commentOwner = createdBy;
    const sellerId = Number(req.body.sellerId) || 0;
    if (sellerId > 0) {
      const seller = db.prepare(
        'SELECT id, name, username FROM agents WHERE id = ? AND COALESCE(is_active, 1) = 1'
      ).get(sellerId);
      if (!seller) return res.status(400).json({ error: 'Seller fisik tidak ditemukan / nonaktif' });
      commentOwner = String(seller.name || seller.username || '').trim();
    }

    const insertBatch = db.prepare(`
      INSERT INTO voucher_batches (router_id, profile_name, qty_total, qty_created, qty_failed, price, validity, prefix, code_length, status, created_by, mode, charset)
      VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?, 'creating', ?, ?, ?)
    `);
    const batchRes = insertBatch.run(routerId, profileName, qty, price, meta.validity || '', cleanPrefix, codeLength, createdBy, mode, charset);
    const batchId = Number(batchRes.lastInsertRowid);
    const comment = buildMikhmonVoucherComment({
      batchId, owner: commentOwner, validity: meta.validity
    });

    const insertVoucher = db.prepare(`
      INSERT INTO vouchers (batch_id, router_id, code, password, profile_name, comment, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `);

    const exists = db.prepare('SELECT 1 FROM vouchers WHERE router_id IS ? AND code = ? LIMIT 1');
    const codes = new Set();
    const makeCode = () => {
      const coreLen = Math.max(4, Math.min(16, codeLength - cleanPrefix.length));
      const userCode = cleanPrefix + genCode(coreLen, charset);
      let passCode = userCode;
      if (mode === 'member') {
        passCode = genCode(coreLen, charset);
      }
      return { userCode, passCode };
    };

    const initialVouchers = [];
    while (initialVouchers.length < qty) {
      const generated = makeCode();
      if (codes.has(generated.userCode)) continue;
      if (exists.get(routerId, generated.userCode)) continue;
      codes.add(generated.userCode);
      initialVouchers.push(generated);
    }

    const tx = db.transaction((items) => {
      for (const c of items) {
        insertVoucher.run(batchId, routerId, c.userCode, c.passCode, profileName, comment);
      }
    });
    tx(initialVouchers);

    setImmediate(() => {
      createVoucherBatchAsync(batchId).catch(e => logger.error('[VoucherBatch] Error: ' + (e?.message || e)));
    });

    const destRouter = db.prepare('SELECT id, name FROM routers WHERE id = ?').get(routerId);
    res.json({
      success: true, batchId, routerId,
      routerName: destRouter ? destRouter.name : null, comment
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/api/vouchers/batches/:id/sync', requireAdmin, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    const batch = db.prepare('SELECT * FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });

    // Batch legacy router_id NULL: tanya router Voucher nyata (atau
    // router terpilih di halaman), BUKAN router bawaan/settings lama
    // yang bisa jadi PPPoE — salah router membuat semua voucher
    // tertandai missing. Tanpa router yang jelas, berhenti jujur.
    let routerId;
    try {
      routerId = voucherDestinationRouterId(
        req, req.query.routerId ?? batch.router_id);
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    const users = await mikrotikService.getHotspotUsers(routerId);
    const list = db.prepare('SELECT id, code, status, used_at, comment FROM vouchers WHERE batch_id = ?').all(batchId);
    // Kode+profile harus cocok; profile suspended/beda, user disabled,
    // kode ganda, dan voucher used yang sudah hilang dari MikroTik
    // tidak mengacaukan status (utils/voucherBatchSync.js).
    const { actions, counts } = classifyBatchSync(list, users, batch.profile_name);

    // Perbaiki comment batch lama yang terlanjur salah di MikroTik
    // (mis. batch ADHAR terbaca vc-Cyber 7h) saat Imam pencet
    // Sinkron: comment disamakan format Mikhmon dari seller
    // tersimpan. Hanya voucher belum terpakai + kode unik + profil
    // sama; comment voucher terpakai (tanggal kedaluwarsa Mikhmon)
    // tidak ditimpa.
    let commentRepaired = 0;
    let commentRepairFailed = 0;
    const usersByCode = new Map();
    const duplicateCodes = new Set();
    for (const u of (Array.isArray(users) ? users : [])) {
      const code = String((u && u.name) || '');
      if (!code) continue;
      if (usersByCode.has(code)) duplicateCodes.add(code);
      else usersByCode.set(code, u);
    }
    const voucherById = new Map(list.map(v => [Number(v.id), v]));
    for (const a of actions) {
      if (a.action !== 'seen') continue;
      const voucher = voucherById.get(Number(a.id));
      if (!voucher || duplicateCodes.has(String(voucher.code || ''))) continue;
      const user = usersByCode.get(String(voucher.code || ''));
      const userId = user && (user.id || user['.id']);
      if (!userId) continue;
      const stored = parseVoucherCommentSource(voucher.comment);
      const desired = buildMikhmonVoucherComment({
        batchId, date: batch.created_at,
        owner: (stored && stored.name) || batch.created_by || 'admin',
        validity: batch.validity
      });
      const currentComment = String(user.comment || '').trim();
      if (currentComment === desired) {
        if (String(voucher.comment || '').trim() !== desired) {
          try { db.prepare('UPDATE vouchers SET comment = ? WHERE id = ?').run(desired, voucher.id); } catch (_) {}
        }
        continue;
      }
      if (currentComment && !/^vc\b|^vc-/i.test(currentComment)) continue;
      try {
        await mikrotikService.updateHotspotUser(userId, { comment: desired }, routerId);
        db.prepare('UPDATE vouchers SET comment = ? WHERE id = ?').run(desired, voucher.id);
        a.comment = desired;
        commentRepaired++;
      } catch (_) {
        commentRepairFailed++;
      }
    }

    const updSeen = db.prepare("UPDATE vouchers SET last_seen_comment=?, last_seen_uptime=?, last_seen_at=(NOW_LOCAL()) WHERE id=?");
    const markUsed = db.prepare("UPDATE vouchers SET used_at=(NOW_LOCAL()), status='used', last_seen_comment=?, last_seen_uptime=?, last_seen_at=(NOW_LOCAL()) WHERE id=?");
    const markMissing = db.prepare("UPDATE vouchers SET status='missing', last_seen_at=(NOW_LOCAL()) WHERE id=? AND used_at IS NULL AND COALESCE(status,'') <> 'used'");

    if ((counts.seen + counts.usedNew) > 0
        && String(batch.router_id ?? '') !== String(routerId)) {
      try {
        db.prepare('UPDATE voucher_batches SET router_id = ? WHERE id = ?').run(routerId, batchId);
        db.prepare('UPDATE vouchers SET router_id = ? WHERE batch_id = ?').run(routerId, batchId);
      } catch (_) {}
    }
    const tx = db.transaction(() => {
      for (const a of actions) {
        if (a.action === 'used') markUsed.run(a.comment, a.uptime, a.id);
        else if (a.action === 'missing') markMissing.run(a.id);
        else if (a.action === 'seen') updSeen.run(a.comment, a.uptime, a.id);
        // 'keep': status & used_at dibiarkan apa adanya.
      }
    });
    tx();

    res.json({
      success: true, routerId,
      usedNew: counts.usedNew, missing: counts.missing, total: counts.total,
      profileMismatch: counts.profileMismatch, disabled: counts.disabled,
      duplicates: counts.duplicates, keptUsed: counts.keptUsed,
      commentRepaired, commentRepairFailed
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/api/vouchers/batches/:id/delete', requireAdmin, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    if (!batchId) return res.status(400).json({ error: 'Batch ID tidak valid' });

    const batch = db.prepare('SELECT id, status, router_id, profile_name FROM voucher_batches WHERE id = ?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch tidak ditemukan' });
    if (String(batch.status) === 'creating') {
      return res.status(400).json({ error: 'Batch sedang diproses (creating). Silakan tunggu hingga selesai.' });
    }

    const stats = db.prepare(`
      SELECT
        (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = ?) AS total,
        (SELECT COUNT(1) FROM vouchers v WHERE v.batch_id = ? AND v.used_at IS NOT NULL) AS used
    `).get(batchId, batchId);
    const vouchers = db.prepare('SELECT id, code FROM vouchers WHERE batch_id = ? ORDER BY id ASC').all(batchId);

    // User hotspot MikroTik tujuan dihapus + diverifikasi hilang
    // dulu. Gagal/ambigu/masih tersisa: batch Billing TIDAK
    // dihapus dan tidak diklaim terhapus; retry aman.
    let routerId;
    try {
      routerId = voucherDestinationRouterId(req, batch.router_id ?? req.query.routerId);
    } catch (e) {
      return res.status(400).json({ error: e.message, code: e.code || null });
    }
    let mikrotikResult;
    try {
      mikrotikResult = await deleteVoucherBatchUsers({
        batch, vouchers, routerId, mikrotik: mikrotikService
      });
    } catch (e) {
      return res.status(502).json({
        error: e.message, code: e.code || 'VOUCHER_BATCH_DELETE_FAILED',
        details: e.details || null
      });
    }

    db.transaction(() => {
      db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(batchId);
      db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(batchId);
    })();

    res.json({
      success: true, deletedBatchId: batchId, routerId,
      deletedVouchers: stats?.total || 0, usedCount: stats?.used || 0,
      deletedMikrotikUsers: mikrotikResult.deleted,
      alreadyMissingMikrotikUsers: mikrotikResult.alreadyMissing,
      verifiedMissingMikrotikUsers: mikrotikResult.verifiedMissing
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/mikrotik/secrets', requireAdmin, async (req, res) => {
  try {
    const rows = await mikrotikService.getPppoeSecrets(roleRouterIdOrDefault(req.query.routerId, 'pppoe'));
    // Password PPPoE tampil penuh khusus admin login; kasir/API key
    // tetap tanpa password. Form edit kosong tetap berarti tidak diubah.
    res.set('Cache-Control', 'no-store, private');
    res.json((rows || []).map((r) => {
      const safe = { ...r };
      if (!req.session?.isAdmin) delete safe.password;
      return safe;
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/secrets', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.addPppoeSecret(req.body, roleRouterIdOrDefault(req.query.routerId, 'pppoe')); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/secrets/:id/update', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.updatePppoeSecret(req.params.id, req.body, roleRouterIdOrDefault(req.query.routerId, 'pppoe')); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/secrets/:id/delete', requireAdmin, async (req, res) => {
  try { await mikrotikService.deletePppoeSecret(req.params.id, roleRouterIdOrDefault(req.query.routerId, 'pppoe')); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/hotspot-users', requireAdmin, async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId);
    // Password hotspot (= kode voucher) tampil penuh khusus admin
    // login; kasir/API key tetap tanpa password.
    res.set('Cache-Control', 'no-store, private');
    const users = (await mikrotikService.getHotspotUsers(routerId) || []).map((u) => {
      const safe = { ...u };
      if (!req.session?.isAdmin) delete safe.password;
      return safe;
    });
    const labels = roleRouterLabels();
    const source = labels.voucherRouter && String(labels.voucherRouter.id) === String(routerId)
      ? labels.voucherRouter
      : { id: routerId, name: null };
    if (req.query.page !== undefined || req.query.pageSize !== undefined || req.query.q !== undefined) {
      // Satu halaman saja ke browser (5100 user tidak dirender semua).
      return res.json({
        ...paginateHotspotUsers(users, {
          page: req.query.page, pageSize: req.query.pageSize, q: req.query.q
        }),
        routerId, routerName: source.name, sourceLabel: 'Voucher'
      });
    }
    return res.json(users);
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/hotspot-users', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.addHotspotUser(req.body, voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId))); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/hotspot-users/:id/update', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.updateHotspotUser(req.params.id, req.body, voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId))); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/mikrotik/hotspot-users/:id/delete', requireAdmin, async (req, res) => {
  try { await mikrotikService.deleteHotspotUser(req.params.id, voucherDestinationRouterId(req, req.query.routerId)); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/traffic-stream', requireAdmin, async (req, res) => {
  if (rejectLockedNocAdmin(req, res)) return;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
  const nocService = require('../services/nocService');
  let closed = false;
  const send = async () => {
    if (closed) return;
    try {
      const sample = await nocService.getLiveTrafficSample();
      if (!closed) res.write(`data: ${JSON.stringify(sample)}\n\n`);
    } catch (_) {
      if (!closed) res.write(`data: ${JSON.stringify({ timestamp: Date.now(), combined: null })}\n\n`);
    }
  };
  await send();
  const timer = setInterval(send, 1000);
  if (timer.unref) timer.unref();
  req.on('close', () => { closed = true; clearInterval(timer); });
});

router.get('/api/mikrotik/monitoring-display-data', requireAdmin, async (req, res) => {
  if (rejectLockedNocAdmin(req, res)) return;
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const routerId = req.query.routerId || null; // kosong = default PPPoE nyata di nocService
  try {
    const nocService = require('../services/nocService');
    const data = await nocService.getNocData(routerId);
    res.json(data);
  } catch (e) {
    // Kelas defect sama dengan /api/noc/data: jangan 500 saat MikroTik
    // belum terhubung; jawab 200 dengan status jujur offline di payload.
    logger.error('[NOC Display API] Error:', e.message);
    res.json({
      ok: false,
      success: false,
      offline: true,
      warning: 'MikroTik belum terhubung.',
      timestamp: Date.now(),
      router: { id: routerId, boardName: 'MikroTik', version: '-', connected: false, resourceAvailable: false, cpuLoad: null, cpuLoadAvailable: false, memoryPercent: null, hddPercent: null, uptime: '-', voltage: null, temperature: null },
      traffic: { wanInterface: null, wanRxBps: 0, wanTxBps: 0, wanRxMbps: 0, wanTxMbps: 0, totalRxBps: 0, totalTxBps: 0, totalRxMbps: 0, totalTxMbps: 0, wan: null, pppoe: null, hotspot: null, voucher: null, total: null, history: [] },
      interfaces: [],
      interfacesRouter: { id: routerId, name: null, role: null },
      pppoeInterfaces: [],
      voucherInterfaces: [],
      clients: {
        pppoe: { configured: false, connected: false, available: false, active: null, offline: null, disabled: null, total: null, activePercent: null },
        hotspot: { configured: false, connected: false, available: false, active: null, activeSessions: null, activeUsers: null, total: null, activePercent: null },
        billing: { total: 0, active: 0, suspended: 0, available: false }
      },
      acs: { total: null, online: null, critical: 0, staleCritical: 0, rxKnown: 0, rxUnknown: 0, onlinePercent: null, configured: false, available: false, partial: false, pending: true, servers: [] },
      security: { blockedCount: 0, available: false }
    });
  }
});

router.get('/api/mikrotik/hotspot-summary', requireAdmin, async (req, res) => {
  const routerId = voucherDestinationRouterId(req, req.query.routerId);
  try {
    const summary = await mikrotikService.getHotspotSummary(routerId);
    const labels = roleRouterLabels();
    return res.json({ ...summary, routerId, routerName: labels.voucherRouter ? labels.voucherRouter.name : null, sourceLabel: 'Voucher' });
  } catch (e) {
    return res.status(503).json({ available: false, onlineSessions: null, onlineUsers: null, total: null, routerId, error: e.message });
  }
});

router.get('/api/mikrotik/hotspot-profiles', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getHotspotProfiles(voucherDestinationRouterId(req, req.query.routerId))); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/active-pppoe', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getPppoeActive(roleRouterIdOrDefault(req.query.routerId, 'pppoe'))); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/active-hotspot', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getHotspotActive(voucherDestinationRouterId(req, req.query.routerId))); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/ip-pools', requireAdmin, async (req, res) => {
  try { res.json(await mikrotikService.getIpPools(roleRouterIdOrDefault(req.query.routerId, 'pppoe'))); } catch (e) { res.status(500).json({ error: e.message }); }
});

// PPPoE Profiles CRUD
router.post('/api/mikrotik/pppoe-profiles', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.addPppoeProfile(req.body, roleRouterIdOrDefault(req.query.routerId, 'pppoe')); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/pppoe-profiles/:id/update', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.updatePppoeProfile(req.params.id, req.body, roleRouterIdOrDefault(req.query.routerId, 'pppoe')); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/pppoe-profiles/:id/delete', requireAdmin, async (req, res) => {
  try { await mikrotikService.deletePppoeProfile(req.params.id, roleRouterIdOrDefault(req.query.routerId, 'pppoe')); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// Hotspot User Profiles CRUD
router.get('/api/mikrotik/hotspot-user-profiles', requireAdmin, async (req, res) => {
  try {
    const routerId = voucherDestinationRouterId(req, req.query.routerId);
    const rows = await mikrotikService.getHotspotUserProfiles(routerId);
    let packageRows = [];
    try {
      packageRows = db.prepare(`
        SELECT profile_name, price, validity, prefix, code_length, charset, is_active
        FROM voucher_packages WHERE router_id = ?
      `).all(routerId);
    } catch (_) {}
    const packageByProfile = new Map(packageRows.map(r => [String(r.profile_name), r]));
    res.json((Array.isArray(rows) ? rows : []).map((r) => {
      const pkg = packageByProfile.get(String(r.name || '').trim()) || null;
      const meta = resolveVoucherProfileMetadata(r, pkg);
      const mikrotikMeta = meta && meta.mikrotik;
      return {
        ...r,
        id: r.id || r['.id'],
        router_id: routerId,
        mikrotik_price: mikrotikMeta ? Number(mikrotikMeta.price || 0) : null,
        mikrotik_validity: mikrotikMeta ? mikrotikMeta.validity : null,
        effective_price: meta ? Number(meta.price || 0) : null,
        effective_validity: meta ? meta.validity : null,
        metadata_source: meta ? meta.source : null,
        validity_label: meta && meta.validity ? formatVoucherValidity(meta.validity) : '',
        duration_mismatch: meta && meta.validity ? voucherNameDurationMismatch(r.name, meta.validity) : null,
        session_timeout_label: r.sessionTimeout ? formatVoucherValidity(r.sessionTimeout) : '',
        package_config: pkg ? {
          price: Number(pkg.price || 0),
          validity: pkg.validity,
          prefix: pkg.prefix || '',
          code_length: Number(pkg.code_length || 8),
          charset: pkg.charset || 'mixed',
          is_active: Number(pkg.is_active || 0),
          price_conflict: !!(meta && meta.price_conflict),
          validity_conflict: !!(meta && meta.validity_conflict)
        } : null
      };
    }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
router.get('/api/mikrotik/hotspot-user-profiles/:id', requireAdmin, async (req, res) => {
  try {
    const row = await mikrotikService.getHotspotUserProfileById(req.params.id, voucherDestinationRouterId(req, req.query.routerId));
    if (!row) return res.status(404).json({ error: 'Profile tidak ditemukan' });
    return res.json({ ok: true, row });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});
router.post('/api/mikrotik/hotspot-user-profiles', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.addHotspotUserProfile(req.body, voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId))); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/hotspot-user-profiles/:id/update', requireAdmin, express.json(), async (req, res) => {
  try { await mikrotikService.updateHotspotUserProfile(req.params.id, req.body, voucherDestinationRouterId(req, req.query.routerId ?? (req.body && req.body.routerId))); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/mikrotik/hotspot-user-profiles/:id/delete', requireAdmin, async (req, res) => {
  try { await mikrotikService.deleteHotspotUserProfile(req.params.id, voucherDestinationRouterId(req, req.query.routerId)); res.json({ success: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/mikrotik/backup', requireAdmin, async (req, res) => {
  try {
    // Backup mengikuti pilihan router eksplisit; kosong = PPPoE nyata,
    // bukan router pertama (bisa Voucher) yang diam-diam ter-backup.
    const backup = await mikrotikService.getBackup(
      roleRouterIdOrDefault(req.query.routerId, 'pppoe'));
    res.setHeader('Content-disposition', 'attachment; filename=mikrotik_backup_' + new Date().toISOString().slice(0,10) + '.rsc');
    res.setHeader('Content-type', 'text/plain');
    res.send(backup);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── WHATSAPP ──────────────────────────────────────────────────────────────
// Global Broadcast Tracker
global.broadcastStatus = {
  active: false,
  total: 0,
  sent: 0,
  failed: 0,
  startTime: null,
  paused: false,
  stopped: false,
  currentBatch: 0,
  messagesPerHour: 0,
  hourlyLimit: 100
};

// Helper: Random delay generator untuk smart rate limiting
function getRandomDelay(baseDelayMs, varianceMs = 3000) {
  const minDelay = Math.max(baseDelayMs - varianceMs, 2000);
  const maxDelay = baseDelayMs + varianceMs;
  return Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
}

// Helper: Exponential backoff untuk error handling
function getBackoffDelay(attemptCount, baseDelayMs = 2000) {
  const maxDelay = 30000;
  const delay = Math.min(baseDelayMs * Math.pow(2, attemptCount), maxDelay);
  return delay + Math.floor(Math.random() * 1000);
}

// Helper: Message variation untuk menghindari spam detection
function addMessageVariation(message, index) {
  const variations = [
    '',
    '\n\n_',
    '\n\n•',
    '\n\n▪',
    '\n\n▫'
  ];
  const suffix = variations[index % variations.length];
  return message + suffix;
}

// Helper: Cek apakah waktu aman untuk broadcast (hindari jam sibuk)
function isSafeTimeToBroadcast() {
  const now = new Date();
  const hour = now.getHours();
  // Hindari jam 00:00 - 06:00 (jam malam) dan jam 18:00 - 21:00 (jam sibuk)
  return hour >= 8 && hour <= 17;
}

// Helper: Hitung delay berdasarkan jam (lebih lama di jam sibuk)
function getTimeBasedDelay(baseDelayMs) {
  const now = new Date();
  const hour = now.getHours();
  
  // Jam sibuk (18:00 - 21:00): delay 2x lebih lama
  if (hour >= 18 && hour <= 21) {
    return baseDelayMs * 2;
  }
  
  // Jam malam (00:00 - 06:00): delay 3x lebih lama
  if (hour >= 0 && hour <= 6) {
    return baseDelayMs * 3;
  }
  
  // Jam normal: delay normal
  return baseDelayMs;
}

// Helper: Cek duplicate message untuk menghindari spam
function isDuplicateMessage(phone, message, messageHistory) {
  const key = `${phone}_${message.substring(0, 50)}`;
  const lastSent = messageHistory.get(key);
  if (!lastSent) return false;
  
  const timeDiff = Date.now() - lastSent;
  return timeDiff < 3600000; // 1 jam
}

// Helper: Cek apakah error adalah permanent (tidak perlu retry)
function isPermanentError(errorMessage) {
  const permanentErrorPatterns = [
    /invalid.*number/i,
    /number.*not.*found/i,
    /phone.*not.*exist/i,
    /blocked/i,
    /banned/i,
    /not.*registered/i,
    /user.*not.*found/i,
    /WA_GUARD_HELD/i, // ditahan penjaga anti-spam: jangan retry
    /404/i,
    /400/i
  ];
  
  return permanentErrorPatterns.some(pattern => pattern.test(errorMessage));
}

// Helper: Cek apakah error adalah temporary (bisa retry)
function isTemporaryError(errorMessage) {
  const temporaryErrorPatterns = [
    /timeout/i,
    /network/i,
    /connection/i,
    /rate.*limit/i,
    /too.*many/i,
    /429/i,
    /500/i,
    /502/i,
    /503/i,
    /504/i
  ];
  
  return temporaryErrorPatterns.some(pattern => pattern.test(errorMessage));
}

// Global message history untuk duplicate detection
global.broadcastMessageHistory = new Map();

const waSvc = require('../services/whatsappService');

router.get('/whatsapp', requireAdminSession, requireSidebarMenuAccess('whatsapp'), async (req, res) => {
  const waGatewayType = getSetting('wa_gateway_type', 'baileys');
  // Nomor WA Pengirim kosong padahal sesi terhubung: isi dari nomor sesi
  // yang sedang terhubung (Baileys), bukan dibiarkan kosong membingungkan.
  let waConnectedPhone = '';
  if (!String(getSetting('meta_business_phone', '') || '').trim() && waGatewayType === 'baileys') {
    try {
      const { getWhatsappStatusSnapshot } = await import('../services/whatsappBot.mjs');
      const whatsappStatus = getWhatsappStatusSnapshot();
      if (whatsappStatus) {
        const raw = String(whatsappStatus.senderPhone || whatsappStatus.phoneNumber || whatsappStatus.user?.id || '');
        const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
        if (digits.length >= 8) waConnectedPhone = digits;
      }
    } catch (_) {}
  }
  const metaSettings = {
    meta_phone_number_id: getSetting('meta_phone_number_id', ''),
    meta_waba_id: getSetting('meta_waba_id', ''),
    meta_business_phone: getSetting('meta_business_phone', '') || waConnectedPhone
  };
  const fonnteSettings = {
    fonnte_api_url: getSetting('fonnte_api_url', 'https://api.fonnte.com/send'),
    fonnte_country_code: getSetting('fonnte_country_code', '62')
  };

  const whatsappAiMode = getSetting('whatsapp_ai_enabled', 'admin_only');

  res.render('admin/whatsapp', {
    title: 'Status WhatsApp', waTab: 'status',
    company: company(),
    activePage: 'whatsapp',
    msg: flashMsg(req),
    waGatewayType,
    metaSettings,
    waConnectedPhone,
    fonnteSettings,
    whatsappAiMode,
    waConnection: await whatsappConnectionSnapshot(),
    waGuardPaused: (() => { try { const v = db.getAppSetting('wa_guard_paused', 0); return v === 1 || v === '1' || v === true; } catch (_) { return false; } })(),
    telegramNotifyStatus: (() => { try { return require('../utils/telegramGuard').status(); } catch (_) { return null; } })(),
    isAdmin: !!req.session?.isAdmin,
    host: req.get('host') || 'localhost:3001'
  });
});

router.post('/whatsapp/gateway-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const {
      wa_gateway_type,
      meta_phone_number_id,
      meta_waba_id,
      meta_access_token,
      meta_verify_token,
      meta_business_phone,
      fonnte_token,
      fonnte_api_url,
      fonnte_country_code
    } = req.body;

    saveSettings(stripEmptySecrets({
      wa_gateway_type: wa_gateway_type || 'baileys',
      meta_phone_number_id: String(meta_phone_number_id || '').trim(),
      meta_waba_id: String(meta_waba_id || '').trim(),
      meta_access_token: String(meta_access_token || '').trim(),
      meta_verify_token: String(meta_verify_token || '').trim() || 'antigravity_meta_wa_secret',
      meta_business_phone: String(meta_business_phone || '').trim(),
      fonnte_token: String(fonnte_token || '').trim(),
      fonnte_api_url: String(fonnte_api_url || 'https://api.fonnte.com/send').trim(),
      fonnte_country_code: String(fonnte_country_code || '62').trim()
    }, ['meta_access_token', 'meta_verify_token', 'fonnte_token']));

    // Simpan pengaturan tidak memaksa bot/QR jalan; bot mulai dari
    // startup/Refresh admin saja (anti loop QR & risiko banned).

    req.session._msg = { type: 'success', text: 'Pengaturan WhatsApp Gateway (Baileys / Fonnte / Meta) berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan pengaturan: ' + e.message };
  }
  res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/guard-pause', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.urlencoded({ extended: true }), async (req, res) => {
  const wantsJson = String(req.headers['x-requested-with'] || '') === 'fetch' ||
    String(req.headers.accept || '').includes('application/json');
  try {
    const raw = String((req.body && req.body.paused) ?? '');
    if (!['0', '1'].includes(raw)) throw new Error('Nilai pause tidak valid.');
    const paused = raw === '1';
    if (!db.saveAppSetting('wa_guard_paused', paused ? 1 : 0)) {
      throw new Error('Gagal menyimpan status pause WA.');
    }
    // Verifikasi baca-balik: status yang ditampilkan harus sama
    // dengan yang dijalankan waGuard.
    const saved = db.getAppSetting('wa_guard_paused', 0);
    const pausedNow = saved === 1 || saved === '1' || saved === true;
    if (pausedNow !== paused) throw new Error('Status pause WA tidak tersimpan.');
    if (paused) {
      // Langsung hentikan antrean otomatis yang sudah mengantre:
      // generasi lama digugurkan, kiriman baru ditahan waGuard.
      // Balasan bot, kirim manual, bukti pembayaran tetap jalan.
      try { require('../utils/waGuard').invalidatePendingAutomatic('pause darurat WA'); } catch (_) {}
    }
    const message = paused
      ? 'PAUSE DARURAT WA AKTIF: broadcast, briefing, dan notifikasi otomatis berhenti. Balasan bot, kirim manual, dan bukti pembayaran tetap jalan.'
      : 'Pause darurat WA dimatikan. Kiriman otomatis jalan lagi dengan penjaga anti-spam.';
    if (wantsJson) return res.json({ ok: true, paused: pausedNow, message });
    req.session._msg = { type: paused ? 'danger' : 'success', text: message };
  } catch (e) {
    if (wantsJson) return res.status(500).json({ ok: false, error: e.message });
    req.session._msg = { type: 'danger', text: 'Gagal mengubah pause WA: ' + e.message };
  }
  return res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/ai-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { whatsapp_ai_enabled } = req.body;
    let mode = 'admin_only';
    if (whatsapp_ai_enabled === 'true') mode = true;
    else if (whatsapp_ai_enabled === 'false') mode = false;
    else mode = 'admin_only';

    saveSettings({ whatsapp_ai_enabled: mode });

    req.session._msg = {
      type: 'success',
      text: mode === 'admin_only'
        ? 'Pengaturan Bot AI berhasil disimpan: Khusus Admin Saja (Pelanggan tidak diganggu AI).'
        : (mode === true ? 'Pengaturan Bot AI berhasil disimpan: Aktif untuk Semua Pengguna (Admin & Pelanggan).' : 'Pengaturan Bot AI berhasil disimpan: Nonaktif Sepenuhnya.')
    };
  } catch (err) {
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan pengaturan AI: ' + err.message };
  }
  res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/test-fonnte', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), express.json(), async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone) return res.status(400).json({ success: false, error: 'Nomor HP tujuan wajib diisi.' });

    const fonnteSvc = require('../services/fonnteWhatsappService');
    const result = await fonnteSvc.testFonnteConnection(phone, message);
    res.json({ success: true, message: 'Pesan berhasil dikirim via Fonnte Gateway!', data: result });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// LIVE CHAT ROUTES
router.get('/whatsapp/live-chat', requireAdminSession, requireSidebarMenuAccess('whatsapp_live_chat'), async (req, res) => {
  const waGatewayType = getSetting('wa_gateway_type', 'baileys');
  const customers = customerSvc.getAllCustomers();
  res.render('admin/whatsapp_live_chat', {
    title: 'Live Chat WhatsApp',
    company: company(),
    activePage: 'whatsapp_live_chat',
    msg: flashMsg(req),
    gatewayType: waGatewayType,
    customers: customers || []
  });
});

router.get('/api/whatsapp/conversations', requireAdminSession, requireSidebarMenuAccess('whatsapp_live_chat'), (req, res) => {
  try {
    const list = waSvc.getRecentConversations(50);
    res.json({ ok: true, conversations: list });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/api/whatsapp/messages', requireAdminSession, requireSidebarMenuAccess('whatsapp_live_chat'), (req, res) => {
  try {
    const phone = req.query.phone || '';
    const list = waSvc.getChatHistory(phone, 100);
    res.json({ ok: true, messages: list });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/api/whatsapp/send-direct', requireAdminSession, requireSidebarMenuAccess('whatsapp_live_chat'), express.json(), async (req, res) => {
  try {
    const { phone, message } = req.body;
    const digits = String(phone || '').replace(/\D/g, '');
    const normalizedPhone = digits.startsWith('0') ? '62' + digits.slice(1) : digits;
    if (!/^62\d{8,13}$/.test(normalizedPhone) || !String(message || '').trim()) {
      return res.status(400).json({ success: false, error: 'Nomor WhatsApp atau pesan tidak valid' });
    }
    if (String(message).length > 4000) {
      return res.status(400).json({ success: false, error: 'Pesan terlalu panjang (maksimal 4000 karakter)' });
    }

    await waSvc.sendWhatsAppMessage(normalizedPhone, String(message).trim());
    res.json({ success: true, message: 'Pesan WhatsApp terkirim' });
  } catch (e) {
    const errorText = e?.message || (typeof e === 'string' ? e : JSON.stringify(e));
    res.status(500).json({ success: false, error: errorText });
  }
});

// ==========================================
// VOICE AI ASSISTANT (TALK-TO-SPEECH) ROUTES
// ==========================================
router.get('/voice-assistant', requireAdminSession, requireSidebarMenuAccess('voice_assistant'), (req, res) => {
  res.render('admin/voice_assistant', {
    title: 'Voice AI Assistant',
    company: company(),
    activePage: 'voice_assistant',
    adminName: (typeof req.session.adminUser === 'string' ? req.session.adminUser : req.session.adminUser?.name) || 'Administrator',
    msg: flashMsg(req)
  });
});

function requireAdminOrVoiceToken(req, res, next) {
  if (req.session?.isAdmin || req.session?.isCashier) return next();
  const token = req.headers['x-api-token'] || req.query?.token || req.body?.apiToken || (req.headers['authorization'] ? req.headers['authorization'].replace(/^Bearer\s+/i, '') : null);
  const configuredToken = String(getSetting('voice_api_token', '') || '').trim();
  if (configuredToken && token && String(token).trim() === configuredToken) {
    req.voiceAiAuthorized = true; req.voiceAiName = 'GobesNet Voice AI';
    return next();
  }
  return res.redirect('/admin/login');
}

router.post('/api/voice-assistant/ask', requireAdminOrVoiceToken, requireSidebarMenuAccess('voice_assistant'), express.json(), async (req, res) => {
  try {
    const rawQuestion = String(req.body.message || '').trim();
    if (!rawQuestion) {
      return res.status(400).json({ ok: false, error: 'Pesan suara atau teks tidak boleh kosong.' });
    }

    const senderName = (typeof req.session?.adminUser === 'string' ? req.session.adminUser : req.session?.adminUser?.name) || req.voiceAiName || 'Admin';
    const answer = await telegramAi.askAi({
      question: rawQuestion,
      senderName,
      isAdmin: !!(req.session?.isAdmin || req.voiceAiAuthorized),
      extraContext: {
        phone: req.session.adminUser?.phone || '',
        adminName: senderName,
        contextSource: 'admin_portal',
        req
      }
    });

    const cleanDisplay = typeof telegramAi.cleanAiResponse === 'function' ? telegramAi.cleanAiResponse(answer) : answer;
    const speechText = voiceTts.cleanTextForSpeech(cleanDisplay);

    res.json({
      ok: true,
      text: cleanDisplay,
      speechText
    });
  } catch (err) {
    logger.error('[VoiceAssistant] Error: ' + err.message);
    res.status(500).json({ ok: false, error: err.message || 'Gagal memproses AI' });
  }
});

router.get('/api/voice-assistant/tts', requireAdminOrVoiceToken, requireSidebarMenuAccess('voice_assistant'), async (req, res) => {
  try {
    const text = String(req.query.text || '').trim();
    if (!text) {
      return res.status(400).send('Teks kosong');
    }

    const audioBuffer = await voiceTts.generateIndonesianSpeech(text);
    if (!audioBuffer) {
      return res.status(500).send('Gagal membuat audio');
    }

    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      'Cache-Control': 'public, max-age=86400'
    });
    res.send(audioBuffer);
  } catch (err) {
    logger.error('[VoiceTTS Route] Error: ' + err.message);
    res.status(500).send('Error generate TTS: ' + err.message);
  }
});

router.get('/api/soundbox/poll', requireAdminSession, (req, res) => {
  try {
    const soundboxSvc = require('../services/soundboxService');
    const afterId = Number(req.query.afterId || 0);
    const events = soundboxSvc.getLatestEvents(afterId, 15, req.session?.isCashier ? 'cashier' : 'admin');
    res.json({ success: true, events });
  } catch (err) {
    logger.error('[Soundbox Route] Poll error: ' + err.message);
    res.status(500).json({ success: false, message: err.message, events: [] });
  }
});

router.post('/api/soundbox/test', requireAdminSession, (req, res) => {
  try {
    const soundboxSvc = require('../services/soundboxService');
    const customText = req.body?.speechText;
    const amount = Number(req.body?.amount || 50000);
    const id = soundboxSvc.queueSoundboxEvent({
      type: 'test',
      title: 'Uji Suara Kasir',
      speechText: customText || ('Uji coba speaker kasir berhasil. Pembayaran sebesar ' + soundboxSvc.formatRupiahSpoken(amount) + ' diterima.'),
      amount,
      customerName: 'Admin Soundbox'
    });
    res.json({ success: true, eventId: id });
  } catch (err) {
    logger.error('[Soundbox Route] Test error: ' + err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/whatsapp/templates', requireAdminSession, requireSidebarMenuAccess('whatsapp_templates'), async (req, res) => {
  const comp = company();
  const defaultAutoBilling = `Yth. Pelanggan {{nama}},\n\nIni adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n📦 *Paket:* {{paket}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS:* Rp {{qris_nominal}}\n📅 *Periode:* {{rincian}}\n\nMohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\nTerima kasih atas kerja samanya.\nSalam,\nAdmin ${comp}`;
  
  const defaultQris = `Yth. Pelanggan {{nama}},\n\nBerikut rincian tagihan manual + Kode Bayar QRIS Anda:\n\n📦 *Paket:* {{paket}}\n📅 *Periode:* {{periode}}\n💰 *Total Tagihan:* Rp {{tagihan}}\n💰 *Nominal QRIS (termasuk kode unik):* Rp {{qris_nominal}}\n\n{{qris_qr}}\n\nPortal pelanggan: {{link}}\n\nTerima kasih.`;

  const defaultSuccess = whatsappService.DEFAULT_PAYMENT_SUCCESS_TEMPLATE;

  const defaultIsolir = whatsappService.DEFAULT_ISOLIR_TEMPLATE;

  const templates = {
    whatsapp_auto_billing_message: whatsappService.normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message', defaultAutoBilling)),
    whatsapp_billing_qris_message: whatsappService.normalizeQrisManualTemplate(db.getAppSetting('whatsapp_billing_qris_message', defaultQris)),
    whatsapp_payment_success_message: whatsappService.normalizePaymentSuccessTemplate(db.getAppSetting('whatsapp_payment_success_message', defaultSuccess)),
    whatsapp_broadcast_paid_message: whatsappService.normalizeBroadcastPaidTemplate(db.getAppSetting('whatsapp_broadcast_paid_message', '')),
    whatsapp_isolir_message: whatsappService.normalizeIsolirTemplate(db.getAppSetting('whatsapp_isolir_message', defaultIsolir))
  };

  res.render('admin/whatsapp_templates', {
    title: 'Templat WhatsApp', waTab: 'templates',
    company: comp,
    activePage: 'whatsapp_templates',
    msg: flashMsg(req),
    templates
  });
});

router.post('/whatsapp/templates', requireAdminSession, requireSidebarMenuAccess('whatsapp_templates'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const {
      whatsapp_auto_billing_message,
      whatsapp_billing_qris_message,
      whatsapp_payment_success_message,
      whatsapp_broadcast_paid_message,
      whatsapp_isolir_message
    } = req.body;

    db.saveAppSetting('whatsapp_auto_billing_message', whatsappService.normalizeReminderTemplate(whatsapp_auto_billing_message || ''));
    db.saveAppSetting('whatsapp_billing_qris_message', whatsappService.normalizeQrisManualTemplate(whatsapp_billing_qris_message || ''));
    db.saveAppSetting('whatsapp_payment_success_message', whatsappService.normalizePaymentSuccessTemplate(whatsapp_payment_success_message || ''));
    db.saveAppSetting('whatsapp_broadcast_paid_message', whatsappService.normalizeBroadcastPaidTemplate(whatsapp_broadcast_paid_message || ''));
    db.saveAppSetting('whatsapp_isolir_message', whatsappService.normalizeIsolirTemplate(whatsapp_isolir_message || ''));

    req.session._msg = { type: 'success', text: 'Template WhatsApp berhasil disimpan ke database.' };
  } catch (e) {
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan template: ' + e.message };
  }
  res.redirect('/admin/whatsapp/templates');
});

async function whatsappConnectionSnapshot() {
  if (!getSetting('whatsapp_enabled', true)) return { connection: 'close', connected: false, reason: 'WhatsApp dimatikan di pengaturan.' };
  const gatewayType = getSetting('wa_gateway_type', 'baileys');
  if (gatewayType === 'fonnte') {
    const ok = !!getSetting('fonnte_token', '');
    return { connection: ok ? 'open' : 'close', connected: ok, gateway: gatewayType, reason: ok ? '' : 'Token Fonnte belum diatur.' };
  }
  if (gatewayType === 'meta') {
    const ok = !!(getSetting('meta_phone_number_id', '') && getSetting('meta_access_token', ''));
    return { connection: ok ? 'open' : 'close', connected: ok, gateway: gatewayType, reason: ok ? '' : 'Meta WhatsApp belum lengkap diatur.' };
  }
  try {
    const { getWhatsappStatusSnapshot } = await import('../services/whatsappBot.mjs');
    const snap = getWhatsappStatusSnapshot() || {};
    return { ...snap, connected: snap.connection === 'open', gateway: gatewayType, reason: snap.connection === 'open' ? '' : 'WhatsApp belum terhubung. Pindai QR di menu WhatsApp dulu.' };
  } catch (_) {
    return { connection: 'close', connected: false, gateway: gatewayType, reason: 'Status WhatsApp belum terbaca.' };
  }
}

router.get('/whatsapp/broadcast', requireAdminSession, requireSidebarMenuAccess('broadcast'), async (req, res) => {
  const comp = company();
  const defaultAutoBillingMsg =
    `Yth. Pelanggan {{nama}},\n\n` +
    `Ini adalah pengingat sebelum tanggal jatuh tempo/isolir.\n\n` +
    `📦 *Paket:* {{paket}}\n` +
    `💰 *Total Tagihan:* Rp {{tagihan}}\n` +
    `💰 *Nominal QRIS:* Rp {{qris_nominal}}\n` +
    `📅 *Periode:* {{rincian}}\n\n` +
    `Mohon segera melakukan pembayaran melalui portal pelanggan: {{link}}\n\n` +
    `Terima kasih atas kerja samanya.\n` +
    `Salam,\nAdmin ${comp}`;
  const autoBillingMsg = whatsappService.normalizeReminderTemplate(db.getAppSetting('whatsapp_auto_billing_message', defaultAutoBillingMsg));
  const broadcastPaidMsg = whatsappService.normalizeBroadcastPaidTemplate(db.getAppSetting('whatsapp_broadcast_paid_message', ''));

  res.render('admin/broadcast', {
    title: 'Kirim Massal WhatsApp', waTab: 'broadcast', company: comp, activePage: 'broadcast', msg: flashMsg(req),
    broadcastStatus: global.broadcastStatus, getSetting, broadcastDelay: getBroadcastDelaySeconds(), autoBillingMsg, broadcastPaidMsg, waConnection: await whatsappConnectionSnapshot()
  });
});

router.get('/api/whatsapp/broadcast-status', requireAdminSession, requireSidebarMenuAccess('broadcast'), (req, res) => {
  res.json(global.broadcastStatus);
});

// API: Pause Broadcast
router.post('/api/whatsapp/broadcast-pause', requireAdminSession, requireSidebarMenuAccess('broadcast'), (req, res) => {
  if (!global.broadcastStatus.active) {
    return res.json({ ok: false, error: 'Tidak ada broadcast yang sedang berjalan.' });
  }
  global.broadcastStatus.paused = true;
  logger.info('[Broadcast] Broadcast dipause oleh admin.');
  res.json({ ok: true, message: 'Broadcast berhasil dipause.' });
});

// API: Resume Broadcast
router.post('/api/whatsapp/broadcast-resume', requireAdminSession, requireSidebarMenuAccess('broadcast'), (req, res) => {
  if (!global.broadcastStatus.active) {
    return res.json({ ok: false, error: 'Tidak ada broadcast yang sedang berjalan.' });
  }
  global.broadcastStatus.paused = false;
  logger.info('[Broadcast] Broadcast dilanjutkan oleh admin.');
  res.json({ ok: true, message: 'Broadcast berhasil dilanjutkan.' });
});

// API: Stop Broadcast
router.post('/api/whatsapp/broadcast-stop', requireAdminSession, requireSidebarMenuAccess('broadcast'), (req, res) => {
  if (!global.broadcastStatus.active) {
    return res.json({ ok: false, error: 'Tidak ada broadcast yang sedang berjalan.' });
  }
  global.broadcastStatus.stopped = true;
  global.broadcastStatus.paused = false;
  logger.info('[Broadcast] Broadcast dihentikan oleh admin.');
  res.json({ ok: true, message: 'Broadcast berhasil dihentikan.' });
});

router.post('/whatsapp/broadcast', requireAdminSession, requireSidebarMenuAccess('broadcast'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { target, message, delay: customDelay, batchSize: customBatchSize, hourlyLimit: customHourlyLimit } = req.body;
    if (!message) throw new Error('Pesan tidak boleh kosong');
    const waConnection = await whatsappConnectionSnapshot();
    if (!waConnection.connected) throw new Error(waConnection.reason || 'WhatsApp belum terhubung. Broadcast tidak dijalankan.');
    
    // Smart Rate Limit Settings
    const baseDelayMs = normalizeBroadcastDelaySeconds(
      customDelay !== undefined && customDelay !== '' ? customDelay : getBroadcastDelaySeconds()) * 1000;
    const batchSize = parseInt(customBatchSize) || 15; // Default 15 pesan per batch (lebih aman)
    const batchPauseMs = 120000; // Pause 2 menit setelah setiap batch (lebih aman)
    const hourlyLimit = parseInt(customHourlyLimit) || 80; // Default 80 pesan per jam (lebih aman)
    
    if (customDelay !== undefined && customDelay !== '') {
      saveBroadcastDelaySeconds(customDelay);
    }

    if (global.broadcastStatus.active) {
      throw new Error('Ada proses broadcast yang sedang berjalan. Silakan tunggu hingga selesai.');
    }

    let customers = [];
    const allCust = customerSvc.getAllCustomers();
    
    if (target === 'all') {
      customers = allCust;
    } else if (target === 'active') {
      customers = allCust.filter(c => c.status === 'active');
    } else if (target === 'suspended') {
      customers = allCust.filter(c => c.status === 'suspended');
    } else if (target === 'unpaid') {
      customers = allCust.filter(c => c.unpaid_count > 0);
    }

    // Ambil pelanggan unik berdasarkan nomor HP ternormalisasi
    // (08.. dan 628.. adalah orang yang sama, jangan kirim dobel).
    const uniqueCustomers = [];
    const seenPhones = new Set();
    for (const c of customers) {
      let digits = String(c.phone || '').replace(/\D/g, '');
      if (digits.startsWith('0')) digits = '62' + digits.slice(1);
      else if (digits.startsWith('8')) digits = '62' + digits;
      if (digits.length >= 10 && !seenPhones.has(digits)) {
        uniqueCustomers.push(c);
        seenPhones.add(digits);
      }
    }

    if (uniqueCustomers.length === 0) {
      throw new Error('Tidak ada nomor pelanggan yang valid untuk target tersebut.');
    }
    
    // Initialize Tracker dengan Smart Rate Limit
    global.broadcastStatus = {
      active: true,
      total: uniqueCustomers.length,
      sent: 0,
      failed: 0,
      startTime: new Date(),
      paused: false,
      stopped: false,
      currentBatch: 0,
      messagesPerHour: 0,
      hourlyLimit: hourlyLimit
    };

    const sendMessageAsync = async () => {
      let batchCount = 0;
      let windowStartTime = Date.now();
      let messagesInCurrentHour = 0;

      let guardHeld = false;
      for (let i = 0; i < uniqueCustomers.length; i++) {
        if (guardHeld) break;
        if (global.broadcastStatus.stopped) {
          logger.info('[Broadcast] Dihentikan oleh admin.');
          break;
        }

        while (global.broadcastStatus.paused) {
          await new Promise(r => setTimeout(r, 1000));
          if (global.broadcastStatus.stopped) break;
        }
        if (global.broadcastStatus.stopped) break;

        // Rate Limiting: Cek batas per jam
        const now = Date.now();
        if (now - windowStartTime >= 3600000) {
          windowStartTime = now;
          messagesInCurrentHour = 0;
          global.broadcastStatus.messagesPerHour = 0;
        }

        if (messagesInCurrentHour >= hourlyLimit) {
          const waitTimeMs = 3600000 - (now - windowStartTime);
          logger.info(`[Broadcast] Batas per jam tercapai (${hourlyLimit} pesan). Menunggu ${Math.ceil(waitTimeMs / 60000)} menit...`);
          await new Promise(r => setTimeout(r, waitTimeMs));
          windowStartTime = Date.now();
          messagesInCurrentHour = 0;
          global.broadcastStatus.messagesPerHour = 0;
        }

        const cust = uniqueCustomers[i];
        let attemptCount = 0;
        const maxAttempts = 3;

        while (attemptCount < maxAttempts) {
          try {
            // Smart Random Delay
            const randomDelay = getRandomDelay(baseDelayMs, 2000);
            await new Promise(r => setTimeout(r, randomDelay));

            // Format Pesan dengan Spintax
            let formattedMsg = message.replace(/{{nama}}/gi, cust.name || 'Pelanggan')
              .replace(/{{tagihan}}/gi, Number(cust.unpaid_amount || cust.total_unpaid || 0).toLocaleString('id-ID'))
              .replace(/{{rincian}}/gi, cust.unpaid_periods || cust.period_text || '-')
              .replace(/{{paket}}/gi, cust.package_name || '-')
              .replace(/{{periode}}/gi, cust.unpaid_periods || cust.period_text || '-')
              .replace(/{{rincian_detail}}/gi, '')
              .replace(/{{link_portal}}/gi, (getSetting('public_base_url', '') || 'https://www.gobes.my.id') + '/customer/login')
              .replace(/{{link}}/gi, (getSetting('public_base_url', '') || 'https://www.gobes.my.id') + '/customer/login');

            const { parseSpintax } = await import('../services/whatsappBot.mjs');
            formattedMsg = parseSpintax(formattedMsg);
            formattedMsg = addMessageVariation(formattedMsg, i);

            const bcOk = await waSvc.sendWhatsAppMessage(cust.phone, formattedMsg, { category: 'broadcast' });
            if (!bcOk) throw new Error('Gagal kirim pesan broadcast');
            global.broadcastStatus.sent++;
            messagesInCurrentHour++;
            global.broadcastStatus.messagesPerHour = messagesInCurrentHour;
            batchCount++;
            
            // Batch Processing: Pause setelah N pesan
            if (batchCount >= batchSize && i < uniqueCustomers.length - 1) {
              logger.info(`[Broadcast] Selesai batch ${global.broadcastStatus.currentBatch + 1} (${batchSize} pesan). Pause ${Math.floor(batchPauseMs / 1000)} detik...`);
              global.broadcastStatus.currentBatch++;
              await new Promise(r => setTimeout(r, batchPauseMs));
              batchCount = 0;
            }
            
            break; // Sukses, keluar dari retry loop
          } catch (e) {
            attemptCount++;
            const errorMsg = e.message || e.toString();

            if (/WA_GUARD_HELD/.test(errorMsg)) {
              // Ditahan penjaga anti-spam: berhenti, jangan retry dan
              // jangan lanjut membanjiri antrean ke pelanggan berikutnya.
              logger.warn(`[Broadcast] Berhenti: ${errorMsg}`);
              guardHeld = true;
              global.broadcastStatus.failed++;
              break;
            }
            // Cek apakah error permanent (tidak perlu retry)
            if (isPermanentError(errorMsg)) {
              logger.warn(`[Broadcast] SKIP: Error permanent untuk ${cust.phone} - ${errorMsg}`);
              global.broadcastStatus.failed++;
              break; // Skip retry langsung ke pelanggan berikutnya
            }
            
            // Error temporary, bisa retry
            logger.error(`[Broadcast] Gagal kirim ke ${cust.phone} (attempt ${attemptCount}/${maxAttempts}): ${errorMsg}`);
            
            if (attemptCount >= maxAttempts) {
              logger.warn(`[Broadcast] Max attempts tercapai untuk ${cust.phone}`);
              global.broadcastStatus.failed++;
            } else {
              // Exponential backoff untuk retry
              const backoffDelay = getBackoffDelay(attemptCount);
              logger.info(`[Broadcast] Retry ke ${cust.phone} dalam ${Math.floor(backoffDelay / 1000)} detik...`);
              await new Promise(r => setTimeout(r, backoffDelay));
            }
          }
        }
      }
      
      global.broadcastStatus.active = false;
      logger.info(`[Broadcast] Selesai. Terkirim: ${global.broadcastStatus.sent}, Gagal: ${global.broadcastStatus.failed}`);
    };
    
    sendMessageAsync(); 

    req.session._msg = { type: 'success', text: `Broadcast sedang diproses untuk dikirim ke ${uniqueCustomers.length} pelanggan dengan smart rate limit.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal Broadcast: ' + e.message };
  }
  res.redirect('/admin/whatsapp/broadcast');
});

router.post('/whatsapp/auto-billing', requireAdminSession, requireSidebarMenuAccess('broadcast'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    const enabled = req.body && req.body.enabled ? true : false;
    const billingEnabled = req.body && req.body.billing_enabled ? true : false;
    const next = { whatsapp_auto_billing_enabled: enabled, whatsapp_billing_to_customer_enabled: billingEnabled };
    if (req.body && req.body.delay !== undefined && req.body.delay !== '') {
      next.whatsapp_broadcast_delay = normalizeBroadcastDelaySeconds(req.body.delay);
    }
    const msg = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (msg) {
      db.saveAppSetting('whatsapp_auto_billing_message', whatsappService.normalizeReminderTemplate(msg));
    }
    const paidMsg = req.body && typeof req.body.paid_message === 'string' ? req.body.paid_message.trim() : '';
    if (paidMsg) {
      db.saveAppSetting('whatsapp_broadcast_paid_message',
        whatsappService.normalizeBroadcastPaidTemplate(paidMsg));
    }
    saveSettings(next);
    req.session._msg = { type: 'success', text: `Broadcast tagihan otomatis tanggal 28 ${enabled ? 'diaktifkan' : 'dimatikan'}. Notifikasi tagihan ke pelanggan ${billingEnabled ? 'diaktifkan' : 'dimatikan'}.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal menyimpan pengaturan: ' + e.message };
  }
  res.redirect('/admin/whatsapp/broadcast');
});

router.get('/api/whatsapp/status', requireAdmin, async (req, res) => {
    try {
      if (!getSetting('whatsapp_enabled', true)) {
        return res.json({ connection: 'close', gateway: getSetting('wa_gateway_type', 'baileys'), enabled: false, message: 'WhatsApp dimatikan di pengaturan.' });
      }
      const gatewayType = getSetting('wa_gateway_type', 'baileys');
      if (gatewayType === 'fonnte') {
        const token = getSetting('fonnte_token', '');
        res.json({
          connection: token ? 'open' : 'close',
          gateway: 'fonnte',
          user: { id: 'fonnte_gateway', name: 'Fonnte Gateway' },
          lastUpdate: new Date().toISOString()
        });
      } else if (gatewayType === 'meta') {
        const phoneId = getSetting('meta_phone_number_id', '');
        const token = getSetting('meta_access_token', '');
        res.json({ connection: (phoneId && token) ? 'open' : 'connecting', gateway: 'meta' });
      } else {
        const { getWhatsappStatusSnapshot, startWhatsAppBot, isBotRunning } = await import('../services/whatsappBot.mjs');
        let snapshot = getWhatsappStatusSnapshot();
        if (getSetting('whatsapp_enabled', true) && !isBotRunning() && snapshot.connection !== 'open' && snapshot.connection !== 'qr' && !snapshot.nextReconnectAt) {
          startWhatsAppBot().catch(err => logger.error('Auto start Baileys error: ' + err.message));
          snapshot = getWhatsappStatusSnapshot();
        }
        res.json(snapshot);
      }
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

router.post('/whatsapp/test-notification', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), async (req, res) => {
  try {
    // Tombol uji tidak boleh aktif/mengirim saat sesi putus: server
    // memeriksa ulang, bukan percaya tombol UI saja.
    if (!getSetting('whatsapp_enabled', true)) throw new Error('WhatsApp dimatikan di pengaturan.');
    const gatewayType = getSetting('wa_gateway_type', 'baileys');
    if (gatewayType === 'baileys') {
      const { getWhatsappStatusSnapshot } = await import('../services/whatsappBot.mjs');
      if (getWhatsappStatusSnapshot().connection !== 'open') {
        throw new Error('WhatsApp belum terhubung. Tunggu status Terhubung, lalu coba lagi.');
      }
    } else if (gatewayType === 'fonnte' && !getSetting('fonnte_token', '')) {
      throw new Error('Token Fonnte belum diatur.');
    } else if (gatewayType === 'meta' && !(getSetting('meta_phone_number_id', '') && getSetting('meta_access_token', ''))) {
      throw new Error('Meta WhatsApp belum lengkap diatur.');
    }
    const waSvc = require('../services/whatsappService');
    const adminNumbers = getSetting('whatsapp_admin_numbers', []);
    const legacyNumbers = getSetting('admins', []);
    let adminPhone = getSetting('company_phone', '');
    if (Array.isArray(adminNumbers) && adminNumbers.length > 0) {
      adminPhone = adminNumbers[0];
    } else if (Array.isArray(legacyNumbers) && legacyNumbers.length > 0) {
      adminPhone = legacyNumbers[0];
    }
    if (!adminPhone) {
      throw new Error('Nomor WhatsApp admin belum dikonfigurasi di Pengaturan WhatsApp / Perusahaan.');
    }

    logger.info(`[WA Test] Mengirim test notifikasi ke nomor admin: ${adminPhone}`);
    const msg =
      `🧪 *TEST NOTIFIKASI WHATSAPP*\n\n` +
      `✅ Jika pesan ini masuk, berarti notifikasi WhatsApp dari Billing System sudah berfungsi dengan baik.\n` +
      `📅 Waktu: ${getNowLocal()}`;
    const ok = await waSvc.sendWhatsAppMessage(adminPhone, msg);
    if (!ok) throw new Error('Gagal mengirim pesan test WhatsApp.');
    logger.info(`[WA Test] Test notifikasi sukses terkirim ke ${adminPhone}`);
    req.session._msg = { type: 'success', text: 'Test notifikasi WhatsApp berhasil dikirim ke ' + adminPhone };
  } catch (e) {
    logger.error(`[WA Test] Gagal mengirim test notifikasi: ${e.message}`);
    req.session._msg = { type: 'error', text: 'Gagal kirim test WhatsApp: ' + e.message };
  }
  res.redirect('/admin/whatsapp');
});

router.post('/whatsapp/reset', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), (req, res) => {
  try {
    const authFolder = getSetting('whatsapp_auth_folder', 'auth_info_baileys');
    const folderPath = path.resolve(__dirname, '..', authFolder);
    
    if (fs.existsSync(folderPath)) {
      fs.rmSync(folderPath, { recursive: true, force: true });
      logger.info(`[WA] Session reset by admin. Folder ${authFolder} deleted.`);
      
      // Trigger restart bot secara asinkron
      import('../services/whatsappBot.mjs').then(m => m.restartWhatsAppBot()).catch(e => {
        logger.error('Failed to trigger WA restart:', e.message);
      });

      req.session._msg = { text: 'Sesi WhatsApp berhasil dihapus. Bot sedang memulai ulang, silakan tunggu QR Code muncul.', type: 'success' };
    } else {
      req.session._msg = { text: 'Folder sesi tidak ditemukan atau sudah dihapus.', type: 'warning' };
    }
    res.redirect('/admin/whatsapp');
  } catch (e) {
    logger.error('Failed to reset WA session:', e.message);
    req.session._msg = { text: 'Gagal menghapus sesi: ' + e.message, type: 'danger' };
    res.redirect('/admin/whatsapp');
  }
});

router.post('/whatsapp/repair-keys', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('whatsapp'), async (req, res) => {
  try {
    const { cleanStaleSessionKeys, restartWhatsAppBot } = await import('../services/whatsappBot.mjs');
    const cleaned = cleanStaleSessionKeys();
    await restartWhatsAppBot();
    req.session._msg = {
      text: `Berhasil membersihkan ${cleaned} cache session/pre-key usang. Bot Baileys telah di-refresh tanpa perlu scan QR ulang.`,
      type: 'success'
    };
    res.redirect('/admin/whatsapp');
  } catch (e) {
    logger.error('Failed to repair WA session keys:', e.message);
    req.session._msg = { text: 'Gagal memperbaiki session keys: ' + e.message, type: 'danger' };
    res.redirect('/admin/whatsapp');
  }
});

// ─── ROUTERS (MULTI-ROUTER) ──────────────────────────────────────────────────
router.get('/routers', requireAdminSession, requireSidebarMenuAccess('routers'), (req, res) => {
  res.render('admin/routers', {
    title: 'Manajemen Router', company: company(), activePage: 'routers',
    // Password router tampil penuh khusus admin login (Imam
    // 2026-12-22); kasir terhalang guard dan tidak menerima field ini.
    // role/roleLabel: label sumber PPPoE vs Hotspot Voucher yang sama
    // dengan Monitoring/NOC, supaya kartu tidak tercampur peran.
    routers: mikrotikService.getAllRouters().map((r) => {
      const role = routerRoleOf(r.id);
      return {
        id: r.id, name: r.name, host: r.host, port: r.port, user: r.user,
        password_display: req.session?.isAdmin ? String(r.password || '') : '',
        description: r.description || '', is_active: r.is_active,
        role, roleLabel: routerRoleLabel(role, r.name),
      };
    }), msg: flashMsg(req)
  });
});

// ─── PROMO SLIDES ─────────────────────────────────────────────────────────────
router.get('/promo-slides', requireAdminSession, requireSidebarMenuAccess('promo_slides'), (req, res) => {
  try {
    const slides = db.prepare(`
      SELECT * FROM promo_slides 
      ORDER BY sort_order ASC, id ASC
    `).all().map((slide) => ({
      ...slide,
      image_exists: slide.image_path ? uploadExists(slide.image_path) : false
    }));
    
    res.render('admin/promo_slides', {
      title: 'Manajemen Promo Slides',
      company: company(),
      activePage: 'promo_slides',
      slides: slides || [],
      msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
    res.redirect('/admin');
  }
});

router.get('/api/promo-slides/:id', requireAdminSession, requireSidebarMenuAccess('promo_slides'), (req, res) => {
  try {
    const slide = db.prepare('SELECT * FROM promo_slides WHERE id = ?').get(Number(req.params.id));
    if (!slide) return res.status(404).json({ error: 'Slide tidak ditemukan' });
    res.json({ ...slide, image_exists: slide.image_path ? uploadExists(slide.image_path) : false });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function validatePromoInput(body) {
  const title = String(body.title || '').trim();
  if (!title) throw new Error('Judul promo wajib diisi');
  const url = String(body.url || '').trim();
  if (url && !/^https?:\/\//i.test(url) && !url.startsWith('/')) {
    throw new Error('Link promo harus diawali http://, https://, atau /');
  }
  const sd = String(body.start_date || ''), ed = String(body.end_date || '');
  const okDate = (v) => !v || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00').getTime()));
  if (!okDate(sd) || !okDate(ed)) throw new Error('Tanggal promo tidak valid');
  if (sd && ed && sd > ed) throw new Error('Tanggal mulai tidak boleh sesudah tanggal akhir');
  return { title, url, start_date: sd || null, end_date: ed || null };
}
function promoImageFilePath(imagePath) {
  // Hanya file di folder promo yang boleh dihapus dari disk.
  const base = path.resolve(__dirname, '..', 'public', 'uploads', 'promo_slides');
  const full = path.resolve(__dirname, '..', 'public', String(imagePath || ''));
  return full.startsWith(base + path.sep) ? full : null;
}

router.post('/promo-slides', requireAdminSession, requireSidebarMenuAccess('promo_slides'), promoUpload.single('image'), (req, res) => {
  try {
    const { description, open_in_new_tab, sort_order, is_active } = req.body;
    const { title, url, start_date, end_date } = validatePromoInput(req.body);

    if (!req.file) throw new Error('Gambar harus diupload');
    
    const imagePath = `/uploads/promo_slides/${req.file.filename}`;
    
    db.prepare(`
      INSERT INTO promo_slides (title, description, image_path, url, open_in_new_tab, sort_order, start_date, end_date, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      title,
      String(description || '').trim(),
      imagePath,
      url,
      open_in_new_tab === 'on' ? 1 : 0,
      Number(sort_order) || 0,
      start_date,
      end_date,
      is_active === 'on' ? 1 : 0
    );
    
    req.session._msg = { type: 'success', text: 'Promo slide berhasil ditambahkan' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/promo-slides');
});

router.post('/promo-slides/:id/update', requireAdminSession, requireSidebarMenuAccess('promo_slides'), promoUpload.single('image'), (req, res) => {
  try {
    const { description, open_in_new_tab, sort_order, is_active } = req.body;
    const { title, url, start_date, end_date } = validatePromoInput(req.body);
    const slideId = Number(req.params.id);
    
    const slide = db.prepare('SELECT * FROM promo_slides WHERE id = ?').get(slideId);
    if (!slide) throw new Error('Slide tidak ditemukan');
    
    let imagePath = slide.image_path;
    let oldImagePath = null;
    
    if (req.file) {
      oldImagePath = slide.image_path;
      imagePath = `/uploads/promo_slides/${req.file.filename}`;
    }
    
    db.prepare(`
      UPDATE promo_slides SET 
        title = ?, description = ?, image_path = ?, url = ?, 
        open_in_new_tab = ?, sort_order = ?, start_date = ?, end_date = ?, is_active = ?,
        updated_at = NOW_LOCAL()
      WHERE id = ?
    `).run(
      title,
      String(description || '').trim(),
      imagePath,
      url,
      open_in_new_tab === 'on' ? 1 : 0,
      Number(sort_order) || 0,
      start_date,
      end_date,
      is_active === 'on' ? 1 : 0,
      slideId
    );
    
    // Cleanup old image file if new one was uploaded
    if (oldImagePath && oldImagePath !== imagePath) {
      const oldFilePath = promoImageFilePath(oldImagePath);
      try {
        if (oldFilePath && fs.existsSync(oldFilePath)) {
          fs.unlinkSync(oldFilePath);
          logger.info(`[PromoSlides] Deleted old image: ${oldFilePath}`);
        }
      } catch (err) {
        logger.warn(`[PromoSlides] Failed to delete old image: ${err.message}`);
        // Don't fail the request, just log warning
      }
    }
    
    req.session._msg = { type: 'success', text: 'Promo slide berhasil diperbarui' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/promo-slides');
});

router.post('/promo-slides/:id/delete', requireAdminSession, requireSidebarMenuAccess('promo_slides'), (req, res) => {
  try {
    const slideId = Number(req.params.id);
    
    // Get slide data to retrieve image path for cleanup
    const slide = db.prepare('SELECT * FROM promo_slides WHERE id = ?').get(slideId);
    
    // Delete from database
    db.prepare('DELETE FROM promo_slides WHERE id = ?').run(slideId);
    
    // Cleanup image file
    if (slide && slide.image_path) {
      const filePath = promoImageFilePath(slide.image_path);
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          logger.info(`[PromoSlides] Deleted image: ${filePath}`);
        }
      } catch (err) {
        logger.warn(`[PromoSlides] Failed to delete image: ${err.message}`);
        // Don't fail the request, just log warning
      }
    }
    
    req.session._msg = { type: 'success', text: 'Promo slide berhasil dihapus' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/promo-slides');
});

router.post('/routers', requireAdminSession, requireSidebarMenuAccess('routers'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    mikrotikService.createRouter(req.body);
    req.session._msg = { type: 'success', text: `Router "${req.body.name}" berhasil ditambahkan.` };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/routers');
});

router.post('/routers/:id/update', requireAdminSession, requireSidebarMenuAccess('routers'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    mikrotikService.updateRouter(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Router berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/routers');
});

router.post('/routers/:id/delete', requireAdminSession, requireSidebarMenuAccess('routers'), (req, res) => {
  try {
    mikrotikService.deleteRouter(req.params.id);
    req.session._msg = { type: 'success', text: 'Router berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/routers');
});

router.get('/api/routers/:id/test', requireAdmin, async (req, res) => {
  try {
    const conn = await mikrotikService.getConnection(req.params.id);
    if (conn && conn.api) {
      conn.api.close();
      return res.json({ success: true, message: 'Koneksi ke Router Berhasil!' });
    }
    throw new Error('Gagal terhubung ke router');
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

router.get('/api/routers/:id/details', requireAdmin, async (req, res) => {
  try {
    const routerId = req.params.id;
    const routerConfig = mikrotikService.getRouterById(routerId);
    if (!routerConfig) return res.status(404).json({ success: false, error: 'Router tidak ditemukan' });

    let liveData = {
      connected: false,
      identity: routerConfig.name || 'MikroTik',
      version: '-',
      boardName: '-',
      cpuLoad: null,
      resourceAvailable: false,
      freeMemory: 0,
      totalMemory: 0,
      freeHdd: 0,
      totalHdd: 0,
      uptime: '-',
      architecture: '-',
      cpuCount: 1,
      cpuFrequency: 0,
      // null = belum terbaca (router offline/gagal query), bukan 0 sesi.
      activePppoe: null,
      activeHotspot: null,
      customersCount: 0,
      error: null
    };

    // Pelanggan legacy router_id NULL/0 adalah pelanggan PPPoE lama:
    // hanya dihitung pada router berperan PPPoE (atau dual), bukan pada
    // router pertama menurut abjad yang bisa MikroTik Voucher.
    const role = routerRoleOf(routerId);
    liveData.role = role;
    liveData.roleLabel = routerRoleLabel(role, routerConfig.name);
    try {
      const countRes = (role === 'pppoe' || role === 'dual')
        ? db.prepare('SELECT COUNT(*) as total FROM customers WHERE router_id = ? OR router_id IS NULL OR router_id = 0').get(routerId)
        : db.prepare('SELECT COUNT(*) as total FROM customers WHERE router_id = ?').get(routerId);
      liveData.customersCount = countRes ? countRes.total : 0;
    } catch (e) {
      liveData.customersCount = 0;
    }

    try {
      const resource = await mikrotikService.getSystemResource(routerId);
      if (resource) {
        liveData.connected = true;
        liveData.resourceAvailable = true;
        const _cpu = Number(resource['cpu-load'] !== undefined ? resource['cpu-load'] : resource.cpuLoad);
        liveData.cpuLoad = (Number.isFinite(_cpu) && _cpu >= 0 && _cpu <= 100) ? Math.round(_cpu) : null;
        liveData.freeMemory = parseInt(resource['free-memory'] || resource.freeMemory || 0);
        liveData.totalMemory = parseInt(resource['total-memory'] || resource.totalMemory || 0);
        liveData.freeHdd = parseInt(resource['free-hdd-space'] || resource.freeHddSpace || 0);
        liveData.totalHdd = parseInt(resource['total-hdd-space'] || resource.totalHddSpace || 0);
        liveData.version = resource.version || '-';
        liveData.boardName = resource['board-name'] || resource.boardName || '-';
        liveData.uptime = resource.uptime || '-';
        liveData.architecture = resource['architecture-name'] || resource.architectureName || '-';
        liveData.cpuCount = resource['cpu-count'] || resource.cpuCount || 1;
        liveData.cpuFrequency = resource['cpu-frequency'] || resource.cpuFrequency || 0;
      }

      try {
        const identity = await mikrotikService.getSystemIdentity(routerId);
        if (identity) liveData.identity = identity;
      } catch (e) {}

      try {
        const activePpp = await mikrotikService.getPppoeActive(routerId);
        liveData.activePppoe = activePpp ? activePpp.length : 0;
        liveData.activePppoeList = Array.isArray(activePpp) ? activePpp.slice(0, 50).map(s => ({
          name: s.name || s['name'] || '-',
          address: s.address || s['address'] || '-',
          uptime: s.uptime || s['uptime'] || '-',
          callerId: s['caller-id'] || s.callerId || '-'
        })) : [];
      } catch (e) {
        liveData.activePppoe = null;
        liveData.activePppoeList = [];
      }

      try {
        const activeHs = await mikrotikService.getHotspotActive(routerId);
        liveData.activeHotspot = activeHs ? activeHs.length : 0;
        liveData.activeHotspotList = Array.isArray(activeHs) ? activeHs.slice(0, 50).map(h => ({
          user: h.user || h['user'] || '-',
          address: h.address || h['address'] || '-',
          mac: h['mac-address'] || h.mac || '-',
          uptime: h.uptime || h['uptime'] || '-'
        })) : [];
      } catch (e) {
        // Gagal membaca hotspot di router INI: jujur null, bukan 0.
        liveData.activeHotspot = null;
        liveData.activeHotspotList = [];
      }

    } catch (e) {
      liveData.connected = false;
      liveData.error = e.message;
    }

    // Password API router tidak pernah keluar lewat JSON detail.
    const { password: _pw, ...safeRouter } = routerConfig;
    res.json({
      success: true,
      router: { ...safeRouter, role: liveData.role, roleLabel: liveData.roleLabel },
      live: liveData
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/api/routers/:id/setup-firewall', requireAdmin, async (req, res) => {
  try {
    const result = await mikrotikService.setupIsolirFirewall(req.params.id);
    res.json(result);
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

router.get('/api/isolir-portal-script', requireAdmin, async (req, res) => {
  try {
    const data = await mikrotikService.generateIsolirPortalScript();
    res.json({ success: true, ...data });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/api/mikrotik/profiles/:routerId', requireAdmin, async (req, res) => {
  try {
    const profiles = await mikrotikService.getPppoeProfiles(req.params.routerId);
    res.json(profiles);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/api/mikrotik/users/:routerId', requireAdmin, async (req, res) => {
  try {
    const routerId = req.params.routerId ? Number(req.params.routerId) : null;
    const onlyUnused = String(req.query.onlyUnused || '') === '1';
    const excludeCustomerId = req.query.excludeCustomerId ? Number(req.query.excludeCustomerId) : null;
    const users = (await mikrotikService.getPppoeUsers(routerId) || [])
      .map(u => { const safe = { ...u }; if (!req.session?.isAdmin) delete safe.password; return safe; });
    if (!onlyUnused) return res.json(users);

    const rows = excludeCustomerId
      ? db.prepare("SELECT pppoe_username FROM customers WHERE router_id IS ? AND id != ? AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all(routerId, excludeCustomerId)
      : db.prepare("SELECT pppoe_username FROM customers WHERE router_id IS ? AND pppoe_username IS NOT NULL AND TRIM(pppoe_username) != ''").all(routerId);
    const used = new Set(rows.map(r => String(r.pppoe_username).trim()).filter(Boolean));
    const filtered = (Array.isArray(users) ? users : []).filter(u => u && u.name && !used.has(String(u.name).trim()));
    res.json(filtered);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
// ─── ATTENDANCE MANAGEMENT ───────────────────────────────────────────────────

// Attendance dashboard
router.get('/attendance', requireAdminSession, requireSidebarMenuAccess('attendance'), (req, res) => {
  try {
    const _rawDate = String(req.query.date || '');
    const _d = /^\d{4}-\d{2}-\d{2}$/.test(_rawDate) ? new Date(_rawDate + 'T00:00:00Z') : null;
    const date = (_d && !isNaN(_d.getTime()) && _d.toISOString().slice(0, 10) === _rawDate)
      ? _rawDate : getNowLocal().split(' ')[0];
    const attendances = annotateAttendancePhotos(attendanceSvc.getAttendanceByDate(date));
    const stats = attendanceSvc.getAttendanceStats(date);
    const lateCheckIns = annotateAttendancePhotos(attendanceSvc.getLateCheckIns(date));
    const notCheckedOut = annotateAttendancePhotos(attendanceSvc.getNotCheckedOut(date));
    
    res.render('admin/attendance', {
      title: 'Absensi Karyawan',
      company: company(),
      activePage: 'attendance',
      session: req.session,
      attendances,
      stats,
      lateCheckIns,
      notCheckedOut,
      selectedDate: date,
      msg: flashMsg(req),
      t: (key, defaultVal) => defaultVal || key
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat data absensi: ' + e.message };
    res.redirect('/admin');
  }
});

// Get attendance by date range (API)
router.get('/api/attendance/range', requireAdminSession, (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate) {
      return res.json({ success: false, message: 'Start date dan end date wajib diisi' });
    }
    
    const attendances = annotateAttendancePhotos(attendanceSvc.getAttendanceByDateRange(startDate, endDate));
    res.json({ success: true, data: attendances });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Get employee attendance history
router.get('/api/attendance/employee/:type/:id', requireAdminSession, (req, res) => {
  try {
    const { type, id } = req.params;
    const limit = req.query.limit ? parseInt(req.query.limit) : 30;
    const history = annotateAttendancePhotos(attendanceSvc.getAttendanceHistory(type, parseInt(id), limit));
    res.json({ success: true, data: history });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Get monthly summary
router.get('/api/attendance/summary/:type/:id/:year/:month', requireAdminSession, (req, res) => {
  try {
    const { type, id, year, month } = req.params;
    const summary = attendanceSvc.getMonthlyAttendanceSummary(
      type, 
      parseInt(id), 
      parseInt(year), 
      parseInt(month)
    );
    res.json({ success: true, data: summary });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Update attendance (admin correction)
router.post('/attendance/:id/update', requireAdminSession, express.json(), (req, res) => {
  try {
    const { id } = req.params;
    const { check_in_time, check_in_note, check_out_time, check_out_note } = req.body;
    
    // Calculate duration if both times provided
    let duration = 0;
    if (check_in_time && check_out_time) {
      const checkIn = parseDateInTimezone(check_in_time);
      const checkOut = parseDateInTimezone(check_out_time);
      if (checkIn && checkOut) {
        duration = Math.floor((checkOut - checkIn) / 1000 / 60);
      }
    }
    
    attendanceSvc.updateAttendance(parseInt(id), {
      check_in_time,
      check_in_note: check_in_note || '',
      check_out_time: check_out_time || null,
      check_out_note: check_out_note || '',
      work_duration_minutes: duration
    });
    
    auditSvc.log('admin', req.session.username || 'admin', 'update_attendance', `Updated attendance #${id}`);
    res.json({ success: true, message: 'Absensi berhasil diperbarui' });
  } catch (e) {
    res.json({ success: false, message: 'Gagal update absensi: ' + e.message });
  }
});

// Delete attendance
router.post('/attendance/:id/delete', requireAdminSession, (req, res) => {
  try {
    const { id } = req.params;
    attendanceSvc.deleteAttendance(parseInt(id));
    auditSvc.log('admin', req.session.username || 'admin', 'delete_attendance', `Deleted attendance #${id}`);
    req.session._msg = { type: 'success', text: 'Absensi berhasil dihapus' };
    res.redirect('/admin/attendance');
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal hapus absensi: ' + e.message };
    res.redirect('/admin/attendance');
  }
});

// Export attendance to Excel
router.get('/attendance/export', requireAdminSession, (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate) {
      req.session._msg = { type: 'error', text: 'Tanggal mulai dan akhir wajib diisi' };
      return res.redirect('/admin/attendance');
    }
    
    const attendances = attendanceSvc.getAttendanceByDateRange(startDate, endDate);
    
    // Prepare data for Excel
    const data = attendances.map(a => ({
      'ID': a.id,
      'Tipe Karyawan': a.employee_type,
      'Nama': a.employee_name,
      'Check In': a.check_in_time,
      'Lokasi Check In': a.check_in_lat && a.check_in_lng ? `${a.check_in_lat}, ${a.check_in_lng}` : '-',
      'Catatan Check In': a.check_in_note || '-',
      'Foto Check In': a.check_in_photo || '-',
      'Check Out': a.check_out_time || '-',
      'Lokasi Check Out': a.check_out_lat && a.check_out_lng ? `${a.check_out_lat}, ${a.check_out_lng}` : '-',
      'Catatan Check Out': a.check_out_note || '-',
      'Foto Check Out': a.check_out_photo || '-',
      'Durasi (menit)': a.work_duration_minutes || 0,
      'Status': a.status
    }));
    
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Absensi');
    
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    
    res.setHeader('Content-Disposition', `attachment; filename=absensi_${startDate}_${endDate}.xlsx`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal export: ' + e.message };
    res.redirect('/admin/attendance');
  }
});


// ─── PAYROLL / GAJI KARYAWAN ───────────────────────────────────────────────

router.get('/payroll', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  const now = new Date();
  const month = parseInt(req.query.month) || (now.getMonth() + 1);
  const year = parseInt(req.query.year) || now.getFullYear();

  const employees = payrollSvc.getAllEmployees();
  const slips = payrollSvc.getSlipsByPeriod(month, year);
  const summary = payrollSvc.getPayrollSummary(month, year);

  res.render('admin/payroll', {
    title: 'Gaji Karyawan',
    company: company(),
    employees,
    slips,
    summary,
    selectedMonth: month,
    selectedYear: year,
    msg: req.session._msg || null
  });
  req.session._msg = null;
});

router.post('/payroll/settings', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.upsertPayrollSetting(req.body);
    req.session._msg = { type: 'success', text: 'Pengaturan gaji berhasil disimpan.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + e.message };
  }
  res.redirect('/admin/payroll');
});

router.post('/payroll/generate', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  const month = parseInt(req.body.month);
  const year = parseInt(req.body.year);
  if (!month || !year) {
    req.session._msg = { type: 'error', text: 'Bulan dan tahun diperlukan' };
    return res.redirect('/admin/payroll');
  }

  const result = payrollSvc.generateAllSlips(month, year);
  req.session._msg = { 
    type: 'success', 
    text: `Generate selesai: ${result.generated} berhasil, ${result.skipped} dilewati, ${result.errors.length} error.` 
  };
  res.redirect(`/admin/payroll?month=${month}&year=${year}`);
});

router.post('/payroll/slip/:id/deduction', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), express.json(), (req, res) => {
  try {
    const { other_deduction, other_deduction_note } = req.body;
    payrollSvc.updateSlipDeductions(req.params.id, other_deduction, other_deduction_note);
    res.json({ success: true, message: 'Potongan diperbarui' });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

router.post('/payroll/slip/:id/approve', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.approveSlip(req.params.id);
    req.session._msg = { type: 'success', text: 'Slip berhasil di-approve.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect('back');
});

router.post('/payroll/slip/:id/paid', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.markSlipPaid(req.params.id);
    req.session._msg = { type: 'success', text: 'Slip ditandai lunas (paid).' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect('back');
});

router.post('/payroll/slip/:id/delete', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.deleteSlip(req.params.id);
    req.session._msg = { type: 'success', text: 'Slip berhasil dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect('back');
});

router.post('/payroll/bulk-approve', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.bulkApprove(parseInt(req.body.month), parseInt(req.body.year));
    req.session._msg = { type: 'success', text: 'Semua slip draft berhasil di-approve.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect('back');
});

router.post('/payroll/bulk-paid', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.bulkMarkPaid(parseInt(req.body.month), parseInt(req.body.year));
    req.session._msg = { type: 'success', text: 'Semua slip approved ditandai lunas.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect('back');
});

router.post('/payroll/delete-drafts', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    payrollSvc.deleteSlipsByPeriod(parseInt(req.body.month), parseInt(req.body.year));
    req.session._msg = { type: 'success', text: 'Semua slip draft dihapus.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: e.message };
  }
  res.redirect('back');
});

router.post('/payroll/slip/:id/update', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), express.urlencoded({ extended: true }), (req, res) => {
  try {
    payrollSvc.updateSlip(req.params.id, req.body);
    req.session._msg = { type: 'success', text: 'Rincian slip gaji berhasil diperbarui.' };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memperbarui slip: ' + e.message };
  }
  res.redirect('back');
});

router.get('/payroll/slip/:id/json', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  try {
    const slip = payrollSvc.getSlipById(req.params.id);
    if (!slip) return res.status(404).json({ success: false, message: 'Slip tidak ditemukan' });
    res.json({ success: true, slip });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

router.get('/payroll/slip/:id/print', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), (req, res) => {
  const slip = payrollSvc.getSlipById(req.params.id);
  if (!slip) return res.status(404).send('Slip tidak ditemukan');
  
  res.render('admin/print_payslip', {
    company: company(),
    slip,
    getNowLocal,
    formatDateLocal
  });
});

router.post('/payroll/slip/:id/send-wa', requireAdmin, restrictToAdmin, requireSidebarMenuAccess('payroll'), async (req, res) => {
  try {
    const slip = payrollSvc.getSlipById(req.params.id);
    if (!slip) throw new Error('Slip tidak ditemukan');
    
    const phone = payrollSvc.getEmployeePhone(slip.employee_type, slip.employee_id);
    if (!phone) throw new Error('Nomor HP karyawan tidak diset');

    const { getSettingsWithCache } = require('../config/settingsManager');
    const settings = getSettingsWithCache();
    if (!settings.whatsapp_enabled) throw new Error('WhatsApp bot tidak aktif di pengaturan');

    const waSvc = require('../services/whatsappService');
    const monthNames = ['','Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
    
    const msg = `🧾 *SLIP GAJI KARYAWAN*\n\n` +
      `👤 *Nama:* ${slip.employee_name}\n` +
      `📅 *Periode:* ${monthNames[slip.period_month]} ${slip.period_year}\n` +
      `🏢 *Status:* ${slip.status.toUpperCase()}\n\n` +
      `*PENDAPATAN:*\n` +
      `- Gaji Pokok: Rp ${slip.base_salary.toLocaleString('id-ID')}\n` +
      (slip.transport_allowance ? `- Tunj. Transport: Rp ${slip.transport_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.meal_allowance ? `- Tunj. Makan: Rp ${slip.meal_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.phone_allowance ? `- Tunj. Pulsa: Rp ${slip.phone_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.other_allowance ? `- Tunj. Lain: Rp ${slip.other_allowance.toLocaleString('id-ID')}\n` : '') +
      (slip.ticket_bonus ? `- Bonus Tiket: +Rp ${slip.ticket_bonus.toLocaleString('id-ID')}\n` : '') +
      (slip.collection_commission ? `- Komisi Tagihan: +Rp ${slip.collection_commission.toLocaleString('id-ID')}\n` : '') +
      (slip.overtime_bonus ? `- Lembur: +Rp ${slip.overtime_bonus.toLocaleString('id-ID')}\n` : '') +
      `*Total Pendapatan: Rp ${slip.gross_salary.toLocaleString('id-ID')}*\n\n` +
      `*POTONGAN:*\n` +
      (slip.absence_deduction ? `- Potongan Absen: -Rp ${slip.absence_deduction.toLocaleString('id-ID')}\n` : '') +
      (slip.late_deduction ? `- Potongan Terlambat: -Rp ${slip.late_deduction.toLocaleString('id-ID')}\n` : '') +
      (slip.other_deduction ? `- Potongan Lain: -Rp ${slip.other_deduction.toLocaleString('id-ID')}\n` : '') +
      `*Total Potongan: Rp ${slip.total_deductions.toLocaleString('id-ID')}*\n\n` +
      `💰 *GAJI BERSIH: Rp ${slip.net_salary.toLocaleString('id-ID')}*\n\n` +
      `Terima kasih atas kerja keras Anda! 🙏`;

    const ok = await waSvc.sendWhatsAppMessage(phone, msg);
    if (!ok) throw new Error('Gagal mengirim WhatsApp. Periksa gateway WhatsApp.');
    res.json({ success: true, message: 'Terkirim' });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

router.use('/acs', acsPortal);

// Mount Finance Portal
router.use('/finance', require('./financePortal'));
// ─── ONU PROVISION ─────────────────────────────────────────────────────────
const onuProvisionSvc = require('../services/onuProvisionService');

function getEffectiveOltConfig() {
  let oltConfig = {
    vendor: getSetting('olt_vendor', ''),
    host: getSetting('olt_host', ''),
    port: getSetting('olt_port', 22),
    username: getSetting('olt_username', ''),
    password: getSetting('olt_password', '')
  };
  
  if (!oltConfig.host) {
    try {
      const activeOlt = db.prepare('SELECT * FROM olts WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
      if (activeOlt) {
        const brandUpper = (activeOlt.brand || 'zte').toUpperCase();
        let vendor = 'ZTE';
        if (brandUpper.includes('HUAWEI')) vendor = 'Huawei';
        else if (brandUpper.includes('FIBERHOME')) vendor = 'Fiberhome';
        else if (brandUpper.includes('VSOL')) vendor = 'VSOL';
        else if (brandUpper.includes('CDATA')) vendor = 'CData';
        else if (brandUpper.includes('HSGQ')) vendor = 'HSGQ';
        else if (brandUpper.includes('HIOSO')) vendor = 'Hioso';

        oltConfig = {
          vendor,
          host: activeOlt.host || '',
          // Halaman ini konek via SSH: port bawaan 22. telnet_port OLT
          // (biasanya 23) BUKAN port SSH, jangan dipakai di sini.
          port: 22,
          username: activeOlt.web_user || 'admin',
          password: activeOlt.web_password || ''
        };
      }
    } catch (e) {
      logger.error('Error fetching fallback OLT from database:', e);
    }
  }
  return oltConfig;
}

router.get('/onu-provision', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), (req, res) => {
  const effective = getEffectiveOltConfig();
  // Password OLT tampil PENUH khusus admin (halaman ini
  // restrictToAdmin, Imam 2026-12-23); form dikosongkan tetap
  // berarti password tersimpan tidak diubah.
  const oltConfig = { ...effective, hasPassword: !!effective.password };
  
  res.render('admin/onu_provision', {
    title: 'ONU Provision',
    company: company(),
    activePage: 'onu_provision',
    msg: flashMsg(req),
    oltConfig,
    lang: req.session?.lang || 'id'
  });
});

router.post('/onu-provision/configure-olt', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { vendor, host, port, username, action } = req.body;
    const submittedPassword = String(req.body.password || '').trim();
    const password = (!submittedPassword || submittedPassword === '••••••')
      ? getEffectiveOltConfig().password
      : submittedPassword;
    if (!password) throw new Error('Password OLT wajib diisi (belum ada password tersimpan)');
    
    if (action === 'test') {
      // Test connection
      const oltConfig = { vendor, host, port: parseInt(port), username, password };
      
      try {
        const conn = await onuProvisionSvc.connectSSH(oltConfig);
        conn.end();
        req.session._msg = { type: 'success', text: `Koneksi ke OLT ${vendor} berhasil!` };
      } catch (error) {
        req.session._msg = { type: 'error', text: `Gagal koneksi: ${error.message}` };
      }
    } else if (action === 'save') {
      // Save configuration
      const currentSettings = getSettings();
      const success = saveSettings({
        ...currentSettings,
        olt_vendor: vendor,
        olt_host: host,
        olt_port: parseInt(port),
        olt_username: username,
        olt_password: password
      });
      
      if (success) {
        try {
          const existingOlt = db.prepare('SELECT id FROM olts WHERE host = ? LIMIT 1').get(host);
          if (existingOlt) {
            db.prepare('UPDATE olts SET brand = ?, web_user = ?, web_password = ?, is_active = 1 WHERE id = ?')
              .run(vendor.toLowerCase(), username, password, existingOlt.id);
          } else {
            db.prepare('INSERT INTO olts (name, host, brand, snmp_community, snmp_port, is_active, web_user, web_password) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
              .run(`OLT ${vendor}`, host, vendor.toLowerCase(), 'public', 161, username, password);
          }
        } catch (e) {
          logger.error('Error syncing OLT table:', e);
        }
        oltSvc.invalidateOltStats();
        req.session._msg = { type: 'success', text: 'Konfigurasi OLT berhasil disimpan.' };
      } else {
        req.session._msg = { type: 'error', text: 'Gagal menyimpan konfigurasi OLT.' };
      }
    }
  } catch (error) {
    req.session._msg = { type: 'error', text: 'Error: ' + error.message };
  }
  
  res.redirect('/admin/onu-provision');
});

router.post('/onu-provision/scan-unconfigured', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.json(), async (req, res) => {
  try {
    const oltConfig = getEffectiveOltConfig();
    
    if (!oltConfig.host) {
      return res.json({ success: false, error: 'OLT belum dikonfigurasi' });
    }
    
    let onus = [];
    
    if (oltConfig.vendor === 'ZTE') {
      const { pon } = req.body;
      if (!pon) {
        return res.json({ success: false, error: 'PON interface harus diisi' });
      }
      onus = await onuProvisionSvc.zteGetUnconfiguredONUs(oltConfig, pon);
    } else if (oltConfig.vendor === 'Huawei') {
      const { frame, slot, pon } = req.body;
      onus = await onuProvisionSvc.huaweiGetUnconfiguredONUs(oltConfig, frame, slot, pon);
    } else if (oltConfig.vendor === 'HSGQ' || oltConfig.vendor === 'Hioso') {
      const { pon } = req.body;
      if (!pon) {
        return res.json({ success: false, error: 'PON interface harus diisi' });
      }
      onus = await onuProvisionSvc.hsgqGetUnconfiguredONUs(oltConfig, pon);
    } else {
      return res.json({ success: false, error: 'Vendor OLT tidak didukung untuk scanning otomatis' });
    }
    
    res.json({ success: true, onus });
  } catch (error) {
    logger.error('Scan unconfigured ONUs error:', error);
    res.json({ success: false, error: error.message });
  }
});

router.post('/onu-provision/scan-configured', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.json(), async (req, res) => {
  try {
    let host = getSetting('olt_host', '');
    let olt = null;
    
    if (host) {
      olt = db.prepare('SELECT * FROM olts WHERE host = ? LIMIT 1').get(host);
    }
    
    if (!olt) {
      olt = db.prepare('SELECT * FROM olts WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
    }
    
    if (!olt) {
      return res.json({ 
        success: false, 
        error: 'OLT belum didaftarkan di sistem. Silakan simpan konfigurasi OLT atau daftarkan di halaman "Manajemen OLT".' 
      });
    }
    
    const oltSvc = require('../services/oltService');
    const stats = await oltSvc.getOltStats(olt.id, true);
    
    res.json({ success: true, onus: stats.onus || [], oltId: olt.id });
  } catch (error) {
    logger.error('Scan configured ONUs error:', error);
    res.json({ success: false, error: error.message });
  }
});

router.post('/onu-provision/provision', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const oltConfig = getEffectiveOltConfig();
    
    if (!oltConfig.host) {
      throw new Error('OLT belum dikonfigurasi');
    }
    
    const { vendor, createMikrotikPPPoE, mikrotikPppoeUsername, mikrotikPppoePassword, mikrotikProfile } = req.body;
    let result;
    let messages = [];
    
    // Check if need to create MikroTik PPPoE
    if (createMikrotikPPPoE === 'on' && mikrotikPppoeUsername && mikrotikPppoePassword) {
      // Validate PPPoE username not already in use
      const routerId = req.body.router_id ? Number(req.body.router_id) : null;
      const existingCustomer = db.prepare('SELECT id, name FROM customers WHERE router_id IS ? AND pppoe_username = ? LIMIT 1').get(routerId, mikrotikPppoeUsername);
      
      if (existingCustomer) {
        throw new Error(`PPPoE Username "${mikrotikPppoeUsername}" sudah digunakan oleh pelanggan: ${existingCustomer.name}`);
      }
      
      // Use full provision with MikroTik integration
      const mikrotikConfig = {
        host: getSetting('mikrotik_host', ''),
        user: getSetting('mikrotik_user', ''),
        password: getSetting('mikrotik_password', ''),
        port: getSetting('mikrotik_port', 8728)
      };
      
      if (mikrotikConfig.host) {
        // Prepare params for full provision
        const provisionParams = {
          ...req.body,
          pppoeUsername: mikrotikPppoeUsername,
          pppoePassword: mikrotikPppoePassword,
          bandwidth: mikrotikProfile || req.body.bandwidth
        };
        
        result = await onuProvisionSvc.fullProvision(oltConfig, mikrotikConfig, provisionParams);
        
        if (result.results.onu) {
          messages.push(`✅ ONU ${req.body.name} berhasil di-provision`);
        }
        if (result.results.pppoe) {
          messages.push(`✅ PPPoE ${mikrotikPppoeUsername} berhasil dibuat di MikroTik`);
        }
        if (result.results.errors && result.results.errors.length > 0) {
          messages.push(`⚠️ ${result.results.errors.join(', ')}`);
        }
      } else {
        throw new Error('MikroTik belum dikonfigurasi di settings');
      }
    } else {
      // Standard provision (ONU only)
      if (vendor === 'ZTE') {
        result = await onuProvisionSvc.zteProvisionONU(oltConfig, req.body);
      } else if (vendor === 'Huawei') {
        result = await onuProvisionSvc.huaweiProvisionONU(oltConfig, req.body);
      } else if (vendor === 'Fiberhome') {
        result = await onuProvisionSvc.fiberhomeProvisionONU(oltConfig, req.body);
      } else if (vendor === 'VSOL') {
        result = await onuProvisionSvc.vsolProvisionONU(oltConfig, req.body);
      } else if (vendor === 'CData') {
        result = await onuProvisionSvc.cdataProvisionONU(oltConfig, req.body);
      } else if (vendor === 'HSGQ') {
        result = await onuProvisionSvc.hsgqProvisionONU(oltConfig, req.body);
      } else if (vendor === 'Hioso') {
        result = await onuProvisionSvc.hiosoProvisionONU(oltConfig, req.body);
      } else {
        throw new Error('Vendor tidak didukung');
      }
      
      messages.push(`✅ ONU ${req.body.name} berhasil di-provision`);
    }
    
    if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
      auditSvc.logAuditTrail({
        action: 'CREATE',
        entity_type: 'onu_provision',
        entity_id: req.body.sn,
        actor_type: 'admin',
        actor_id: String(req.session?.adminUser || ''),
        actor_name: req.session?.adminUser || 'Admin',
        details: {
          vendor,
          params: req.body,
          mikrotikIntegration: createMikrotikPPPoE === 'on'
        },
        ip_address: req.ip,
        user_agent: req.get('user-agent')
      });
    }
    
    oltSvc.invalidateOltStats();
    req.session._msg = { type: 'success', text: messages.join(' | ') };
  } catch (error) {
    logger.error('Provision ONU error:', error);
    req.session._msg = { type: 'error', text: 'Gagal provision ONU: ' + error.message };
  }
  
  res.redirect('/admin/onu-provision');
});

router.post('/onu-provision/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('onu_provision'), express.json(), async (req, res) => {
  try {
    const oltConfig = getEffectiveOltConfig();
    
    const { vendor, params } = req.body;
    const result = await onuProvisionSvc.deleteONU(oltConfig, vendor, params);
    
    if (auditSvc && typeof auditSvc.logAuditTrail === 'function') {
      auditSvc.logAuditTrail({
        action: 'DELETE',
        entity_type: 'onu_provision',
        entity_id: params.sn || 'unknown',
        actor_type: 'admin',
        actor_id: String(req.session?.adminUser || ''),
        actor_name: req.session?.adminUser || 'Admin',
        details: { vendor, params },
        ip_address: req.ip,
        user_agent: req.get('user-agent')
      });
    }
    
    oltSvc.invalidateOltStats();
    res.json({ success: true, message: result.message });
  } catch (error) {
    logger.error('Delete ONU error:', error);
    res.json({ success: false, error: error.message });
  }
});

// --- RADIUS SERVER MANAGEMENT ---
const radiusSvc = require('../services/radiusServerService');

router.get('/radius-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const radiusStatus = { ...radiusSvc.getStatus() }; // halaman admin saja: secret tampil penuh, kosong saat simpan = tetap
    const onlineSessions = radiusSvc.getOnlineSessions();
    const acctLogs = radiusSvc.getAccountingLogs(100);
    const nasList = db.prepare(`SELECT id, nasname, shortname, secret, description, is_active, created_at, updated_at FROM radius_nas ORDER BY id DESC`).all() || [];

    const todayStats = db.prepare(`
      SELECT 
        COUNT(1) as total_events,
        COALESCE(SUM(input_octets + output_octets), 0) as total_bytes
      FROM radius_accounting
      WHERE DATE(created_at) = DATE('now', 'localtime')
    `).get() || { total_events: 0, total_bytes: 0 };

    const todayTrafficMB = (todayStats.total_bytes / (1024 * 1024)).toFixed(1);
    const todayEvents = todayStats.total_events;

    const msg = req.session._msg || null;
    req.session._msg = null;

    let detectedServerIp = ''; // kosong = belum terdeteksi, admin isi sendiri (jangan karang IP)
    try {
      const ifaces = os.networkInterfaces();
      for (const ifaceName in ifaces) {
        for (const alias of ifaces[ifaceName]) {
          if (alias.family === 'IPv4' && !alias.internal && alias.address !== '127.0.0.1') {
            detectedServerIp = alias.address;
            break;
          }
        }
        if (detectedServerIp) break;
      }
    } catch (e) {}

    res.render('admin/radius-settings', {
      title: 'Pengaturan RADIUS',
      company: company(),
      activePage: 'radius_settings',
      session: req.session,
      radiusStatus,
      onlineSessions,
      acctLogs,
      nasList,
      todayTrafficMB,
      todayEvents,
      serverIp: detectedServerIp,
      msg
    });
  } catch (error) {
    logger.error('Error rendering RADIUS settings page:', error);
    res.status(500).send('Internal Server Error: ' + error.message);
  }
});

router.post('/radius-settings', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const {
      radius_enabled,
      radius_secret,
      radius_auth_port,
      radius_acct_port,
      radius_isolir_action,
      radius_isolir_pool,
      radius_isolir_rate_limit,
      radius_isolir_ip_pool_enabled,
      radius_isolir_ip_pool_start,
      radius_isolir_ip_pool_end,
      radius_limit_simultaneous,
      radius_default_rate_limit,
      radius_ip_pool_enabled,
      radius_ip_pool_start,
      radius_ip_pool_end,
      radius_framed_pool
    } = req.body;

    saveSettings({
      radius_enabled: radius_enabled === '1' ? '1' : '0',
      ...(String(radius_secret || '').trim() ? { radius_secret: String(radius_secret).trim() } : {}), // kosong = secret tersimpan tetap
      radius_auth_port: String(radius_auth_port || '1812').trim(),
      radius_acct_port: String(radius_acct_port || '1813').trim(),
      radius_isolir_action: String(radius_isolir_action || 'pool').trim(),
      radius_isolir_pool: String(radius_isolir_pool || 'isolir').trim(),
      radius_isolir_rate_limit: String(radius_isolir_rate_limit || '512k/512k').trim(),
      radius_isolir_ip_pool_enabled: radius_isolir_ip_pool_enabled === '1' ? '1' : '0',
      radius_isolir_ip_pool_start: String(radius_isolir_ip_pool_start || '10.10.99.2').trim(),
      radius_isolir_ip_pool_end: String(radius_isolir_ip_pool_end || '10.10.99.254').trim(),
      radius_limit_simultaneous: radius_limit_simultaneous === '1' ? '1' : '0',
      radius_default_rate_limit: String(radius_default_rate_limit || '5M/10M').trim(),
      radius_ip_pool_enabled: radius_ip_pool_enabled === '1' ? '1' : '0',
      radius_ip_pool_start: String(radius_ip_pool_start || '10.10.10.2').trim(),
      radius_ip_pool_end: String(radius_ip_pool_end || '10.10.10.254').trim(),
      radius_framed_pool: String(radius_framed_pool || 'pool-pppoe').trim()
    });

    // Kontrol background service UDP RADIUS
    radiusSvc.stop();
    if (radius_enabled === '1') {
      radiusSvc.start();
    }

    req.session._msg = { type: 'success', text: 'Pengaturan RADIUS Server berhasil diperbarui.' };
  } catch (error) {
    logger.error('Error saving RADIUS settings:', error);
    req.session._msg = { type: 'danger', text: 'Gagal menyimpan pengaturan: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/disconnect', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { username, session_id, nas_ip } = req.body;
    if (!username) throw new Error('Username tidak boleh kosong');

    await radiusSvc.disconnectSession(username, session_id, nas_ip);
    req.session._msg = { type: 'success', text: `Sesi aktif RADIUS untuk user "${username}" berhasil diputus.` };
  } catch (e) {
    logger.error('Error disconnecting RADIUS session:', e);
    req.session._msg = { type: 'danger', text: 'Gagal memutus sesi RADIUS: ' + e.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/clear-stale', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const result = db.prepare(`
      UPDATE radius_accounting
      SET status_type = 2, terminate_cause = 10, updated_at = NOW_LOCAL()
      WHERE status_type IN (1, 3) AND updated_at < datetime('now', 'localtime', '-2 hours')
    `).run();
    req.session._msg = { type: 'success', text: `Berhasil membersihkan ${result.changes} sesi kadaluarsa / ghost.` };
  } catch (e) {
    logger.error('Error clearing stale RADIUS sessions:', e);
    req.session._msg = { type: 'danger', text: 'Gagal membersihkan sesi: ' + e.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/restart', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    radiusSvc.stop();
    await new Promise(r => setTimeout(r, 500));
    radiusSvc.start();
    req.session._msg = { type: 'success', text: 'Layanan RADIUS Server (UDP Port 1812/1813) berhasil direstart.' };
  } catch (e) {
    logger.error('Error restarting RADIUS service:', e);
    req.session._msg = { type: 'danger', text: 'Gagal merestart layanan RADIUS: ' + e.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/add', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { nasname, shortname, secret, description } = req.body;
    if (!nasname || !secret) {
      throw new Error('IP NAS & Shared Secret wajib diisi.');
    }

    db.prepare(`
      INSERT INTO radius_nas (nasname, shortname, secret, description, is_active)
      VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(nasname) DO UPDATE SET
        shortname = excluded.shortname,
        secret = excluded.secret,
        description = excluded.description,
        is_active = 1
    `).run(
      String(nasname).trim(),
      String(shortname || '').trim(),
      String(secret).trim(),
      String(description || '').trim()
    );

    req.session._msg = { type: 'success', text: `NAS ${nasname} berhasil ditambahkan.` };
  } catch (error) {
    logger.error('Error adding NAS:', error);
    req.session._msg = { type: 'danger', text: 'Gagal menambah NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/edit', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { id, nasname, shortname, secret, description, is_active } = req.body;
    if (!id || !nasname) {
      throw new Error('ID & IP NAS wajib diisi.');
    }
    // Secret tidak ditanam di halaman edit: kosong = secret tersimpan tetap.
    const existingNas = db.prepare('SELECT secret FROM radius_nas WHERE id = ?').get(id);
    const effectiveSecret = String(secret || '').trim() || (existingNas && existingNas.secret) || '';
    if (!effectiveSecret) throw new Error('Shared Secret wajib diisi (belum ada secret tersimpan).');

    db.prepare(`
      UPDATE radius_nas
      SET nasname = ?, shortname = ?, secret = ?, description = ?, is_active = ?, updated_at = (NOW_LOCAL())
      WHERE id = ?
    `).run(
      String(nasname).trim(),
      String(shortname || '').trim(),
      effectiveSecret,
      String(description || '').trim(),
      is_active === '1' || is_active === 1 ? 1 : 0,
      id
    );

    req.session._msg = { type: 'success', text: `Data NAS ${nasname} berhasil diperbarui.` };
  } catch (error) {
    logger.error('Error updating NAS:', error);
    req.session._msg = { type: 'danger', text: 'Gagal memperbarui NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/toggle', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { id } = req.body;
    const nas = db.prepare(`SELECT id, nasname, is_active FROM radius_nas WHERE id = ?`).get(id);
    if (nas) {
      const newStatus = nas.is_active ? 0 : 1;
      db.prepare(`UPDATE radius_nas SET is_active = ?, updated_at = (NOW_LOCAL()) WHERE id = ?`).run(newStatus, id);
      req.session._msg = { type: 'success', text: `Status NAS ${nas.nasname} diubah menjadi ${newStatus ? 'Aktif' : 'Non-Aktif'}.` };
    }
  } catch (error) {
    logger.error('Error toggling NAS status:', error);
    req.session._msg = { type: 'danger', text: 'Gagal mengubah status NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

router.post('/radius/nas/delete', requireAdminSession, restrictToAdmin, requireSidebarMenuAccess('radius_server'), async (req, res) => {
  try {
    const { id } = req.body;
    db.prepare(`DELETE FROM radius_nas WHERE id = ?`).run(id);
    req.session._msg = { type: 'success', text: 'NAS Client berhasil dihapus.' };
  } catch (error) {
    logger.error('Error deleting NAS:', error);
    req.session._msg = { type: 'danger', text: 'Gagal menghapus NAS: ' + error.message };
  }
  res.redirect('/admin/radius-settings');
});

module.exports = router;
