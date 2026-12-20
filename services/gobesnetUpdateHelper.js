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
const KEEP_BACKUPS = 5;

function writeResult(root, result) {
  try {
    fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
    const tmp = path.join(root, 'backups', '.gobesnet-update-last.' + process.pid + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2));
    fs.renameSync(tmp, path.join(root, 'backups', 'gobesnet-update-last.json'));
    const lines = ['[' + (result.at || new Date().toISOString()) + '] ' + result.status +
      ' versi ' + (result.version || '-') + (result.error ? ' — ' + result.error : '')]
      .concat((result.log || []).map((l) => '  ' + l));
    fs.appendFileSync(path.join(root, 'backups', 'gobesnet-update.log'), lines.join('\n') + '\n');
  } catch (_) {}
}

function releaseLock(cfg) {
  const dir = cfg.lockDir || path.join(cfg.rootDir, 'backups', '.gobesnet-update.lockdir');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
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
    const keep = new Set(entries.slice(0, KEEP_BACKUPS).map((e) => e.abs));
    if (cfg.backupDir) keep.add(path.resolve(cfg.backupDir));
    for (const entry of entries) {
      if (!keep.has(entry.abs)) fs.rmSync(entry.abs, { recursive: true, force: true });
    }
  } catch (_) {}
}

function restart(cfg, log) {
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
  try {
    // Beri waktu response HTTP tombol update terkirim sebelum restart.
    await sleep(1500);

    if (cfg.restartMode === 'none') {
      writeResult(cfg.rootDir, {
        ok: true, status: 'installed-needs-restart', version: cfg.version,
        changedFiles: cfg.changedFiles, at: new Date().toISOString(), log
      });
      pruneBackups(cfg);
      return;
    }

    const restarted = restart(cfg, log);
    const healthy = restarted && await healthCheck(cfg, log, cfg.expectedAppVersion || null);
    if (healthy) {
      writeResult(cfg.rootDir, {
        ok: true, status: 'success', version: cfg.version,
        changedFiles: cfg.changedFiles, at: new Date().toISOString(), log
      });
      pruneBackups(cfg);
      return;
    }

    log.push('Versi baru tidak sehat, rollback otomatis...');
    rollback(cfg, log);
    const restartedBack = restart(cfg, log);
    const healthyBack = restartedBack &&
      await healthCheck(cfg, log, cfg.previousAppVersion || null);
    writeResult(cfg.rootDir, {
      ok: false, status: healthyBack ? 'rolled-back' : 'rollback-unhealthy',
      version: cfg.version, changedFiles: cfg.changedFiles,
      error: healthyBack
        ? 'Update gagal health check, sudah dikembalikan ke versi lama dan server sehat lagi'
        : 'Update gagal dan rollback belum sehat, periksa log PM2',
      at: new Date().toISOString(), log
    });
    pruneBackups(cfg);
  } finally {
    releaseLock(cfg);
  }
}

if (require.main === module) {
  main().catch((e) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
      writeResult(cfg.rootDir, {
        ok: false, status: 'helper-error', error: String(e && e.message || e),
        at: new Date().toISOString(), log: cfg.log || []
      });
      releaseLock(cfg);
    } catch (_) {}
    process.exit(1);
  });
}

module.exports = { healthCheck, rollback, restart, releaseLock, pruneBackups };
