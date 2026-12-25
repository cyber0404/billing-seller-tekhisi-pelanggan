'use strict';
/**
 * Pembersihan sampah backup/instalasi GobesNet Billing (disk STB kecil).
 *
 * Yang dibersihkan HANYA sampah yang dikenal persis polanya:
 * - chunk APK lama di docs/apk/ (manifest hanya memuat chunk terbaru
 *   per prefix Billing + NOC; file chunk yang tidak ada di manifest
 *   dipangkas updater sesudah update terbukti sehat),
 * - APK rakitan lama di public/downloads/ (Billing: hanya yang sha256-nya
 *   cocok public/app-version.json; NOC: 2 terbaru),
 * - backups/billing_pre_upgrade_*.db (simpan 1 terbaru),
 * - folder rollback backups/gobesnet-update-* (simpan 2 terbaru,
 *   termasuk jalur update gagal),
 * - folder branding backups/gobesnet-permanent-* dan
 *   backups/gobesnet-branding-* (simpan 2 per prefix),
 * - file/folder tmp yatim yang dikenal polanya dan berumur > 1 jam
 *   (termasuk .restore-uploads-*), hanya bila tidak ada kunci update
 *   yang sedang berjalan,
 * - log tanpa batas (cap ukuran, simpan ekornya).
 *
 * Yang TIDAK PERNAH disentuh modul ini: database/, data/, sesi WhatsApp
 * (auth_info_baileys), settings.json, .env, public/uploads (isi asli),
 * dan pasangan backup utama database+pengaturan (rotasi 3 pasang
 * diurus backupService.rotateLocalBackups).
 *
 * Semua fungsi aman dipanggil berulang (idempoten), tidak melempar
 * error ke pemanggil sweepDisk, dan mendukung dryRun untuk audit/tes.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEEP_ROLLBACK_DIRS = 2;
const KEEP_BRANDING_DIRS = 2;
const KEEP_PRE_UPGRADE_BACKUPS = 1;
const KEEP_NOC_APKS = 2;
const ORPHAN_TMP_MAX_AGE_MS = 60 * 60 * 1000; // > 1 jam baru yatim
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_KEEP_TAIL_BYTES = 1024 * 1024;
const LOG_ROTATED_KEEP = 4; // base + 4 rotasi = maxFiles 5 winston
const UPDATE_LOCK_DIR = path.join('backups', '.gobesnet-update.lockdir');
const UPDATE_LOCK_FRESH_MS = 15 * 60 * 1000;

// Chunk APK: docs/apk/gobesnet-billing-v168.b64.01.txt + .json,
// docs/apk/gobesnet-noc-tv-v110.b64.01.txt + .json.
const CHUNK_RE = /^docs\/apk\/gobesnet-(billing|noc-tv)-v(\d+)(\.b64\.\d+\.txt|\.json)$/;

function parseApkChunkPath(rel) {
  const m = CHUNK_RE.exec(String(rel || ''));
  if (!m) return null;
  return {
    prefix: m[1] === 'billing' ? 'billing' : 'noc',
    version: parseInt(m[2], 10)
  };
}

/**
 * Saring daftar path: chunk APK hanya versi terbaru per prefix
 * (Billing dan NOC dinilai sendiri-sendiri), path lain utuh.
 * Dipakai discoverPermanentFiles agar manifest + PERMANENT_FILES
 * tidak lagi memuat chunk lama (v153-v167 dsb).
 */
function filterLatestApkChunks(relPaths) {
  const list = Array.isArray(relPaths) ? relPaths : [];
  const latest = {};
  for (const rel of list) {
    const chunk = parseApkChunkPath(rel);
    if (chunk && (latest[chunk.prefix] === undefined ||
        chunk.version > latest[chunk.prefix])) {
      latest[chunk.prefix] = chunk.version;
    }
  }
  return list.filter((rel) => {
    const chunk = parseApkChunkPath(rel);
    return !chunk || chunk.version === latest[chunk.prefix];
  });
}

function relOf(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function assertInsideRoot(root, abs) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(abs);
  if (resolved !== resolvedRoot &&
      !resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Path pembersihan keluar folder aplikasi: ' + abs);
  }
  return resolved;
}

