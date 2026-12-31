/**
 * Service: Backup & Recovery System
 * Melakukan backup & restore otomatis database dan settings secara aman dan andal
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let Database = null;
try { Database = require('better-sqlite3'); } catch (_) { Database = null; }
let logger = console;
try { logger = require('../config/logger').logger || console; } catch (_) {}
let getSetting = (key, fallback) => fallback;
let getCurrentDateInTimezone = () => new Date();
let getNowLocalISO = () => new Date().toISOString();
let getNowLocal = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
try {
  ({ getSetting, getCurrentDateInTimezone, getNowLocalISO, getNowLocal } =
    require('../config/settingsManager'));
} catch (_) {}
const {
  DEFAULT_AUTO_BACKUP_SCHEDULE, LEGACY_AUTO_BACKUP_SCHEDULE,
  LOCAL_BACKUP_KEEP_PAIRS, LOCAL_BACKUP_MAX_MB,
  parseBooleanSetting, validTimezone,
  isValidCronSchedule, describeCronSchedule, nextCronRun,
  telegramBackupState: telegramBackupStateFromSettings, backupHealthStatus
} = require('../utils/backupSchedule');
const diskCleanup = require('./diskCleanupService');

// Daftar sensitif sama config/settingsEncryption, disalin agar
// modul ini tetap bisa dimuat fixture tanpa logger/winston.
const SENSITIVE_FIELDS = new Set([
  'genieacs_password','admin_password','admin_api_key','mikrotik_password',
  'tripay_api_key','tripay_private_key','midtrans_server_key',
  'telegram_bot_token','xendit_api_key','xendit_callback_token',
  'duitku_api_key','session_secret','webhook_secret','digiflazz_api_key',
  'digiflazz_webhook_secret','gemini_api_key','openai_api_key',
  'deepseek_api_key','groq_api_key','openrouter_api_key','custom_ai_api_key',
  'fonnte_token','fonnte_webhook_secret','meta_access_token','meta_verify_token',
  'meta_app_secret','radius_secret',
  'olt_password','voice_api_token','qris_static_payload','donation_qris_payload',
  // Audit45 #1: alias payload QRIS yang dibaca jalur topup
  // (qris_string/qris_payload) sama sensitifnya; restore tidak
  // boleh mengalihkan pembayaran ke QRIS lain lewat alias.
  'qris_string','qris_payload','donation_qris_string',
]);
const SENSITIVE_KEY_PATTERN = /(password|secret|api_?key|private_?key|server_?key|access_?token|bot_?token|verify_?token|callback_?token|_token|_payload)$/i;
function isSensitiveField(field) {
  return SENSITIVE_FIELDS.has(field) || SENSITIVE_KEY_PATTERN.test(String(field || ''));
}
const projectRoot = path.join(__dirname, '..');
const backupDir = path.join(projectRoot, 'backups');
const dbPath = path.join(projectRoot, 'database', 'billing.db');
const settingsPath = path.join(projectRoot, 'settings.json');
// Arsip tar/part yang SEDANG dikirim ke Telegram. Rotasi/sapuan
// disk yang jalan bersamaan (admin membuka halaman backup,
// checkBackupCapacity, backup manual) tidak boleh menghapusnya
// di tengah upload: dulu rotateLocalBackups menghapus semua tar
// kecuali yang dilindungi pemanggil, dan tidak ada pemanggil yang
// tahu tar mana yang sedang terbang, jadi kiriman bisa gagal
// karena file-nya hilang saat dikirim.
const telegramArchivesInFlight = new Set();
function markTelegramArchiveInFlight(fileName) {
  const base = path.basename(String(fileName || ''));
  if (base) telegramArchivesInFlight.add(base);
  return base;
}
function unmarkTelegramArchiveInFlight(fileName) {
  telegramArchivesInFlight.delete(path.basename(String(fileName || '')));
}
function telegramArchiveInFlight(fileName) {
  return telegramArchivesInFlight.has(path.basename(String(fileName || '')));
}

// Pastikan direktori backup ada
if (!fs.existsSync(backupDir)) {
  fs.mkdirSync(backupDir, { recursive: true });
}

/**
 * Enkripsi arsip backup Telegram (audit 2026-12-27 #4).
 * Dulu tar.gz berisi database + settings (secret plaintext) +
 * sesi WA dikirim apa adanya ke Telegram: siapa pun yang memegang
 * berkas/akses chat itu memegang seluruh isi server. Sekarang
 * arsip dienkripsi AES-256-GCM sebelum dikirim; yang terkirim
 * hanya berkas .enc.
 *
 * Kunci TIDAK dikarang baru dan tidak pernah ditampilkan:
 * 1. env SETTINGS_MASTER_KEY bila terisi kuat (bukan nilai bawaan
 *    publik di kode), atau
 * 2. session_secret persisten yang sudah ada di settings.json
 *    (dibuat acak 64 hex oleh settingsManager).
 * Tanpa kunci kuat, kirim Telegram DIBATALKAN (gagal tertutup),
 * bukan diam-diam mengirim plaintext; panel + notifikasi jujur.
 * Restore: unggah .enc di menu Backup & Pemulihan (server
 * mendekripsi dengan kunci yang sama), atau skrip darurat
 * scripts/decrypt-gobesnet-backup.js di server baru dengan kunci
 * dari env. Imam wajib menyimpan salinan kunci itu di tempat
 * aman terpisah dari Telegram untuk pemulihan server baru.
 * Format: baris header JSON + ciphertext + tag GCM 16 byte.
 */
const BACKUP_ENC_MAGIC = 'GOBESNET-BACKUP-ENC';
const BACKUP_ENC_INFO = 'gobesnet-backup-v1';
const INSECURE_BACKUP_KEYS = new Set([
  '', 'default-master-key-change-this-in-production',
  'change-this-to-random-secret-key',
  'rahasia-portal-pelanggan-default-ganti-ini',
  'rahasia-api-pelanggan-gobesnet-default',
  'your-session-secret', 'secret', 'session-secret'
]);
function readPersistedSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (_) { return {}; }
}
/** Kandidat kunci yang sudah ada, terkuat/utama dulu. Nilai kunci
 * hanya dipakai internal; jangan dicatat/ditampilkan. */
function backupKeyCandidates(options = {}) {
  const env = options.env || process.env;
  const settings = options.settings || readPersistedSettings();
  const out = [];
  const envKey = String(env.SETTINGS_MASTER_KEY || '').trim();
  if (envKey && !INSECURE_BACKUP_KEYS.has(envKey) && envKey.length >= 16) {
    out.push({ keyMaterial: envKey, source: 'env SETTINGS_MASTER_KEY' });
  }
  const sessionSecret = String(settings.session_secret || '').trim();
  if (sessionSecret && !INSECURE_BACKUP_KEYS.has(sessionSecret) &&
      sessionSecret.length >= 32) {
    out.push({ keyMaterial: sessionSecret, source: 'session_secret pengaturan server' });
  }
  // Skrip darurat server baru: kunci yang sama dimasukkan Imam
  // lewat env, bukan argumen baris perintah (riwayat shell).
  const rescueKey = String(env.GOBESNET_BACKUP_KEY || '').trim();
  if (rescueKey && !INSECURE_BACKUP_KEYS.has(rescueKey) && rescueKey.length >= 16 &&
      !out.some(c => c.keyMaterial === rescueKey)) {
    out.push({ keyMaterial: rescueKey, source: 'env GOBESNET_BACKUP_KEY' });
  }
  return out;
}
function backupEncryptionStatus(options = {}) {
  const candidates = backupKeyCandidates(options);
  if (candidates.length) {
    return { ready: true, source: candidates[0].source,
      reason: `Arsip Telegram terenkripsi AES-256-GCM, kunci dari ${candidates[0].source} (nilai kunci tidak ditampilkan). Simpan salinan kunci itu di tempat aman terpisah dari Telegram untuk pemulihan server baru.` };
  }
  return { ready: false, source: null,
    reason: 'Kunci enkripsi backup belum kuat: env SETTINGS_MASTER_KEY belum terisi dan session_secret persisten belum memenuhi syarat. Kirim Telegram dibatalkan agar database/settings/sesi WA tidak terkirim plaintext; backup lokal tetap dibuat.' };
}
function deriveBackupKey(keyMaterial, salt) {
  return Buffer.from(crypto.hkdfSync('sha256',
    Buffer.from(String(keyMaterial), 'utf8'), salt, BACKUP_ENC_INFO, 32));
}
async function encryptBackupFile(inPath, outPath, options = {}) {
  const candidates = options.keyCandidates || backupKeyCandidates(options);
  if (!candidates.length) {
    throw new Error(backupEncryptionStatus(options).reason);
  }
  const { keyMaterial, source } = candidates[0];
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = JSON.stringify({
    magic: BACKUP_ENC_MAGIC, version: 1, alg: 'aes-256-gcm',
    kdf: 'hkdf-sha256', info: BACKUP_ENC_INFO,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    keySource: source, createdAt: new Date().toISOString()
  }) + '\n';
  const cipher = crypto.createCipheriv('aes-256-gcm',
    deriveBackupKey(keyMaterial, salt), iv);
  const tmpPath = outPath + '.tmp-' + process.pid;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath, { mode: 0o600 });
      out.on('error', reject);
      out.write(header);
      const input = fs.createReadStream(inPath);
      input.on('error', reject);
      cipher.on('error', reject);
      input.pipe(cipher).pipe(out, { end: false });
      cipher.on('end', () => {
        out.end(cipher.getAuthTag(), resolve);
      });
    });
    fs.renameSync(tmpPath, outPath);
    return { fileName: path.basename(outPath), keySource: source,
      size: fs.statSync(outPath).size };
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw e;
  }
}
function readBackupEncHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const nl = buf.indexOf(0x0a, 0);
    if (nl < 0 || nl >= read) throw new Error('Header enkripsi backup tidak terbaca.');
    const header = JSON.parse(buf.toString('utf8', 0, nl));
    if (!header || header.magic !== BACKUP_ENC_MAGIC || header.version !== 1 ||
        header.alg !== 'aes-256-gcm' || header.kdf !== 'hkdf-sha256') {
      throw new Error('Berkas bukan arsip backup terenkripsi Gobes Net yang dikenal.');
    }
    return { header, headerBytes: nl + 1 };
  } finally { fs.closeSync(fd); }
}
function isEncryptedBackupData(buffer) {
  try {
    const nl = buffer.indexOf(0x0a);
    if (nl < 0 || nl > 4096) return false;
    const header = JSON.parse(buffer.toString('utf8', 0, nl));
    return Boolean(header && header.magic === BACKUP_ENC_MAGIC && header.version === 1);
  } catch (_) { return false; }
}
async function decryptBackupFile(inPath, outPath, options = {}) {
  const { header, headerBytes } = readBackupEncHeader(inPath);
  const size = fs.statSync(inPath).size;
  if (size <= headerBytes + 16) throw new Error('Arsip backup terenkripsi rusak/terpotong.');
  const salt = Buffer.from(String(header.salt || ''), 'base64');
  const iv = Buffer.from(String(header.iv || ''), 'base64');
  if (salt.length !== 16 || iv.length !== 12) {
    throw new Error('Header enkripsi backup tidak sah.');
  }
  const tagFd = fs.openSync(inPath, 'r');
  const tag = Buffer.alloc(16);
  try { fs.readSync(tagFd, tag, 0, 16, size - 16); } finally { fs.closeSync(tagFd); }
  let candidates = options.keyCandidates || backupKeyCandidates(options);
  // Petunjuk sumber kunci di header didahulukan; kandidat lain
  // tetap dicoba (mis. kunci dipindah dari session_secret ke env).
  candidates = [...candidates].sort((a, b) =>
    (b.source === header.keySource) - (a.source === header.keySource));
  if (!candidates.length) {
    throw new Error('Kunci dekripsi backup tidak tersedia di server ini (env SETTINGS_MASTER_KEY / session_secret pengaturan). Arsip tidak bisa dibuka tanpa kunci yang sama saat backup dibuat.');
  }
  let lastErr = null;
  for (const candidate of candidates) {
    const tmpPath = outPath + '.tmp-' + process.pid;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm',
        deriveBackupKey(candidate.keyMaterial, salt), iv);
      decipher.setAuthTag(tag);
      await new Promise((resolve, reject) => {
        const input = fs.createReadStream(inPath,
          { start: headerBytes, end: size - 16 - 1 });
        const out = fs.createWriteStream(tmpPath, { mode: 0o600 });
        input.on('error', reject);
        decipher.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        input.pipe(decipher).pipe(out);
      });
      fs.renameSync(tmpPath, outPath);
      return { fileName: path.basename(outPath), keySource: candidate.source,
        size: fs.statSync(outPath).size };
    } catch (e) {
      lastErr = e;
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
  }
  throw new Error('Dekripsi backup gagal: kunci tidak cocok atau berkas rusak/diubah (' +
    String(lastErr && lastErr.message || 'auth gagal') + ').');
}

