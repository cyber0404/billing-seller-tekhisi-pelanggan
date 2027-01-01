const express = require('express');
const path = require('path');
const fs = require('fs');
const dns = require('dns');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const multer = require('multer');
const QRCode = require('qrcode');
const _jimpMod = require('jimp');
const Jimp = _jimpMod.Jimp || _jimpMod;
const qrisUtil = require('./utils/qrisUtil');
const { logger } = require('./config/logger');
const moneyPolicy = require('./utils/moneyRolePolicy');
const db = require('./config/database');
const customerSvc = require('./services/customerService');
const billingSvc = require('./services/billingService');
const whatsappService = require('./services/whatsappService');
const mikrotikService = require('./services/mikrotikService');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const { scheduleAutoBackup } = require('./services/backupService');
const uniqueCodeService = require('./services/uniqueCodeService');
const sidebarMenuSvc = require('./services/sidebarMenuService');
const { DONATION_QRIS, resolveDonationQrisConfig } = require('./config/donationQris');
const { formatInstallId, isValidInstallId } = require('./config/premiumActivation');

// Prefer IPv4 to avoid AggregateError (IPv6 timeouts) on some servers
if (dns.setDefaultResultOrder) {
  dns.setDefaultResultOrder('ipv4first');
}

// Handle unhandled promise rejections to prevent silent crashes
process.on('unhandledRejection', (reason, promise) => {
  const errorMsg = reason instanceof Error ? reason.stack : JSON.stringify(reason);
  logger.error(`Unhandled Rejection: ${moneyPolicy.redactSensitiveText(errorMsg)}`);
});

// Handle uncaught exceptions to prevent server crashes from external service failures
// (e.g. ros-client throws uncaught errors when MikroTik router is unreachable)
process.on('uncaughtException', (err) => {
  const errorMsg = err instanceof Error ? err.stack : String(err);
  logger.error(`uncaughtException: ${moneyPolicy.redactSensitiveText(errorMsg)}`);
  // Don't exit process — keep server running despite transient connection errors
});

// Settings Management
const session = require('express-session');
const { getSetting, getSettingsWithCache, ensureDefaultSettings, getNowLocal, formatDateLocal, formatTimeLocal, parseDateInTimezone, getWibNow } = require('./config/settingsManager');
const { SUPPORTED_LANGS, FALLBACK_LANG, normalizeLang, t } = require('./config/i18n');
const { formatVoucherValidity } = require('./utils/mikhmonParser');
const { resolveVoucherCodeOptions, generateVoucherCode } = require('./utils/voucherBatchCodes');
const { tryEnsureVoucherProfileFoundationByName } = require('./utils/voucherProfileFoundation');
const { publicVoucherPackageState } = require('./utils/voucherPackageSync');
const { revokeStaleSessionRoles, sessionCredentialOk } =
  require('./utils/roleSession');
const { safeRedirectTarget } = require('./utils/safeRedirect');

// Pastikan semua default settings ada (untuk migrasi/update dari GitHub)
if (typeof ensureDefaultSettings === 'function') {
  ensureDefaultSettings();
}

// Pastikan pesanan kadaluarsa lama dibersihkan saat server mulai
try { uniqueCodeService.cleanupExpiredPendingOrders(); } catch (_) {}

// Security Auto-Cleanup: Hapus file tidak sah / payload berbahaya di folder uploads, qris, atau /tmp
try {
  // Bersihkan file mencurigakan di public/uploads
  const uploadsDir = path.join(__dirname, 'public/uploads');
  if (fs.existsSync(uploadsDir)) {
    const files = fs.readdirSync(uploadsDir);
    for (const f of files) {
      const ext = path.extname(f).toLowerCase();
      const dangerousExts = ['.txt', '.py', '.sh', '.db', '.sqlite', '.sql', '.json', '.bak', '.rsc', '.err', '.log'];
      if (dangerousExts.includes(ext) || f === 'replies.txt' || f.includes('tz_watch')) {
        try {
          fs.unlinkSync(path.join(uploadsDir, f));
          logger.warn(`[Security Cleanup] Berhasil menghapus file mencurigakan: public/uploads/${f}`);
        } catch (_) {}
      }
    }
  }

  // Bersihkan skrip jahat / tipzy yang disuntikkan di folder scripts/
  const scriptsDir = path.join(__dirname, 'scripts');
  if (fs.existsSync(scriptsDir)) {
    const sFiles = fs.readdirSync(scriptsDir);
    for (const sf of sFiles) {
      if (sf.toLowerCase().includes('tipzy') || sf.toLowerCase().startsWith('rp-') || sf.toLowerCase().startsWith('rp_') || sf.startsWith('attack') || sf.endsWith('.py')) {
        try {
          fs.unlinkSync(path.join(scriptsDir, sf));
          logger.warn(`[Security Cleanup] Berhasil menghapus skrip penyerang: scripts/${sf}`);
        } catch (_) {}
      }
    }
  }

  // Bersihkan QRIS upload palsu di public/uploads/qris
  const qrisUploadsDir = path.join(__dirname, 'public/uploads/qris');
  if (fs.existsSync(qrisUploadsDir)) {
    const qrisFiles = fs.readdirSync(qrisUploadsDir);
    for (const qf of qrisFiles) {
      const qPath = path.join(qrisUploadsDir, qf);
      try {
        const buf = fs.readFileSync(qPath);
        const str = buf.toString('latin1');
        if (str.includes('Boku Labs') || str.includes('ID1026517082354') || str.includes('G563443239') || str.includes('COM.GO-JEK.WWW')) {
          fs.unlinkSync(qPath);
          logger.warn(`[Security Cleanup] Berhasil menghapus QRIS palsu penyerang: public/uploads/qris/${qf}`);
        }
      } catch (_) {}
    }
  }

  // Catatan GobesNet: pembersihan /tmp sengaja dihapus agar startup tidak menghapus berkas proses lain.
} catch (cleanErr) {
  logger.error('[Security Cleanup Error]', cleanErr.message);
}

// Sapuan sampah backup/instalasi (chunk APK lama, APK rakitan lama,
// backup pre-upgrade, folder rollback/branding, tmp yatim > 1 jam,
// cap log) sesudah startup, ditunda agar tidak menahan health check
// updater. Chunk/APK hanya dipangkas bila status update terakhir
// bukan restarting (helper masih health-check/rollback mungkin
// membutuhkan versi lama). Database/data/sesi/backup pasangan
// terbaru tidak disentuh sapuan ini.
setTimeout(() => {
  try {
    const diskCleanup = require('./services/diskCleanupService');
    const gobesnetUpdate = require('./services/gobesnetUpdateService');
    const last = gobesnetUpdate.getLastResult(__dirname);
    let manifestPaths = null;
    try {
      const manifest = JSON.parse(fs.readFileSync(
        path.join(__dirname, 'gobesnet-update.json'), 'utf8'));
      if (Array.isArray(manifest.files)) {
        manifestPaths = manifest.files.map((f) => f && f.path).filter(Boolean);
      }
    } catch (_) {}
    const swept = diskCleanup.sweepDisk(__dirname, {
      manifestPaths,
      pruneApkArtifacts: !last || last.status !== 'restarting',
      updateLockRunning: gobesnetUpdate.lockState(__dirname).running
    });
    if (swept.deleted.length || swept.truncated.length) {
      logger.info('[DiskCleanup] Startup memangkas ' + swept.deleted.length +
        ' entri sampah instalasi, cap ' + swept.truncated.length + ' log');
    }
    if (swept.errors.length) {
      logger.warn('[DiskCleanup] Sebagian sapuan gagal: ' + swept.errors.join('; '));
    }
  } catch (e) {
    try { logger.warn('[DiskCleanup] Sapuan startup gagal: ' + e.message); } catch (_) {}
  }
}, 3000).unref();

// Inisialisasi aplikasi Express
const app = express();

const isProduction = process.env.NODE_ENV === 'production';
const cookieSecure = getSetting('cookie_secure', isProduction);
const trustProxySetting = getSetting('trust_proxy', true);
// Trust proxy (audit16): HANYA peer loopback (Cloudflare Tunnel /
// cloudflared di STB yang sama menyambung dari 127.0.0.1/::1) dan
// IP proxy PERSIS yang dikonfigurasi admin lewat setting
// "trusted_proxies" (array / string koma) atau env TRUSTED_PROXIES.
// Seluruh LAN/private/link-local TIDAK lagi dipercaya: pelanggan
// LAN yang menyambung langsung tidak bisa memalsukan
// X-Forwarded-For/-Proto untuk mengecoh rate limit / req.ip /
// protokol. TV NOC LAN langsung tidak butuh trust proxy — req.ip
// tetap IP LAN aslinya. trust_proxy=false mematikan semua;
// trust_proxy berupa daftar IP = daftar persis itu + loopback.
// CIDR/range sengaja tidak diterima (persis saja).
function normalizeProxyIp(ip) {
  let s = String(ip || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  s = s.split('%')[0];
  if (s.startsWith('::ffff:')) s = s.slice(7);
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((n) => n <= 255) ? parts.join('.') : '';
  }
  if (!s.includes(':') || !/^[0-9a-f:]+$/.test(s)) return '';
  const halves = s.split('::');
  if (halves.length > 2) return '';
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return '';
  if (head.length + tail.length > 8) return '';
  const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return '';
  const nums = groups.map((g) => parseInt(g, 16));
  // ::ffff:a.b.c.d bentuk heksadesimal -> IPv4 persisnya.
  if (nums.slice(0, 5).every((n) => n === 0) && nums[5] === 0xffff) {
    return [nums[6] >> 8, nums[6] & 255, nums[7] >> 8, nums[7] & 255].join('.');
  }
  return nums.map((n) => n.toString(16)).join(':');
}
function parseTrustedProxyList(value) {
  const items = Array.isArray(value) ? value
    : (typeof value === 'string' ? value.split(/[\s,;]+/) : []);
  const out = new Set();
  for (const item of items) {
    const norm = normalizeProxyIp(item);
    if (norm) out.add(norm); // CIDR/hostname/range dibuang, bukan ditebak
  }
  return out;
}
const trustProxyEnabled = !(trustProxySetting === false ||
  trustProxySetting === 0 || trustProxySetting === '0' ||
  (typeof trustProxySetting === 'string' &&
    ['false', 'no', 'off'].includes(trustProxySetting.trim().toLowerCase())));
const trustedProxyExactIps = new Set([
  ...parseTrustedProxyList(getSetting('trusted_proxies', [])),
  ...parseTrustedProxyList(process.env.TRUSTED_PROXIES || ''),
  ...(Array.isArray(trustProxySetting) ||
      (typeof trustProxySetting === 'string' &&
        !['true', 'false', 'yes', 'no', 'on', 'off', '1', '0', '']
          .includes(trustProxySetting.trim().toLowerCase()))
    ? parseTrustedProxyList(trustProxySetting) : []),
]);
function isTrustedProxyPeer(ip) {
  if (!trustProxyEnabled) return false;
  const norm = normalizeProxyIp(ip);
  if (!norm) return false;
  if (norm === '0:0:0:0:0:0:0:1' || norm.startsWith('127.')) return true;
  return trustedProxyExactIps.has(norm);
}
function peerIp(req) {
  const raw = (req && req.socket && req.socket.remoteAddress) ||
    (req && req.connection && req.connection.remoteAddress) || '';
  return normalizeProxyIp(raw) || '';
}
app.set('trust proxy', trustProxyEnabled ? isTrustedProxyPeer : false);
// IP/protokol efektif: header forwarded hanya bila peer langsung
// loopback / proxy persis terkonfigurasi. Di luar itu pakai socket.
function effectiveClientIp(req) {
  // Peer persis dari socket. Bila peer tepercaya, IP klien diambil
  // dari req.ip: Express/proxy-addr berjalan mundur menyusuri
  // rantai X-Forwarded-For dan berhenti di hop pertama yang tidak
  // tepercaya. Elemen pertama XFF TIDAK pernah diambil manual —
  // itu yang paling mudah dipalsukan klien sebelum proxy resmi
  // menambahkan IP aslinya di belakangnya.
  const peer = peerIp(req);
  if (isTrustedProxyPeer(peer)) {
    return normalizeProxyIp(req.ip) || peer;
  }
  return peer;
}
function effectiveProtocol(req) {
  const peer = peerIp(req);
  if (isTrustedProxyPeer(peer)) {
    // req.protocol sudah memakai rantai proxy tepercaya yang sama;
    // header forwarded-proto mentah tidak dibaca manual.
    const proto = String(req.protocol || '').trim().toLowerCase();
    if (proto === 'https' || proto === 'http') return proto;
  }
  return req.socket?.encrypted ? 'https' : 'http';
}
function timingSafeSecretEqual(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!a.length || !b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Header keamanan dasar (tanpa CSP ketat agar inline script lama tetap jalan)
app.disable('x-powered-by');
// Captive portal isolir: probe Android/iPhone/Windows yang di-dstnat MikroTik
// (HTTP 80 dari LIST_ISOLIR) harus menerima redirect, bukan 204/Success, agar HP
// menampilkan notif "masuk ke jaringan" dan klik membuka /isolated. Host asing
// (situs HTTP apa pun yang di-dstnat) juga diarahkan ke portal; host portal,
// localhost, dan IP privat/LAN tidak diganggu. Pembayaran/QR tidak diubah.
const CAPTIVE_PROBE_PATHS = new Set(['/generate_204','/gen_204','/hotspot-detect.html','/library/test/success.html','/ncsi.txt','/connecttest.txt','/redirect','/canonical.html','/success.txt','/kindle-wifi/wifistub.html']);
app.use((req, res, next) => {
  if (!['GET','HEAD'].includes(req.method)) return next();
  const probe = CAPTIVE_PROBE_PATHS.has(String(req.path || '').toLowerCase());
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  let portalHost = '';
  try { portalHost = new URL(String(getSetting('app_url', '') || '')).hostname.toLowerCase(); } catch (_) {}
  const privateHost = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  const knownHost = !host || privateHost || host === portalHost || host.endsWith('.gobes.my.id');
  if (probe || !knownHost) {
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, '/isolated');
  }
  return next();
});
app.use((req,res,next)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','SAMEORIGIN');res.setHeader('Referrer-Policy','same-origin');if(req.secure||effectiveProtocol(req)==='https')res.setHeader('Strict-Transport-Security','max-age=31536000');next();});
// Middleware dasar
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf?.toString('utf8') || '';
  }
}));
app.use(express.urlencoded({
  extended: true,
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf?.toString('utf8') || '';
  }
}));
app.use(express.text({
  type: (req) => {
    if (req.method === 'GET' || req.method === 'HEAD') return false;
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) return false;
    if (contentType.includes('application/x-www-form-urlencoded')) return false;
    if (contentType.includes('application/json')) return false;
    return true;
  },
  limit: '1mb',
  verify: (req, res, buf) => {
    req.rawBody = buf?.toString('utf8') || '';
  }
}));
app.use(session({
  secret: getSetting('session_secret', 'rahasia-portal-pelanggan-default-ganti-ini'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    // 'auto': Secure hanya bila koneksi efektif HTTPS (termasuk lewat
    // proxy tepercaya di atas); LAN HTTP tidak diputus, forwarded-proto
    // dari peer publik tidak dipercaya. cookie_secure=true memaksa.
    secure: cookieSecure === true || cookieSecure === 'true' || cookieSecure === 1 || cookieSecure === '1' ? true : 'auto',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000,
    path: '/'
  },
  name: 'customer.sid'
}));

// Sesi web dicabut per peran bila kredensial berubah (staf:
// password/username/nonaktif; pelanggan audit25: customerId +
// sidik nomor/PPPoE/tag berubah/dipakai ulang), atau sesi lama
// sebelum update belum punya sidik (login ulang sekali).
// Dijalankan
// sebelum CSRF/route agar permukaan mana pun (NOC, ACS, voice,
// portal) tidak memakai sesi basi; peran lain tetap login.
app.use((req, res, next) => {
  try { revokeStaleSessionRoles(req.session); } catch (_) {}
  next();
});

// Save tanpa reload: hanya mengubah cara hasil form disampaikan
// (JSON untuk AJAX, redirect lama tanpa JS) + menyisipkan klien
// global. Logika handler tidak disentuh.
app.use(require('./middleware/noReloadForms').noReloadForms);

// Middleware Proteksi CSRF berbasis Referer/Origin (Aman untuk production tanpa merubah EJS)
app.use((req, res, next) => {
  const method = req.method;
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const host = req.headers.host;

    // Sesi cookie-auth adalah otoritas ambien yang dilindungi CSRF.
    const sess0 = req.session || {};
    const cookieAuth0 = Boolean(sess0.isAdmin || sess0.isCashier || sess0.isAgent ||
      sess0.isCollector || sess0.isTechnician || sess0.phone || sess0.adminUser ||
      sess0.techId || sess0.agentId || sess0.collectorId || sess0.cashierId ||
      sess0.username || sess0.user || sess0.customer);
    // Kecualikan webhook eksternal, ACS server TR-069, atau payment gateway callback
    const isWebhook = req.path.startsWith('/api/webhook') || req.path.startsWith('/webhook') || req.path === '/customer/payment/callback';
    const isAcs = req.path === '/acs' || req.path.startsWith('/acs/');
    if (isWebhook || isAcs) {
      return next();
    }
    // Voice AI / API token: pengecualian HANYA untuk permintaan
    // token-only terbukti, yaitu TANPA sesi cookie-auth (token
    // diverifikasi route; tidak ada otoritas ambien yang bisa
    // ditumpangi). Header token dummy di samping cookie admin/
    // kasir/pelanggan TIDAK membypass Origin — route Voice AI
    // mendahulukan sesi, jadi itu persis pola CSRF.
    const isVoiceAi = req.path.includes('/voice-assistant');
    const hasApiToken = Boolean(req.headers.authorization ||
      req.headers['x-api-token'] || req.headers['x-access-token']);
    if (!cookieAuth0 && isVoiceAi && hasApiToken) {
      return next();
    }
    if (!cookieAuth0 && hasApiToken &&
        (req.path.startsWith('/api/') || req.path.includes('/api/'))) {
      return next();
    }
    if (!origin && !referer) {
      // POST tanpa Origin DAN Referer: browser form sah selalu
      // mengirim salah satunya. Bila sesi cookie-auth aktif, ini
      // pola CSRF/curl menumpang cookie -> ditolak. Tanpa sesi
      // auth (form publik donasi/voucher/token publik) tetap jalan;
      // token publik di body tetap diverifikasi route-nya.
      const sess = req.session || {};
      const cookieAuth = Boolean(sess.isAdmin || sess.isCashier || sess.isAgent ||
        sess.isCollector || sess.isTechnician || sess.phone || sess.adminUser ||
        sess.techId || sess.agentId || sess.collectorId || sess.cashierId ||
        sess.username || sess.user || sess.customer);
      // Token publik dummy di body tidak membypass: bila cookie-auth
      // aktif, Origin/Referer tetap wajib (token sah diverifikasi
      // route, tetapi sesi tidak boleh ditumpangi lintas situs).
      if (cookieAuth) {
        logger.warn('[CSRF] Blocked POST without Origin/Referer for cookie-auth session: ' + req.path);
        return res.status(403).json({ error: 'Forbidden - Missing Origin/Referer (CSRF Protection)' });
      }
      return next();
    }

    try {
      if (origin) {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          logger.warn(`[CSRF] Blocked request from unauthorized origin: ${origin} (host: ${host})`);
          return res.status(403).json({ error: 'Forbidden - Invalid Origin (CSRF Protection)' });
        }
      } else if (referer) {
        const refererHost = new URL(referer).host;
        if (refererHost !== host) {
          logger.warn(`[CSRF] Blocked request from unauthorized referer: ${referer} (host: ${host})`);
          return res.status(403).json({ error: 'Forbidden - Invalid Referer (CSRF Protection)' });
        }
      }
    } catch (e) {
      logger.error(`[CSRF] Parsing referer/origin failed: ${e.message}`);
      return res.status(403).json({ error: 'Forbidden - Invalid Referer/Origin Format' });
    }
  }
  next();
});

// i18n middleware (aman: hanya teks UI, tidak mengubah logic fitur)
app.use((req, res, next) => {
  if (req.query && typeof req.query.lang === 'string') {
    const requested = normalizeLang(req.query.lang);
    req.session.lang = requested;
  }
  const saved = req.session?.lang || getSetting('default_lang', FALLBACK_LANG);
  const lang = normalizeLang(saved);
  const tz = getSetting('timezone', 'Asia/Jakarta');
  res.locals.lang = lang;
  res.locals.availableLangs = Array.from(SUPPORTED_LANGS);
  res.locals.t = (key, fallback = '') => t(lang, key, fallback);
  res.locals.tz = tz;
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.formatTimeLocal = formatTimeLocal;
  res.locals.parseDateInTimezone = parseDateInTimezone;
  res.locals.getNowLocal = getNowLocal;
  next();
});

// Redirect bahasa hanya ke path internal/host sama: helper
// bersama utils/safeRedirect (audit17 + putaran 26 menolak
// pathname //host, backslash, dan /%2f|%5c terkode).
function safeLangRedirectTarget(referer, host) {
  return safeRedirectTarget(referer, host, '/');
}
app.get('/lang/:lang', (req, res) => {
  const targetLang = normalizeLang(req.params.lang);
  req.session.lang = targetLang;
  return res.redirect(safeLangRedirectTarget(req.get('referer'), req.get('host')));
});

// Konstanta
const VERSION = '2.0.0';