// Hapus satu entri tanpa mengikuti symlink: symlink dihapus tautannya
// saja, target di luar folder tidak pernah disentuh.
function removeEntry(root, abs, opts, deleted) {
  const target = assertInsideRoot(root, abs);
  let st;
  try { st = fs.lstatSync(target); } catch (_) { return false; }
  if (opts && opts.dryRun) {
    deleted.push(relOf(root, target));
    return true;
  }
  try {
    if (st.isDirectory() && !st.isSymbolicLink()) {
      fs.rmSync(target, { recursive: true, force: true });
    } else {
      fs.unlinkSync(target);
    }
  } catch (e) {
    if (e && e.code === 'ENOENT') return false;
    throw e;
  }
  deleted.push(relOf(root, target));
  return true;
}

function readJsonSafe(abs) {
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) { return null; }
}

function sha256File(abs) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch (_) { return null; }
}

// Versi APK yang sedang dirujuk app-version: chunk/APK versi ini tidak
// boleh ikut terhapus walau bukan yang terbaru (mis. sesudah rollback
// app-version kembali ke versi lama).
function referencedApkVersions(root) {
  const refs = { billing: null, noc: null };
  const billing = readJsonSafe(path.join(root, 'public', 'app-version.json'));
  const billingName = billing &&
    String((billing.data && billing.data.apkFileName) || billing.apkFileName || '');
  const bm = /GobesNet-Billing-v(\d+)\.apk/i.exec(billingName || '');
  if (bm) refs.billing = parseInt(bm[1], 10);
  const noc = readJsonSafe(path.join(root, 'public', 'noc-app-version.json'));
  const nocName = noc &&
    String((noc.data && noc.data.apkFileName) || noc.apkFileName || '');
  const nm = /GobesNet-NOC-TV-v(\d+)\.apk/i.exec(nocName || '');
  if (nm) refs.noc = parseInt(nm[1], 10);
  return refs;
}

function listChunkFilesOnDisk(root) {
  const dir = path.join(root, 'docs', 'apk');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  return names
    .map((name) => 'docs/apk/' + name)
    .filter((rel) => parseApkChunkPath(rel));
}

/**
 * Chunk di disk yang boleh dipangkas: yang tidak ada di manifest,
 * kecuali versi terbaru per prefix di disk dan versi yang dirujuk
 * app-version (pengaman rollback). Tanpa manifest (null), hanya
 * versi terbaru + rujukan app-version yang disimpan.
 */
function staleChunkFiles(root, manifestPaths) {
  const onDisk = listChunkFilesOnDisk(root);
  const manifestSet = Array.isArray(manifestPaths)
    ? new Set(manifestPaths) : null;
  const latest = {};
  for (const rel of onDisk) {
    const chunk = parseApkChunkPath(rel);
    if (latest[chunk.prefix] === undefined ||
        chunk.version > latest[chunk.prefix]) {
      latest[chunk.prefix] = chunk.version;
    }
  }
  const refs = referencedApkVersions(root);
  return onDisk.filter((rel) => {
    const chunk = parseApkChunkPath(rel);
    if (chunk.version === latest[chunk.prefix]) return false;
    if (refs[chunk.prefix] === chunk.version) return false;
    if (manifestSet && manifestSet.has(rel)) return false;
    return true;
  }).sort();
}

function pruneStaleApkChunks(root, opts = {}) {
  const deleted = [];
  for (const rel of staleChunkFiles(root, opts.manifestPaths)) {
    removeEntry(root, path.join(root, rel), opts, deleted);
  }
  return deleted;
}

/**
 * APK rakitan di public/downloads:
 * - Billing berversi: simpan yang terbaru yang sha256-nya cocok
 *   public/app-version.json; bila tidak ada yang cocok, simpan yang
 *   terbaru saja (kandidat sesudah app-version diperbaiki).
 * - Alias generik Billing: simpan hanya bila sha cocok, atau bila
 *   tidak ada APK berversi sama sekali.
 * - NOC berversi: simpan 2 terbaru (terbaru + 1 cadangan).
 * - Alias generik NOC: simpan hanya bila sha cocok
 *   noc-app-version.json, atau bila tidak ada NOC berversi.
 * File lain di downloads (logo, panduan, .gitkeep) tidak disentuh.
 */
