const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { logger } = require('./logger');

let runtimeSessionSecret = null;
function getSecureSessionSecretFallback() {
  if (!runtimeSessionSecret) {
    runtimeSessionSecret = crypto.randomBytes(32).toString('hex');
  }
  return runtimeSessionSecret;
}

// Cache untuk settings dengan timestamp
let settingsCache = null;
let settingsCacheTime = 0;
const CACHE_DURATION = 2000; // 2 detik

// File system watcher untuk auto-reload settings
const settingsPath = path.join(__dirname, '../settings.json');
let watcher = null;

// Helper untuk baca settings.json secara dinamis
function getSettings() {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) || {};
    
    // Secure fallback for session_secret
    const insecureSecrets = new Set([
      '',
      'change-this-to-random-secret-key',
      'rahasia-portal-pelanggan-default-ganti-ini',
      'rahasia-api-pelanggan-gobesnet-default',
      'your-session-secret',
      'secret',
      'session-secret'
    ]);
    if (!settings.session_secret || insecureSecrets.has(String(settings.session_secret).trim())) {
      settings.session_secret = getSecureSessionSecretFallback();
    }

    // Sanitasi QRIS Payload secara real-time (Hanya blokir akun penyerang spesifik Boku Labs / Tipzy)
    const isGobesNet = String(settings.company_header || settings.company_name || 'GOBESNET').toUpperCase().includes('GOBESNET');
    const gobesnetQrisPayload = '';
    const rawQris = String(settings.qris_static_payload || '');
    const isAttackerQris = rawQris.includes('Boku Labs') || rawQris.includes('ID1026517082354') || rawQris.includes('G563443239') || rawQris.toLowerCase().includes('tipzy');
    if (isAttackerQris) {
      const safeFallback = isGobesNet ? gobesnetQrisPayload : '';
      settings.qris_static_payload = safeFallback;
      try {
        const diskSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        diskSettings.qris_static_payload = safeFallback;
        fs.writeFileSync(settingsPath, JSON.stringify(diskSettings, null, 2), 'utf-8');
      } catch (_) {}
    }

    const fallbackTz = 'Asia/Jakarta';
    const tz = typeof settings.timezone === 'string' ? settings.timezone.trim() : '';

    if (!tz) {
      settings.timezone = fallbackTz;
      return settings;
    }

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
      settings.timezone = tz;
    } catch (e) {
      settings.timezone = fallbackTz;
    }

    return settings;
  } catch (error) {
    logger.error(`[settings] Error reading settings.json: ${error.message}`);
    return {};
  }
}

// Helper untuk baca settings.json dengan cache
function getSettingsWithCache() {
  const now = Date.now();
  if (!settingsCache || (now - settingsCacheTime) > CACHE_DURATION) {
    settingsCache = getSettings();
    settingsCacheTime = now;
  }
  return settingsCache;
}

// Helper untuk mendapatkan nilai setting dengan fallback
function getSetting(key, defaultValue = null) {
  const settings = getSettingsWithCache();
  return settings[key] !== undefined ? settings[key] : defaultValue;
}

// Helper untuk mendapatkan multiple settings
// Satu sumber jeda broadcast: Broadcast manual/otomatis, Pengaturan,
// cron tanggal 28, dan waGuard semua membaca/menulis lewat helper ini
// (kunci whatsapp_broadcast_delay di settings.json), clamp sama
// 15-60 detik agar tampilan antarhalaman tidak pernah beda.
function normalizeBroadcastDelaySeconds(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return 15;
  return Math.min(60, Math.max(15, n));
}
function getBroadcastDelaySeconds() {
  return normalizeBroadcastDelaySeconds(getSetting('whatsapp_broadcast_delay', 15));
}
function saveBroadcastDelaySeconds(value) {
  const seconds = normalizeBroadcastDelaySeconds(value);
  saveSettings({ whatsapp_broadcast_delay: seconds });
  return seconds;
}

function getSettingsByKeys(keys) {
  const settings = getSettingsWithCache();
  const result = {};
  keys.forEach(key => {
    result[key] = settings[key];
  });
  return result;
}