const insertWebhookPaymentNotif = db.prepare(`
  INSERT INTO webhook_payment_notifs (service, content, parsed_amount, parsed_ok, ip, user_agent)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const updateWebhookPaymentNotifMatchInvoice = db.prepare(`
  UPDATE webhook_payment_notifs
  SET matched_invoice_id = ?
  WHERE id = ?
`);

const updateWebhookPaymentNotifMatchVoucher = db.prepare(`
  UPDATE webhook_payment_notifs
  SET matched_voucher_order_id = ?
  WHERE id = ?
`);

try { db.exec("ALTER TABLE invoices ADD COLUMN qris_snapshot_ids TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE invoices ADD COLUMN qris_snapshot_total INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE public_voucher_orders ADD COLUMN payment_expires_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE public_donation_orders ADD COLUMN payment_expires_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE agent_topup_requests ADD COLUMN payment_expires_at DATETIME"); } catch (e) {}
const selectInvoiceByUniqueAmount = db.prepare(`
  SELECT i.id, i.customer_id, i.status, i.amount, i.qris_amount_unique, i.qris_unique_code, i.notes,
         i.qris_assigned_at, i.qris_snapshot_ids, i.qris_snapshot_total,
         i.created_at, i.period_month, i.period_year,
         c.status as customer_status
  FROM invoices i
  JOIN customers c ON c.id = i.customer_id
  WHERE LOWER(TRIM(COALESCE(i.status,''))) = 'unpaid' AND i.qris_amount_unique = ?
  ORDER BY i.id DESC
  LIMIT 2
`);

const selectVoucherOrderByUniqueAmount = db.prepare(`
  SELECT id, status, profile_name, validity, buyer_phone, payment_expires_at
  FROM public_voucher_orders
  WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND qris_amount_unique = ?
  ORDER BY id DESC
  LIMIT 2
`);

const markVoucherPaid = db.prepare(`
  UPDATE public_voucher_orders
  SET status='paid',
      paid_at=NOW_LOCAL(),
      qris_paid_notif_id=?,
      updated_at=NOW_LOCAL()
  WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
`);

const selectVoucherOrderById = db.prepare(`SELECT * FROM public_voucher_orders WHERE id = ?`);
const markVoucherFulfilled = db.prepare(`
  UPDATE public_voucher_orders
  SET status='fulfilled',
      fulfilled_at=NOW_LOCAL(),
      voucher_code=?,
      voucher_password=?,
      voucher_comment=?,
      updated_at=NOW_LOCAL()
  WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling'
`);
const markVoucherWaSentOk = db.prepare(`
  UPDATE public_voucher_orders
  SET wa_sent=1, wa_sent_at=NOW_LOCAL(), wa_error='', updated_at=NOW_LOCAL()
  WHERE id=?
`);
const markVoucherWaSentErr = db.prepare(`
  UPDATE public_voucher_orders
  SET wa_sent=0, wa_error=?, updated_at=NOW_LOCAL()
  WHERE id=?
`);

const selectDonationOrderByUniqueAmount = db.prepare(`
  SELECT id, status, donor_name, donor_phone, amount, qris_amount_unique, qris_unique_code, notes, activation_code, payment_expires_at
  FROM public_donation_orders
  WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND qris_amount_unique = ?
  ORDER BY id DESC
  LIMIT 2
`);

const markDonationPaid = db.prepare(`
  UPDATE public_donation_orders
  SET status='paid',
      paid_at=NOW_LOCAL(),
      qris_paid_notif_id=?,
      updated_at=NOW_LOCAL()
  WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
`);

const selectDonationOrderById = db.prepare(`SELECT * FROM public_donation_orders WHERE id = ?`);
const markDonationWaSentOk = db.prepare(`
  UPDATE public_donation_orders
  SET wa_sent=1, wa_sent_at=NOW_LOCAL(), wa_error='', updated_at=NOW_LOCAL()
  WHERE id=?
`);
const markDonationWaSentErr = db.prepare(`
  UPDATE public_donation_orders
  SET wa_sent=0, wa_error=?, updated_at=NOW_LOCAL()
  WHERE id=?
`);
const updateWebhookPaymentNotifMatchDonation = db.prepare(`
  UPDATE webhook_payment_notifs
  SET matched_donation_order_id=?
  WHERE id=?
`);

// Safe migration & preparation for customer_topup_requests
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_topup_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      amount INTEGER NOT NULL DEFAULT 0,
      payment_gateway TEXT DEFAULT '',
      payment_order_id TEXT DEFAULT '',
      payment_link TEXT DEFAULT '',
      payment_reference TEXT DEFAULT '',
      payment_payload TEXT,
      payment_expires_at DATETIME,
      qris_unique_code INTEGER,
      qris_amount_unique INTEGER,
      qris_assigned_at DATETIME,
      qris_paid_notif_id INTEGER,
      status TEXT DEFAULT 'pending',
      paid_at DATETIME,
      created_at DATETIME DEFAULT (NOW_LOCAL()),
      updated_at DATETIME DEFAULT (NOW_LOCAL())
    );
  `);
} catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_unique_code INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_amount_unique INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_assigned_at DATETIME"); } catch (e) {}
try { db.exec("ALTER TABLE customer_topup_requests ADD COLUMN qris_paid_notif_id INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE webhook_payment_notifs ADD COLUMN matched_topup_request_id INTEGER"); } catch (e) {}
// Dedupe event payment-notif: event_id dari pengirim unik persisten.
try { db.exec("ALTER TABLE webhook_payment_notifs ADD COLUMN event_id TEXT"); } catch (e) {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_payment_notifs_event_id ON webhook_payment_notifs(event_id) WHERE event_id IS NOT NULL AND event_id <> ''"); } catch (e) {}

let selectTopupOrderByUniqueAmount = null;
let markTopupPaid = null;
let updateWebhookPaymentNotifMatchTopup = null;

try {
  selectTopupOrderByUniqueAmount = db.prepare(`
    SELECT id, customer_id, amount, qris_amount_unique, qris_unique_code, status, payment_expires_at
    FROM customer_topup_requests
    WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND qris_amount_unique = ?
    ORDER BY id DESC
    LIMIT 2
  `);
} catch (err) {
  logger.error('Failed to prepare selectTopupOrderByUniqueAmount: ' + (err && err.message ? err.message : String(err)));
}

try {
  markTopupPaid = db.prepare(`
    UPDATE customer_topup_requests
    SET status='paid',
        paid_at=NOW_LOCAL(),
        qris_paid_notif_id=?,
        updated_at=NOW_LOCAL()
    WHERE id=? AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
  `);
} catch (err) {
  logger.error('Failed to prepare markTopupPaid: ' + (err && err.message ? err.message : String(err)));
}

try {
  updateWebhookPaymentNotifMatchTopup = db.prepare(`
    UPDATE webhook_payment_notifs
    SET matched_topup_request_id=?
    WHERE id=?
  `);
} catch (err) {
  logger.error('Failed to prepare updateWebhookPaymentNotifMatchTopup: ' + (err && err.message ? err.message : String(err)));
}

const markInvoicePaidAppendNote = db.prepare(`
  UPDATE invoices
  SET status='paid',
      paid_at=NOW_LOCAL(),
      paid_by_name=?,
      notes=CASE
        WHEN notes IS NULL OR TRIM(notes) = '' THEN ?
        ELSE notes || '\n' || ?
      END,
      qris_paid_notif_id=?
  WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid'
`);

const countUnpaidInvoicesForCustomer = db.prepare(`SELECT COUNT(1) as c FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND (period_year < CAST(strftime('%Y','now','localtime') AS INTEGER) OR (period_year = CAST(strftime('%Y','now','localtime') AS INTEGER) AND period_month <= CAST(strftime('%m','now','localtime') AS INTEGER)))`);

const insertDigiflazzWebhookLog = db.prepare(`
  INSERT INTO digiflazz_webhook_logs (ref_id, status, signature, signature_ok, matched_agent_tx_id, ip, payload)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const selectAgentPulsaTxByRefId = db.prepare(`
  SELECT id, agent_id, amount_buy, amount_sell, digi_refunded, digi_status
  FROM agent_transactions
  WHERE type = 'pulsa' AND digi_ref_id = ?
  ORDER BY id DESC
  LIMIT 1
`);

const updateAgentPulsaTxFromWebhook = db.prepare(`
  UPDATE agent_transactions
  SET digi_status = ?,
      digi_trx_id = ?,
      digi_sn = ?,
      digi_message = ?,
      digi_price = ?
  WHERE id = ?
`);

const markAgentPulsaRefunded = db.prepare(`UPDATE agent_transactions SET digi_refunded = 1 WHERE id = ?`);

const getAgentByIdForWebhook = db.prepare(`SELECT id, balance FROM agents WHERE id = ?`);
const updateAgentBalanceForWebhook = db.prepare(`UPDATE agents SET balance = ? WHERE id = ?`);
const insertAgentTxRefund = db.prepare(`
  INSERT INTO agent_transactions (
    agent_id, type, amount_buy, amount_sell, fee, balance_before, balance_after, note
  ) VALUES (?, 'topup', ?, ?, 0, ?, ?, ?)
`);

const selectPublicPpobOrderByRefId = db.prepare(`
  SELECT id, customer_id, buyer_phone, sku, product_name, target, price, status, wa_sent, digi_ref_id
  FROM public_ppob_orders
  WHERE digi_ref_id = ?
  ORDER BY id DESC
  LIMIT 1
`);

const updatePublicPpobOrderSuccessFromWebhook = db.prepare(`
  UPDATE public_ppob_orders
  SET status = 'fulfilled',
      fulfilled_at = (NOW_LOCAL()),
      digi_trx_id = ?,
      digi_sn = ?,
      digi_message = ?,
      wa_sent = CASE WHEN ? = 1 THEN 1 ELSE wa_sent END,
      updated_at = (NOW_LOCAL())
  WHERE id = ?
`);

const updatePublicPpobOrderFailedFromWebhook = db.prepare(`
  UPDATE public_ppob_orders
  SET status = 'failed',
      digi_trx_id = ?,
      digi_message = ?,
      updated_at = (NOW_LOCAL())
  WHERE id = ?
`);

function normalizeDigiflazzStatus(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'sukses' || s === 'success') return 'success';
  if (s === 'gagal' || s === 'failed') return 'failed';
  if (s === 'pending' || s === 'process' || s === 'processing') return 'pending';
  return 'pending';
}

function getIp(req) {
  return effectiveClientIp(req);
}

const AD_AND_PROMO_PATTERNS = [
  // 1. Promo, Diskon & Cashback
  /\bpromo\b/i,
  /\bpromosi\b/i,
  /\bdiskon\b/i,
  /\bdiscount\b/i,
  /\bcashback\b/i,
  /\bcash\s*back\b/i,
  /\b(?:klaim|dapat(?:kan)?|tukar|gunakan|ambil|serbu)\s+voucher\b/i,
  /\bvoucher\s+(?:diskon|promo|cashback|belanja|makan|ongkir|gratis|cash\s*back|hemat)\b/i,
  /\bkupon\b/i,
  /\bspesial\s+buat\s+kamu\b/i,
  /\bkhusus\s+buat\s+kamu\b/i,
  /\bpenawaran\s+(?:spesial|khusus|terbatas|menarik)\b/i,
  /\bserbu\b/i,
  /\bburuan\s+klaim\b/i,
  /\bklaim\s+sekarang\b/i,
  /\bdapatkan\s+gratis\b/i,
  /\bbonus\b/i,
  /\bgratis\s+saldo\b/i,
  /\bsaldo\s+gratis\b/i,
  /\bflash\s*sale\b/i,
  /\bgratis\s*ongkir\b/i,
  /\bhemat\s+hingga\b/i,
  /\bpotongan\s+harga\b/i,

  // 2. Pinjaman, PayLater, Kredit & Investasi
  /\bbutuh\s+dana\b/i,
  /\bpinjaman\b/i,
  /\bpinjam\b/i,
  /\blimit\s+(?:hingga|s\/d|sd)\b/i,
  /\bbunga\s+mulai\b/i,
  /\bcicilan\b/i,
  /\bpaylater\b/i,
  /\bpay\s+later\b/i,
  /\bdana\s+instan\b/i,
  /\bdana\s+tunai\b/i,
  /\bkredit\b/i,
  /\basuransi\b/i,
  /\binvestasi\b/i,
  /\breksadana\b/i,
  /\bnabung\s+emas\b/i,
  /\bbeli\s+emas\b/i,
  /\bsaham\b/i,
  /\bbebas\s+biaya\s+admin\b/i,

  // 3. Game, Entertainment & Undian
  /\bdiamond\b/i,
  /\bvip\s*pass\b/i,
  /\bdanapoly\b/i,
  /\btop\s*up\s+game\b/i,
  /\btopup\s+game\b/i,
  /\blucky\s*wheel\b/i,
  /\broda\s+keberuntungan\b/i,
  /\bundian\b/i,
  /\bmenangkan\b/i,
  /\bgalaxy\s*z\s*fold\b/i,
  /\btebak\s*&\s*menang\b/i,

  // 4. Layanan Non-Pembayaran
  /\bgocar\b/i,
  /\bgoride\b/i,
  /\bgofood\b/i,
  /\bshopeefood\b/i,
  /\bshopee\s+live\b/i,
  /\bpesan\s+makan\b/i,
  /\bpulang\s+praktis\b/i,

  // 5. Pembayaran Gagal & Saldo Kurang
  /\bpembayaran\s+gagal\b/i,
  /\bgagal\s+bayar\b/i,
  /\btidak\s+dapat\s+diproses\b/i,
  /\btransaksi\s+gagal\b/i,
  /\bgak\s+bisa\s+bayar\b/i,
  /\btidak\s+bisa\s+bayar\b/i,
  /\bsaldonya\s+kurang\b/i,
  /\bsaldo\s+(?:kamu\s+)?tidak\s+(?:cukup|mencukupi)\b/i,
  /\bkurang\s+saldo\b/i,
  /\bisi\s+saldo\s+dulu\b/i,

  // 6. Referral & Akun
  /\bajak\s+teman\b/i,
  /\bundang\s+teman\b/i,
  /\bkode\s+referral\b/i,
  /\bupgrade\s+ke\b/i,
  /\bverifikasi\s+akun\b/i
];

function isAdOrPromoNotification(content) {
  const text = String(content || '').toLowerCase();
  if (!text) return false;
  return AD_AND_PROMO_PATTERNS.some((pattern) => pattern.test(text));
}

// Petunjuk chat/BC/kutipan tagihan: isinya tidak pernah
// mengkredit otomatis, walau meniru notifikasi pembayaran.
const CHAT_OR_INVOICE_HINTS = [
  'bereaksi', 'reacted', 'membalas', 'tagihan manual', 'kode bayar qris',
  'rincian tagihan', 'portal pelanggan', 'silakan scan', 'mohon scan',
  'link login', 'pengingat tagihan', 'halo pelanggan', 'yth. pelanggan',
  'paket internet anda', 'sebelum tanggal jatuh tempo'
];
function hasChatOrInvoiceHint(content) {
  const lower = String(content || '').toLowerCase();
  return CHAT_OR_INVOICE_HINTS.some((h) => lower.includes(h));
}
// Satu sumber kebenaran dengan parser inti moneyAudit32:
// wrapper tidak lagi punya daftar frasa masuk sendiri yang
// tertinggal (mis. "Saldo DANA bertambah Rp..." dulu ditolak
// wrapper padahal parser inti membacanya). Promo hanya
// embel-embel sesudah petunjuk masuk kuat tetap diproses;
// promo/chat ambigu menjadi review/log di handler, bukan
// hilang dan bukan kredit palsu.
function classifyPaymentNotification(content, { chatService = false } = {}) {
  return require('./services/moneyAudit32Service')
    .classifyEwalletNotification(content, {
      promo: isAdOrPromoNotification(content),
      chat: chatService || hasChatOrInvoiceHint(content)
    });
}
function parseRupiahAmountFromNotification(content) {
  const cls = classifyPaymentNotification(content);
  return cls.action === 'process' ? cls.amount : null;
}
// Log tambahan untuk notifikasi yang tersaring promo/chat
// atau duplicate pembayaran kedua: satu baris per
// layanan+isi per hari WIB agar retry APK (422 dicoba lagi
// berkali-kali) tidak menumpuk log, tetapi kejadian hari
// berikutnya tetap tercatat. Tanpa event_id karena indeks
// unik event_id sudah dipakai baris pembayaran pertama.
function insertAuxWebhookPaymentLog({ service, content, amount, parsedOk, ip, ua }) {
  try {
    const existing = db.prepare(`SELECT id FROM webhook_payment_notifs
      WHERE service = ? AND content = ?
        AND substr(created_at, 1, 10) = substr(NOW_LOCAL(), 1, 10)
      LIMIT 1`).get(String(service || ''), String(content || ''));
    if (existing) return { logged: false, duplicateLog: true, id: existing.id };
    const r = insertWebhookPaymentNotif.run(String(service || ''),
      String(content || ''), amount != null ? amount : null,
      parsedOk ? 1 : 0, String(ip || ''), String(ua || ''));
    return { logged: true, duplicateLog: false, id: Number(r?.lastInsertRowid || 0) || null };
  } catch (e) {
    logger.error(`[WEBHOOK][payment-notif] DB aux log insert failed: ${e && e.message ? e.message : String(e)}`);
    return { logged: false, duplicateLog: false, id: null };
  }
}
function jakartaDayKey(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
}



function normalizeQrisPayload(raw) {
  let s = String(raw || '').replace(/[\r\n\t]+/g, '').trim();
  const idx = s.indexOf('000201');
  if (idx > 0) s = s.slice(idx);
  const lastCrc = s.lastIndexOf('6304');
  if (lastCrc >= 0 && s.length >= lastCrc + 8) {
    s = s.slice(0, lastCrc + 8);
  }
  return s;
}

function crc16CcittFalse(input) {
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
}

function parseEmvTlvString(input) {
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
}

function buildEmvTlvString(items) {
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
}

function convertStaticQrisToDynamic(staticPayload, amount) {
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
}

async function buildQrisJpgFromSettings(settings, amount) {
  if (!require('./services/paymentService').isGatewayConfigured(settings, 'qris_static')) {
    throw new Error('QRIS statis sedang tidak aktif');
  }
  const payloadRaw = String(settings?.qris_static_payload || '');
  const payload = normalizeQrisPayload(payloadRaw);
  if (!payload) throw new Error('QRIS payload belum diatur');
  const dynamic = convertStaticQrisToDynamic(payload, amount);
  const png = await QRCode.toBuffer(dynamic, { errorCorrectionLevel: 'M', margin: 1, width: 420, type: 'png' });
  return await Jimp.read(png).then(img => img.quality(90).background(0xffffffff).getBufferAsync(Jimp.MIME_JPEG));
}

async function trySendWaToBuyer(settings, phone, message, orderId) {
  if (!settings || !require('./utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) return;
  const p = String(phone || '').trim();
  if (!p) return;
  try {
    const { sendWA, whatsappStatus } = await import('./services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') throw new Error('Bot WhatsApp belum terhubung');
    const sentRes = await sendWA(p, message, { category: 'payment', recipientRole: 'customer', customerName: '', customerContext: 'voucher', dedupeKey: 'payment:voucher:' + orderId });
    if (!moneyPolicy.normalizeWaSendResult(sentRes).sent) {
      throw new Error('WA voucher tidak terkirim');
    }
    markVoucherWaSentOk.run(orderId);
  } catch (e) {
    markVoucherWaSentErr.run(String(e?.message || e || ''), orderId);
  }
}

async function trySendWaPaymentSuccess(settings, invoiceId, methodLabel, extraInvoiceIds = []) {
  if (!settings || !require('./utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) return;
  try {
    const inv = billingSvc.getInvoiceById(invoiceId);
    if (!inv) return;
    const phone = String(inv.customer_phone || '').trim();
    if (!phone) return;
    const { sendWA, whatsappStatus } = await import('./services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') throw new Error('Bot WhatsApp belum terhubung');

    const appUrl = (settings.public_base_url || '').replace(/\/$/, '');
    const portalUrl = appUrl ? `${appUrl}/customer` : '';
    const template = db.getAppSetting('whatsapp_payment_success_message', '');
    const metode = String(methodLabel || '').trim() || 'Online Gateway';

    const msg = whatsappService.formatPaymentSuccessMessage({
      customerName: inv.customer_name || 'Pelanggan',
      invoiceId: inv.id,
      customerUsername: inv.customer_id || '-',
      packageName: inv.package_name || '-',
      periodMonth: inv.period_month,
      periodYear: inv.period_year,
      amount: inv.amount,
      paymentMethod: metode,
      paidAt: inv.paid_at || new Date(),
      companyName: settings.company_header || 'GOBESNET',
      companyPhone: settings.company_phone || '',
      portalUrl,
      customTemplate: template
    });

    let finalMsg = msg;
    const extraIds = (Array.isArray(extraInvoiceIds)?extraInvoiceIds:[]).filter(id=>Number(id)>0&&Number(id)!==Number(invoiceId));
    if (extraIds.length) {
      // Anomali 26 Des #7: sebut HANYA yang terbukti lunas;
      // yang gagal dilunasi (Money Review) disebut jujur belum
      // lunas, bukan ikut dinyatakan semua lunas. Total nominal
      // gabungan = jumlah tagihan yang benar-benar lunas.
      const rows = extraIds.map(id=>billingSvc.getInvoiceById(id)).filter(Boolean);
      const isPaidRow = (r) => ['paid','lunas'].includes(String(r.status || '').trim().toLowerCase());
      const paidRows = rows.filter(isPaidRow);
      const unpaidRows = rows.filter((r) => !isPaidRow(r));
      const labelRow = (r) => 'INV-' + r.id + ' periode ' +
        whatsappService.formatIndonesianPeriod(r.period_month, r.period_year) +
        ' Rp ' + Number(r.amount || 0).toLocaleString('id-ID');
      if (paidRows.length) {
        const totalGabungan = Number(inv.amount || 0) +
          paidRows.reduce((sum, r) => sum + Number(r.amount || 0), 0);
        finalMsg += '\n\nPembayaran ini juga melunasi: ' +
          paidRows.map(labelRow).join(', ') +
          '. Total tagihan yang lunas dari pembayaran gabungan ini Rp ' +
          totalGabungan.toLocaleString('id-ID') + '.';
      }
      if (unpaidRows.length) {
        finalMsg += '\n\nCatatan: ' + unpaidRows.map(labelRow).join(', ') +
          ' BELUM tercatat lunas dan sedang diperiksa admin. ' +
          'Mohon jangan bayar ulang sebelum ada kabar dari admin.';
      }
    }
    const sentRes = await sendWA(phone, finalMsg, { category: 'payment', recipientRole: 'customer', customerName: inv.customer_name || '', customerContext: 'payment_success', dedupeKey: 'payment:invoice:' + invoiceId });
    if (!moneyPolicy.normalizeWaSendResult(sentRes).sent) {
      throw new Error('WA sukses pembayaran tidak terkirim');
    }
  } catch (e) {
    logger.error(`[WEBHOOK][payment-notif] WA success notif failed: ${e?.message || e}`);
  }
}

async function fulfillVoucherOrder(settings, orderId) {
  const ord = selectVoucherOrderById.get(orderId);
  if (!ord) throw new Error('Order tidak ditemukan');
  if (String(ord.status || '').trim().toLowerCase() === 'fulfilled' && ord.voucher_code) return { ok: true, already: true };
  if (String(ord.status || '').trim().toLowerCase() !== 'paid') return { ok: false, reason: 'not_paid' };
  // Klaim atomik sebelum membuat kode MikroTik.
  const claim = db.prepare(`UPDATE public_voucher_orders
    SET status='fulfilling', updated_at=NOW_LOCAL()
    WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='paid'`).run(orderId);
  if (claim.changes !== 1) return { ok: false, reason: 'already_claimed' };

  // SATU aturan panjang/charset/prefix dengan batch web+API dan
  // fulfillment publik customerPortal (resolveVoucherCodeOptions):
  // total tepat codeLength, tanpa lantai 4 inti/charset sendiri.
  let pkg = null;
  try {
    // Paket Nonaktif di router order ini tidak dibuatkan voucher
    // walau pembayaran sudah cocok: order dikembalikan 'paid'
    // untuk tindak lanjut/refund manual admin (audit19).
    const pkgState = publicVoucherPackageState(
      db, ord.router_id ?? null, ord.profile_name);
    if (pkgState.inactive) {
      throw new Error('Paket voucher ' + ord.profile_name +
        ' sedang tidak aktif; voucher tidak dibuat.');
    }
    pkg = pkgState.row;
  } catch (e) {
    try { db.prepare(`UPDATE public_voucher_orders SET status='paid', updated_at=NOW_LOCAL()
      WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling'`).run(orderId); } catch (_) {}
    throw e;
  }
  const codeOpts = resolveVoucherCodeOptions({}, pkg, { strongCore: true });
  const prefix = codeOpts.prefix;
  const codeLength = codeOpts.codeLength;
  const charset = codeOpts.charset;
  // Fondasi remc upaya-terbaik: pesanan sudah dibayar, gagal
  // perbaikan tidak menggagalkan voucher pembeli.
  await tryEnsureVoucherProfileFoundationByName({
    profileName: ord.profile_name, routerId: ord.router_id ?? null,
    pkg, mikrotikService,
    audit: ({ action, entityType, entityId, details }) =>
      require('./services/auditTrailService').logAuditTrail({
        action, entity_type: entityType,
        entity_id: String(entityId ?? ''),
        actor_type: 'system', actor_id: 'public-fulfillment',
        actor_name: 'Fulfillment Publik',
        details: { ...details, via: 'public-order' } }),
    onError: (e) => logger.warn(
      '[Voucher] Auto-fix fondasi remc fulfillment gagal: ' + e.message)
  });

  let created = null;
  let attempt = 0;
  while (attempt < 10) {
    attempt++;
    const coreLen = codeLength - prefix.length;
    const code = prefix + generateVoucherCode(coreLen, charset);
    const pass = code;
    const comment = `vc-${code}-${ord.profile_name}`;
    const userData = {
      server: 'all',
      name: code,
      password: pass,
      profile: ord.profile_name,
      comment
    };
    if (ord.validity) userData['limit-uptime'] = ord.validity;

    try {
      await mikrotikService.addHotspotUser(userData, ord.router_id ?? null);
      created = { code, pass, comment };
      break;
    } catch (e) {
      const msg = String(e?.message || e || '').toLowerCase();
      const isDup = msg.includes('already') || msg.includes('exist') || msg.includes('duplicate');
      if (isDup) continue;
      try {
        const existingUser = await mikrotikService.getHotspotUserByName(code, ord.router_id ?? null);
        if (existingUser && String(existingUser.comment || '') === comment) {
          created = { code, pass, comment }; break;
        }
        if (existingUser) continue;
      } catch (_) {
        try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
          kind: 'voucher_orphan_check_failed', entityType: 'voucher_order', entityId: orderId,
          reason: 'Fulfillment e-wallet timeout dan user MikroTik belum terbaca; periksa orphan.',
          dedupeKey: 'orphan-ewallet-voucher:' + orderId + ':' + code }); } catch (_) {}
      }
      try { db.prepare(`UPDATE public_voucher_orders SET status='paid', updated_at=NOW_LOCAL()
        WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling'`).run(orderId); } catch (_) {}
      throw e;
    }
  }
  if (!created) {
    try { db.prepare(`UPDATE public_voucher_orders SET status='paid', updated_at=NOW_LOCAL()
      WHERE id=? AND LOWER(TRIM(COALESCE(status,'')))='fulfilling'`).run(orderId); } catch (_) {}
    throw new Error('Gagal membuat voucher (kode duplikat terlalu sering)');
  }

  const fulfilledUpd = markVoucherFulfilled.run(created.code, created.pass, created.comment, orderId);
  if (fulfilledUpd.changes !== 1) {
    try {
      const orphan = await mikrotikService.getHotspotUserByName(created.code, ord.router_id ?? null);
      if (orphan && String(orphan.comment || '') === created.comment)
        await mikrotikService.deleteHotspotUser(orphan.id || orphan['.id'], ord.router_id ?? null);
    } catch (_) {
      try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'voucher_orphan_cleanup_failed', entityType: 'voucher_order', entityId: orderId,
        reason: 'Order voucher berubah sesudah user dibuat; cleanup orphan belum terbukti.',
        dedupeKey: 'orphan-cleanup-ewallet:' + orderId }); } catch (_) {}
    }
    throw new Error('Order voucher berubah saat fulfillment e-wallet.');
  }

  // Jalur voucher pembeli e-wallet memakai render yang sama
  // seperti 5 jalur lain: fakta kritis (kode/pass/paket/harga/
  // masa aktif) ditambah kembali bila template editan menghapusnya.
  const msg = require('./services/moneyAudit33Service').renderVoucherBuyerMessage({
    renderFn: whatsappService.renderCustomerTemplateMessage,
    paket: ord.profile_name || '-',
    masaAktif: formatVoucherValidity(ord.validity),
    kode: created.code, password: created.pass,
    harga: `Rp ${Number(ord.price || 0).toLocaleString('id-ID')}`,
    rincian: '✅ Pembayaran diterima via *QRIS Statis*' });

  await trySendWaToBuyer(settings, ord.buyer_phone, msg, orderId);
  return { ok: true, created };
}

async function fulfillDonationOrder(settings, donationOrderId) {
  const ord = selectDonationOrderById.get(donationOrderId);
  if (!ord) return { ok: false, error: 'Order donasi tidak ditemukan' };

  const donorName = String(ord.donor_name || 'Hamba Allah').trim();
  const donorPhone = String(ord.donor_phone || '').trim();
  const amount = Number(ord.qris_amount_unique || ord.amount || 0);
  const baseUrl = String(settings.app_url || '').replace(/\/+$/, '');
  const sidebarSettingsLink = `${baseUrl}/admin/sidebar-settings`;

  const msg =
`🙏 *TERIMA KASIH ATAS DONASI ANDA!*

Halo *${donorName}*,
Alhamdulillah, donasi aktivasi premium lifetime Anda sebesar *Rp ${amount.toLocaleString('id-ID')}* telah tercatat.

Aktivasi berlaku lifetime untuk 1 device dan diverifikasi MANUAL. Kirim bukti transfer + ID instalasi dari menu Pengaturan Sidebar ke WhatsApp 082316968658; kode aktivasi sekali pakai khusus device Anda diberikan sesudah verifikasi manual. Kunci tidak terbuka otomatis.

Dukungan Anda sangat berarti bagi pengembangan aplikasi GobesNet Billing & RADIUS. Semoga rezeki Anda dilipatgandakan dan berkah selalu. Aamiin! 🤲

🏢 *${settings.company_header || 'GOBESNET'}*`;

  try {
    const whatsappSvc = require('./services/whatsappService');
    const sentRes = await whatsappSvc.sendWhatsAppMessage(donorPhone, msg, { category: 'payment', recipientRole: 'customer', customerName: '', customerContext: 'general', dedupeKey: 'payment:donation:' + donationOrderId });
    if (!moneyPolicy.normalizeWaSendResult(sentRes).sent) {
      throw new Error('WA donasi tidak terkirim');
    }
    markDonationWaSentOk.run(donationOrderId);
    return { ok: true };
  } catch (err) {
    markDonationWaSentErr.run(err.message, donationOrderId);
    logger.warn(`[Donasi WA] Gagal kirim WA: ${err.message}`);
    return { ok: false, error: err.message };
  }
}