function pruneAssembledApks(root, opts = {}) {
  const deleted = [];
  const dir = path.join(root, 'public', 'downloads');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return deleted; }
  const isFile = (name) => {
    try { return fs.lstatSync(path.join(dir, name)).isFile(); }
    catch (_) { return false; }
  };
  const versioned = (re) => names
    .filter((name) => re.test(name) && isFile(name))
    .map((name) => ({ name, version: parseInt(re.exec(name)[1], 10) }))
    .sort((a, b) => b.version - a.version || b.name.localeCompare(a.name));

  const appVersion = readJsonSafe(path.join(root, 'public', 'app-version.json'));
  const expectedBillingSha = appVersion
    ? String((appVersion.data && appVersion.data.sha256) ||
        appVersion.sha256 || '').toLowerCase() : '';
  const billing = versioned(/^GobesNet-Billing-v(\d+)\.apk$/i);
  let keepBilling = null;
  if (/^[a-f0-9]{64}$/.test(expectedBillingSha)) {
    for (const item of billing) {
      if (sha256File(path.join(dir, item.name)) === expectedBillingSha) {
        keepBilling = item.name;
        break;
      }
    }
  }
  if (!keepBilling && billing.length) keepBilling = billing[0].name;
  for (const item of billing) {
    if (item.name !== keepBilling) {
      removeEntry(root, path.join(dir, item.name), opts, deleted);
    }
  }
  for (const alias of ['gobesnet-billing.apk', 'GobesNetCustomer.apk']) {
    if (!names.includes(alias) || !isFile(alias)) continue;
    const shaOk = /^[a-f0-9]{64}$/.test(expectedBillingSha) &&
      sha256File(path.join(dir, alias)) === expectedBillingSha;
    if (!shaOk && billing.length) {
      removeEntry(root, path.join(dir, alias), opts, deleted);
    }
  }

  const nocVersion = readJsonSafe(path.join(root, 'public', 'noc-app-version.json'));
  const expectedNocSha = nocVersion
    ? String((nocVersion.data && nocVersion.data.sha256) ||
        nocVersion.sha256 || '').toLowerCase() : '';
  const noc = versioned(/^GobesNet-NOC-TV-v(\d+)\.apk$/i);
  const keepNoc = new Set(noc.slice(0, KEEP_NOC_APKS).map((i) => i.name));
  for (const item of noc) {
    if (!keepNoc.has(item.name)) {
      removeEntry(root, path.join(dir, item.name), opts, deleted);
    }
  }
  const nocAliases = ['gobesnet-noc-tv.apk', 'noc-tv.apk',
    'gobesnet-noc-tv-v1.0.0.apk']
    .filter((alias) => names.includes(alias) && isFile(alias));
  let keptNocAlias = false;
  for (const alias of nocAliases) {
    const shaOk = /^[a-f0-9]{64}$/.test(expectedNocSha) &&
      sha256File(path.join(dir, alias)) === expectedNocSha;
    if (shaOk && !keptNocAlias) { keptNocAlias = true; continue; }
    if (!noc.length && !keptNocAlias) { keptNocAlias = true; continue; }
    removeEntry(root, path.join(dir, alias), opts, deleted);
  }
  return deleted;
}

function sortedEntries(dir, predicate) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (_) { return []; }
  return entries
    .filter(predicate)
    .map((entry) => {
      const abs = path.join(dir, entry.name);
      let mtime = 0;
      try { mtime = fs.lstatSync(abs).mtimeMs; } catch (_) {}
      return { name: entry.name, abs, mtime };
    })
    .sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
}

/**
 * backups/billing_pre_upgrade_*.db: simpan 1 terbaru.
 * opts.protect (nama file yang baru dibuat pemanggil) selalu disimpan;
 * sidecar -wal/-shm mengikuti file induknya.
 */
