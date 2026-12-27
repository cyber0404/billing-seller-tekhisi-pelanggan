/**
 * Settings Middleware
 * Untuk access control & validation pada settings endpoints
 */
const { logger } = require('../config/logger');
const { validateSettings } = require('../config/settingsValidator');
const { getMaskedSettings } = require('../config/settingsEncryption');
const { revokeStaleSessionRoles } = require('../utils/roleSession');

/**
 * Admin utama = sesi isAdmin (akun admin tunggal Imam).
 * isSuperAdmin tidak pernah diset login mana pun, jadi syarat
 * lama membuat API settings selalu 403 untuk admin utama.
 * Kasir (isCashier) tetap ditolak.
 */
function isMainAdmin(req) {
  return Boolean(req && req.session && req.session.isAdmin);
}
function requireSuperAdmin(req, res, next) {
  revokeStaleSessionRoles(req.session, ['admin']);
  if (isMainAdmin(req)) {
    return next();
  }

  logger.warn(`[settings] Unauthorized settings access attempt from ${req.ip}`);
  return res.status(403).json({
    error: 'Forbidden - Super Admin access required'
  });
}

/**
 * Validate settings sebelum save
 */
function validateSettingsMiddleware(req, res, next) {
  try {
    let settings = req.body;

    // Audit43 #6: boolean settings satu definisi; nilai asing
    // ditolak terang (400), tidak diam-diam jadi false.
    const moneyStatus43 = require('../utils/moneyStatus');
    for (const field of moneyStatus43.BOOLEAN_SETTING_FIELDS) {
      if (!(field in settings) || settings[field] === undefined) continue;
      const value = settings[field] === null ? '' : settings[field];
      const norm = moneyStatus43.normalizeBooleanSetting(field, value);
      if (!norm.ok) {
        return res.status(400).json({
          error: 'Validation failed',
          errors: [`${field} harus berupa boolean (true/false); nilai tidak dikenal ditolak, pengaturan lama tidak diubah.`]
        });
      }
      settings[field] = norm.value;
    }

    // Trim string fields yang sensitive terhadap whitespace
    const stringTrimFields = ['office_lat', 'office_lng', 'company_phone', 'company_email'];
    stringTrimFields.forEach(field => {
      if (field in settings && typeof settings[field] === 'string') {
        settings[field] = settings[field].trim();
      }
    });

    // Validate
    const validation = validateSettings(settings);
    if (!validation.valid) {
      return res.status(400).json({
        error: 'Validation failed',
        errors: validation.errors
      });
    }

    // Attach validated settings ke request
    req.validatedSettings = settings;
    next();
  } catch (error) {
    logger.error(`[settings] Validation error: ${error.message}`);
    return res.status(500).json({
      error: 'Internal server error'
    });
  }
}

/**
 * Secret settings tampil UTUH khusus admin utama (Imam
 * 2026-12-27). Penyamaran hanya untuk sesi bukan admin
 * utama; kasir/teknisi/seller/portal/publik tidak pernah
 * menerima nilai secret dari API ini (requireSuperAdmin).
 */
function maskSensitiveValues(req, res, next) {
  const originalJson = res.json.bind(res);

  res.json = function(data) {
    if (data && data.settings && !isMainAdmin(req)) {
      data.settings = getMaskedSettings(data.settings);
    }
    return originalJson(data);
  };

  next();
}

/**
 * Log settings access
 */
function logSettingsAccess(req, res, next) {
  const originalJson = res.json.bind(res);

  res.json = function(data) {
    if (req.method === 'POST' || req.method === 'PUT') {
      // Log perubahan settings secret UTUH khusus jalur admin
      // utama (Imam 2026-12-27): nilai yang dikirim dicatat
      // apa adanya, tidak disamarkan.
      logger.info(`[settings] Settings ${req.method} by ${req.session?.adminUser || req.session?.username || 'unknown'}`, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
        changes: isMainAdmin(req) ? (req.validatedSettings || req.body || {}) : undefined
      });
    }
    return originalJson(data);
  };

  next();
}

/**
 * Rate limiting untuk settings endpoints
 */
function rateLimitSettings(req, res, next) {
  // Simple rate limiting: max 10 requests per minute per IP
  const key = `settings:${req.ip}`;
  const store = req.app.locals.rateLimitStore || new Map();

  if (!store.has(key)) {
    store.set(key, { count: 1, resetTime: Date.now() + 60000 });
    req.app.locals.rateLimitStore = store;
    return next();
  }

  const limit = store.get(key);
  if (Date.now() > limit.resetTime) {
    limit.count = 1;
    limit.resetTime = Date.now() + 60000;
    return next();
  }

  if (limit.count >= 10) {
    logger.warn(`[settings] Rate limit exceeded for ${req.ip}`);
    return res.status(429).json({
      error: 'Too many requests - please try again later'
    });
  }

  limit.count++;
  next();
}

module.exports = {
  isMainAdmin,
  requireSuperAdmin,
  validateSettingsMiddleware,
  maskSensitiveValues,
  logSettingsAccess,
  rateLimitSettings
};
