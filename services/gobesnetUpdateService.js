'use strict';
/**
 * Update GobesNet satu tombol.
 *
 * Alur: cek manifest di GitHub Imam -> kunci anti-dobel -> backup file kode
 * yang berubah -> download ke staging -> verifikasi sha256 + syntax ->
 * pasang atomik -> helper terpisah restart PM2 -> health check versi ->
 * rollback otomatis bila gagal -> backup lama dipangkas (simpan 5).
 *
 * Yang TIDAK pernah disentuh: settings.json, .env, database/, data/,
 * sesi WhatsApp (auth_info_baileys), public/uploads, public/downloads (APK),
 * android-app/, android-tv-noc/, package.json/package-lock.json.
 * Manifest boleh menyebut file permanen di bawah ATAU file kode baru di
 * folder kode yang aman, supaya versi lama tidak menolak file sah baru.
 * Path data/rahasia tetap ditolak mutlak.
 *
 * package.json TIDAK dipasang tombol ini. Bila package.json di GitHub beda
 * dari server, update ditolak dengan pesan jelas (perlu npm install manual),
 * bukan dipasang diam-diam sebagian.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com/cyber0404/billing-seller-tekhisi-pelanggan/main';
const MANIFEST_NAME = 'gobesnet-update.json';
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const KEEP_BACKUPS = 5;
const LOCK_DIR_NAME = '.gobesnet-update.lockdir';
// Helper terlama: restart + health 45 dtk + rollback + health 45 dtk.
// Kunci dianggap basi jauh sesudah itu, jadi klik dobel selama helper
// bekerja selalu ditolak, tetapi kunci yatim tidak mengunci selamanya.
const LOCK_STALE_MS = 15 * 60 * 1000;

// Semua file kode aman yang ada saat ini. Generator manifest menemukan
// file secara otomatis (discoverPermanentFiles) dan tes memastikan daftar
// ini sama persis dengan hasil penemuan, jadi file baru tidak terlewat.
const PERMANENT_FILES = [
  '.env.example',
  '.gitattributes',
  '.gitignore',
  'LICENSE',
  'NOTICE',
  'README.md',
  'app-customer.js',
  'config/customerTag.js',
  'config/database.js',
  'config/genieacs-commands.js',
  'config/genieacs.js',
  'config/i18n.js',
  'config/logger.js',
  'config/settingsAudit.js',
  'config/settingsEncryption.js',
  'config/settingsManager.js',
  'config/settingsValidator.js',
  'docs/DEPLOY-STB.md',
  'env-example.txt',
  'gobesnet-branding.sh',
  'gobesnet-update.json',
  'locales/en.json',
  'locales/id.json',
  'middleware/attendanceUpload.js',
  'middleware/errorHandler.js',
  'middleware/rateLimiter.js',
  'middleware/settingsMiddleware.js',
  'public/app-version.json',
  'public/css/admin.css',
  'public/css/style.css',
  'public/img/hero.png',
  'public/img/logo-billing-rtrw.png',
  'public/img/logo-gn.png',
  'public/img/logo.png',
  'public/img/pwa-192.png',
  'public/img/pwa-512.png',
  'public/img/pwa-icon.svg',
  'public/js/chart.umd.js',
  'public/js/gobes-ui.js',
  'public/js/soundbox.js',
  'public/kebijakan-privasi.html',
  'public/manifest.webmanifest',
  'public/privacy-policy.html',
  'public/privacy.html',
  'public/sw.js',
  'public/terms-of-service.html',
  'public/terms.html',
  'routes/acsPortal.js',
  'routes/adminPortal.js',
  'routes/agentPortal.js',
  'routes/collectorPortal.js',
  'routes/customerAPI.js',
  'routes/customerPortal.js',
  'routes/financePortal.js',
  'routes/settingsAPI.js',
  'routes/techPortal.js',
  'routes/voucherPaymentAPI.js',
  'scripts/generate-gobesnet-update-manifest.js',
  'scripts/security-audit.sh',
  'scripts/sysadmin-upgrade.sh',
  'scripts/test-audit-round2.js',
  'scripts/test-audit-round3.js',
  'scripts/test-customer-login-p0p1.js',
  'scripts/test-dashboard-alignment.js',
  'scripts/test-gobes-ui.js',
  'scripts/test-gobesnet-update.js',
  'scripts/test-menu-audit.js',
  'scripts/test-olt-profiles.js',
  'services/acsServerService.js',
  'services/adminAiTools.js',
  'services/adminNotifyService.js',
  'services/adminService.js',
  'services/agentService.js',
  'services/areaService.js',
  'services/attendanceService.js',
  'services/auditTrailService.js',
  'services/backupService.js',
  'services/billingService.js',
  'services/cronService.js',
  'services/customerDeviceService.js',
  'services/customerService.js',
  'services/diagnosticsService.js',
  'services/fonnteWhatsappService.js',
  'services/gobesnetUpdateHelper.js',
  'services/gobesnetUpdateService.js',
  'services/inventoryService.js',
  'services/metaWhatsappService.js',
  'services/mikrotikService.js',
  'services/monitoringService.js',
  'services/morningBriefingService.js',
  'services/nocService.js',
  'services/odpService.js',
  'services/oltService.js',
  'services/onuProvisionService.js',
  'services/outageWatchdogService.js',
  'services/paymentService.js',
  'services/payrollService.js',
  'services/pdfInvoiceService.js',
  'services/radiusServerService.js',
  'services/securityWatchdogService.js',
  'services/selfHealingService.js',
  'services/sidebarMenuService.js',
  'services/soundboxService.js',
  'services/sysadminService.js',
  'services/techMonitoringService.js',
  'services/techService.js',
  'services/techWaNotifyService.js',
  'services/telegramAiService.js',
  'services/telegramBot.js',
  'services/ticketService.js',
  'services/uniqueCodeService.js',
  'services/usageService.js',
  'services/voiceTtsService.js',
  'services/voucherCacheWarmer.js',
  'services/voucherPaymentService.js',
  'services/waLidStore.js',
  'services/whatsappBot.mjs',
  'services/whatsappService.js',
  'settings.example.json',
  'update.sh',
  'utils/mikhmonParser.js',
  'utils/qrisUtil.js',
  'utils/radiusPacket.js',
  'utils/tokenUtil.js',
  'version.txt',
  'views/about.ejs',
  'views/admin/acs.ejs',
  'views/admin/acs_device.ejs',
  'views/admin/agent_reports.ejs',
  'views/admin/agents.ejs',
  'views/admin/areas.ejs',
  'views/admin/attendance.ejs',
  'views/admin/audit_logs.ejs',
  'views/admin/backup.ejs',
  'views/admin/billing.ejs',
  'views/admin/broadcast.ejs',
  'views/admin/cashier_attendance.ejs',
  'views/admin/cashier_reports.ejs',
  'views/admin/cashiers.ejs',
  'views/admin/collector_payments.ejs',
  'views/admin/collectors.ejs',
  'views/admin/customers.ejs',
  'views/admin/dashboard.ejs',
  'views/admin/digiflazz.ejs',
  'views/admin/finance/cash_in.ejs',
  'views/admin/finance/expense_categories.ejs',
  'views/admin/finance/expenses.ejs',
  'views/admin/inventory.ejs',
  'views/admin/login.ejs',
  'views/admin/map.ejs',
  'views/admin/map_mobile.ejs',
  'views/admin/mikrotik.ejs',
  'views/admin/mikrotik_display.ejs',
  'views/admin/monitoring.ejs',
  'views/admin/olts.ejs',
  'views/admin/onu_provision.ejs',
  'views/admin/onu_stickers.ejs',
  'views/admin/packages.ejs',
  'views/admin/partials/sidebar.ejs',
  'views/admin/payroll.ejs',
  'views/admin/print_invoice.ejs',
  'views/admin/print_payslip.ejs',
  'views/admin/print_vouchers.ejs',
  'views/admin/promo_slides.ejs',
  'views/admin/radius-settings.ejs',
  'views/admin/reports.ejs',
  'views/admin/reports_print.ejs',
  'views/admin/routers.ejs',
  'views/admin/settings.ejs',
  'views/admin/sidebar_settings.ejs',
  'views/admin/technicians.ejs',
  'views/admin/tickets.ejs',
  'views/admin/update.ejs',
  'views/admin/voice_assistant.ejs',
  'views/admin/vouchers.ejs',
  'views/admin/vouchers_orders.ejs',
  'views/admin/vouchers_packages.ejs',
  'views/admin/whatsapp.ejs',
  'views/admin/whatsapp_live_chat.ejs',
  'views/admin/whatsapp_templates.ejs',
  'views/agent/dashboard.ejs',
  'views/agent/login.ejs',
  'views/agent/print_thermal_invoice.ejs',
  'views/agent/print_thermal_voucher.ejs',
  'views/app_connect.ejs',
  'views/collector/attendance.ejs',
  'views/collector/dashboard.ejs',
  'views/collector/login.ejs',
  'views/collector/print_thermal.ejs',
  'views/contact.ejs',
  'views/customer/ppob.ejs',
  'views/customer/topup.ejs',
  'views/dashboard.ejs',
  'views/donate.ejs',
  'views/error.ejs',
  'views/isolated.ejs',
  'views/login.ejs',
  'views/login_otp.ejs',
  'views/otp.ejs',
  'views/partials/customer_bottom_nav.ejs',
  'views/privacy.ejs',
  'views/public_check_billing.ejs',
  'views/public_voucher.ejs',
  'views/qris_static.ejs',
  'views/register.ejs',
  'views/tech/attendance.ejs',
  'views/tech/create_customer.ejs',
  'views/tech/dashboard.ejs',
  'views/tech/history.ejs',
  'views/tech/login.ejs',
  'views/tech/map.ejs',
  'views/tech/monitoring.ejs',
  'views/tech/partials/bottom_nav.ejs',
  'views/tech/partials/header.ejs',
  'views/tech/pool.ejs',
  'views/tos.ejs'
];
const ALLOWLIST = new Set(PERMANENT_FILES);

// Folder kode yang boleh menerima file baru dari manifest masa depan.
const SAFE_CODE_DIRS = [
  'routes/', 'services/', 'views/', 'config/', 'middleware/', 'utils/',
  'locales/', 'scripts/', 'docs/', 'public/css/', 'public/js/', 'public/img/'
];
const SAFE_CODE_EXT = /\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|png|jpe?g|webp|ico|html?)$/i;
// File root yang sah (kode/contoh konfigurasi/lisensi), bukan rahasia.
const SAFE_ROOT_FILES = new Set([
  '.env.example', '.gitattributes', '.gitignore', 'LICENSE', 'NOTICE',
  'README.md', 'app-customer.js', 'env-example.txt', 'gobesnet-branding.sh',
  MANIFEST_NAME, 'settings.example.json', 'update.sh', 'version.txt'
]);
// Tidak pernah boleh ditimpa update, apa pun isi manifest.
const DENIED_PATHS = [
  'settings.json', 'package.json', 'package-lock.json',
  'database/', 'data/', 'auth_info_baileys/', 'backups/', 'logs/',
  'public/uploads/', 'public/downloads/', 'node_modules/', '.git/',
  'android-app/', 'android-tv-noc/'
];
const DENIED_EXT = /\.(apk|aab|db|sqlite3?|log|keystore|jks|pem|key|p12|pfx)$/i;

function isSafeManifestPath(rel) {
  const p = String(rel || '');
  if (!p || p.length > 240 || p.startsWith('/') || p.includes('\\') ||
      /[\u0000-\u001f]/.test(p)) return false;
  const parts = p.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (DENIED_EXT.test(p)) return false;
  if (p === '.env' || p.endsWith('/.env')) return false;
  if (p.startsWith('.env.') && p !== '.env.example') return false;
  if (parts.some((part) => part === 'settings.json' || part.startsWith('.env'))) {
    if (p !== '.env.example') return false;
  }
  if (DENIED_PATHS.some((d) => p === d || p.startsWith(d))) return false;
  if (ALLOWLIST.has(p) || SAFE_ROOT_FILES.has(p)) return true;
  if (!SAFE_CODE_EXT.test(p)) return false;
  if (SAFE_CODE_DIRS.some((d) => p.startsWith(d))) return true;
  // File langsung di public/ (sw.js, manifest, *.html, app-version.json).
  if (parts.length === 2 && parts[0] === 'public') return true;
  // File kode di root (mis. app-customer.js, gobesnet-branding.sh).
  return parts.length === 1;
}

/**
 * Temukan semua file kode aman di pohon proyek. Dipakai generator manifest
 * agar file baru otomatis masuk tanpa mengedit daftar manual.
 * Symlink tidak diikuti dan dilaporkan lewat opts.onSymlink bila ada.
 */
