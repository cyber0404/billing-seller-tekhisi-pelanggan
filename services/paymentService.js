/**
 * Service: Integrasi Payment Gateway (Multi-Gateway)
 * Diadaptasi dari alur gembok-simple
 */
const axios = require('axios');
const crypto = require('crypto');
const { getSettingsWithCache } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const moneyPolicy = require('../utils/moneyRolePolicy');

/**
 * Secret/kode gateway SATU bentuk: spasi pinggir hasil salin-tempel
 * di pengaturan dibuang di SEMUA jalur (buat transaksi, channel,
 * verifikasi webhook, cek terkonfigurasi). Dulu verify memakai
 * kunci ter-trim dari pemanggil sedangkan buat transaksi memakai
 * kunci mentah, sehingga signature/auth gateway tidak cocok.
 */
function gatewaySecret(v) { return String(v ?? '').trim(); }
function gatewayMode(v) { return String(v ?? '').trim().toLowerCase(); }
function strictGatewayAmount(v) {
  const n = (typeof v === 'number' && Number.isSafeInteger(v)) ? v
    : (/^\d+$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : NaN);
  return Number.isSafeInteger(n) && n > 0 && n <= 100000000 ? n : null;
}
function newGatewayOrderId(prefix, id) {
  // Audit32: suffix acak, bukan hanya Date.now() (bentrok ms sama).
  return `${String(prefix || 'INV').toUpperCase()}-${id}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * SATU format + SATU resolver secret token publik untuk semua alur
 * (halaman /isolated, quick-qris, cek tagihan publik, bukti bayar
 * invoice/voucher, polling status). Dulu /isolated memakai format
 * utils/tokenUtil sedangkan bukti bayar memakai format lokal
 * customerPortal dengan runtime-secret masing-masing, sehingga
 * token dari halaman isolir ditolak jalur bukti bayar (dan
 * sebaliknya) terutama bila session_secret masih bawaan.
 * Format: base64url(JSON payload) + '.' + base64url(HMAC-SHA256).
 * Lookup (nomor/username) tidak pernah masuk payload terbaca.
 */
let runtimePublicTokenSecret = null;
function resolvePublicTokenSecret(settings) {
  const raw = settings && typeof settings === 'object'
    ? settings.session_secret : settings;
  const secret = String(raw || '').trim();
  const insecure = new Set(['', 'default-secret',
    'change-this-to-random-secret-key',
    'rahasia-portal-pelanggan-default-ganti-ini',
    'rahasia-api-pelanggan-gobesnet-default', 'your-session-secret',
    'secret', 'session-secret']);
  if (!insecure.has(secret)) return secret;
  if (!runtimePublicTokenSecret) {
    runtimePublicTokenSecret = crypto.randomBytes(32).toString('hex');
  }
  return runtimePublicTokenSecret;
}
function b64urlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function signPublicToken(payload, settingsOrSecret) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const clean = { ...payload };
  delete clean.lookup;
  if (!Number.isSafeInteger(clean.exp) || clean.exp <= Date.now() ||
      clean.exp > Date.now() + 7 * 24 * 60 * 60 * 1000) return '';
  const body = b64urlEncode(JSON.stringify(clean));
  const sig = b64urlEncode(crypto.createHmac('sha256',
    resolvePublicTokenSecret(settingsOrSecret)).update(body).digest());
  return body + '.' + sig;
}
function verifyPublicToken(token, settingsOrSecret) {
  const raw = String(token || '').trim();
  if (!raw || raw.length > 2048) return null;
  const parts = raw.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = b64urlEncode(crypto.createHmac('sha256',
    resolvePublicTokenSecret(settingsOrSecret)).update(parts[0]).digest());
  if (expected.length !== parts[1].length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts[1]))) return null;
  try {
    const b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(
      b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64').toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Number.isSafeInteger(payload.exp) || Date.now() > payload.exp ||
        payload.exp > Date.now() + 7 * 24 * 60 * 60 * 1000) return null;
    delete payload.lookup;
    return payload;
  } catch (_) { return null; }
}

/**
 * Bukti gagal TANPA transaksi gateway (audit25): penolakan
 * sebelum request terkirim (gateway nonaktif/kredensial/nominal),
 * jawaban penolakan eksplisit gateway (HTTP 4xx / success:false),
 * atau request terbukti tidak sampai (DNS/koneksi ditolak).
 * Hanya kegagalan seperti ini yang boleh meng-expire pending
 * topup + melepas idempotency agar retry bisa. Timeout/reset/
 * HTTP 5xx/link tidak terbaca = belum pasti (transaksi mungkin
 * sudah dibuat dan callback bisa datang), tidak ditandai.
 */
function gatewayNoTransactionError(message) {
  const e = new Error(message);
  e.definiteNoEffect = true;
  e.gatewayNoTransaction = true;
  return e;
}
function isGatewayNoTransactionError(e) {
  return Boolean(e && (e.gatewayNoTransaction === true ||
    e.definiteNoEffect === true));
}

/**
 * Helper: Format pesan error dari response API Gateway agar tampil manusiawi & cantik
 */
function formatGatewayError(gatewayName, error) {
  const respData = error.response ? error.response.data : null;
  let cleanMsg = '';

  if (respData) {
    if (typeof respData === 'string') {
      cleanMsg = respData;
    } else if (Array.isArray(respData.error_messages) && respData.error_messages.length > 0) {
      cleanMsg = respData.error_messages.join(', ');
    } else if (respData.message) {
      cleanMsg = respData.message;
    } else if (respData.statusMessage) {
      cleanMsg = respData.statusMessage;
    } else if (respData.error_code) {
      cleanMsg = respData.error_code;
    } else {
      try {
        cleanMsg = JSON.stringify(respData);
      } catch (e) {
        cleanMsg = String(respData);
      }
    }
  } else {
    cleanMsg = error.message || String(error || 'Terjadi kesalahan pada Payment Gateway');
  }

  logger.error(`[${gatewayName}] Error: ${cleanMsg}`);
  const status = Number(error.response && error.response.status || 0);
  // Audit32: 408/409/429 (dan 425) ambigu — transaksi mungkin
  // sudah dibuat; bukan bukti tidak ada transaksi.
  const provenNoTransaction = isGatewayNoTransactionError(error) ||
    (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)) ||
    ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(String(error.code || ''));
  const formatted = new Error(`${gatewayName}: ${cleanMsg}`);
  if (provenNoTransaction) {
    formatted.definiteNoEffect = true;
    formatted.gatewayNoTransaction = true;
  }
  return formatted;
}

/**
 * Generate fallback email based on phone number
 */
function getFallbackEmail(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return `cust${digits || '08123456789'}@gobes.my.id`;
}

/**
 * Normalize phone number for Payment Gateway
 */
function normalizePhone(phone) {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('0')) {
    digits = '62' + digits.slice(1);
  } else if (!digits.startsWith('62')) {
    digits = '62' + digits;
  }
  return digits;
}

/**
 * Tripay: Membuat Transaksi
 */
async function createTripayTransaction(invoice, customer, method = 'QRIS', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  const apiKey = gatewaySecret(settings.tripay_api_key);
  const privateKey = gatewaySecret(settings.tripay_private_key);
  const merchantCode = gatewaySecret(settings.tripay_merchant_code);
  const isLive = ['live', 'production'].includes(gatewayMode(settings.tripay_mode));
  
  // Kredensial saja tidak cukup: gateway yang dimatikan admin
  // (enabled=false) tidak boleh membuat order yang callback-nya
  // nanti ditolak/dimatikan sehingga uang pelanggan nyangkut.
  if (!isGatewayConfigured(settings, 'tripay')) {
    throw gatewayNoTransactionError('Tripay Error: Tripay belum aktif atau pengaturan API Key, Private Key, atau Merchant Code belum lengkap.');
  }

  const baseUrl = isLive 
    ? 'https://tripay.co.id/api/transaction/create' 
    : 'https://tripay.co.id/api-sandbox/transaction/create';

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const merchantRef = newGatewayOrderId(prefix, invoice.id);
  const amount = strictGatewayAmount(invoice.amount);
  if (amount === null) {
    throw gatewayNoTransactionError('Tripay Error: Nominal tagihan wajib integer rupiah.');
  }

  const signature = crypto.createHmac('sha256', privateKey)
    .update(merchantCode + merchantRef + amount)
    .digest('hex');

  const finalAppUrl = appUrl || settings.app_url || '';
  const phone = normalizePhone(customer.phone || '0');
  const email = customer.email || getFallbackEmail(phone);
  const itemName =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet Periode ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const sku = String(opts.sku || invoice.sku || `ITEM-${invoice.id}`).trim() || `ITEM-${invoice.id}`;
  const callbackPath = String(opts.callbackPath || '/customer/payment/callback');
  const returnPath = String(opts.returnPath || '/customer/dashboard');

  const payload = {
    method: method,
    merchant_ref: merchantRef,
    amount: amount,
    customer_name: customer.name || 'Pelanggan',
    customer_email: email,
    customer_phone: phone,
    order_items: [
      {
        sku: sku,
        name: itemName,
        price: amount,
        quantity: 1
      }
    ],
    signature: signature,
    callback_url: finalAppUrl ? `${finalAppUrl}${callbackPath}` : undefined,
    return_url: finalAppUrl ? `${finalAppUrl}${returnPath}` : undefined
  };

  try {
    const res = await axios.post(baseUrl, payload, {
      headers: { Authorization: `Bearer ${apiKey}` }, timeout: 15000
    });
    
    if (res.data && res.data.success) {
      if (!res.data.data || !res.data.data.checkout_url) {
        throw new Error('Tripay menerima permintaan tetapi link pembayaran tidak terbaca; status transaksi belum pasti.');
      }
      return {
        success: true,
        link: res.data.data.checkout_url,
        reference: res.data.data.reference,
        order_id: merchantRef,
        payload: res.data.data
      };
    }
    throw gatewayNoTransactionError(res.data.message || 'Gagal membuat transaksi di Tripay');
  } catch (error) {
    throw formatGatewayError('Tripay', error);
  }
}

/**
 * Midtrans: Membuat Transaksi (Snap)
 */
async function createMidtransTransaction(invoice, customer, method = 'snap', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  const serverKey = gatewaySecret(settings.midtrans_server_key);
  const isLive = ['live', 'production'].includes(gatewayMode(settings.midtrans_mode));
  
  if (!isGatewayConfigured(settings, 'midtrans')) {
    throw gatewayNoTransactionError('Midtrans Error: Midtrans belum aktif atau Server Key belum diatur di pengaturan.');
  }
  if (strictGatewayAmount(invoice.amount) === null || strictGatewayAmount(invoice.amount) < 10000) {
    throw gatewayNoTransactionError('Midtrans Error: Nominal di bawah minimum Midtrans Rp 10.000.');
  }

  const baseUrl = isLive
    ? 'https://app.midtrans.com/snap/v1/transactions'
    : 'https://app.sandbox.midtrans.com/snap/v1/transactions';

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const orderId = newGatewayOrderId(prefix, invoice.id);
  const finalAppUrl = appUrl || settings.app_url || '';
  const phone = normalizePhone(customer.phone || '0');
  const email = customer.email || getFallbackEmail(phone);
  const itemName =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const sku = String(opts.sku || invoice.sku || `ITEM-${invoice.id}`).trim() || `ITEM-${invoice.id}`;
  const returnPath = String(opts.returnPath || '/customer/dashboard');
  
  const payload = {
    transaction_details: {
      order_id: orderId,
      gross_amount: strictGatewayAmount(invoice.amount)
    },
    customer_details: {
      first_name: customer.name,
      email: email,
      phone: phone
    },
    item_details: [{
      id: sku,
      price: strictGatewayAmount(invoice.amount),
      quantity: 1,
      name: itemName
    }]
  };

  // Jika method bukan 'snap', kita batasi pembayarannya
  if (method !== 'snap') {
    const methodMap = {
      'QRIS': ['gopay', 'qris'],
      'MANDIRIVA': ['echannel'],
      'BRIVA': ['bri_va'],
      'BNIVA': ['bni_va'],
      'BCAVA': ['bca_va'],
      'PERMATAVA': ['permata_va']
    };
    if (methodMap[method]) {
      payload.enabled_payments = methodMap[method];
    }
  }

  if (finalAppUrl) {
    payload.callbacks = {
      finish: `${finalAppUrl}${returnPath}`,
      error: `${finalAppUrl}${returnPath}`,
      pending: `${finalAppUrl}${returnPath}`
    };
  }

  const auth = Buffer.from(serverKey + ':').toString('base64');

  try {
    const res = await axios.post(baseUrl, payload, {
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Basic ${auth}`
      }, timeout: 15000
    });

    if (!res.data || !res.data.redirect_url) {
      throw new Error('Midtrans menerima permintaan tetapi link pembayaran tidak terbaca; status transaksi belum pasti.');
    }
    return {
      success: true,
      link: res.data.redirect_url,
      reference: res.data.token,
      order_id: orderId,
      payload: res.data
    };
  } catch (error) {
    throw formatGatewayError('Midtrans', error);
  }
}