// Meta WhatsApp Cloud API Public Webhook Endpoints
const metaWAService = require('./services/metaWhatsappService');
app.get('/api/meta-webhook', (req, res) => metaWAService.verifyWebhook(req, res));
app.post('/api/meta-webhook', (req, res) => metaWAService.processWebhookEvent(req, res));

// Fonnte WhatsApp Gateway Public Webhook Endpoint (Secured)
// WAJIB fonnte_webhook_secret khusus (terpisah dari fonnte_token
// API) dan HANYA lewat header Authorization/x-fonnte-token.
// Secret kosong = ditolak 503 + peringatan; token API tidak
// pernah dipakai sebagai secret webhook. Secret di query/body
// ditolak (masuk log URL/riwayat).
const fonnteWAService = require('./services/fonnteWhatsappService');
let fonnteNoSecretWarnedAt = 0;
app.post(['/api/webhook/fonnte', '/api/fonnte-webhook'], express.json({ limit: '256kb' }), express.urlencoded({ extended: true, limit: '256kb' }), async (req, res) => {
  try {
    const fonnteSecret = String(getSetting('fonnte_webhook_secret', '') || '').trim();
    if (!fonnteSecret) {
      if (Date.now() - fonnteNoSecretWarnedAt > 10 * 60 * 1000) {
        fonnteNoSecretWarnedAt = Date.now();
        logger.warn('[Fonnte Webhook] Ditolak: fonnte_webhook_secret khusus belum dikonfigurasi (fonnte_token API tidak dipakai). Isi secret webhook terpisah di Pengaturan WhatsApp.');
      }
      return res.status(503).json({ status: false, error: 'Fonnte webhook secret khusus belum dikonfigurasi' });
    }
    if (req.query?.token !== undefined || req.query?.secret !== undefined ||
        req.body?.token !== undefined || req.body?.secret !== undefined) {
      logger.warn('[Fonnte Webhook Blocked] Secret di query/body ditolak, wajib header.');
      return res.status(401).json({ status: false, error: 'Fonnte webhook secret wajib lewat header' });
    }
    const authHeader = String(req.headers['authorization'] || req.headers['x-fonnte-token'] || '');
    const provided = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!provided || !timingSafeSecretEqual(provided, fonnteSecret)) {
      logger.warn('[Fonnte Webhook Blocked] Unauthorized webhook attempt.');
      return res.status(401).json({ status: false, error: 'Unauthorized Fonnte webhook' });
    }
    const data = req.body || {};
    logger.info('[Fonnte Webhook Received] event diterima dan terverifikasi');
    const result = await fonnteWAService.processFonnteWebhook(data);
    res.json({ status: true, message: 'Webhook processed', handled: result?.handled || false });
  } catch (err) {
    logger.error('[Fonnte Webhook Error]', err.message);
    res.status(500).json({ status: false, error: err.message });
  }
});