function discoverPermanentFiles(rootDir, opts = {}) {
  const root = path.resolve(rootDir || path.join(__dirname, '..'));
  const found = new Set();
  const walk = (relDir) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true }); }
    catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir + '/' + entry.name;
      if (entry.isSymbolicLink()) {
        if (typeof opts.onSymlink === 'function') opts.onSymlink(rel);
        continue;
      }
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && isSafeManifestPath(rel)) found.add(rel);
    }
  };
  for (const dir of SAFE_CODE_DIRS) walk(dir.replace(/\/$/, ''));
  // File langsung di public/ saja; subfolder selain css/js/img dilewati.
  try {
    for (const entry of fs.readdirSync(path.join(root, 'public'), { withFileTypes: true })) {
      const rel = 'public/' + entry.name;
      if (entry.isSymbolicLink()) {
        if (typeof opts.onSymlink === 'function') opts.onSymlink(rel);
      } else if (entry.isFile() && isSafeManifestPath(rel)) found.add(rel);
    }
  } catch (_) {}
  for (const rel of SAFE_ROOT_FILES) {
    const abs = path.join(root, rel);
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        if (typeof opts.onSymlink === 'function') opts.onSymlink(rel);
      } else if (st.isFile()) found.add(rel);
    } catch (_) {}
  }
  return [...found].sort();
}

