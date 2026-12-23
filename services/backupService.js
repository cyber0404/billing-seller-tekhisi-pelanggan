/**
 * Service: Backup & Recovery System
 * Melakukan backup & restore otomatis database dan settings secara aman dan andal
 */
const fs = require('fs');
const path = require('path');
let Database = null;
try { Database = require('better-sqlite3'); } catch (_) { Database = null; }
let logger = console;
try { logger = require('../config/logger').logger || console; } catch (_) {}
let getSetting = (key, fallback) => fallback;
let getCurrentDateInTimezone = () => new Date();
let getNowLocalISO = () => new Date().toISOString();
try {
  ({ getSetting, getCurrentDateInTimezone, getNowLocalISO } =
    require('../config/settingsManager'));
} catch (_) {}
const {
  DEFAULT_AUTO_BACKUP_SCHEDULE, parseBooleanSetting, validTimezone,
  isValidCronSchedule, describeCronSchedule, nextCronRun,
  telegramBackupState: telegramBackupStateFromSettings, backupHealthStatus
} = require('../utils/backupSchedule');

const projectRoot = path.join(__dirname, '..');
const backupDir = path.join(projectRoot, 'backups');
const dbPath = path.join(projectRoot, 'database', 'billing.db');
const settingsPath = path.join(projectRoot, 'settings.json');

