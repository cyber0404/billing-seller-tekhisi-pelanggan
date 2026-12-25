'use strict';
/**
 * Buat ulang gobesnet-update.json sesudah mengedit file kode GobesNet.
 * File permanen ditemukan otomatis (semua kode aman), tidak ada daftar manual.
 *
 * Pakai:
 *   node scripts/generate-gobesnet-update-manifest.js catatan rilis bebas
 *   node scripts/generate-gobesnet-update-manifest.js --verify-github
 *   node scripts/generate-gobesnet-update-manifest.js --legacy-bootstrap catatan
 *   node scripts/generate-gobesnet-update-manifest.js --live-package-baseline catatan
 *   node scripts/generate-gobesnet-update-manifest.js --help
 *
 * Lalu upload file yang berubah + gobesnet-update.json (paling akhir)
 * ke GitHub Imam. Imam tinggal pencet tombol Update GobesNet.
 */
const fs = require('fs');
const path = require('path');
const {
  MANIFEST_NAME, MAX_FILE_BYTES, DEFAULT_RAW_BASE, sha256, isTextPath,
  normalizeLineEndings, discoverPermanentFiles, discoverLegacyBootstrapFiles,
  compareVersions,
  encodePathForUrl, validateManifest, readAppVersion,
  KNOWN_PACKAGE_JSON_BASELINES, KNOWN_PACKAGE_LOCK_BASELINES,
  parsePackageJson, dependencyNamesOf
} = require('../services/gobesnetUpdateService');
const { staleChunkFiles } = require('../services/diskCleanupService');

const HELP = [
  'Pemakaian:',
  '  node scripts/generate-gobesnet-update-manifest.js [catatan rilis...]',
  '  node scripts/generate-gobesnet-update-manifest.js --verify-github',
  '  node scripts/generate-gobesnet-update-manifest.js --legacy-bootstrap [catatan...]',
  '  node scripts/generate-gobesnet-update-manifest.js --live-package-baseline [catatan...]',
  '  node scripts/generate-gobesnet-update-manifest.js --help',
  '',
  'Catatan rilis: semua kata sesudah nama script digabung jadi satu catatan.',
  '  Contoh: ...js perbaikan login pelanggan  -> notes "perbaikan login pelanggan"',
  '  Catatan yang diawali tanda minus: pakai -- sebelum catatan.',
  '',
  'Pilihan:',
  '  --legacy-bootstrap Manifest hanya path yang updater live lama terima',
  '                    (tanpa .env.example dll); pakai sekali untuk bootstrap,',
  '                    sesudah updater baru terpasang buat manifest penuh lagi.',
  '  --live-package-baseline Manifest penuh, tetapi sidik jari packageJson/',
  '                    packageLock = baseline server live upstream, agar',
  '                    updater live lama tidak menolak beda metadata package.',
  '  --verify-github   Bandingkan manifest lokal dengan manifest + file di',
  '                    GitHub (tidak menulis apa pun).',
  '  --root <folder>   Folder proyek lain (untuk tes); bawaan folder ini.',
  '  --help, -h        Tampilkan bantuan ini (tidak menulis apa pun).',
  '',
  'Lingkungan:',
  '  GOBESNET_GITHUB_RAW_BASE  Alamat raw GitHub untuk --verify-github.',
  '  GOBESNET_VERIFY_TIMEOUT_MS Batas waktu per file saat verifikasi (ms).'
].join('\n');

function parseArgs(argv) {
  const opts = { verifyGithub: false, legacyBootstrap: false, livePackageBaseline: false, root: null, notesParts: [] };
  let notesOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (notesOnly) { opts.notesParts.push(arg); continue; }
    if (arg === '--') { notesOnly = true; continue; }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--verify-github') { opts.verifyGithub = true; continue; }
    if (arg === '--legacy-bootstrap') { opts.legacyBootstrap = true; continue; }
    if (arg === '--live-package-baseline') { opts.livePackageBaseline = true; continue; }
    if (arg === '--root') {
      if (!argv[i + 1]) throw new Error('--root butuh nama folder');
      opts.root = argv[++i];
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error('Pilihan tidak dikenal: ' + arg + '\n\n' + HELP);
    }
    opts.notesParts.push(arg);
  }
  if (opts.verifyGithub && (opts.legacyBootstrap || opts.livePackageBaseline)) {
    throw new Error('--verify-github tidak bisa digabung --legacy-bootstrap/--live-package-baseline\n\n' + HELP);
  }
  if (opts.verifyGithub && opts.notesParts.length) {
    throw new Error('--verify-github tidak menerima catatan rilis\n\n' + HELP);
  }
  opts.notes = opts.notesParts.join(' ').trim() || 'Update GobesNet';
  return opts;
}