// Kompatibilitas bootstrap: updater live lama (sebelum audit 216 file)
// menolak .env.example sebagai path rahasia dan belum tentu mengenal
// file root tanpa ekstensi / HTML langsung di public/. Manifest bootstrap
// hanya berisi path yang updater lama pasti terima, supaya satu kali
// pencet Update memasang updater baru ini. Sesudah itu manifest penuh
// (discoverPermanentFiles) dipakai lagi dan file yang tertunda ikut sync.
const LEGACY_SAFE_ROOT_FILES = new Set([
  'README.md', 'app-customer.js', 'env-example.txt', 'gobesnet-branding.sh',
  MANIFEST_NAME, 'settings.example.json', 'update.sh', 'version.txt'
]);
const LEGACY_SAFE_PUBLIC_FILES = new Set([
  'public/app-version.json', 'public/sw.js'
]);
function isLegacyUpdaterSafePath(rel) {
  const p = String(rel || '');
  if (!isSafeManifestPath(p)) return false;
  if (LEGACY_SAFE_ROOT_FILES.has(p) || LEGACY_SAFE_PUBLIC_FILES.has(p)) return true;
  return SAFE_CODE_EXT.test(p) && SAFE_CODE_DIRS.some((d) => p.startsWith(d));
}
function discoverLegacyBootstrapFiles(rootDir, opts = {}) {
  return discoverPermanentFiles(rootDir, opts).filter(isLegacyUpdaterSafePath);
}

