'use strict';
/**
 * Update GobesNet satu tombol.
 *
 * Alur: cek manifest di GitHub Imam -> backup file kode yang berubah ->
 * download ke staging -> verifikasi sha256 + node --check -> pasang atomik ->
 * helper terpisah restart PM2 -> health check -> rollback otomatis bila gagal.
 *
 * Yang TIDAK pernah disentuh: settings.json, .env, database/, data/,
 * sesi WhatsApp (auth_info_baileys), public/uploads, backups lama.
 * Manifest boleh menyebut file permanen di bawah ATAU file kode baru di
 * folder kode yang aman. Ini penting: versi lama yang hanya mengenal
 * daftar file saat itu menolak manifest berisi file baru (cek update gagal
 * "file tidak diizinkan") padahal file itu sah. Path data/rahasia tetap
 * ditolak mutlak, jadi manifest rusak tidak bisa menimpa data.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main';
const MANIFEST_NAME = 'gobesnet-update.json';
const MAX_FILE_BYTES = 8 * 1024 * 1024;

// File kode permanen GobesNet. Tambah file baru di sini + manifest bila perlu.
const PERMANENT_FILES = [
  'app-customer.js',
  'routes/adminPortal.js',
  'routes/customerAPI.js',
  'routes/customerPortal.js',
  'config/database.js',
  'services/gobesnetUpdateService.js',
  'services/gobesnetUpdateHelper.js',
  'services/techMonitoringService.js',
  'services/adminNotifyService.js',
  'services/techWaNotifyService.js',
  'services/backupService.js',
  'services/cronService.js',
  'services/morningBriefingService.js',
  'services/oltService.js',
  'services/telegramAiService.js',
  'services/telegramBot.js',
  'services/customerService.js',
  'services/whatsappBot.mjs',
  'views/admin/update.ejs',
  'views/admin/customers.ejs',
  'views/admin/voice_assistant.ejs',
  'views/dashboard.ejs',
  'views/register.ejs',
  'views/login.ejs',
  'views/login_otp.ejs',
  'views/privacy.ejs',
  'views/contact.ejs',
  'views/public_check_billing.ejs',
  'views/public_voucher.ejs',
  'gobesnet-branding.sh',
  'update.sh',
  'services/sidebarMenuService.js',
  'locales/id.json',
  'locales/en.json',
  'public/css/admin.css',
  'public/js/gobes-ui.js',
  'views/admin/partials/sidebar.ejs',
  'views/admin/dashboard.ejs',
  'views/admin/billing.ejs',
  'services/billingService.js',
  'public/manifest.webmanifest',
  'public/app-version.json',
  'middleware/errorHandler.js',
  'views/admin/olts.ejs',
  'views/admin/map.ejs',
  'public/sw.js',
  MANIFEST_NAME
];
const ALLOWLIST = new Set(PERMANENT_FILES);

// Folder kode yang boleh menerima file baru dari manifest masa depan.
const SAFE_CODE_DIRS = [
  'routes/', 'services/', 'views/', 'config/', 'middleware/', 'utils/',
  'locales/', 'scripts/', 'docs/', 'public/css/', 'public/js/', 'public/img/'
];
const SAFE_CODE_EXT = /\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|png|jpe?g|webp|ico)$/i;
// Tidak pernah boleh ditimpa update, apa pun isi manifest.
const DENIED_PATHS = [
  'settings.json', 'package.json', 'package-lock.json',
  'database/', 'data/', 'auth_info_baileys/', 'backups/',
  'public/uploads/', 'node_modules/', '.git/'
];

function isSafeManifestPath(rel) {
  const p = String(rel || '');
  if (!p || p.length > 240 || p.startsWith('/') || p.includes('\\') ||
      /[\u0000-\u001f]/.test(p)) return false;
  const parts = p.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (p === '.env' || p.startsWith('.env.') || p.endsWith('/.env')) return false;
  if (DENIED_PATHS.some((d) => p === d || p.startsWith(d))) return false;
  if (ALLOWLIST.has(p)) return true;
  if (!SAFE_CODE_EXT.test(p)) return false;
  if (SAFE_CODE_DIRS.some((d) => p.startsWith(d))) return true;
  // File kode di root (mis. app-customer.js, gobesnet-branding.sh).
  return parts.length === 1;
}

let running = false;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// GitHub (upload web dari Windows / git autocrlf) bisa menyimpan file teks
// dengan CRLF sedangkan manifest dihitung dari file LF, atau sebaliknya.
// Isinya sama, tetapi ukuran + sha256 beda -> update gagal "ukuran tidak
// cocok" (terbukti views/dashboard.ejs). Untuk file teks, perbedaan akhir
// baris saja diterima dan yang dipasang selalu versi LF.
const TEXT_EXT = /\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|html?)$/i;
function isTextPath(rel) { return TEXT_EXT.test(String(rel || '')); }
function normalizeLineEndings(buf) {
  return Buffer.from(buf.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8');
}
function expandLineEndings(buf) {
  return Buffer.from(normalizeLineEndings(buf).toString('utf8').replace(/\n/g, '\r\n'), 'utf8');
}
// Kembalikan buffer yang akan dipasang, atau lempar error rinci.
function verifyDownloaded(entry, buf) {
  const size = Number(entry.size);
  if (buf.length === size && sha256(buf) === entry.sha256) return { buf, normalized: false };
  if (isTextPath(entry.path)) {
    const lf = normalizeLineEndings(buf);
    if (lf.length === size && sha256(lf) === entry.sha256) return { buf: lf, normalized: true };
    // Manifest terhitung dari file CRLF, GitHub menyajikan LF: isi sama,
    // pasang versi LF yang bersih.
    const crlf = expandLineEndings(buf);
    if (crlf.length === size && sha256(crlf) === entry.sha256) return { buf: lf, normalized: true };
  }
  throw new Error('Ukuran/hash tidak cocok: ' + entry.path +
    ' (GitHub ' + buf.length + ' byte sha256 ' + sha256(buf).slice(0, 12) +
    '…, manifest ' + size + ' byte sha256 ' + String(entry.sha256).slice(0, 12) +
    '…). File di GitHub belum sama dengan manifest: upload ulang file ini, manifest paling akhir.');
}
function localMatchesManifest(root, entry) {
  let buf;
  try { buf = fs.readFileSync(safeJoin(root, entry.path)); } catch (_) { return false; }
  if (sha256(buf) === entry.sha256) return true;
  if (!isTextPath(entry.path)) return false;
  return sha256(normalizeLineEndings(buf)) === entry.sha256 ||
    sha256(expandLineEndings(buf)) === entry.sha256;
}

function safeJoin(root, rel) {
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('Path tidak aman: ' + rel);
  }
  return target;
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Manifest update tidak valid');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Manifest update kosong');
  }
  const seen = new Set();
  for (const entry of manifest.files) {
    const rel = String(entry && entry.path || '');
    if (!isSafeManifestPath(rel)) throw new Error('File di manifest tidak diizinkan (path data/rahasia/tidak aman): ' + rel);
    if (seen.has(rel)) throw new Error('File dobel di manifest: ' + rel);
    seen.add(rel);
    if (rel !== MANIFEST_NAME) {
      if (!/^[a-f0-9]{64}$/.test(String(entry.sha256 || ''))) {
        throw new Error('sha256 tidak valid untuk ' + rel);
      }
      const size = Number(entry.size);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_FILE_BYTES) {
        throw new Error('Ukuran tidak valid untuk ' + rel);
      }
    }
  }
  return {
    version: String(manifest.version || '-'),
    notes: String(manifest.notes || ''),
    files: manifest.files
  };
}

async function fetchBuffer(url, fetchImpl, timeoutMs) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch tidak tersedia di Node ini');
  // Cache-bust: raw GitHub/CDN bisa menyajikan manifest lama beberapa menit
  // sesudah upload, hash-nya lalu tidak cocok dengan file baru.
  const bustUrl = url + (url.includes('?') ? '&' : '?') + 'gobesnet=' + Date.now();
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
    try {
      const res = await doFetch(bustUrl, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'GobesNet-Billing-Updater', 'Cache-Control': 'no-cache' }
      });
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status + ' saat mengambil ' + url);
        err.status = res.status;
        throw err;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('File kosong dari GitHub: ' + url);
      if (buf.length > MAX_FILE_BYTES) throw new Error('File terlalu besar: ' + url);
      return buf;
    } catch (e) {
      lastError = e;
      const status = Number(e && e.status || 0);
      // 404/403 tidak akan berubah dengan retry; jaringan/5xx/429 dicoba lagi.
      if (status && status !== 429 && status < 500) break;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 700));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('Gagal mengambil ' + url);
}

function readLocalManifest(root) {
  try {
    return validateManifest(JSON.parse(fs.readFileSync(path.join(root, MANIFEST_NAME), 'utf8')));
  } catch (_) {
    return null;
  }
}

const FALLBACK_RAW_BASES = [
  DEFAULT_RAW_BASE,
  'https://github.com/cyber0404/billing-seller-tekhisi-pelanggan/raw/main',
  'https://cdn.jsdelivr.net/gh/cyber0404/billing-seller-tekhisi-pelanggan@main'
];

async function checkForUpdate(opts = {}) {
  const root = path.resolve(opts.rootDir || path.join(__dirname, '..'));
  const customBase = opts.rawBase || process.env.GOBESNET_GITHUB_RAW_BASE;
  const bases = (opts.rawBases || (customBase ? [customBase] : FALLBACK_RAW_BASES))
    .map((b) => String(b).replace(/\/+$/, ''));
  let remote = null;
  let manifestBuf = null;
  let rawBase = bases[0];
  let lastError = null;
  for (const base of bases) {
    try {
      manifestBuf = await fetchBuffer(base + '/' + MANIFEST_NAME, opts.fetchImpl, opts.timeoutMs);
      let parsed;
      try {
        parsed = JSON.parse(manifestBuf.toString('utf8'));
      } catch (_) {
        throw new Error('Manifest GitHub bukan JSON valid dari ' + base);
      }
      remote = validateManifest(parsed);
      rawBase = base;
      break;
    } catch (e) {
      lastError = e;
      // Manifest tidak aman/kosong tidak akan sembuh di mirror lain.
      if (/tidak diizinkan|Manifest update|sha256 tidak valid|Ukuran tidak valid|File dobel/.test(String(e && e.message || ''))) throw e;
    }
  }
  if (!remote) {
    throw new Error('Tidak bisa mengambil manifest dari GitHub (' +
      bases.length + ' sumber dicoba): ' + String(lastError && lastError.message || lastError || 'tidak diketahui'));
  }
  const local = readLocalManifest(root);
  const changed = [];
  for (const entry of remote.files) {
    if (entry.path === MANIFEST_NAME) continue;
    if (!localMatchesManifest(root, entry)) changed.push(entry.path);
  }
  return {
    ok: true,
    localVersion: local ? local.version : '-',
    remoteVersion: remote.version,
    notes: remote.notes,
    needsUpdate: changed.length > 0,
    changedFiles: changed,
    totalFiles: remote.files.length,
    rawBase,
    manifest: remote,
    manifestBuffer: manifestBuf
  };
}

function syntaxCheck(filePath) {
  if (/\.(js|mjs|cjs)$/.test(filePath)) {
    const r = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) {
      throw new Error('node --check gagal untuk ' + path.basename(filePath) + ': ' +
        String(r.stderr || r.stdout || '').trim().slice(0, 500));
    }
  } else if (filePath.endsWith('.sh')) {
    const r = spawnSync('bash', ['-n', filePath], { encoding: 'utf8', timeout: 30000 });
    if (r.error && r.error.code !== 'ENOENT') throw r.error;
    if (!r.error && r.status !== 0) {
      throw new Error('bash -n gagal untuk ' + path.basename(filePath) + ': ' +
        String(r.stderr || r.stdout || '').trim().slice(0, 500));
    }
  } else if (filePath.endsWith('.json') || filePath.endsWith('.webmanifest')) {
    JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } else if (filePath.endsWith('.ejs')) {
    try {
      const ejs = require('ejs');
      ejs.compile(fs.readFileSync(filePath, 'utf8'), { filename: filePath });
    } catch (e) {
      if (e && e.code !== 'MODULE_NOT_FOUND') throw new Error('Template EJS rusak ' + path.basename(filePath) + ': ' + e.message);
    }
  }
}

function writeResult(root, result) {
  try {
    const dir = path.join(root, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'gobesnet-update-last.json'), JSON.stringify(result, null, 2));
    const lines = ['[' + (result.at || new Date().toISOString()) + '] ' + result.status +
      ' versi ' + (result.version || '-') + (result.error ? ' — ' + result.error : '')]
      .concat((result.log || []).map((l) => '  ' + l));
    fs.appendFileSync(path.join(dir, 'gobesnet-update.log'), lines.join('\n') + '\n');
  } catch (_) {}
}

function getLastResult(rootDir) {
  const root = path.resolve(rootDir || path.join(__dirname, '..'));
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'backups', 'gobesnet-update-last.json'), 'utf8'));
  } catch (_) {
    return null;
  }
}

function restoreFromBackup(root, backupDir, installed) {
  for (const item of installed) {
    const target = safeJoin(root, item.path);
    const backup = safeJoin(backupDir, item.path);
    if (item.existed && fs.existsSync(backup)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(backup, target);
    } else if (!item.existed) {
      try { fs.unlinkSync(target); } catch (_) {}
    }
  }
}

async function runUpdate(opts = {}) {
  if (running) throw new Error('Update GobesNet sedang berjalan, tunggu sebentar');
  const root = path.resolve(opts.rootDir || path.join(__dirname, '..'));
  // Anti klik dobel lintas restart: helper masih restart/health-check.
  const last = getLastResult(root);
  if (last && last.status === 'restarting' && last.at &&
      Date.now() - Date.parse(last.at) < 3 * 60 * 1000) {
    throw new Error('Update GobesNet sedang restart, tunggu hasil health check');
  }
  running = true;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(root, 'backups', 'gobesnet-update-' + stamp);
  const stagingDir = path.join(backupDir, '.staging');
  const installed = [];
  const log = [];
  try {
    const check = await checkForUpdate(opts);
    log.push('Versi server ' + check.localVersion + ' -> GitHub ' + check.remoteVersion);
    if (!check.needsUpdate) {
      const result = { ok: true, status: 'latest', version: check.remoteVersion, changedFiles: [], at: new Date().toISOString(), log };
      writeResult(root, result);
      return result;
    }

    fs.mkdirSync(stagingDir, { recursive: true });
    const toInstall = check.manifest.files.filter((e) => check.changedFiles.includes(e.path));
    // Manifest dipasang paling akhir.
    toInstall.push({ path: MANIFEST_NAME });

    // 1) Backup file lama yang akan berubah (hanya file kode di allowlist).
    for (const entry of toInstall) {
      const target = safeJoin(root, entry.path);
      const existed = fs.existsSync(target);
      if (existed) {
        const backup = safeJoin(backupDir, entry.path);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(target, backup);
      }
      installed.push({ path: entry.path, existed });
    }
    log.push('Backup kode lama: backups/gobesnet-update-' + stamp);

    // 2) Download ke staging + verifikasi hash, ukuran, dan syntax.
    for (const entry of toInstall) {
      const buf = entry.path === MANIFEST_NAME
        ? check.manifestBuffer
        : await fetchBuffer(check.rawBase + '/' + entry.path, opts.fetchImpl, opts.timeoutMs);
      let installBuf = buf;
      if (entry.path !== MANIFEST_NAME) {
        const verified = verifyDownloaded(entry, buf);
        installBuf = verified.buf;
        if (verified.normalized) log.push('Akhir baris dinormalkan ke LF: ' + entry.path);
      }
      const staged = safeJoin(stagingDir, entry.path);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.writeFileSync(staged, installBuf);
      syntaxCheck(staged);
      log.push('Terunduh + lolos cek: ' + entry.path);
    }

    // 3) Pasang atomik per file (rename dalam filesystem yang sama).
    for (const entry of toInstall) {
      const staged = safeJoin(stagingDir, entry.path);
      const target = safeJoin(root, entry.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = target + '.gobesnet-tmp';
      fs.copyFileSync(staged, tmp);
      fs.renameSync(tmp, target);
    }
    log.push('Terpasang: ' + check.changedFiles.length + ' file');

    // 4) Restart + health check + rollback oleh helper terpisah,
    //    karena restart PM2 akan mematikan proses ini juga.
    const isPm2 = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
    const restartMode = opts.restartMode || (isPm2 ? 'pm2' : 'none');
    const port = Number(opts.port || process.env.PORT || 3001);
    const helperConfig = {
      rootDir: root,
      backupDir,
      installed,
      restartMode,
      restartCommand: opts.restartCommand || null,
      pm2AppName: opts.pm2AppName || process.env.PM2_APP_NAME || 'billing-rtrw',
      healthUrl: opts.healthUrl || ('http://127.0.0.1:' + port + '/admin/login'),
      healthTimeoutMs: opts.healthTimeoutMs || 45000,
      version: check.remoteVersion,
      changedFiles: check.changedFiles,
      log
    };
    const configPath = path.join(backupDir, 'helper-config.json');
    fs.writeFileSync(configPath, JSON.stringify(helperConfig, null, 2));

    const pending = {
      ok: true, status: restartMode === 'none' ? 'installed-needs-restart' : 'restarting',
      version: check.remoteVersion, changedFiles: check.changedFiles,
      backupDir: 'backups/gobesnet-update-' + stamp, at: new Date().toISOString(), log
    };
    writeResult(root, pending);

    if (opts.spawnHelper !== false) {
      const helperPath = path.join(__dirname, 'gobesnetUpdateHelper.js');
      const child = spawn(process.execPath, [helperPath, configPath], {
        detached: true, stdio: 'ignore', cwd: root
      });
      child.unref();
      log.push(restartMode === 'none'
        ? 'Tidak berjalan di PM2: restart aplikasi manual agar versi baru aktif'
        : 'Restart PM2 + health check berjalan, hasil tampil di halaman ini');
    }
    return pending;
  } catch (e) {
    // Gagal sebelum/saat pasang: kembalikan file lama, server lama tetap jalan.
    if (installed.length) {
      try { restoreFromBackup(root, backupDir, installed); } catch (_) {}
    }
    const result = {
      ok: false, status: 'failed', error: String(e && e.message || e),
      backupDir: 'backups/gobesnet-update-' + stamp, at: new Date().toISOString(), log
    };
    writeResult(root, result);
    throw Object.assign(new Error(result.error), { result });
  } finally {
    running = false;
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = {
  PERMANENT_FILES,
  MANIFEST_NAME,
  DEFAULT_RAW_BASE,
  validateManifest,
  isSafeManifestPath,
  checkForUpdate,
  runUpdate,
  getLastResult,
  restoreFromBackup,
  sha256,
  isTextPath,
  normalizeLineEndings,
  verifyDownloaded,
  localMatchesManifest
};
