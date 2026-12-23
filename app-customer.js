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
  logger.error(`Unhandled Rejection: ${errorMsg}`);
});

// Handle uncaught exceptions to prevent server crashes from external service failures
// (e.g. ros-client throws uncaught errors when MikroTik router is unreachable)
process.on('uncaughtException', (err) => {
  const errorMsg = err instanceof Error ? err.stack : String(err);
  logger.error(`uncaughtException: ${errorMsg}`);
  // Don't exit process — keep server running despite transient connection errors
});

// Settings Management
const session = require('express-session');
const { getSetting, getSettingsWithCache, ensureDefaultSettings, getNowLocal, formatDateLocal, formatTimeLocal, parseDateInTimezone } = require('./config/settingsManager');
const { SUPPORTED_LANGS, FALLBACK_LANG, normalizeLang, t } = require('./config/i18n');
const { formatVoucherValidity } = require('./utils/mikhmonParser');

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

// Inisialisasi aplikasi Express
const app = express();

const isProduction = process.env.NODE_ENV === 'production';
const cookieSecure = getSetting('cookie_secure', isProduction);
const trustProxySetting = getSetting('trust_proxy', true);
app.set('trust proxy', trustProxySetting ? 1 : false);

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
app.use((req,res,next)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','SAMEORIGIN');res.setHeader('Referrer-Policy','same-origin');if(req.secure||req.headers['x-forwarded-proto']==='https')res.setHeader('Strict-Transport-Security','max-age=31536000');next();});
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
    secure: Boolean(cookieSecure),
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000,
    path: '/'
  },
  name: 'customer.sid'
}));

