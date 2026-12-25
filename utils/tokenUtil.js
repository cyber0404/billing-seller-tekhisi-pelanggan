/**
 * Token utility untuk public payment tokens
 * Digunakan untuk polling status pembayaran tanpa memerlukan session login
 */
const crypto = require('crypto');

let runtimeTokenSecret = null;

/**
 * Memastikan secret yang digunakan kuat dan bukan default publik
 */
function resolveSecureSecret(secret) {
  const s = String(secret || '').trim();
  const insecure = new Set([
    '',
    'default-secret',
    'change-this-to-random-secret-key',
    'rahasia-portal-pelanggan-default-ganti-ini',
    'rahasia-api-pelanggan-gobesnet-default',
    'your-session-secret',
    'secret'
  ]);

  if (!s || insecure.has(s)) {
    if (!runtimeTokenSecret) {
      runtimeTokenSecret = crypto.randomBytes(32).toString('hex');
    }
    return runtimeTokenSecret;
  }
  return s;
}

/**
 * Sign public token untuk payment (HMAC-SHA256)
 * @param {Object} payload - Data: {invoiceId, customerId, lookup, exp}
 * @param {string} secret - Session secret
 * @returns {string} Base64-encoded token
 */
function signPublicToken(payload, secret) {
  try {
    const invoiceId = payload && payload.invoiceId;
    const customerId = payload && payload.customerId;
    const exp = payload && payload.exp;
    if (!Number.isSafeInteger(invoiceId) || invoiceId <= 0 ||
        !Number.isSafeInteger(customerId) || customerId <= 0 ||
        !Number.isSafeInteger(exp) || exp <= Date.now() ||
        exp > Date.now() + 7 * 24 * 60 * 60 * 1000) return '';
    const effectiveSecret = resolveSecureSecret(secret);
    // Hanya identitas tagihan + kedaluwarsa; lookup (nomor/username)
    // tidak ikut terbaca siapa pun yang memegang token.
    const json = JSON.stringify({ invoiceId, customerId, exp });
    const signature = crypto
      .createHmac('sha256', effectiveSecret)
      .update(json)
      .digest('hex');
    
    const tokenData = {
      data: json,
      sig: signature
    };
    
    return Buffer.from(JSON.stringify(tokenData)).toString('base64');
  } catch (e) {
    console.error('[signPublicToken] Error:', e.message);
    return '';
  }
}

/**
 * Verify public token dengan proteksi Constant-Time (Timing Attack Safe)
 * @param {string} token - Base64-encoded token
 * @param {string} secret - Session secret
 * @returns {Object|null} Payload if valid, null if invalid/expired
 */
function verifyPublicToken(token, secret) {
  try {
    if (!token || typeof token !== 'string' || token.length > 2048) return null;
    const effectiveSecret = resolveSecureSecret(secret);
    
    // Normalisasi base64 dan url-safe base64
    let base64Str = token.trim().replace(/-/g, '+').replace(/_/g, '/');
    while (base64Str.length % 4) {
      base64Str += '=';
    }
    
    const decoded = Buffer.from(base64Str, 'base64').toString('utf8');
    const tokenData = JSON.parse(decoded);
    
    const { data, sig } = tokenData;
    if (!data || !sig || typeof sig !== 'string') {
      return null;
    }

    const expectedSig = crypto
      .createHmac('sha256', effectiveSecret)
      .update(data)
      .digest('hex');
    
    // Constant-time comparison untuk mencegah Timing Attack
    const sigBuf = Buffer.from(sig, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (sigBuf.length !== expectedBuf.length) {
      return null;
    }
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    
    const payload = JSON.parse(data);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !Number.isSafeInteger(payload.invoiceId) || payload.invoiceId <= 0 ||
        !Number.isSafeInteger(payload.customerId) || payload.customerId <= 0 ||
        !Number.isSafeInteger(payload.exp) || Date.now() > payload.exp ||
        payload.exp > Date.now() + 7 * 24 * 60 * 60 * 1000) {
      return null;
    }
    return { invoiceId: payload.invoiceId, customerId: payload.customerId, exp: payload.exp };
  } catch (e) {
    return null;
  }
}

module.exports = {
  signPublicToken,
  verifyPublicToken
};