/**
 * Xendit: Membuat Invoice (Checkout Link)
 */
async function createXenditTransaction(invoice, customer, method = 'xendit', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  const apiKey = gatewaySecret(settings.xendit_api_key);
  
  if (!isGatewayConfigured(settings, 'xendit')) {
    throw gatewayNoTransactionError('Xendit Error: Xendit belum aktif, API Key, atau Callback Token belum diatur di pengaturan. Link tidak dibuat agar pembayaran tidak masuk tanpa kredit.');
  }
  if (strictGatewayAmount(invoice.amount) === null || strictGatewayAmount(invoice.amount) < 1000) {
    throw gatewayNoTransactionError('Xendit Error: Nominal di bawah minimum Xendit Rp 1.000.');
  }

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const orderId = newGatewayOrderId(prefix, invoice.id);
  const finalAppUrl = appUrl || settings.app_url || '';
  const phone = normalizePhone(customer.phone || '0');
  const email = customer.email || getFallbackEmail(phone);
  const itemName =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Internet ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const description =
    String(opts.description || invoice.description || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet Periode ${invoice.period_month}/${invoice.period_year}`
      : itemName);
  const returnPath = String(opts.returnPath || '/customer/dashboard');

  const payload = {
    external_id: orderId,
    amount: strictGatewayAmount(invoice.amount),
    description: description,
    invoice_duration: 86400, // 24 jam
    customer: {
      given_names: customer.name,
      email: email,
      mobile_number: phone
    },
    success_redirect_url: `${finalAppUrl}${returnPath}`,
    failure_redirect_url: `${finalAppUrl}${returnPath}`,
    currency: 'IDR',
    items: [{
      name: itemName,
      quantity: 1,
      price: strictGatewayAmount(invoice.amount)
    }]
  };

  // Jika user memilih metode spesifik di Xendit
  if (method !== 'xendit') {
    const methodMap = {
      'QRIS': ['QRIS'],
      'MANDIRIVA': ['MANDIRI'],
      'BRIVA': ['BRI'],
      'BNIVA': ['BNI'],
      'BCAVA': ['BCA'],
      'PERMATAVA': ['PERMATA']
    };
    if (methodMap[method]) {
      payload.payment_methods = methodMap[method];
    }
  }

  const auth = Buffer.from(apiKey + ':').toString('base64');

  try {
    const res = await axios.post('https://api.xendit.co/v2/invoices', payload, {
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json'
      }, timeout: 15000
    });

    if (!res.data || !res.data.invoice_url) {
      throw new Error('Xendit menerima permintaan tetapi link pembayaran tidak terbaca; status transaksi belum pasti.');
    }
    return {
      success: true,
      link: res.data.invoice_url,
      reference: res.data.id,
      order_id: orderId,
      payload: res.data
    };
  } catch (error) {
    throw formatGatewayError('Xendit', error);
  }
}

/**
 * Duitku: Membuat Transaksi (Checkout Link via Inquiry)
 */
async function createDuitkuTransaction(invoice, customer, method = 'duitku', appUrl = '', opts = {}) {
  const settings = getSettingsWithCache();
  const merchantCode = gatewaySecret(settings.duitku_merchant_code);
  const apiKey = gatewaySecret(settings.duitku_api_key);
  const isLive = ['live', 'production'].includes(gatewayMode(settings.duitku_mode));
  
  if (!isGatewayConfigured(settings, 'duitku')) {
    throw gatewayNoTransactionError('Duitku Error: Duitku belum aktif atau Merchant Code/API Key belum diatur.');
  }
  if (strictGatewayAmount(invoice.amount) === null || strictGatewayAmount(invoice.amount) < 1000) {
    throw gatewayNoTransactionError('Duitku Error: Nominal di bawah minimum Duitku Rp 1.000.');
  }

  const baseUrl = isLive 
    ? 'https://passport.duitku.com/webapi/api/merchant/v2/inquiry'
    : 'https://passport-sandbox.duitku.com/webapi/api/merchant/v2/inquiry';

  const prefix = String(opts.orderPrefix || 'INV').toUpperCase();
  const orderId = newGatewayOrderId(prefix, invoice.id);
  const amount = strictGatewayAmount(invoice.amount);
  const finalAppUrl = appUrl || settings.app_url || '';
  const productDetails =
    String(opts.itemName || invoice.item_name || '').trim() ||
    (invoice.period_month && invoice.period_year
      ? `Tagihan Internet ${invoice.period_month}/${invoice.period_year}`
      : `Pembayaran #${invoice.id}`);
  const callbackPath = String(opts.callbackPath || '/customer/payment/callback');
  const returnPath = String(opts.returnPath || '/customer/dashboard');

  // Signature: md5(merchantCode + merchantOrderId + paymentAmount + apiKey)
  const signature = crypto.createHash('md5')
    .update(merchantCode + orderId + amount + apiKey)
    .digest('hex');

  const payload = {
    merchantCode,
    paymentAmount: amount,
    merchantOrderId: orderId,
    productDetails: productDetails,
    email: customer.email || getFallbackEmail(customer.phone),
    phoneNumber: normalizePhone(customer.phone),
    customerVaName: customer.name,
    callbackUrl: `${finalAppUrl}${callbackPath}`,
    returnUrl: `${finalAppUrl}${returnPath}`,
    signature,
    expiryPeriod: 1440 // 24 jam
  };

  const methodMap = {
    'QRIS': 'DQ',
    'MANDIRIVA': 'M2',
    'BRIVA': 'BR',
    'BNIVA': 'I1',
    'BCAVA': 'BC',
    'PERMATAVA': 'BT'
  };
  const methodKey = String(method || '').trim().toUpperCase();
  payload.paymentMethod = methodMap[methodKey] || 'DQ';

  try {
    const res = await axios.post(baseUrl, payload, { timeout: 15000 });
    if (res.data && res.data.paymentUrl) {
      return {
        success: true,
        link: res.data.paymentUrl,
        reference: res.data.reference || orderId,
        order_id: orderId,
        payload: res.data
      };
    }
    throw gatewayNoTransactionError(res.data.statusMessage || 'Gagal mendapatkan payment URL dari Duitku');
  } catch (error) {
    throw formatGatewayError('Duitku', error);
  }
}

/**
 * Verifikasi Webhook Signature (Tripay)
 */
function verifyTripayWebhook(jsonBody, signature, privateKey) {
  // Kunci kosong TIDAK pernah sah: signature dengan kunci kosong
  // bisa dihitung siapa pun. Perbandingan timing-safe.
  if (!String(privateKey || '').trim() || !String(signature || '').trim()) return false;
  const callbackSignature = crypto.createHmac('sha256', gatewaySecret(privateKey))
    .update(String(jsonBody ?? ''))
    .digest('hex');
  return moneyPolicy.timingSafeStringEqual(callbackSignature, String(signature).trim().toLowerCase());
}

/**
 * Verifikasi Webhook Signature (Midtrans)
 */
function verifyMidtransWebhook(body, serverKey) {
  if (!String(serverKey || '').trim()) return false;
  const { order_id, status_code, gross_amount, signature_key } = body || {};
  if (!order_id || !status_code || gross_amount === undefined || !signature_key) return false;
  const hash = crypto.createHash('sha512')
    .update(String(order_id) + String(status_code) + String(gross_amount) + gatewaySecret(serverKey))
    .digest('hex');
  return moneyPolicy.timingSafeStringEqual(hash, String(signature_key).trim().toLowerCase());
}

/**
 * Verifikasi Webhook Signature (Duitku)
 */
function verifyDuitkuWebhook(body, apiKey, expectedMerchantCode) {
  if (!String(apiKey || '').trim()) return false;
  const { merchantCode, amount, merchantOrderId, signature } = body || {};
  if (!merchantCode || amount === undefined || !merchantOrderId || !signature) return false;
  // Audit32: merchantCode body wajib sama konfigurasi bila diberikan.
  if (expectedMerchantCode !== undefined &&
      String(merchantCode).trim() !== gatewaySecret(expectedMerchantCode)) return false;
  const hash = crypto.createHash('md5')
    .update(String(merchantCode).trim() + String(amount) + String(merchantOrderId) + gatewaySecret(apiKey))
    .digest('hex');
  return moneyPolicy.timingSafeStringEqual(hash, String(signature).trim().toLowerCase());
}

/**
 * Tripay: Mendapatkan Daftar Metode Pembayaran Aktif
 */
async function getTripayChannels() {
  const settings = getSettingsWithCache();
  const apiKey = gatewaySecret(settings.tripay_api_key);
  const isLive = ['live', 'production'].includes(gatewayMode(settings.tripay_mode));
  
  if (!isGatewayConfigured(settings, 'tripay')) return [];

  const baseUrl = isLive
    ? 'https://tripay.co.id/api/merchant/payment-channel'
    : 'https://tripay.co.id/api-sandbox/merchant/payment-channel';

  try {
    const res = await axios.get(baseUrl, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 3000
    });
    
    if (!res.data || !res.data.success) {
      logger.error('[Tripay] Response tidak success:', res.data);
      return [];
    }
    
    const allChannels = res.data.data || [];
    const activeChannels = allChannels.filter(ch => ch.active === true);
    
    logger.info(`[Tripay] Total channels: ${allChannels.length}, Active: ${activeChannels.length}`);
    return activeChannels;
  } catch (error) {
    logger.error('[Tripay] Gagal ambil channel:', error.message);
    return [];
  }
}