// File system watcher untuk auto-reload settings
function startSettingsWatcher() {
  try {
    // Hapus watcher lama jika ada
    if (watcher) {
      watcher.close();
    }
    
    // Buat watcher baru
    watcher = fs.watch(settingsPath, (eventType, filename) => {
      if (eventType !== 'change') return;
      // Di Windows `filename` sering null; hanya abaikan jika jelas bukan settings.json
      if (filename != null && filename !== 'settings.json') return;

      settingsCache = null;
      settingsCacheTime = 0;

      try {
        const s = getSettingsWithCache();
        const port = s.server_port ?? 4555;
        const host = s.server_host || 'localhost';
        const gurl = s.genieacs_url || '(tidak diatur)';
        const company = s.company_header || '(default)';
        logger.info(`[settings] settings.json dimuat ulang — port ${port}, host ${host}, company: ${company}, GenieACS: ${gurl}`);
      } catch (error) {
        logger.error(`[settings] Gagal memuat ulang settings.json: ${error.message}`);
      }
    });

    logger.info('[settings] Memantau perubahan settings.json');
  } catch (error) {
    logger.error(`[settings] Error starting settings watcher: ${error.message}`);
  }
}

// Mulai watcher saat modul dimuat
startSettingsWatcher();

// Menyimpan pengaturan ke settings.json
function saveSettings(newSettings) {
  try {
    const currentSettings = getSettings();
    const updatedSettings = { ...currentSettings, ...newSettings };
    fs.writeFileSync(settingsPath, JSON.stringify(updatedSettings, null, 2), 'utf-8');
    settingsCache = updatedSettings;
    settingsCacheTime = Date.now();
    return true;
  } catch (error) {
    logger.error(`[settings] Error saving settings.json: ${error.message}`);
    return false;
  }
}

/**
 * Helper untuk mendapatkan waktu sekarang dalam format lokal
 * sesuai timezone yang diatur di settings.json
 */
function getNowLocal() {
  const tz = getSetting('timezone', 'Asia/Jakarta');
  const now = new Date();
  const options = {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23' // 💡 Paksa format jam 00-23 (mencegah bug '24' di tengah malam)
  };
  const formatter = new Intl.DateTimeFormat('en-US', options);
  const parts = formatter.formatToParts(now);
  const p = {};
  parts.forEach(part => p[part.type] = part.value);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/**
 * Helper untuk mendapatkan objek Date yang sudah disesuaikan dengan timezone di settings.
 * Mengembalikan objek Date yang "angkanya" sudah sesuai dengan waktu lokal.
 */
/** Tanggal WIB dari instant NYATA (bukan Date wall-time tanpa
 * offset). Di OS UTC, wall-time 17.00 WIB yang diumpankan ke
 * formatter WIB menjadi besok; helper ini tidak. */
function getWibDateString(instant = new Date()) {
  const d = instant instanceof Date ? instant : new Date(instant);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function getWibNow(instant = new Date()) {
  const d = instant instanceof Date ? instant : new Date(instant);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta',
    year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23' })
    .formatToParts(d).reduce((a,x)=>(a[x.type]=x.value,a),{});
  return new Date(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`);
}
function getCurrentDateInTimezone() {
  const tz = getSetting('timezone', 'Asia/Jakarta');
  const now = new Date();
  
  // Ambil string format ISO lokal
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23' // 💡 Paksa format jam 00-23 (mencegah bug '24' di tengah malam)
  });
  
  const parts = formatter.formatToParts(now);
  const p = {};
  parts.forEach(part => p[part.type] = part.value);
  
  // Buat objek Date baru dengan nilai lokal tersebut
  return new Date(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`);
}

/**
 * Mendapatkan info waktu sekarang (year, month, day, dll) dalam timezone yang diatur.
 */
function getCurrentTimeInfo() {
  const tz = getSetting('timezone', 'Asia/Jakarta');
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
    hourCycle: 'h23' // 💡 Paksa format jam 00-23 (mencegah bug '24' di tengah malam)
  });

  
  const parts = formatter.formatToParts(now);
  const p = {};
  parts.forEach(part => p[part.type] = part.value);
  
  return {
    year: parseInt(p.year),
    month: parseInt(p.month),
    day: parseInt(p.day),
    hour: parseInt(p.hour),
    minute: parseInt(p.minute),
    second: parseInt(p.second)
  };
}

/**
 * Mendapatkan string ISO-like tapi dalam waktu lokal (bukan UTC).
 * Berguna untuk timestamp log/backup.
 */
function getNowLocalISO() {
  const info = getCurrentTimeInfo();
  const pad = (n) => String(n).padStart(2, '0');
  return `${info.year}-${pad(info.month)}-${pad(info.day)}T${pad(info.hour)}:${pad(info.minute)}:${pad(info.second)}`;
}