// Payment-notif: auth sedini mungkin SEBELUM multer menulis/menampung
// berkas. Secret hanya dari header atau body JSON/form (parser global
// sudah dibatasi 1mb); secret di query DITOLAK (masuk log URL/riwayat).
// Multipart wajib secret header, karena field multipart belum terbaca
// sebelum multer. Batas multer kecil: notifikasi teks, bukan unggahan.
function paymentNotifPreAuth(req, res, next) {
  const q = req.query || {};
  if (q.secret_key !== undefined || q.secretKey !== undefined || q.secret !== undefined) {
    logger.warn('[WEBHOOK][payment-notif] Ditolak: secret di query tidak diterima, pakai header/body.');
    return res.status(403).json({ ok: false, error: 'Forbidden', reason: 'secret_in_query_rejected' });
  }
  const expected = String(getSettingsWithCache().webhook_secret || '').trim() || String(process.env.MY_WEBHOOK_SECRET || '').trim();
  if (!expected) {
    logger.warn('[WEBHOOK][payment-notif] Ditolak: webhook_secret belum dikonfigurasi.');
    return res.status(503).json({ ok: false, error: 'Webhook secret belum dikonfigurasi', reason: 'secret_not_configured' });
  }
  const authHeader = String(req.get('authorization') || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.substring(7).trim() : '';
  const headerSecret = String(req.get('x-webhook-token') || req.get('x-webhook-secret') ||
    req.get('x-webhook-key') || bearer || '').trim();
  const isMultipart = String(req.headers['content-type'] || '').includes('multipart/form-data');
  if (headerSecret) {
    if (!timingSafeSecretEqual(headerSecret, expected)) {
      logger.warn('[WEBHOOK][payment-notif] Forbidden: header secret mismatch.');
      return res.status(403).json({ ok: false, error: 'Forbidden', reason: 'secret_key_mismatch' });
    }
    req._paymentNotifHeaderAuth = true;
    return next();
  }
  if (isMultipart) {
    logger.warn('[WEBHOOK][payment-notif] Ditolak: multipart wajib secret di header.');
    return res.status(403).json({ ok: false, error: 'Forbidden', reason: 'header_secret_required_for_multipart' });
  }
  return next(); // body secret diperiksa di handler (parser global 1mb)
}
const paymentNotifUpload = multer({
  limits: { fileSize: 256 * 1024, files: 1, fields: 32, fieldSize: 16 * 1024, parts: 40 }
});
app.post('/api/webhook/v1/payment-notif', paymentNotifPreAuth, paymentNotifUpload.any(), async (req, res) => {
  let body = req.body || {};
  try {
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = { content: body };
      }
    } else if ((!body || (typeof body === 'object' && Object.keys(body).length === 0)) && req.rawBody) {
      try {
        body = JSON.parse(String(req.rawBody || ''));
      } catch {
        body = { content: String(req.rawBody || '') };
      }
    }
  } catch {}

  const service =
    (typeof body === 'object' && body ? (body.service || body.app || body.packageName) : '') ||
    req.query?.service ||
    req.query?.app ||
    req.query?.packageName ||
    req.headers['x-webhook-service'] ||
    '';

  const authHeader = req.get('authorization') || '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.substring(7).trim() : '';

  // Secret TIDAK pernah dari query (ditolak paymentNotifPreAuth).
  const secret_key =
    (typeof body === 'object' && body ? (body.secret_key ?? body.secretKey ?? body.secret) : null) ??
    req.get('x-webhook-token') ??
    req.get('x-webhook-secret') ??
    req.get('x-webhook-key') ??
    bearerToken;

  const expectedTrim = String(getSettingsWithCache().webhook_secret || '').trim() ||
    String(process.env.MY_WEBHOOK_SECRET || '').trim();
  const gotTrim = String(secret_key || '').trim();

  // Hanya secret terkonfigurasi, perbandingan timing-safe. Potongan
  // secret tidak pernah ditulis ke log.
  const isSecretValid = Boolean(req._paymentNotifHeaderAuth) ||
    timingSafeSecretEqual(gotTrim, expectedTrim);

  if (!isSecretValid) {
    logger.warn(`[WEBHOOK][payment-notif] Forbidden: secret_key mismatch. service=${String(service || '-').slice(0, 80)}`);
    return res.status(403).json({ ok: false, error: 'Forbidden', reason: 'secret_key_mismatch' });
  }

  // Aplikasi chat / pesan instan (WhatsApp, Telegram, SMS chat
  // pribadi) tidak pernah mengkredit otomatis. Isinya tetap
  // diklasifikasi di bawah: yang menyerupai pembayaran masuk
  // masuk log + Money Review, bukan hilang tanpa jejak.
  const serviceLower = String(service || '').toLowerCase();
  const blockedServices = [
    'whatsapp', 'com.whatsapp', 'telegram', 'org.telegram', 'facebook',
    'orca', 'instagram', 'messaging', 'mms', 'line', 'wechat', 'viber'
  ];
  const isChatService = blockedServices.some(b => serviceLower.includes(b));

  // Isi notifikasi/header/query TIDAK ditulis ke log (data keuangan
  // dan rahasia); cukup service + hasil parse di log berikutnya.

  // Isi notifikasi saja (satu pintu moneyAudit32): metadata
  // pengiriman APK — timestamp waktu notifikasi + event_id —
  // TIDAK masuk rawText/sidik jari. Dulu timestamp ikut teks
  // sehingga pembayaran identik kedua sidik jarinya beda,
  // lolos dedupe 24 jam, dan bisa auto-kredit kandidat lain
  // bernominal sama. Sekarang identik kedua (event beda)
  // masuk Money Review; retry notifikasi sama <15 menit
  // tetap duplicate biasa lewat event_id.
  const rawBodyText = (req.rawBody && typeof req.rawBody === 'string' &&
    !req.rawBody.trim().startsWith('{') &&
    !req.rawBody.trim().startsWith('[')) ? req.rawBody : '';
  const rawText = require('./services/moneyAudit32Service')
    .extractEwalletNotificationText([body, req.query, rawBodyText]);

  logger.info(`[WEBHOOK][payment-notif] IN service=${String(service || '-').slice(0, 80)}`);

  // Klasifikasi satu sumber (moneyAudit32): promo hanya
  // embel-embel sesudah petunjuk masuk kuat + nominal jelas
  // LANJUT pencocokan; promo/chat ambigu yang tampak uang
  // masuk masuk log + Money Review; promo/chat murni tetap
  // 422 tetapi tercatat log. BC/tagihan/chat WA yang
  // diteruskan tidak pernah mengkredit palsu.
  const eventIdRaw = (typeof body === 'object' && body
    ? (body.event_id ?? body.eventId ?? body.idempotency_key ?? body.idempotencyKey) : null) ??
    req.get('x-event-id') ?? req.get('idempotency-key') ?? '';
  const eventId = String(eventIdRaw || '').trim().slice(0, 200);
  // Maintenance restore menahan juga log/review saringan;
  // pengirim retry sesudah maintenance selesai, tidak hilang.
  try { require('./services/moneyAudit34Service').assertNotMaintenance(db, 'callback e-wallet'); }
  catch (e) { return res.status(503).json({ ok: false, maintenance: true, message: e.message }); }
  const notifCls = classifyPaymentNotification(rawText,
    { chatService: isChatService });
  const filteredByPromoOrChat = isChatService ||
    hasChatOrInvoiceHint(rawText) || isAdOrPromoNotification(rawText);
  if (filteredByPromoOrChat && notifCls.action !== 'process') {
    const ipF = effectiveClientIp(req);
    const uaF = String(req.get('user-agent') || '');
    // Chat tanpa nominal sama sekali tidak dicatat (bukan
    // pembayaran, cegah log spam); promo/chat bernominal
    // selalu tercatat, dedupe isi+hari di helper.
    const hasRpAmount = /(?:rp\.?|idr)\s*[\d.,]+/i.test(rawText);
    let auxLog = { logged: false, duplicateLog: false, id: null };
    if (!isChatService || hasRpAmount || notifCls.amount != null) {
      auxLog = insertAuxWebhookPaymentLog({ service, content: rawText,
        amount: notifCls.amount, parsedOk: notifCls.action === 'review',
        ip: ipF, ua: uaF });
    }
    if (notifCls.action === 'review') {
      try {
        const coreF = require('./services/moneyAudit32Service');
        coreF.queueReviewAndAlert(db, {
          kind: 'ewallet_filtered_incoming_review',
          entityType: 'ewallet_event',
          entityId: eventId || '',
          amount: notifCls.amount,
          reason: `Notifikasi ${String(service || 'tanpa nama layanan').slice(0, 80)} tersaring ${isChatService || hasChatOrInvoiceHint(rawText) ? 'chat/BC/tagihan' : 'promo'} tetapi tampak uang masuk${notifCls.amount != null ? ' Rp ' + Number(notifCls.amount).toLocaleString('id-ID') : ''} (${notifCls.reason}); TIDAK dikredit otomatis agar chat/promo tidak mengkredit palsu. Periksa Log E-Wallet dan mutasi: bila pembayaran asli, kredit manual.`,
          payload: { service: String(service || '').slice(0, 80),
            filterReason: notifCls.reason, notifId: auxLog.id },
          // Dedupe per isi+hari: retry APK tidak spam review,
          // kejadian sama hari berikutnya tetap terangkat.
          dedupeKey: 'ewallet-filtered-review:' + coreF.fingerprint(
            [service || '', rawText, notifCls.amount, jakartaDayKey()]) });
      } catch (_) {}
      logger.warn('[WEBHOOK][payment-notif] Filtered incoming; log + Money Review');
      return res.status(422).json({ status: 'review',
        reason: 'filtered_incoming_payment_review', review: true,
        parsed: false, amount: notifCls.amount,
        logged: auxLog.logged || auxLog.duplicateLog });
    }
    logger.warn('[WEBHOOK][payment-notif] Ignored filtered promo/chat; tercatat log');
    return res.status(422).json({ status: 'ignored',
      reason: isChatService ? 'chat_service_ignored'
        : hasChatOrInvoiceHint(rawText) ? 'chat_or_invoice_quoted_ignored'
        : 'ad_or_promo_filtered',
      message: 'Notifikasi promo/chat otomatis diabaikan dan tercatat di Log E-Wallet',
      logged: auxLog.logged || auxLog.duplicateLog });
  }

  try {
    // Hanya klasifikasi process yang boleh dicocokkan/dikredit;
    // review/ignore nominalnya tidak dipakai matching.
    const amount = notifCls.action === 'process' ? notifCls.amount : null;
    const ip = effectiveClientIp(req);
    const ua = String(req.get('user-agent') || '');
    let notifId = null;
    // Audit33 S2: fingerprint isi TIDAK dikonsumsi sebelum
    // matching. Hanya hasil terkredit yang mengonsumsi (jendela
    // anti-redelivery); ambigu/no-candidate bisa dikirim ulang
    // sesudah data diperbaiki.
    try { require('./services/moneyAudit34Service').assertNotMaintenance(db, 'callback e-wallet'); }
    catch (e) { return res.status(503).json({ ok: false, maintenance: true, message: e.message }); }
    let ewalletFp = '';
    let ewalletClaimKey = '';
    let ewalletOutcome = 'failed';
    if (amount != null) {
      ewalletFp = require('./services/moneyAudit32Service')
        .fingerprint([service || '', rawText, amount]);
      // Audit34 T9: klaim atomik event/fingerprint SEBELUM matching
      // paralel; hanya terkredit yang mengonsumsi.
      // Audit35 S18: event ID sama isi/nominal beda = Money Review,
      // bukan duplicate biasa; pembayaran kedua tidak dikredit.
      const claim34 = require('./services/moneyAudit35Service').claimEwalletEvent35(db, {
        eventId, fingerprintValue: ewalletFp, amount, service,
        contentText: rawText });
      if (!claim34.claimed) {
        // Pembayaran kedua identik yang masuk review wajib
        // berbaris log (dedupe isi+hari: retry tidak spam,
        // hari berikutnya tercatat lagi). Duplicate retry
        // wajar tidak menulis log baru; baris aslinya ada.
        let dupLog = null;
        if (claim34.review && claim34.logDuplicate) {
          // Event_id baru = baris log sendiri ber-event_id itu
          // (tidak tertelan dedupe isi+hari pembayaran pertama);
          // tanpa event_id / event sama: log aux dedupe isi+hari.
          dupLog = eventId ? null : insertAuxWebhookPaymentLog({ service, content: rawText,
            amount, parsedOk: true, ip, ua });
          if (eventId) {
            try {
              const lr = db.prepare(`INSERT INTO webhook_payment_notifs
                  (service, content, parsed_amount, parsed_ok, ip, user_agent, event_id)
                  VALUES (?, ?, ?, 1, ?, ?, ?)`)
                .run(String(service || ''), rawText, amount, ip, ua, eventId);
              dupLog = { logged: true, duplicateLog: false,
                id: Number(lr?.lastInsertRowid || 0) || null };
            } catch (_) {
              dupLog = insertAuxWebhookPaymentLog({ service,
                content: rawText, amount, parsedOk: true, ip, ua });
            }
          }
        }
        return res.json({ ok: true, duplicate: !claim34.review,
          review: Boolean(claim34.review), status: claim34.status || 'processing',
          logged: dupLog ? (dupLog.logged || dupLog.duplicateLog) : undefined,
          message: claim34.message ||
            'Notifikasi e-wallet sama sedang/sudah terkredit; tidak diproses paralel/dobel.' });
      }
      ewalletClaimKey = claim34.key;
    }
    if (false && !eventId && amount != null) {
      ewalletFp = require('./services/moneyAudit32Service')
        .fingerprint([service || '', rawText, amount]);
      const fpState = require('./services/moneyAudit33Service')
        .ewalletFingerprintState(db, ewalletFp);
      if (fpState.duplicate) {
        logger.info('[WEBHOOK][payment-notif] Fingerprint e-wallet sudah terkredit dalam jendela anti-dobel; diabaikan.');
        return res.json({ ok: true, duplicate: true, message: 'Notifikasi sudah terkredit; tidak diproses ulang' });
      }
    }
    try {
      const r = eventId
        ? db.prepare(`INSERT INTO webhook_payment_notifs
            (service, content, parsed_amount, parsed_ok, ip, user_agent, event_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(String(service || ''), rawText, amount != null ? amount : null,
            amount != null ? 1 : 0, ip, ua, eventId)
        : insertWebhookPaymentNotif.run(
            String(service || ''),
            rawText,
            amount != null ? amount : null,
            amount != null ? 1 : 0,
            ip,
            ua
          );
      notifId = Number(r?.lastInsertRowid || 0) || null;
    } catch (e) {
      if (eventId && /unique|constraint/i.test(String(e && e.message || ''))) {
        // Audit34 T9: event lama belum terkredit boleh proses ulang;
        // log baru tanpa event_id agar tidak tertolak indeks unik.
        try {
          const r2 = insertWebhookPaymentNotif.run(String(service || ''), rawText,
            amount != null ? amount : null, amount != null ? 1 : 0, ip, ua);
          notifId = Number(r2?.lastInsertRowid || 0) || null;
        } catch (_) {}
      }
      logger.error(`[WEBHOOK][payment-notif] DB log insert failed: ${e && e.message ? e.message : String(e)}`);
    }

    let matchedInvoiceId = null;
    let matchedVoucherOrderId = null;
    let matchedDonationOrderId = null;
    let matchedTopupRequestId = null;
    // P1 26 Des — kredit gagal tidak boleh hilang diam-diam:
    // kandidat tepat-satu tetapi kredit gagal/throw dulu dijawab
    // 200 processed kosong dan APK menganggap selesai. Sekarang
    // semua jalur (invoice/topup pelanggan/topup seller/voucher/
    // donasi/exception matching) satu pintu: Money Review +
    // alert admin selalu, lalu respons jujur ke APK —
    // retryable (throw/maintenance, mungkin pulih) = 503 agar
    // APK retry antrean yang sama; penolakan pasti (sudah
    // lunas/berubah/refund-duluan) = 422 review terminal.
    // Klaim event diselesaikan 'failed' (bukan credited) di
    // bawah, jadi retry sesudah server pulih/restart bisa
    // diproses lagi, tidak terblokir dedupe permanen.
    let creditFailure = null;
    let ewalletSingleCandidate = false;
    const noteCreditFailure = ({ entityType, entityId, label,
      retryable, detail }) => {
      if (creditFailure) return creditFailure;
      creditFailure = { entityType, entityId, label,
        retryable: Boolean(retryable), detail: String(detail || '') };
      logger.error(`[WEBHOOK][payment-notif] Kredit gagal ${label} id=${entityId} amount=${amount} retryable=${creditFailure.retryable}: ${creditFailure.detail}`);
      try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
        kind: 'ewallet_credit_failed', entityType, entityId, amount,
        reason: `Pembayaran e-wallet Rp ${Number(amount).toLocaleString('id-ID')} cocok tepat satu ${label} #${entityId} tetapi kredit GAGAL (${creditFailure.detail || 'tanpa rincian'}); uang belum terkredit ke ${label} itu.${creditFailure.retryable ? ' Server menjawab 503 agar aplikasi gateway mengulang notifikasi yang sama; bila pengulangan berikutnya terbukti lunas/terkredit, tutup review ini.' : ' Periksa mutasi dan kredit/refund manual.'}`,
        payload: { service: String(service || '').slice(0, 80),
          notifId, retryable: creditFailure.retryable },
        // Dedupe per sidik jari+entitas: retry APK tidak spam
        // review/alert; review ter-resolve hidup lagi bila
        // kejadian sama terulang.
        dedupeKey: 'ewallet-credit-failed:' +
          (ewalletFp || notifId || amount) + ':' + entityType +
          ':' + entityId }); } catch (_) {}
      return creditFailure;
    };
    if (amount != null) {
      try {
        let invCandidates = selectInvoiceByUniqueAmount.all(amount);
        const notExpiredCand = (rows) => (rows || []).filter((r) =>
          !uniqueCodeService.isExpiredRow(r));
        const vCandidates = notExpiredCand(selectVoucherOrderByUniqueAmount.all(amount));
        const dCandidates = notExpiredCand(selectDonationOrderByUniqueAmount.all(amount));
        const tCandidates = notExpiredCand(selectTopupOrderByUniqueAmount ? selectTopupOrderByUniqueAmount.all(amount) : []);
        let aCandidates = [];
        try { aCandidates = notExpiredCand(db.prepare(`SELECT id, agent_id, amount, qris_amount_unique, status, payment_payload, payment_expires_at
          FROM agent_topup_requests WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND qris_amount_unique=? ORDER BY id DESC LIMIT 2`).all(amount)); } catch (_) {}
        let totalCandidates = (Array.isArray(invCandidates) ? invCandidates.length : 0) +
                                (Array.isArray(vCandidates) ? vCandidates.length : 0) +
                                (Array.isArray(dCandidates) ? dCandidates.length : 0) +
                                (Array.isArray(tCandidates) ? tCandidates.length : 0) +
                                (Array.isArray(aCandidates) ? aCandidates.length : 0);

        // QR lama yang sudah tersebar tidak mati, dan kandidat
        // riwayat SELALU ikut hitungan tepat-satu: 1 kandidat
        // aktif + 1 riwayat snapshot/pemilik beda = ambigu
        // (review, tidak ditebak), bukan kredit ke kandidat
        // aktif. Riwayat snapshot persis kandidat aktif adalah
        // kandidat yang sama (QR aktif tercatat saat terbit).
        let historyCandidateCount = 0;
        if (typeof uniqueCodeService.findQrisHistoryCandidates === 'function') {
          const hist = uniqueCodeService.findQrisHistoryCandidates(amount);
          const merged = uniqueCodeService.mergeQrisHistoryCandidates({
            activeInvoiceCandidates: invCandidates,
            otherActiveCount: (vCandidates.length + dCandidates.length +
              tCandidates.length + aCandidates.length),
            historyCandidates: hist
          });
          historyCandidateCount = merged.distinctHistory.length;
          totalCandidates = merged.totalCandidates;
          if (merged.historyOnlyCandidate) {
            const h = merged.historyOnlyCandidate;
            const row = db.prepare(`SELECT i.id, i.customer_id, i.status,
                i.amount, i.qris_amount_unique, i.qris_unique_code,
                i.notes, i.qris_assigned_at, i.created_at,
                i.period_month, i.period_year,
                c.status as customer_status
              FROM invoices i JOIN customers c ON c.id = i.customer_id
              WHERE i.id = ? AND
                LOWER(TRIM(COALESCE(i.status,''))) = 'unpaid'`)
              .get(h.invoiceId);
            if (row) {
              row.qris_unique_code = h.uniqueCode;
              row.qris_snapshot_ids = JSON.stringify(h.snapshotIds);
              row.qris_snapshot_total = h.snapshotTotal;
              invCandidates = [row];
              logger.info(`[WEBHOOK][payment-notif] QR lama riwayat cocok invoice=${h.invoiceId} amount=${amount}`);
            } else {
              totalCandidates = 0;
            }
          }
        }

        if (totalCandidates === 1) {
          ewalletSingleCandidate = true;
          if (Array.isArray(invCandidates) && invCandidates.length === 1) {
            const inv = invCandidates[0];
          const invId = Number(inv.id || 0);
          const custId = Number(inv.customer_id || 0);
          if (invId > 0) {
            // Guard gabungan (audit16): invoice cocok tetap lunas
            // seperti semula; invoice LAIN hanya dilunasi bila
            // amount-kode terbukti = total gabungan/snapshot saat QR
            // diterbitkan. QR lama satu tagihan tidak melunasi
            // tagihan baru; total berubah = tahan + review admin.
            const otherUnpaidBefore = custId > 0
              ? db.prepare("SELECT id, amount, created_at, period_month, period_year FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND id!=? ORDER BY period_year, period_month, id").all(custId, invId)
              : [];
            const combinedPlan = uniqueCodeService.planCombinedInvoiceSettlement({
              paidAmount: amount, matchedInvoice: inv, otherUnpaidInvoices: otherUnpaidBefore
            });
            const reviewNote = combinedPlan.ambiguous
              ? ` PERLU REVIEW ADMIN: pembayaran gabungan Rp ${amount} (base Rp ${combinedPlan.baseAmount ?? '-'}) total/komposisi tunggakan berubah, invoice lain ${combinedPlan.heldOtherIds.join(',') || '-'} TIDAK dilunasi otomatis.`
              : '';
            if (combinedPlan.ambiguous) {
              logger.warn(`[WEBHOOK][payment-notif] Gabungan ambigu invoice=${invId} amount=${amount} base=${combinedPlan.baseAmount} held=${combinedPlan.heldOtherIds.join(',')} reason=${combinedPlan.reason}; invoice lain ditahan untuk review admin.`);
              // Audit33 S3: kelebihan gabungan ambigu masuk Money
              // Review + alert, bukan hanya warn+notes.
              try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
                kind: 'ewallet_combined_ambiguous', entityType: 'invoice', entityId: invId,
                amount, reason: `Pembayaran QRIS gabungan Rp ${Number(amount).toLocaleString('id-ID')} ambigu (${combinedPlan.reason}); invoice lain ${combinedPlan.heldOtherIds.join(', ') || '-'} tidak dilunasi otomatis, periksa kelebihan/sisa pembayaran.`,
                payload: { baseAmount: combinedPlan.baseAmount, heldOtherIds: combinedPlan.heldOtherIds, notifId },
                dedupeKey: 'ewallet-combined-ambiguous:' + (notifId || ewalletFp || amount) + ':' + invId }); } catch (_) {}
            }
            const noteLine = `AUTO-QRIS: cocok nominal unik Rp ${amount} (service=${String(service || '-')}, notif=${notifId || '-'})${reviewNote}`;
            // Satu pembayaran gabungan = satu notifikasi admin
            // per kanal: notif per-invoice markAsPaid ditahan
            // (deferNotify) dan diganti satu notif gabungan
            // sesudah semua invoice terbukti lunas di bawah.
            const isCombinedPayment = combinedPlan.settleOtherIds.length > 0;
            const settledCombined = [{ id: invId, amount: inv.amount,
              period_month: inv.period_month, period_year: inv.period_year }];
            let invPaid = null;
            let invPaidError = null;
            // Audit39 #1: qrisPaidNotifId dicatat atomik di
            // invoice agar kode unik terbukti masuk kas riil.
            try { invPaid = billingSvc.markAsPaid(invId, 'QRIS', noteLine,
              { type: 'ewallet', name: 'E-Wallet ' + String(service || 'QRIS'),
                qrisPaidNotifId: notifId, deferNotify: isCombinedPayment,
                expectedCustomerId: custId, expectedAmount: inv.amount }); }
            catch (e) { invPaidError = e; }
            if (!invPaid || !invPaid.changes) {
              // P1: gagal lunas bukan "notif dobel diabaikan".
              // Throw/maintenance mungkin pulih -> 503 retry APK;
              // sudah lunas/berubah/refund-duluan = review terminal
              // (uang masuk bisa kelebihan, admin yang memutuskan).
              noteCreditFailure({ entityType: 'invoice', entityId: invId,
                label: 'tagihan',
                retryable: Boolean(invPaidError || invPaid?.maintenance),
                detail: invPaidError
                  ? String(invPaidError.message || invPaidError)
                  : invPaid?.alreadyPaid
                    ? 'tagihan sudah lunas/berubah sebelum kredit e-wallet ini'
                    : String(invPaid?.error || 'tagihan berubah saat dilunasi') });
            } else {
            matchedInvoiceId = invId;

            if (notifId) {
              try { updateWebhookPaymentNotifMatchInvoice.run(invId, notifId); } catch {}
            }

            if (custId > 0 && combinedPlan.settleOtherIds.length > 0) {
              const oNote = `AUTO-QRIS: lunas dari pembayaran gabungan QRIS Rp ${amount} (base Rp ${combinedPlan.baseAmount} terbukti total gabungan)`;
              for (const otherId of combinedPlan.settleOtherIds) {
                const otherRow = otherUnpaidBefore.find((x) => Number(x.id) === Number(otherId));
                let otherPaid = null;
                // Audit39 #1 gabungan: notif yang sama dicatat
                // ke semua invoice gabungan; kas menghitung kode
                // unik sekali (baris nominal unik cocok notif).
                try { otherPaid = billingSvc.markAsPaid(otherId, 'QRIS', oNote,
                  { type: 'ewallet', name: 'E-Wallet ' + String(service || 'QRIS'),
                    qrisPaidNotifId: notifId, deferNotify: true,
                    expectedCustomerId: custId, expectedAmount: otherRow?.amount }); } catch (_) {}
                if (otherPaid && otherPaid.changes && otherRow) {
                  settledCombined.push({ id: otherId,
                    amount: otherRow.amount,
                    period_month: otherRow.period_month,
                    period_year: otherRow.period_year });
                }
                if (!otherPaid || !otherPaid.changes) {
                  try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
                    kind: 'ewallet_combined_partial', entityType: 'invoice', entityId: otherId,
                    amount, reason: 'Pembayaran gabungan e-wallet: invoice gabungan ini gagal dilunasi (berubah); review admin, jangan kredit ulang.',
                    dedupeKey: 'ewallet-combined-partial:' + (notifId || amount) + ':' + otherId }); } catch (_) {}
                }
              }
            }
            if (custId > 0) {

              if (['suspended', 'isolated', 'isolir'].includes(
                  String(inv.customer_status || '').trim().toLowerCase())) {
                const custIso = db.prepare(
                  'SELECT isolate_day FROM customers WHERE id=?').get(custId);
                const unpaidRows = db.prepare(
                  "SELECT period_month, period_year FROM invoices WHERE customer_id=? AND LOWER(TRIM(COALESCE(status,'')))='unpaid' AND amount>0").all(custId);
                const unpaid = require('./utils/isolirSchedule')
                  .blockingUnpaidInvoices({ now: getWibNow(),
                    isolateDay: custIso?.isolate_day,
                    fallbackDay: getSetting('isolir_day', 2),
                    invoices: unpaidRows }).length;
                if (unpaid === 0) {
                  try {
                    const act42 = require('./utils/activateResult')
                      .interpretActivateResult(
                        await customerSvc.activateCustomer(custId));
                    if (!act42.ok) logger.warn(
                      `[WEBHOOK][payment-notif] Lunas, buka isolir belum terbukti: ${act42.message}`);
                  } catch (e) {
                    logger.error(`[WEBHOOK][payment-notif] Activate customer failed: ${e && e.message ? e.message : String(e)}`);
                  }
                }
              }
            }

            const methodLabel = service ? `QRIS (${String(service)})` : 'QRIS';
            const combinedDedupeKey = notifId
              ? 'payment:combined:notif:' + notifId
              : 'payment:combined:' + settledCombined.map((r) => r.id).join('.') +
                ':' + (invPaid.paidEventNo || 1);
            if (isCombinedPayment) {
              // Tepat satu WA admin + Telegram + aplikasi untuk
              // pembayaran gabungan ini, menyebut hanya invoice
              // yang terbukti lunas; yang gagal disebut jujur.
              try {
                const payNotify = require('./services/paymentNotifyService');
                const custRowN = custId > 0
                  ? db.prepare('SELECT name FROM customers WHERE id = ?').get(custId) : null;
                const custNameN = custRowN?.name || 'Pelanggan';
                const settledTotal = settledCombined
                  .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
                const periodTextN = settledCombined.map((r) =>
                  moneyPolicy.periodLabel(r.period_month, r.period_year)).join(', ');
                const failedIds = combinedPlan.settleOtherIds
                  .filter((id) => !settledCombined.some((r) => Number(r.id) === Number(id)));
                payNotify.notifyPaymentAdmin({
                  dedupeKey: combinedDedupeKey,
                  type: 'payment',
                  title: `💰 Pembayaran lunas gabungan ${settledCombined.length} tagihan`,
                  body: `${custNameN} periode ${periodTextN} ${payNotify.rupiah(settledTotal)} via QRIS (${String(service || 'e-wallet')}).`,
                  speech: `Pembayaran tagihan gabungan ${custNameN} sebesar ${payNotify.rupiah(settledTotal)} lunas.`,
                  payload: { invoiceIds: settledCombined.map((r) => r.id),
                    invoiceId: invId, customerId: custId,
                    amount: settledTotal, paidAmount: amount },
                  text: `✅ *PEMBAYARAN LUNAS GABUNGAN*\n\n👤 *Nama:* ${custNameN}\n🧾 *Invoice:* ${settledCombined.map((r) => 'INV-' + r.id).join(', ')}\n📅 *Periode:* ${periodTextN}\n💰 *Nominal tagihan lunas:* ${payNotify.rupiah(settledTotal)}\n💵 *Dibayar:* ${payNotify.rupiah(amount)}\n🏷️ *Via:* QRIS (${String(service || 'e-wallet')})` +
                    (failedIds.length
                      ? `\n⚠️ Invoice ${failedIds.map((id) => 'INV-' + id).join(', ')} BELUM lunas dan masuk Money Review.`
                      : '')
                });
              } catch (e) {
                logger.warn('[PaymentNotify] gabungan error: ' + (e?.message || e));
              }
            }
            try { await trySendWaPaymentSuccess(getSettingsWithCache(), invId, methodLabel, combinedPlan.settleOtherIds); } catch {}
            logger.info(`[WEBHOOK][payment-notif] MATCH invoice=${invId} amount=${amount}`);

            // Kirim notifikasi suara TTS ke Telegram Admin
            try {
              const { sendAdminVoiceNotification, terbilang } = require('./services/telegramBot');
              const custRow = custId > 0 ? db.prepare('SELECT name FROM customers WHERE id = ?').get(custId) : null;
              const customerName = custRow?.name || 'Pelanggan';
              const ttsText = `Dana masuk sebesar ${terbilang(amount)} rupiah ke rekening ${service || 'e-wallet'} untuk pelunasan tagihan pelanggan ${customerName}.`;
              sendAdminVoiceNotification(
                ttsText,
                `🔔 *NOTIFIKASI DANA MASUK (TAGIHAN)*\n\n` +
                `👤 *Pelanggan:* ${customerName}\n` +
                `💰 *Nominal:* Rp ${Number(amount).toLocaleString('id-ID')}\n` +
                `🏦 *Sumber Rekening:* ${service || 'E-Wallet'}\n` +
                `🧾 *No. Invoice:* ${isCombinedPayment ? settledCombined.map((r) => '#' + r.id).join(', ') : '#' + invId}\n` +
                `📌 *Status:* LUNAS ✅`
              ).catch((e) => logger.warn('[WEBHOOK TTS] Error sending voice: ' + e.message));

              // Queue ke Soundbox Speaker Kasir Web
              try {
                const soundboxSvc = require('./services/soundboxService');
                soundboxSvc.queueSoundboxEvent({
                  type: 'invoice',
                  title: isCombinedPayment
                    ? 'Tagihan gabungan #' + invId : 'Tagihan #' + invId,
                  amount,
                  customerName,
                  // Kunci sama notif admin gabungan / kunci
                  // markAsPaid tunggal: scanner + kasir tepat
                  // satu, dedupe soundbox ditegakkan.
                  dedupeKey: isCombinedPayment ? combinedDedupeKey
                    : 'payment:invoice:' + invId + ':' + (invPaid.paidEventNo || 1)
                });
              } catch (e) {
                logger.warn('[Soundbox] Webhook invoice event error: ' + (e?.message || e));
              }
            } catch (ttsErr) {
              logger.warn('[WEBHOOK] TTS voice notification error: ' + ttsErr.message);
            }
          }
            }
          } else if (Array.isArray(vCandidates) && vCandidates.length === 1) {
            const ord = vCandidates[0];
            const ordId = Number(ord.id || 0);
            if (ordId > 0) {
              let vClaim = null; let vClaimError = null;
              try { vClaim = markVoucherPaid.run(notifId || null, ordId); }
              catch (e) { vClaimError = e; }
              if (!vClaim || vClaim.changes !== 1) {
                noteCreditFailure({ entityType: 'voucher_order',
                  entityId: ordId, label: 'order voucher',
                  retryable: Boolean(vClaimError),
                  detail: vClaimError
                    ? String(vClaimError.message || vClaimError)
                    : 'order voucher sudah berubah/bukan pending sebelum kredit e-wallet ini' });
              } else {
              matchedVoucherOrderId = ordId;
              logger.info(`[WEBHOOK][payment-notif] MATCH voucher_order=${ordId} amount=${amount}`);
              if (notifId) {
                try { updateWebhookPaymentNotifMatchVoucher.run(ordId, notifId); } catch {}
              }
              try {
                await fulfillVoucherOrder(getSettingsWithCache(), ordId);
              } catch (e) {
                // Kredit sudah terjadi (order paid) tetapi voucher
                // belum terkirim: review+alert, bukan diam. Respons
                // tetap matched agar APK tidak retry kredit dobel.
                logger.error(`[WEBHOOK][payment-notif] Voucher fulfill error: ${e?.message || e}`);
                try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
                  kind: 'ewallet_voucher_fulfill_failed', entityType: 'voucher_order',
                  entityId: ordId, amount,
                  reason: `Order voucher #${ordId} sudah terbayar e-wallet Rp ${Number(amount).toLocaleString('id-ID')} tetapi voucher gagal dibuat/dikirim (${String(e?.message || e)}); tindak lanjuti manual, jangan kredit ulang.`,
                  dedupeKey: 'ewallet-voucher-fulfill-failed:' + ordId }); } catch (_) {}
              }

              // Kirim notifikasi suara TTS ke Telegram Admin untuk Voucher Hotspot
              try {
                const { sendAdminVoiceNotification, terbilang } = require('./services/telegramBot');
                const pkgName = ord.profile_name || 'Hotspot';
                const ttsText = `Pembelian voucher hotspot paket ${pkgName} sebesar ${terbilang(amount)} rupiah berhasil diterima.`;
                sendAdminVoiceNotification(
                  ttsText,
                  `🔔 *NOTIFIKASI DANA MASUK (VOUCHER)*\n\n` +
                  `📦 *Paket:* ${pkgName}\n` +
                  `💰 *Nominal:* Rp ${Number(amount).toLocaleString('id-ID')}\n` +
                  `🏦 *Sumber Rekening:* ${service || 'E-Wallet'}\n` +
                  `🧾 *No. Order:* #${ordId}\n` +
                  `📌 *Status:* BERHASIL ✅`
                ).catch((e) => logger.warn('[WEBHOOK TTS] Error sending voice: ' + e.message));

                // Queue ke Soundbox Speaker Kasir Web
                try {
                  const soundboxSvc = require('./services/soundboxService');
                  soundboxSvc.queueSoundboxEvent({
                    type: 'voucher',
                    title: 'Voucher #' + ordId,
                    amount,
                    customerName: pkgName, dedupeKey: 'payment:voucher:' + ordId
                  });
                } catch (e) {
                  logger.warn('[Soundbox] Webhook voucher event error: ' + (e?.message || e));
                }
              } catch (ttsErr) {
                logger.warn('[WEBHOOK] TTS voucher voice notification error: ' + ttsErr.message);
              }
            }
              }
          } else if (Array.isArray(dCandidates) && dCandidates.length === 1) {
            const don = dCandidates[0];
            const donId = Number(don.id || 0);
            if (donId > 0) {
              let dClaim = null; let dClaimError = null;
              try { dClaim = markDonationPaid.run(notifId || null, donId); }
              catch (e) { dClaimError = e; }
              if (!dClaim || dClaim.changes !== 1) {
                noteCreditFailure({ entityType: 'donation_order',
                  entityId: donId, label: 'order donasi',
                  retryable: Boolean(dClaimError),
                  detail: dClaimError
                    ? String(dClaimError.message || dClaimError)
                    : 'order donasi sudah berubah/bukan pending sebelum kredit e-wallet ini' });
              } else {
              matchedDonationOrderId = donId;
              logger.info(`[WEBHOOK][payment-notif] MATCH donation_order=${donId} amount=${amount}`);
              if (notifId) {
                try { updateWebhookPaymentNotifMatchDonation.run(donId, notifId); } catch {}
              }
              try {
                await fulfillDonationOrder(getSettingsWithCache(), donId);
              } catch (e) {
                logger.error(`[WEBHOOK][payment-notif] Donation fulfill error: ${e?.message || e}`);
              }

              // Kirim notifikasi suara TTS ke Telegram Admin untuk Donasi
              try {
                const { sendAdminVoiceNotification, terbilang } = require('./services/telegramBot');
                const donorName = don.donor_name || 'Hamba Allah';
                const ttsText = `Donasi masuk sebesar ${terbilang(amount)} rupiah dari ${donorName} berhasil diterima.`;
                sendAdminVoiceNotification(
                  ttsText,
                  `🔔 *NOTIFIKASI DANA MASUK (DONASI)*\n\n` +
                  `👤 *Donatur:* ${donorName}\n` +
                  `💰 *Nominal:* Rp ${Number(amount).toLocaleString('id-ID')}\n` +
                  `🏦 *Sumber Rekening:* ${service || 'E-Wallet'}\n` +
                  `📌 *Status:* DITERIMA ✅`
                ).catch((e) => logger.warn('[WEBHOOK TTS] Error sending voice: ' + e.message));

                // Queue ke Soundbox Speaker Kasir Web
                try {
                  const soundboxSvc = require('./services/soundboxService');
                  soundboxSvc.queueSoundboxEvent({
                    type: 'donation',
                    title: 'Donasi #' + donId,
                    amount,
                    customerName: donorName, dedupeKey: 'payment:donation:' + donId
                  });
                } catch (e) {
                  logger.warn('[Soundbox] Webhook donation event error: ' + (e?.message || e));
                }
              } catch (ttsErr) {
                logger.warn('[WEBHOOK] TTS donation voice notification error: ' + ttsErr.message);
              }
            }
              }
          } else if (Array.isArray(tCandidates) && tCandidates.length === 1) {
            const topup = tCandidates[0];
            const topupId = Number(topup.id || 0);
            const custId = Number(topup.customer_id || 0);
            const baseAmount = Number(topup.amount || 0);
            if (topupId > 0 && custId > 0 && baseAmount > 0) {
              // Tandai paid + tambah saldo SATU transaksi dengan
              // guard status pending: notif dobel tidak menambah
              // saldo dua kali. Matching nominal tidak diubah.
              let updatedBalance = 0;
              let topupClaimed = false;
              let topupCredit = null;
              let topupError = null;
              try {
                if (!Number.isSafeInteger(baseAmount) || baseAmount <= 0) {
                  throw new Error('Nominal top-up tidak sah; saldo tidak diubah.');
                }
                // Offset hutang refund open tertua juga di jalur
                // e-wallet pelanggan (sama callback gateway):
                // klaim+offset+saldo+payload SATU transaksi.
                const credit = require('./services/moneyAudit33Service')
                  .creditGatewayTopup(db, { kind: 'customer_topup',
                    requestId: topupId, creditAmount: baseAmount,
                    actorName: 'E-Wallet ' + String(service || 'QRIS'),
                    gateway: 'qris_static',
                    qrisPaidNotifId: notifId || null,
                    afterClaim: (txDb, result) => {
                      updatedBalance = result.balanceAfter;
                      let pObj = {};
                      try { pObj = topup.payment_payload ? JSON.parse(topup.payment_payload) : {}; } catch {}
                      pObj.paid_amount = amount;
                      pObj.balance_after = updatedBalance;
                      if (result.offsetTotal > 0) {
                        pObj.debt_offset = result.offsetTotal;
                        pObj.credit_after_offset = result.creditAfterOffset;
                      }
                      pObj.fulfilled_at = new Date().toISOString();
                      pObj.source = `AUTO-QRIS (service=${String(service || '-')}, notif=${notifId || '-'})`;
                      const payloadUpd = txDb.prepare('UPDATE customer_topup_requests SET payment_payload = ?, updated_at = NOW_LOCAL() WHERE id = ?')
                        .run(JSON.stringify(pObj), topupId);
                      if (payloadUpd.changes !== 1) throw new Error('Catatan top-up berubah; top-up dibatalkan.');
                    } });
                // Klaim hanya diakui SESUDAH transaksi commit; throw
                // di dalam transaksi = rollback + uncertain, tidak
                // pernah dilaporkan sukses/dinotify.
                topupCredit = credit;
                topupClaimed = credit.claimed === true;
              } catch (e) {
                topupClaimed = false;
                topupError = e;
                logger.error(`[WEBHOOK][payment-notif] Top-up claim/saldo error: ${e?.message || e}`);
              }
              if (!topupClaimed) {
                // P1: saldo gagal terkredit bukan 200 diam. Throw
                // (rollback, mungkin pulih) = 503 retry APK;
                // claimed=false pasti (sudah berubah/refund-duluan)
                // = review terminal. Keduanya Money Review+alert.
                noteCreditFailure({ entityType: 'customer_topup',
                  entityId: topupId, label: 'topup saldo pelanggan',
                  retryable: Boolean(topupError),
                  detail: topupError
                    ? String(topupError.message || topupError)
                    : topupCredit?.reversalReview
                      ? 'kredit ditahan refund/chargeback yang mendahului lunas (Money Review)'
                      : 'topup sudah berubah/bukan pending sebelum kredit e-wallet ini' });
              }
              if (topupClaimed) {
              matchedTopupRequestId = topupId;
              logger.info(`[WEBHOOK][payment-notif] MATCH customer_topup=${topupId} amount=${amount} baseAmount=${baseAmount}`);
              if (notifId && updateWebhookPaymentNotifMatchTopup) {
                try { updateWebhookPaymentNotifMatchTopup.run(topupId, notifId); } catch {}
              }

              try {
                const settings = getSettingsWithCache();
                const customer = db.prepare('SELECT name, phone FROM customers WHERE id = ?').get(custId);
                if (require('./utils/backupSchedule').parseBooleanSetting(settings?.whatsapp_enabled, false) && customer && customer.phone) {
                  const { sendWA, whatsappStatus } = await import('./services/whatsappBot.mjs');
                  if (whatsappStatus.connection === 'open') {
                    const waMsg = 
                      `✅ *TOP-UP SALDO BERHASIL*\n\n` +
                      `Halo *${customer.name}*,\n` +
                      `Top-up saldo Anda via QRIS sebesar *Rp ${baseAmount.toLocaleString('id-ID')}* telah berhasil diverifikasi otomatis.\n\n` +
                      `💰 *Nominal Top-Up:* Rp ${baseAmount.toLocaleString('id-ID')}\n` +
                      `💳 *Total Saldo Sekarang:* Rp ${updatedBalance.toLocaleString('id-ID')}\n` +
                      `🏷️ *Metode:* QRIS Dinamis Otomatis\n` +
                      `🆔 *ID Transaksi:* TOPUP-${topupId}\n\n` +
                      `Saldo tercatat di akun pelanggan dan dapat digunakan sesuai layanan yang tersedia. Terima kasih!`;
                    const sentRes = await sendWA(customer.phone, waMsg, { category: 'payment', recipientRole: 'customer', customerName: customer.name || '', customerContext: 'topup', dedupeKey: 'payment:topup:' + topupId });
                    if (!moneyPolicy.normalizeWaSendResult(sentRes).sent) {
                      throw new Error('WA topup tidak terkirim');
                    }
                  }
                }
              } catch (waErr) {
                logger.error(`[WEBHOOK][payment-notif] Top-up WA notification error: ${waErr?.message || waErr}`);
              }

              // Kirim notifikasi suara TTS ke Telegram Admin untuk Topup Saldo
              try {
                const { sendAdminVoiceNotification, terbilang } = require('./services/telegramBot');
                const customer = db.prepare('SELECT name FROM customers WHERE id = ?').get(custId);
                const custName = customer?.name || 'Pelanggan';
                const ttsText = `Top up saldo sebesar ${terbilang(baseAmount)} rupiah untuk pelanggan ${custName} berhasil diverifikasi.`;
                sendAdminVoiceNotification(
                  ttsText,
                  `🔔 *NOTIFIKASI DANA MASUK (TOP-UP SALDO)*\n\n` +
                  `👤 *Pelanggan:* ${custName}\n` +
                  `💰 *Nominal Top-Up:* Rp ${Number(baseAmount).toLocaleString('id-ID')}\n` +
                  `🏦 *Sumber Rekening:* ${service || 'E-Wallet'}\n` +
                  `🆔 *ID Transaksi:* TOPUP-${topupId}\n` +
                  `📌 *Status:* BERHASIL ✅`
                ).catch((e) => logger.warn('[WEBHOOK TTS] Error sending voice: ' + e.message));

                // Queue ke Soundbox Speaker Kasir Web
                try {
                  const soundboxSvc = require('./services/soundboxService');
                  soundboxSvc.queueSoundboxEvent({
                    type: 'topup',
                    title: 'Top-Up #' + topupId,
                    amount: baseAmount,
                    customerName: custName, dedupeKey: 'payment:topup:' + topupId
                  });
                } catch (e) {
                  logger.warn('[Soundbox] Webhook topup event error: ' + (e?.message || e));
                }
              } catch (ttsErr) {
                logger.warn('[WEBHOOK] TTS topup voice notification error: ' + ttsErr.message);
              }
              }
            }
          }
          else if (Array.isArray(aCandidates) && aCandidates.length === 1) {
            const aTop = aCandidates[0];
            try {
              const decided = require('./services/moneyReversalService').decideManualPayment(db, {
                entityType: 'agent_topup', entityId: aTop.id, decision: 'approve',
                actor: { type: 'ewallet', name: 'E-Wallet ' + String(service || 'QRIS') } });
              if (decided.changes) { matchedTopupRequestId = aTop.id; logger.info(`[WEBHOOK][payment-notif] MATCH agent_topup=${aTop.id} amount=${amount}`); }
              else noteCreditFailure({ entityType: 'agent_topup',
                entityId: aTop.id, label: 'topup saldo seller',
                retryable: false,
                detail: 'topup seller sudah berubah/bukan pending sebelum kredit e-wallet ini' });
            } catch (e) {
              logger.error(`[WEBHOOK][payment-notif] Agent topup match error: ${e?.message || e}`);
              noteCreditFailure({ entityType: 'agent_topup',
                entityId: aTop.id, label: 'topup saldo seller',
                retryable: true,
                detail: String(e?.message || e) });
            }
          }
        } else if (totalCandidates > 1) {
          ewalletOutcome = 'ambiguous';
          const invIds = Array.isArray(invCandidates) ? invCandidates.map(x => x.id).join(',') : '';
          const vIds = Array.isArray(vCandidates) ? vCandidates.map(x => x.id).join(',') : '';
          const dIds = Array.isArray(dCandidates) ? dCandidates.map(x => x.id).join(',') : '';
          const tIds = Array.isArray(tCandidates) ? tCandidates.map(x => x.id).join(',') : '';
          logger.error(`[WEBHOOK][payment-notif] MATCH ambiguous: amount=${amount} invoices=[${invIds}] vouchers=[${vIds}] donations=[${dIds}] topups=[${tIds}] riwayatQR=${historyCandidateCount}`);
          try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
            kind: 'ewallet_ambiguous', amount,
            reason: `Notifikasi e-wallet Rp ${amount} cocok ${totalCandidates} kandidat (invoice ${invIds || '-'}; voucher ${vIds || '-'}; donasi ${dIds || '-'}; topup pelanggan ${tIds || '-'}; topup seller ${aCandidates.map(x=>x.id).join(',') || '-'}; riwayat QR lama ${historyCandidateCount}); tidak dikredit otomatis.`,
            dedupeKey: 'ewallet-ambiguous:' + (ewalletFp || amount) + ':' + new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta'}).format(new Date()) }); } catch (_) {}
        } else if (totalCandidates === 0) {
          ewalletOutcome = 'no_candidate';
          try { require('./services/moneyAudit32Service').queueReviewAndAlert(db, {
            kind: 'ewallet_no_candidate', amount,
            reason: `Notifikasi e-wallet Rp ${amount} tidak cocok data pending berkode unik; tidak dikredit otomatis, periksa pembayaran manual/legacy.`,
            dedupeKey: 'ewallet-no-candidate:' + (ewalletFp || amount) + ':' + new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta'}).format(new Date()) }); } catch (_) {}
        }
      } catch (e) {
        logger.error(`[WEBHOOK][payment-notif] MATCH error: ${e && e.message ? e.message : String(e)}`);
        // P1: exception matching sebelum kredit apa pun bukan
        // 200 diam — review+alert + 503 agar APK mengulang
        // notifikasi yang sama sesudah server pulih. Bila kredit
        // sudah terbukti (matched terisi), exception sesudahnya
        // tidak membatalkan kredit itu.
        if (!matchedInvoiceId && !matchedVoucherOrderId &&
            !matchedDonationOrderId && !matchedTopupRequestId)
          noteCreditFailure({ entityType: 'ewallet_event',
            entityId: eventId || notifId || '', label: 'pembayaran e-wallet',
            retryable: true,
            detail: 'exception saat pencocokan: ' +
              String(e && e.message ? e.message : e) });
      }
    }

    // Jaring pengaman kelas sama: kandidat tepat-satu tetapi
    // tidak ada kredit dan belum ada creditFailure (ID/nominal
    // kandidat tidak sah) tetap review, bukan 200 kosong.
    if (ewalletSingleCandidate && !creditFailure &&
        !matchedInvoiceId && !matchedVoucherOrderId &&
        !matchedDonationOrderId && !matchedTopupRequestId)
      noteCreditFailure({ entityType: 'ewallet_event',
        entityId: eventId || notifId || '', label: 'pembayaran e-wallet',
        retryable: false,
        detail: 'kandidat tepat-satu tetapi data kreditnya tidak sah/berubah' });
    if (matchedInvoiceId || matchedVoucherOrderId || matchedDonationOrderId || matchedTopupRequestId)
      ewalletOutcome = 'credited';
    // Kredit gagal: klaim event selesai 'failed' (dapat diklaim
    // ulang), bukan credited — retry APK sesudah gagal/restart
    // bisa lunas, tidak terblokir dedupe permanen.
    else if (creditFailure) ewalletOutcome = 'failed';
    if (ewalletClaimKey) {
      try { require('./services/moneyAudit34Service').finishEwalletEvent(db, ewalletClaimKey,
        ewalletOutcome, { entityType: matchedInvoiceId ? 'invoice' : matchedVoucherOrderId ? 'voucher_order'
          : matchedDonationOrderId ? 'donation' : 'topup',
          entityId: matchedInvoiceId || matchedVoucherOrderId || matchedDonationOrderId || matchedTopupRequestId || '' }); } catch (_) {}
    }
    if (ewalletFp && (matchedInvoiceId || matchedVoucherOrderId ||
        matchedDonationOrderId || matchedTopupRequestId)) {
      try { require('./services/moneyAudit33Service').markEwalletCredited(db, ewalletFp, {
        entityType: matchedInvoiceId ? 'invoice' : matchedVoucherOrderId ? 'voucher_order'
          : matchedDonationOrderId ? 'donation' : 'topup',
        entityId: matchedInvoiceId || matchedVoucherOrderId || matchedDonationOrderId || matchedTopupRequestId }); } catch (_) {}
    }
    if (amount != null) {
      logger.info(`[WEBHOOK][payment-notif] PARSED service=${String(service || '-')} amount=${amount}`);
      // P1: kandidat tepat-satu tetapi kredit gagal TIDAK dijawab
      // 200 processed kosong (APK menganggap selesai, uang hilang
      // diam-diam). Retryable = 503 (APK retry antrean sama,
      // tanpa ubah APK); pasti = 422 review terminal. Keduanya
      // sudah masuk Money Review + alert di noteCreditFailure.
      if (creditFailure && !matchedInvoiceId && !matchedVoucherOrderId &&
          !matchedDonationOrderId && !matchedTopupRequestId) {
        if (creditFailure.retryable)
          return res.status(503).json({ status: 'error',
            reason: 'credit_failed_retry', review: true, parsed: true,
            amount, matched_invoice_id: null,
            matched_voucher_order_id: null,
            matched_donation_order_id: null,
            matched_topup_request_id: null });
        return res.status(422).json({ status: 'review',
          reason: 'credit_failed_review', review: true, parsed: true,
          amount, matched_invoice_id: null,
          matched_voucher_order_id: null,
          matched_donation_order_id: null,
          matched_topup_request_id: null });
      }
      return res.status(200).json({ status: 'processed', parsed: true, amount, matched_invoice_id: matchedInvoiceId, matched_voucher_order_id: matchedVoucherOrderId, matched_donation_order_id: matchedDonationOrderId, matched_topup_request_id: matchedTopupRequestId });
    }

    // Klasifikasi review (arah ragu/bertujuan/nominal tanpa
    // arah) atau gagal parse padahal tampak uang MASUK (mis.
    // format DANA baru): jangan dibuang diam-diam — antre
    // Money Review + alert admin agar pembayaran nyata tidak
    // hilang tanpa jejak. Isi notifikasi tidak ditulis ke
    // reason/log.
    const core32 = require('./services/moneyAudit32Service');
    if (notifCls.action === 'review' ||
        core32.looksLikeIncomingEwalletNotification(rawText)) {
      try { core32.queueReviewAndAlert(db, {
        kind: 'ewallet_unparsed_incoming',
        amount: notifCls.amount,
        reason: `Notifikasi e-wallet dari ${String(service || 'layanan tidak terbaca').slice(0, 80)} tampak uang masuk/arahnya ragu (${notifCls.reason})${notifCls.amount != null ? ' Rp ' + Number(notifCls.amount).toLocaleString('id-ID') : ' tetapi nominalnya gagal terbaca'}; tidak dikredit otomatis. Periksa Log E-Wallet dan cocokkan manual.`,
        dedupeKey: 'ewallet-unparsed:' +
          core32.fingerprint([service || '', rawText]) }); } catch (_) {}
      logger.warn('[WEBHOOK][payment-notif] Ambiguous/unparsed incoming; masuk Money Review');
      return res.status(422).json({ status: 'review', reason: 'unparsed_incoming_payment_review', parsed: false, amount: notifCls.amount, review: true });
    }
    logger.warn('[WEBHOOK][payment-notif] FAILED parse or not incoming payment');
    return res.status(422).json({ status: 'ignored', reason: 'unparsed_or_not_incoming_payment', parsed: false, amount: null });
  } catch (err) {
    logger.error(`[WEBHOOK][payment-notif] ERROR ${err && err.stack ? err.stack : String(err)}`);
    return res.status(422).json({ status: 'error', reason: 'processing_error', parsed: false, amount: null });
  }
});