function isEnabledFlag(val) {
  // Audit44 #2: satu definisi boolean legacy (ya/aktif/on/1).
  return require('../utils/backupSchedule').parseBooleanSetting(val, false);
}

function isGatewayConfigured(settings, gateway) {
  const g = String(gateway || '').trim().toLowerCase();
  if (g === 'qris_static') {
    return (
      require('../utils/backupSchedule').parseBooleanSetting(settings?.qris_static_enabled, true) &&
      Boolean(String(settings?.qris_static_payload || settings?.qris_string || settings?.qris_payload || settings?.qris_static_qr_url || '').trim())
    );
  }
  if (g === 'tripay') {
    return (
      isEnabledFlag(settings?.tripay_enabled) &&
      gatewaySecret(settings?.tripay_api_key) &&
      gatewaySecret(settings?.tripay_private_key) &&
      gatewaySecret(settings?.tripay_merchant_code)
    );
  }
  if (g === 'midtrans') {
    return isEnabledFlag(settings?.midtrans_enabled) && gatewaySecret(settings?.midtrans_server_key);
  }
  if (g === 'xendit') {
    // Callback token kosong = callback lunas pasti ditolak 401,
    // jadi link tidak boleh dibuat sama sekali (uang masuk
    // tanpa kredit). Token wajib ikut syarat terkonfigurasi.
    return Boolean(isEnabledFlag(settings?.xendit_enabled) &&
      gatewaySecret(settings?.xendit_api_key) &&
      gatewaySecret(settings?.xendit_callback_token));
  }
  if (g === 'duitku') {
    return (
      isEnabledFlag(settings?.duitku_enabled) &&
      gatewaySecret(settings?.duitku_merchant_code) &&
      gatewaySecret(settings?.duitku_api_key)
    );
  }
  return false;
}