let running = false;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// GitHub bisa menyimpan file teks CRLF sedangkan manifest dihitung dari LF,
// atau sebaliknya. Isi sama tetapi ukuran+sha256 beda. Untuk file teks,
// perbedaan akhir baris saja diterima dan yang dipasang selalu versi LF
// (penting untuk .sh: CRLF membuat bash gagal di STB).
const TEXT_EXT = /\.(js|mjs|cjs|ejs|css|json|webmanifest|sh|md|txt|svg|html?)$/i;
const TEXT_ROOT_FILES = new Set(['.env.example', '.gitattributes', '.gitignore', 'LICENSE', 'NOTICE']);
function isTextPath(rel) {
  const p = String(rel || '');
  return TEXT_EXT.test(p) || TEXT_ROOT_FILES.has(p);
}
function normalizeLineEndings(buf) {
  return Buffer.from(buf.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8');
}
function expandLineEndings(buf) {
  return Buffer.from(normalizeLineEndings(buf).toString('utf8').replace(/\n/g, '\r\n'), 'utf8');
}
function verifyDownloaded(entry, buf) {
  const size = Number(entry.size);
  if (buf.length === size && sha256(buf) === entry.sha256) {
    // .sh CRLF yang cocok dengan manifest CRLF tetap dipasang LF.
    if (String(entry.path).endsWith('.sh')) {
      const lf = normalizeLineEndings(buf);
      if (!lf.equals(buf)) return { buf: lf, normalized: true };
    }
    return { buf, normalized: false };
  }
  if (isTextPath(entry.path)) {
    const lf = normalizeLineEndings(buf);
    if (lf.length === size && sha256(lf) === entry.sha256) return { buf: lf, normalized: true };
    const crlf = expandLineEndings(buf);
    if (crlf.length === size && sha256(crlf) === entry.sha256) return { buf: lf, normalized: true };
  }
  throw new Error('Ukuran/hash tidak cocok: ' + entry.path +
    ' (GitHub ' + buf.length + ' byte sha256 ' + sha256(buf).slice(0, 12) +
    '…, manifest ' + size + ' byte sha256 ' + String(entry.sha256).slice(0, 12) +
    '…). File di GitHub belum sama dengan manifest: upload ulang file ini, manifest paling akhir.');
}

function safeJoin(root, rel) {
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('Path tidak aman: ' + rel);
  }
  return target;
}

// Tolak symlink di komponen mana pun: rename/copy lewat symlink folder
// bisa menulis keluar folder aplikasi (mis. ke database/ atau /root).
function assertNoSymlink(root, rel) {
  const parts = String(rel).split('/');
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (_) { return; }
    if (st.isSymbolicLink()) {
      throw new Error('Path berupa symlink, update ditolak demi keamanan: ' + rel);
    }
  }
}