// Middleware Proteksi CSRF berbasis Referer/Origin (Aman untuk production tanpa merubah EJS)
app.use((req, res, next) => {
  const method = req.method;
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const host = req.headers.host;

    // Kecualikan webhook eksternal, ACS server TR-069, atau payment gateway callback
    const isWebhook = req.path.startsWith('/api/webhook') || req.path.startsWith('/webhook') || req.path === '/customer/payment/callback';
    const isAcs = req.path.startsWith('/acs');
    const isVoiceAi = req.path.includes('/voice-assistant'); // auth token/session tetap diperiksa di route Voice AI
    if (isWebhook || isAcs || isVoiceAi) {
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

app.get('/lang/:lang', (req, res) => {
  const targetLang = normalizeLang(req.params.lang);
  req.session.lang = targetLang;
  const referer = req.get('referer');
  if (referer) return res.redirect(referer);
  return res.redirect('/');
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

const selectInvoiceByUniqueAmount = db.prepare(`
  SELECT i.id, i.customer_id, i.status, i.amount, i.qris_amount_unique, i.qris_unique_code, i.notes,
         c.status as customer_status
  FROM invoices i
  JOIN customers c ON c.id = i.customer_id
  WHERE i.status = 'unpaid' AND (i.qris_amount_unique = ? OR (i.qris_amount_unique IS NULL AND i.amount = ?))
  ORDER BY i.id DESC
  LIMIT 2
`);

const selectVoucherOrderByUniqueAmount = db.prepare(`
  SELECT id, status, profile_name, validity, buyer_phone
  FROM public_voucher_orders
  WHERE status = 'pending' AND (qris_amount_unique = ? OR (qris_amount_unique IS NULL AND price = ?))
  ORDER BY id DESC
  LIMIT 2
`);

const markVoucherPaid = db.prepare(`
  UPDATE public_voucher_orders
  SET status='paid',
      paid_at=NOW_LOCAL(),
      qris_paid_notif_id=?,
      updated_at=NOW_LOCAL()
  WHERE id=?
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
  WHERE id=?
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
  SELECT id, status, donor_name, donor_phone, amount, qris_amount_unique, qris_unique_code, notes, activation_code
  FROM public_donation_orders
  WHERE status = 'pending' AND (qris_amount_unique = ? OR (qris_amount_unique IS NULL AND amount = ?))
  ORDER BY id DESC
  LIMIT 2
`);

const markDonationPaid = db.prepare(`
  UPDATE public_donation_orders
  SET status='paid',
      paid_at=NOW_LOCAL(),
      qris_paid_notif_id=?,
      updated_at=NOW_LOCAL()
  WHERE id=?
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

let selectTopupOrderByUniqueAmount = null;
let markTopupPaid = null;
let updateWebhookPaymentNotifMatchTopup = null;

try {
  selectTopupOrderByUniqueAmount = db.prepare(`
    SELECT id, customer_id, amount, qris_amount_unique, qris_unique_code, status
    FROM customer_topup_requests
    WHERE status = 'pending' AND (qris_amount_unique = ? OR (qris_amount_unique IS NULL AND amount = ?))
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
    WHERE id=?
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
  WHERE id=?
`);

const countUnpaidInvoicesForCustomer = db.prepare(`SELECT COUNT(1) as c FROM invoices WHERE customer_id=? AND status='unpaid'`);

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
  return String((req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.ip || '');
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

function parseRupiahAmountFromNotification(content) {
  const text = String(content || '').replace(/\u00A0/g, ' ').trim();
  if (!text) return null;

  const lower = text.toLowerCase();

  // Filter notifikasi iklan, promo, diskon, cashback, atau pinjaman
  if (isAdOrPromoNotification(text)) {
    return null;
  }

  // Deteksi chat/reaksi/kutipan tagihan yang bukan transaksi finansial asli
  const chatOrInvoiceHints = [
    'bereaksi', 'reacted', 'membalas', 'tagihan manual', 'kode bayar qris',
    'rincian tagihan', 'portal pelanggan', 'silakan scan', 'mohon scan',
    'link login', 'pengingat tagihan', 'halo pelanggan', 'yth. pelanggan',
    'paket internet anda', 'sebelum tanggal jatuh tempo'
  ];
  if (chatOrInvoiceHints.some((h) => lower.includes(h))) {
    return null;
  }

  const outgoingHints = [
    'mengirim', 'terkirim', 'telah dikirim', 'berhasil kirim', 'transfer ke',
    'bayar ke', 'pembelian', 'belanja', 'purchase', 'kamu membayar',
    'transaksi keluar', 'debit', 'dikenakan biaya', 'potongan'
  ];

  const isIncomingOverride = lower.includes('diterima') ||
    lower.includes('masuk') ||
    lower.includes('kamu menerima') ||
    lower.includes('berhasil menerima') ||
    lower.includes('terima transfer') ||
    lower.includes('ditambahkan') ||
    lower.includes('pembayaran berhasil diterima');

  const hasOutgoingHint = outgoingHints.some((hint) => {
    if (isIncomingOverride && (hint === 'pembayaran berhasil' || hint === 'berhasil bayar')) return false;
    return lower.includes(hint);
  });
  if (hasOutgoingHint) {
    return null;
  }

  const incomingHints = [
    'pembayaran masuk', 'pembayaran diterima', 'uang masuk', 'transfer masuk',
    'dana masuk', 'saldo masuk', 'saldo bertambah', 'berhasil top up',
    'top up berhasil', 'topup berhasil', 'terima uang', 'telah diterima dari',
    'diterima dari', 'qris berhasil', 'qris sukses', 'qr berhasil', 'qr sukses',
    'payment received', 'kamu menerima', 'berhasil menerima', 'menambahkan', 'ditambahkan',
    'telah ditambahkan', 'berhasil ditambahkan', 'telah diterima sebesar', 'uang diterima', 'diterima', 'terima transfer',
    'transfer dari', 'kamu dapat', 'kamu dapet', 'masuk ke rekening', 'masuk'
  ];

  const hasQrisIncoming = lower.includes('qris') && (
    lower.includes('masuk') || lower.includes('diterima') || lower.includes('sukses') ||
    lower.includes('berhasil') || lower.includes('payment') || lower.includes('transaksi') ||
    lower.includes('rp') || lower.includes('cr') || lower.includes('dana') || lower.includes('uang')
  );

  const hasBcaIncoming = lower.includes('m-transfer') && (lower.includes('cr') || lower.includes('qris'));

  const hasIncomingHint = incomingHints.some((hint) => lower.includes(hint)) || hasQrisIncoming || hasBcaIncoming;

  // WAJIB: Harus ada indikator uang masuk dan TIDAK BOLEH ada indikator uang keluar
  if (!hasIncomingHint) {
    return null;
  }

  const candidates = [
    /(?:\bRp\.?\s*|IDR\s*)([0-9][0-9\.\,\s]*)/i,
    /(?:sebesar|senilai|nominal|masuk|transfer|top\s*up|topup|saldo\s+masuk|diterima|ditambahkan)\s*(?:saldo\s*)?(?:\bRp\.?\s*)?([0-9][0-9\.\,\s]*)/i,
    /(?:CR|QRIS)\s+(?:CR\s+)?([0-9][0-9\.\,]*)/i,
    /([0-9][0-9\.\,]+)\s+CR\b/i
  ];

  let raw = null;
  for (const re of candidates) {
    const m = text.match(re);
    if (m && m[1]) {
      const candidateRaw = String(m[1]).trim();
      if (!candidateRaw.includes('/')) {
        raw = candidateRaw;
        break;
      }
    }
  }
  if (!raw) return null;

  let num = raw.replace(/\s+/g, '');
  if (num.includes(',')) num = num.split(',')[0];
  num = num.replace(/\./g, '');
  num = num.replace(/[^\d]/g, '');
  if (!num) return null;

  const amount = Number.parseInt(num, 10);
  return Number.isFinite(amount) ? amount : null;
}

function genRandomCode(len = 8) {
  const n = Math.max(1, Math.min(16, Number(len) || 6));
  let out = '';
  for (let i = 0; i < n; i++) {
    out += String(Math.floor(Math.random() * 10));
  }
  return out;
}

function genCustomCode(len, charset) {
  const n = Math.max(4, Math.min(16, Number(len) || 6));
  let chars = '0123456789';
  if (charset === 'letters') chars = 'abcdefghjkmnpqrstuvwxyz';
  else if (charset === 'mixed') chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < n; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  if (charset === 'numbers' && out[0] === '0') out = '1' + out.slice(1);
  return out;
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
  const payloadRaw = String(settings?.qris_static_payload || '');
  const payload = normalizeQrisPayload(payloadRaw);
  if (!payload) throw new Error('QRIS payload belum diatur');
  const dynamic = convertStaticQrisToDynamic(payload, amount);
  const png = await QRCode.toBuffer(dynamic, { errorCorrectionLevel: 'M', margin: 1, width: 420, type: 'png' });
  return await Jimp.read(png).then(img => img.quality(90).background(0xffffffff).getBufferAsync(Jimp.MIME_JPEG));
}

async function trySendWaToBuyer(settings, phone, message, orderId) {
  if (!settings || !settings.whatsapp_enabled) return;
  const p = String(phone || '').trim();
  if (!p) return;
  try {
    const { sendWA, whatsappStatus } = await import('./services/whatsappBot.mjs');
    if (whatsappStatus.connection !== 'open') throw new Error('Bot WhatsApp belum terhubung');
    await sendWA(p, message);
    markVoucherWaSentOk.run(orderId);
  } catch (e) {
    markVoucherWaSentErr.run(String(e?.message || e || ''), orderId);
  }
}

async function trySendWaPaymentSuccess(settings, invoiceId, methodLabel) {
  if (!settings || !settings.whatsapp_enabled) return;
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

    logger.info(`[WEBHOOK][payment-notif] Sending WA success notif to ${phone} inv=${invoiceId} method=${metode}`);
    await sendWA(phone, msg);
  } catch (e) {
    logger.error(`[WEBHOOK][payment-notif] WA success notif failed: ${e?.message || e}`);
  }
}

async function fulfillVoucherOrder(settings, orderId) {
  const ord = selectVoucherOrderById.get(orderId);
  if (!ord) throw new Error('Order tidak ditemukan');
  if (String(ord.status) === 'fulfilled' && ord.voucher_code) return { ok: true, already: true };
  if (String(ord.status) !== 'paid') return { ok: false, reason: 'not_paid' };

  let prefix = '';
  let codeLength = 8;
  let charset = 'mixed';
  try {
    const pkg = db.prepare('SELECT * FROM voucher_packages WHERE router_id IS ? AND profile_name = ?').get(ord.router_id ?? null, ord.profile_name);
    if (pkg) {
      prefix = String(pkg.prefix || '').trim();
      codeLength = Math.max(4, Math.min(16, Number(pkg.code_length) || 8));
      charset = String(pkg.charset || 'mixed');
    }
  } catch (e) {
    logger.error('[Fulfillment] Gagal query voucher_packages: ' + e.message);
  }

  let created = null;
  let attempt = 0;
  while (attempt < 10) {
    attempt++;
    const coreLen = Math.max(4, codeLength - prefix.length);
    const code = prefix + genCustomCode(coreLen, charset);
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
      throw e;
    }
  }
  if (!created) throw new Error('Gagal membuat voucher (kode duplikat terlalu sering)');

  markVoucherFulfilled.run(created.code, created.pass, created.comment, orderId);

  const msg =
    `🎫 *VOUCHER HOTSPOT*\n\n` +
    `✅ Pembayaran diterima via *QRIS Statis*\n` +
    `📦 Paket: *${ord.profile_name}* (${formatVoucherValidity(ord.validity)})\n` +
    `💰 Harga: Rp ${Number(ord.price || 0).toLocaleString('id-ID')}\n\n` +
    `👤 User: *${created.code}*\n` +
    `🔑 Pass: *${created.pass}*\n\n` +
    `Terima kasih.`;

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
    await whatsappSvc.sendWhatsAppMessage(donorPhone, msg);
    markDonationWaSentOk.run(donationOrderId);
    return { ok: true };
  } catch (err) {
    markDonationWaSentErr.run(err.message, donationOrderId);
    logger.warn(`[Donasi WA] Gagal kirim WA ke ${donorPhone}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}


// Meta WhatsApp Cloud API Public Webhook Endpoints
const metaWAService = require('./services/metaWhatsappService');
app.get('/api/meta-webhook', (req, res) => metaWAService.verifyWebhook(req, res));
app.post('/api/meta-webhook', (req, res) => metaWAService.processWebhookEvent(req, res));

// Fonnte WhatsApp Gateway Public Webhook Endpoint (Secured)
const fonnteWAService = require('./services/fonnteWhatsappService');
app.post(['/api/webhook/fonnte', '/api/fonnte-webhook'], express.json(), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const fonnteSecret = (getSetting('fonnte_webhook_secret', '') || getSetting('fonnte_token', '')).trim();
    if (fonnteSecret) {
      const authHeader = req.headers['authorization'] || req.headers['x-fonnte-token'] || '';
      const queryToken = req.query?.token || req.query?.secret || req.body?.token || req.body?.secret || '';
      const provided = (authHeader.replace(/^Bearer\s+/i, '').trim()) || String(queryToken).trim();
      if (!provided || provided !== fonnteSecret) {
        logger.warn(`[Fonnte Webhook Blocked] Unauthorized token attempt from IP: ${req.ip}`);
        return res.status(401).json({ status: false, error: 'Unauthorized Fonnte webhook' });
      }
    }

    const data = req.body || {};
    logger.info(`[Fonnte Webhook Received] From: ${data.sender || data.from || ''} - Message: "${data.message || data.text || ''}"`);
    const result = await fonnteWAService.processFonnteWebhook(data);
    res.json({ status: true, message: 'Webhook processed', handled: result?.handled || false });
  } catch (err) {
    logger.error('[Fonnte Webhook Error]', err.message);
    res.status(500).json({ status: false, error: err.message });
  }
});

app.post('/api/webhook/v1/payment-notif', multer().any(), async (req, res) => {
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

  const secret_key =
    (typeof body === 'object' && body ? (body.secret_key ?? body.secretKey ?? body.secret) : null) ??
    req.query?.secret_key ??
    req.query?.secretKey ??
    req.query?.secret ??
    req.get('x-webhook-token') ??
    req.get('x-webhook-secret') ??
    req.get('x-webhook-key') ??
    bearerToken;

  const serverSecret = getSettingsWithCache().webhook_secret || process.env.MY_WEBHOOK_SECRET;
  const expectedTrim = typeof serverSecret === 'string' ? serverSecret.trim() : '';
  const gotTrim = String(secret_key || '').trim();

  // Security: Only accept configured secret. Hardcoded fallback 'gobesnet-billing-secret-key' is strictly prohibited.
  const isSecretValid = expectedTrim.length > 0 && (gotTrim === expectedTrim);

  if (!isSecretValid) {
    logger.warn(`[WEBHOOK][payment-notif] Forbidden: secret_key mismatch. service=${String(service || '-')} (got: ${gotTrim ? '***' + gotTrim.slice(-3) : 'empty'}, expected: ***${expectedTrim.slice(-3)})`);
    return res.status(403).json({ ok: false, error: 'Forbidden', reason: 'secret_key_mismatch' });
  }

  // Tolak langsung aplikasi chat / pesan instan (WhatsApp, Telegram, SMS chat pribadi)
  const serviceLower = String(service || '').toLowerCase();
  const blockedServices = [
    'whatsapp', 'com.whatsapp', 'telegram', 'org.telegram', 'facebook',
    'orca', 'instagram', 'messaging', 'mms', 'line', 'wechat', 'viber'
  ];
  if (blockedServices.some(b => serviceLower.includes(b))) {
    logger.warn(`[WEBHOOK][payment-notif] Ignored: chat/social messaging service detected (${serviceLower})`);
    return res.status(422).json({ status: 'ignored', reason: 'chat_service_ignored', service: serviceLower });
  }

  // Safe debugging: log incoming request parameters (secrets masked)
  const sanitizeForLog = (obj) => {
    if (!obj || typeof obj !== 'object') return {};
    const clean = {};
    for (const key of Object.keys(obj)) {
      const kLc = key.toLowerCase();
      if (['secret', 'token', 'key', 'password', 'pass', 'authorization', 'cookie'].some(k => kLc.includes(k))) {
        clean[key] = '***';
      } else {
        clean[key] = obj[key];
      }
    }
    return clean;
  };
  logger.info(`[WEBHOOK][payment-notif] Debug params: query=${JSON.stringify(sanitizeForLog(req.query))} body=${JSON.stringify(sanitizeForLog(body))} headers=${JSON.stringify(sanitizeForLog(req.headers))}`);

  // Collect all potential text from request
  const extractedTexts = [];
  if (typeof body === 'string') {
    extractedTexts.push(body);
  } else if (body && typeof body === 'object') {
    for (const key of Object.keys(body)) {
      const val = body[key];
      if (typeof val === 'string' || typeof val === 'number') {
        const kLc = key.toLowerCase();
        if (['secret', 'token', 'key', 'password', 'pass'].some(k => kLc.includes(k))) continue;
        if (['service', 'app', 'packagename'].includes(kLc)) continue;
        extractedTexts.push(String(val));
      }
    }
  }
  if (req.query && typeof req.query === 'object') {
    for (const key of Object.keys(req.query)) {
      const val = req.query[key];
      if (typeof val === 'string' || typeof val === 'number') {
        const kLc = key.toLowerCase();
        if (['secret', 'token', 'key', 'password', 'pass'].some(k => kLc.includes(k))) continue;
        if (['service', 'app', 'packagename'].includes(kLc)) continue;
        extractedTexts.push(String(val));
      }
    }
  }
  if (req.rawBody && typeof req.rawBody === 'string') {
    const trimmedRaw = req.rawBody.trim();
    if (!trimmedRaw.startsWith('{') && !trimmedRaw.startsWith('[')) {
      extractedTexts.push(trimmedRaw);
    }
  }

  const rawText = Array.from(new Set(extractedTexts))
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');

  logger.info(`[WEBHOOK][payment-notif] IN service=${String(service || '-')} content="${rawText.replace(/\r?\n/g, ' ').slice(0, 500)}"`);

  const rawLower = rawText.toLowerCase();
  const chatOrInvoiceHints = [
    'bereaksi', 'reacted', 'membalas', 'tagihan manual', 'kode bayar qris',
    'rincian tagihan', 'portal pelanggan', 'silakan scan', 'mohon scan',
    'link login', 'pengingat tagihan', 'halo pelanggan', 'yth. pelanggan',
    'paket internet anda', 'sebelum tanggal jatuh tempo'
  ];
  if (chatOrInvoiceHints.some((h) => rawLower.includes(h))) {
    logger.warn(`[WEBHOOK][payment-notif] Ignored: chat/invoice quoting content detected ("${rawText.slice(0, 150)}")`);
    return res.status(422).json({ status: 'ignored', reason: 'chat_or_invoice_quoted_ignored' });
  }

  if (isAdOrPromoNotification(rawText)) {
    logger.warn(`[WEBHOOK][payment-notif] Ignored: ad/promotional notification detected ("${rawText.slice(0, 150)}")`);
    return res.status(422).json({ status: 'ignored', reason: 'ad_or_promo_filtered', message: 'Notifikasi iklan/promo otomatis diabaikan' });
  }

  try {
    const amount = parseRupiahAmountFromNotification(rawText);
    const ip = String((req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.ip || '');
    const ua = String(req.get('user-agent') || '');
    let notifId = null;
    try {
      const r = insertWebhookPaymentNotif.run(
        String(service || ''),
        rawText,
        amount != null ? amount : null,
        amount != null ? 1 : 0,
        ip,
        ua
      );
      notifId = Number(r?.lastInsertRowid || 0) || null;
    } catch (e) {
      logger.error(`[WEBHOOK][payment-notif] DB log insert failed: ${e && e.message ? e.message : String(e)}`);
    }

    let matchedInvoiceId = null;
    let matchedVoucherOrderId = null;
    let matchedDonationOrderId = null;
    let matchedTopupRequestId = null;
    if (amount != null) {
      try {
        const invCandidates = selectInvoiceByUniqueAmount.all(amount, amount);
        const vCandidates = selectVoucherOrderByUniqueAmount.all(amount, amount);
        const dCandidates = selectDonationOrderByUniqueAmount.all(amount, amount);
        const tCandidates = selectTopupOrderByUniqueAmount ? selectTopupOrderByUniqueAmount.all(amount, amount) : [];
        const totalCandidates = (Array.isArray(invCandidates) ? invCandidates.length : 0) + 
                                (Array.isArray(vCandidates) ? vCandidates.length : 0) +
                                (Array.isArray(dCandidates) ? dCandidates.length : 0) +
                                (Array.isArray(tCandidates) ? tCandidates.length : 0);

        if (totalCandidates === 1) {
          if (Array.isArray(invCandidates) && invCandidates.length === 1) {
            const inv = invCandidates[0];
          const invId = Number(inv.id || 0);
          const custId = Number(inv.customer_id || 0);
          if (invId > 0) {
            const noteLine = `AUTO-QRIS: cocok nominal unik Rp ${amount} (service=${String(service || '-')}, notif=${notifId || '-'})`;
            markInvoicePaidAppendNote.run('QRIS', noteLine, noteLine, notifId || null, invId);
            matchedInvoiceId = invId;

            if (notifId) {
              try { updateWebhookPaymentNotifMatchInvoice.run(invId, notifId); } catch {}
            }

            if (custId > 0) {
              const otherUnpaid = db.prepare("SELECT id FROM invoices WHERE customer_id=? AND status='unpaid' AND id!=?").all(custId, invId);
              if (otherUnpaid && otherUnpaid.length > 0) {
                const oNote = `AUTO-QRIS: lunas dari pembayaran gabungan QRIS Rp ${amount}`;
                for (const other of otherUnpaid) {
                  markInvoicePaidAppendNote.run('QRIS', oNote, oNote, notifId || null, other.id);
                }
              }

              if (String(inv.customer_status || '') === 'suspended') {
                const cnt = countUnpaidInvoicesForCustomer.get(custId);
                const unpaid = Number(cnt?.c || 0);
                if (unpaid === 0) {
                  try { await customerSvc.activateCustomer(custId); } catch (e) {
                    logger.error(`[WEBHOOK][payment-notif] Activate customer failed: ${e && e.message ? e.message : String(e)}`);
                  }
                }
              }
            }

            const methodLabel = service ? `QRIS (${String(service)})` : 'QRIS';
            try { await trySendWaPaymentSuccess(getSettingsWithCache(), invId, methodLabel); } catch {}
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
                `🧾 *No. Invoice:* #${invId}\n` +
                `📌 *Status:* LUNAS ✅`
              ).catch((e) => logger.warn('[WEBHOOK TTS] Error sending voice: ' + e.message));

              // Queue ke Soundbox Speaker Kasir Web
              try {
                const soundboxSvc = require('./services/soundboxService');
                soundboxSvc.queueSoundboxEvent({
                  type: 'invoice',
                  title: 'Tagihan #' + invId,
                  amount,
                  customerName
                });
              } catch (e) {
                logger.warn('[Soundbox] Webhook invoice event error: ' + (e?.message || e));
              }
            } catch (ttsErr) {
              logger.warn('[WEBHOOK] TTS voice notification error: ' + ttsErr.message);
            }
          }
          } else if (Array.isArray(vCandidates) && vCandidates.length === 1) {
            const ord = vCandidates[0];
            const ordId = Number(ord.id || 0);
            if (ordId > 0) {
              markVoucherPaid.run(notifId || null, ordId);
              matchedVoucherOrderId = ordId;
              logger.info(`[WEBHOOK][payment-notif] MATCH voucher_order=${ordId} amount=${amount}`);
              if (notifId) {
                try { updateWebhookPaymentNotifMatchVoucher.run(ordId, notifId); } catch {}
              }
              try {
                await fulfillVoucherOrder(getSettingsWithCache(), ordId);
              } catch (e) {
                logger.error(`[WEBHOOK][payment-notif] Voucher fulfill error: ${e?.message || e}`);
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
                    customerName: pkgName
                  });
                } catch (e) {
                  logger.warn('[Soundbox] Webhook voucher event error: ' + (e?.message || e));
                }
              } catch (ttsErr) {
                logger.warn('[WEBHOOK] TTS voucher voice notification error: ' + ttsErr.message);
              }
            }
          } else if (Array.isArray(dCandidates) && dCandidates.length === 1) {
            const don = dCandidates[0];
            const donId = Number(don.id || 0);
            if (donId > 0) {
              markDonationPaid.run(notifId || null, donId);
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
                    customerName: donorName
                  });
                } catch (e) {
                  logger.warn('[Soundbox] Webhook donation event error: ' + (e?.message || e));
                }
              } catch (ttsErr) {
                logger.warn('[WEBHOOK] TTS donation voice notification error: ' + ttsErr.message);
              }
            }
          } else if (Array.isArray(tCandidates) && tCandidates.length === 1) {
            const topup = tCandidates[0];
            const topupId = Number(topup.id || 0);
            const custId = Number(topup.customer_id || 0);
            const baseAmount = Number(topup.amount || 0);
            if (topupId > 0 && custId > 0 && baseAmount > 0) {
              if (markTopupPaid) {
                try { markTopupPaid.run(notifId || null, topupId); } catch (e) {
                  logger.error(`[WEBHOOK][payment-notif] markTopupPaid error: ${e?.message || e}`);
                }
              }
              matchedTopupRequestId = topupId;
              logger.info(`[WEBHOOK][payment-notif] MATCH customer_topup=${topupId} amount=${amount} baseAmount=${baseAmount}`);

              if (notifId && updateWebhookPaymentNotifMatchTopup) {
                try { updateWebhookPaymentNotifMatchTopup.run(topupId, notifId); } catch {}
              }

              let updatedBalance = 0;
              try {
                db.transaction(() => {
                  db.prepare('UPDATE customers SET balance = balance + ? WHERE id = ?').run(baseAmount, custId);
                  const custRow = db.prepare('SELECT balance FROM customers WHERE id = ?').get(custId);
                  updatedBalance = Number(custRow?.balance || 0);

                  let pObj = {};
                  try { pObj = topup.payment_payload ? JSON.parse(topup.payment_payload) : {}; } catch {}
                  pObj.paid_amount = amount;
                  pObj.balance_after = updatedBalance;
                  pObj.fulfilled_at = new Date().toISOString();
                  pObj.source = `AUTO-QRIS (service=${String(service || '-')}, notif=${notifId || '-'})`;
                  db.prepare('UPDATE customer_topup_requests SET payment_payload = ?, updated_at = NOW_LOCAL() WHERE id = ?')
                    .run(JSON.stringify(pObj), topupId);
                })();
              } catch (e) {
                logger.error(`[WEBHOOK][payment-notif] Top-up balance update error: ${e?.message || e}`);
              }

              try {
                const settings = getSettingsWithCache();
                const customer = db.prepare('SELECT name, phone FROM customers WHERE id = ?').get(custId);
                if (settings?.whatsapp_enabled && customer && customer.phone) {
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
                    await sendWA(customer.phone, waMsg);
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
                    customerName: custName
                  });
                } catch (e) {
                  logger.warn('[Soundbox] Webhook topup event error: ' + (e?.message || e));
                }
              } catch (ttsErr) {
                logger.warn('[WEBHOOK] TTS topup voice notification error: ' + ttsErr.message);
              }
            }
          }
        } else if (totalCandidates > 1) {
          const invIds = Array.isArray(invCandidates) ? invCandidates.map(x => x.id).join(',') : '';
          const vIds = Array.isArray(vCandidates) ? vCandidates.map(x => x.id).join(',') : '';
          const dIds = Array.isArray(dCandidates) ? dCandidates.map(x => x.id).join(',') : '';
          const tIds = Array.isArray(tCandidates) ? tCandidates.map(x => x.id).join(',') : '';
          logger.error(`[WEBHOOK][payment-notif] MATCH ambiguous: amount=${amount} invoices=[${invIds}] vouchers=[${vIds}] donations=[${dIds}] topups=[${tIds}]`);
        }
      } catch (e) {
        logger.error(`[WEBHOOK][payment-notif] MATCH error: ${e && e.message ? e.message : String(e)}`);
      }
    }

    if (amount != null) {
      logger.info(`[WEBHOOK][payment-notif] PARSED service=${String(service || '-')} amount=${amount}`);
      return res.status(200).json({ status: 'processed', parsed: true, amount, matched_invoice_id: matchedInvoiceId, matched_voucher_order_id: matchedVoucherOrderId, matched_donation_order_id: matchedDonationOrderId, matched_topup_request_id: matchedTopupRequestId });
    }

    logger.warn(`[WEBHOOK][payment-notif] FAILED parse or not incoming payment: "${rawText.replace(/\r?\n/g, ' ').slice(0, 500)}"`);
    return res.status(422).json({ status: 'ignored', reason: 'unparsed_or_not_incoming_payment', parsed: false, amount: null });
  } catch (err) {
    logger.error(`[WEBHOOK][payment-notif] ERROR ${err && err.stack ? err.stack : String(err)}`);
    return res.status(422).json({ status: 'error', reason: 'processing_error', parsed: false, amount: null });
  }
});