function prunePreUpgradeBackups(root, opts = {}) {
  const deleted = [];
  const keep = Math.max(1, parseInt(opts.keep, 10) || KEEP_PRE_UPGRADE_BACKUPS);
  const dir = path.join(root, 'backups');
  const items = sortedEntries(dir, (e) =>
    e.isFile() && /^billing_pre_upgrade_.+\.db$/i.test(e.name));
  const keepNames = new Set(items.slice(0, keep).map((i) => i.name));
  for (const name of [].concat(opts.protect || [])) {
    if (name) keepNames.add(path.basename(String(name)));
  }
  for (const item of items) {
    if (keepNames.has(item.name)) continue;
    removeEntry(root, item.abs, opts, deleted);
    for (const suffix of ['-wal', '-shm']) {
      removeEntry(root, item.abs + suffix, opts, deleted);
    }
  }
  // Sidecar yatim yang file induknya sudah tidak ada / tidak disimpan.
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) {}
  for (const name of names) {
    const m = /^(billing_pre_upgrade_.+\.db)-(wal|shm)$/i.exec(name);
    if (m && !keepNames.has(m[1])) {
      removeEntry(root, path.join(dir, name), opts, deleted);
    }
  }
  return deleted;
}

// Folder per prefix di backups/: simpan N terbaru; keepDir (folder yang
// sedang dipakai pemanggil) dihitung di dalam kuota N, bukan tambahan.
function pruneBackupDirsByPrefix(root, prefix, keep, opts = {}) {
  const deleted = [];
  const dir = path.join(root, 'backups');
  const items = sortedEntries(dir, (e) =>
    e.isDirectory() && e.name.startsWith(prefix));
  const keepAbs = new Set();
  if (opts.keepDir) {
    const resolved = path.resolve(opts.keepDir);
    if (items.some((i) => path.resolve(i.abs) === resolved)) {
      keepAbs.add(resolved);
    }
  }
  for (const item of items) {
    if (keepAbs.size >= keep) break;
    keepAbs.add(path.resolve(item.abs));
  }
  for (const item of items) {
    if (!keepAbs.has(path.resolve(item.abs))) {
      removeEntry(root, item.abs, opts, deleted);
    }
  }
  return deleted;
}

function pruneRollbackDirs(root, opts = {}) {
  const keep = Math.max(1, parseInt(opts.keep, 10) || KEEP_ROLLBACK_DIRS);
  return pruneBackupDirsByPrefix(root, 'gobesnet-update-', keep, opts);
}

function pruneBrandingDirs(root, opts = {}) {
  const keep = Math.max(1, parseInt(opts.keep, 10) || KEEP_BRANDING_DIRS);
  return [
    ...pruneBackupDirsByPrefix(root, 'gobesnet-permanent-', keep, opts),
    ...pruneBackupDirsByPrefix(root, 'gobesnet-branding-', keep, opts)
  ];
}

/**
 * Kunci update sedang berjalan? Folder kunci yang heartbeat/mtime-nya
 * segar (< 15 menit, sama dengan LOCK_STALE_MS updater) dianggap
 * berjalan; kunci yatim lama tidak menghalangi sapuan selamanya.
 */
function updateLockRunning(root, now = Date.now()) {
  const dir = path.join(root, UPDATE_LOCK_DIR);
  let st;
  try { st = fs.statSync(dir); } catch (_) { return false; }
  let freshest = st.mtimeMs || 0;
  const info = readJsonSafe(path.join(dir, 'info.json'));
  if (info) {
    for (const key of ['heartbeatAt', 'at']) {
      const ms = info[key] ? Date.parse(info[key]) : NaN;
      if (Number.isFinite(ms)) freshest = Math.max(freshest, ms);
    }
  }
  return now - freshest < UPDATE_LOCK_FRESH_MS;
}