function resolveConfiguredGateway(settings) {
  const def = String(settings?.default_gateway || 'tripay').trim().toLowerCase();
  const order = ['qris_static', 'tripay', 'midtrans', 'xendit', 'duitku'];
  if (!order.includes(def)) return null; // Audit32: default tak dikenal, jangan fallback diam-diam
  if (isGatewayConfigured(settings, def)) return def;
  for (const g of order) {
    if (isGatewayConfigured(settings, g)) return g;
  }
  return null;
}

function resolveConfiguredGatewayForAmount(settings, amount) {
  const amt = Number(amount || 0) || 0;
  const min = {
    qris_static: 0,
    tripay: 0,
    midtrans: 10000,
    xendit: 1000,
    duitku: 1000
  };

  const def = String(settings?.default_gateway || 'tripay').trim().toLowerCase();
  if (!['qris_static', 'tripay', 'midtrans', 'xendit', 'duitku'].includes(def)) return null;
  const fallbackOrder = ['qris_static', 'tripay', 'xendit', 'duitku', 'midtrans'];

  const ok = (g) => {
    if (g === 'qris_static') {
      const enabled = isGatewayConfigured(settings, 'qris_static');
      if (!enabled) return false;
      const minAmt = min[g] ?? 0;
      return amt >= minAmt;
    }
    if (!isGatewayConfigured(settings, g)) return false;
    const minAmt = min[g] ?? 0;
    return amt >= minAmt;
  };

  if (ok(def)) return def;

  for (const g of fallbackOrder) {
    if (g === def) continue;
    if (ok(g)) return g;
  }

  return null;
}