function localMatchesManifest(root, entry) {
  let buf;
  try {
    assertNoSymlink(root, entry.path);
    buf = fs.readFileSync(safeJoin(root, entry.path));
  } catch (_) { return false; }
  if (sha256(buf) === entry.sha256) return true;
  if (!isTextPath(entry.path)) return false;
  return sha256(normalizeLineEndings(buf)) === entry.sha256 ||
    sha256(expandLineEndings(buf)) === entry.sha256;
}

// Versi manifest: angka dipisah titik (2026.12.20.201245). Bandingkan
// per segmen numerik; segmen hilang dianggap 0.
function parseVersion(v) {
  const s = String(v || '').trim();
  if (!/^\d+(\.\d+)*$/.test(s)) return null;
  return s.split('.').map((n) => Number(n));
}
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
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
        throw new Error('Ukuran tidak valid untuk ' + rel + ' (maks ' + MAX_FILE_BYTES + ' byte)');
      }
    }
  }
  const fingerprint = (value, name) => {
    if (value === undefined || value === null) return null;
    if (!value || !/^[a-f0-9]{64}$/.test(String(value.sha256 || ''))) {
      throw new Error('Sidik jari ' + name + ' di manifest tidak valid');
    }
    return { sha256: String(value.sha256), size: Number(value.size) || 0 };
  };
  return {
    version: String(manifest.version || '-'),
    notes: String(manifest.notes || ''),
    appVersion: manifest.appVersion ? String(manifest.appVersion) : null,
    packageJson: fingerprint(manifest.packageJson, 'package.json'),
    packageLock: fingerprint(manifest.packageLock, 'package-lock.json'),
    files: manifest.files
  };
}