app.get('/webhook/digiflazz', (req, res) => {
  res.json({ success: true, message: 'OK. Use POST for Digiflazz webhook.' });
});
app.head('/webhook/digiflazz', (req, res) => res.status(200).end());
app.post('/webhook/digiflazz', async (req, res) => {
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
            if (settings.whatsapp_enabled) {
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
                  `Terima kasih telah bertransaksi!`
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
app.get('/isolated', _isolatedLimiter, async (req, res) => {
  try {
    const settings = getSettingsWithCache();
    
    // 1. Identifikasi pelanggan: Session, Query param (?q= / ?cid=), atau IP
    let customer = null;
    const searchQuery = String(req.query.q || req.query.lookup || req.query.cid || req.query.phone || '').trim();
    
    // Priority 1: Session login
    if (req.session && req.session.phone) {
      customer = customerSvc.findCustomerByAny(req.session.phone);
    }
    
    // Priority 2: Query search param (ID numerik pendek ditolak: enumerasi)
    if (!customer && searchQuery) {
      const digits = searchQuery.replace(/\D/g, '');
      const phoneLike = /^\+?[\d\s.()/-]+$/.test(searchQuery);
      if (!phoneLike || digits.length >= 9) {
        customer = customerSvc.findCustomerByAny(searchQuery);
      }
    }
    
    // Priority 3: IP-based detection
    let clientIp = '';
    if (!customer) {
      const rawIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() 
                  || req.ip 
                  || req.connection?.remoteAddress 
                  || '';
      clientIp = rawIp.replace(/^::ffff:/, '').trim();
      
      if (clientIp) {
        const allCustomers = customerSvc.getAllCustomers();
        customer = allCustomers.find(c => 
          (c.static_ip && c.static_ip === clientIp) || 
          (c.pppoe_remote_address && c.pppoe_remote_address === clientIp)
        );
        
        // MikroTik active PPP session lookup if still not found
        if (!customer && mikrotikService && typeof mikrotikService.getPppoeActive === 'function') {
          try {
            const activeUsers = await mikrotikService.getPppoeActive();
            if (Array.isArray(activeUsers)) {
              const match = activeUsers.find(u => u.address === clientIp);
              if (match && match.name) {
                customer = customerSvc.findCustomerByAny(match.name);
              }
            }
          } catch (e) {
            // Ignore Mikrotik query error
          }
        }
      }
    }
    
    // Check unpaid invoices
    let invoicesWithTokens = [];
    if (customer) {
      const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(customer.id);
      if (unpaidInvoices && unpaidInvoices.length > 0) {
        const tokenUtil = require('./utils/tokenUtil');
        invoicesWithTokens = unpaidInvoices.map(inv => ({
          ...inv,
          publicToken: tokenUtil.signPublicToken({
            invoiceId: inv.id,
            customerId: inv.customer_id,
            lookup: customer.phone || customer.pppoe_username || String(customer.id),
            exp: Date.now() + 60 * 60 * 1000  // 60 minutes
          }, settings.session_secret)
        }));
      }
    }
    
    // If customer is found, active, and has no unpaid invoices, redirect to dashboard
    if (customer && customer.status === 'active' && invoicesWithTokens.length === 0) {
      return res.redirect('/customer/dashboard');
    }
    
    // Resolve active gateway
    const paymentSvc = require('./services/paymentService');
    const sampleAmount = invoicesWithTokens[0] ? invoicesWithTokens[0].amount : 50000;
    const activeGateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, sampleAmount) || 'qris_static';

    res.render('isolated', {
      company: settings.company_header || 'My ISP',
      adminPhone: settings.company_phone || settings.company_whatsapp || '',
      address: settings.company_address || '',
      customer: customer || null,
      invoices: invoicesWithTokens,
      searchQuery,
      clientIp,
      activeGateway,
      settings,
      hasUnpaidInvoices: invoicesWithTokens.length > 0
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
      clientIp: '',
      activeGateway: 'qris_static',
      settings,
      hasUnpaidInvoices: false
    });
  }
});

// GET /isolated/status - untuk polling status pelanggan real-time
app.get('/isolated/status', (req, res) => {
  try {
    let customer = null;
    const queryLookup = String(req.query.q || req.query.cid || req.query.phone || '').trim();
    
    // Detection: Query, Session, atau IP
    if (queryLookup) {
      customer = customerSvc.findCustomerByAny(queryLookup);
    } else if (req.session && req.session.phone) {
      customer = customerSvc.findCustomerByAny(req.session.phone);
    } else {
      const rawIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() 
                  || req.ip 
                  || '';
      const cleanIp = rawIp.replace(/^::ffff:/, '').trim();
      
      if (cleanIp) {
        const allCustomers = customerSvc.getAllCustomers();
        customer = allCustomers.find(c => 
          (c.static_ip && c.static_ip === cleanIp) || 
          (c.pppoe_remote_address && c.pppoe_remote_address === cleanIp)
        );
      }
    }
    
    if (!customer) {
      return res.json({ 
        status: 'unknown',
        unpaid_count: 0,
        message: 'Pelanggan tidak ditemukan'
      });
    }
    
    const unpaidInvoices = billingSvc.getUnpaidInvoicesByCustomerId(customer.id);
    const isClean = customer.status === 'active' || unpaidInvoices.length === 0;
    
    res.json({
      status: isClean ? 'active' : customer.status,
      unpaid_count: unpaidInvoices.length,
      customer_id: customer.id,
      customer_name: customer.name,
      message: isClean 
        ? 'Layanan aktif, pembayaran telah selesai'
        : `Tersisa ${unpaidInvoices.length} tagihan belum dibayar`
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
    const tokenUtil = require('./utils/tokenUtil');
    const payload = tokenUtil.verifyPublicToken(token, settings.session_secret);
    
    if (!payload || String(payload.invoiceId) !== String(req.params.invoiceId)) {
      return res.status(401).json({ success: false, message: 'Token pembayaran tidak valid atau sudah kadaluarsa. Silakan refresh halaman.' });
    }
    
    const inv = billingSvc.getInvoiceById(req.params.invoiceId);
    if (!inv) return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });
    if (inv.status === 'paid') return res.json({ success: false, paid: true, message: 'Tagihan ini sudah lunas!' });
    
    const cust = customerSvc.getCustomerById(inv.customer_id);
    if (!cust) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

    const paymentSvc = require('./services/paymentService');
    const gateway = paymentSvc.resolveConfiguredGatewayForAmount(settings, inv.amount);
    if (!gateway) {
      return res.status(400).json({ success: false, message: 'Metode pembayaran QRIS belum dikonfigurasi di server.' });
    }

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const appUrl = settings.app_url || `${protocol}://${host}`;
    const QRCode = require('qrcode');
    const periodText = `${inv.period_month}/${inv.period_year}`;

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
      if (!qrDataUrl && settings.qris_static_qr_url) {
        qrDataUrl = settings.qris_static_qr_url;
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

      billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'tripay',
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload
      });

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

      billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'midtrans',
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload
      });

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

      billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'duitku',
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload
      });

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

      billingSvc.updatePaymentInfo(inv.id, {
        gateway: 'xendit',
        order_id: result.order_id,
        link: result.link,
        reference: result.reference,
        payload: result.payload
      });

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
  
  // QRIS Static
  if (settings.qris_static_enabled && settings.qris_static_payload) {
    channels.push({
      code: 'QRIS_STATIC',
      name: '🟦 QRIS Statis (Instant)',
      enabled: true
    });
  }
  
  // Tripay
  if (settings.tripay_enabled && settings.tripay_api_key) {
    channels.push({
      code: 'TRIPAY',
      name: '💳 Transfer Bank / E-Wallet (Tripay)',
      enabled: true
    });
  }
  
  // Midtrans
  if (settings.midtrans_enabled && settings.midtrans_server_key) {
    channels.push({
      code: 'MIDTRANS',
      name: '💳 Midtrans Snap',
      enabled: true
    });
  }
  
  // Xendit
  if (settings.xendit_enabled && settings.xendit_api_key) {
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
    isLoggedIn: !!(req.session && req.session.phone)
  });
});