// Pastikan direktori backup ada
if (!fs.existsSync(backupDir)) {
  fs.mkdirSync(backupDir, { recursive: true });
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

/**
 * Backup database SQLite dengan WAL Checkpoint & Atomic Online Backup
 */
async function backupDatabase() {
  try {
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
  const fileNames = [dbResult.fileName, settingsResult.fileName].filter(Boolean).join(', ');

  return {
    success,
    database: dbResult,
    settings: settingsResult,
    fileName: fileNames,
    timestamp: getNowLocalISO(),
    error: (!success) ? [dbResult.error, settingsResult.error].filter(Boolean).join('; ') : null
  };
}

/**
 * Restore database dari backup
 */
async function restoreDatabase(backupFileName) {
  let testDb = null;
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
      const tableCheck = testDb.prepare("SELECT count(*) as c FROM sqlite_master WHERE type='table' AND name IN ('customers', 'invoices', 'users')").get();
      if (!tableCheck || tableCheck.c < 3) {
        throw new Error('Struktur database tidak cocok (tabel sistem billing tidak ditemukan).');
      }
    } catch (valErr) {
      if (testDb) { try { testDb.close(); } catch(_) {} }
      return {
        success: false,
        error: `File backup rusak / tidak valid: ${valErr.message}`
      };
    }

    // 2. Buat backup keselamatan (pre-restore backup) dari database saat ini
    const preRestoreBackup = await backupDatabase();
    if (!preRestoreBackup.success) {
      if (testDb) { try { testDb.close(); } catch(_) {} }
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

    return {
      success: true,
      fileName: safeName,
      size: stats.size,
      timestamp: getNowLocalISO(),
      preRestoreBackup: preRestoreBackup.fileName || null,
      isPm2
    };
  } catch (e) {
    if (testDb) { try { testDb.close(); } catch(_) {} }
    logger.error(`[Backup] Failed to restore database: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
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

    // 1. Verifikasi validitas JSON
    const content = fs.readFileSync(backupFilePath, 'utf8');
    try {
      const parsed = JSON.parse(content);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' || !Object.keys(parsed).length) throw new Error('settings kosong/bukan objek');
    } catch (jsonErr) {
      return {
        success: false,
        error: `File settings tidak valid (JSON error: ${jsonErr.message})`
      };
    }

    // 2. Buat pre-restore backup settings
    const preRestoreBackup = backupSettings();
    if (!preRestoreBackup.success) return { success: false, error: 'Restore dibatalkan: backup keselamatan settings gagal dibuat.' };

    // 3. Restore file
    fs.copyFileSync(backupFilePath, settingsPath);

    const stats = fs.statSync(settingsPath);
    const sizeKB = Math.round(stats.size / 1024);

    logger.info(`[Backup] Settings restored from: ${safeName} (${sizeKB} KB)`);
    
    return {
      success: true,
      fileName: safeName,
      size: stats.size,
      timestamp: getNowLocalISO(),
      preRestoreBackup: preRestoreBackup.fileName || null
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
      `(${restored} file, ${skippedProtected} payment/qris dilewati, ${skippedUnsafe} tidak aman dilewati)`);
    return {
      success: true, fileName: safeName, restored,
      skippedProtected, skippedUnsafe, bytes: restoredBytes,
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
 * Hapus backup lama berdasarkan retention policy
 */
function cleanupOldBackups(retentionDays = 30) {
  retentionDays = Math.max(1, Math.min(365, parseInt(retentionDays, 10) || 30));
  try {
    const result = listBackups();
    if (!result.success) {
      return result;
    }

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

    let deletedCount = 0;
    const deletedFiles = [];

    for (const backup of result.backups) {
      if (backup.type === 'update' || backup.restorable === false) continue;
      const fileDate = backup.createdDate || backup.created;
      if (fileDate < cutoffDate) {
        const filePath = path.join(backupDir, backup.fileName);
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          deletedCount++;
          deletedFiles.push(backup.fileName);
          logger.info(`[Backup] Deleted old backup: ${backup.fileName}`);
        }
      }
    }

    return {
      success: true,
      deletedCount,
      deletedFiles,
      retentionDays
    };
  } catch (e) {
    logger.error(`[Backup] Failed to cleanup old backups: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
}

/**
 * Cek kapasitas backup dan hapus jika perlu (jaga di bawah maxSizeMB)
 */
function checkBackupCapacity(maxSizeMB = 500) {
  try {
    const result = listBackups();
    if (!result.success) {
      return result;
    }

    const restorable = result.backups.filter(b => b.type !== 'update' && b.restorable !== false);
    const totalSize = restorable.reduce((sum, backup) => sum + backup.size, 0);
    let totalSizeMB = totalSize / (1024 * 1024);

    if (totalSizeMB > maxSizeMB) {
      logger.warn(`[Backup] Backup size (${totalSizeMB.toFixed(2)} MB) exceeds limit (${maxSizeMB} MB)`);
      
      // Hapus backup paling lama sampai kapasitas aman
      const sortedBackups = [...restorable].sort((a, b) => {
        const ta = (a.createdDate ? a.createdDate.getTime() : 0);
        const tb = (b.createdDate ? b.createdDate.getTime() : 0);
        return ta - tb;
      });
      let deletedCount = 0;
      
      for (const backup of sortedBackups) {
        if (totalSizeMB <= maxSizeMB * 0.8) { // Hapus sampai 80% dari limit
          break;
        }
        
        const filePath = path.join(backupDir, backup.fileName);
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          totalSizeMB -= backup.size / (1024 * 1024);
          deletedCount++;
          logger.info(`[Backup] Deleted backup for capacity: ${backup.fileName}`);
        }
      }

      return {
        success: true,
        action: 'cleanup',
        deletedCount,
        totalSizeMB: totalSizeMB.toFixed(2),
        maxSizeMB
      };
    }

    return {
      success: true,
      action: 'none',
      totalSizeMB: totalSizeMB.toFixed(2),
      maxSizeMB
    };
  } catch (e) {
    logger.error(`[Backup] Failed to check backup capacity: ${e.message}`);
    return {
      success: false,
      error: e.message
    };
  }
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
    // Setting Imam tidak diubah aplikasi: nonaktif tetap nonaktif.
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
  checkBackupCapacity(500);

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

  const tarName = `gobesnet-backup-${getBackupTimestamp()}-${process.pid}.tar.gz`;
  const tarPath = path.join(backupDir, tarName);
  try {
    const { execFileSync } = require('child_process');
    const waFolderRaw = String(getSetting('whatsapp_auth_folder', 'auth_info_baileys') || 'auth_info_baileys');
    const waFolder = path.isAbsolute(waFolderRaw) ? path.relative(projectRoot, waFolderRaw) : waFolderRaw;
    const items = [path.join('backups', result.database.fileName), path.join('backups', result.settings.fileName), waFolder, path.join('public','uploads')]
      .filter(x => x && !x.startsWith('..') && fs.existsSync(path.join(projectRoot, x)));
    execFileSync('tar', ['-czf', tarPath, '-C', projectRoot, ...items]);
    const { sendAdminDocument } = require('./telegramBot');
    const size = fs.statSync(tarPath).size;
    if (size <= 45 * 1024 * 1024) {
      const sent = await sendAdminDocument(tarPath, `💾 Backup harian Gobes Net ${tarName}`);
      if (!sent) throw new Error('Telegram tidak terkirim');
    } else {
      execFileSync('split', ['-b', '45M', '-d', '-a', '3', tarPath, tarPath + '.part-']);
      const parts = fs.readdirSync(backupDir).filter(f => f.startsWith(tarName + '.part-')).sort();
      for (let i = 0; i < parts.length; i++) {
        const sent = await sendAdminDocument(path.join(backupDir, parts[i]), `💾 Backup Gobes Net bagian ${i + 1}/${parts.length}: ${parts[i]}`);
        if (!sent) throw new Error('Telegram tidak terkirim bagian ' + (i + 1));
      }
    }
    recordTelegramBackup(true, tarName, 'sent');
    lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: 'sent' };
    return { ...result, telegramState: 'sent' };
  } catch (e) {
    recordTelegramBackup(false, e.message, 'failed');
    lastScheduledRun = { at: new Date().toISOString(), ok: true, detail: result.fileName, telegramState: 'failed' };
    logger.warn('[Backup] Backup lokal berhasil, gagal kirim Telegram: ' + e.message);
    try { require('./adminNotifyService').notify({ dedupeKey: 'backup_failed:telegram:' + new Date().toISOString().slice(0,10), type: 'backup_failed', severity: 'critical', title: '🚨 Backup lokal berhasil, kirim Telegram gagal', body: e.message, speech: 'Peringatan. Backup lokal berhasil, tetapi kirim ke Telegram gagal.' }); } catch (_) {}
    return { ...result, telegramState: 'failed', telegramError: e.message };
  } finally {
    // Arsip tar hanya kendaraan kirim; salinan lokal database+pengaturan
    // tetap ada. Jangan biarkan tar/part menumpuk atau menutupi umur backup.
    try { fs.unlinkSync(tarPath); } catch (_) {}
    try {
      for (const f of fs.readdirSync(backupDir)) {
        if (f.startsWith(tarName + '.part-')) { try { fs.unlinkSync(path.join(backupDir, f)); } catch (_) {} }
      }
    } catch (_) {}
  }
}

function scheduleAutoBackup(options = {}) {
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
  backupDatabase,
  backupSettings,
  backupAll,
  restoreDatabase,
  restoreSettings,
  restoreUploadsFromTar,
  listBackups,
  classifyBackupFile,
  cleanupOldBackups,
  checkBackupCapacity,
  scheduleAutoBackup,
  runScheduledBackupOnce,
  getAutoBackupStatus,
  autoBackupEnabledValue,
  parseBooleanSetting,
  isValidCronSchedule,
  describeCronSchedule,
  nextCronRun,
  telegramBackupState,
  latestLocalBackupAge,
  backupHealthStatus,
  DEFAULT_AUTO_BACKUP_SCHEDULE
};