// Pola tmp yatim yang dikenal persis. Di luar pola ini tidak disentuh,
// berapa pun umurnya (isi uploads/data/sesi bukan sampah modul ini).
const ORPHAN_SCANS = [
  { dir: '', depth: 0, re: /(\.gobesnet-tmp-|^gobesnet-update\.json\.tmp-|\.restore-\d+\.tmp$|^\.restore-uploads-)/ },
  { dir: 'backups', depth: 0, re: /(^\.restore-uploads-|^\.restore-test-.*\.db(-wal|-shm)?$|^\.gobesnet-update-last\..*\.tmp$|\.gobesnet-tmp-)/ },
  { dir: 'public/uploads', depth: 2, re: /(^\.restore-uploads-|\.restore-tmp-\d+$)/ },
  { dir: 'public/downloads', depth: 0, re: /(\.gobesnet-tmp-|\.part$|\.tmp$)/ },
  { dir: 'tmp', depth: 0, re: /(^(gobesnet|restore|\.restore)|\.gobesnet-tmp-|\.(tmp|part)$)/ },
  { dir: 'logs', depth: 0, re: /\.tmp$/ }
];
const ORPHAN_CODE_DIRS = ['services', 'routes', 'config', 'utils',
  'middleware', 'scripts', 'views', 'locales', 'docs',
  'public/css', 'public/js', 'public/img'];

// mtime terbaru di dalam folder (terbatas) agar folder restore yang
// masih ditulis proses lain tidak dianggap yatim hanya karena mtime
// folder induknya tua.
function newestMtimeMs(abs, budget = { left: 5000 }) {
  let st;
  try { st = fs.lstatSync(abs); } catch (_) { return 0; }
  let newest = st.mtimeMs || 0;
  if (!st.isDirectory() || st.isSymbolicLink()) return newest;
  let entries = [];
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); }
  catch (_) { return newest; }
  for (const entry of entries) {
    if (budget.left-- <= 0) break;
    newest = Math.max(newest,
      newestMtimeMs(path.join(abs, entry.name), budget));
  }
  return newest;
}

/**
 * Sapu tmp yatim berumur > 1 jam. Bila kunci update sedang berjalan
 * (opts.updateLockRunning, atau terdeteksi segar), sapuan dilewati
 * utuh agar tidak mengganggu update/restore yang sedang bekerja.
 */
function sweepOrphanTmp(root, opts = {}) {
  const deleted = [];
  const now = Number(opts.now) || Date.now();
  const maxAge = Number(opts.maxAgeMs) || ORPHAN_TMP_MAX_AGE_MS;
  const lockRunning = opts.updateLockRunning !== undefined
    ? Boolean(opts.updateLockRunning)
    : updateLockRunning(root, now);
  if (lockRunning) return deleted;

  const scans = ORPHAN_SCANS.concat(ORPHAN_CODE_DIRS.map((dir) => ({
    dir, depth: 2, re: /(\.gobesnet-tmp-|\.tmp-patch$)/
  })));
  const seen = new Set();
  const walk = (relDir, depth, re) => {
    const absDir = relDir ? path.join(root, relDir) : root;
    let entries = [];
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
    catch (_) { return; }
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      if (re.test(entry.name) && !seen.has(abs)) {
        seen.add(abs);
        if (now - newestMtimeMs(abs) > maxAge) {
          removeEntry(root, abs, opts, deleted);
          continue;
        }
      }
      if (depth > 0 && entry.isDirectory() && !entry.isSymbolicLink() &&
          entry.name !== 'node_modules') {
        walk(relDir ? relDir + '/' + entry.name : entry.name, depth - 1, re);
      }
    }
  };
  for (const scan of scans) walk(scan.dir, scan.depth, scan.re);
  return deleted;
}

/**
 * Cap satu file log: bila melebihi maxBytes, simpan ekor tailBytes
 * terakhir (dipotong di batas baris). Ditulis di tempat (inode sama)
 * agar transport winston yang memegang file tidak teralihkan.
 */
