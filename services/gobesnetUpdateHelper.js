'use strict';
/**
 * Helper Update GobesNet: jalan sebagai proses terpisah sesudah file terpasang.
 * Restart PM2 -> health check (status + versi aplikasi) -> bila gagal,
 * rollback file lama + restart lagi + health check versi lama.
 * Kunci anti-dobel dipegang helper sampai selesai, lalu dilepas.
 * Hasil ditulis ke backups/gobesnet-update-last.json untuk ditampilkan di UI.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEEP_BACKUPS = 2; // disk STB kecil: rollback cukup 2 terbaru

function writeResult(root, result) {
  try {
    fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
    // Sama seperti service: JSON valid berstatus+bertanggal, tmp unik,
    // fsync, rename atomik — tidak ada file kosong/separuh tertulis.
    const safe = (result && typeof result === 'object')
      ? { status: 'unknown', at: new Date().toISOString(), ...result }
      : { ok: false, status: 'unknown', at: new Date().toISOString() };
    const body = JSON.stringify(safe, null, 2) + '\n';
    const tmp = path.join(root, 'backups', '.gobesnet-update-last.' + process.pid + '.' +
      crypto.randomBytes(4).toString('hex') + '.tmp');
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path.join(root, 'backups', 'gobesnet-update-last.json'));
    result = safe;
    const lines = ['[' + (result.at || new Date().toISOString()) + '] ' + result.status +
      ' versi ' + (result.version || '-') + (result.error ? ' — ' + result.error : '')]
      .concat((result.log || []).map((l) => '  ' + l));
    const logPath = path.join(root, 'backups', 'gobesnet-update.log');
    try { if (fs.statSync(logPath).size > 1024 * 1024) fs.writeFileSync(logPath, fs.readFileSync(logPath, 'utf8').slice(-256 * 1024)); } catch (_) {}
    fs.appendFileSync(logPath, lines.join('\n') + '\n');
  } catch (_) {}
}

function lockDirOf(cfg) {
  return cfg.lockDir || path.join(cfg.rootDir, 'backups', '.gobesnet-update.lockdir');
}
function readLockInfo(cfg) {
  try { return JSON.parse(fs.readFileSync(path.join(lockDirOf(cfg), 'info.json'), 'utf8')); }
  catch (_) { return null; }
}
function writeLockInfo(cfg, info) {
  const dir = lockDirOf(cfg);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.info.' + process.pid + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2));
  fs.renameSync(tmp, path.join(dir, 'info.json'));
  // Sentuh mtime folder kunci agar pemeriksa kunci basi berbasis mtime
  // (gobesnet-branding.sh) melihat heartbeat ini juga.
  const now = new Date();
  try { fs.utimesSync(dir, now, now); } catch (_) {}
}
/**
 * Ambil alih kunci dari updater: catat pid helper + heartbeat, supaya
 * server hasil restart tahu helper masih hidup (pid hidup + heartbeat
 * segar) atau sudah mati (pid mati = status restarting boleh
 * direkonsiliasi). `at` awal kunci dipertahankan.
 */