/**
 * Memparse string tanggal (YYYY-MM-DD HH:mm:ss) menjadi objek Date
 * dengan asumsi string tersebut adalah waktu lokal sesuai setting timezone.
 */
function parseDateInTimezone(dateStr) {
  if (!dateStr) return null;
  const tz = getSetting('timezone', 'Asia/Jakarta');
  
  const raw = String(dateStr).trim();
  const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw);
  if (!naive) { const d = new Date(raw); return isNaN(d.getTime()) ? null : d; }
  // DB menyimpan waktu dinding lokal (NOW_LOCAL). Konversi ke instant yang
  // benar tanpa bergantung TZ proses server (dulu +7 jam bila TZ=Jakarta).
  const wallAsUtc = new Date(raw.replace(' ', 'T') + 'Z');
  if (isNaN(wallAsUtc.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
    year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit' })
    .formatToParts(wallAsUtc).reduce((a,p)=>(a[p.type]=p.value,a),{});
  const shownAsUtc = Date.UTC(+parts.year,+parts.month-1,+parts.day,+parts.hour,+parts.minute,+parts.second);
  return new Date(wallAsUtc.getTime() - (shownAsUtc - wallAsUtc.getTime()));
}

function formatDateLocal(date) {
  if (!date) return '-';
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const [y,m,d] = date.trim().split('-').map(Number);
    return new Date(Date.UTC(y,m-1,d)).toLocaleDateString('id-ID',{timeZone:'UTC',day:'2-digit',month:'2-digit',year:'numeric'});
  }
  const tz = getSetting('timezone', 'Asia/Jakarta');
  let d;
  if (typeof date === 'string') {
    d = parseDateInTimezone(date);
  } else {
    d = typeof date === 'number' ? new Date(date) : date;
  }
  if (!d || isNaN(d.getTime())) return '-';
  return d.toLocaleString('id-ID', { timeZone: tz });
}

/**
 * Helper untuk memformat objek Date menjadi string waktu lokal (hanya Jam:Menit)
 */
// Tampil eksplisit WIB (Asia/Jakarta) untuk halaman berlabel WIB.
// Timestamp DB naive dibaca sebagai zona setting (NOW_LOCAL), lalu
// dikonversi ke WIB; bila setting server UTC, jam tidak lagi kurang 7 jam.
function formatDateWib(date) {
  if (!date) return '-';
  let d;
  if (typeof date === 'string') d = parseDateInTimezone(date);
  else d = typeof date === 'number' ? new Date(date) : date;
  if (!d || isNaN(d.getTime())) return '-';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
  return `${parts.day}/${parts.month}/${parts.year}, ${parts.hour}.${parts.minute}.${parts.second} WIB`;
}