// Audit35 S15: Imam tidak memakai Digiflazz; webhook dimatikan
// eksplisit 410. Historis backend/tabel tetap, tidak dihapus.
const digiflazzDisabled35 = (req, res) => {
  const d = require('./services/moneyAudit35Service').DIGIFLAZZ_DISABLED;
  if (req.method === 'HEAD') return res.status(d.status).end();
  return res.status(d.status).json(d.body);
};
app.get('/webhook/digiflazz', digiflazzDisabled35);
app.head('/webhook/digiflazz', digiflazzDisabled35);
app.post('/webhook/digiflazz', digiflazzDisabled35);
app.post('/webhook/digiflazz-legacy-disabled-audit35', async (req, res) => {
  return digiflazzDisabled35(req, res);
  const payload = req.body || {};
  const signature = req.headers['x-hub-signature'] || req.headers['x-digiflazz-delivery'];
  const eventName = String(req.headers['x-digiflazz-event'] || '').trim();
  const userAgent = String(req.headers['user-agent'] || '').trim();
  const secret = String(getSetting('digiflazz_webhook_secret', '') || '').trim();
  const expectedHookId = String(getSetting('digiflazz_webhook_id', '') || '').trim();

  if (!secret) return res.status(503).send('Webhook secret belum dikonfigurasi');
  if (!signature || typeof signature !== 'string') return res.status(401).send('Unauthorized');

  const raw = req.rawBody || JSON.stringify(payload);
  const selfSignature = 'sha1=' + crypto.createHmac('sha1', secret).update(raw).digest('hex');

  let sigOk = 0;
  try {
    const a = Buffer.from(String(signature));
    const b = Buffer.from(String(selfSignature));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) sigOk = 1;
  } catch (e) {
    sigOk = 0;
  }

  const data = payload?.data || {};
  const refId = String(data?.ref_id || '').trim();
  const vendorStatus = String(data?.status || '').trim();
  const vendorMessage = String(data?.message || '').trim();
  const vendorSn = String(data?.sn || '').trim();
  const vendorTrxId = String(data?.trx_id || '').trim();
  const vendorPrice = Math.max(0, Math.floor(Number(data?.price || 0) || 0));

  const ip = getIp(req);

  const pingHookId = String(payload?.hook_id || '').trim();
  if (!refId && payload && payload.sed && pingHookId) {
    try { insertDigiflazzWebhookLog.run('', eventName || 'ping', String(signature || ''), sigOk, null, ip, raw); } catch {}
    if (!sigOk) return res.status(401).send('Unauthorized');
    const hookIdOk = !expectedHookId || expectedHookId === pingHookId;
    logger.info(`[WEBHOOK][digiflazz] ping hook_id=${pingHookId} expected=${expectedHookId || '-'} ok=${hookIdOk ? 1 : 0} event=${eventName || '-'} ua=${userAgent || '-'} ip=${ip}`);
    return res.json({ success: true, type: 'ping', hook_id: pingHookId, hook_id_ok: hookIdOk });
  }

  if (!refId) {
    try { insertDigiflazzWebhookLog.run('', vendorStatus, String(signature || ''), sigOk, null, ip, raw); } catch {}
    return res.status(400).send('Invalid payload');
  }

  if (!sigOk) {
    try { insertDigiflazzWebhookLog.run(refId, vendorStatus, String(signature || ''), sigOk, null, ip, raw); } catch {}
    return res.status(401).send('Unauthorized');
  }

  let matchedTxId = null;
  let matchedPpobOrderId = null;
  try {
    const nextStatus = normalizeDigiflazzStatus(vendorStatus);

    // 1. Cek matching agent_transactions
    const tx = selectAgentPulsaTxByRefId.get(refId);
    matchedTxId = tx?.id || null;

    if (tx && tx.id) {
      updateAgentPulsaTxFromWebhook.run(
        nextStatus,
        vendorTrxId,
        vendorSn,
        vendorMessage,
        vendorPrice,
        tx.id
      );

      if (nextStatus === 'failed' && Number(tx.digi_refunded || 0) !== 1) {
        const runRefund = db.transaction(() => {
          const fresh = selectAgentPulsaTxByRefId.get(refId);
          if (!fresh || !fresh.id) return;
          if (Number(fresh.digi_refunded || 0) === 1) return;

          const agent = getAgentByIdForWebhook.get(fresh.agent_id);
          if (!agent) return;

          const amount = Math.max(0, Math.floor(Number(fresh.amount_sell || 0) || 0));
          const before = Number(agent.balance || 0);
          const after = before + amount;
          updateAgentBalanceForWebhook.run(after, fresh.agent_id);
          insertAgentTxRefund.run(
            fresh.agent_id,
            amount,
            amount,
            before,
            after,
            `REFUND Digiflazz webhook (tx#${fresh.id} ref=${refId})`
          );
          markAgentPulsaRefunded.run(fresh.id);
        });
        runRefund();
      }
    }

    // 2. Cek matching public_ppob_orders (Pelanggan Web & APK)
    const custOrder = selectPublicPpobOrderByRefId.get(refId);
    matchedPpobOrderId = custOrder?.id || null;

    if (custOrder && custOrder.id) {
      if (nextStatus === 'success') {
        const wasSentBefore = Number(custOrder.wa_sent || 0) === 1;
        updatePublicPpobOrderSuccessFromWebhook.run(
          vendorTrxId,
          vendorSn,
          vendorMessage,
          1,
          custOrder.id
        );

        // Kirim notifikasi WA Sukses jika belum pernah dikirim
        if (!wasSentBefore && custOrder.buyer_phone) {
          try {
            const { getSettings } = require('./config/settingsManager');
            const settings = getSettings();
            if (require('./utils/backupSchedule').parseBooleanSetting(settings.whatsapp_enabled, false)) {
              const { sendWA, whatsappStatus } = await import('./services/whatsappBot.mjs');
              if (whatsappStatus.connection === 'open') {
                const custRow = db.prepare('SELECT balance, name FROM customers WHERE id = ?').get(custOrder.customer_id);
                const curBal = custRow?.balance || 0;
                await sendWA(custOrder.buyer_phone,
                  `✅ *TRANSAKSI PPOB BERHASIL*\n\n` +
                  `Halo *${custRow?.name || 'Pelanggan'}*,\n` +
                  `Transaksi pembelian produk digital Anda berhasil diproses:\n\n` +
                  `📦 *Produk:* ${custOrder.product_name}\n` +
                  `🎯 *Tujuan:* ${custOrder.target}\n` +
                  `💰 *Harga:* Rp ${Number(custOrder.price || 0).toLocaleString('id-ID')}\n` +
                  (vendorSn ? `🔢 *SN / Token:* \`${vendorSn}\`\n` : '') +
                  `💳 *Sisa Saldo:* Rp ${Number(curBal).toLocaleString('id-ID')}\n\n` +
                  `Terima kasih telah bertransaksi!`,
                  { category: 'payment', recipientRole: 'customer', customerName: custRow?.name || '', customerContext: 'payment_success', dedupeKey: 'payment:ppob:' + custOrder.id }
                );
              }
            }
          } catch (waErr) {
            logger.error(`[WEBHOOK][digiflazz] WA send error for order #${custOrder.id}: ${waErr.message}`);
          }
        }
      } else if (nextStatus === 'failed') {
        if (String(custOrder.status || '').toLowerCase() !== 'failed') {
          updatePublicPpobOrderFailedFromWebhook.run(
            vendorTrxId,
            vendorMessage || 'Ditolak provider',
            custOrder.id
          );

          // Auto-refund saldo pelanggan
          if (custOrder.customer_id && custOrder.price > 0) {
            db.prepare('UPDATE customers SET balance = balance + ? WHERE id = ?').run(custOrder.price, custOrder.customer_id);
            logger.info(`[WEBHOOK][digiflazz] Refunded customer #${custOrder.customer_id} amount Rp ${custOrder.price} for failed order #${custOrder.id}`);
          }
        }
      }
    }

    // 3. Cek matching digiflazz_staff_transactions
    try {
      db.prepare(`
        UPDATE digiflazz_staff_transactions
        SET status = ?, trx_id = ?, sn = ?, message = ?, price = CASE WHEN ? > 0 THEN ? ELSE price END
        WHERE ref_id = ?
      `).run(nextStatus, vendorTrxId, vendorSn, vendorMessage, vendorPrice, vendorPrice, refId);
    } catch (_) {}

  } catch (e) {
    logger.error(`[WEBHOOK][digiflazz] Error processing webhook: ${e.message}`);
    try { insertDigiflazzWebhookLog.run(refId, vendorStatus, String(signature || ''), sigOk, matchedTxId, ip, raw); } catch {}
    return res.status(500).send('Internal Server Error');
  }

  try { insertDigiflazzWebhookLog.run(refId, vendorStatus, String(signature || ''), sigOk, matchedTxId, ip, raw); } catch {}
  logger.info(`[WEBHOOK][digiflazz] event=${eventName || '-'} ua=${userAgent || '-'} ref=${refId} status=${vendorStatus} ok=${sigOk} matchTx=${matchedTxId || '-'} matchOrder=${matchedPpobOrderId || '-'}`);
  return res.json({ success: true, ref_id: refId, matched_agent_tx_id: matchedTxId, matched_ppob_order_id: matchedPpobOrderId });
});


// Inisialisasi database billing
try {
  require('./config/database');
  logger.info('[DB] Billing database ready');
} catch (e) {
  logger.error('[DB] Database init failed:', e.message);
}

// Variabel global untuk modul lain yang masih membaca konfigurasi (mis. skrip utilitas)
global.appSettings = {
  port: getSetting('server_port', 4555),
  host: getSetting('server_host', 'localhost'),
  genieacsUrl: getSetting('genieacs_url', ''), // kosong = ACS eksternal belum dikonfigurasi, jangan karang localhost
  genieacsUsername: getSetting('genieacs_username', ''),
  genieacsPassword: getSetting('genieacs_password', ''),
  companyHeader: getSetting('company_header', 'Gobes Net'),
  footerInfo: getSetting('footer_info', ''),
};

// Route untuk health check
app.get('/sitemap.xml', (req, res) => {
  const base = String(getSetting('public_base_url', '') || '').replace(/\/$/, '') || `${req.protocol}://${req.get('host')}`;
  const urls = ['/customer/login','/customer/register','/customer/check-billing','/customer/voucher','/customer/about','/customer/contact','/customer/privacy','/customer/tos'];
  res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.map(u => `<url><loc>${base}${u}</loc></url>`).join('') + '</urlset>');
});

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        version: VERSION
    });
});

// Redirect root ke portal pelanggan
app.get('/', (req, res) => {
  res.redirect('/customer/login');
});

// Alias singkat: /login → /customer/login
app.get('/login', (req, res) => {
  res.redirect('/customer/login');
});

// Halaman Isolir (Akses langsung dari redirect MikroTik) - dengan integrasi pembayaran otomatis
let _isolatedLimiter = (req, res, next) => next();
try { _isolatedLimiter = require('./middleware/rateLimiter').publicRateLimiter || _isolatedLimiter; } catch (e) {}
// Cari tagihan isolir HANYA lewat POST (potongan nomor >=9 digit
// cocok suffix tunggal, atau username PPPoE/tag persis; tanpa nama
// bebas/ID pendek). Hasil disimpan di sesi server, nomor/username
// tidak pernah masuk URL/log riwayat. GET ?q= lama tidak dicari lagi.
app.post('/isolated', _isolatedLimiter, (req, res) => {
  const query = String((req.body && (req.body.q || req.body.query)) || '').trim();
  const fail = () => res.redirect('/isolated?err=' + encodeURIComponent(
    'Data tidak ditemukan. Masukkan potongan nomor WhatsApp (minimal 9 digit terakhir) atau username PPPoE persis.'));
  if (!query || query.length > 64) return fail();
  let customer = null;
  try {
    const digits = query.replace(/\D/g, '');
    const phoneLike = /^\+?[\d\s.()/-]+$/.test(query);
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
      const rows = db.prepare(
        'SELECT id FROM customers WHERE LOWER(pppoe_username) = LOWER(?) OR LOWER(genieacs_tag) = LOWER(?) LIMIT 2'
      ).all(query, query);
      if (!rows || rows.length !== 1) return fail();
      customer = customerSvc.getCustomerById(rows[0].id);
    }
  } catch (_) { return fail(); }
  if (!customer) return fail();
  if (req.session) {
    req.session.isolatedCustomerId = Number(customer.id);
    req.session.isolatedCustomerExp = Date.now() + 15 * 60 * 1000;
  }
  return res.redirect('/isolated');
});
app.get('/isolated', _isolatedLimiter, async (req, res) => {
  try {
    const settings = getSettingsWithCache();
    
    // 1. Identifikasi pelanggan: sesi login atau sesi hasil POST
    // /isolated saja. Query ?q= tidak pernah dicari (URL/log).
    let customer = null;
    const searchQuery = '';
    let isolatedError = String(req.query.err || '').trim() ||
      ((req.query.q || req.query.lookup || req.query.cid || req.query.phone)
        ? 'Pencarian tagihan memakai form di halaman ini. Masukkan potongan nomor WhatsApp atau username PPPoE persis.'
        : '');
    const hasLoginSession = Boolean(req.session && req.session.phone &&
      sessionCredentialOk(req.session, 'customer'));
    const hasIsolatedSession = Boolean(req.session &&
      Number(req.session.isolatedCustomerId) > 0 &&
      Number(req.session.isolatedCustomerExp || 0) > Date.now());
    if (hasLoginSession) {
      customer = customerSvc.getCustomerById(req.session.customerId) || null;
    }
    if (!customer && hasIsolatedSession) {
      customer = customerSvc.getCustomerById(
        Number(req.session.isolatedCustomerId)) || null;
    }

    // IP BUKAN bukti tunggal kepemilikan: NAT bersama, IP statis
    // berpindah, dan header proxy bisa menunjuk pelanggan lain.
    // Kecocokan IP hanya memberi petunjuk bahwa perangkat berada
    // di jaringan GobesNet; tagihan/token hanya tampil sesudah
    // bukti kedua lewat form POST (potongan nomor/username) atau
    // sesi login. Guard sama dengan /isolated/status: sesi ada
    // tetapi pelanggan tidak ketemu tidak jatuh ke IP.
    let clientIp = '';
    let ipHint = false;
    if (!customer && !hasLoginSession && !hasIsolatedSession) {
      clientIp = effectiveClientIp(req).replace(/^::ffff:/, '').trim();
      if (clientIp) {
        const allCustomers = customerSvc.getAllCustomers();
        ipHint = allCustomers.some(c =>
          (c.static_ip && String(c.static_ip).trim() === clientIp) ||
          (c.pppoe_remote_address && String(c.pppoe_remote_address).trim() === clientIp));
      }
    }
    
    if (ipHint && !isolatedError) {
      isolatedError = 'Perangkat terdeteksi dari jaringan GobesNet. Masukkan potongan nomor WhatsApp (minimal 9 digit terakhir) atau username PPPoE persis untuk menampilkan tagihan.';
    }

    // Check unpaid invoices
    let invoicesWithTokens = [];
    if (customer) {
      const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(customer.id);
      if (unpaidInvoices && unpaidInvoices.length > 0) {
        const paymentSvcToken = require('./services/paymentService');
        invoicesWithTokens = unpaidInvoices.map(inv => ({
          ...inv,
          publicToken: paymentSvcToken.signPublicToken({
            invoiceId: inv.id,
            customerId: inv.customer_id,
            exp: Date.now() + 60 * 60 * 1000  // 60 minutes
          }, settings)
        }));
      }
    }
    
    // If customer is found, active, and has no unpaid invoices, redirect to dashboard
    if (customer && String(customer.status || '').trim().toLowerCase() === 'active' && invoicesWithTokens.length === 0) {
      return res.redirect('/customer/dashboard');
    }
    
    // Resolve active gateway
    const paymentSvc = require('./services/paymentService');
    const sampleAmount = invoicesWithTokens[0] ? invoicesWithTokens[0].amount : 50000;
    const activeGateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, sampleAmount);

    res.render('isolated', {
      company: settings.company_header || 'My ISP',
      adminPhone: settings.company_phone || settings.company_whatsapp || '',
      address: settings.company_address || '',
      customer: customer || null,
      invoices: invoicesWithTokens,
      searchQuery,
      isolatedError,
      clientIp,
      activeGateway,
      settings,
      hasUnpaidInvoices: invoicesWithTokens.length > 0,
      ipHint
    });
  } catch (err) {
    logger.error(`[ISOLATED] Error: ${err.message}`);
    const settings = getSettingsWithCache();
    res.render('isolated', {
      company: settings.company_header || 'My ISP',
      adminPhone: settings.company_phone || '',
      address: settings.company_address || '',
      customer: null,
      invoices: [],
      searchQuery: '',
      isolatedError: '',
      clientIp: '',
      activeGateway: null,
      settings,
      hasUnpaidInvoices: false,
      ipHint: false
    });
  }
});

// GET /isolated/status - untuk polling status pelanggan real-time
app.get('/isolated/status', (req, res) => {
  try {
    let customer = null;
    // Tanpa lookup query (nomor/username tidak masuk URL): hanya
    // sesi login atau sesi hasil POST /isolated.
    if (req.session && Number(req.session.isolatedCustomerId) > 0 &&
        Number(req.session.isolatedCustomerExp || 0) > Date.now()) {
      customer = customerSvc.getCustomerById(
        Number(req.session.isolatedCustomerId)) || null;
    }
    const hasLoginSession = Boolean(req.session && req.session.phone &&
      sessionCredentialOk(req.session, 'customer'));
    if (!customer && hasLoginSession) {
      customer = customerSvc.getCustomerById(req.session.customerId) || null;
    }
    // IP saja tidak mengidentifikasi pelanggan di status polling
    // (sama dengan halaman /isolated): tanpa sesi login/isolir,
    // jawab unknown tanpa nama/ID/jumlah tagihan siapa pun. Sesi
    // ada tetapi pelanggan tidak ketemu tidak jatuh ke pelanggan
    // lain di IP/NAT yang sama.

    if (!customer) {
      return res.json({ 
        status: 'unknown',
        unpaid_count: 0,
        message: 'Pelanggan tidak ditemukan'
      });
    }
    
    const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(customer.id);
    // Bersih hanya bila aktif DAN tidak ada tunggakan (sama dengan
    // guard redirect halaman /isolated).
    const isClean = String(customer.status || '').trim().toLowerCase() === 'active' && unpaidInvoices.length === 0;

    res.json({
      status: isClean ? 'active'
        : (unpaidInvoices.length > 0 ? 'unpaid' : String(customer.status || 'unknown')),
      customer_status: customer.status,
      is_clean: isClean,
      unpaid_count: unpaidInvoices.length,
      customer_id: customer.id,
      customer_name: customer.name,
      message: isClean
        ? 'Layanan aktif, pembayaran telah selesai'
        : (unpaidInvoices.length > 0
          ? `Tersisa ${unpaidInvoices.length} tagihan belum dibayar`
          : 'Layanan belum aktif. Hubungi admin Gobes Net.')
    });
  } catch (e) {
    logger.error(`[ISOLATED-STATUS] Error: ${e.message}`);
    res.status(500).json({ error: 'Server error', status: 'error' });
  }
});