/**
 * Generate timestamp untuk nama file backup (YYYYMMDD_HHMMSS)
 */
function getBackupTimestamp() {
  const now = getCurrentDateInTimezone();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  return `${year}${month}${day}_${hours}${minutes}${seconds}`;
}

/** Audit36 #11: cap titik backup di DALAM file backup
 * (backup_meta.created_at = waktu mulai backup, dinding
 * lokal) agar rekonsiliasi restore tidak menebak dari isi. */
function stampBackupMeta(backupFilePath, createdAtLocal) {
  if (!Database) return false;
  let bdb = null;
  try {
    bdb = new Database(backupFilePath);
    bdb.exec(`CREATE TABLE IF NOT EXISTS backup_meta (
      key TEXT PRIMARY KEY, value TEXT DEFAULT '')`);
    bdb.prepare(`INSERT INTO backup_meta (key, value) VALUES ('created_at', ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(String(createdAtLocal || getNowLocal()).slice(0, 19));
    return true;
  } catch (e) {
    logger.warn('[Backup] Gagal menulis backup_meta: ' + e.message);
    return false;
  } finally { if (bdb) { try { bdb.close(); } catch (_) {} } }
}

/**
 * Backup database SQLite dengan WAL Checkpoint & Atomic Online Backup
 */
async function backupDatabase() {
  try {
    const backupStartedAtLocal = getNowLocal();
    const timestamp = getBackupTimestamp();
    const backupFileName = `billing_db_${timestamp}.db`;
    const backupFilePath = path.join(backupDir, backupFileName);

    // 1. Flush transaksi yang ada di WAL (Write-Ahead Log) ke file database utama
    try {
      const db = require('../config/database');
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (chkErr) {
      logger.warn('[Backup] Checkpoint WAL warning: ' + chkErr.message);
    }

    // 2. Gunakan SQLite Online Backup API bawaan better-sqlite3 jika tersedia
    const db = require('../config/database');
    if (typeof db.backup === 'function') {
      await db.backup(backupFilePath);
    } else {
      fs.copyFileSync(dbPath, backupFilePath);
    }

    stampBackupMeta(backupFilePath, backupStartedAtLocal);
    const stats = fs.statSync(backupFilePath);
    const sizeKB = Math.round(stats.size / 1024);

    logger.info(`[Backup] Database backup created: ${backupFileName} (${sizeKB} KB)`);
    
    return {
      success: true,
      fileName: backupFileName,
      size: stats.size,
      timestamp: getNowLocalISO()
    };
  } catch (e) {
    logger.error(`[Backup] Failed to backup database: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
}

/**
 * Backup settings.json
 */
function backupSettings() {
  try {
    const timestamp = getBackupTimestamp();
    const backupFileName = `settings_${timestamp}.json`;
    const backupFilePath = path.join(backupDir, backupFileName);

    fs.copyFileSync(settingsPath, backupFilePath);

    const stats = fs.statSync(backupFilePath);
    const sizeKB = Math.round(stats.size / 1024);

    logger.info(`[Backup] Settings backup created: ${backupFileName} (${sizeKB} KB)`);
    
    return {
      success: true,
      fileName: backupFileName,
      size: stats.size,
      timestamp: getNowLocalISO()
    };
  } catch (e) {
    logger.error(`[Backup] Failed to backup settings: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
}

/**
 * Backup semua (database + settings)
 */
async function backupAll() {
  const dbResult = await backupDatabase();
  const settingsResult = backupSettings();

  const success = Boolean(dbResult.success && settingsResult.success);
  // Imam 2026-12-25: backup utama di Telegram; lokal jangan menumpuk.
  // Rotasi sesudah pasangan baru jadi, lindungi pasangan baru itu.
  let rotation = null;
  if (success) {
    try { rotation = rotateLocalBackups({ protect: [dbResult.fileName, settingsResult.fileName] }); }
    catch (e) { logger.warn('[Backup] Rotasi lokal gagal: ' + e.message); }
  }
  const fileNames = [dbResult.fileName, settingsResult.fileName].filter(Boolean).join(', ');

  return {
    success,
    database: dbResult,
    settings: settingsResult,
    fileName: fileNames,
    timestamp: getNowLocalISO(),
    rotation,
    error: (!success) ? [dbResult.error, settingsResult.error].filter(Boolean).join('; ') : null
  };
}

/**
 * Restore database dari backup
 */
async function restoreDatabase(backupFileName) {
  let testDb = null;
  // Audit34 F3: mode berhenti total selama restore.
  let m34 = null;
  try { m34 = require('./moneyAudit34Service'); } catch (_) {}
  let maintenanceOn = false;
  let restoreDone35 = false;
  try {
    const safeName = path.basename(backupFileName);
    const backupFilePath = path.join(backupDir, safeName);

    // Cek apakah file backup ada
    if (!fs.existsSync(backupFilePath)) {
      return {
        success: false,
        error: `File backup tidak ditemukan: ${safeName}`
      };
    }

    // 1. Verifikasi integritas SQLite database sebelum merestore
    try {
      testDb = new Database(backupFilePath, { readonly: true, fileMustExist: true });
      const check = testDb.pragma('integrity_check');
      if (!check || check.length === 0 || check[0].integrity_check !== 'ok') {
        throw new Error('Integritas SQLite gagal (file backup corrupt).');
      }
      // Audit34 F3: periksa skema uang lengkap, bukan 3 tabel saja.
      if (m34) {
        const schemaCheck = m34.validateMoneySchema(testDb);
        if (!schemaCheck.ok) throw new Error('Skema uang backup tidak lengkap; tabel hilang: ' +
          schemaCheck.missing.join(', ') + (schemaCheck.missingCols.length ? '; kolom hilang: ' + schemaCheck.missingCols.join(', ') : ''));
      } else {
        const tableCheck = testDb.prepare("SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name IN ('customers', 'invoices', 'users')").get();
        if (!tableCheck || tableCheck.c < 3) throw new Error('Struktur database tidak cocok.');
      }
    } catch (valErr) {
      if (testDb) { try { testDb.close(); } catch(_) {} }
      return {
        success: false,
        error: `File backup rusak / tidak valid: ${valErr.message}`
      };
    }

    // Audit36 #11: maintenance lock DULU, baru daftar
    // rekonsiliasi dihitung; pembayaran di celah antara hitung
    // dan lock tidak hilang tertimpa restore.
    if (m34) {
      try {
        m34.beginMaintenance(require('../config/database'), {
          reason: 'restore database ' + safeName, actor: 'admin',
          backupName: safeName });
        maintenanceOn = true;
      } catch (e) {
        if (testDb) { try { testDb.close(); } catch(_) {} }
        return { success: false, error: e.message };
      }
    }
    let reconciliation = [];
    try {
      const m35 = require('./moneyAudit35Service');
      const backupAtLocal = m35.backupContentTime(testDb);
      if (!backupAtLocal)
        throw new Error('titik waktu backup tidak terbaca (backup_meta/isi kosong)');
      if (m34)
        reconciliation = m34.paymentsAfterBackup(require('../config/database'), backupAtLocal);
    } catch (e) {
      if (testDb) { try { testDb.close(); } catch(_) {} }
      if (m34 && maintenanceOn) {
        try { m34.endMaintenance(require('../config/database')); maintenanceOn = false; } catch (_) {}
      }
      return { success: false,
        error: 'Restore dibatalkan: daftar rekonsiliasi belum terbaca (' + e.message + '); database aktif tidak disentuh.' };
    }
    // 2. Buat backup keselamatan (pre-restore backup) dari database saat ini
    const preRestoreBackup = await backupDatabase();
    if (!preRestoreBackup.success) {
      if (testDb) { try { testDb.close(); } catch(_) {} }
      // Audit35 T4: backup keselamatan gagal = lock dibuka lagi.
      if (m34 && maintenanceOn) { try { m34.endMaintenance(require('../config/database')); maintenanceOn = false; } catch (_) {} }
      return { success: false, error: 'Restore dibatalkan: backup keselamatan gagal dibuat: ' + (preRestoreBackup.error || '-') };
    }

    // 3. Terapkan pemulihan menggunakan SQLite Online Backup API (Aman dari OS file lock & WAL corruption)
    let restoreSuccess = false;
    try {
      if (typeof testDb.backup === 'function') {
        await testDb.backup(dbPath);
        restoreSuccess = true;
      }
    } catch (backupApiErr) {
      logger.warn('[Backup] SQLite backup API restore gagal, mencoba fallback: ' + backupApiErr.message);
    } finally {
      if (testDb) { try { testDb.close(); } catch(_) {} }
      testDb = null;
      // Bersihkan temporary wal/shm backup jika terbentuk saat inspeksi
      try {
        if (fs.existsSync(`${backupFilePath}-wal`)) fs.unlinkSync(`${backupFilePath}-wal`);
        if (fs.existsSync(`${backupFilePath}-shm`)) fs.unlinkSync(`${backupFilePath}-shm`);
      } catch (_) {}
    }

    // Fallback jika backup API tidak tersedia
    if (!restoreSuccess) {
      const walPath = `${dbPath}-wal`;
      const shmPath = `${dbPath}-shm`;
      if (fs.existsSync(walPath)) { try { fs.unlinkSync(walPath); } catch (_) {} }
      if (fs.existsSync(shmPath)) { try { fs.unlinkSync(shmPath); } catch (_) {} }
      fs.copyFileSync(backupFilePath, dbPath);
    }

    // 4. Checkpoint WAL pada database yang baru dipulihkan
    try {
      const activeDb = require('../config/database');
      activeDb.pragma('wal_checkpoint(TRUNCATE)');
    } catch (_) {}

    const stats = fs.statSync(dbPath);
    const sizeKB = Math.round(stats.size / 1024);

    restoreDone35 = true;
    logger.info(`[Backup] Database restored successfully from: ${safeName} (${sizeKB} KB)`);
    
    // 5. Jadwalkan reload PM2 otomatis jika di lingkungan server produksi
    const isPm2 = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
    if (isPm2) {
      logger.info('[Backup] Menjadwalkan PM2 reload dalam 1.5 detik...');
      setTimeout(() => {
        try {
          const { spawn } = require('child_process');
          spawn('pm2', ['reload', process.env.PM2_APP_NAME || 'billing-rtrw'], { detached: true, stdio: 'ignore' }).unref();
        } catch (_) {}
      }, 1500);
    }

    // Lock ditulis ulang ke DB hasil restore (lock lama tertimpa
    // restore); dibuka di startup sesudah restart terbukti.
    if (m34 && maintenanceOn) {
      try { m34.beginMaintenance(require('../config/database'), {
        reason: 'restore database ' + safeName + ' (menunggu restart)', actor: 'admin',
        backupName: safeName }); } catch (_) {}
    }
    // Antrekan rekonsiliasi pembayaran sesudah backup ke Money Review.
    let reconQueued35 = 0; let reconRemaining35 = 0;
    if (m34 && reconciliation.length) {
      try {
        // Audit35 S14: antre SEMUA secara persisten, drain per
        // batch; sisa pending dilanjutkan cron, tidak hilang >100.
        const m35 = require('./moneyAudit35Service');
        const activeDb35 = require('../config/database');
        m35.enqueueRestoreReconciliation(activeDb35, reconciliation, { backupName: safeName });
        const drained = m35.drainRestoreReconciliation(activeDb35, { limit: 200 });
        reconQueued35 = drained.queued; reconRemaining35 = drained.remaining;
      } catch (_) {}
    }
    return {
      success: true,
      fileName: safeName,
      size: stats.size,
      timestamp: getNowLocalISO(),
      preRestoreBackup: preRestoreBackup.fileName || null,
      isPm2,
      maintenance: true,
      reconciliationCount: reconciliation.length,
      reconciliationQueued: reconQueued35,
      reconciliationRemaining: reconRemaining35,
      message: 'Restore selesai. Sistem dalam mode pemeliharaan sampai restart selesai; ' +
        reconciliation.length + ' pembayaran sesudah backup masuk daftar rekonsiliasi Money Review.'
    };
  } catch (e) {
    if (testDb) { try { testDb.close(); } catch(_) {} }
    // Gagal restore: buka lock agar pembayaran tidak macet permanen.
    // Restore yang sudah terpasang tetap lock menunggu restart.
    if (m34 && maintenanceOn && !restoreDone35) { try { m34.endMaintenance(require('../config/database')); } catch (_) {} }
    logger.error(`[Backup] Failed to restore database: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
}

/**
 * Gabung settings hasil restore dengan settings aktif.
 * Field sensitif (secret/token/password/payload) TIDAK pernah
 * diambil dari file backup: nilai aktif dipertahankan, dan bila
 * aktif tidak punya, field backup dibuang. Kunci yang hilang di
 * backup tidak menghapus nilai aktif. Kunci berbahaya ditolak.
 */
// Field yang tidak pernah diambil dari file restore: identitas
// admin, alamat/port server, cookie/proxy, URL QRIS, dan gateway.
// Nilai aktif dipertahankan; bila aktif tidak punya, dibuang dan
// dilaporkan, tidak diterima diam-diam.
const RESTORE_PROTECTED_KEYS = new Set([
  'admin_username', 'public_base_url', 'app_url', 'server_port',
  'cookie_secure', 'trust_proxy', 'trusted_proxies', 'qris_static_qr_url',
  'donation_qris_qr_url', 'default_gateway',
  // Identitas admin/kontak: file restore tidak boleh mengalihkan
  // notifikasi/perintah admin ke nomor/ID lain.
  'whatsapp_admin_numbers', 'whatsapp_owner_numbers',
  'whatsapp_noc_numbers', 'admins', 'admin_phone',
  'telegram_admin_id', 'telegram_admin_chat_id', 'telegram_chat_id',
  'company_phone', 'company_header', 'company_name',
  'company_address', 'company_email', 'company_manager',
  // Endpoint/host/user layanan: restore tidak boleh mengarahkan
  // aplikasi ke MikroTik/ACS/AI/Fonnte/Meta milik pihak lain.
  'mikrotik_host', 'mikrotik_port', 'mikrotik_user',
  'genieacs_url', 'genieacs_username', 'acs_url', 'acs_host',
  'custom_ai_base_url', 'custom_ai_model',
  'fonnte_api_url', 'meta_api_url', 'meta_phone_number_id',
  'meta_business_account_id', 'hotspot_dns',
  'default_router_id', 'noc_voucher_router_id', 'noc_pppoe_router_id',
  'voucher_router_id', 'pppoe_router_id', 'office_lat', 'office_lng',
  // Path berkas/folder lokal: restore tidak boleh mengarahkan
  // folder sesi WA (target rmSync rekursif) atau berkas peta LID
  // ke database/aplikasi (audit putaran 20).
  'whatsapp_auth_folder', 'whatsapp_lid_map_file', 'noc_tv_ips',
  // Kontak/rekening (audit putaran 21): file restore tidak boleh
  // mengalihkan CS/pembayaran manual ke nomor/rekening lain.
  'company_whatsapp', 'feature_contact_phone', 'meta_business_phone',
  'bank_name', 'bank_account_number', 'bank_account_holder',
  // Keamanan/ACS/OTP/AI publik/QRIS: restore tidak boleh
  // menghidupkan ACS bawaan, mematikan OTP/auto-block/alert
  // brute-force/jeda darurat WA, membuka AI ke semua orang,
  // atau mematikan QRIS yang sedang aktif.
  'use_builtin_acs', 'login_otp_enabled',
  'whatsapp_ai_enabled', 'telegram_group_ai_enabled',
  'ai_provider', 'ai_self_healing_enabled',
  'qris_static_enabled', 'donation_qris_enabled',
  'qris_string', 'qris_payload', 'donation_qris_string',
  'wa_send_paused', 'telegram_notify_bruteforce_enabled',
  'automation_enabled', 'attendance_geofencing', 'radius_enabled',
  // Absensi + jam tenang anti-spam (audit putaran 22): radius
  // raksasa dari restore = geofencing mati diam-diam, dan
  // guard quiet mati = notifikasi WA/Telegram spam tengah malam.
  'attendance_radius',
  // Pagar area tugas teknisi sekelas: restore tidak mematikan/
  // melonggarkan radius peringatan keluar area diam-diam.
  'tech_task_geofence_enabled', 'tech_task_geofence_radius_m',
  'tech_task_geofence_confirm_minutes',
  'telegram_guard_quiet_disabled', 'wa_guard_quiet_disabled',
  'wa_guard_quiet_start', 'wa_guard_quiet_end', 'wa_guard_paused',
  'wa_guard_min_gap_ms', 'whatsapp_broadcast_delay',
  // Zona waktu (audit putaran 23): restore yang menggeser timezone
  // ikut menggeser jam tenang WA/Telegram, jadwal cron/isolir/
  // broadcast/backup, dan tanggal tagihan. Nilai aktif dipertahankan.
  'timezone', 'time_zone', 'tz',
  // Templat cetak voucher = HTML yang dirender mentah di halaman
  // cetak admin: dari restore = stored XSS (audit putaran 21).
  'voucher_print_template_header', 'voucher_print_template_row',
  'voucher_print_template_footer', 'voucher_print_default_style',
  'voucher_print_use_template',
  // Saklar kanal notifikasi + laporan/briefing + backup otomatis
  // + mode multi-router (audit putaran 24): file restore tidak
  // boleh mematikan WA/Telegram/outage/briefing/laporan harian
  // teknisi/backup otomatis diam-diam atau menggeser jadwalnya,
  // dan tidak boleh mengubah mode router yang sedang berjalan.
  'whatsapp_enabled', 'telegram_enabled',
  // Saklar broadcast/tagihan WA (audit putaran 28): restore tidak
  // boleh menghidupkan broadcast tagihan tgl 28 diam-diam (spam
  // massal = nomor WA kena banned) atau mematikan kirim tagihan
  // ke pelanggan. Saklar sambutan Telegram sekelas ikut tertahan.
  'whatsapp_auto_billing_enabled',
  'whatsapp_billing_to_customer_enabled',
  'telegram_welcome_enabled', 'wa_gateway_type',
  'telegram_notify_outage_enabled', 'telegram_notify_outage',
  'tech_daily_admin_report_enabled', 'tech_daily_admin_report_time',
  'tech_daily_admin_report', 'morning_briefing_enabled',
  'morning_briefing', 'auto_backup_enabled', 'auto_backup_schedule',
  'multi_router_mode',
  // Audit44 #6: report 1 jam + markup/bonus uang tidak diubah
  // file restore diam-diam (markup mengubah harga jual seller,
  // bonus mengubah gaji, hourly report mematikan/menghidupkan
  // popup+suara report admin/teknisi).
  'hourly_report_enabled', 'hourly_report',
  'digiflazz_markup', 'bonus_per_ticket', 'ticket_bonus',
  'overtime_bonus', 'payroll_bonus_per_ticket'
]);
// Kelas field terlindungi, bukan hanya nama persisnya: varian
// kontak/rekening/keamanan/AI/ACS/QRIS/social/templat lain yang
// muncul kelak ikut tertahan, nilai aktif dipertahankan.
const RESTORE_PROTECTED_PATTERN = new RegExp([
  '^(tripay|midtrans|xendit|duitku)_|gateway|qris.*(url|string|payload)',
  '(^|_)(host|hostname|base_url|api_url|endpoint|webhook_url|callback_url|server_url|acs_url|router_id|router_ids)$',
  '^(whatsapp|telegram)_(admin|owner|noc)_',
  '^(mikrotik|genieacs|acs|custom_ai|fonnte|meta)_(host|port|user|username|url|base_url|api_url|endpoint|phone_number_id|business_account_id)$',
  '^whatsapp_.*(_folder|_file|_path|_dir)$',
  // Identitas/kontak perusahaan + nomor kontak/WA mana pun.
  '^company_|^contact_|(_phone|_whatsapp|_wa_number|_numbers)$',
  '^whatsapp_.*_numbers$|^(telegram|whatsapp)_.*(_chat_id|_admin_id)$',
  // Rekening/e-wallet tujuan pembayaran manual.
  '^(bank|rekening|ewallet)_|(_account_number|_account_holder)$',
  // Keamanan: auto-block + ambangnya, OTP, alert brute-force,
  // jeda darurat WA, geofencing absen, otomasi isolir/tagihan.
  '^security_|otp|bruteforce|^wa_send_paused$|^automation_enabled$',
  '^attendance_geofencing$|^tech_task_geofence_|^auto_isolate_|^isolir_',
  // Keamanan absensi sekelas: radius/jarak/geofence/GPS/selfie/
  // verifikasi lokasi tidak dilonggarkan file restore.
  '^attendance_.*(radius|distance|geofenc|gps|location|photo|selfie|strict|verif|security|required|enabled|disabled)',
  '^office_(lat|lng|radius|location)',
  // Penjaga anti-spam WA/Telegram sekelas: jam tenang (quiet),
  // pause, jeda antar kirim, dan batas laju tidak dimatikan/
  // dilonggarkan file restore (audit putaran 22).
  '(^|_)guard(_|$)|quiet|_paused$|anti_?spam',
  '(_broadcast_delay|_min_gap|_send_delay|_rate_limit|_send_limit|_daily_limit)(_|$)',
  // Zona waktu sekelas: varian nama apa pun tidak menggeser jadwal.
  '^(timezone|time_zone|tz|zoneinfo)(_|$)',
  // AI publik/otonom + pilihan provider/model (biaya & data).
  '^ai_|_ai_(enabled|mode|access)$|^(whatsapp|telegram)_(.*_)?ai(_|$)',
  '^(gemini|openai|deepseek|groq|openrouter|custom_ai)_model$',
  // ACS/RADIUS: mode bawaan + seluruh konfigurasi layanannya.
  '^use_builtin_acs$|^(genieacs|acs|radius|mikrotik|custom_ai)_',
  // QRIS enabled (statis/donasi/varian lain) tidak dimatikan restore.
  'qris.*enabled',
  // Tautan social publik + templat/gaya cetak voucher.
  '^social_|^voucher_print_(template|default_style|use_template)',
  // Kelas saklar notifikasi/laporan/backup/mode router (audit
  // putaran 24): varian nama apa pun ikut tertahan, nilai aktif
  // dipertahankan. Templat/teks WA-Telegram biasa tidak ikut
  // terblokir karena pola ini hanya saklar/jadwal/laporannya.
  '^(whatsapp|telegram)_enabled$|^(whatsapp|telegram)_notify_',
  // Kelas saklar WA/Telegram mana pun (audit putaran 28): varian
  // *_enabled/*_disabled baru (auto-billing, billing ke pelanggan,
  // sambutan, dst) ikut tertahan; teks/templat biasa tidak ikut
  // terblokir karena pola ini hanya akhiran saklarnya.
  '^(whatsapp|telegram|wa)_.*(_enabled|_disabled)$',
  '^tech_daily_admin_report(_|$)|^(morning|evening)_briefing(_|$)',
  '^auto_backup(_|$)|^multi_router(_|$)',
  // Audit44 #6 kelas report/markup/bonus varian nama apa pun.
  '^hourly_report(_|$)|(^|_)(markup|bonus)(_|$)'
].join('|'), 'i');
// Allowlist restore: kunci yang sudah dikenal settings aktif, atau
// keluarga pengaturan aman yang dikenal aplikasi. Kunci asing lain
// dibuang + dilaporkan. Keluarga terlindungi di atas TIDAK ada di
// sini dan pagar pola diperiksa lebih dulu, jadi kunci aktif yang
// dikenal pun tetap tidak tertimpa file restore.
const RESTORE_ALLOWED_PREFIXES = [
  'portal_', 'whatsapp_', 'telegram_',
  'noc_', 'attendance_', 'tech_daily_',
  'gemini_', 'openai_', 'deepseek_', 'groq_', 'openrouter_',
  'auto_backup_', 'voucher_', 'sidebar_'
];
const RESTORE_ALLOWED_KEYS = new Set([
  'operational_hours', 'footer_info'
]);
function mergeRestoredSettings(current, backup) {
  const cur = (current && typeof current === 'object' && !Array.isArray(current)) ? current : {};
  const bak = (backup && typeof backup === 'object' && !Array.isArray(backup)) ? backup : null;
  if (!bak || !Object.keys(bak).length) {
    return { ok: false, error: 'settings kosong/bukan objek' };
  }
  const out = { ...cur };
  const preservedSensitive = [];
  const droppedSensitive = [];
  const droppedProtected = [];
  const droppedUnknown = [];
  // Field yang benar-benar berubah nilainya sesudah restore,
  // agar admin melihat persis apa yang diganti file backup
  // (bukan hanya yang dibuang). Nilai tidak ikut dilaporkan.
  const changed = [];
  for (const [key, value] of Object.entries(bak)) {
    if (!/^[A-Za-z0-9_.-]{1,120}$/.test(key) ||
        key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return { ok: false, error: 'Kunci settings tidak sah: ' + key };
    }
    // Audit44 integrasi: kunci varian pemisah (hourly-report-
    // enabled / whatsapp.enabled) tidak lolos pagar pola
    // underscore; pemeriksaan memakai bentuk ternormalkan.
    const normKey44 = key.replace(/[.-]+/g, '_');
    if (isSensitiveField(key) || isSensitiveField(normKey44)) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) preservedSensitive.push(key);
      else droppedSensitive.push(key);
      continue;
    }
    if (RESTORE_PROTECTED_KEYS.has(key) || RESTORE_PROTECTED_KEYS.has(normKey44) || RESTORE_PROTECTED_PATTERN.test(key) || RESTORE_PROTECTED_PATTERN.test(normKey44)) {
      droppedProtected.push(key);
      continue;
    }
    const allowed = Object.prototype.hasOwnProperty.call(cur, key) ||
      RESTORE_ALLOWED_KEYS.has(key) || RESTORE_ALLOWED_KEYS.has(normKey44) ||
      RESTORE_ALLOWED_PREFIXES.some(prefix => key.startsWith(prefix) || normKey44.startsWith(prefix));
    if (!allowed) { droppedUnknown.push(key); continue; }
    if (!Object.prototype.hasOwnProperty.call(cur, key) ||
        JSON.stringify(cur[key]) !== JSON.stringify(value)) changed.push(key);
    out[key] = value;
  }
  // Secret aktif yang tidak ada di backup tetap dipertahankan.
  for (const key of Object.keys(cur)) {
    if (isSensitiveField(key) && !Object.prototype.hasOwnProperty.call(bak, key) &&
        !preservedSensitive.includes(key)) preservedSensitive.push(key);
  }
  return { ok: true, settings: out, changed, preservedSensitive, droppedSensitive, droppedProtected, droppedUnknown };
}

/**
 * Restore settings dari backup
 */
function restoreSettings(backupFileName) {
  try {
    const safeName = path.basename(backupFileName);
    const backupFilePath = path.join(backupDir, safeName);

    if (!fs.existsSync(backupFilePath)) {
      return {
        success: false,
        error: `File backup tidak ditemukan: ${safeName}`
      };
    }

    // 1. Verifikasi + gabung: secret aktif tidak tertimpa backup.
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(backupFilePath, 'utf8'));
    } catch (jsonErr) {
      return { success: false, error: `File settings tidak valid (JSON error: ${jsonErr.message})` };
    }
    let current = {};
    try {
      if (fs.existsSync(settingsPath)) {
        current = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      }
    } catch (_) {
      return { success: false, error: 'Settings aktif tidak terbaca; restore dibatalkan agar secret aktif tidak hilang.' };
    }
    const merged = mergeRestoredSettings(current, parsed);
    if (!merged.ok) return { success: false, error: merged.error };

    // 2. Buat pre-restore backup settings
    const preRestoreBackup = backupSettings();
    if (!preRestoreBackup.success) return { success: false, error: 'Restore dibatalkan: backup keselamatan settings gagal dibuat.' };

    // 3. Tulis atomik hasil gabungan (bukan salin mentah backup).
    const tmpPath = settingsPath + '.restore-' + process.pid + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(merged.settings, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, settingsPath);

    const stats = fs.statSync(settingsPath);
    const sizeKB = Math.round(stats.size / 1024);

    logger.info(`[Backup] Settings restored from: ${safeName} (${sizeKB} KB)`);
    
    return {
      success: true,
      fileName: safeName,
      size: stats.size,
      timestamp: getNowLocalISO(),
      preRestoreBackup: preRestoreBackup.fileName || null,
      changedKeys: merged.changed,
      preservedSensitiveKeys: merged.preservedSensitive,
      droppedSensitiveKeys: merged.droppedSensitive,
      droppedProtectedKeys: merged.droppedProtected,
      droppedUnknownKeys: merged.droppedUnknown,
      message: 'Settings dipulihkan. Secret/token, kontak/rekening, keamanan/ACS/OTP/AI, QRIS, social, templat cetak, zona waktu/jam tenang, saklar WhatsApp/Telegram (termasuk broadcast tagihan), identitas admin, alamat/port server, dan gateway aktif dipertahankan dan tidak diambil dari file backup.'
    };
  } catch (e) {
    logger.error(`[Backup] Failed to restore settings: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
}

/**
 * Pulihkan HANYA public/uploads dari arsip tar backup (mis. tar
 * Telegram gobesnet-backup-*.tar.gz yang juga berisi database,
 * settings, dan sesi WA — bagian itu TIDAK disentuh fungsi ini).
 * Aman: member di luar public/uploads diabaikan, path traversal /
 * absolut / backslash ditolak, symlink & file khusus membatalkan
 * restore sebelum satu file pun disalin, file lama yang tidak ada
 * di arsip tidak dihapus (gabung), dan folder pembayaran
 * payment_proofs/ + qris/ TIDAK ditimpa (dilewati + dilaporkan)
 * supaya bukti bayar/QRIS live tidak tertimpa arsip lama.
 * options {backupDir, uploadsRoot} hanya untuk tes.
 */
function restoreUploadsFromTar(backupFileName, options = {}) {
  const { execFileSync } = require('child_process');
  const srcDir = path.resolve(options.backupDir || backupDir);
  const uploadsRoot = path.resolve(
    options.uploadsRoot || path.join(projectRoot, 'public', 'uploads'));
  const safeName = path.basename(String(backupFileName || ''));
  const archivePath = path.join(srcDir, safeName);
  const lower = safeName.toLowerCase();
  const gzipped = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
  if (!safeName || !(gzipped || lower.endsWith('.tar'))) {
    return { success: false, error: 'Arsip uploads harus file .tar, .tar.gz, atau .tgz.' };
  }
  if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
    return { success: false, error: `File backup tidak ditemukan: ${safeName}` };
  }
  const tmpDir = path.join(srcDir,
    `.restore-uploads-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    const listOut = execFileSync('tar',
      [gzipped ? '-tzf' : '-tf', archivePath],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const members = [];
    let dotPrefix = false;
    for (const line of String(listOut).split('\n')) {
      let name = line.trim();
      if (!name) continue;
      const hadDot = name.startsWith('./');
      if (hadDot) name = name.slice(2);
      if (name !== 'public/uploads' && !name.startsWith('public/uploads/')) continue;
      if (name.includes('\\') || name.includes('\0') || path.isAbsolute(name) ||
          name.split('/').some((seg) => seg === '..')) {
        return { success: false, error: `Arsip ditolak: path tidak aman "${name}".` };
      }
      if (hadDot) dotPrefix = true;
      members.push(name);
    }
    if (!members.length) {
      return { success: false, error: 'Arsip tidak berisi public/uploads.' };
    }
    // Tolak symlink/hardlink/device/fifo di uploads SEBELUM ekstrak,
    // supaya tidak ada penulisan lewat tautan keluar folder sementara.
    const verboseOut = execFileSync('tar',
      [gzipped ? '-tvzf' : '-tvf', archivePath],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    for (const line of String(verboseOut).split('\n')) {
      if (!line.includes('public/uploads')) continue;
      const type = line.charAt(0);
      if (type !== '-' && type !== 'd') {
        return { success: false, error: 'Arsip ditolak: uploads berisi tautan/file khusus.' };
      }
    }
    fs.mkdirSync(tmpDir, { recursive: true });
    // Satu pola folder teratas: menyebut tiap member anak sesudah
    // foldernya membuat GNU tar gagal "Not found in archive".
    execFileSync('tar',
      [gzipped ? '-xzf' : '-xf', archivePath, '-C', tmpDir,
        '--no-same-owner', '--no-same-permissions', '--',
        dotPrefix ? './public/uploads' : 'public/uploads'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

    const extractedRoot = path.join(tmpDir, 'public', 'uploads');
    if (!fs.existsSync(extractedRoot)) {
      return { success: false, error: 'Arsip tidak berisi public/uploads.' };
    }
    // Inventaris dulu, salin belakangan: satu symlink/file khusus
    // membatalkan semuanya sebelum ada file live yang berubah.
    const files = [];
    let skippedProtected = 0;
    let skippedExtension = 0;
    // Allowlist ekstensi sama dengan penyajian /uploads: restore
    // tidak boleh menanam .html/.js/.php/.htaccess dsb ke uploads.
    const RESTORE_UPLOAD_EXTS = new Set(
      ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.svg']);
    let totalBytes = 0;
    const walk = (dir, rel) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const childRel = rel ? rel + '/' + entry.name : entry.name;
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
          throw new Error(`Arsip ditolak: "${childRel}" bukan file/folder biasa.`);
        }
        if (st.isDirectory()) { walk(full, childRel); continue; }
        const top = childRel.split('/')[0];
        if (top === 'payment_proofs' || top === 'qris') { skippedProtected++; continue; }
        if (!RESTORE_UPLOAD_EXTS.has(path.extname(entry.name).toLowerCase())) {
          skippedExtension++; continue;
        }
        if (st.size > 100 * 1024 * 1024) {
          throw new Error(`Arsip ditolak: "${childRel}" melebihi 100 MB.`);
        }
        totalBytes += st.size;
        files.push({ full, rel: childRel, size: st.size });
      }
    };
    walk(extractedRoot, '');
    if (files.length > 20000 || totalBytes > 1024 * 1024 * 1024) {
      return { success: false, error: 'Arsip uploads terlalu besar untuk dipulihkan sekaligus.' };
    }

    let restored = 0;
    let skippedUnsafe = 0;
    let restoredBytes = 0;
    for (const f of files) {
      const dest = path.resolve(uploadsRoot, ...f.rel.split('/'));
      if (!dest.startsWith(uploadsRoot + path.sep)) { skippedUnsafe++; continue; }
      // Folder tujuan yang berupa symlink tidak diikuti.
      let unsafe = false;
      let cursor = uploadsRoot;
      for (const seg of f.rel.split('/').slice(0, -1)) {
        cursor = path.join(cursor, seg);
        try {
          if (fs.lstatSync(cursor).isSymbolicLink()) { unsafe = true; break; }
        } catch (_) { break; }
      }
      try {
        if (fs.lstatSync(dest).isSymbolicLink()) unsafe = true;
      } catch (_) {}
      if (unsafe) { skippedUnsafe++; continue; }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmpDest = dest + `.restore-tmp-${process.pid}`;
      fs.copyFileSync(f.full, tmpDest);
      fs.renameSync(tmpDest, dest);
      restored++;
      restoredBytes += f.size;
    }
    logger.info(`[Backup] Uploads restored from tar: ${safeName} ` +
      `(${restored} file, ${skippedProtected} payment/qris dilewati, ${skippedExtension} ekstensi ditolak, ${skippedUnsafe} tidak aman dilewati)`);
    return {
      success: true, fileName: safeName, restored,
      skippedProtected, skippedExtension, skippedUnsafe, bytes: restoredBytes,
      timestamp: getNowLocalISO()
    };
  } catch (e) {
    logger.error(`[Backup] Failed to restore uploads from tar: ${e.message}`);
    return { success: false, error: e.message };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * Pulihkan arsip backup Telegram terenkripsi (.enc) yang diunggah
 * admin. Dekripsi dengan kunci server yang sama, lalu:
 * - database + settings dikeluarkan ke folder backups/ sebagai
 *   berkas restore terdaftar (admin memulihkannya lewat tombol
 *   Restore yang sudah ada, dengan semua pagar rekonsiliasi/
 *   field terlindungi yang berlaku; tidak langsung menimpa live),
 * - public/uploads dipulihkan lewat restoreUploadsFromTar
 *   (payment_proofs/qris tetap tidak ditimpa),
 * - sesi WA TIDAK dipulihkan otomatis (scan ulang/manual),
 *   dilaporkan jujur.
 * Arsip plaintext hasil dekripsi hanya berkas sementara dan
 * selalu dihapus sesudahnya.
 */
async function restoreEncryptedBackup(backupFileName, options = {}) {
  const { execFileSync } = require('child_process');
  const srcDir = path.resolve(options.backupDir || backupDir);
  const safeName = path.basename(String(backupFileName || ''));
  const encPath = path.join(srcDir, safeName);
  if (!safeName || !fs.existsSync(encPath) || !fs.statSync(encPath).isFile()) {
    return { success: false, error: `File backup tidak ditemukan: ${safeName}` };
  }
  const stamp = Date.now();
  const tmpTarName = `.restore-enc-${process.pid}-${stamp}.tar.gz`;
  const tmpTarPath = path.join(srcDir, tmpTarName);
  const tmpDir = path.join(srcDir, `.restore-enc-dir-${process.pid}-${stamp}`);
  try {
    await decryptBackupFile(encPath, tmpTarPath, options);
    const listOut = execFileSync('tar', ['-tzf', tmpTarPath],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const rawMembers = String(listOut).split('\n')
      .map(s => s.trim()).filter(Boolean);
    const members = rawMembers.map(s => s.replace(/^\.\//, ''));
    const rawMemberOf = (stripped) =>
      rawMembers[members.indexOf(stripped)] || stripped;
    for (const name of members) {
      if (name.includes('\\') || name.includes('\0') || path.isAbsolute(name) ||
          name.split('/').some(seg => seg === '..')) {
        return { success: false, error: `Arsip ditolak: path tidak aman "${name}".` };
      }
    }
    const dbMember = members.find(m =>
      /^backups\/(billing_db_.+\.db)$/.test(m));
    const settingsMember = members.find(m =>
      /^backups\/(settings_.+\.json)$/.test(m));
    const hasUploads = members.some(m =>
      m === 'public/uploads' || m.startsWith('public/uploads/'));
    const hasWaSession = members.some(m =>
      /(^|\/)auth_info_baileys(\/|$)/.test(m) || /whatsapp.*session/i.test(m));
    if (!dbMember && !settingsMember && !hasUploads) {
      return { success: false,
        error: 'Arsip terenkripsi terbuka, tetapi tidak berisi database/settings/uploads Gobes Net.' };
    }
    // Member database/settings wajib berkas biasa, bukan tautan.
    if (dbMember || settingsMember) {
      const verboseOut = execFileSync('tar', ['-tvzf', tmpTarPath],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      for (const line of String(verboseOut).split('\n')) {
        const isWanted = (dbMember && line.includes(dbMember)) ||
          (settingsMember && line.includes(settingsMember));
        if (isWanted && line.charAt(0) !== '-') {
          return { success: false,
            error: 'Arsip ditolak: database/settings bukan berkas biasa.' };
        }
      }
    }
    let databaseFile = null, settingsFile = null;
    const extractOne = (member, prefix) => {
      fs.mkdirSync(tmpDir, { recursive: true });
      execFileSync('tar',
        ['-xzf', tmpTarPath, '-C', tmpDir,
          '--no-same-owner', '--no-same-permissions', '--', rawMemberOf(member)],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      const extracted = path.join(tmpDir, ...member.split('/'));
      const st = fs.lstatSync(extracted);
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(`Arsip ditolak: "${member}" bukan berkas biasa.`);
      }
      if (st.size > 1024 * 1024 * 1024) {
        throw new Error(`Arsip ditolak: "${member}" melebihi 1 GB.`);
      }
      const destName = `${prefix}_${stamp}_${path.basename(member)}`;
      const destPath = path.join(srcDir, destName);
      fs.copyFileSync(extracted, destPath);
      try { fs.chmodSync(destPath, 0o600); } catch (_) {}
      return destName;
    };
    if (dbMember) {
      databaseFile = extractOne(dbMember, 'uploaded_db');
      const head = Buffer.alloc(16);
      const fd = fs.openSync(path.join(srcDir, databaseFile), 'r');
      try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
      if (head.toString('utf8') !== 'SQLite format 3\0') {
        try { fs.unlinkSync(path.join(srcDir, databaseFile)); } catch (_) {}
        return { success: false,
          error: 'Database di dalam arsip bukan SQLite yang valid. Restore dibatalkan.' };
      }
    }
    if (settingsMember) {
      settingsFile = extractOne(settingsMember, 'uploaded_settings');
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(srcDir, settingsFile), 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('bukan objek JSON');
        }
      } catch (e) {
        try { fs.unlinkSync(path.join(srcDir, settingsFile)); } catch (_) {}
        if (databaseFile) {
          try { fs.unlinkSync(path.join(srcDir, databaseFile)); } catch (_) {}
        }
        return { success: false,
          error: 'Settings di dalam arsip tidak valid (' + e.message + '). Restore dibatalkan.' };
      }
    }
    let uploads = null;
    if (hasUploads) {
      uploads = restoreUploadsFromTar(tmpTarName,
        { backupDir: srcDir, uploadsRoot: options.uploadsRoot });
      if (!uploads.success && !databaseFile && !settingsFile) {
        return { success: false, error: uploads.error };
      }
    }
    logger.info(`[Backup] Arsip terenkripsi dibuka: db=${databaseFile || '-'} ` +
      `settings=${settingsFile || '-'} uploads=${uploads ? uploads.restored : 0} ` +
      `sesiWA=${hasWaSession ? 'tidak dipulihkan otomatis' : 'tidak ada'}`);
    return {
      success: true, encryptedRestore: true, fileName: safeName,
      databaseFile, settingsFile,
      restored: uploads ? uploads.restored : 0,
      skippedProtected: uploads ? uploads.skippedProtected : 0,
      uploadsError: uploads && !uploads.success ? uploads.error : null,
      waSessionSkipped: hasWaSession,
      timestamp: getNowLocalISO(),
      message: 'Arsip terenkripsi berhasil dibuka.' +
        (databaseFile ? ` Database siap dipulihkan dari daftar backup: ${databaseFile}.` : '') +
        (settingsFile ? ` Pengaturan siap dipulihkan dari daftar backup: ${settingsFile}.` : '') +
        (uploads && uploads.success
          ? ` ${uploads.restored} file uploads dipulihkan, ${uploads.skippedProtected} file payment/qris sengaja tidak ditimpa.` : '') +
        (uploads && !uploads.success ? ` Uploads gagal dipulihkan: ${uploads.error}` : '') +
        (hasWaSession ? ' Sesi WhatsApp tidak dipulihkan otomatis; scan ulang bila perlu.' : '')
    };
  } catch (e) {
    logger.error(`[Backup] Gagal membuka arsip terenkripsi: ${e.message}`);
    return { success: false, error: e.message };
  } finally {
    try { fs.unlinkSync(tmpTarPath); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

/**
 * Parse timestamp dari nama file backup secara fleksibel
 */
function parseBackupTimestamp(fileName, stats) {
  try {
    // 1. Coba format YYYYMMDD_HHMMSS (e.g. billing_db_20260813_145818.db)
    const m1 = fileName.match(/(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
    if (m1) {
      return new Date(m1[1], m1[2] - 1, m1[3], m1[4], m1[5], m1[6]);
    }

    // 2. Coba format ISO YYYY-MM-DDTHH-mm-ss (e.g. billing_backup_2026-09-15T11-20-47.db)
    const m2 = fileName.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
    if (m2) {
      return new Date(m2[1], m2[2] - 1, m2[3], m2[4], m2[5], m2[6]);
    }

    // 3. Coba format timestamp epoch milliseconds (e.g. uploaded_db_1789234567890_...)
    const m3 = fileName.match(/_(\d{13})_/);
    if (m3) {
      return new Date(parseInt(m3[1], 10));
    }

    // 4. Fallback ke file birthtime / mtime
    return stats?.birthtime || stats?.mtime || new Date();
  } catch (e) {
    return stats?.mtime || new Date();
  }
}

/**
 * Klasifikasi file backup asli. Folder backups/ juga berisi file kerja
 * updater (gobesnet-update-last.json, log, lock) yang BUKAN backup:
 * file itu tidak boleh tampil sebagai backup settings 0 KB, tidak boleh
 * ikut retensi/kapasitas (terhapus), dan tidak boleh direstore.
 */
function classifyBackupFile(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (/^(billing_db_|billing_backup_|uploaded_db_).+\.(db|sqlite)$/.test(lower)) return 'database';
  if (/^(settings_|uploaded_settings_).+\.json$/.test(lower)) return 'settings';
  return null;
}

/**
 * Daftar semua backup yang tersedia
 */
function listBackups() {
  try {
    if (!fs.existsSync(backupDir)) {
      return { success: true, backups: [], total: 0 };
    }

    const files = fs.readdirSync(backupDir);
    const backups = [];

    for (const file of files) {
      if (file.startsWith('.')) continue; // ignore hidden files
      const filePath = path.join(backupDir, file);
      
      let stats;
      try {
        stats = fs.statSync(filePath);
      } catch (_) {
        continue;
      }
      if (stats.isDirectory()) { if (/^gobesnet-update-/.test(file)) { let sz=0; const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name); if(e.isDirectory())walk(p); else if(e.isFile())sz+=fs.statSync(p).size;}}; try{walk(filePath);}catch(_){} backups.push({fileName:file,type:'update',size:sz,sizeKB:Math.round(sz/1024),created:stats.mtime,createdDate:stats.mtime,modified:stats.mtime,restorable:false}); } continue; }
      if (!stats.isFile()) continue;
      if (stats.size <= 0) continue; // file kosong bukan backup yang bisa direstore

      const backupType = classifyBackupFile(file);
      if (!backupType) continue; // file kerja updater / non-backup diabaikan

      const backupDate = parseBackupTimestamp(file, stats);

      backups.push({
        fileName: file,
        type: backupType,
        size: stats.size,
        sizeKB: Math.round(stats.size / 1024),
        created: backupDate || stats.birthtime || stats.mtime,
        createdDate: backupDate,
        modified: stats.mtime
      });
    }

    // Urutkan berdasarkan tanggal terbaru di atas
    backups.sort((a, b) => {
      const ta = (a.createdDate ? a.createdDate.getTime() : 0);
      const tb = (b.createdDate ? b.createdDate.getTime() : 0);
      return tb - ta;
    });

    const restorable = backups.filter(b => b.type === 'database' || b.type === 'settings');
    const updateFolders = backups.filter(b => b.type === 'update');
    return {
      success: true,
      backups,
      // Rekonsiliasi: total = database + pengaturan. Folder update
      // ditampilkan terpisah, tidak dihitung backup dan tidak disentuh
      // retensi/kapasitas.
      total: restorable.length,
      databaseCount: restorable.filter(b => b.type === 'database').length,
      settingsCount: restorable.filter(b => b.type === 'settings').length,
      totalSize: restorable.reduce((sum, b) => sum + b.size, 0),
      updateFolders,
      updateCount: updateFolders.length,
      updateSize: updateFolders.reduce((sum, b) => sum + b.size, 0),
      lastBackup: restorable[0] || null,
      lastDatabaseBackup: restorable.find(b => b.type === 'database') || null
    };
  } catch (e) {
    logger.error(`[Backup] Failed to list backups: ${e.message}`);
    return {
      success: false,
      error: e.message,
      backups: []
    };
  }
}

/**
 * Rotasi ketat backup lokal (keputusan Imam 2026-12-25):
 * backup utama tersimpan di Telegram admin; disk STB hanya menyimpan
 * 3 pasang terbaru (database+pengaturan), total maks 100 MB.
 * Pasangan terbaru tidak pernah dihapus rotasi. Arsip tar/part kendaraan
 * kirim Telegram dan file restore-test basi ikut dibersihkan.
 * Folder rollback updater dipangkas updater sendiri (2 terbaru).
 */
function rotateLocalBackups(options = {}) {
  const keepPairs = Math.max(1, Math.min(LOCAL_BACKUP_KEEP_PAIRS,
    parseInt(options.keepPairs, 10) || LOCAL_BACKUP_KEEP_PAIRS));
  const maxBytes = Math.max(1, Number(options.maxMB) || LOCAL_BACKUP_MAX_MB) * 1024 * 1024;
  const protect = new Set((options.protect || []).filter(Boolean).map(x => path.basename(String(x))));
  // Tar/part yang sedang dikirim Telegram selalu dilindungi,
  // pemanggil rotasi tidak perlu (dan tidak bisa) tahu namanya.
  for (const f of telegramArchivesInFlight) protect.add(f);
  const result = listBackups();
  if (!result.success) return result;
  const restorable = (result.backups || []).filter(b => b.type === 'database' || b.type === 'settings');
  const keep = new Set(protect);
  for (const type of ['database', 'settings']) {
    restorable.filter(b => b.type === type).slice(0, keepPairs)
      .forEach(b => keep.add(b.fileName));
  }
  // Pasangan terbaru selalu selamat walau ukurannya sendiri > batas.
  for (const type of ['database', 'settings']) {
    const newest = restorable.find(b => b.type === type);
    if (newest) keep.add(newest.fileName);
  }
  let totalBytes = restorable.filter(b => keep.has(b.fileName))
    .reduce((sum, b) => sum + (b.size || 0), 0);
  if (totalBytes > maxBytes) {
    // Buang yang tertua di antara yang disimpan, kecuali pasangan terbaru/protect.
    const newestNames = new Set(['database', 'settings']
      .map(t => (restorable.find(b => b.type === t) || {}).fileName).filter(Boolean));
    const droppable = restorable.filter(b => keep.has(b.fileName) &&
      !protect.has(b.fileName) && !newestNames.has(b.fileName))
      .sort((a, b) => new Date(a.createdDate || a.modified) - new Date(b.createdDate || b.modified));
    for (const b of droppable) {
      if (totalBytes <= maxBytes) break;
      keep.delete(b.fileName); totalBytes -= (b.size || 0);
    }
  }
  const deletedFiles = [];
  for (const b of restorable) {
    if (keep.has(b.fileName)) continue;
    const fp = path.join(backupDir, path.basename(b.fileName));
    try {
      if (fs.existsSync(fp) && fs.lstatSync(fp).isFile()) {
        fs.unlinkSync(fp); deletedFiles.push(b.fileName);
        logger.info(`[Backup] Rotasi ketat menghapus backup lokal lama: ${b.fileName}`);
      }
    } catch (e) { logger.warn(`[Backup] Rotasi gagal menghapus ${b.fileName}: ${e.message}`); }
  }
  // Arsip kirim Telegram bukan backup lokal: sisa tar/part dari proses
  // yang mati di tengah kirim tidak boleh menumpuk. Yang sedang dikirim
  // dilindungi pemanggil lewat options.protect.
  let staleArchives = 0;
  try {
    for (const f of fs.readdirSync(backupDir)) {
      const isTar = /^gobesnet-backup-.+\.tar\.gz(\.enc)?(\.part-\d+)?$/.test(f);
      const isRestoreTmp = /^\.restore-test-.+\.db(-wal|-shm)?$/.test(f) ||
        /^\.restore-enc-.+\.tar\.gz$/.test(f);
      const isUploadedTar = /^uploaded_uploads_\d+_.+\.(tar|tar\.gz|tgz)$/i.test(f) ||
        /^uploaded_backup_\d+_.+\.enc$/i.test(f);
      if ((!isTar && !isRestoreTmp && !isUploadedTar) || protect.has(f)) continue;
      const fp = path.join(backupDir, f);
      try {
        const st = fs.lstatSync(fp);
        if (!st.isFile()) continue;
        if (isRestoreTmp && Date.now() - st.mtimeMs < 3600000) continue;
        fs.unlinkSync(fp); staleArchives++;
      } catch (_) {}
    }
  } catch (_) {}
  // Sampah instalasi lain ikut dipangkas berkala di sini agar tidak
  // menunggu restart/update: pre-upgrade simpan 1, rollback simpan 2,
  // branding simpan 2 per prefix, tmp yatim > 1 jam (bila tidak ada
  // kunci update), cap log. Chunk/APK tidak dipangkas di jalur ini
  // (hanya sesudah update terbukti sehat). Pasangan backup utama
  // 3 terbaru di atas tidak disentuh sapuan ini.
  let diskSwept = { deleted: [], truncated: [], errors: [] };
  try {
    diskSwept = diskCleanup.sweepDisk(projectRoot, {
      pruneApkArtifacts: false,
      protect: [...protect]
    });
    if (diskSwept.deleted.length) {
      logger.info(`[Backup] Sapuan sampah instalasi menghapus ${diskSwept.deleted.length} entri lama`);
    }
  } catch (e) {
    logger.warn(`[Backup] Sapuan sampah instalasi gagal: ${e.message}`);
  }
  const kept = restorable.filter(b => keep.has(b.fileName));
  return {
    success: true, deletedCount: deletedFiles.length, deletedFiles,
    staleArchives, keepPairs, maxMB: maxBytes / (1024 * 1024),
    diskCleanupDeleted: diskSwept.deleted,
    diskCleanupTruncated: diskSwept.truncated,
    keptCount: kept.length,
    totalSizeMB: Number((kept.reduce((sum, b) => sum + (b.size || 0), 0) / 1048576).toFixed(2))
  };
}

/**
 * Hapus backup lama berdasarkan retention policy.
 * Retensi manual dibatasi maks 7 hari dan tetap tunduk rotasi ketat
 * 3 pasang/100 MB; pasangan terbaru tidak dihapus.
 */
function cleanupOldBackups(retentionDays = 3) {
  retentionDays = Math.max(1, Math.min(7, parseInt(retentionDays, 10) || 3));
  try {
    const result = listBackups();
    if (!result.success) return result;
    const cutoffDate = new Date(Date.now() - retentionDays * 86400000);
    const restorable = (result.backups || []).filter(b => b.type === 'database' || b.type === 'settings');
    const newestNames = new Set(['database', 'settings']
      .map(t => (restorable.find(b => b.type === t) || {}).fileName).filter(Boolean));
    let deletedCount = 0;
    const deletedFiles = [];
    for (const backup of restorable) {
      if (newestNames.has(backup.fileName)) continue;
      const fileDate = backup.createdDate || backup.created;
      if (fileDate < cutoffDate) {
        const filePath = path.join(backupDir, path.basename(backup.fileName));
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          deletedCount++; deletedFiles.push(backup.fileName);
          logger.info(`[Backup] Deleted old backup: ${backup.fileName}`);
        }
      }
    }
    const rotation = rotateLocalBackups();
    return {
      success: true,
      deletedCount: deletedCount + (rotation.deletedCount || 0),
      deletedFiles: deletedFiles.concat(rotation.deletedFiles || []),
      retentionDays, rotation
    };
  } catch (e) {
    logger.error(`[Backup] Failed to cleanup old backups: ${e.message}`);
    return { success: false, error: e.message };
  }
}

/** Kapasitas lokal ketat: maks 100 MB, 3 pasang terbaru. */
function checkBackupCapacity(maxSizeMB = LOCAL_BACKUP_MAX_MB) {
  const rotation = rotateLocalBackups({ maxMB: Math.min(LOCAL_BACKUP_MAX_MB, Number(maxSizeMB) || LOCAL_BACKUP_MAX_MB) });
  if (!rotation.success) return rotation;
  return {
    success: true,
    action: rotation.deletedCount || rotation.staleArchives ? 'cleanup' : 'none',
    deletedCount: rotation.deletedCount,
    staleArchives: rotation.staleArchives,
    totalSizeMB: rotation.totalSizeMB.toFixed(2),
    maxSizeMB: rotation.maxMB,
    keepPairs: rotation.keepPairs
  };
}


/**
 * Jadwal backup otomatis.
 * Prinsip: backup LOKAL (database+pengaturan) dan kirim Telegram adalah
 * dua hal terpisah. Backup lokal jalan sesuai auto_backup_enabled;
 * Telegram HANYA dikirim bila telegram_enabled aktif DAN bot token +
 * admin id terkonfigurasi. Telegram nonaktif/belum terkonfigurasi bukan
 * kegagalan backup dan tidak boleh memicu alarm kritis / kirim paksa.
 */
let autoBackupTask = null;
let installedSchedule = null; // {schedule, timezone} yang benar-benar terpasang di proses ini
let lastScheduledRun = null;  // {at, ok, detail, telegramState}
let catchUpTimer = null;
let catchUpScheduledAt = null; // backup lokal sekali kejar ketertinggalan (bukan mengubah setting)
let pendingTelegramRetry = null; // {timer, nextRetryAt, attempt, files, missing, encName, resultFileName}
function autoBackupEnabledValue(value) {
  return parseBooleanSetting(value, true);
}
function telegramBackupState() {
  return telegramBackupStateFromSettings({
    telegram_enabled: getSetting('telegram_enabled', false),
    telegram_bot_token: getSetting('telegram_bot_token', ''),
    telegram_admin_id: getSetting('telegram_admin_id', ''),
    telegram_admin_chat_id: getSetting('telegram_admin_chat_id', ''),
    telegram_chat_id: getSetting('telegram_chat_id', '')
  });
}


function resolveAutoBackupConfig() {
  const enabled = autoBackupEnabledValue(getSetting('auto_backup_enabled', true));
  let schedule = String(getSetting('auto_backup_schedule', DEFAULT_AUTO_BACKUP_SCHEDULE) || '').trim()
    || DEFAULT_AUTO_BACKUP_SCHEDULE;
  if (schedule === LEGACY_AUTO_BACKUP_SCHEDULE) schedule = DEFAULT_AUTO_BACKUP_SCHEDULE;
  let timezone = String(getSetting('timezone', 'Asia/Jakarta') || 'Asia/Jakarta');
  let error = null;
  if (!isValidCronSchedule(schedule)) {
    error = `Jadwal backup "${schedule}" tidak valid, memakai ${DEFAULT_AUTO_BACKUP_SCHEDULE}.`;
    schedule = DEFAULT_AUTO_BACKUP_SCHEDULE;
  }
  if (!validTimezone(timezone)) {
    error = `${error ? error + ' ' : ''}Zona waktu "${timezone}" tidak valid, memakai Asia/Jakarta.`;
    timezone = 'Asia/Jakarta';
  }
  return { enabled, schedule, timezone, error };
}

function latestLocalBackupAge(nowMs = Date.now()) {
  try {
    const result = listBackups();
    const last = result && result.lastDatabaseBackup;
    if (!last) return { fileName: null, ageHours: null, modifiedAt: null };
    const modifiedMs = last.modified ? new Date(last.modified).getTime() : NaN;
    return {
      fileName: last.fileName || null,
      modifiedAt: Number.isFinite(modifiedMs) ? new Date(modifiedMs).toISOString() : null,
      ageHours: Number.isFinite(modifiedMs)
        ? Math.round(Math.max(0, (nowMs - modifiedMs) / 3600000) * 10) / 10 : null
    };
  } catch (_) {
    return { fileName: null, ageHours: null, modifiedAt: null };
  }
}
function getAutoBackupStatus() {
  const config = resolveAutoBackupConfig();
  const scheduled = Boolean(config.enabled && autoBackupTask && installedSchedule &&
    installedSchedule.schedule === config.schedule && installedSchedule.timezone === config.timezone);
  let error = config.error;
  if (config.enabled && !scheduled && !error) {
    error = installedSchedule
      ? 'Pengaturan jadwal berubah sesudah server jalan; simpan ulang Pengaturan atau restart server agar jadwal baru terpasang.'
      : 'Jadwal belum terpasang di proses server ini; simpan ulang Pengaturan atau restart server.';
  }
  let lastTelegram = null;
  try {
    const { getAppSetting } = require('../config/database');
    lastTelegram = getAppSetting('backup_telegram_last_v1', null);
  } catch (_) {}
  const telegram = telegramBackupState();
  const latest = latestLocalBackupAge();
  const health = backupHealthStatus({ enabled: config.enabled, scheduled, ageHours: latest.ageHours });
  const nextRun = scheduled ? nextCronRun(config.schedule, config.timezone) : null;
  return {
    enabled: config.enabled,
    // Kebijakan Imam sekali jalan berflag; sesudah itu pilihan admin dihormati.
    // catchUp = backup lokal SEKALI karena basi >36 jam, terjadwal
    // di proses ini, tanpa mengaktifkan jadwal otomatis/Telegram.
    settingUnchanged: true,
    catchUpScheduled: Boolean(catchUpTimer),
    catchUpScheduledAt,
    scheduled,
    schedule: config.schedule,
    scheduleLabel: describeCronSchedule(config.schedule),
    timezone: config.timezone,
    nextRunAt: nextRun ? nextRun.toISOString() : null,
    error,
    healthStatus: health.status,
    healthLabel: health.label,
    lastBackupFileName: latest.fileName,
    lastBackupAt: latest.modifiedAt,
    lastBackupAgeHours: latest.ageHours,
    lastRun: lastScheduledRun,
    telegramEnabled: telegram.enabled,
    telegramConfigured: telegram.configured,
    telegramState: telegram.state,
    telegramReason: telegram.reason,
    localKeepPairs: LOCAL_BACKUP_KEEP_PAIRS,
    localMaxMB: LOCAL_BACKUP_MAX_MB,
    localPolicy: `Backup utama ke Telegram; lokal hanya ${LOCAL_BACKUP_KEEP_PAIRS} pasang terbaru, maks ${LOCAL_BACKUP_MAX_MB} MB`,
    backupEncryption: backupEncryptionStatus(),
    telegramRetryPending: Boolean(pendingTelegramRetry),
    telegramRetryAt: pendingTelegramRetry ? pendingTelegramRetry.nextRetryAt : null,
    lastTelegram
  };
}
function recordTelegramBackup(ok, detail, state) {
  try {
    const { saveAppSetting } = require('../config/database');
    saveAppSetting('backup_telegram_last_v1', {
      ok: ok === null ? null : !!ok,
      state: state || (ok ? 'sent' : 'failed'),
      at: new Date().toISOString(),
      detail: String(detail || '').slice(0, 200)
    });
  } catch (_) {}
}

/**
 * Kirim bagian-bagian arsip ke chat admin dengan retry hanya
 * untuk pasangan (bagian, chat) yang belum berhasil — chat yang
 * sudah menerima bagian itu tidak dikirim ulang (audit #8).
 * parts: [{name, filePath, caption}]; sender(filePath, caption,
 * {targets}) -> false | {sentChats, failedChats, errors}.
 * missing awal (dari retry tertunda) membatasi tujuan per bagian.
 */
async function sendBackupParts(parts, sender, options = {}) {
  const delays = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs : [0, 3000, 10000];
  // missing: Map nama bagian -> Set chat yang belum menerima,
  // atau null = belum tahu (kirim ke semua chat).
  const missing = new Map();
  for (const part of parts) {
    const prior = (options.missing || []).find(m => m.name === part.name);
    missing.set(part.name, prior && !prior.unknown
      ? new Set((prior.chats || []).map(String)) : null);
  }
  let sentCount = 0;
  const errors = [];
  for (let round = 0; round < delays.length; round++) {
    const todo = parts.filter(p => {
      const m = missing.get(p.name);
      return m === null || m.size > 0;
    });
    if (!todo.length) break;
    if (delays[round] > 0) {
      await new Promise(r => setTimeout(r, delays[round]));
    }
    for (const part of todo) {
      const m = missing.get(part.name);
      const result = await sender(part.filePath, part.caption,
        m === null ? {} : { targets: [...m] });
      if (!result) {
        // Telegram nonaktif/tidak terkonfigurasi di tengah jalan:
        // tujuan belum diketahui tetap null agar retry berikutnya
        // mencoba semua chat lagi, bukan terkunci sentinel.
        errors.push('Telegram tidak terkirim (nonaktif/belum terkonfigurasi)');
        continue;
      }
      sentCount += (result.sentChats || []).length;
      for (const e of result.errors || []) errors.push(e);
      missing.set(part.name, new Set((result.failedChats || []).map(String)));
    }
  }
  const missingList = parts
    .map(p => {
      const m = missing.get(p.name);
      return m === null
        ? { name: p.name, chats: [], unknown: true }
        : { name: p.name, chats: [...m] };
    })
    .filter(m => m.unknown || m.chats.length);
  const failedCount = missingList.reduce(
    (s, m) => s + (m.unknown ? 1 : m.chats.length), 0);
  return { ok: failedCount === 0, sentCount, failedCount,
    errors: [...new Set(errors)].slice(0, 3), missing: missingList };
}
function cleanupTelegramArchiveFiles(names) {
  for (const name of names || []) {
    try { fs.unlinkSync(path.join(backupDir, path.basename(name))); } catch (_) {}
    unmarkTelegramArchiveInFlight(name);
  }
}
function cancelPendingTelegramRetry(reason) {
  if (!pendingTelegramRetry) return;
  clearTimeout(pendingTelegramRetry.timer);
  cleanupTelegramArchiveFiles(pendingTelegramRetry.files);
  logger.info('[Backup] Retry Telegram tertunda dibatalkan: ' + reason);
  pendingTelegramRetry = null;
}
/** Gagal kirim sesudah retry cepat: coba lagi berkas terenkripsi
 * yang sama 15 menit kemudian (maks 2x), hanya pasangan
 * (bagian, chat) yang belum berhasil. Berkas dilindungi dari
 * rotasi selama menunggu; restart proses membatalkannya dan
 * catatan panel tetap jujur gagal/tertunda. */
function scheduleTelegramRetry(state, options = {}) {
  const delayMs = Number.isFinite(Number(options.telegramRetryDelayMs))
    ? Math.max(0, Number(options.telegramRetryDelayMs)) : 15 * 60 * 1000;
  const maxRetries = Number.isFinite(Number(options.telegramRetryMax))
    ? Math.max(0, Number(options.telegramRetryMax)) : 2;
  if (state.attempt >= maxRetries) return false;
  const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
  const timer = setTimeout(async () => {
    const current = pendingTelegramRetry;
    pendingTelegramRetry = null;
    if (!current) return;
    try {
      const { sendAdminDocument } = require('./telegramBot');
      const parts = current.parts.filter(p =>
        fs.existsSync(p.filePath));
      if (parts.length !== current.parts.length) {
        throw new Error('Berkas arsip retry Telegram hilang dari disk; backup lokal tetap ada, kiriman Telegram malam itu gagal.');
      }
      const sent = await sendBackupParts(parts, sendAdminDocument,
        { missing: current.missing });
      if (sent.ok) {
        recordTelegramBackup(true, current.encName, 'sent');
        lastScheduledRun = { at: new Date().toISOString(), ok: true,
          detail: current.resultFileName, telegramState: 'sent' };
        logger.info('[Backup] Retry tertunda berhasil: arsip terenkripsi terkirim ke Telegram.');
        cleanupTelegramArchiveFiles(current.files);
      } else if (scheduleTelegramRetry(
          { ...current, attempt: current.attempt + 1, missing: sent.missing,
            sentSoFar: (current.sentSoFar || 0) + sent.sentCount },
          options)) {
        recordTelegramBackup(null,
          `${current.encName} — sebagian/gagal terkirim, retry berikutnya ${pendingTelegramRetry.nextRetryAt}`,
          'retry');
      } else {
        const partial = (current.sentSoFar || 0) + sent.sentCount > 0;
        recordTelegramBackup(false,
          `${current.encName} — gagal terkirim ke ${sent.failedCount} tujuan sesudah retry: ${sent.errors.join('; ') || 'sebab tidak diketahui'}`,
          partial ? 'partial' : 'failed');
        lastScheduledRun = { at: new Date().toISOString(), ok: true,
          detail: current.resultFileName,
          telegramState: partial ? 'partial' : 'failed' };
        try { require('./adminNotifyService').notify({ dedupeKey: 'backup_failed:telegram:' + new Date().toISOString().slice(0,10), type: 'backup_failed', severity: 'critical', title: '🚨 Backup lokal berhasil, kirim Telegram gagal sesudah retry', body: sent.errors.join('; ') || 'Telegram tidak terkirim', speech: 'Peringatan. Backup lokal berhasil, tetapi kirim ke Telegram gagal sesudah dicoba lagi.' }); } catch (_) {}
        cleanupTelegramArchiveFiles(current.files);
      }
    } catch (e) {
      recordTelegramBackup(false, e.message, 'failed');
      cleanupTelegramArchiveFiles(current.files);
    }
  }, delayMs);
  if (timer.unref) timer.unref();
  pendingTelegramRetry = { ...state, timer, nextRetryAt };
  return true;
}

let scheduledBackupRunning = false;
async function runScheduledBackupOnce(options = {}) {
  // Cron, catch-up, dan simpan-pengaturan bisa memicu bersamaan:
  // dua jalan sekaligus bertabrakan nama file/tar per detik dan
  // saling menghapus arsip kirim. Jalan kedua dilewati, bukan gagal.
  if (scheduledBackupRunning) {
    logger.info('[Backup] Backup terjadwal lain sedang berjalan; jalan ini dilewati.');
    return { success: false, skipped: true,
      error: 'Backup terjadwal lain sedang berjalan.', telegramState: 'not_attempted' };
  }
  scheduledBackupRunning = true;
  try {
    return await runScheduledBackupInner(options);
  } finally {
    scheduledBackupRunning = false;
  }
}
async function runScheduledBackupInner(options = {}) {
  logger.info('[Backup] Starting scheduled backup...');
  const result = await backupAll();
  if (!result.success) {
    lastScheduledRun = { at: new Date().toISOString(), ok: false,
      detail: String(result.error || 'Backup terjadwal gagal.'), telegramState: 'not_attempted' };
    logger.error('[Backup] Scheduled backup failed: ' + result.error);
    try { require('./adminNotifyService').notify({ dedupeKey: 'backup_failed:scheduled:' + new Date().toISOString().slice(0,10), type: 'backup_failed', severity: 'critical', title: '🚨 Backup otomatis gagal', body: String(result.error || 'Backup terjadwal gagal.'), speech: 'Peringatan. Backup otomatis gagal. Segera periksa.' }); } catch (_) {}
    return { ...result, telegramState: 'not_attempted' };
  }
  logger.info('[Backup] Scheduled backup completed successfully: ' + result.fileName);
  checkBackupCapacity(LOCAL_BACKUP_MAX_MB);

  const telegram = telegramBackupState();
  if (options.skipTelegram || telegram.state !== 'ready') {
    const reason = options.skipTelegram
      ? 'Kirim Telegram dilewati pada jalan ini; backup lokal berhasil.'
      : telegram.reason;
    recordTelegramBackup(null, reason, 'skipped');
    lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: 'skipped' };
    logger.info('[Backup] ' + reason);
    return { ...result, telegramState: 'skipped', telegramReason: reason };
  }

  // Backup baru menggantikan retry tertunda backup lama.
  cancelPendingTelegramRetry('digantikan backup terjadwal baru');
  const tarName = `gobesnet-backup-${getBackupTimestamp()}-${process.pid}.tar.gz`;
  const tarPath = path.join(backupDir, tarName);
  const encName = tarName + '.enc';
  const encPath = path.join(backupDir, encName);
  // Tandai SEBELUM arsip dibuat: rotasi bersamaan tidak menghapus
  // tar/enc/part selama pembuatan + pengiriman Telegram berjalan.
  markTelegramArchiveInFlight(tarName);
  markTelegramArchiveInFlight(encName);
  let archiveFiles = [tarName, encName];
  let keepForRetry = false;
  try {
    const { execFileSync } = require('child_process');
    // Folder sesi WA hanya yang sah di dalam aplikasi; nilai
    // berbahaya (mis. 'database') tidak ikut diarsipkan/dikirim.
    const { resolveWaAuthFolder } = require('../utils/waSessionPath');
    const waFolderAbs = resolveWaAuthFolder(projectRoot,
      getSetting('whatsapp_auth_folder', 'auth_info_baileys'));
    const waFolder = waFolderAbs ? path.relative(projectRoot, waFolderAbs) : '';
    const items = [path.join('backups', result.database.fileName), path.join('backups', result.settings.fileName), waFolder, path.join('public','uploads')]
      .filter(x => x && !x.startsWith('..') && fs.existsSync(path.join(projectRoot, x)));
    execFileSync('tar', ['-czf', tarPath, '-C', projectRoot, ...items]);
    // Audit #4: yang dikirim hanya arsip terenkripsi. Tanpa kunci
    // kuat encryptBackupFile menolak (gagal tertutup), plaintext
    // tidak pernah dikirim; tar plaintext lokal langsung dihapus
    // sesudah enkripsi jadi.
    const encrypted = await encryptBackupFile(tarPath, encPath);
    try { fs.unlinkSync(tarPath); } catch (_) {}
    unmarkTelegramArchiveInFlight(tarName);
    archiveFiles = [encName];
    const { sendAdminDocument } = require('./telegramBot');
    let parts;
    if (encrypted.size <= 45 * 1024 * 1024) {
      parts = [{ name: encName, filePath: encPath,
        caption: `💾 Backup harian Gobes Net (terenkripsi) ${encName}\nPulihkan lewat menu Backup & Pemulihan: unggah berkas .enc ini.` }];
    } else {
      execFileSync('split', ['-b', '45M', '-d', '-a', '3', encPath, encPath + '.part-']);
      const partNames = fs.readdirSync(backupDir)
        .filter(f => f.startsWith(encName + '.part-')).sort();
      for (const part of partNames) markTelegramArchiveInFlight(part);
      archiveFiles = [encName, ...partNames];
      parts = partNames.map((name, i) => ({ name,
        filePath: path.join(backupDir, name),
        caption: `💾 Backup Gobes Net (terenkripsi) bagian ${i + 1}/${partNames.length}: ${name}\nGabungkan semua bagian berurutan, lalu unggah berkas .enc hasil gabungan di menu Backup & Pemulihan.` }));
    }
    const sent = await sendBackupParts(parts, sendAdminDocument,
      { retryDelaysMs: options.telegramRetryDelaysMs });
    if (sent.ok) {
      recordTelegramBackup(true, encName, 'sent');
      lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: 'sent' };
      return { ...result, telegramState: 'sent' };
    }
    const failDetail = `${encName} — terkirim ${sent.sentCount} tujuan, gagal ${sent.failedCount} tujuan: ${sent.errors.join('; ') || 'sebab tidak diketahui'}`;
    if (scheduleTelegramRetry({
        attempt: 0, parts, missing: sent.missing, files: archiveFiles,
        encName, resultFileName: result.fileName, sentSoFar: sent.sentCount
      }, options)) {
      keepForRetry = true;
      recordTelegramBackup(null,
        `${failDetail}; retry berikutnya ${pendingTelegramRetry.nextRetryAt}`, 'retry');
      lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: 'retry' };
      logger.warn('[Backup] Kirim Telegram belum lengkap, retry tertunda dijadwalkan: ' + failDetail);
      return { ...result, telegramState: 'retry', telegramError: failDetail };
    }
    const partial = sent.sentCount > 0;
    recordTelegramBackup(false, failDetail, partial ? 'partial' : 'failed');
    lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: partial ? 'partial' : 'failed' };
    logger.warn('[Backup] Backup lokal berhasil, gagal kirim Telegram: ' + failDetail);
    try { require('./adminNotifyService').notify({ dedupeKey: 'backup_failed:telegram:' + new Date().toISOString().slice(0,10), type: 'backup_failed', severity: 'critical', title: '🚨 Backup lokal berhasil, kirim Telegram gagal', body: failDetail, speech: 'Peringatan. Backup lokal berhasil, tetapi kirim ke Telegram gagal.' }); } catch (_) {}
    return { ...result, telegramState: partial ? 'partial' : 'failed', telegramError: failDetail };
  } catch (e) {
    recordTelegramBackup(false, e.message, 'failed');
    lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: 'failed' };
    logger.warn('[Backup] Backup lokal berhasil, gagal kirim Telegram: ' + e.message);
    try { require('./adminNotifyService').notify({ dedupeKey: 'backup_failed:telegram:' + new Date().toISOString().slice(0,10), type: 'backup_failed', severity: 'critical', title: '🚨 Backup lokal berhasil, kirim Telegram gagal', body: e.message, speech: 'Peringatan. Backup lokal berhasil, tetapi kirim ke Telegram gagal.' }); } catch (_) {}
    return { ...result, telegramState: 'failed', telegramError: e.message };
  } finally {
    // Arsip hanya kendaraan kirim; salinan lokal database+pengaturan
    // tetap ada. Dihapus SESUDAH pengiriman selesai/gagal terbukti,
    // kecuali retry tertunda masih membutuhkannya (dilindungi
    // tanda in-flight dari rotasi selama menunggu).
    if (!keepForRetry) cleanupTelegramArchiveFiles(archiveFiles);
    try { fs.unlinkSync(tarPath); } catch (_) {}
    unmarkTelegramArchiveInFlight(tarName);
  }
}

let backupPolicyApplied = false;
function applyBackupPolicyOnce() {
  // Keputusan Imam 2026-12-25 sekali jalan: backup otomatis aktif
  // pukul 00.00 ke Telegram, lokal rotasi ketat. Sesudah itu pilihan
  // admin di Pengaturan dihormati (flag mencegah dipaksa lagi).
  if (backupPolicyApplied) return;
  backupPolicyApplied = true;
  try {
    const { getAppSetting, saveAppSetting } = require('../config/database');
    if (getAppSetting('backup_policy_telegram_20261225_v1', null)) return;
    const { saveSettings } = require('../config/settingsManager');
    const ok = saveSettings({
      auto_backup_enabled: true,
      auto_backup_schedule: DEFAULT_AUTO_BACKUP_SCHEDULE
    });
    if (ok) {
      saveAppSetting('backup_policy_telegram_20261225_v1',
        { at: new Date().toISOString(), schedule: DEFAULT_AUTO_BACKUP_SCHEDULE,
          keepPairs: LOCAL_BACKUP_KEEP_PAIRS, maxMB: LOCAL_BACKUP_MAX_MB });
      logger.info('[Backup] Kebijakan Imam diterapkan sekali: otomatis 00.00 ke Telegram, lokal 3 pasang/100 MB.');
    }
  } catch (e) { logger.warn('[Backup] Kebijakan backup sekali jalan gagal: ' + e.message); }
}
function scheduleAutoBackup(options = {}) {
  applyBackupPolicyOnce();
  // Bersihkan tumpukan lama segera sesudah update/restart, jangan
  // menunggu backup berikutnya; pasangan terbaru tetap selamat.
  try { rotateLocalBackups(); } catch (e) { logger.warn('[Backup] Rotasi awal gagal: ' + e.message); }
  const config = resolveAutoBackupConfig();
  if (autoBackupTask) {
    try { autoBackupTask.stop(); } catch (_) {}
    autoBackupTask = null;
  }
  installedSchedule = null;
  if (catchUpTimer) { clearTimeout(catchUpTimer); catchUpTimer = null; catchUpScheduledAt = null; }
  if (!config.enabled) {
    logger.info('[Backup] Auto backup disabled');
    // Jadwal otomatis nonaktif adalah pilihan Imam dan tidak diubah.
    // Tetapi backup lokal yang sudah basi >36 jam tetap dikejar SEKALI
    // saat server jalan (tanpa Telegram, tanpa mengaktifkan jadwal),
    // supaya update/restart tidak membiarkan database tanpa salinan
    // segar berhari-hari.
    if (options.catchUp !== false) {
      const latest = latestLocalBackupAge();
      if (latest.ageHours === null || latest.ageHours > 36) {
        const delayMs = Number.isFinite(Number(options.catchUpDelayMs))
          ? Math.max(0, Number(options.catchUpDelayMs)) : 90000;
        catchUpScheduledAt = new Date(Date.now() + delayMs).toISOString();
        catchUpTimer = setTimeout(() => {
          catchUpTimer = null; catchUpScheduledAt = null;
          runScheduledBackupOnce({ skipTelegram: true }).catch((e) =>
            logger.warn('[Backup] Backup lokal kejar ketertinggalan gagal: ' + e.message));
        }, delayMs);
        if (catchUpTimer.unref) catchUpTimer.unref();
        logger.info(`[Backup] Otomatis nonaktif, tetapi backup terakhir ${latest.ageHours === null ? 'belum ada' : 'basi ' + latest.ageHours + ' jam'}; backup lokal sekali dijadwalkan.`);
      }
    }
    return getAutoBackupStatus();
  }
  const nodeCron = require('node-cron');
  let schedule = config.schedule;
  let timezone = config.timezone;
  const run = async () => {
    try { await runScheduledBackupOnce(); }
    catch (cronErr) {
      lastScheduledRun = { at: new Date().toISOString(), ok: false, detail: cronErr.message, telegramState: 'not_attempted' };
      logger.error('[Backup] Scheduled backup exception: ' + cronErr.message);
      try { require('./adminNotifyService').notify({ dedupeKey: 'backup_failed:exception:' + new Date().toISOString().slice(0,10), type: 'backup_failed', severity: 'critical', title: '🚨 Backup otomatis gagal', body: cronErr.message, speech: 'Peringatan. Backup otomatis gagal. Segera periksa.' }); } catch (_) {}
    }
  };
  try {
    autoBackupTask = nodeCron.schedule(schedule, run, { timezone });
  } catch (e) {
    // Jadwal tersimpan rusak tidak boleh membuat backup mati diam-diam.
    schedule = DEFAULT_AUTO_BACKUP_SCHEDULE; timezone = 'Asia/Jakarta';
    autoBackupTask = nodeCron.schedule(schedule, run, { timezone });
    logger.warn(`[Backup] Jadwal gagal dipasang (${e.message}), memakai ${schedule} ${timezone}.`);
  }
  installedSchedule = { schedule, timezone };
  if (config.error) logger.warn('[Backup] ' + config.error);
  logger.info(`[Backup] Auto backup scheduled: ${schedule} (${timezone})`);

  // Kejar ketertinggalan: server sempat mati/nonaktif sampai backup basi
  // >36 jam, jangan tunggu jadwal berikutnya. Sekali per proses, lokal
  // saja (Telegram mengikuti jadwal normal berikutnya, tidak dipaksa).
  if (options.catchUp !== false) {
    const latest = latestLocalBackupAge();
    if (latest.ageHours === null || latest.ageHours > 36) {
      const delayMs = Number.isFinite(Number(options.catchUpDelayMs))
        ? Math.max(0, Number(options.catchUpDelayMs)) : 90000;
      catchUpScheduledAt = new Date(Date.now() + delayMs).toISOString();
      catchUpTimer = setTimeout(() => {
        catchUpTimer = null; catchUpScheduledAt = null;
        runScheduledBackupOnce({ skipTelegram: true }).catch((e) =>
          logger.warn('[Backup] Backup kejar ketertinggalan gagal: ' + e.message));
      }, delayMs);
      if (catchUpTimer.unref) catchUpTimer.unref();
      logger.info(`[Backup] Backup terakhir ${latest.ageHours === null ? 'belum ada' : 'basi ' + latest.ageHours + ' jam'}; backup lokal kejar ketertinggalan dijadwalkan.`);
    }
  }
  return getAutoBackupStatus();
}

/**
 * Tes restore kering: salin backup DB ke berkas sementara, periksa
 * integritas + tabel inti, lalu hapus salinannya. Database live dan
 * setting backup otomatis Imam TIDAK disentuh sama sekali.
 */
async function verifyRestoreBackup(backupFileName) {
  const safeName = path.basename(String(backupFileName || ''));
  const backupFilePath = path.join(backupDir, safeName);
  if (!safeName || !fs.existsSync(backupFilePath)) {
    return { success: false, error: `File backup tidak ditemukan: ${safeName}` };
  }
  const tmpPath = path.join(backupDir, `.restore-test-${process.pid}-${Date.now()}.db`);
  let testDb = null;
  try {
    fs.copyFileSync(backupFilePath, tmpPath);
    testDb = new Database(tmpPath, { readonly: true, fileMustExist: true });
    const check = testDb.pragma('integrity_check');
    if (!check || !check.length || check[0].integrity_check !== 'ok') {
      throw new Error('Integritas SQLite gagal (file backup corrupt).');
    }
    const tables = testDb.prepare(
      "SELECT count(*) as c FROM sqlite_master WHERE type='table'").get();
    const core = testDb.prepare(
      "SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name IN ('customers','invoices','users')").get();
    if (!core || core.c === 0) {
      throw new Error('Struktur database tidak cocok (tabel sistem billing tidak ditemukan).');
    }
    return {
      success: true, fileName: safeName,
      size: fs.statSync(backupFilePath).size,
      tables: tables ? tables.c : null, coreTables: core.c,
      checkedAt: getNowLocalISO()
    };
  } catch (e) {
    return { success: false, fileName: safeName, error: e.message };
  } finally {
    if (testDb) { try { testDb.close(); } catch (_) {} }
    for (const suffix of ['', '-wal', '-shm']) {
      try { if (fs.existsSync(tmpPath + suffix)) fs.unlinkSync(tmpPath + suffix); } catch (_) {}
    }
  }
}

module.exports = {
  verifyRestoreBackup,
  stampBackupMeta,
  backupDatabase,
  backupSettings,
  backupAll,
  restoreDatabase,
  restoreSettings,
  mergeRestoredSettings,
  restoreUploadsFromTar,
  restoreEncryptedBackup,
  encryptBackupFile,
  decryptBackupFile,
  isEncryptedBackupData,
  backupKeyCandidates,
  backupEncryptionStatus,
  sendBackupParts,
  listBackups,
  classifyBackupFile,
  cleanupOldBackups,
  rotateLocalBackups,
  checkBackupCapacity,
  LOCAL_BACKUP_KEEP_PAIRS,
  LOCAL_BACKUP_MAX_MB,
  scheduleAutoBackup,
  runScheduledBackupOnce,
  getAutoBackupStatus,
  autoBackupEnabledValue,
  parseBooleanSetting,
  isValidCronSchedule,
  describeCronSchedule,
  nextCronRun,
  telegramBackupState,
  markTelegramArchiveInFlight,
  unmarkTelegramArchiveInFlight,
  telegramArchiveInFlight,
  latestLocalBackupAge,
  backupHealthStatus,
  DEFAULT_AUTO_BACKUP_SCHEDULE
};