// Versi dari jam Asia/Jakarta sampai detik: 2026.12.20.201245
function jakartaVersion(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  }).formatToParts(now).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return [parts.year, parts.month, parts.day,
    hour + parts.minute + parts.second].join('.');
}

// Anti mundur: versi baru tidak boleh <= versi manifest yang sudah ada,
// walau jam mesin salah/bergeser. Naikkan segmen terakhir versi lama.
function nextVersion(candidate, existingVersion) {
  const cmp = compareVersions(candidate, existingVersion);
  if (cmp === null || cmp > 0) return candidate;
  const parts = String(existingVersion).split('.').map(Number);
  parts[parts.length - 1] += 1;
  return parts.map((n, i) => i === parts.length - 1 && parts.length >= 4
    ? String(n).padStart(6, '0')
    : String(n).padStart(i === 0 ? 4 : 2, '0')).join('.');
}

function readExistingManifest(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, MANIFEST_NAME), 'utf8'));
  } catch (_) { return null; }
}

function fingerprint(root, rel) {
  const abs = path.join(root, rel);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw new Error(rel + ' berupa symlink, ditolak');
  const buf = normalizeLineEndings(fs.readFileSync(abs));
  return { sha256: sha256(buf), size: buf.length };
}

function generate(root, notes, opts = {}) {
  const symlinks = [];
  const discover = opts.legacyBootstrap
    ? discoverLegacyBootstrapFiles : discoverPermanentFiles;
  const discovered = discover(root, {
    onSymlink: (rel) => symlinks.push(rel)
  });
  if (opts.legacyBootstrap) {
    const full = discoverPermanentFiles(root);
    const excluded = full.filter((rel) => !discovered.includes(rel));
    console.log('Manifest bootstrap updater lama: ' + excluded.length +
      ' file ditunda sampai updater baru terpasang: ' + excluded.join(', '));
  }
  if (symlinks.length) {
    throw new Error('File symlink di folder kode ditolak: ' + symlinks.join(', '));
  }
  if (!discovered.includes(MANIFEST_NAME)) discovered.push(MANIFEST_NAME);
  discovered.sort();
  // Chunk APK lama tidak masuk manifest (hanya terbaru per prefix
  // Billing + NOC). File lamanya di folder lokal/GitHub tidak dihapus
  // generator: hapus dari GitHub saat upload, updater memangkasnya di
  // server sesudah update sehat.
  const staleChunks = staleChunkFiles(root, discovered);
  if (staleChunks.length) {
    console.log('Chunk APK lama tidak masuk manifest: ' +
      staleChunks.length + ' file (' + staleChunks.slice(0, 3).join(', ') +
      (staleChunks.length > 3 ? ', ...' : '') +
      '). Hapus file itu dari GitHub saat upload.');
  }

  // Baca + validasi SEMUA dulu; belum ada yang ditulis bila ada yang gagal.
  const planned = [];
  const tooBig = [];
  for (const rel of discovered) {
    if (rel === MANIFEST_NAME) { planned.push({ rel, entry: { path: rel } }); continue; }
    const abs = path.join(root, rel);
    let buf = fs.readFileSync(abs);
    const original = buf;
    if (isTextPath(rel)) buf = normalizeLineEndings(buf);
    if (buf.length === 0) throw new Error('File kosong tidak boleh masuk manifest: ' + rel);
    if (buf.length > MAX_FILE_BYTES) {
      tooBig.push(rel + ' (' + buf.length + ' byte > ' + MAX_FILE_BYTES + ')');
      continue;
    }
    planned.push({
      rel, abs, buf, needsLf: !buf.equals(original),
      entry: { path: rel, sha256: sha256(buf), size: buf.length }
    });
  }
  if (tooBig.length) {
    throw new Error('File melebihi batas ' + MAX_FILE_BYTES + ' byte, manifest tidak ditulis:\n  ' +
      tooBig.join('\n  '));
  }
  const localPackageJson = fingerprint(root, 'package.json');
  let localPackageLock = null;
  try { localPackageLock = fingerprint(root, 'package-lock.json'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  // Bootstrap updater lama: sidik jari packageJson/packageLock di manifest
  // adalah baseline server live (upstream), karena updater lama menolak
  // bila sidik jari manifest != file server, padahal package.json GitHub
  // GobesNet beda metadata/rentang versi saja. Manifest penuh memakai
  // sidik jari lokal; updater baru menerima semua baseline + semantik.
  const packageJson = (opts.legacyBootstrap || opts.livePackageBaseline)
    ? { sha256: KNOWN_PACKAGE_JSON_BASELINES[0].sha256, size: KNOWN_PACKAGE_JSON_BASELINES[0].size }
    : localPackageJson;
  const packageLock = (opts.legacyBootstrap || opts.livePackageBaseline)
    ? { sha256: KNOWN_PACKAGE_LOCK_BASELINES[0].sha256, size: KNOWN_PACKAGE_LOCK_BASELINES[0].size }
    : localPackageLock;
  const localPkg = parsePackageJson(
    fs.readFileSync(path.join(root, 'package.json')), 'package.json lokal');
  const packageCompatibility = {
    dependencyNames: dependencyNamesOf(localPkg),
    acceptedPackageJsonSha256: [...new Set([
      localPackageJson.sha256,
      ...KNOWN_PACKAGE_JSON_BASELINES.map((b) => b.sha256)])],
    acceptedPackageLockSha256: [...new Set([
      ...(localPackageLock ? [localPackageLock.sha256] : []),
      ...KNOWN_PACKAGE_LOCK_BASELINES.map((b) => b.sha256)])]
  };

  const existing = readExistingManifest(root);
  const version = nextVersion(jakartaVersion(), existing && existing.version);

  // Manifest selalu dihitung dari versi LF; file lokal CRLF ditulis ulang
  // ke LF agar lokal = manifest = GitHub raw.
  for (const item of planned) {
    if (item.needsLf) {
      fs.writeFileSync(item.abs, item.buf);
      console.log('CRLF -> LF:', item.rel);
    }
  }
  const manifest = {
    version,
    notes,
    appVersion: readAppVersion(root),
    packageJson,
    ...(packageLock ? { packageLock } : {}),
    packageCompatibility,
    files: planned.map((item) => item.entry)
  };
  validateManifest(manifest);
  const target = path.join(root, MANIFEST_NAME);
  const tmp = target + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n');
  fs.renameSync(tmp, target);
  // Hitungan sama dengan dialog update: total memuat manifest itu
  // sendiri, sisanya file kode.
  console.log('gobesnet-update.json versi ' + version + ', ' +
    manifest.files.length + ' file di manifest (' +
    (manifest.files.length - 1) + ' file kode + manifest)' +
    (opts.legacyBootstrap ? ' bootstrap updater lama' : ''));
  return manifest;
}

async function fetchWithTimeout(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'GobesNet-Billing-Updater', 'Cache-Control': 'no-cache' }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function verifyGithub(root) {
  const localRaw = readExistingManifest(root);
  if (!localRaw) throw new Error('Manifest lokal tidak ada/rusak: ' + MANIFEST_NAME);
  const local = validateManifest(localRaw);
  const base = String(process.env.GOBESNET_GITHUB_RAW_BASE || DEFAULT_RAW_BASE)
    .replace(/\/+$/, '');
  const timeoutMs = Number(process.env.GOBESNET_VERIFY_TIMEOUT_MS) || 15000;
  let bad = 0;
  const fail = (msg) => { console.log(msg); bad++; };

  console.log('Verifikasi manifest versi ' + local.version + ' terhadap ' + base + ' ...');

  // 1) Manifest GitHub harus sama dengan manifest lokal.
  try {
    const res = await fetchWithTimeout(
      base + '/' + MANIFEST_NAME + '?gobesnet=' + Date.now(), timeoutMs);
    if (!res.ok) {
      fail('MANIFEST BELUM ADA DI GITHUB: HTTP ' + res.status);
    } else {
      const remote = validateManifest(JSON.parse(await res.text()));
      if (remote.version !== local.version) {
        fail('VERSI MANIFEST BEDA: GitHub ' + remote.version + ', lokal ' + local.version);
      }
      const remoteByPath = new Map(remote.files.map((f) => [f.path, f]));
      for (const f of local.files) {
        const r = remoteByPath.get(f.path);
        if (!r) { fail('TIDAK ADA DI MANIFEST GITHUB: ' + f.path); continue; }
        if (f.path !== MANIFEST_NAME && (r.sha256 !== f.sha256 || r.size !== f.size)) {
          fail('MANIFEST GITHUB BEDA ISI: ' + f.path);
        }
        remoteByPath.delete(f.path);
      }
      for (const extra of remoteByPath.keys()) {
        fail('MANIFEST GITHUB PUNYA FILE EKSTRA: ' + extra);
      }
      const localDeps = (local.packageCompatibility || {}).dependencyNames || [];
      const remoteDeps = (remote.packageCompatibility || {}).dependencyNames || [];
      if (JSON.stringify(localDeps) !== JSON.stringify(remoteDeps)) {
        fail('DAFTAR DEPENDENSI packageCompatibility BEDA antara manifest lokal dan GitHub');
      }
    }
  } catch (e) {
    fail('GAGAL AMBIL MANIFEST GITHUB: ' + String(e && e.message || e));
  }

  // 2) Setiap file di GitHub harus sama hash+ukuran dengan manifest.
  const queue = local.files.filter((f) => f.path !== MANIFEST_NAME);
  let index = 0;
  async function worker() {
    while (index < queue.length) {
      const f = queue[index++];
      try {
        const res = await fetchWithTimeout(
          base + '/' + encodePathForUrl(f.path) + '?gobesnet=' + Date.now(), timeoutMs);
        if (!res.ok) { fail('BELUM ADA DI GITHUB: ' + f.path + ' HTTP ' + res.status); continue; }
        let buf = Buffer.from(await res.arrayBuffer());
        if (isTextPath(f.path)) buf = normalizeLineEndings(buf);
        if (buf.length !== f.size || sha256(buf) !== f.sha256) {
          fail('BEDA DARI MANIFEST: ' + f.path + ' github ' + buf.length +
            ' byte, manifest ' + f.size + ' byte');
        }
      } catch (e) {
        fail('GAGAL AMBIL DARI GITHUB: ' + f.path + ' (' +
          String(e && e.message || e) + ')');
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));

  // 3) package.json GitHub: dependensi runtime harus sama daftarnya
  // dengan manifest. Metadata/rentang versi boleh beda dari server live.
  if (local.packageCompatibility) {
    try {
      const res = await fetchWithTimeout(
        base + '/package.json?gobesnet=' + Date.now(), timeoutMs);
      if (!res.ok) fail('package.json BELUM ADA DI GITHUB: HTTP ' + res.status);
      else {
        const buf = Buffer.from(await res.arrayBuffer());
        const remotePkg = parsePackageJson(buf, 'package.json GitHub');
        const remoteDeps = dependencyNamesOf(remotePkg);
        if (JSON.stringify(remoteDeps) !==
            JSON.stringify(local.packageCompatibility.dependencyNames)) {
          fail('DEPENDENSI package.json GITHUB BEDA dari manifest: ' +
            remoteDeps.join(','));
        }
      }
    } catch (e) {
      fail('GAGAL AMBIL package.json GITHUB: ' + String(e && e.message || e));
    }
  }

  console.log(bad
    ? ('GAGAL: ' + bad + ' masalah, GitHub belum sama dengan manifest lokal')
    : 'OK: manifest + semua file sama dengan GitHub raw');
  return bad ? 1 : 0;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(String(e && e.message || e));
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const root = path.resolve(opts.root || path.join(__dirname, '..'));
  if (opts.verifyGithub) {
    process.exit(await verifyGithub(root));
  }
  generate(root, opts.notes, { legacyBootstrap: opts.legacyBootstrap, livePackageBaseline: opts.livePackageBaseline });
}

if (require.main === module) {
  main().catch((e) => {
    console.error('GAGAL:', String(e && e.message || e));
    process.exit(1);
  });
}

module.exports = { parseArgs, jakartaVersion, nextVersion, generate, verifyGithub };