// POST /isolated/quick-qris/:invoiceId - Generate / fetch Quick QRIS transaction
app.post('/isolated/quick-qris/:invoiceId', async (req, res) => {
  try {
    const settings = getSettingsWithCache();
    const token = req.body.token || req.query.t;
    const paymentSvcToken = require('./services/paymentService');
    const payload = paymentSvcToken.verifyPublicToken(token, settings);

    if (!payload || String(payload.invoiceId) !== String(req.params.invoiceId)) {
      return res.status(401).json({ success: false, message: 'Token pembayaran tidak valid atau sudah kadaluarsa. Silakan refresh halaman.' });
    }
    
    const inv = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!inv) return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });
    if (Number(payload.customerId) !== Number(inv.customer_id)) {
      return res.status(401).json({ success: false, message: 'Token pembayaran tidak valid atau sudah kadaluarsa. Silakan refresh halaman.' });
    }
    if (moneyPolicy.isPaidInvoiceStatus(inv.status)) return res.json({ success: false, paid: true, message: 'Tagihan ini sudah lunas!' });
    const invGuard = moneyPolicy.invoicePayableGuard(inv);
    if (!invGuard.ok) return res.json({ success: false, message: invGuard.error });
    
    const cust = customerSvc.getCustomerById(inv.customer_id);
    if (!cust) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const paymentSvc = require('./services/paymentService');
    const gateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, inv.amount);
    if (!gateway) {
      return res.status(400).json({ success: false, message: 'Metode pembayaran QRIS belum dikonfigurasi di server.' });
    }
    // Gateway per-invoice + reuse link aktif wajib basis
    // bayar-dulu tunggal; gabungan/di luar basis ditolak jujur.
    if (gateway !== 'qris_static') {
      const basisGuard = uniqueCodeService.gatewayInvoiceBasisGuard(inv.id);
      if (!basisGuard.ok) {
        return res.status(409).json({ success: false,
          code: 'BASIS_BAYAR_DULU', message: basisGuard.message });
      }
    }

    const protocol = effectiveProtocol(req);
    const host = req.get('host');
    const appUrl = settings.app_url || `${protocol}://${host}`;
    const QRCode = require('qrcode');
    const periodText = moneyPolicy.periodLabel(inv.period_month, inv.period_year);

    // 1. QRIS STATIS (LOKAL)
    if (gateway === 'qris_static') {
      const customerPortalRouter = require('./routes/customerPortal');
      let uniqueCode = inv.qris_unique_code || 0;
      let amountUnique = inv.qris_amount_unique || inv.amount;
      
      if (typeof customerPortalRouter.ensureInvoiceQrisUnique === 'function') {
        const ensured = customerPortalRouter.ensureInvoiceQrisUnique(inv, false);
        if (ensured) {
          uniqueCode = ensured.uniqueCode;
          amountUnique = ensured.amountUnique;
        }
      }

      let qrDataUrl = '';
      if (typeof customerPortalRouter.getStaticQrisQrUrlForAmount === 'function') {
        qrDataUrl = await customerPortalRouter.getStaticQrisQrUrlForAmount(settings, amountUnique);
      }
      if (!qrDataUrl) {
        return res.status(409).json({ success: false, message: 'QRIS tagihan belum terbaca; jangan bayar dulu, hubungi admin.' });
      }

      return res.json({
        success: true,
        gateway: 'qris_static',
        gatewayName: 'QRIS',
        invoiceId: inv.id,
        amount: amountUnique,
        nominalAsli: inv.amount,
        uniqueCode: uniqueCode,
        qrDataUrl: qrDataUrl,
        periodText,
        customerName: cust.name,
        helpText: 'Pastikan mentransfer sesuai nominal tepat (termasuk kode unik) agar pembayaran langsung terdeteksi.'
      });
    }

    // Audit32: reuse link aktif gateway+method sama belum kedaluwarsa.
    if (inv.payment_link && inv.payment_gateway === gateway &&
        (!inv.payment_method || String(inv.payment_method).toUpperCase() === 'QRIS') &&
        inv.payment_expires_at && new Date(inv.payment_expires_at).getTime() > Date.now()) {
      return res.json({ success: true, gateway, invoiceId: inv.id, amount: inv.amount,
        checkoutUrl: inv.payment_link, reference: inv.payment_reference || '',
        periodText, customerName: cust.name, reused: true,
        helpText: 'Link pembayaran aktif yang sama dipakai ulang.' });
    }
    // Audit35 F1: klaim link hanya di wrapper paymentService.
    // 2. TRIPAY
    if (gateway === 'tripay') {
      const result = await paymentSvc.createTripayTransaction(inv, cust, 'QRIS', appUrl, {
        callbackPath: '/customer/payment/callback',
        returnPath: '/isolated'
      });

      let qrDataUrl = '';
      if (result.payload?.qr_string) {
        qrDataUrl = await QRCode.toDataURL(result.payload.qr_string, { errorCorrectionLevel: 'M', margin: 1, width: 340 });
      } else if (result.payload?.qr_url) {
        qrDataUrl = result.payload.qr_url;
      }

      const updtripay = billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'tripay', method: 'QRIS',
        order_id: result.order_id, link: result.link,
        reference: result.reference, payload: result.payload,
        expires_at: paymentSvc.resolvePaymentExpiresAt('tripay', result)
      });
      if (!updtripay || updtripay.changes !== 1) {
        try { require('./services/moneyAudit34Service').recordLinkSaveFailure(db, {
          entityType: 'invoice', entityId: inv.id, gateway: 'tripay', method: 'QRIS',
          orderId: result.order_id, amount: inv.amount, error: 'updatePaymentInfo tidak berubah' }); } catch (_) {}
        return res.status(409).json({ success: false, message: 'Tagihan berubah; link baru masuk review, jangan dibayar.' });
      }

      return res.json({
        success: true,
        gateway: 'tripay',
        gatewayName: 'Tripay QRIS',
        invoiceId: inv.id,
        amount: inv.amount,
        checkoutUrl: result.link,
        qrDataUrl: qrDataUrl,
        reference: result.reference,
        periodText,
        customerName: cust.name,
        helpText: 'Scan kode QRIS di atas dengan m-Banking (BCA, BRI, Mandiri, dll) atau E-Wallet (DANA, OVO, GoPay, ShopeePay).'
      });
    }

    // 3. MIDTRANS
    if (gateway === 'midtrans') {
      const result = await paymentSvc.createMidtransTransaction(inv, cust, 'QRIS', appUrl, {
        callbackPath: '/customer/payment/callback',
        returnPath: '/isolated'
      });

      const updmidtrans = billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'midtrans', method: 'QRIS',
        order_id: result.order_id, link: result.link,
        reference: result.reference, payload: result.payload,
        expires_at: paymentSvc.resolvePaymentExpiresAt('midtrans', result)
      });
      if (!updmidtrans || updmidtrans.changes !== 1)
        return res.status(409).json({ success: false, message: 'Tagihan berubah; link baru masuk review, jangan dibayar.' });

      return res.json({
        success: true,
        gateway: 'midtrans',
        gatewayName: 'Midtrans QRIS',
        invoiceId: inv.id,
        amount: inv.amount,
        checkoutUrl: result.link,
        reference: result.reference,
        periodText,
        customerName: cust.name,
        helpText: 'Buka link checkout Midtrans untuk menyelesaikan pembayaran via QRIS / GoPay.'
      });
    }

    // 4. DUITKU
    if (gateway === 'duitku') {
      const result = await paymentSvc.createDuitkuTransaction(inv, cust, 'QRIS', appUrl, {
        callbackPath: '/customer/payment/callback',
        returnPath: '/isolated'
      });

      let qrDataUrl = '';
      if (result.payload?.qrCode) {
        qrDataUrl = await QRCode.toDataURL(result.payload.qrCode, { errorCorrectionLevel: 'M', margin: 1, width: 340 });
      }

      const updduitku = billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'duitku', method: 'QRIS',
        order_id: result.order_id, link: result.link,
        reference: result.reference, payload: result.payload,
        expires_at: paymentSvc.resolvePaymentExpiresAt('duitku', result)
      });
      if (!updduitku || updduitku.changes !== 1)
        return res.status(409).json({ success: false, message: 'Tagihan berubah; link baru masuk review, jangan dibayar.' });

      return res.json({
        success: true,
        gateway: 'duitku',
        gatewayName: 'Duitku QRIS',
        invoiceId: inv.id,
        amount: inv.amount,
        checkoutUrl: result.link,
        qrDataUrl: qrDataUrl,
        periodText,
        customerName: cust.name,
        helpText: 'Scan QRIS di atas melalui m-Banking atau aplikasi E-Wallet Anda.'
      });
    }

    // 5. XENDIT
    if (gateway === 'xendit') {
      const result = await paymentSvc.createXenditTransaction(inv, cust, 'xendit', appUrl, {
        callbackPath: '/customer/payment/callback',
        returnPath: '/isolated'
      });

      const updxendit = billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'xendit', method: 'QRIS', order_id: result.order_id,
        link: result.link, reference: result.reference, payload: result.payload,
        expires_at: paymentSvc.resolvePaymentExpiresAt('xendit', result) });
      if (!updxendit || updxendit.changes !== 1) {
        try { require('./services/moneyAudit34Service').recordLinkSaveFailure(db, {
          entityType: 'invoice', entityId: inv.id, gateway: 'xendit', method: 'QRIS',
          orderId: result.order_id, amount: inv.amount, error: 'updatePaymentInfo tidak berubah' }); } catch (_) {}
        return res.status(409).json({ success: false, message: 'Tagihan berubah; link baru masuk review, jangan dibayar.' });
      }

      return res.json({
        success: true,
        gateway: 'xendit',
        gatewayName: 'Xendit Invoice',
        invoiceId: inv.id,
        amount: inv.amount,
        checkoutUrl: result.link,
        periodText,
        customerName: cust.name,
        helpText: 'Klik tombol bayar untuk membuka halaman pembayaran resmi Xendit.'
      });
    }

    return res.status(400).json({ success: false, message: 'Gateway ' + gateway + ' belum didukung untuk Quick QRIS.' });
  } catch (err) {
    logger.error(`[QuickQRIS] Error: ${err.message}`);
    res.status(500).json({ success: false, message: err.message || 'Gagal memproses pembayaran QRIS' });
  }
});

// HELPER FUNCTION: Get active payment channels
function getActivePaymentChannelsForIsolated(settings) {
  const channels = [];
  
  const paymentSvc = require('./services/paymentService');
  // QRIS Static
  if (paymentSvc.isGatewayConfigured(settings, 'qris_static')) {
    channels.push({
      code: 'QRIS_STATIC',
      name: '🟦 QRIS Statis (Instant)',
      enabled: true
    });
  }
  
  // Tripay
  if (paymentSvc.isGatewayConfigured(settings, 'tripay')) {
    channels.push({
      code: 'TRIPAY',
      name: '💳 Transfer Bank / E-Wallet (Tripay)',
      enabled: true
    });
  }
  
  // Midtrans
  if (paymentSvc.isGatewayConfigured(settings, 'midtrans')) {
    channels.push({
      code: 'MIDTRANS',
      name: '💳 Midtrans Snap',
      enabled: true
    });
  }
  
  // Xendit
  if (paymentSvc.isGatewayConfigured(settings, 'xendit')) {
    channels.push({
      code: 'XENDIT',
      name: '💳 Xendit',
      enabled: true
    });
  }
  
  return channels.length > 0 ? channels : [
    { code: 'QRIS_STATIC', name: '🟦 QRIS Statis', enabled: false }
  ];
}

// Tambahkan view engine dan static
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
});
app.get('/admin/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.send({
    name: 'GobesNet Billing Admin',
    short_name: 'GobesNet',
    start_url: '/admin/settings?source=pwa',
    scope: '/admin/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#0f172a',
    theme_color: '#0f172a',
    icons: [
      { src: '/img/logo-gn.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/img/pwa-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
      { src: '/img/pwa-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/img/pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
    ]
  });
});
// Security Guard: Restrict access to /uploads directory strictly to whitelisted asset formats
app.use('/uploads', (req, res, next) => {
  const allowedExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.svg'];
  const ext = path.extname(req.path).toLowerCase();
  if (req.path !== '/' && !allowedExtensions.includes(ext)) {
    logger.warn(`[Security Alert] Blocked attempt to access non-whitelisted upload file: "${req.path}" from IP ${req.ip}`);
    return res.status(403).send('Forbidden: Access denied to this file type.');
  }
  if (ext === '.svg') {
    // SVG unggahan/restore bisa memuat script: sajikan tersandbox
    // agar navigasi langsung tidak menjalankan script se-origin,
    // tetap tampil sebagai gambar di halaman.
    const safeName = path.basename(req.path).replace(/[^A-Za-z0-9._-]/g, '_');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  next();
});

// File statis privacy.html/terms.html lama tidak boleh menimpa versi dinamis
// (kontak perusahaan dari settings). Arahkan ke route dinamis di bawah.
app.get(['/privacy.html', '/privacy-policy.html', '/kebijakan-privasi.html'], (req, res) => res.redirect(302, '/privacy-policy'));
app.get(['/terms.html', '/terms-of-service.html'], (req, res) => res.redirect(302, '/terms-of-service'));
// Aset berversi (?v=...) boleh di-cache lama: URL berubah tiap update, jadi
// refresh tidak perlu memuat ulang CSS/JS/gambar (penyebab blank sesaat).
// Aset tanpa versi tetap revalidasi seperti semula agar tidak basi.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    const url = res.req && res.req.originalUrl ? res.req.originalUrl : '';
    if (/[?&]v=/.test(url) && /\.(css|js|png|jpe?g|svg|ico|webp|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }
}));

// Route: Kebijakan Privasi (Privacy Policy) untuk Google Play Store
app.get(['/privacy-policy', '/privacy', '/kebijakan-privasi'], (req, res) => {
  const settings = getSettingsWithCache() || {};
  res.render('privacy', {
    settings,
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    isLoggedIn: !!(req.session && req.session.phone &&
      sessionCredentialOk(req.session, 'customer'))
  });
});

// Route: Syarat & Ketentuan (Terms of Service / TOS) untuk Google Play Store & Pelanggan
app.get(['/terms-of-service', '/terms', '/tos', '/syarat-ketentuan'], (req, res) => {
  const settings = getSettingsWithCache() || {};
  res.render('tos', {
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    settings,
    isLoggedIn: !!(req.session && req.session.phone &&
      sessionCredentialOk(req.session, 'customer'))
  });
});


// APK rilis dipecah base64 teks di docs/apk/ (upload biner GitHub
// ditolak jalur snapshot). Server merakit kembali + verifikasi
// sha256 sebelum menyajikan, agar update online dalam aplikasi
// jalan tanpa Imam download/instal manual.
function assembleApkFromChunks(metaName) {
  try {
    const metaPath = path.join(__dirname, 'docs', 'apk', metaName + '.json');
    if (!fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const outDir = path.join(__dirname, 'public', 'downloads');
    const outPath = path.join(outDir, path.basename(meta.file));
    const crypto = require('crypto');
    if (fs.existsSync(outPath) &&
        crypto.createHash('sha256').update(fs.readFileSync(outPath)).digest('hex') === meta.sha256) {
      return outPath;
    }
    let b64 = '';
    for (let i = 1; i <= meta.parts; i++) {
      const part = path.join(__dirname, 'docs', 'apk',
        `${metaName}.b64.${String(i).padStart(2, '0')}.txt`);
      if (!fs.existsSync(part)) return null;
      b64 += fs.readFileSync(part, 'utf8').trim();
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length !== meta.size) return null;
    if (crypto.createHash('sha256').update(buf).digest('hex') !== meta.sha256) return null;
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outPath, buf);
    return outPath;
  } catch (_) { return null; }
}
function latestChunkMeta(prefix) {
  try {
    const dir = path.join(__dirname, 'docs', 'apk');
    const metas = fs.readdirSync(dir)
      .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
      .sort((a, b) => (parseInt(b.match(/v(\d+)/)[1], 10) - parseInt(a.match(/v(\d+)/)[1], 10)));
    return metas.length ? metas[0].replace(/\.json$/, '') : null;
  } catch (_) { return null; }
}

// Route download APK Android Pelanggan & Admin
function serveBillingApk(req, res) {
  const dlDir = path.join(__dirname, 'public', 'downloads');
  let versioned = [];
  try {
    versioned = fs.readdirSync(dlDir)
      .filter(f => /^GobesNet-Billing-v\d+\.apk$/i.test(f))
      .sort((a, b) => parseInt(b.match(/v(\d+)/i)[1], 10) - parseInt(a.match(/v(\d+)/i)[1], 10))
      .map(f => path.join(dlDir, f));
  } catch (_) {}
  const chunkMeta = latestChunkMeta('gobesnet-billing-v');
  const assembled = chunkMeta ? assembleApkFromChunks(chunkMeta) : null;
  const candidates = [
    ...(assembled ? [assembled] : []),
    ...versioned,
    path.join(dlDir, 'gobesnet-billing.apk'),
    path.join(__dirname, 'gobesnet-billing.apk'),
    path.join(dlDir, 'GobesNetCustomer.apk'),
    path.join(__dirname, 'GobesNetCustomer.apk')
  ];

  // Pengaman update online: hanya sajikan APK yang sha256-nya sama
  // persis public/app-version.json. Chunk/file lama (v153) tidak boleh
  // terkirim saat app-version sudah v154 — penyebab gagal sha256 di HP.
  let expectedSha = null;
  try {
    const av = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'app-version.json'), 'utf8'));
    expectedSha = String((av.data && av.data.sha256) || av.sha256 || '').toLowerCase() || null;
  } catch (_) {}
  if (!expectedSha || !/^[a-f0-9]{64}$/.test(expectedSha)) {
    return res.status(503).json({ success: false,
      message: 'Data versi APK belum terbaca utuh; unduhan update ditolak.' });
  }
  const crypto = require('crypto');
  const targetPath = candidates.find(p => {
    if (!fs.existsSync(p)) return false;
    try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') === expectedSha; }
    catch (_) { return false; }
  });

  if (targetPath) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Cache-Control', 'no-store');
    return res.download(targetPath, 'gobesnet-billing.apk');
  }

  return res.status(404).json({
    success: false,
    message: 'APK GobesNet Billing belum dirilis. Source Android tersedia di folder android-app dan harus dibangun serta ditandatangani dengan keystore GobesNet sebelum dibagikan.'
  });
}
app.get(['/download/app', '/download/apk', '/downloads/gobesnet-billing.apk', '/download/gobesnet-billing.apk', '/downloads/GobesNetCustomer.apk', '/download/GobesNetCustomer.apk'], serveBillingApk);
// Nama berversi dari API (/downloads/GobesNet-Billing-vNNN.apk) dan alias
// /apk/... WAJIB merakit chunk juga. Dulu hanya static: unduhan pertama
// sesudah update server 404 karena file rakitan belum ada (Imam v162).
app.get(['/downloads/:apkFile', '/apk/:apkFile'], (req, res, next) => {
  const name = String(req.params.apkFile || '');
  if (!/^GobesNet-Billing-v\d+\.apk$/i.test(name) && !/^GobesNet-v\d+\.apk$/i.test(name)) return next();
  return serveBillingApk(req, res);
});

// Route download APK Android TV / STB (NOC Display) — disebut di android-tv-noc/README.md.
// Terpisah dari /download/app yang khusus APK Billing pelanggan & admin.
app.get(['/download/noc-tv.apk', '/downloads/noc-tv.apk', '/download/gobesnet-noc-tv.apk', '/downloads/gobesnet-noc-tv.apk', '/download/gobesnet-noc-tv-v1.0.0.apk', '/gobesnet-noc-tv-v1.0.0.apk'], (req, res) => {
  const dlDir = path.join(__dirname, 'public', 'downloads');
  let versioned = [];
  try {
    versioned = fs.readdirSync(dlDir)
      .filter(f => /^GobesNet-NOC-TV-v\d+\.apk$/i.test(f))
      .sort((a, b) => parseInt(b.match(/v(\d+)/i)[1], 10) - parseInt(a.match(/v(\d+)/i)[1], 10))
      .map(f => path.join(dlDir, f));
  } catch (_) {}
  const chunkMeta = latestChunkMeta('gobesnet-noc-tv-v');
  const assembled = chunkMeta ? assembleApkFromChunks(chunkMeta) : null;
  const candidates = [
    ...(assembled ? [assembled] : []),
    ...versioned,
    path.join(__dirname, 'public', 'downloads', 'gobesnet-noc-tv.apk'),
    path.join(__dirname, 'public', 'downloads', 'noc-tv.apk'),
    path.join(__dirname, 'public', 'downloads', 'gobesnet-noc-tv-v1.0.0.apk'),
    path.join(__dirname, 'public', 'gobesnet-noc-tv-v1.0.0.apk'),
    path.join(__dirname, 'gobesnet-noc-tv.apk'),
    path.join(__dirname, 'gobesnet-noc-tv-v1.0.0.apk')
  ];

  const targetPath = candidates.find(p => fs.existsSync(p));

  if (targetPath) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    return res.download(targetPath, path.basename(targetPath));
  }

  return res.status(404).json({
    success: false,
    message: 'APK GobesNet NOC TV belum di-upload ke server. Silakan upload file gobesnet-noc-tv.apk ke folder public/downloads/ di server (source Android TV tersedia di folder android-tv-noc dan harus dibangun serta ditandatangani sebelum dibagikan).'
  });
});

app.get('/uploads/qris/:filename', async (req, res) => {
  const wantsHtml = () => String(req.get('accept') || '').toLowerCase().includes('text/html');
  const sendPretty = (status, title, detail) => {
    if (!wantsHtml()) return res.status(status).send(title);
    const baseUrl = String(getSetting('app_url', '') || `${effectiveProtocol(req)}://${req.get('host')}`).replace(/\/+$/, '');
    const loginLink = `${baseUrl}/customer/login`;
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(status).send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,Segoe UI,Arial; margin:0; background:#0b1220; color:#e5e7eb} .wrap{max-width:520px;margin:0 auto;padding:24px} .card{background:#0f172a;border:1px solid rgba(148,163,184,.18);border-radius:14px;padding:18px} h1{font-size:18px;margin:0 0 8px} p{margin:0 0 12px;color:#cbd5e1;line-height:1.45} a{display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 14px;border-radius:10px}</style></head><body><div class="wrap"><div class="card"><h1>${title}</h1><p>${detail || ''}</p><a href="${loginLink}">Buka Portal Pelanggan</a></div></div></body></html>`);
  };
  try {
    const filename = String(req.params.filename || '');
    const safeName = path.basename(filename);
    if (!safeName || safeName !== filename) return sendPretty(404, 'QRIS tidak ditemukan', 'Link QRIS tidak valid.');
    if (!require('./services/paymentService').isGatewayConfigured(getSettingsWithCache(), 'qris_static')) {
      return sendPretty(404, 'QRIS tidak ditemukan', 'QRIS statis sedang tidak aktif.');
    }

    const filePath = path.join(__dirname, 'public', 'uploads', 'qris', safeName);
    try {
      await fs.promises.access(filePath, fs.constants.R_OK);
      return res.sendFile(filePath);
    } catch {}

    const settings = getSettingsWithCache();
    const payload = normalizeQrisPayload(String(settings?.qris_static_payload || ''));
    if (payload) {
      const png = await QRCode.toBuffer(payload, { errorCorrectionLevel: 'M', margin: 1, width: 420, type: 'png' });
      const img = await Jimp.read(png);
      const jpg = await img.getBuffer('image/jpeg');
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'no-store');
      return res.status(200).send(jpg);
    }

    const url = String(settings?.qris_static_qr_url || '').trim();
    if (url && !url.endsWith(`/uploads/qris/${safeName}`)) return res.redirect(url);
    return sendPretty(404, 'QRIS tidak ditemukan', 'Gambar QRIS upload tidak tersedia. Silakan gunakan link QRIS terbaru dari portal pelanggan.');
  } catch {
    return sendPretty(404, 'QRIS tidak ditemukan', 'Gagal memuat QRIS.');
  }
});

