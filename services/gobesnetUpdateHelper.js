'use strict';
/**
 * Helper Update GobesNet: jalan sebagai proses terpisah sesudah file terpasang.
 * Restart PM2 -> health check -> bila gagal, rollback file lama + restart lagi.
 * Hasil ditulis ke backups/gobesnet-update-last.json untuk ditampilkan di UI.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeResult(root, result) {
  try {
    fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(root, 'backups', 'gobesnet-update-last.json'), JSON.stringify(result, null, 2));
    const lines = ['[' + (result.at || new Date().toISOString()) + '] ' + result.status +
      ' versi ' + (result.version || '-') + (result.error ? ' — ' + result.error : '')]
      .concat((result.log || []).map((l) => '  ' + l));
    fs.appendFileSync(path.join(root, 'backups', 'gobesnet-update.log'), lines.join('\n') + '\n');
  } catch (_) {}
}

function restart(cfg, log) {
  if (cfg.restartMode === 'none') { log.push('Restart dilewati (bukan PM2)'); return true; }
  let cmd;
  if (cfg.restartMode === 'command' && Array.isArray(cfg.restartCommand) && cfg.restartCommand.length) {
    cmd = cfg.restartCommand;
  } else {
    cmd = ['pm2', 'restart', cfg.pm2AppName || 'billing-rtrw'];
  }
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: cfg.rootDir, encoding: 'utf8', timeout: 60000 });
  log.push('$ ' + cmd.join(' ') + ' -> exit ' + r.status);
  if (r.stdout) log.push(String(r.stdout).trim().slice(0, 1000));
  if (r.stderr) log.push(String(r.stderr).trim().slice(0, 1000));
  return r.status === 0;
}

async function healthCheck(cfg, log) {
  const deadline = Date.now() + (cfg.healthTimeoutMs || 45000);
  let last = '';
  while (Date.now() < deadline) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(cfg.healthUrl, { signal: ctrl.signal, redirect: 'manual' });
      clearTimeout(timer);
      last = 'HTTP ' + res.status;
      if (res.status >= 200 && res.status < 400) {
        log.push('Health check OK: ' + cfg.healthUrl + ' ' + last);
        return true;
      }
    } catch (e) {
      last = String(e && e.message || e);
    }
    await sleep(1500);
  }
  log.push('Health check GAGAL: ' + cfg.healthUrl + ' (' + last + ')');
  return false;
}

function rollback(cfg, log) {
  for (const item of cfg.installed || []) {
    const target = path.resolve(cfg.rootDir, item.path);
    const backup = path.resolve(cfg.backupDir, item.path);
    if (item.existed && fs.existsSync(backup)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(backup, target);
    } else if (!item.existed) {
      try { fs.unlinkSync(target); } catch (_) {}
    }
  }
  log.push('Rollback selesai: file lama dikembalikan');
}

async function main() {
  const configPath = process.argv[2];
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const log = Array.isArray(cfg.log) ? cfg.log.slice() : [];
  // Beri waktu response HTTP tombol update terkirim sebelum restart.
  await sleep(1500);

  if (cfg.restartMode === 'none') {
    writeResult(cfg.rootDir, {
      ok: true, status: 'installed-needs-restart', version: cfg.version,
      changedFiles: cfg.changedFiles, at: new Date().toISOString(), log
    });
    return;
  }

  const restarted = restart(cfg, log);
  const healthy = restarted && await healthCheck(cfg, log);
  if (healthy) {
    writeResult(cfg.rootDir, {
      ok: true, status: 'success', version: cfg.version,
      changedFiles: cfg.changedFiles, at: new Date().toISOString(), log
    });
    return;
  }

  log.push('Versi baru tidak sehat, rollback otomatis...');
  rollback(cfg, log);
  const restartedBack = restart(cfg, log);
  const healthyBack = restartedBack && await healthCheck(cfg, log);
  writeResult(cfg.rootDir, {
    ok: false, status: healthyBack ? 'rolled-back' : 'rollback-unhealthy',
    version: cfg.version, changedFiles: cfg.changedFiles,
    error: healthyBack
      ? 'Update gagal health check, sudah dikembalikan ke versi lama dan server sehat lagi'
      : 'Update gagal dan rollback belum sehat, periksa log PM2',
    at: new Date().toISOString(), log
  });
}

if (require.main === module) {
  main().catch((e) => {
    try {
      const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
      writeResult(cfg.rootDir, {
        ok: false, status: 'helper-error', error: String(e && e.message || e),
        at: new Date().toISOString(), log: cfg.log || []
      });
    } catch (_) {}
    process.exit(1);
  });
}

module.exports = { healthCheck, rollback, restart };