/**
 * Audit33 S4: SATU resolver expiry pembayaran semua jalur
 * (web/API invoice/topup seller/pelanggan/voucher). Expiry dari
 * payload gateway didahulukan; bawaan mengikuti parameter buat
 * transaksi tiap gateway (Xendit invoice_duration 86400 dtk,
 * Duitku expiryPeriod 1440 mnt, Tripay/Midtrans tanpa expiry
 * eksplisit di request = null, bukan paksa 24 jam karangan).
 * Manual/QRIS statis: 24 jam jendela verifikasi manual.
 */
function resolvePaymentExpiresAt(gateway, result) {
  const g = String(gateway || '').trim().toLowerCase();
  const p = result && result.payload ? result.payload : null;
  const tryDate = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const t = new Date(v); const ms = t.getTime();
    return Number.isFinite(ms) && ms > 0 ? t.toISOString() : null;
  };
  const tryUnix = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    const d = new Date(n > 1e12 ? n : n * 1000);
    return Number.isFinite(d.getTime()) && d.getTime() > 0 ? d.toISOString() : null;
  };
  if (p) {
    const found =
      tryUnix(p.expired_time ?? p.expiredTime) ||
      tryDate(p.expired_at ?? p.expiredAt) ||
      tryDate(p.expiry_date ?? p.expiryDate) ||
      tryDate(p.expiration_date ?? p.expirationDate) ||
      tryDate(p.expiry_time ?? p.expiryTime);
    if (found) return found;
  }
  return gatewayDefaultExpiresAtIso(g);
}
function gatewayDefaultExpiresAtIso(gateway, nowMs = Date.now()) {
  const g = String(gateway || '').trim().toLowerCase();
  const base = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (g === 'xendit') return new Date(base + 86400 * 1000).toISOString();
  if (g === 'duitku') return new Date(base + 1440 * 60 * 1000).toISOString();
  if (g === 'manual' || g === 'qris_static' || g === 'qris') return new Date(base + 24 * 60 * 60 * 1000).toISOString();
  return null; // tripay/midtrans: expiry gateway tidak dikarang
}