function claimLock(cfg) {
  const existing = readLockInfo(cfg) || {};
  const nowIso = new Date().toISOString();
  writeLockInfo(cfg, {
    ...existing,
    pid: process.pid,
    owner: 'helper',
    version: cfg.version || existing.version || null,
    at: existing.at || nowIso,
    claimedAt: nowIso,
    heartbeatAt: nowIso
  });
}
function heartbeatLock(cfg) {
  try {
    const info = readLockInfo(cfg);
    // Hanya perbarui kunci milik sendiri; kunci proses lain jangan disentuh.
    if (!info || Number(info.pid) !== process.pid) return;
    info.heartbeatAt = new Date().toISOString();
    writeLockInfo(cfg, info);
  } catch (_) {}
}
function releaseLock(cfg) {
  const dir = lockDirOf(cfg);
  try {
    const info = readLockInfo(cfg);
    // Kunci sudah diambil alih update lain (kunci kita dianggap basi):
    // jangan hapus kunci mereka.
    if (info && Number(info.pid) > 0 && Number(info.pid) !== process.pid) return;
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function pruneBackups(cfg) {
  try {
    const dir = path.join(cfg.rootDir, 'backups');
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('gobesnet-update-'))
      .map((e) => {
        const abs = path.join(dir, e.name);
        let mtime = 0;
        try { mtime = fs.statSync(abs).mtimeMs; } catch (_) {}
        return { abs, mtime, name: e.name };
      })
      .sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
    // Folder yang sedang dipakai dihitung di dalam kuota 2, bukan
    // tambahan, agar total folder rollback tidak pernah lebih dari 2.
    const keep = new Set();
    if (cfg.backupDir &&
        entries.some((e) => e.abs === path.resolve(cfg.backupDir))) {
      keep.add(path.resolve(cfg.backupDir));
    }
    for (const entry of entries) {
      if (keep.size >= KEEP_BACKUPS) break;
      keep.add(entry.abs);
    }
    for (const entry of entries) {
      if (!keep.has(entry.abs)) fs.rmSync(entry.abs, { recursive: true, force: true });
    }
  } catch (_) {}
}

/**
 * Sapuan sampah instalasi (diskCleanupService) sesudah hasil update
 * jelas. Chunk/APK lama hanya dipangkas bila update terbukti sehat;
 * jalur rollback/gagal hanya memangkas folder rollback/branding,
 * backup pre-upgrade, dan cap log. Modul dimuat try/catch agar helper
 * tetap jalan walau file cleanup belum terpasang (instalasi parsial).
 * Tmp yatim disapu terpisah sesudah kunci dilepas.
 */
function sweepDiskSafe(cfg, pruneApkArtifacts, log) {
  try {
    const cleanup = require('./diskCleanupService');
    let manifestPaths = null;
    try {
      const manifest = JSON.parse(fs.readFileSync(
        path.join(cfg.rootDir, 'gobesnet-update.json'), 'utf8'));
      if (Array.isArray(manifest.files)) {
        manifestPaths = manifest.files.map((f) => f && f.path).filter(Boolean);
      }
    } catch (_) {}
    const swept = cleanup.sweepDisk(cfg.rootDir, {
      manifestPaths,
      keepRollbackDir: cfg.backupDir || null,
      pruneApkArtifacts,
      updateLockRunning: true
    });
    if (log && swept.deleted.length) {
      log.push('Sampah instalasi lama dipangkas: ' +
        swept.deleted.length + ' entri');
    }
    return swept;
  } catch (_) {
    pruneBackups(cfg);
    return null;
  }
}

function sweepOrphanTmpSafe(cfg) {
  try {
    require('./diskCleanupService').sweepOrphanTmp(cfg.rootDir);
  } catch (_) {}
}

function restart(cfg, log) {
  heartbeatLock(cfg);
  if (cfg.restartMode === 'none') { log.push('Restart dilewati (bukan PM2)'); return true; }
  let cmd;
  if (cfg.restartMode === 'command' && Array.isArray(cfg.restartCommand) && cfg.restartCommand.length) {
    cmd = cfg.restartCommand.map(String);
  } else {
    cmd = ['pm2', 'restart', String(cfg.pm2AppName || 'billing-rtrw')];
  }
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: cfg.rootDir, encoding: 'utf8', timeout: 60000 });
  log.push('$ ' + cmd.join(' ') + ' -> exit ' + r.status);
  if (r.stdout) log.push(String(r.stdout).trim().slice(0, 1000));
  if (r.stderr) log.push(String(r.stderr).trim().slice(0, 1000));
  if (r.error) log.push('Restart error: ' + r.error.message);
  heartbeatLock(cfg);
  return r.status === 0;
}