app.get('/qris/static.jpg', async (req, res) => {
  const wantsHtml = () => String(req.get('accept') || '').toLowerCase().includes('text/html');
  const sendPretty = (status, title, detail) => {
    if (!wantsHtml()) return res.status(status).send(title);
    const baseUrl = String(getSetting('app_url', '') || `${effectiveProtocol(req)}://${req.get('host')}`).replace(/\/+$/, '');
    const loginLink = `${baseUrl}/customer/login`;
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(status).send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,Segoe UI,Arial; margin:0; background:#0b1220; color:#e5e7eb} .wrap{max-width:520px;margin:0 auto;padding:24px} .card{background:#0f172a;border:1px solid rgba(148,163,184,.18);border-radius:14px;padding:18px} h1{font-size:18px;margin:0 0 8px} p{margin:0 0 12px;color:#cbd5e1;line-height:1.45} a{display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 14px;border-radius:10px}</style></head><body><div class="wrap"><div class="card"><h1>${title}</h1><p>${detail || ''}</p><a href="${loginLink}">Buka Portal Pelanggan</a></div></div></body></html>`);
  };
  try {
    // QRIS pembayaran WiFi pelanggan: nominal persis permintaan, TANPA
    // batas minimum donasi. Payload hanya dari qris_static_payload.
    const amount = Math.max(0, Math.floor(Number(req.query.amount || 0) || 0));
    const settings = getSettingsWithCache();
    if (!require('./services/paymentService').isGatewayConfigured(settings, 'qris_static')) {
      return sendPretty(404, 'QRIS tidak ditemukan', 'QRIS statis sedang tidak aktif.');
    }
    const qrisUtil = require('./utils/qrisUtil');
    let payload = qrisUtil.normalizeQrisPayload(String(settings?.qris_static_payload || ''));

    // If payload not in settings, try decode from uploaded QR file
    if (!payload && settings?.qris_static_qr_url) {
      const url = String(settings.qris_static_qr_url);
      const match = url.match(/^\/uploads\/qris\/([^/?#]+)$/i);
      if (match && match[1]) {
        const safeName = path.basename(match[1]);
        const filePath = path.join(__dirname, 'public', 'uploads', 'qris', safeName);
        try {
          const buf = await fs.promises.readFile(filePath);
          payload = await qrisUtil.decodeQrisPayloadFromBuffer(buf);
        } catch {}
      }
    }

    if (payload) {
      if (amount > 0) {
        const jpg = await qrisUtil.buildDynamicQrisJpgBuffer(payload, amount);
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'no-store');
        return res.status(200).send(jpg);
      } else {
        const png = await QRCode.toBuffer(payload, { errorCorrectionLevel: 'M', margin: 1, width: 420, type: 'png' });
        const img = await Jimp.read(png);
        const jpg = await img.getBuffer('image/jpeg');
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'no-store');
        return res.status(200).send(jpg);
      }
    }

    // Fallback if static image file exists
    const url = String(settings?.qris_static_qr_url || '').trim();
    if (url) {
      const match = url.match(/^\/uploads\/qris\/([^/?#]+)$/i);
      if (match && match[1]) {
        const safeName = path.basename(match[1]);
        const filePath = path.join(__dirname, 'public', 'uploads', 'qris', safeName);
        try {
          await fs.promises.access(filePath, fs.constants.R_OK);
          return res.sendFile(filePath);
        } catch {}
      }
      return res.redirect(url);
    }

    return sendPretty(404, 'QRIS tidak ditemukan', 'QRIS belum diatur oleh admin atau payload QRIS tidak valid.');
  } catch (e) {
    logger.error(`[QRIS /qris/static.jpg] Error: ${e.message}`);
    return sendPretty(404, 'QRIS tidak ditemukan', 'Gagal memproses QRIS: ' + e.message);
  }
});

app.get('/broadcast', (req, res) => {
  res.redirect('/admin/whatsapp/broadcast');
});


// QR donasi Gobes Net terpisah dari QRIS billing/pelanggan. Bawaan memakai
// QRIS Imam (config/donationQris.js); payload/URL khusus admin mengalahkan
// bawaan, dan Nonaktif eksplisit ('disabled') mematikan QR donasi saja.
function getDonationQrisConfig(settings) {
  return resolveDonationQrisConfig(settings);
}

app.get('/donasi/qris.jpg', async (req, res) => {
  try {
    const settings = getSettingsWithCache();
    const cfg = getDonationQrisConfig(settings);
    if (!cfg.configured) return res.status(404).send('QR donasi Gobes Net sedang dinonaktifkan');
    const requestedAmount = Math.max(0, Math.floor(Number(req.query.amount || 0) || 0));
    const amount = requestedAmount > 0
      ? Math.max(DONATION_QRIS.minimumIdr, requestedAmount)
      : 0;
    if (cfg.payload) {
      const qrisUtil = require('./utils/qrisUtil');
      if (amount > 0) {
        const merchant = cfg.source === 'builtin'
        ? cfg
        : qrisUtil.extractMerchantInfo(cfg.payload);
      const jpg = await qrisUtil.buildDynamicQrisJpgBuffer(cfg.payload, amount, {
        merchantName: merchant.merchantName || cfg.merchantName,
        merchantCity: merchant.merchantCity || cfg.merchantCity,
        nmid: merchant.nmid || cfg.nmid,
        amountLabel: 'TOTAL DONASI PREMIUM LIFETIME'
      });
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'no-store');
        return res.status(200).send(jpg);
      }
      const png = await QRCode.toBuffer(cfg.payload, { errorCorrectionLevel: 'M', margin: 1, width: 420, type: 'png' });
      const img = await Jimp.read(png);
      const jpg = await img.getBuffer('image/jpeg');
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'no-store');
      return res.status(200).send(jpg);
    }
    return res.redirect(cfg.url);
  } catch (e) {
    logger.error(`[Donasi QR] Error: ${e.message}`);
    return res.status(404).send('QR donasi Gobes Net sedang dinonaktifkan');
  }
});

// Donasi publik: batas nominal, rate limit per IP, dan cap order
// pending per nomor agar kode unik/antrean tidak dibanjiri spam.
const DONATION_MAX_IDR = 10000000;
const DONATION_PENDING_MAX_PER_PHONE = 3;
const donationRateHits = new Map();
function donationRateLimiter(req, res, next) {
  // Dua bucket sekaligus (audit16): peer+IP efektif (bucket lama,
  // tidak dilonggarkan oleh ganti nomor) DAN peer+akun nomor/order
  // (satu nomor tidak bisa dibanjiri dari banyak IP). Keduanya
  // harus lolos; hit dicatat ke keduanya.
  const peer = peerIp(req) || 'unknown';
  const account = String(req.body?.phone || req.body?.donor_phone ||
    req.body?.whatsapp || req.body?.orderId || req.body?.order_id || '')
    .replace(/\D/g, '').slice(-15);
  const keys = [`ip:${peer}|${effectiveClientIp(req) || 'unknown'}`];
  if (account) keys.push(`acct:${peer}|${account}`);
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const buckets = keys.map((key) => ({
    key,
    hits: (donationRateHits.get(key) || []).filter((t) => now - t < windowMs),
  }));
  if (buckets.some((b) => b.hits.length >= 10)) {
    return res.status(429).json({ success: false,
      message: 'Terlalu banyak permintaan donasi dari perangkat ini. Coba lagi beberapa menit lagi.' });
  }
  for (const b of buckets) {
    b.hits.push(now);
    donationRateHits.set(b.key, b.hits);
  }
  if (donationRateHits.size > 5000) {
    for (const [k, v] of donationRateHits) {
      if (!v.length || now - v[v.length - 1] >= windowMs) donationRateHits.delete(k);
    }
  }
  return next();
}
function parseDonationAmount(raw) {
  if (raw === undefined || raw === null || raw === '') return DONATION_QRIS.minimumIdr;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < DONATION_QRIS.minimumIdr || n > DONATION_MAX_IDR) return null;
  return n;
}
function normalizeDonorPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return /^62\d{8,13}$/.test(d) ? d : '';
}

// Helper: Ensure unique nominal for donation order
function ensureDonationOrderQrisUnique(baseAmount, donorPhone, donorName, notes) {
  const base = Math.max(DONATION_QRIS.minimumIdr, Math.floor(Number(baseAmount) || DONATION_QRIS.minimumIdr));
  try { uniqueCodeService.cleanupExpiredPendingOrders(); } catch (_) {}
  const existing = db.prepare(`SELECT id, qris_unique_code, qris_amount_unique FROM public_donation_orders
    WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND donor_phone=? AND amount=? AND COALESCE(notes,'')=? ORDER BY id DESC LIMIT 1`)
    .get(donorPhone, base, notes || '');
  if (existing) return { orderId: existing.id, uniqueCode: existing.qris_unique_code, amountUnique: existing.qris_amount_unique, baseAmount: base, reused: true };
  const pendingCount = Number(db.prepare(
    "SELECT COUNT(*) AS c FROM public_donation_orders WHERE LOWER(TRIM(COALESCE(status, ''))) = 'pending' AND donor_phone=?")
    .get(donorPhone)?.c || 0);
  if (pendingCount >= DONATION_PENDING_MAX_PER_PHONE) {
    const err = new Error('Masih ada pesanan donasi pending untuk nomor ini. Selesaikan/verifikasi yang lama dulu, jangan buat berulang.');
    err.statusCode = 429;
    throw err;
  }
  const { uniqueCode: chosenCode, amountUnique: chosenAmount } = uniqueCodeService.allocateUniqueCode(base, {
    randomize: true
  });

  const ins = db.prepare(`
    INSERT INTO public_donation_orders (donor_name, donor_phone, amount, qris_amount_unique, qris_unique_code, notes, status, activation_code)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', '')
  `).run(donorName || 'Hamba Allah', donorPhone, base, chosenAmount, chosenCode, notes || '');

  return {
    orderId: ins.lastInsertRowid,
    uniqueCode: chosenCode,
    amountUnique: chosenAmount,
    baseAmount: base
  };
}

// Halaman Publik Donasi QRIS Statis
app.get(['/donasi', '/donate', '/public/donasi'], (req, res) => {
  const settings = getSettingsWithCache();
  res.render('donate', {
    settings,
    donationQrisConfigured: getDonationQrisConfig(settings).configured,
    donationQris: getDonationQrisConfig(settings),
    company: settings.company_header || 'GobesNet Billing & RADIUS',
    lang: req.session?.lang || 'id',
    t: res.locals.t || ((k, d) => d)
  });
});