// Audit34 S18+F3: satu klaim link aktif per tagihan lintas
// metode/gateway + tolak saat maintenance restore.
function withPaymentLinkClaim(gateway, fn) {
  return async function (invoice, customer, method, appUrl, opts = {}) {
    const db = require('../config/database');
    const m34 = require('./moneyAudit34Service');
    m34.assertNotMaintenance(db);
    // Gateway per-invoice tidak boleh membayar Januari/Februari
    // sendirian melompati tunggakan lama: order hanya dibuat
    // bila basis bayar-dulu persis tagihan ini sendirian.
    // Basis gabungan/di luar basis ditolak jujur (definite
    // tanpa transaksi) dan diarahkan QRIS gabungan. Voucher/
    // topup/seller (prefix lain) tidak disentuh guard ini.
    const prefixGuard = String(opts.orderPrefix || 'INV').toUpperCase();
    if (prefixGuard === 'INV') {
      const guard = require('./uniqueCodeService')
        .gatewayInvoiceBasisGuard(invoice && invoice.id);
      if (!guard.ok) throw gatewayNoTransactionError(guard.message);
      if (strictGatewayAmount(invoice && invoice.amount) !== guard.basisTotal) {
        throw gatewayNoTransactionError(
          'Nominal gateway tidak sama total basis bayar-dulu; link tidak dibuat, muat ulang tagihan.');
      }
    }
    const entityType = String(opts.orderPrefix || 'invoice').toLowerCase();
    const entityId = invoice && invoice.id;
    const claim = require('./moneyAudit33Service').claimPaymentLinkCreation(db, {
      entityType, entityId, gateway, method });
    if (!claim.claimed) {
      const e = new Error(claim.reason || 'Link pembayaran sedang dibuat; tunggu sebentar.');
      e.code = 'PAYMENT_LINK_CLAIM_HELD'; throw e;
    }
    try {
      const result = await fn(invoice, customer, method, appUrl, opts);
      require('./moneyAudit33Service').completePaymentLinkClaim(db, claim.key);
      return result;
    } catch (e) {
      // Gagal terbukti tanpa transaksi gateway: lepas klaim.
      if (isGatewayNoTransactionError && isGatewayNoTransactionError(e)) {
        require('./moneyAudit33Service').releasePaymentLinkClaim(db, claim.key, true);
      }
      throw e;
    }
  };
}

module.exports = {
  resolvePaymentExpiresAt, gatewayDefaultExpiresAtIso,
  createTripayTransaction: withPaymentLinkClaim('tripay', createTripayTransaction),
  createMidtransTransaction: withPaymentLinkClaim('midtrans', createMidtransTransaction),
  createXenditTransaction: withPaymentLinkClaim('xendit', createXenditTransaction),
  createDuitkuTransaction: withPaymentLinkClaim('duitku', createDuitkuTransaction),
  gatewayNoTransactionError,
  isGatewayNoTransactionError,
  getTripayChannels,
  verifyTripayWebhook,
  verifyMidtransWebhook,
  verifyDuitkuWebhook,
  getFallbackEmail,
  isGatewayConfigured,
  resolveConfiguredGateway,
  resolveConfiguredGatewayForAmount,
  _gatewaySecret: gatewaySecret,
  resolvePublicTokenSecret,
  signPublicToken,
  verifyPublicToken,
  isEnabledFlag, formatGatewayError, strictGatewayAmount, newGatewayOrderId
};

