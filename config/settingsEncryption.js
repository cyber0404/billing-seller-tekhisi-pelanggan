/**
 * Settings Encryption & Decryption
 * Untuk encrypt/decrypt sensitive fields di settings.json
 */
const crypto = require('crypto');
const { logger } = require('./logger');

// Master key untuk encryption (bisa dari environment variable)
// PENTING: Ganti dengan key yang aman di production
const MASTER_KEY = process.env.SETTINGS_MASTER_KEY || 'default-master-key-change-this-in-production';

function getMasterKeyForString(keyStr) {
  const hash = crypto.createHash('sha256');
  hash.update(keyStr || '');
  return hash.digest();
}

// Normalize master key ke 32 bytes untuk AES-256
function getMasterKey() {
  return getMasterKeyForString(MASTER_KEY);
}

// List field yang harus di-encrypt
const SENSITIVE_FIELDS = [
  'genieacs_password',
  'admin_password',
  'admin_api_key',
  'mikrotik_password',
  'tripay_api_key',
  'tripay_private_key',
  'midtrans_server_key',
  'telegram_bot_token',
  'xendit_api_key',
  'xendit_callback_token',
  'duitku_api_key',
  'session_secret',
  'webhook_secret',
  'digiflazz_api_key',
  'digiflazz_webhook_secret',
  'gemini_api_key',
  'openai_api_key',
  'deepseek_api_key',
  'groq_api_key',
  'openrouter_api_key',
  'custom_ai_api_key',
  'fonnte_token',
  'fonnte_webhook_secret',
  'meta_access_token',
  'meta_verify_token',
  'meta_app_secret',
  'radius_secret',
  'olt_password',
  'voice_api_token',
  'qris_static_payload',
  'donation_qris_payload',
  // Audit45 #1: alias payload QRIS ikut terenkripsi/tersamar.
  'qris_string',
  'qris_payload',
  'donation_qris_string'
];
// Kunci secret baru di masa depan ikut tersamar walau belum masuk daftar.
const SENSITIVE_KEY_PATTERN = /(password|secret|api_?key|private_?key|server_?key|access_?token|bot_?token|verify_?token|callback_?token|_token|_payload|qris_string)$/i;

/**
 * Encrypt value menggunakan AES-256-GCM
 */
function encryptValue(value) {
  if (!value || typeof value !== 'string') return value;
  
  try {
    const masterKey = getMasterKey();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
    
    let encrypted = cipher.update(value, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    
    const authTag = cipher.getAuthTag();
    
    // Format: iv:authTag:encrypted
    return `enc:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
  } catch (error) {
    logger.error(`[encryption] Error encrypting value: ${error.message}`);
    return value;
  }
}

function decryptWithKey(encryptedValue, key) {
  const parts = encryptedValue.split(':');
  if (parts.length !== 4) {
    throw new Error('Invalid encrypted value format');
  }
  
  const [prefix, ivHex, authTagHex, encrypted] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  
  return decrypted;
}

/**
 * Decrypt value
 */
function decryptValue(encryptedValue) {
  if (!encryptedValue || typeof encryptedValue !== 'string') return encryptedValue;
  if (!encryptedValue.startsWith('enc:')) return encryptedValue; // Belum di-encrypt
  
  const primaryKey = getMasterKey();
  try {
    return decryptWithKey(encryptedValue, primaryKey);
  } catch (error) {
    // If decryption fails, and primaryKey is not the default fallback key, try the fallback key
    const defaultSecret = 'default-master-key-change-this-in-production';
    if (MASTER_KEY !== defaultSecret) {
      try {
        const fallbackKey = getMasterKeyForString(defaultSecret);
        const decrypted = decryptWithKey(encryptedValue, fallbackKey);
        logger.info('[encryption] Successfully decrypted value using default fallback key. It will be re-encrypted using the new key upon next save.');
        return decrypted;
      } catch (fallbackError) {
        // Both primary key and fallback key failed
        logger.error(`[encryption] Error decrypting value (both primary and fallback keys failed): ${fallbackError.message}`);
      }
    } else {
      logger.error(`[encryption] Error decrypting value: ${error.message}`);
    }
    return encryptedValue;
  }
}

/**
 * Encrypt sensitive fields dalam settings object
 */
function encryptSettings(settings) {
  const encrypted = { ...settings };
  
  SENSITIVE_FIELDS.forEach(field => {
    if (encrypted[field]) {
      encrypted[field] = encryptValue(encrypted[field]);
    }
  });
  
  return encrypted;
}

/**
 * Decrypt sensitive fields dalam settings object
 */
function decryptSettings(settings) {
  const decrypted = { ...settings };
  
  SENSITIVE_FIELDS.forEach(field => {
    if (decrypted[field]) {
      decrypted[field] = decryptValue(decrypted[field]);
    }
  });
  
  return decrypted;
}

/**
 * Mask sensitive values untuk display (show first 4 & last 4 chars)
 */
function maskValue(value) {
  if (!value || typeof value !== 'string') return value;
  // Samarkan penuh: potongan awal/akhir secret tidak ditampilkan.
  return '••••••••';
}

/**
 * Get masked settings untuk display di UI
 */
function getMaskedSettings(settings) {
  const masked = { ...settings };
  
  Object.keys(masked).forEach(field => {
    if (masked[field] && isSensitiveField(field)) {
      masked[field] = maskValue(masked[field]);
    }
  });
  
  return masked;
}

/**
 * Check apakah field adalah sensitive
 */
function isSensitiveField(field) {
  return SENSITIVE_FIELDS.includes(field) || SENSITIVE_KEY_PATTERN.test(String(field || ''));
}

module.exports = {
  encryptValue,
  decryptValue,
  encryptSettings,
  decryptSettings,
  maskValue,
  getMaskedSettings,
  isSensitiveField,
  SENSITIVE_FIELDS
};