/**
 * Sehat = HTTP 2xx/3xx DAN (bila versi diharapkan diketahui) body JSON
 * /health menyebut versi aplikasi yang diharapkan. Ini menangkap kasus
 * restart gagal tetapi proses lama masih menjawab 200.
 */
async function healthCheck(cfg, log, expectedAppVersion) {
  const expected = expectedAppVersion === undefined
    ? (cfg.expectedAppVersion || null)
    : expectedAppVersion;
  const deadline = Date.now() + (cfg.healthTimeoutMs || 45000);
  let last = '';
  while (Date.now() < deadline) {
    heartbeatLock(cfg);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(cfg.healthUrl, { signal: ctrl.signal, redirect: 'manual' });
      const body = await res.text();
      last = 'HTTP ' + res.status;
      if (res.status >= 200 && res.status < 400) {
        if (!expected) {
          log.push('Health check OK: ' + cfg.healthUrl + ' ' + last);
          return true;
        }
        let version = null;
        try { version = JSON.parse(body).version; } catch (_) {}
        if (String(version || '') === String(expected)) {
          log.push('Health check OK: ' + cfg.healthUrl + ' ' + last +
            ' versi aplikasi ' + version);
          return true;
        }
        last += ' versi aplikasi ' + (version || '(tidak terbaca)') +
          ', diharapkan ' + expected;
      }
    } catch (e) {
      last = String(e && e.message || e);
    } finally {
      clearTimeout(timer);
    }
    await sleep(1500);
  }
  log.push('Health check GAGAL: ' + cfg.healthUrl + ' (' + last + ')');
  return false;
}

const DENIED_PREFIXES = [
  'settings.json', 'package.json', 'package-lock.json', 'database/', 'data/',
  'auth_info_baileys/', 'backups/', 'public/uploads/', 'public/downloads/',
  'node_modules/', '.git/', 'android-app/', 'android-tv-noc/'
];
function assertSafeInstalledPath(rel) {
  const p = String(rel || '');
  if (!p || p.startsWith('/') || p.includes('\\') ||
      p.split('/').some((part) => !part || part === '.' || part === '..') ||
      p === '.env' || (p.startsWith('.env.') && p !== '.env.example') ||
      DENIED_PREFIXES.some((d) => p === d || p.startsWith(d))) {
    throw new Error('Path rollback tidak aman: ' + p);
  }
}
function assertNoSymlink(root, rel) {
  let cur = root;
  for (const part of String(rel).split('/')) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return; }
    if (st.isSymbolicLink()) throw new Error('Path rollback berupa symlink: ' + rel);
  }
}