function capLogFile(abs, opts = {}) {
  const maxBytes = Number(opts.maxBytes) || LOG_MAX_BYTES;
  const tailBytes = Number(opts.tailBytes) || LOG_KEEP_TAIL_BYTES;
  let st;
  try { st = fs.lstatSync(abs); } catch (_) { return null; }
  if (!st.isFile() || st.isSymbolicLink() || st.size <= maxBytes) return null;
  if (opts.dryRun) return { path: abs, from: st.size, to: tailBytes };
  const fd = fs.openSync(abs, 'r');
  let tail;
  try {
    tail = Buffer.alloc(tailBytes);
    const read = fs.readSync(fd, tail, 0, tailBytes, st.size - tailBytes);
    tail = tail.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
  const nl = tail.indexOf(0x0a);
  if (nl >= 0 && nl < 65536) tail = tail.subarray(nl + 1);
  fs.writeFileSync(abs, tail);
  return { path: abs, from: st.size, to: tail.length };
}

const ROTATED_LOG_BASES = ['error', 'combined', 'exceptions', 'rejections'];

/**
 * Cap semua log yang dikenal: logs/*.log + *.jsonl,
 * logs/settings-audit/*, backups/gobesnet-update.log, dan buang
 * rotasi winston melebihi base + 4 file.
 */
function capLogs(root, opts = {}) {
  const truncated = [];
  const deleted = [];
  const targets = [];
  const collect = (relDir, re) => {
    let names = [];
    try { names = fs.readdirSync(path.join(root, relDir)); }
    catch (_) { return; }
    for (const name of names) {
      if (re.test(name)) targets.push(path.join(root, relDir, name));
    }
  };
  collect('logs', /\.(log|jsonl)$/i);
  collect(path.join('logs', 'settings-audit'), /\.(log|jsonl)$/i);
  targets.push(path.join(root, 'backups', 'gobesnet-update.log'));

  let logNames = [];
  try { logNames = fs.readdirSync(path.join(root, 'logs')); } catch (_) {}
  for (const name of logNames) {
    const m = /^(.+?)(\d+)\.log$/i.exec(name);
    if (m && ROTATED_LOG_BASES.includes(m[1].toLowerCase()) &&
        parseInt(m[2], 10) > LOG_ROTATED_KEEP) {
      removeEntry(root, path.join(root, 'logs', name), opts, deleted);
    }
  }
  for (const abs of [...new Set(targets)]) {
    const result = capLogFile(abs, opts);
    if (result) {
      truncated.push({ path: relOf(root, abs), from: result.from, to: result.to });
    }
  }
  return { truncated, deleted };
}

/**
 * Sapuan lengkap. Tidak pernah melempar: kegagalan satu bagian dicatat
 * di summary.errors dan bagian lain tetap jalan.
 * opts.pruneApkArtifacts=false untuk jalur yang belum terbukti sehat
 * (rollback/gagal): chunk + APK rakitan tidak dipangkas di sana.
 */
function sweepDisk(rootDir, opts = {}) {
  const root = path.resolve(rootDir || path.join(__dirname, '..'));
  const summary = { deleted: [], truncated: [], errors: [] };
  const step = (label, fn) => {
    try {
      const out = fn() || [];
      if (Array.isArray(out)) summary.deleted.push(...out);
      else {
        if (Array.isArray(out.deleted)) summary.deleted.push(...out.deleted);
        if (Array.isArray(out.truncated)) summary.truncated.push(...out.truncated);
      }
    } catch (e) {
      summary.errors.push(label + ': ' + String(e && e.message || e));
    }
  };
  if (opts.pruneApkArtifacts !== false) {
    step('chunk-apk', () => pruneStaleApkChunks(root, opts));
    step('apk-rakitan', () => pruneAssembledApks(root, opts));
  }
  step('pre-upgrade', () => prunePreUpgradeBackups(root, opts));
  step('rollback', () => pruneRollbackDirs(root,
    { ...opts, keepDir: opts.keepRollbackDir || opts.keepDir }));
  step('branding', () => pruneBrandingDirs(root, opts));
  step('tmp-yatim', () => sweepOrphanTmp(root, opts));
  step('log', () => capLogs(root, opts));
  summary.deleted = [...new Set(summary.deleted)].sort();
  return summary;
}

module.exports = {
  KEEP_ROLLBACK_DIRS,
  KEEP_BRANDING_DIRS,
  KEEP_PRE_UPGRADE_BACKUPS,
  KEEP_NOC_APKS,
  ORPHAN_TMP_MAX_AGE_MS,
  LOG_MAX_BYTES,
  LOG_KEEP_TAIL_BYTES,
  parseApkChunkPath,
  filterLatestApkChunks,
  staleChunkFiles,
  pruneStaleApkChunks,
  pruneAssembledApks,
  prunePreUpgradeBackups,
  pruneRollbackDirs,
  pruneBrandingDirs,
  sweepOrphanTmp,
  updateLockRunning,
  capLogFile,
  capLogs,
  sweepDisk
};