function encodePathForUrl(rel) {
  return String(rel).split('/').map(encodeURIComponent).join('/');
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
      const declared = Number(res.headers && res.headers.get && res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
        throw new Error('File terlalu besar: ' + url);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('File kosong dari GitHub: ' + url);
      if (buf.length > MAX_FILE_BYTES) throw new Error('File terlalu besar: ' + url);
      return buf;
    } catch (e) {
      lastError = e;
      const status = Number(e && e.status || 0);
      if (status && status !== 429 && status < 500) break;
      if (/terlalu besar/.test(String(e && e.message || ''))) break;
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

function readAppVersion(root) {
  try {
    const src = fs.readFileSync(path.join(root, 'app-customer.js'), 'utf8');
    const m = src.match(/const\s+VERSION\s*=\s*['"]([^'"]+)['"]/);
    return m ? m[1] : null;
  } catch (_) { return null; }
}

function localFileHash(root, rel) {
  try {
    assertNoSymlink(root, rel);
    return sha256(fs.readFileSync(safeJoin(root, rel)));
  } catch (_) { return null; }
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
      if (/tidak diizinkan|Manifest update|sha256 tidak valid|Ukuran tidak valid|File dobel|Sidik jari/.test(String(e && e.message || ''))) throw e;
    }
  }
  if (!remote) {
    throw new Error('Tidak bisa mengambil manifest dari GitHub (' +
      bases.length + ' sumber dicoba): ' + String(lastError && lastError.message || lastError || 'tidak diketahui'));
  }
  const local = readLocalManifest(root);
  const localVersion = local ? local.version : '-';

  // Downgrade ditolak jelas: manifest GitHub lebih lama dari server.
  const cmp = local ? compareVersions(remote.version, local.version) : null;
  if (cmp !== null && cmp < 0) {
    const err = new Error('Update ditolak: versi GitHub ' + remote.version +
      ' lebih lama dari versi server ' + local.version +
      ' (downgrade tidak dipasang). Upload manifest yang lebih baru ke GitHub.');
    err.code = 'GOBESNET_DOWNGRADE';
    throw err;
  }

  // package.json berubah di GitHub: tombol ini tidak memasang dependensi.
  // Tolak jelas sebelum apa pun dipasang, jangan pasang sebagian diam-diam.
  let remotePackageHash = remote.packageJson ? remote.packageJson.sha256 : null;
  if (!remotePackageHash) {
    // Manifest lama tanpa sidik jari: ambil package.json GitHub langsung.
    try {
      const pkgBuf = await fetchBuffer(rawBase + '/package.json', opts.fetchImpl, opts.timeoutMs);
      remotePackageHash = sha256(normalizeLineEndings(pkgBuf));
    } catch (e) {
      throw new Error('Tidak bisa memastikan package.json GitHub sama dengan server (' +
        String(e && e.message || e) + '). Update dibatalkan agar dependensi tidak tertinggal diam-diam.');
    }
  }
  const localPackageHash = localFileHash(root, 'package.json');
  const localPackageNormHash = (() => {
    try { return sha256(normalizeLineEndings(fs.readFileSync(path.join(root, 'package.json')))); }
    catch (_) { return null; }
  })();
  if (!localPackageHash) {
    throw new Error('package.json di server tidak ditemukan/tidak bisa dibaca. ' +
      'Update dibatalkan; periksa folder aplikasi di STB.');
  }
  if (remotePackageHash !== localPackageHash &&
      remotePackageHash !== localPackageNormHash) {
    const err = new Error('Update ditolak: package.json di GitHub berbeda dari server ' +
      '(dependensi berubah). Tombol Update tidak memasang package.json/node_modules. ' +
      'Jalankan manual di STB: backup dulu, salin package.json + package-lock.json baru, ' +
      'npm install --omit=dev, lalu pm2 restart billing-rtrw. Sesudah itu pencet Update lagi.');
    err.code = 'GOBESNET_PACKAGE_CHANGED';
    throw err;
  }
  if (remote.packageLock) {
    let localLockHash = localFileHash(root, 'package-lock.json');
    try {
      const norm = sha256(normalizeLineEndings(
        fs.readFileSync(path.join(root, 'package-lock.json'))));
      if (remote.packageLock.sha256 === norm) localLockHash = norm;
    } catch (_) {}
    if (localLockHash && remote.packageLock.sha256 !== localLockHash) {
      const err = new Error('Update ditolak: package-lock.json di GitHub berbeda dari server ' +
        '(dependensi berubah). Jalankan manual di STB: backup dulu, salin package.json + ' +
        'package-lock.json baru, npm install --omit=dev, lalu pm2 restart billing-rtrw.');
      err.code = 'GOBESNET_PACKAGE_CHANGED';
      throw err;
    }
  }

  const changed = [];
  for (const entry of remote.files) {
    if (entry.path === MANIFEST_NAME) continue;
    if (!localMatchesManifest(root, entry)) changed.push(entry.path);
  }
  // Versi lebih baru tetapi isi file sama: tetap pasang manifest barunya,
  // supaya versi server naik dan tidak cek berulang selamanya.
  const versionNewer = cmp !== null && cmp > 0;
  const needsUpdate = changed.length > 0 || versionNewer;
  return {
    ok: true,
    localVersion,
    remoteVersion: remote.version,
    notes: remote.notes,
    needsUpdate,
    manifestOnly: needsUpdate && changed.length === 0,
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
    try { JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch (e) { throw new Error('JSON rusak ' + path.basename(filePath) + ': ' + e.message); }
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
    const tmp = path.join(dir, '.gobesnet-update-last.' + process.pid + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2));
    fs.renameSync(tmp, path.join(dir, 'gobesnet-update-last.json'));
    const logPath = path.join(dir, 'gobesnet-update.log');
    try {
      if (fs.statSync(logPath).size > 1024 * 1024) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-256 * 1024);
        fs.writeFileSync(logPath, tail);
      }
    } catch (_) {}
    const lines = ['[' + (result.at || new Date().toISOString()) + '] ' + result.status +
      ' versi ' + (result.version || '-') + (result.error ? ' — ' + result.error : '')]
      .concat((result.log || []).map((l) => '  ' + l));
    fs.appendFileSync(logPath, lines.join('\n') + '\n');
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

// --- Kunci anti-dobel lintas proses (service + helper + branding) ---
function lockDirPath(root) {
  return path.join(root, 'backups', LOCK_DIR_NAME);
}
function acquireLock(root, info = {}) {
  fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
  const dir = lockDirPath(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({
        pid: process.pid, at: new Date().toISOString(), ...info
      }, null, 2));
      return dir;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let ageMs = Infinity;
      let owner = '';
      try {
        const st = fs.statSync(dir);
        ageMs = Date.now() - st.mtimeMs;
        const data = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8'));
        if (data.at) ageMs = Date.now() - Date.parse(data.at);
        owner = data.owner || data.version || '';
      } catch (_) {}
      if (ageMs < LOCK_STALE_MS) {
        throw new Error('Update GobesNet sedang berjalan' +
          (owner ? ' (' + owner + ')' : '') +
          ', tunggu sampai restart + health check selesai');
      }
      // Kunci basi (helper mati): bersihkan lalu coba sekali lagi.
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  throw new Error('Update GobesNet sedang berjalan, tunggu sebentar');
}
function releaseLock(root) {
  try { fs.rmSync(lockDirPath(root), { recursive: true, force: true }); } catch (_) {}
}