function rollback(cfg, log) {
  for (const item of cfg.installed || []) {
    assertSafeInstalledPath(item.path);
    assertNoSymlink(cfg.rootDir, item.path);
    const target = path.resolve(cfg.rootDir, item.path);
    const backup = path.resolve(cfg.backupDir, item.path);
    if (!target.startsWith(path.resolve(cfg.rootDir) + path.sep) ||
        !backup.startsWith(path.resolve(cfg.backupDir) + path.sep)) {
      throw new Error('Path rollback keluar folder: ' + item.path);
    }
    if (item.existed && fs.existsSync(backup)) {
      assertNoSymlink(cfg.backupDir, item.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      assertNoSymlink(cfg.rootDir, item.path);
      const tmp = target + '.gobesnet-tmp-' + process.pid + '-' +
        crypto.randomBytes(4).toString('hex');
      fs.copyFileSync(backup, tmp);
      fs.chmodSync(tmp, String(item.path).endsWith('.sh') ? 0o755 : 0o644);
      fs.renameSync(tmp, target);
    } else if (!item.existed) {
      try { fs.unlinkSync(target); } catch (_) {}
    }
  }
  log.push('Rollback selesai: file lama dikembalikan');
}

async function main() {
  const configPath = process.argv[2];
  if (!configPath) throw new Error('helper-config.json tidak diberikan');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const log = Array.isArray(cfg.log) ? cfg.log.slice() : [];
  // Hitungan file dari service diteruskan apa adanya agar status akhir
  // sama dengan dialog/log pasang (file kode berubah + manifest).
  const counts = {};
  for (const k of ['totalFiles', 'codeFiles', 'changedCount', 'installCount']) {
    if (cfg[k] !== undefined && cfg[k] !== null && Number.isFinite(Number(cfg[k]))) counts[k] = Number(cfg[k]);
  }
  try { claimLock(cfg); } catch (e) { log.push('Catat pid/heartbeat helper di kunci gagal: ' + e.message); }
  const heartbeatTimer = setInterval(() => heartbeatLock(cfg), 5000);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  let finished = false;
  try {
    // Beri waktu response HTTP tombol update terkirim sebelum restart.
    await sleep(1500);

    if (cfg.restartMode === 'none') {
      // Belum terbukti sehat (restart manual menyusul): chunk/APK lama
      // dipangkas sapuan startup sesudah restart, bukan di sini.
      sweepDiskSafe(cfg, false, log);
      writeResult(cfg.rootDir, {
        ok: true, status: 'installed-needs-restart', version: cfg.version,
        changedFiles: cfg.changedFiles, ...counts, at: new Date().toISOString(), log
      });
      pruneBackups(cfg);
      finished = true;
    } else {
      const restarted = restart(cfg, log);
      const healthy = restarted && await healthCheck(cfg, log, cfg.expectedAppVersion || null);
      if (healthy) {
        // Terbukti sehat: chunk APK lama yang tidak ada di manifest
        // dan APK rakitan lama aman dipangkas sekarang.
        sweepDiskSafe(cfg, true, log);
        writeResult(cfg.rootDir, {
          ok: true, status: 'success', version: cfg.version,
          changedFiles: cfg.changedFiles, ...counts, at: new Date().toISOString(), log
        });
        pruneBackups(cfg);
        finished = true;
      } else {
        log.push('Versi baru tidak sehat, rollback otomatis...');
        rollback(cfg, log);
        const restartedBack = restart(cfg, log);
        const healthyBack = restartedBack &&
          await healthCheck(cfg, log, cfg.previousAppVersion || null);
        // Jalur gagal/rollback: folder rollback tetap dipangkas simpan
        // 2, tetapi chunk/APK versi lama tidak disentuh.
        sweepDiskSafe(cfg, false, log);
        writeResult(cfg.rootDir, {
          ok: false, status: healthyBack ? 'rolled-back' : 'rollback-unhealthy',
          version: cfg.version, changedFiles: cfg.changedFiles, ...counts,
          error: healthyBack
            ? 'Update gagal health check, sudah dikembalikan ke versi lama dan server sehat lagi'
            : 'Update gagal dan rollback belum sehat, periksa log PM2',
          at: new Date().toISOString(), log
        });
        pruneBackups(cfg);
        finished = true;
      }
    }
  } finally {
    clearInterval(heartbeatTimer);
    releaseLock(cfg);
  }
  // Kunci sudah lepas: tmp yatim > 1 jam aman disapu. Bila update baru
  // keburu mengambil kunci, sapuan mendeteksinya segar dan dilewati.
  if (finished) sweepOrphanTmpSafe(cfg);
}

if (require.main === module) {
  main().catch((e) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
      writeResult(cfg.rootDir, {
        ok: false, status: 'helper-error', error: String(e && e.message || e),
        at: new Date().toISOString(), log: cfg.log || []
      });
      // Folder rollback jalur error helper juga tidak boleh menumpuk.
      pruneBackups(cfg);
      releaseLock(cfg);
      sweepOrphanTmpSafe(cfg);
    } catch (_) {}
    process.exit(1);
  });
}

module.exports = { healthCheck, rollback, restart, releaseLock, pruneBackups, claimLock, heartbeatLock, readLockInfo, writeResult, sweepDiskSafe };