// Route: Syarat & Ketentuan (Terms of Service / TOS) untuk Google Play Store & Pelanggan
app.get(['/terms-of-service', '/terms', '/tos', '/syarat-ketentuan'], (req, res) => {
  const settings = getSettingsWithCache() || {};
  res.render('tos', {
    company: String(settings.company_header || '').trim() || 'Gobes Net',
    settings,
    isLoggedIn: !!(req.session && req.session.phone)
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
app.get(['/download/app', '/download/apk', '/downloads/gobesnet-billing.apk', '/download/gobesnet-billing.apk', '/downloads/GobesNetCustomer.apk', '/download/GobesNetCustomer.apk'], (req, res) => {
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
  const crypto = require('crypto');
  const targetPath = candidates.find(p => {
    if (!fs.existsSync(p)) return false;
    if (!expectedSha) return true;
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
    const baseUrl = String(getSetting('app_url', '') || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const loginLink = `${baseUrl}/customer/login`;
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(status).send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,Segoe UI,Arial; margin:0; background:#0b1220; color:#e5e7eb} .wrap{max-width:520px;margin:0 auto;padding:24px} .card{background:#0f172a;border:1px solid rgba(148,163,184,.18);border-radius:14px;padding:18px} h1{font-size:18px;margin:0 0 8px} p{margin:0 0 12px;color:#cbd5e1;line-height:1.45} a{display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 14px;border-radius:10px}</style></head><body><div class="wrap"><div class="card"><h1>${title}</h1><p>${detail || ''}</p><a href="${loginLink}">Buka Portal Pelanggan</a></div></div></body></html>`);
  };
  try {
    const filename = String(req.params.filename || '');
    const safeName = path.basename(filename);
    if (!safeName || safeName !== filename) return sendPretty(404, 'QRIS tidak ditemukan', 'Link QRIS tidak valid.');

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
    const baseUrl = String(getSetting('app_url', '') || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const loginLink = `${baseUrl}/customer/login`;
    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(status).send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,Segoe UI,Arial; margin:0; background:#0b1220; color:#e5e7eb} .wrap{max-width:520px;margin:0 auto;padding:24px} .card{background:#0f172a;border:1px solid rgba(148,163,184,.18);border-radius:14px;padding:18px} h1{font-size:18px;margin:0 0 8px} p{margin:0 0 12px;color:#cbd5e1;line-height:1.45} a{display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 14px;border-radius:10px}</style></head><body><div class="wrap"><div class="card"><h1>${title}</h1><p>${detail || ''}</p><a href="${loginLink}">Buka Portal Pelanggan</a></div></div></body></html>`);
  };
  try {
    // QRIS pembayaran WiFi pelanggan: nominal persis permintaan, TANPA
    // batas minimum donasi. Payload hanya dari qris_static_payload.
    const amount = Math.max(0, Math.floor(Number(req.query.amount || 0) || 0));
    const settings = getSettingsWithCache();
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

// Helper: Ensure unique nominal for donation order
function ensureDonationOrderQrisUnique(baseAmount, donorPhone, donorName, notes) {
  const base = Math.max(DONATION_QRIS.minimumIdr, Math.floor(Number(baseAmount) || DONATION_QRIS.minimumIdr));
  try { uniqueCodeService.cleanupExpiredPendingOrders(); } catch (_) {}
  const existing = db.prepare(`SELECT id, qris_unique_code, qris_amount_unique FROM public_donation_orders
    WHERE status='pending' AND donor_phone=? AND amount=? AND COALESCE(notes,'')=? ORDER BY id DESC LIMIT 1`)
    .get(donorPhone, base, notes || '');
  if (existing) return { orderId: existing.id, uniqueCode: existing.qris_unique_code, amountUnique: existing.qris_amount_unique, baseAmount: base, reused: true };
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
app.post(['/donasi/create', '/api/donasi/create'], (req, res) => {
  try {
    if (!getDonationQrisConfig(getSettingsWithCache()).configured) {
      return res.status(503).json({ success: false, message: 'QR donasi Gobes Net sedang dinonaktifkan.' });
    }
    const { name, phone, amount, notes, installId } = req.body || {};
    const donorName = String(name || 'Hamba Allah').trim();
    const donorPhone = String(phone || '').trim();
    const requestedAmount = parseInt(amount, 10);
    if (Number.isFinite(requestedAmount) && requestedAmount < DONATION_QRIS.minimumIdr) {
      return res.status(400).json({ success: false, message: 'Donasi aktivasi premium lifetime minimal Rp250.000 untuk 1 device.' });
    }
    const baseAmount = Math.max(DONATION_QRIS.minimumIdr, requestedAmount || DONATION_QRIS.minimumIdr);
    if (!installId || !isValidInstallId(installId)) {
      return res.status(400).json({ success: false, message: 'ID instalasi tidak valid. Ambil ID persis dari menu Pengaturan Sidebar.' });
    }
    const donorNotes = [String(notes || '').trim(),
      installId ? 'ID Instalasi: ' + formatInstallId(installId) : '']
      .filter(Boolean).join(' | ');

    if (!donorPhone || donorPhone.length < 8) {
      return res.status(400).json({ success: false, message: 'Nomor WhatsApp wajib diisi (minimal 8 digit).' });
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
    logger.error(`[Donasi Create] Error: ${e.message}`);
    return res.status(500).json({ success: false, message: e.message });
  }
});

// Endpoint Status Donasi (Real-time Polling)
app.get(['/donasi/status/:orderId', '/api/donasi/status/:orderId'], (req, res) => {
  try {
    const orderId = Number(req.params.orderId || 0);
    const order = selectDonationOrderById.get(orderId);
    if (!order) return res.status(404).json({ success: false, message: 'Order donasi tidak ditemukan' });

    return res.json({
      success: true,
      orderId: order.id,
      status: order.status,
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
app.post(['/donasi/confirm', '/api/donasi/confirm'], async (req, res) => {
  try {
    if (!getDonationQrisConfig(getSettingsWithCache()).configured) {
      return res.status(503).json({ success: false, message: 'QR donasi Gobes Net sedang dinonaktifkan.' });
    }
    const { orderId, name, phone, amount, notes, installId } = req.body || {};
    let donId = Number(orderId || 0);
    let ord = donId > 0 ? selectDonationOrderById.get(donId) : null;

    if (!ord) {
      const donorName = String(name || 'Hamba Allah').trim();
      const donorPhone = String(phone || '').trim();
      const requestedAmount = parseInt(amount, 10);
      if (Number.isFinite(requestedAmount) && requestedAmount < DONATION_QRIS.minimumIdr) {
        return res.status(400).json({ success: false, message: 'Donasi aktivasi premium lifetime minimal Rp250.000 untuk 1 device.' });
      }
      if (installId && !isValidInstallId(installId)) {
        return res.status(400).json({ success: false, message: 'ID instalasi tidak valid. Ambil ID persis dari menu Pengaturan Sidebar.' });
      }
      const baseAmount = Math.max(DONATION_QRIS.minimumIdr, requestedAmount || DONATION_QRIS.minimumIdr);
      if (!donorPhone || donorPhone.length < 8) {
        return res.status(400).json({ success: false, message: 'Nomor WhatsApp tidak valid' });
      }
      const donorNotes = [String(notes || '').trim(),
        installId ? 'ID Instalasi: ' + formatInstallId(installId) : '']
        .filter(Boolean).join(' | ');
      const created = ensureDonationOrderQrisUnique(baseAmount, donorPhone, donorName, donorNotes);
      donId = created.orderId;
      ord = selectDonationOrderById.get(donId);
    }

    if (!(req.session && req.session.isAdmin) && ord.status !== 'paid') {
      return res.json({ success:true, pending:true, orderId:donId, message:'Konfirmasi diterima, menunggu verifikasi manual. Kirim bukti transfer + ID instalasi lewat WhatsApp 082316968658; kode aktivasi lifetime sekali pakai khusus device Anda diberikan sesudah terverifikasi.' });
    }
    if (ord.status !== 'paid') markDonationPaid.run(null, donId);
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
    logger.error(`[Donasi] Error processing donation confirmation: ${e.message}`);
    return res.status(500).json({ success: false, message: e.message });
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
    isPublicNoc: !(req.session?.isAdmin || req.session?.isCashier),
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
    res.json(isStaff ? data : nocService.toPublicNocData(data));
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
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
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
      logger.warn(`[NOC AI] Data NOC gagal dimuat: ${err.message}`);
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
      logger.warn(`[NOC AI] AI tidak tersedia (${err.code || 'error'}): ${err.message}`);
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
    logger.error(`[NOC AI] ask error: ${err.message}`);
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
    logger.error(`[NOC AI] tts error: ${err.message}`);
    return res.status(502).json({ ok: false, error: 'Gagal membuat audio. Silakan coba lagi.' });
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
  if (!['admin', 'root', 'cashier', 'tech'].includes(payload.role)) return null;
  try {
    if (payload.role === 'admin' || payload.role === 'root') {
      const adminUser = String(getSetting('admin_username', 'admin') || '').trim();
      if (!payload.username ||
          String(payload.username).toLowerCase() !== adminUser.toLowerCase()) return null;
    } else {
      const table = payload.role === 'tech' ? 'technicians' : 'cashiers';
      const id = payload.role === 'tech'
        ? (payload.techId || payload.id) : (payload.cashierId || payload.id);
      if (!id) return null;
      const row = db.prepare(`SELECT id, name, is_active FROM ${table} WHERE id = ?`).get(id);
      if (!row || !(row.is_active === 1 || row.is_active === '1' || row.is_active === true)) return null;
      payload.name = payload.name || row.name;
    }
  } catch (_) { return null; }
  return payload;
}
function requireVoiceApiAuth(req, res, next) {
  // 1. Session web resmi: admin = admin, kasir = bukan admin.
  if (req.session?.isAdmin) {
    req.voiceRole = 'admin'; req.voiceIsAdmin = true;
    req.voiceAiName = (typeof req.session.adminUser === 'string'
      ? req.session.adminUser : req.session.adminUser?.name) || 'Admin';
    return next();
  }
  if (req.session?.isCashier) {
    req.voiceRole = 'cashier'; req.voiceIsAdmin = false;
    req.voiceAiName = req.session.cashierName || req.session.cashierUser?.name ||
      req.session.cashierUsername || 'Kasir';
    return next();
  }
  // APK mengirim Bearer staf DAN x-api-token hasil sinkron settings.
  // Token settings yang basi (sudah dirotasi server) tidak boleh
  // menutupi Bearer staf yang masih sah: coba semua kandidat.
  const candidates = [req.headers.authorization, req.headers['x-access-token'],
    req.headers['x-api-token'], req.query?.token, req.body?.apiToken]
    .filter(Boolean);
  // 2. Token API staf: teknisi/kasir diterima sebagai role-nya sendiri,
  // BUKAN dinaikkan menjadi admin. Hanya admin/root yang isAdmin.
  let staff = null;
  for (const candidate of candidates) {
    staff = verifyVoiceStaffToken(candidate);
    if (staff) break;
  }
  if (staff) {
    req.voiceRole = staff.role;
    req.voiceIsAdmin = staff.role === 'admin' || staff.role === 'root';
    req.voiceAiName = staff.name || staff.username ||
      (staff.role === 'tech' ? 'Teknisi' : staff.role === 'cashier' ? 'Kasir' : 'Admin');
    req.voiceStaff = staff;
    return next();
  }
  // 3. Token layanan terkonfigurasi di settings (bukan dari body.isAdmin).
  const configuredToken = (getSetting('voice_api_token', '') || '').trim();
  if (configuredToken && candidates.some(c =>
      String(c).replace(/^Bearer\s+/i, '').trim() === configuredToken)) {
    req.voiceAiAuthorized = true; req.voiceAiName = 'GobesNet Voice AI';
    req.voiceRole = 'admin'; req.voiceIsAdmin = true;
    return next();
  }
  logger.warn(`[Security Alert] Unauthorized Voice AI API request from IP: ${req.ip}`);
  return res.status(401).json({ ok: false, error: 'Unauthorized Voice AI Token' });
}

app.post(['/api/voice-assistant/ask', '/admin/api/voice-assistant/ask'], requireVoiceApiAuth, express.json(), async (req, res) => {
  if (rejectLockedPremium(req, res, 'voice_assistant', 'Voice AI')) return;
  try {
    const rawQuestion = String(req.body.message || '').trim();
    if (!rawQuestion) {
      return res.status(400).json({ ok: false, error: 'Pesan suara atau teks tidak boleh kosong.' });
    }

    const senderName = req.voiceAiName ||
      (typeof req.session?.adminUser === 'string' ? req.session.adminUser : req.session?.adminUser?.name) || 'Admin';
    const answer = await telegramAi.askAi({
      question: rawQuestion,
      senderName,
      // Teknisi/kasir tidak pernah dinaikkan menjadi admin di Voice AI.
      isAdmin: Boolean(req.voiceIsAdmin),
      extraContext: {
        phone: req.voiceStaff?.phone || req.session?.adminUser?.phone || '',
        role: req.voiceRole || 'admin',
        req
      }
    });

    const cleanDisplay = typeof telegramAi.cleanAiResponse === 'function' ? telegramAi.cleanAiResponse(answer) : answer;
    const speechText = voiceTts.cleanTextForSpeech ? voiceTts.cleanTextForSpeech(cleanDisplay) : cleanDisplay;

    res.json({
      ok: true,
      text: cleanDisplay,
      speechText
    });
  } catch (err) {
    logger.error('[VoiceAssistant Root API] Error: ' + err.message);
    res.status(500).json({ ok: false, error: err.message || 'Gagal memproses AI' });
  }
});

app.get(['/api/voice-assistant/tts', '/admin/api/voice-assistant/tts'], requireVoiceApiAuth, async (req, res) => {
  if (rejectLockedPremium(req, res, 'voice_assistant', 'Voice AI')) return;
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
    logger.error('[VoiceTTS Root API] Error: ' + err.message);
    res.status(500).send('Error generate TTS: ' + err.message);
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
                require('./services/voucherOmzetService').startVoucherCacheWarmer();
            } catch (warmErr) {
                logger.warn('[VoucherWarmer] gagal start: ' + warmErr.message);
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
                        require('./services/voucherOmzetService').startVoucherCacheWarmer();
                    } catch (warmErr) {
                        logger.warn('[VoucherWarmer] gagal start: ' + warmErr.message);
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

if (getSetting('whatsapp_enabled', false)) {
  const gwType = getSetting('wa_gateway_type', 'baileys');
  if (gwType === 'baileys') {
    import('./services/whatsappBot.mjs')
      .then((mod) => mod.startWhatsAppBot())
      .catch((err) => logger.error('Gagal memulai WhatsApp bot (Baileys):', err));
  }
}

if (getSetting('telegram_enabled', false)) {
  const { initTelegram } = require('./services/telegramBot');
  initTelegram();
}

// Mulai cron jobs (generate tagihan otomatis, dll)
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