// Endpoint Buat Pesanan Donasi dengan Kode Unik
app.post(['/donasi/create', '/api/donasi/create'], donationRateLimiter, (req, res) => {
  try {
    // Audit38 #2: maintenance restore menahan pembuatan order
    // donasi (mutasi uang) sebelum order/kode unik dibuat.
    try {
      require('./services/moneyAudit34Service').assertNotMaintenance(db, 'pembuatan donasi');
    } catch (e) {
      return res.status(503).json({ success: false, maintenance: true, message: e.message });
    }
    if (!getDonationQrisConfig(getSettingsWithCache()).configured) {
      return res.status(503).json({ success: false, message: 'QR donasi Gobes Net sedang dinonaktifkan.' });
    }
    const { name, phone, amount, notes, installId } = req.body || {};
    const donorName = String(name || 'Hamba Allah').trim().slice(0, 100);
    const donorPhone = normalizeDonorPhone(phone);
    const baseAmount = parseDonationAmount(amount);
    if (baseAmount === null) {
      return res.status(400).json({ success: false, message: 'Nominal donasi wajib angka bulat Rp250.000 sampai Rp10.000.000.' });
    }
    if (!installId || !isValidInstallId(installId)) {
      return res.status(400).json({ success: false, message: 'ID instalasi tidak valid. Ambil ID persis dari menu Pengaturan Sidebar.' });
    }
    const donorNotes = [String(notes || '').trim(),
      installId ? 'ID Instalasi: ' + formatInstallId(installId) : '']
      .filter(Boolean).join(' | ');

    if (!donorPhone) {
      return res.status(400).json({ success: false, message: 'Nomor WhatsApp tidak valid.' });
    }

    const result = ensureDonationOrderQrisUnique(baseAmount, donorPhone, donorName, donorNotes);
    return res.json({
      success: true,
      orderId: result.orderId,
      uniqueCode: result.uniqueCode,
      amountUnique: result.amountUnique,
      baseAmount: result.baseAmount,
      qrisUrl: `/donasi/qris.jpg?amount=${result.amountUnique}`
    });
  } catch (e) {
    logger.error(`[Donasi Create] Error: ${moneyPolicy.redactSensitiveText(e.message)}`);
    return res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

// Endpoint Status Donasi (Real-time Polling)
app.get(['/donasi/status/:orderId', '/api/donasi/status/:orderId'], (req, res) => {
  try {
    const orderId = require('./utils/moneyStatus').strictPositiveId44(req.params.orderId) ?? 0; // Audit46 #7
    const order = selectDonationOrderById.get(orderId);
    if (!order) return res.status(404).json({ success: false, message: 'Order donasi tidak ditemukan' });

    return res.json({
      success: true,
      orderId: order.id,
      status: require('./utils/moneyStatus').canonicalPaidStatus46(order.status), // Audit46 #4 lunas/success=paid
      paid_at: order.paid_at || null,
      // Kode aktivasi tidak pernah dibuat/ditampilkan otomatis.
      // Imam mengirimnya lewat WhatsApp sesudah verifikasi manual.
      activationCode: null,
      activation: 'manual_whatsapp_lifetime_1_device',
      donorName: String(order.donor_name || '').replace(/^(.).*(.)$/, '$1***$2'),
      amountUnique: order.qris_amount_unique,
      waSent: Boolean(order.wa_sent)
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// Endpoint Konfirmasi Donasi & Fallback Kirim Kode Aktivasi
app.post(['/donasi/confirm', '/api/donasi/confirm'], donationRateLimiter, async (req, res) => {
  try {
    // Audit38 #2: konfirmasi donasi (bisa membuat order + admin
    // menandai lunas) ditahan selama maintenance restore.
    try {
      require('./services/moneyAudit34Service').assertNotMaintenance(db, 'konfirmasi donasi');
    } catch (e) {
      return res.status(503).json({ success: false, maintenance: true, message: e.message });
    }
    if (!getDonationQrisConfig(getSettingsWithCache()).configured) {
      return res.status(503).json({ success: false, message: 'QR donasi Gobes Net sedang dinonaktifkan.' });
    }
    const { orderId, name, phone, amount, notes, installId } = req.body || {};
    let donId = require('./utils/moneyStatus').strictPositiveId44(orderId) ?? 0; // Audit46 #7
    let ord = donId > 0 ? selectDonationOrderById.get(donId) : null;

    if (!ord) {
      const donorName = String(name || 'Hamba Allah').trim().slice(0, 100);
      const donorPhone = normalizeDonorPhone(phone);
      const baseAmount = parseDonationAmount(amount);
      if (baseAmount === null) {
        return res.status(400).json({ success: false, message: 'Nominal donasi wajib angka bulat Rp250.000 sampai Rp10.000.000.' });
      }
      if (installId && !isValidInstallId(installId)) {
        return res.status(400).json({ success: false, message: 'ID instalasi tidak valid. Ambil ID persis dari menu Pengaturan Sidebar.' });
      }
      if (!donorPhone) {
        return res.status(400).json({ success: false, message: 'Nomor WhatsApp tidak valid' });
      }
      const donorNotes = [String(notes || '').trim(),
        installId ? 'ID Instalasi: ' + formatInstallId(installId) : '']
        .filter(Boolean).join(' | ');
      const created = ensureDonationOrderQrisUnique(baseAmount, donorPhone, donorName, donorNotes);
      donId = created.orderId;
      ord = selectDonationOrderById.get(donId);
    }

    if (!(req.session && req.session.isAdmin) && String(ord.status || '').trim().toLowerCase() !== 'paid') {
      return res.json({ success:true, pending:true, orderId:donId, message:'Konfirmasi diterima, menunggu verifikasi manual. Kirim bukti transfer + ID instalasi lewat WhatsApp 082316968658; kode aktivasi lifetime sekali pakai khusus device Anda diberikan sesudah terverifikasi.' });
    }
    if (String(ord.status || '').trim().toLowerCase() !== 'paid') {
      const donClaim = markDonationPaid.run(null, donId);
      if (donClaim.changes !== 1) {
        return res.json({ success: false, message: 'Order donasi sudah berubah statusnya, tidak diproses ulang.' });
      }
    }
    const fulfillRes = await fulfillDonationOrder(getSettingsWithCache(), donId);

    return res.json({
      success: true,
      orderId: donId,
      activationCode: null,
      activation: 'manual_whatsapp_lifetime_1_device',
      donorName: ord.donor_name,
      donorAmount: ord.qris_amount_unique || ord.amount,
      waSent: fulfillRes.ok,
      waError: fulfillRes.error || null
    });
  } catch (e) {
    logger.error(`[Donasi] Error processing donation confirmation: ${moneyPolicy.redactSensitiveText(e.message)}`);
    return res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});

// Mount built-in ACS server endpoint (TR-069)
const acsServerService = require('./services/acsServerService');
app.post('/acs', express.raw({ type: ['text/xml', 'application/soap+xml', 'application/xml', 'text/plain'], limit: '2mb' }), acsServerService.handleCwmpRequest);

// Landing page untuk scan QR stiker modem ONU pelanggan
app.get('/app/connect', (req, res) => {
  const settings = getSettingsWithCache();
  const cid = String(req.query.cid || '').trim();
  const serverUrl = `${req.protocol}://${req.get('host')}`;
  const companyName = settings.company_header || 'GOBESNET';
  const companyPhone = settings.company_phone || '';
  res.render('app_connect', {
    companyName,
    companyPhone,
    serverUrl,
    cid,
    settings
  });
});

// Mount Public & Kiosk NOC Wallboard Display (Read-Only)
const nocService = require('./services/nocService');
// Menu premium terkunci (instalasi baru) menutup wallboard/API-nya juga,
// bukan hanya menyembunyikan menu. Instalasi lama yang menunya tampil
// tidak berubah: wallboard publik/TV tetap jalan seperti sebelumnya.
function premiumMenuVisible(menuKey) {
  try { return sidebarMenuSvc.isMenuStateVisible(menuKey); } catch (_) { return false; }
}
function rejectLockedPremium(req, res, menuKey, label) {
  if (premiumMenuVisible(menuKey)) return false;
  // Staf terbukti di instalasi lama / sudah aktivasi: menu yang
  // disembunyikan dari sidebar tidak mengunci Cindy di aplikasi.
  try {
    if (['admin', 'root', 'tech', 'cashier', 'seller', 'agent'].includes(req.voiceRole) &&
        (sidebarMenuSvc.getInstallProfile() === 'existing' ||
         sidebarMenuSvc.isPremiumActivated())) return false;
  } catch (_) {}
  const info = sidebarMenuSvc.getPremiumLockInfo();
  const message = `Menu premium "${label}" terkunci. Aktivasi lifetime Rp250.000 sekali donasi untuk 1 device, verifikasi manual lewat WhatsApp ${sidebarMenuSvc.getFeatureContactPhone()} dengan ID instalasi ${info.installId}. Kode sekali pakai khusus device ini.`;
  if (String(req.path || '').startsWith('/api/') || String(req.path || '').endsWith('/data')) {
    res.status(403).json({ ok: false, success: false, locked: true, error: message });
  } else {
    res.status(403).send(message);
  }
  return true;
}
app.get(['/noc', '/display/noc'], (req, res) => {
  if (rejectLockedPremium(req, res, 'noc_wallboard', 'NOC Wallboard')) return;
  // Halaman wallboard harus selalu 200 walaupun MikroTik/DB belum siap;
  // status offline ditampilkan oleh data endpoint, bukan HTTP 500.
  let settings = {};
  let routers = [{ id: 'settings_json', name: 'MikroTik PPPoE' }];
  try {
    settings = getSettingsWithCache() || {};
  } catch (e) {
    logger.error(`[NOC] getSettings error: ${e.message}`);
  }
  try {
    const found = nocService.getNocRouters();
    if (Array.isArray(found) && found.length > 0) routers = found;
  } catch (e) {
    logger.error(`[NOC] getNocRouters error: ${e.message}`);
  }
  const companyName = settings.company_header || settings.company_name || 'GOBESNET';
  // Mode TV: STB density tinggi membuat viewport CSS sempit (960px)
  // sehingga layout HP yang terpilih. tvMode memaksa lebar desain
  // 1600 seperti browser desktop (meta viewport di EJS).
  const tvMode = req.query.tv === '1' || /GobesNetNocTV/i.test(String(req.headers['user-agent'] || ''));
  const tvWidth = [1366, 1600, 1920].includes(Number(req.query.vw)) ? Number(req.query.vw) : 1600;
  res.render('admin/mikrotik_display', {
    tvMode, tvWidth,
    title: 'NOC Live Wallboard',
    company: companyName,
    routers: (routers || []).map((r) => ({ id: r.id, name: r.name, role: r.role || null })),
    settings: {},
    nocApiUrl: '/api/noc/data',
    // Suara+popup notifikasi (termasuk nama+nominal pembayaran)
    // hanya untuk sesi admin/kasir. NOC publik/TV LAN tanpa login
    // tidak memuat skripnya sama sekali: nominal tidak bocor.
    nocNotifyEnabled: Boolean(req.session?.isAdmin || req.session?.isCashier),
    isPublicNoc: !(req.session?.isAdmin || req.session?.isCashier) && !nocService.isLanTvRequest(req.ip, req.headers),
    lang: req.session?.lang || 'id'
  });
});

// Traffic live 1 detik (SSE): total speed + speedometer sinkron dari
// satu sampler bersama di server, MikroTik tidak diquery per layar.
app.get(['/api/noc/traffic-stream', '/noc/traffic-stream'], async (req, res) => {
  if (rejectLockedPremium(req, res, 'noc_wallboard', 'NOC Wallboard')) return;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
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

app.get(['/api/noc/data', '/noc/data'], async (req, res) => {
  if (rejectLockedPremium(req, res, 'noc_wallboard', 'NOC Wallboard')) return;
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    const routerId = req.query.routerId || null;
    const data = await nocService.getNocData(routerId);
    const isStaff = Boolean(req.session?.isAdmin || req.session?.isCashier);
    const isLanTv = nocService.isLanTvRequest(req.ip, req.headers);
    res.json((isStaff || isLanTv) ? data : nocService.toPublicNocData(data));
  } catch (err) {
    // MikroTik belum terhubung: jawab anggun HTTP 200 dengan status jujur
    // offline di payload. 500/503 membuat wallboard macet di overlay
    // loading (fetch !res.ok) dan Test Koneksi APK NOC TV gagal,
    // padahal server billing sendiri sehat dan terjangkau.
    logger.error(`[NOC] data error: ${err.message}`);
    res.json({
      ok: false,
      success: false,
      offline: true,
      warning: 'MikroTik belum terhubung.',
      timestamp: Date.now(),
      router: { id: req.query.routerId || 'settings_json', boardName: 'MikroTik', version: '-', connected: false, resourceAvailable: false, cpuLoad: null, cpuLoadAvailable: false, memoryPercent: null, hddPercent: null, uptime: '-', voltage: null, temperature: null },
      traffic: { wanInterface: null, wanRxBps: 0, wanTxBps: 0, wanRxMbps: 0, wanTxMbps: 0, totalRxBps: 0, totalTxBps: 0, totalRxMbps: 0, totalTxMbps: 0, wan: null, pppoe: null, hotspot: null, voucher: null, total: null, history: [] },
      interfaces: [],
      interfacesRouter: { id: req.query.routerId || 'settings_json', name: null, role: null },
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

// Data suara NOC TV (baca-saja) untuk APK Android TV: pembayaran
// PPPoE lunas terbaru (id anti-dobel) + ringkasan jam-an dari
// payload NOC/snapshot yang sama dengan wallboard. Jam tenang
// 21.00-06.00 WIB ditandai server (quietHours/speak); teks suara
// tanpa IP/kode/simbol. Lihat services/nocVoiceService.js.
// Kontrak: GET /api/noc/voice-data?afterId=<id pembayaran terakhir>&limit=1..20
const nocVoiceService = require('./services/nocVoiceService');
app.get(['/api/noc/voice-data', '/noc/voice-data'], async (req, res) => {
  if (rejectLockedPremium(req, res, 'noc_wallboard', 'NOC Wallboard')) return;
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  // Nama+nominal pembayaran hanya staf login / TV LAN langsung;
  // publik internet tidak menerima data keuangan.
  const isStaff = Boolean(req.session?.isAdmin || req.session?.isCashier);
  if (!isStaff && !nocService.isLanTvRequest(req.ip, req.headers)) {
    return res.status(403).json({ ok: false, error: 'Suara NOC TV hanya untuk jaringan lokal.' });
  }
  try {
    res.json(await nocVoiceService.getNocVoiceData({
      afterId: req.query.afterId || req.query.after || null,
      limit: req.query.limit
    }));
  } catch (err) {
    // Sama seperti /api/noc/data: jawab anggun HTTP 200 berlabel
    // belum terbaca, bukan 500 yang membuat APK TV macet polling.
    logger.error(`[NOC] voice-data error: ${err.message}`);
    res.json(nocVoiceService.buildNocVoicePayload({
      nocData: null, paymentRows: [], paymentsLastHour: null,
      paymentsAvailable: false
    }));
  }
});

// Mount NOC AI Chat/Voice Assistant & TTS (Public/Kiosk Safe)
// Kontrak: POST /api/noc/ai-voice/ask {message, history?<=8, source?:"chat"|"voice"}
//   -> {ok, text, speechText, source, answerSource:"ai"|"local-fallback"|"policy", blocked?, category?}
//   error: 400 validasi, 403 premium terkunci, 413 body terlalu besar,
//          429 rate limit per IP, 503 AI tidak tersedia & bukan soal data jaringan.
// Jalur ini selalu non-admin, tanpa tool/aksi; lihat utils/nocAiChat.js.
const telegramAi = require('./services/telegramAiService');
const voiceTts = require('./services/voiceTtsService');
const nocAiChat = require('./utils/nocAiChat');
const nocAiAskLimiter = nocAiChat.createRateLimiter({
  windowMs: 60 * 1000, max: nocAiChat.LIMITS.askPerMinutePerIp
});
const nocAiTtsLimiter = nocAiChat.createRateLimiter({
  windowMs: 60 * 1000, max: nocAiChat.LIMITS.ttsPerMinutePerIp
});
const nocAiTtsGlobalLimiter = nocAiChat.createRateLimiter({
  windowMs: 60 * 1000, max: 120
});
function nocAiClientIp(req) {
  // Kunci rate limit peer+IP efektif: XFF palsu dari LAN langsung
  // tidak bisa mengganti bucket (peer tidak tepercaya -> efektif=peer).
  return `${peerIp(req) || 'unknown'}|${effectiveClientIp(req) || 'unknown'}`;
}
function nocAiSpeechText(text) {
  const clean = typeof voiceTts.cleanTextForSpeech === 'function'
    ? voiceTts.cleanTextForSpeech(text) : text;
  return nocAiChat.truncateAtWord(clean, nocAiChat.LIMITS.speechMax);
}

app.post('/api/noc/ai-voice/ask', async (req, res) => {
  if (rejectLockedPremium(req, res, 'noc_wallboard', 'NOC Wallboard')) return;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const limit = nocAiAskLimiter(nocAiClientIp(req));
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        ok: false,
        error: `Terlalu banyak pertanyaan dari perangkat ini. Coba lagi dalam ${limit.retryAfterSec} detik.`,
        retryAfterSec: limit.retryAfterSec
      });
    }
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > 32 * 1024) {
      return res.status(413).json({ ok: false, error: 'Permintaan terlalu besar.' });
    }
    const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!rawMessage) {
      return res.status(400).json({ ok: false, error: 'Pesan tidak boleh kosong.' });
    }
    if (rawMessage.length > 1000) { // = nocAiChat.LIMITS.messageMax
      return res.status(400).json({ ok: false, error: 'Pesan terlalu panjang, maksimal 1000 karakter.' });
    }
    const parsed = nocAiChat.validateAskBody({ ...req.body, message: rawMessage });
    if (parsed.error) {
      return res.status(400).json({ ok: false, error: parsed.error });
    }
    const { message, source, history } = parsed;

    // Penolakan kebijakan dijawab sebagai teks biasa agar chat/voice
    // tetap bisa menampilkan/membacakannya, bukan sebagai error HTTP.
    const blocked = nocAiChat.classifyBlocked(message);
    if (blocked.blocked) {
      return res.json({
        ok: true,
        blocked: true,
        category: blocked.category,
        text: blocked.reply,
        speechText: nocAiSpeechText(blocked.reply),
        source,
        answerSource: 'policy'
      });
    }

    let liveData = null;
    try {
      liveData = await nocService.getNocData('settings_json');
    } catch (err) {
      logger.warn(`[NOC AI] Data NOC gagal dimuat: ${moneyPolicy.redactSensitiveText(err.message)}`);
    }

    let text = null;
    let answerSource = 'ai';
    let provider = null;
    try {
      const ai = await telegramAi.askPublicNocAi({
        isAdmin: false, // wallboard publik/kiosk tidak pernah admin
        question: message,
        history,
        source,
        nocContext: nocAiChat.buildNocContext(liveData)
      });
      text = nocAiChat.truncateAtWord(
        nocAiChat.redactSensitiveOutput(ai.text),
        source === 'voice' ? nocAiChat.LIMITS.answerMaxVoice : nocAiChat.LIMITS.answerMaxChat
      );
      provider = ai.provider || null;
      if (!text) throw new Error('Jawaban AI kosong.');
    } catch (err) {
      logger.warn(`[NOC AI] AI tidak tersedia (${err.code || 'error'}): ${moneyPolicy.redactSensitiveText(err.message)}`);
      const fallback = nocAiChat.localFallbackAnswer(message, liveData);
      if (fallback) {
        text = fallback;
        answerSource = 'local-fallback';
      } else {
        const honest = 'Maaf, layanan AI sedang tidak tersedia saat ini, jadi saya belum bisa menjawab pertanyaan itu. Saya tetap bisa menjawab soal kondisi jaringan, misalnya PPPoE aktif, voucher aktif, trafik, CPU router, dan modem ONT.';
        return res.status(503).json({
          ok: false,
          error: 'Layanan AI sedang tidak tersedia.',
          text: honest,
          speechText: nocAiSpeechText(honest),
          source,
          answerSource: 'unavailable',
          aiAvailable: false
        });
      }
    }

    return res.json({
      ok: true,
      text,
      speechText: nocAiSpeechText(text),
      source,
      answerSource,
      ...(provider ? { provider } : {}),
      ...(answerSource === 'local-fallback' ? { aiAvailable: false } : {})
    });
  } catch (err) {
    logger.error(`[NOC AI] ask error: ${moneyPolicy.redactSensitiveText(err.message)}`);
    return res.status(500).json({ ok: false, error: 'Terjadi kesalahan di server. Silakan coba lagi.' });
  }
});

app.get('/api/noc/ai-voice/tts', async (req, res) => {
  if (rejectLockedPremium(req, res, 'noc_wallboard', 'NOC Wallboard')) return;
  try {
    const limit = nocAiTtsLimiter(nocAiClientIp(req));
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        ok: false,
        error: `Terlalu banyak permintaan suara dari perangkat ini. Coba lagi dalam ${limit.retryAfterSec} detik.`,
        retryAfterSec: limit.retryAfterSec
      });
    }
    const globalLimit = nocAiTtsGlobalLimiter('__global__');
    if (!globalLimit.allowed) {
      res.setHeader('Retry-After', String(globalLimit.retryAfterSec));
      return res.status(429).json({ ok: false, error: 'Permintaan suara sedang penuh. Coba lagi sebentar.', retryAfterSec: globalLimit.retryAfterSec });
    }
    const rawText = String(req.query.text || '').trim();
    if (!rawText) return res.status(400).json({ ok: false, error: 'Teks kosong.' });
    if (nocAiChat.classifyBlocked(rawText).blocked) {
      return res.status(403).json({ ok: false, error: 'Teks itu tidak bisa dibacakan di layar publik.' });
    }
    const text = nocAiChat.redactSensitiveOutput(rawText);
    if (text.length > 600) { // = nocAiChat.LIMITS.ttsTextMax
      return res.status(413).json({
        ok: false,
        error: `Teks suara terlalu panjang, maksimal ${nocAiChat.LIMITS.ttsTextMax} karakter.`
      });
    }
    const audioBuffer = await voiceTts.generateIndonesianSpeech(text);
    if (!audioBuffer) {
      return res.status(502).json({ ok: false, error: 'Gagal membuat audio. Silakan coba lagi.' });
    }
    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      'Cache-Control': 'private, max-age=3600'
    });
    return res.send(audioBuffer);
  } catch (err) {
    logger.error(`[NOC AI] tts error: ${moneyPolicy.redactSensitiveText(err.message)}`);
    return res.status(502).json({ ok: false, error: 'Gagal membuat audio. Silakan coba lagi.' });
  }
});

// Notifikasi web (lonceng/badge/popup/suara) satu sumber dengan
// APK: adminNotifyService + matriks per peran. Web dulu hanya
// polling soundbox pembayaran sehingga notifikasi umum tidak
// pernah tampil di web (laporan Imam 25 Des 2026).
function webNotifyActor(req) {
  const s = req.session || {};
  if (s.isAdmin) return { role: 'admin', actorId: 0 };
  if (s.isCashier) return { role: 'cashier', actorId: Number(s.cashierId) || 0 };
  if (s.isTechnician) return { role: 'tech', actorId: Number(s.techId) || 0 };
  if (s.isAgent) return { role: 'seller', actorId: Number(s.agentId) || 0 };
  if (s.isCollector) return { role: 'collector', actorId: Number(s.collectorId) || 0 };
  return null;
}
app.get('/api/web-notifications', (req, res) => {
  const actor = webNotifyActor(req);
  if (!actor) return res.status(401).json({ success: false, message: 'Belum login.' });
  try {
    const adminNotify = require('./services/adminNotifyService');
    // Khusus web+NOC: pembayaran admin popup+bunyi seperti APK
    // (matriks APK badge-saja karena APK bunyi lewat soundbox-nya;
    // web dulu tidak bunyi sama sekali). Jam tenang tetap berlaku.
    const matrix = require('./utils/notificationMatrix');
    const forWeb = (list) => (Array.isArray(list) ? list : [])
      .map((n) => matrix.adjustWebPresented(actor.role, n));
    res.set('Cache-Control', 'no-store');
    if (req.query.afterId === undefined) {
      // Baseline halaman dibuka: riwayat + badge, tanpa popup lama.
      return res.json({
        success: true, role: actor.role,
        history: forWeb(adminNotify.listNotificationHistory(30, actor.role, actor.actorId)),
        badge: adminNotify.badgeCount(actor.role, actor.actorId),
        lastReadId: adminNotify.lastReadId(actor.role, actor.actorId),
        latestNotificationId: adminNotify.latestNotificationId()
      });
    }
    const page = adminNotify.listNotificationsPage(
      Number(req.query.afterId) || 0, 50, actor.role, actor.actorId);
    return res.json({
      success: true, role: actor.role, data: forWeb(page.data),
      cursor: page.cursor, badge: page.badge,
      lastReadId: adminNotify.lastReadId(actor.role, actor.actorId),
      latestNotificationId: page.latestNotificationId
    });
  } catch (err) {
    logger.error('[WebNotify] poll error: ' + err.message);
    return res.status(500).json({ success: false, message: 'Notifikasi gagal dimuat.' });
  }
});
app.post('/api/web-notifications/read', (req, res) => {
  const actor = webNotifyActor(req);
  if (!actor) return res.status(401).json({ success: false, message: 'Belum login.' });
  try {
    const adminNotify = require('./services/adminNotifyService');
    const result = adminNotify.markNotificationsRead(
      actor.role, actor.actorId, Number(req.body?.upToId) || 0);
    return res.json({ success: true, ...result });
  } catch (err) {
    logger.error('[WebNotify] read error: ' + err.message);
    return res.status(500).json({ success: false, message: 'Gagal menandai terbaca.' });
  }
});

// Mount customer portal
const customerPortal = require('./routes/customerPortal');
app.use('/customer', customerPortal);

// Mount customer REST API for Android Mobile App
const customerAPI = require('./routes/customerAPI');
app.use('/api/customer', customerAPI);

// Mount admin portal
const adminPortal = require('./routes/adminPortal');
app.use('/admin', adminPortal);

// Mount tech portal
const techPortal = require('./routes/techPortal');
app.use('/tech', techPortal);

// Mount agent portal
const agentPortal = require('./routes/agentPortal');
app.use('/agent', agentPortal);

// Mount collector portal
const collectorPortal = require('./routes/collectorPortal');
app.use('/collector', collectorPortal);

// ==========================================
// VOICE AI ASSISTANT REST API (ANDROID & WEB)
// ==========================================
// (telegramAi declared above)
// (voiceTts declared above)

function voiceApiSecret() {
  const sec = String(getSettingsWithCache().session_secret || '').trim();
  const insecure = new Set(['', 'change-this-to-random-secret-key',
    'rahasia-portal-pelanggan-default-ganti-ini',
    'rahasia-api-pelanggan-gobesnet-default', 'your-session-secret',
    'secret', 'session-secret']);
  if (!sec || insecure.has(sec)) {
    if (!global.__runtimeSecureApiSecret) {
      global.__runtimeSecureApiSecret = crypto.randomBytes(32).toString('hex');
    }
    return global.__runtimeSecureApiSecret;
  }
  return sec;
}
// Sidik versi token sama persis customerAPI (pwdv): token staf
// lama tanpa pwdv, atau sesudah password diganti, ditolak di
// Voice juga — bukan hanya di API utama (audit putaran 20).
function voiceCredentialFingerprint(role, id, storedSecret) {
  return crypto.createHmac('sha256', voiceApiSecret())
    .update('pwdv:' + String(role || '') + ':' + String(id || '') + ':' +
      String(storedSecret ?? '')).digest('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_').slice(0, 32);
}
function voiceTokenVersionOk(payload, id, storedSecret) {
  if (!payload || !payload.pwdv || storedSecret === null ||
      storedSecret === undefined) return false;
  const expected = voiceCredentialFingerprint(payload.role, id, storedSecret);
  const provided = String(payload.pwdv);
  return expected.length === provided.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}
function verifyVoiceStaffToken(token) {
  const raw = String(token || '').replace(/^Bearer\s+/i, '').trim();
  const parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac('sha256', voiceApiSecret())
    .update(parts[0]).digest('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  if (expected.length !== parts[1].length ||
      !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts[1]))) return null;
  let payload;
  try {
    const b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    payload = JSON.parse(Buffer.from(
      b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64').toString('utf8'));
  } catch (_) { return null; }
  if (!payload || !payload.exp || Date.now() > Number(payload.exp)) return null;
  // Token ber-scope apa pun (mis. cookie peta app_map) TIDAK berlaku
  // di Voice AI, walau role-nya admin.
  if (payload.scope) return null;
  if (!['admin', 'root', 'cashier', 'tech', 'agent', 'seller'].includes(payload.role)) return null;
  try {
    if (payload.role === 'admin' || payload.role === 'root') {
      const adminUser = String(getSetting('admin_username', 'admin') || '').trim();
      if (!payload.username ||
          String(payload.username).toLowerCase() !== adminUser.toLowerCase()) return null;
      const adminId = payload.adminId || payload.id || 1;
      if (!voiceTokenVersionOk(payload, adminId,
          String(getSetting('admin_password', '') || ''))) return null;
    } else {
      const isSeller = payload.role === 'agent' || payload.role === 'seller';
      const table = payload.role === 'tech' ? 'technicians'
        : isSeller ? 'agents' : 'cashiers';
      const id = payload.role === 'tech'
        ? (payload.techId || payload.id)
        : isSeller ? (payload.agentId || payload.id)
        : (payload.cashierId || payload.id);
      if (!id) return null;
      const row = db.prepare(`SELECT id, name, is_active, password FROM ${table} WHERE id = ?`).get(id);
      if (!row || !(row.is_active === 1 || row.is_active === '1' || row.is_active === true)) return null;
      if (!voiceTokenVersionOk(payload, id, String(row.password ?? ''))) return null;
      payload.name = payload.name || row.name;
    }
  } catch (_) { return null; }
  return payload;
}
function requireVoiceApiAuth(req, res, next) {
  // Token staf Bearer yang terbukti menang atas cookie sesi peran
  // lain yang basi (mis. cookie kasir lama di WebView menimpa token
  // admin aplikasi -> Cindy admin ditolak 403, screenshot Imam
  // 2026-12-25). Header Authorization tidak bisa dipasang form
  // lintas situs, jadi ini bukan celah CSRF; cookie tetap jalur
  // berikutnya bila tidak ada token staf sah.
  const candidates = [req.headers.authorization, req.headers['x-access-token'],
    req.headers['x-api-token']]
    .filter(Boolean);
  let staff = null;
  for (const candidate of candidates) {
    staff = verifyVoiceStaffToken(candidate);
    if (staff) break;
  }
  if (staff) {
    const isSeller = staff.role === 'agent' || staff.role === 'seller';
    req.voiceRole = isSeller ? 'seller' : staff.role;
    req.voiceIsAdmin = staff.role === 'admin' || staff.role === 'root';
    req.voiceAiName = staff.name || staff.username ||
      (staff.role === 'tech' ? 'Teknisi'
        : staff.role === 'cashier' ? 'Kasir'
        : isSeller ? 'Seller' : 'Admin');
    const staffId = staff.techId || staff.cashierId || staff.agentId ||
      staff.adminId || staff.id || staff.username || '';
    req.voiceAccountId = req.voiceRole + ':' + String(staffId);
    req.voiceStaff = staff;
    return next();
  }
  // Sesi web resmi: admin = admin, kasir/seller = peran sendiri.
  if (req.session?.isAdmin) {
    req.voiceRole = 'admin'; req.voiceIsAdmin = true;
    req.voiceAiName = (typeof req.session.adminUser === 'string'
      ? req.session.adminUser : req.session.adminUser?.name) || 'Admin';
    req.voiceAccountId = 'admin:' + req.voiceAiName;
    return next();
  }
  if (req.session?.isCashier) {
    req.voiceRole = 'cashier'; req.voiceIsAdmin = false;
    req.voiceAiName = req.session.cashierName || req.session.cashierUser?.name ||
      req.session.cashierUsername || 'Kasir';
    req.voiceAccountId = 'cashier:' + String(
      req.session.cashierId || req.voiceAiName);
    return next();
  }
  if (req.session?.isAgent || req.session?.agentId) {
    req.voiceRole = 'seller'; req.voiceIsAdmin = false;
    req.voiceAiName = req.session.agentName ||
      req.session.agentUser?.name || req.session.agentUsername || 'Seller';
    req.voiceAccountId = 'seller:' + String(req.session.agentId || '');
    return next();
  }
  // Token layanan terkonfigurasi di settings (bukan dari body.isAdmin).
  // Token layanan BUKAN admin penuh: tool berbahaya diblokir server
  // (restrictDangerousTools di adminAiTools); konfirmasi aksi hanya
  // lewat sesi/token staf admin asli.
  const configuredToken = String(getSetting('voice_api_token', '') || '').trim();
  if (configuredToken && candidates.some(c =>
      timingSafeSecretEqual(String(c).replace(/^Bearer\s+/i, '').trim(), configuredToken))) {
    req.voiceAiAuthorized = true; req.voiceAiName = 'GobesNet Voice AI';
    req.voiceRole = 'voice_service'; req.voiceIsAdmin = false;
    req.voiceAccountId = 'voice_service';
    req.voiceServiceToken = true;
    return next();
  }
  logger.warn(`[Security Alert] Unauthorized Voice AI API request from IP: ${effectiveClientIp(req)}`);
  return res.status(401).json({ ok: false, error: 'Unauthorized Voice AI Token' });
}

// Rate limit Voice AI per IP+identitas, seketat jalur NOC.
const voiceAskLimiter = nocAiChat.createRateLimiter({
  windowMs: 60 * 1000, max: nocAiChat.LIMITS.askPerMinutePerIp
});
const voiceTtsLimiter = nocAiChat.createRateLimiter({
  windowMs: 60 * 1000, max: nocAiChat.LIMITS.ttsPerMinutePerIp
});
function voiceRateLimit(limiter) {
  return (req, res, next) => {
    const key = (peerIp(req) || 'unknown') + '|' + effectiveClientIp(req) +
      ':' + String(req.voiceRole || '') + ':' + String(req.voiceAiName || '');
    const limit = limiter(key);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      return res.status(429).json({
        ok: false,
        error: `Terlalu banyak permintaan Voice AI. Coba lagi dalam ${limit.retryAfterSec} detik.`,
        retryAfterSec: limit.retryAfterSec
      });
    }
    return next();
  };
}

app.post(['/api/voice-assistant/ask', '/admin/api/voice-assistant/ask'], requireVoiceApiAuth, voiceRateLimit(voiceAskLimiter), express.json({ limit: '64kb' }), async (req, res) => {
  if (rejectLockedPremium(req, res, 'voice_assistant', 'Voice AI')) return;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const rawQuestion = String(req.body.message || '').trim();
    if (!rawQuestion) {
      return res.status(400).json({ ok: false, error: 'Pesan suara atau teks tidak boleh kosong.' });
    }
    if (rawQuestion.length > 2000) {
      return res.status(413).json({ ok: false, error: 'Pesan terlalu panjang, maksimal 2000 karakter.' });
    }

    const senderName = req.voiceAiName ||
      (typeof req.session?.adminUser === 'string' ? req.session.adminUser : req.session?.adminUser?.name) || 'Admin';
    const dedupe = moneyPolicy.claimAiQuestion({
      clientRequestId: req.body.clientRequestId,
      scope: [req.voiceRole || '', senderName].join('|'),
      question: rawQuestion
    });
    if (dedupe.state === 'done') return res.json({ ...dedupe.result, duplicate: true });
    if (dedupe.state === 'pending') {
      // Audit 21 #3: penanda pending eksplisit sama adminPortal
      // agar APK menunggu/poll clientRequestId yang sama, bukan
      // error polos dan bukan memproses ulang.
      return res.status(409).json({ ok: false, pending: true,
        code: 'CINDY_PENDING',
        clientRequestId: typeof req.body.clientRequestId === 'string' ? req.body.clientRequestId : '',
        error: 'Pertanyaan yang sama sedang diproses. Tunggu jawabannya, jangan kirim lagi.' });
    }
    if (dedupe.state === 'conflict') {
      return res.status(409).json({ ok: false, code: 'CINDY_CONFLICT', error: 'clientRequestId sudah dipakai untuk pertanyaan lain.' });
    }
    let answer;
    try {
      answer = await telegramAi.askAi({
      question: rawQuestion,
      senderName,
      // Teknisi/kasir tidak pernah dinaikkan menjadi admin di Voice AI.
      isAdmin: Boolean(req.voiceIsAdmin),
      extraContext: {
        phone: req.voiceStaff?.phone || req.session?.adminUser?.phone || '',
        role: req.voiceRole || '',
        adminName: senderName,
        contextSource: 'voice_assistant',
        accountId: req.voiceAccountId || (req.voiceRole ? req.voiceRole + ':' + senderName : ''),
        restrictDangerousTools: !['admin', 'root'].includes(req.voiceRole),
        req
      }
      });
    } catch (askErr) {
      if (dedupe.fail) dedupe.fail();
      throw askErr;
    }

    // Jalur duplikat root Cindy sama adminPortal: admin utama
    // terautentikasi (voiceIsAdmin hanya dari sesi admin/token
    // staf admin/root di requireVoiceApiAuth) jawaban utuh tanpa
    // sensor/pembersih simbol; kasir/seller/teknisi/token
    // layanan tetap dibersihkan seperti sebelumnya.
    const adminUtama = req.voiceIsAdmin === true;
    const cleanDisplay = typeof telegramAi.cleanAiResponse === 'function'
      ? telegramAi.cleanAiResponse(answer, { mainAdmin: adminUtama }) : answer;
    const speechText = voiceTts.cleanTextForSpeech ? voiceTts.cleanTextForSpeech(cleanDisplay) : cleanDisplay;
    const payload = { ok: true, text: cleanDisplay, speechText };
    if (dedupe.complete) dedupe.complete(payload);
    res.json(payload);
  } catch (err) {
    logger.error('[VoiceAssistant Root API] Error: ' + moneyPolicy.redactSensitiveText(err.message));
    res.status(500).json({ ok: false, error: err.message || 'Gagal memproses AI' });
  }
});

app.get(['/api/voice-assistant/tts', '/admin/api/voice-assistant/tts'], requireVoiceApiAuth, voiceRateLimit(voiceTtsLimiter), async (req, res) => {
  if (rejectLockedPremium(req, res, 'voice_assistant', 'Voice AI')) return;
  try {
    const rawText = String(req.query.text || '').trim();
    if (!rawText) {
      return res.status(400).send('Teks kosong');
    }
    // Admin utama terautentikasi (voiceIsAdmin dari sesi admin/
    // token staf admin/root, bukan field klien): teks dibacakan
    // utuh tanpa sensor, sama handleVoiceTts adminPortal.
    // Non-admin/token layanan seketat TTS NOC publik. Batas
    // 600 karakter tetap berlaku untuk semua.
    const adminUtama = req.voiceIsAdmin === true;
    const blocked = nocAiChat.classifyBlocked(rawText, { adminUtama });
    if (blocked.blocked && ['secret', 'injection', 'wrongdoing', 'internal'].includes(blocked.category)) {
      return res.status(403).json({ ok: false, error: 'Teks itu tidak bisa dibacakan.' });
    }
    const text = nocAiChat.redactSensitiveOutput(rawText, { adminUtama });
    if (text.length > nocAiChat.LIMITS.ttsTextMax) {
      return res.status(413).json({
        ok: false,
        error: `Teks suara terlalu panjang, maksimal ${nocAiChat.LIMITS.ttsTextMax} karakter.`
      });
    }

    const audioBuffer = await voiceTts.generateIndonesianSpeech(text);
    if (!audioBuffer) {
      return res.status(500).send('Gagal membuat audio');
    }

    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      // Audio jawaban admin tidak pernah cache publik bersama.
      'Cache-Control': 'private, no-store'
    });
    res.send(audioBuffer);
  } catch (err) {
    logger.error('[VoiceTTS Root API] Error: ' + moneyPolicy.redactSensitiveText(err.message));
    res.status(500).send('Error generate TTS');
  }
});

// Fungsi untuk memulai server dengan penanganan port yang sudah digunakan
function startServer(portToUse) {
    logger.info(`Mencoba memulai server pada port ${portToUse}...`);
    
    // Coba port alternatif jika port utama tidak tersedia
    try {
        const server = app.listen(portToUse, () => {
            logger.info(`Server berhasil berjalan pada port ${portToUse}`);
            logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
            // Update global.appSettings.port dengan port yang berhasil digunakan
            global.appSettings.port = portToUse.toString();
            
            // Pemanasan cache voucher satu sumber: fetch lengkap
            // (stok+omzet) saat start + berkala <30 menit, fetch
            // bersama yang sama dengan Dashboard/Paket/Manajemen/
            // NOC/APK agar race timeout mereka tidak lagi kalah
            // dari fetch dingin MikroTik. Singleton + kegagalan
            // ditelan di dalam warmer, server tidak ikut gagal.
            try {
                require('./routes/adminPortal').resumeCreatingVoucherBatches();
            } catch (resumeErr) {
                logger.warn('[VoucherBatch] resume startup gagal: ' + resumeErr.message);
            }
            try {
                require('./services/voucherOmzetService').startVoucherCacheWarmer();
            } catch (warmErr) {
                logger.warn('[VoucherWarmer] gagal start: ' + warmErr.message);
            }
            // Snapshot dashboard 30 detik (Imam 2026-12-25): warmer
            // latar satu build bersama MikroTik/ACS/OLT/voucher;
            // web/APK/NOC membaca snapshot yang sama, Refresh
            // manual memaksa cek sekarang. Speed/traffic NOC live
            // tetap jalur real-time terpisah, tidak dilambatkan.
            try {
                require('./services/dashboardSnapshotService')
                  .startDashboardSnapshotWarmer();
            } catch (warmErr) {
                logger.warn('[SnapshotWarmer] gagal start: ' + warmErr.message);
            }
        }).on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                logger.warn(`PERINGATAN: Port ${portToUse} sudah digunakan, mencoba port alternatif...`);
                // Coba port alternatif (port + 1000)
                const alternativePort = portToUse + 1000;
                logger.info(`Mencoba port alternatif: ${alternativePort}`);
                
                // Buat server baru dengan port alternatif
                const alternativeServer = app.listen(alternativePort, () => {
                    logger.info(`Server berhasil berjalan pada port alternatif ${alternativePort}`);
                    logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
                    // Update global.appSettings.port dengan port yang berhasil digunakan
                    global.appSettings.port = alternativePort.toString();
                    
                    // Warmer voucher yang sama (singleton, lihat
                    // jalur port utama): port alternatif pun hangat.
                    try {
                        require('./routes/adminPortal').resumeCreatingVoucherBatches();
                    } catch (resumeErr) {
                        logger.warn('[VoucherBatch] resume startup gagal: ' + resumeErr.message);
                    }
                    try {
                        require('./services/voucherOmzetService').startVoucherCacheWarmer();
                    } catch (warmErr) {
                        logger.warn('[VoucherWarmer] gagal start: ' + warmErr.message);
                    }
                    try {
                        require('./services/dashboardSnapshotService')
                          .startDashboardSnapshotWarmer();
                    } catch (warmErr) {
                        logger.warn('[SnapshotWarmer] gagal start: ' + warmErr.message);
                    }
                }).on('error', (altErr) => {
                    logger.error(`ERROR: Gagal memulai server pada port alternatif ${alternativePort}:`, altErr.message);
                    process.exit(1);
                });
            } else {
                logger.error('Error starting server:', err);
                process.exit(1);
            }
        });
    } catch (error) {
        logger.error(`Terjadi kesalahan saat memulai server:`, error);
        process.exit(1);
    }
}

// Mulai server dengan port dari settings.json
const port = global.appSettings.port;
logger.info(`Attempting to start server on configured port: ${port}`);

// Mulai server dengan port dari konfigurasi
startServer(port);

if (require('./utils/backupSchedule').parseBooleanSetting(getSetting('whatsapp_enabled', false), false)) {
  const gwType = getSetting('wa_gateway_type', 'baileys');
  if (gwType === 'baileys') {
    import('./services/whatsappBot.mjs')
      .then((mod) => mod.startWhatsAppBot())
      .catch((err) => logger.error('Gagal memulai WhatsApp bot (Baileys):', err));
  }
}

if (require('./utils/backupSchedule').parseBooleanSetting(getSetting('telegram_enabled', false), false)) {
  const { initTelegram } = require('./services/telegramBot');
  initTelegram();
}

// Mulai cron jobs (generate tagihan otomatis, dll)
// Audit34 F3: restart terbukti (proses baru naik) -> buka lock
// pemeliharaan restore. Selama restore+restart, callback/WA/
// cron/pembayaran ditolak maintenance lock.
try {
  const m34boot = require('./services/moneyAudit34Service');
  const maint = m34boot.maintenanceState(db);
  if (maint.active) {
    m34boot.endMaintenance(db);
    logger.info('[Maintenance] Lock restore dibuka sesudah restart: ' + (maint.reason || ''));
  }
} catch (_) {}
const { startCronJobs } = require('./services/cronService');
startCronJobs();

// Mulai auto backup
scheduleAutoBackup();

// Inisialisasi RADIUS Server jika diaktifkan di settings
const radiusSvc = require('./services/radiusServerService');
if (getSetting('radius_enabled', '0') === '1') {
  radiusSvc.start();
}

// Error handling middleware (harus di akhir setelah semua routes)
app.use(notFoundHandler);
app.use(errorHandler);

// Export app untuk testing
module.exports = app;