// Pangkas backup update: simpan 5 terbaru, jangan hapus yang sedang dipakai.
function pruneBackups(root, keepDir) {
  try {
    const dir = path.join(root, 'backups');
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('gobesnet-update-'))
      .map((e) => {
        const abs = path.join(dir, e.name);
        let mtime = 0;
        try { mtime = fs.statSync(abs).mtimeMs; } catch (_) {}
        return { name: e.name, abs, mtime };
      })
      .sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
    const keep = new Set(entries.slice(0, KEEP_BACKUPS).map((e) => e.abs));
    if (keepDir) keep.add(path.resolve(keepDir));
    for (const entry of entries) {
      if (!keep.has(entry.abs)) fs.rmSync(entry.abs, { recursive: true, force: true });
    }
  } catch (_) {}
}

function installMode(rel) {
  return String(rel).endsWith('.sh') ? 0o755 : 0o644;
}

function restoreFromBackup(root, backupDir, installed) {
  for (const item of installed) {
    if (!isSafeManifestPath(item.path) && item.path !== MANIFEST_NAME) continue;
    const target = safeJoin(root, item.path);
    const backup = safeJoin(backupDir, item.path);
    assertNoSymlink(root, item.path);
    if (item.existed && fs.existsSync(backup)) {
      assertNoSymlink(backupDir, item.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = target + '.gobesnet-tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.copyFileSync(backup, tmp);
      fs.chmodSync(tmp, installMode(item.path));
      fs.renameSync(tmp, target);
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
      Date.now() - Date.parse(last.at) < LOCK_STALE_MS) {
    // Kunci helper adalah penentu; status lama tanpa kunci berarti helper
    // sudah selesai/mati, jadi jangan mengunci dari status saja.
    if (fs.existsSync(lockDirPath(root))) {
      throw new Error('Update GobesNet sedang restart, tunggu hasil health check');
    }
  }
  running = true;
  let lockHeld = false;
  let helperOwnsLock = false;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') +
    '-' + process.pid + crypto.randomBytes(2).toString('hex');
  const backupDir = path.join(root, 'backups', 'gobesnet-update-' + stamp);
  const stagingDir = path.join(backupDir, '.staging');
  const installed = [];
  const log = [];
  try {
    acquireLock(root, { owner: 'updater' });
    lockHeld = true;
    const check = await checkForUpdate(opts);
    log.push('Versi server ' + check.localVersion + ' -> GitHub ' + check.remoteVersion);
    if (!check.needsUpdate) {
      const result = { ok: true, status: 'latest', version: check.remoteVersion, changedFiles: [], at: new Date().toISOString(), log };
      writeResult(root, result);
      pruneBackups(root, null);
      return result;
    }
    if (check.manifestOnly) {
      log.push('Isi file sudah sama, hanya manifest versi baru yang dipasang');
    }
    const previousAppVersion = readAppVersion(root);

    fs.mkdirSync(stagingDir, { recursive: true });
    const toInstall = check.manifest.files.filter((e) => check.changedFiles.includes(e.path));
    // Manifest dipasang paling akhir.
    toInstall.push({ path: MANIFEST_NAME });

    // 1) Backup file lama yang akan berubah (hanya file kode aman).
    for (const entry of toInstall) {
      assertNoSymlink(root, entry.path);
      const target = safeJoin(root, entry.path);
      const existed = fs.existsSync(target);
      if (existed) {
        const backup = safeJoin(backupDir, entry.path);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(target, backup);
        if (!fs.existsSync(backup)) throw new Error('Backup gagal dibuat: ' + entry.path);
      }
      installed.push({ path: entry.path, existed });
    }
    log.push('Backup kode lama: backups/gobesnet-update-' + stamp);

    // 2) Download ke staging + verifikasi hash, ukuran, dan syntax.
    for (const entry of toInstall) {
      const buf = entry.path === MANIFEST_NAME
        ? check.manifestBuffer
        : await fetchBuffer(check.rawBase + '/' + encodePathForUrl(entry.path), opts.fetchImpl, opts.timeoutMs);
      let installBuf = buf;
      if (entry.path !== MANIFEST_NAME) {
        const verified = verifyDownloaded(entry, buf);
        installBuf = verified.buf;
        if (verified.normalized) log.push('Akhir baris dinormalkan ke LF: ' + entry.path);
      } else if (isTextPath(entry.path)) {
        installBuf = normalizeLineEndings(buf);
      }
      const staged = safeJoin(stagingDir, entry.path);
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.writeFileSync(staged, installBuf);
      fs.chmodSync(staged, installMode(entry.path));
      syntaxCheck(staged);
      log.push('Terunduh + lolos cek: ' + entry.path);
    }

    // 3) Pasang atomik per file (rename dalam filesystem yang sama).
    for (const entry of toInstall) {
      assertNoSymlink(root, entry.path);
      const staged = safeJoin(stagingDir, entry.path);
      const target = safeJoin(root, entry.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      assertNoSymlink(root, entry.path);
      const tmp = target + '.gobesnet-tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.copyFileSync(staged, tmp);
      fs.chmodSync(tmp, installMode(entry.path));
      fs.renameSync(tmp, target);
    }
    log.push('Terpasang: ' + check.changedFiles.length + ' file' +
      (check.manifestOnly ? ' + manifest' : ''));

    // 4) Restart + health check versi + rollback oleh helper terpisah,
    //    karena restart PM2 akan mematikan proses ini juga. Helper yang
    //    memegang kunci sampai selesai, jadi klik dobel tetap ditolak
    //    selama helper bekerja (bukan hanya 3 menit).
    const isPm2 = process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined;
    const restartMode = opts.restartMode || (isPm2 ? 'pm2' : 'none');
    let port = Number(opts.port || 0);
    if (!port) {
      try {
        const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
        port = Number(settings.server_port) || 0;
      } catch (_) {}
    }
    if (!port) port = Number(process.env.PORT || 3001);
    const helperConfig = {
      rootDir: root,
      backupDir,
      installed,
      restartMode,
      restartCommand: opts.restartCommand || null,
      pm2AppName: opts.pm2AppName || process.env.PM2_APP_NAME || 'billing-rtrw',
      healthUrl: opts.healthUrl || ('http://127.0.0.1:' + port + '/health'),
      healthTimeoutMs: opts.healthTimeoutMs || 45000,
      expectedAppVersion: check.manifest.appVersion || null,
      previousAppVersion,
      lockDir: lockDirPath(root),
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
    pruneBackups(root, backupDir);

    // Mode none tidak butuh helper (tidak ada restart/health check);
    // kunci langsung dilepas agar cek/update berikutnya tidak tertahan.
    const shouldSpawnHelper = opts.spawnHelper === true ||
      (opts.spawnHelper !== false && restartMode !== 'none');
    if (shouldSpawnHelper) {
      const installedHelper = path.join(root, 'services', 'gobesnetUpdateHelper.js');
      const helperPath = fs.existsSync(installedHelper)
        ? installedHelper
        : path.join(__dirname, 'gobesnetUpdateHelper.js');
      const child = spawn(process.execPath, [helperPath, configPath], {
        detached: true, stdio: 'ignore', cwd: root
      });
      child.unref();
      helperOwnsLock = true;
      log.push(restartMode === 'none'
        ? 'Tidak berjalan di PM2: restart aplikasi manual agar versi baru aktif'
        : 'Restart PM2 + health check berjalan, hasil tampil di halaman ini');
    } else if (restartMode === 'none') {
      log.push('Tidak berjalan di PM2: restart aplikasi manual agar versi baru aktif');
    }
    return pending;
  } catch (e) {
    if (installed.length) {
      try { restoreFromBackup(root, backupDir, installed); } catch (_) {}
    }
    const result = {
      ok: false, status: 'failed', error: String(e && e.message || e),
      backupDir: 'backups/gobesnet-update-' + stamp, at: new Date().toISOString(), log
    };
    // Penolakan sebelum backup (downgrade/package/kunci) tidak menimpa
    // hasil update terakhir yang sukses dengan status gagal membingungkan?
    // Tetap catat: admin harus melihat alasan penolakan terakhir.
    writeResult(root, result);
    throw Object.assign(new Error(result.error), { result, code: e && e.code });
  } finally {
    running = false;
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    if (lockHeld && !helperOwnsLock) releaseLock(root);
  }
}

module.exports = {
  PERMANENT_FILES,
  MANIFEST_NAME,
  DEFAULT_RAW_BASE,
  MAX_FILE_BYTES,
  KEEP_BACKUPS,
  LOCK_DIR_NAME,
  discoverPermanentFiles,
  discoverLegacyBootstrapFiles,
  validateManifest,
  isSafeManifestPath,
  isLegacyUpdaterSafePath,
  compareVersions,
  parseVersion,
  encodePathForUrl,
  checkForUpdate,
  runUpdate,
  getLastResult,
  restoreFromBackup,
  pruneBackups,
  acquireLock,
  releaseLock,
  lockDirPath,
  readAppVersion,
  sha256,
  isTextPath,
  normalizeLineEndings,
  verifyDownloaded,
  localMatchesManifest
};