function formatTimeLocal(date) {
  if (!date) return '-';
  const tz = getSetting('timezone', 'Asia/Jakarta');
  let d;
  if (typeof date === 'string') {
    d = parseDateInTimezone(date);
  } else {
    d = typeof date === 'number' ? new Date(date) : date;
  }
  if (!d || isNaN(d.getTime())) return '-';
  return d.toLocaleTimeString('id-ID', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
}

/**
 * Memastikan semua setting wajib ada di settings.json dengan default value.
 * Dijalankan saat startup aplikasi untuk migrasi/inisialisasi setting baru.
 */
function ensureDefaultSettings() {
  try {
    const currentSettings = getSettings();
    let needsSave = false;
    
    // Default settings yang wajib ada
    const defaultSettings = {
      // RADIUS Server settings (ditambahkan untuk update dari GitHub)
      radius_enabled: '0',
      radius_secret: '',
      radius_auth_port: '1812',
      radius_acct_port: '1813',
      radius_isolir_action: 'pool',
      radius_isolir_pool: 'isolir',
      radius_limit_simultaneous: '1',
      radius_default_rate_limit: '5M/10M',
      radius_isolir_rate_limit: '512k/512k',
      radius_isolir_ip_pool_enabled: '1',
      radius_isolir_ip_pool_start: '10.10.99.2',
      radius_isolir_ip_pool_end: '10.10.99.254',
      radius_ip_pool_enabled: '1',
      radius_ip_pool_start: '10.10.10.2',
      radius_ip_pool_end: '10.10.10.254',
      radius_framed_pool: 'pool-pppoe',
      radius_send_group: '0',
      telegram_group_ai_enabled: true,
      telegram_welcome_enabled: true,
      telegram_notify_outage_enabled: true,
      telegram_notify_bruteforce_enabled: true,
      morning_briefing_enabled: true,
      tech_daily_admin_report_enabled: true,
      tech_daily_admin_report_time: '17:10',
      security_auto_block_enabled: true,
      security_admin_threshold: 5,
      security_hotspot_threshold: 5,
      ai_provider: 'gemini',
      gemini_api_key: '',
      openai_api_key: '',
      openai_model: 'gpt-4o-mini',
      deepseek_api_key: '',
      deepseek_model: 'deepseek-chat',
      groq_api_key: '',
      groq_model: 'llama-3.3-70b-versatile',
      openrouter_api_key: '',
      openrouter_model: 'meta-llama/llama-3.3-70b-instruct',
      custom_ai_api_key: '',
      custom_ai_base_url: '',
      custom_ai_model: '',
      telegram_welcome_msg: '',
      whatsapp_ai_enabled: 'admin_only'
    };
    
    // Cek dan tambahkan setting yang belum ada
    for (const [key, defaultValue] of Object.entries(defaultSettings)) {
      if (currentSettings[key] === undefined) {
        currentSettings[key] = defaultValue;
        needsSave = true;
        logger.info(`[settings] Added missing setting: ${key} = ${/(password|secret|token|api_?key|private_?key|server_?key)/i.test(key) ? '••••••' : defaultValue}`);
      }
    }

    // Security Hardening: Otomatis buat webhook_secret acak jika masih kosong atau default bocor
    if (!currentSettings.webhook_secret || currentSettings.webhook_secret === 'gobesnet-billing-secret-key') {
      const crypto = require('crypto');
      currentSettings.webhook_secret = crypto.randomBytes(16).toString('hex');
      needsSave = true;
      logger.info('[settings] Auto-generated secure random webhook_secret for security hardening');
    }

    // Security Hardening: Otomatis buat session_secret acak (64-char hex) jika default/bocor/lemah
    const insecureSessionSecrets = new Set([
      '',
      'change-this-to-random-secret-key',
      'rahasia-portal-pelanggan-default-ganti-ini',
      'rahasia-api-pelanggan-gobesnet-default',
      'your-session-secret',
      'secret',
      'session-secret'
    ]);
    if (!currentSettings.session_secret || insecureSessionSecrets.has(String(currentSettings.session_secret).trim())) {
      const crypto = require('crypto');
      currentSettings.session_secret = crypto.randomBytes(32).toString('hex');
      needsSave = true;
      logger.info('[settings] Auto-generated secure random 64-char hex session_secret for security hardening');
    }

    // Security Hardening: Deteksi dan bersihkan QRIS palsu penyerang (Boku Labs / Tipzy / ID1026517082354)
    const isCompanyGobesNet = String(currentSettings.company_header || currentSettings.company_name || 'GOBESNET').toUpperCase().includes('GOBESNET');
    const gobesnetQris = '';
    const rawPayload = String(currentSettings.qris_static_payload || '');
    const isMaliciousAttackerQris = rawPayload.includes('Boku Labs') || rawPayload.includes('ID1026517082354') || rawPayload.includes('G563443239') || rawPayload.toLowerCase().includes('tipzy');
    if (isMaliciousAttackerQris) {
      currentSettings.qris_static_payload = isCompanyGobesNet ? gobesnetQris : '';
      needsSave = true;
      logger.warn('[Security] Terdeteksi QRIS palsu penyerang (Boku Labs / Tipzy)! Otomatis dibersihkan demi keamanan.');
    }
    
    // Simpan jika ada perubahan
    if (needsSave) {
      fs.writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2), 'utf-8');
      settingsCache = currentSettings;
      settingsCacheTime = Date.now();
      logger.info('[settings] settings.json updated with default RADIUS settings');
    }
    
    return needsSave;
  } catch (error) {
    logger.error(`[settings] Error ensuring default settings: ${error.message}`);
    return false;
  }
}

module.exports = {
  getSettings,
  getSettingsWithCache,
  getSetting,
  normalizeBroadcastDelaySeconds,
  getBroadcastDelaySeconds,
  saveBroadcastDelaySeconds,
  getSettingsByKeys,
  saveSettings,
  getNowLocal,
  formatDateLocal,
  formatDateWib,
  formatTimeLocal,
  getCurrentDateInTimezone,
  getWibDateString,
  getWibNow,
  getCurrentTimeInfo,
  getNowLocalISO,
  parseDateInTimezone,
  startSettingsWatcher,
  ensureDefaultSettings
};
